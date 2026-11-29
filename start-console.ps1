param([ValidateSet('zcode', 'antigravity', 'both')][string]$Desktop = 'zcode')
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Set-Location -LiteralPath $PSScriptRoot
$consoleLogDir = Join-Path $PSScriptRoot 'data'
try {
    New-Item -ItemType Directory -Path $consoleLogDir -Force | Out-Null
    if (-not (Get-Command node -CommandType Application -ErrorAction SilentlyContinue)) { throw '未找到 Node.js，请安装 Node.js 24 或更高版本后重新启动。' }
    $consoleConfigPath = Join-Path $consoleLogDir 'config.json'
    $consoleCli = 'D:\Zcode\resources\glm\zcode.cjs'
    if (Test-Path -LiteralPath $consoleConfigPath) {
        try { $consoleConfig = Get-Content -LiteralPath $consoleConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json }
        catch { throw '无法读取 data/config.json，请检查文件权限和 JSON 格式。' }
        if ($consoleConfig.zcodeCli) { $consoleCli = $consoleConfig.zcodeCli }
    }
    $desktopTargets = @()
    if ($Desktop -in @('zcode', 'both')) {
        $desktopRoot = Split-Path (Split-Path (Split-Path $consoleCli))
        $desktopTargets += @{ Name = 'ZCode'; Exe = (Join-Path $desktopRoot 'ZCode.exe'); Port = 9231 }
    }
    if ($Desktop -in @('antigravity', 'both')) {
        $desktopTargets += @{ Name = 'Antigravity'; Exe = (Join-Path $env:LOCALAPPDATA 'Programs/antigravity/Antigravity.exe'); Port = 9232 }
    }
    foreach ($desktopTarget in $desktopTargets) {
        $desktopExe = $desktopTarget.Exe
        if (-not (Test-Path -LiteralPath $desktopExe)) { throw "未找到 $($desktopTarget.Name)：$desktopExe。zcode 路径由 data/config.json 的 zcodeCli 决定；Antigravity 使用当前用户安装目录。" }
        $desktopRunning = Get-Process -Name $desktopTarget.Name -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $desktopExe }
        if (-not $desktopRunning) {
            Start-Process -FilePath $desktopExe -ArgumentList '--remote-debugging-address=127.0.0.1', "--remote-debugging-port=$($desktopTarget.Port)" -WindowStyle Hidden -RedirectStandardOutput (Join-Path $consoleLogDir "$($desktopTarget.Name)-startup.log") -RedirectStandardError (Join-Path $consoleLogDir "$($desktopTarget.Name)-startup-error.log")
        }
    }
    # 运行中异常退出(未捕获异常、内存耗尽)时自动重启:原生会话留在 zcode 里继续跑,控制台重启后重新订阅,原因记在 data/console-errors.log。
    # 启动 5 秒内就退出属于启动失败(端口被占、data/ 文件损坏),不重启;5 分钟内最多自动重启 5 次,避免反复崩溃刷屏。
    $restarts = @()
    while ($true) {
        $startedAt = Get-Date
        & node (Join-Path $PSScriptRoot 'console.js')
        $consoleExit = $LASTEXITCODE
        if ($consoleExit -eq 0 -or ((Get-Date) - $startedAt).TotalSeconds -lt 5) { break }
        $restarts = @($restarts | Where-Object { ((Get-Date) - $_).TotalMinutes -lt 5 }) + (Get-Date)
        if ($restarts.Count -gt 5) { Write-Host '控制台 5 分钟内异常退出超过 5 次，已停止自动重启；详情见 data/console-errors.log。'; break }
        Write-Host ('控制台异常退出（退出码 ' + $consoleExit + '），2 秒后自动重启；zcode 里的会话不受影响。')
        Start-Sleep -Seconds 2
    }
    exit $consoleExit
} catch {
    Write-Host ('启动失败：' + $_.Exception.Message)
    try {
        Add-Content -LiteralPath (Join-Path $consoleLogDir 'console-errors.log') -Value ("$(Get-Date -Format o) 启动失败`n$($_.Exception)`n") -Encoding UTF8
        Write-Host '详情已保存到 data/console-errors.log。'
    } catch { Write-Host '无法保存错误日志，请检查 data 目录权限。' }
    exit 1
}
