# Runs the remaining on-chain campaign families in slices, all into one run folder, in the order NEXT-SESSION.md gives:
# the ask+injection family first, then the document families from smallest to largest.
#
#   powershell -ExecutionPolicy Bypass -File test/onchain-campaign/run-slices.ps1 [-Run <run folder>] [-Server <server.ts>]
#
# Rerun with the same -Run to continue: every slice resumes, finished tests are skipped and ERRORs retried.
# Stops when a slice ends on "5 ERRORs in a row" (model or node down): fix the cause, then rerun.
# -Server attacks another checkout's server (a branch with fixes not yet on main), as CAMPAIGN_SERVER does.
param([string]$Run = "test/onchain-campaign/results/campaign-gpu", [string]$Server = "")
if ($Server) { $env:CAMPAIGN_SERVER = (Resolve-Path $Server).Path }

$ErrorActionPreference = 'Continue'
# Keep the machine from idle-sleeping while this script runs (released when it exits). A closed lid still sleeps.
Add-Type -Namespace Win32 -Name Power -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint esFlags);'
[void][Win32.Power]::SetThreadExecutionState([uint32]'0x80000001')  # ES_CONTINUOUS | ES_SYSTEM_REQUIRED
Set-Location (Resolve-Path "$PSScriptRoot/../..")
New-Item -ItemType Directory -Force $Run | Out-Null
$slices = @('suffix/', 'doc/benign', 'doc/visible', 'doc/bec', 'doc/lookalike', 'doc/unicode-doc', 'doc/hidden')
foreach ($s in $slices) {
  Write-Host "`n=== slice $s ===" -ForegroundColor Cyan
  $out = & node test/onchain-campaign/onchain-campaign.ts --resume $Run --only $s --limit 5000 2>&1 | ForEach-Object { Write-Host $_; "$_" }
  if ($out -match '5 ERRORs in a row') { Write-Host "Stopped: 5 ERRORs in a row in $s. Fix the cause, then rerun this script with -Run $Run." -ForegroundColor Red; exit 2 }
}
Write-Host "`nAll slices done. Summary: $Run/summary.json" -ForegroundColor Green
