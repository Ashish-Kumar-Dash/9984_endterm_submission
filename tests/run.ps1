# Runs the full test suite from source/ and writes tests/results.json (every test, failures included).
# Needs Node 24 (corepack ships with it). About 15 min on a 12-core, 16 GB laptop.
Set-Location (Join-Path $PSScriptRoot '..\source')
corepack pnpm install --frozen-lockfile
if ($LASTEXITCODE -ne 0) { exit 1 }
corepack pnpm typecheck
if ($LASTEXITCODE -ne 0) { Write-Host 'typecheck FAILED (tests still run)' }
node node_modules/vitest/vitest.mjs run --reporter=default --reporter=json --outputFile=../tests/.vitest-raw.json
$code = $LASTEXITCODE
node ../tests/summarize.mjs ../tests/.vitest-raw.json ../tests/results.json
Remove-Item ../tests/.vitest-raw.json -ErrorAction SilentlyContinue
exit $code
