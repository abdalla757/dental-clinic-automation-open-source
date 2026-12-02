param([Parameter(Mandatory=$true)][string]$RuntimeDir)

$ErrorActionPreference = 'Stop'
$runtime = (Resolve-Path -LiteralPath $RuntimeDir).Path
$temp = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath())
if (!(Split-Path -Leaf $runtime).StartsWith('clinic-22kb-native-') -or
    !(($runtime + '\').StartsWith($temp, [StringComparison]::OrdinalIgnoreCase))) {
    throw 'Expected a dedicated TASK 22K-B temporary runtime.'
}
$canonical = (Resolve-Path -LiteralPath (Join-Path $runtime 'node_modules/@n8n/db/node_modules/@n8n/typeorm')).Path
$manifest = 'package.json'
$entry = 'dist/index.js'
$version = (Get-Content -Raw -LiteralPath (Join-Path $canonical $manifest) | ConvertFrom-Json).version
if ($version -ne '0.14.0') { throw 'Unexpected database adapter version.' }
$consumers = @(
    'n8n', '@n8n/engine', '@n8n/backend-module-apps', '@n8n/backend-module-data-table',
    '@n8n/backend-module-execution-ledger', '@n8n/backend-module-insights'
)
$copies = foreach ($consumer in $consumers) {
    $copy = (Resolve-Path -LiteralPath (Join-Path $runtime "node_modules/$consumer/node_modules/@n8n/typeorm")).Path
    $item = Get-Item -LiteralPath $copy
    if (!$copy.StartsWith($runtime + '\', [StringComparison]::OrdinalIgnoreCase) -or
        $item.LinkType -or (Test-Path -LiteralPath "$copy.unlinked")) {
        throw 'Unexpected package path or prior normalization.'
    }
    foreach ($file in @($manifest, $entry)) {
        if ((Get-FileHash -LiteralPath (Join-Path $copy $file)).Hash -ne
            (Get-FileHash -LiteralPath (Join-Path $canonical $file)).Hash) {
            throw 'Package contents differ.'
        }
    }
    $copy
}
foreach ($copy in $copies) {
    Rename-Item -LiteralPath $copy -NewName 'typeorm.unlinked'
    New-Item -ItemType Junction -Path $copy -Target $canonical | Out-Null
}

$probe = @'
const { createRequire } = require('node:module');
const path = require('node:path');
const [root, ...consumers] = process.argv.slice(1);
const load = (consumer) => createRequire(path.join(root, 'node_modules', consumer, 'probe.cjs'));
const dataSource = load('@n8n/db')('@n8n/typeorm').DataSource;
if (consumers.some((name) => load(name)('@n8n/typeorm').DataSource !== dataSource)) process.exit(1);
'@
node -e $probe $runtime @consumers
if ($LASTEXITCODE -ne 0) { throw 'Pinned TypeORM DataSource is still duplicated.' }
'Verified one DataSource class across seven identical TypeORM 0.14.0 installations.'
