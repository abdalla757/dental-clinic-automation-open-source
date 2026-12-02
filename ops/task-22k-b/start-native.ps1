param(
    [Parameter(Mandatory=$true)][string]$RuntimeDir,
    [ValidatePattern('^isolated-state(-[0-9]+)?$')][string]$StateName = 'isolated-state'
)
$ErrorActionPreference = 'Stop'
$runtime = (Resolve-Path -LiteralPath $RuntimeDir).Path
$temp = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
$runtimeItem = Get-Item -LiteralPath $runtime -Force
if (!$runtimeItem.PSIsContainer -or !$runtimeItem.Name.StartsWith('clinic-22kb-native-') -or
    $runtimeItem.Parent.FullName.TrimEnd('\', '/') -ne $temp.TrimEnd('\', '/') -or
    ($runtimeItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Use a fresh clinic-22kb-native-* directory directly under your user temporary directory.'
}
if (!(Test-Path -LiteralPath (Join-Path $runtime 'node_modules/n8n/bin/n8n'))) {
    throw 'Pinned n8n installation is incomplete.'
}
if (Test-Path -LiteralPath (Join-Path $runtime $StateName)) {
    throw 'Fixture state already exists. Use a fresh runtime directory.'
}
foreach ($port in @(5682, 5683, 55482)) {
    $probe = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback,$port)
    try { $probe.Start() } finally { $probe.Stop() }
}
$entry = Join-Path $PSScriptRoot 'prepare.mjs'
$outLog = Join-Path $runtime "$StateName-ready.log"
$errLog = Join-Path $runtime "$StateName-startup.log"
$launch = @{
    FilePath = (Get-Command node.exe).Source
    ArgumentList = @('"' + $entry + '"', '"' + $runtime + '"', $StateName)
    WorkingDirectory = $runtime
    WindowStyle = 'Hidden'
    RedirectStandardOutput = $outLog
    RedirectStandardError = $errLog
    PassThru = $true
}
$worker = Start-Process @launch
for ($try = 0; $try -lt 150; $try++) {
    if ($worker.HasExited) { throw "Isolated fixture exited. Local startup log: $errLog" }
    $ready = Get-Content -LiteralPath $outLog -ErrorAction SilentlyContinue | Where-Object { $_ -match '^\{"n8n":' } | Select-Object -Last 1
    if ($ready) { $ready; return }
    Start-Sleep -Seconds 1
}
throw "No verified fixture readiness marker yet. Local startup log: $errLog"
