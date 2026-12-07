param(
  [Parameter(Mandatory = $true)][string]$Checkout,
  [Parameter(Mandatory = $true)][string]$Root,
  [Parameter(Mandatory = $true)][string]$Key,
  [Parameter(Mandatory = $true)][string]$Toolchain,
  [Parameter(Mandatory = $true)][string]$Folder,
  [Parameter(Mandatory = $true)][ValidateSet('postfix', 'reader-draw-2', 'reader-score-2', 'grading')][string]$Call,
  [string]$BoxCheck = ''
)
$ErrorActionPreference = 'Stop'
$out = "$Folder/run"
$tasks = "$Root/tasks/$Key/tasks-run.json"
$pooled = "$Root/g5r2/pooled-fail-r1.json"
$modeArgs = switch ($Call) {
  'postfix' { @('regrade', '--out', $out, '--tasks', $tasks, '--post-fix', '--pooled-fail', $pooled) }
  'reader-draw-2' { @('reader', '--out', $out, '--tasks', $tasks, '--seed', '20261206', '--n', '5', '--round', '2', '--pooled-fail', $pooled, '--drops', "$Root/g5r2/drops.json") }
  'reader-score-2' { @('reader', '--out', $out, '--round', '2', '--labels', "$out/g5/reader-r2/labels.tsv") }
  'grading' { @('grading', '--out', $out) }
}
Add-Content -Encoding ascii "$Root/launches.txt" "$Key $Call $(Split-Path -Leaf $Folder)"
$p = Start-Process -FilePath (Get-Command node).Source -ArgumentList (@("$Checkout/scripts/token-eval/z0-regrade.mjs") + $modeArgs) -WorkingDirectory $Folder -RedirectStandardOutput "$Folder/g5-$Call.log" -RedirectStandardError "$Folder/g5-$Call.err" -WindowStyle Hidden -PassThru
$null = $p.Handle
Write-Output "$Call pid $($p.Id)"
$p.WaitForExit()
exit $p.ExitCode
