$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
$consoleConfigPath = Join-Path $PSScriptRoot 'data\config.json'
$consoleCli = 'D:\Zcode\resources\glm\zcode.cjs'
if (Test-Path -LiteralPath $consoleConfigPath) {
    $consoleConfig = Get-Content -LiteralPath $consoleConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($consoleConfig.zcodeCli) { $consoleCli = $consoleConfig.zcodeCli }
}
$desktopRoot = Split-Path (Split-Path (Split-Path $consoleCli))
$desktopExe = Join-Path $desktopRoot 'ZCode.exe'
if (-not (Test-Path -LiteralPath $desktopExe)) { throw "zcode desktop was not found: $desktopExe" }
$desktopRunning = Get-Process -Name 'ZCode' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $desktopExe }
if (-not $desktopRunning) {
    Start-Process -FilePath $desktopExe -ArgumentList '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=9231' -WindowStyle Hidden
} else {
    Write-Host 'Existing zcode work is preserved. If native connection is unavailable, finish that work, quit zcode, then run this launcher again.'
}
& node (Join-Path $PSScriptRoot 'console.js')
exit $LASTEXITCODE
