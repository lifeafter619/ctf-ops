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
    $desktopRoot = Split-Path (Split-Path (Split-Path $consoleCli))
    $desktopExe = Join-Path $desktopRoot 'ZCode.exe'
    if (-not (Test-Path -LiteralPath $desktopExe)) { throw "未找到 zcode：$desktopExe。请检查 data/config.json 中的 zcodeCli 路径。" }
    $desktopRunning = Get-Process -Name 'ZCode' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $desktopExe }
    if (-not $desktopRunning) {
        Start-Process -FilePath $desktopExe -ArgumentList '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=9231' -WindowStyle Hidden -RedirectStandardOutput (Join-Path $consoleLogDir 'zcode-startup.log') -RedirectStandardError (Join-Path $consoleLogDir 'zcode-startup-error.log')
    }
    & node (Join-Path $PSScriptRoot 'console.js')
    exit $LASTEXITCODE
} catch {
    Write-Host ('启动失败：' + $_.Exception.Message)
    try {
        Add-Content -LiteralPath (Join-Path $consoleLogDir 'console-errors.log') -Value ("$(Get-Date -Format o) 启动失败`n$($_.Exception)`n") -Encoding UTF8
        Write-Host '详情已保存到 data/console-errors.log。'
    } catch { Write-Host '无法保存错误日志，请检查 data 目录权限。' }
    exit 1
}
