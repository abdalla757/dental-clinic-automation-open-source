param(
    [string]$TestToolsDir,
    [switch]$VerifyOnly
)
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$fixture = 'ops/task-22k-b'
$migrations = @(Get-Content -LiteralPath (Join-Path $PSScriptRoot 'migrations.txt'))
if (!$migrations.Count -or @($migrations | Sort-Object -Unique).Count -ne $migrations.Count -or
    @($migrations | Where-Object { $_ -cnotmatch '^\d{14}_[a-z0-9_]+\.sql$' }).Count) {
    throw 'Invalid migration allowlist.'
}
$sources = @(
    "$fixture/prepare.mjs", "$fixture/migrations.txt", "$fixture/facts.synthetic.json",
    "$fixture/workflow.prepared.json", 'supabase/tests/phase1-fixtures.sql'
) + @($migrations | ForEach-Object { "supabase/migrations/$_" })

$mounts = foreach ($source in $sources) {
    $hostPath = Join-Path $repo $source
    $entry = Get-Item -LiteralPath $hostPath -Force
    if ($entry.PSIsContainer -or $hostPath.Contains(',')) {
        throw 'Expected one regular fixture file and a Docker-compatible source path.'
    }
    $current = $entry
    while ($current.FullName -ne $repo) {
        if ($current.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw 'Fixture mount paths cannot traverse links or junctions.'
        }
        $current = if ($current -is [IO.FileInfo]) { $current.Directory } else { $current.Parent }
    }
    '--mount'
    "type=bind,src=$hostPath,dst=/repo/$source,readonly"
}

$toolMount = @()
if ($TestToolsDir) {
    $toolRoot = Get-Item -LiteralPath $TestToolsDir -Force
    $temp = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
    if (!$toolRoot.PSIsContainer -or !$toolRoot.Name.StartsWith('clinic-22kb-tools-') -or
        $toolRoot.Parent.FullName.TrimEnd('\', '/') -ne $temp.TrimEnd('\', '/') -or
        $toolRoot.FullName.StartsWith($repo + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase) -or
        ($toolRoot.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Use a fresh clinic-22kb-tools-* directory directly under your user temporary directory and outside the checkout.'
    }
    $modules = Get-Item -LiteralPath (Join-Path $toolRoot.FullName 'node_modules') -Force
    if (!$modules.PSIsContainer -or $modules.FullName.Contains(',') -or
        ($modules.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Expected a regular, dedicated npm dependency directory.'
    }
    foreach ($entry in Get-ChildItem -LiteralPath $modules.FullName -Force -Recurse) {
        if (($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
            $entry.Name -match '^(\.env($|\.)|\.git$|\.n8n$|\.npmrc$|credentials($|\.)|secrets($|\.)|enrollment($|\.)|runtime$|logs$|backups$|dumps$)|\.(key|pem|pfx|p12|log|db|sqlite[23]?|dump|bak)$') {
            throw 'Unexpected link or private artifact in the dependency bundle.'
        }
    }
    $toolMount = @('--mount', "type=bind,src=$($modules.FullName),dst=/prepared/node_modules,readonly")
}
if ($VerifyOnly) {
    $sources | ForEach-Object { "readonly /repo/$_" }
    if ($toolMount.Count) { 'readonly /prepared/node_modules' }
    'network none'
    return
}
if (!$toolMount.Count) { throw 'Supply the dedicated dependency bundle via -TestToolsDir.' }

docker info --format '{{.ServerVersion}}' | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Docker engine unavailable. The launcher does not start Docker.' }
$image = 'docker.n8n.io/n8nio/n8n:2.48.8'
docker image inspect $image --format '{{.Id}}' | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Load the pinned image on an isolated engine first.' }

$dockerArgs = @('run','-d','--pull','never','--name','clinic-task22kb-prep','--network','none') +
    $mounts + $toolMount + @(
        '--entrypoint','sh',$image,'-c',
        'set -e; mkdir -p /tmp/clinic-test; cp -R /prepared/node_modules /tmp/clinic-test/; cd /tmp/clinic-test/node_modules/@embedded-postgres/linux-x64; node scripts/hydrate-symlinks.js; exec node /repo/ops/task-22k-b/prepare.mjs'
    )
docker @dockerArgs
if ($LASTEXITCODE -ne 0) { throw 'Offline fixture did not start.' }
