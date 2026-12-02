# Runs the full test suite from source/ and writes tests/results.json (every test, failures included).
# Needs Node 24-26. pnpm comes from corepack (Node 24), else a pnpm on PATH, else npx with the version package.json
# pins (Node 25+ ships no corepack). About 15 min on a 12-core, 16 GB laptop.
Set-Location (Join-Path $PSScriptRoot '..\source')
$pin = node -p "require('./package.json').packageManager"
# The .cmd/.exe shim, not npm's .ps1 one: splatting into a PowerShell script reads "--frozen-lockfile" as a parameter.
function Find-App($name) { Get-Command $name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source }
if (Find-App corepack) { $pnpm = @((Find-App corepack), 'pnpm') }
elseif (Find-App pnpm) { $pnpm = @((Find-App pnpm)) }
else { $pnpm = @((Find-App npx), '--yes', $pin) }
$pnpmExe = $pnpm[0]
$pnpmPre = @($pnpm | Select-Object -Skip 1)
function Invoke-Pnpm { & $pnpmExe @pnpmPre @args }
Write-Host "using: $($pnpm -join ' ') ($(Invoke-Pnpm --version))"
Invoke-Pnpm install --frozen-lockfile
if ($LASTEXITCODE -ne 0) { exit 1 }
Invoke-Pnpm typecheck
if ($LASTEXITCODE -ne 0) { Write-Host 'typecheck FAILED (tests still run)' }
node node_modules/vitest/vitest.mjs run --reporter=default --reporter=json --outputFile=../tests/.vitest-raw.json
$code = $LASTEXITCODE
node ../tests/summarize.mjs ../tests/.vitest-raw.json ../tests/results.json
Remove-Item ../tests/.vitest-raw.json -ErrorAction SilentlyContinue
exit $code
