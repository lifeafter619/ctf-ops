param([switch]$Json)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$toolNames = @('python', 'node', 'git', 'rg', '7za', 'tar', 'openssl', 'sqlite3', 'exiftool', 'ffuf', 'gobuster', 'nuclei', 'tshark', 'gdb', 'checksec', 'ROPgadget', 'upx', 'podman')
$commands = @($toolNames | ForEach-Object {
    $entry = Get-Command -Name $_ -ErrorAction SilentlyContinue | Select-Object -First 1
    [PSCustomObject]@{ name = $_; available = [bool]$entry; path = if ($entry) { $entry.Source } else { $null } }
})
$pythonPackages = @()
$python = Get-Command -Name python -ErrorAction SilentlyContinue | Select-Object -First 1
if ($python) {
    $packageProbe = @'
import importlib.metadata as metadata
import json
names = ['pwntools', 'pycryptodome', 'sympy', 'z3-solver', 'gmpy2', 'lief', 'pefile', 'pillow', 'httpx', 'volatility3', 'rapidocr-onnxruntime', 'xdis', 'frida', 'androguard']
result = []
for name in names:
    try:
        result.append({'name': name, 'available': True, 'version': metadata.version(name)})
    except metadata.PackageNotFoundError:
        result.append({'name': name, 'available': False, 'version': None})
print(json.dumps(result))
'@
    $packageOutput = & $python.Source -P -c $packageProbe
    if ($LASTEXITCODE -ne 0) { throw 'Python package inventory failed' }
    $pythonPackages = @($packageOutput | ConvertFrom-Json)
}
$report = [PSCustomObject]@{ platform = 'Windows'; commands = $commands; pythonPackages = $pythonPackages }
if ($Json) { $report | ConvertTo-Json -Depth 4 }
else {
    $commands | Format-Table name, available, path -AutoSize
    $pythonPackages | Format-Table name, available, version -AutoSize
}
