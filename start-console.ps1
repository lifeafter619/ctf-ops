[CmdletBinding()]
param(
    [string]$ZcodePath,
    [switch]$CheckOnly,
    [switch]$NoPrompt,
    [ValidateSet('Current', 'Main', 'Test')][string]$Edition = 'Current'
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Set-Location -LiteralPath $PSScriptRoot
$consoleLogDir = Join-Path $PSScriptRoot 'data'
$launcherLock = $null
try {
    if ($Edition -ne 'Current') {
        if (-not (Get-Command git -CommandType Application -ErrorAction SilentlyContinue)) { throw '版本启动需要 Git，请安装 Git for Windows。' }
        function Invoke-LauncherGit {
            $result = & git -C $PSScriptRoot @args
            if ($LASTEXITCODE -ne 0) { throw 'Git 操作失败；请检查上面的错误信息。' }
            return $result
        }
        $launchCache = Join-Path $PSScriptRoot '.launch'
        New-Item -ItemType Directory -Path $launchCache -Force | Out-Null
        try { $launcherLock = [IO.File]::Open((Join-Path $launchCache 'console.lock'), 'OpenOrCreate', 'ReadWrite', 'None') }
        catch { throw '另一个版本启动器正在运行，或无法访问启动锁。请先关闭已有控制台窗口。' }
        $editionRoot = $PSScriptRoot
        if ($Edition -eq 'Main') {
            $mainCommit = Invoke-LauncherGit rev-parse --verify 'refs/heads/main^{commit}'
            $editionRoot = Join-Path $launchCache 'main'
            if (Test-Path -LiteralPath $editionRoot) {
                $registered = Invoke-LauncherGit -c core.quotePath=false worktree list --porcelain
                if ($registered -notcontains ('worktree ' + $editionRoot.Replace('\', '/'))) { throw '基础版目录不是本仓库管理的工作目录，请人工检查 .launch/main。' }
                $actualRoot = Invoke-LauncherGit -C $editionRoot rev-parse --show-toplevel
                if ($actualRoot.Replace('/', '\') -ne $editionRoot -or (Invoke-LauncherGit -C $editionRoot branch --show-current)) { throw '基础版工作目录身份已变化，请人工检查 .launch/main。' }
                if (Invoke-LauncherGit -C $editionRoot status --porcelain --untracked-files=normal) { throw '基础版工作目录有未提交修改，已停止更新，避免覆盖。请检查 .launch/main。' }
                if ((Invoke-LauncherGit -C $editionRoot rev-parse HEAD) -ne $mainCommit) {
                    Invoke-LauncherGit -C $editionRoot checkout --detach $mainCommit | Out-Host
                }
            } else {
                Invoke-LauncherGit worktree add --detach $editionRoot $mainCommit | Out-Host
            }
            Write-Host ('基础版：本地 main，工作目录 ' + $editionRoot)
        } else {
            if ((Invoke-LauncherGit branch --show-current) -ne 'feat/agent-plugins-and-ctf-linkers') { throw '测试版必须从 feat/agent-plugins-and-ctf-linkers 分支目录启动。' }
            Write-Host ('测试版：当前功能分支，工作目录 ' + $editionRoot)
        }
        $launchArgs = @{}
        if ($ZcodePath) { $launchArgs.ZcodePath = $ZcodePath }
        if ($CheckOnly) { $launchArgs.CheckOnly = $true }
        if ($NoPrompt) { $launchArgs.NoPrompt = $true }
        & (Join-Path $editionRoot 'start-console.ps1') @launchArgs
        exit $LASTEXITCODE
    }
    if (-not (Get-Command node -CommandType Application -ErrorAction SilentlyContinue)) { throw '未找到 Node.js，请安装 Node.js 24 或更高版本后重新启动。' }
    $nodeVersion = & node -p 'process.versions.node'
    if ($LASTEXITCODE -ne 0 -or $nodeVersion -notmatch '^(\d+)\.' -or [int]$Matches[1] -lt 24) {
        throw "需要 Node.js 24 或更高版本，当前为 $nodeVersion。安装后请重新打开终端。"
    }
    $consoleConfigPath = Join-Path $consoleLogDir 'config.json'
    $consoleCli = $env:CTF_OPS_ZCODE_CLI
    if (Test-Path -LiteralPath $consoleConfigPath) {
        try { $consoleConfig = Get-Content -LiteralPath $consoleConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json }
        catch { throw '无法读取 data/config.json，请检查文件权限和 JSON 格式。' }
        if ($consoleConfig.zcodeCli) { $consoleCli = $consoleConfig.zcodeCli }
    }
    if ($ZcodePath) {
        $chosen = [IO.Path]::GetFullPath($ZcodePath)
        $consoleCli = if ([IO.Path]::GetExtension($chosen) -eq '.exe') {
            Join-Path (Split-Path $chosen) 'resources\glm\zcode.cjs'
        } else { $chosen }
    }
    if (-not $consoleCli) {
        $candidates = @(Get-Process -Name 'ZCode' -ErrorAction SilentlyContinue | ForEach-Object {
            if ($_.Path) { Join-Path (Split-Path $_.Path) 'resources\glm\zcode.cjs' }
        })
        foreach ($base in @($env:LOCALAPPDATA, $env:ProgramFiles, ${env:ProgramFiles(x86)})) {
            if ($base) {
                foreach ($relative in @('Programs\ZCode', 'ZCode')) {
                    $candidates += Join-Path $base "$relative\resources\glm\zcode.cjs"
                }
            }
        }
        foreach ($key in @('HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*')) {
            $apps = Get-ItemProperty -Path $key -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match '^ZCode(?:\s|$)' }
            foreach ($app in $apps) {
                if ($app.InstallLocation) { $candidates += Join-Path $app.InstallLocation 'resources\glm\zcode.cjs' }
            }
        }
        $consoleCli = $candidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
        if (-not $consoleCli -and -not $CheckOnly -and -not $NoPrompt -and [Environment]::UserInteractive -and -not [Console]::IsInputRedirected) {
            $chosen = (Read-Host '未自动找到 zcode，请粘贴 ZCode.exe 的完整路径（不要带引号）').Trim().Trim('"')
            if ($chosen) { $consoleCli = Join-Path (Split-Path ([IO.Path]::GetFullPath($chosen))) 'resources\glm\zcode.cjs' }
        }
    }
    if (-not $consoleCli) { throw '未找到 zcode。请安装并登录桌面版，或使用 -ZcodePath 指定 ZCode.exe 的完整路径。' }
    $consoleCli = [IO.Path]::GetFullPath($consoleCli)
    $desktopRoot = Split-Path (Split-Path (Split-Path $consoleCli))
    $desktopExe = Join-Path $desktopRoot 'ZCode.exe'
    if (-not (Test-Path -LiteralPath $desktopExe -PathType Leaf)) { throw "未找到 zcode：$desktopExe。请用 -ZcodePath 指定安装路径，或检查 data/config.json 中的 zcodeCli。" }
    if (-not (Test-Path -LiteralPath $consoleCli -PathType Leaf)) { throw "zcode 安装中缺少运行时：$consoleCli。此安装版本可能不兼容，详见 README。" }
    if ($CheckOnly) {
        Write-Host "Node.js: $nodeVersion"
        Write-Host "zcode: $desktopExe"
        $codexCmd = Get-Command codex -ErrorAction SilentlyContinue
        Write-Host ('codex: ' + $(if ($codexCmd) { $codexCmd.Source } else { 'not found (optional)' }))
        $agExe = Join-Path $env:LOCALAPPDATA 'Programs\antigravity\Antigravity.exe'
        $agPortFile = Join-Path $env:APPDATA 'Antigravity\DevToolsActivePort'
        $agPort = if (Test-Path -LiteralPath $agPortFile -PathType Leaf) { (Get-Content -LiteralPath $agPortFile -TotalCount 1 -ErrorAction SilentlyContinue).Trim() } else { '' }
        Write-Host ('antigravity: ' + $(if (Test-Path -LiteralPath $agExe -PathType Leaf) { "$agExe" + $(if ($agPort) { " (CDP port $agPort)" } else { ' (no active CDP port file)' }) } else { 'not found (optional)' }))
        Write-Host ('SSH: ' + $(if (Get-Command ssh -CommandType Application -ErrorAction SilentlyContinue) { 'available' } else { 'not installed (optional)' }))
        Write-Host '安装路径检查通过；未启动桌面或控制台，未验证登录、模型与桌面协议。'
        exit 0
    }
    New-Item -ItemType Directory -Path $consoleLogDir -Force | Out-Null
    # Pass the discovered installation to the server's normal config writer.
    $env:CTF_OPS_ZCODE_CLI = $consoleCli
    $desktopRunning = Get-Process -Name 'ZCode' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $desktopExe }
    if (-not $desktopRunning) {
        Start-Process -FilePath $desktopExe -ArgumentList '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=9231' -WindowStyle Hidden -RedirectStandardOutput (Join-Path $consoleLogDir 'zcode-startup.log') -RedirectStandardError (Join-Path $consoleLogDir 'zcode-startup-error.log')
    }
    # 运行中异常退出(未捕获异常、内存耗尽)时自动重启:原生会话留在 zcode 里继续跑,控制台重启后重新订阅,原因记在 data/console-errors.log。
    # 启动 5 秒内就退出属于启动失败(端口被占、data/ 文件损坏),不重启;5 分钟内最多自动重启 5 次,避免反复崩溃刷屏。
    $restarts = @()
    while ($true) {
        $startedAt = Get-Date
        & node (Join-Path $PSScriptRoot 'console.js')
        $consoleExit = $LASTEXITCODE
        # Ctrl+C 停掉 node 时退出码是 0xC000013A(签名后 -1073741510):那是操作员主动停止,不自动重启;
        # 关闭控制台窗口时 node 收到 SIGHUP 并以 0 退出,同样在这里结束。
        $interrupted = $consoleExit -eq 0 -or $consoleExit -eq -1073741510 -or $consoleExit -eq 3221225786
        if ($interrupted -or ((Get-Date) - $startedAt).TotalSeconds -lt 5) { break }
        $restarts = @($restarts | Where-Object { ((Get-Date) - $_).TotalMinutes -lt 5 }) + (Get-Date)
        if ($restarts.Count -gt 5) { Write-Host '控制台 5 分钟内异常退出超过 5 次，已停止自动重启；详情见 data/console-errors.log。'; break }
        Write-Host ('控制台异常退出（退出码 ' + $consoleExit + '），2 秒后自动重启；zcode 里的会话不受影响。')
        Start-Sleep -Seconds 2
    }
    exit $consoleExit
} catch {
    Write-Host ('启动失败：' + $_.Exception.Message)
    try {
        New-Item -ItemType Directory -Path $consoleLogDir -Force | Out-Null
        Add-Content -LiteralPath (Join-Path $consoleLogDir 'console-errors.log') -Value ("$(Get-Date -Format o) 启动失败`n$($_.Exception)`n") -Encoding UTF8
        Write-Host '详情已保存到 data/console-errors.log。'
    } catch { Write-Host '无法保存错误日志，请检查 data 目录权限。' }
    exit 1
} finally {
    if ($launcherLock) { $launcherLock.Dispose() }
}
