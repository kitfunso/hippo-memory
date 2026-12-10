param(
  [Parameter(Mandatory)][string]$Checkout,
  [Parameter(Mandatory)][string]$Root,
  [Parameter(Mandatory)][ValidateSet('smoke', 'pilot', 'effort', '1', '2', 'raise')][string]$Batch,
  [Parameter(Mandatory)][string]$Key,
  [Parameter(Mandatory)][string]$Arms,
  [Parameter(Mandatory)][string]$Toolchain,
  [Parameter(Mandatory)][string]$Folder,
  [ValidateSet('low', 'medium', 'high')][string]$Effort = 'medium',
  [string]$Seeds = '', [string]$OnlySeed = '', [string]$SeedRule = '', [string]$MaxSeed = '', [string]$MaxPosition = '',
  [int]$Attempt = 1, [int]$Retry = 0, [string]$Resume = '', [string]$ResumeOf = '', [string]$BackupDir = '', [string]$CaptureDir = '', [string]$CheckpointDir = '',
  [switch]$PlanOnly, [switch]$DryRun,
  [string]$FakeAgent = '', [string]$TokenVar = 'Z0_SUB_TOKEN', [string]$TokenSchedule = '', [string]$BoxCheck = 'C:/z0-runs/s7/box-check.sh'
)
# Launches one round 4 runner chunk (ab-run.mjs --design r4) detached, in its toolchain's env, on a root laid out by the plan.
# Every refusal prints one line on stdout and exits 1 (3 for a pins mismatch), so a caller reads the reason from the output.
$ErrorActionPreference = 'Stop'
$POETRY = 'C:/z0-runs/r4/poetry-2.5.1'
$CLAUDE = 'C:/z0-runs/scored/bin/claude.exe'
$GITBASH = 'C:/Program Files/Git/bin/bash.exe'
$DEFAULT_BOX = 'C:/z0-runs/s7/box-check.sh'
# The names Get-S3xTool in C:/eval-authors/s3x-env.ps1 knows; any other throws there, after the box and pins checks.
$TOOLCHAINS = @('npm', 'pnpm', 'gradle', 'gradle17', 'gradle-android', 'maven', 'julia', 'ruby', 'rust', 'rust-ucrt', 'elixir', 'go', 'dotnet', 'python')

function Stop-Launch([string]$Message, [int]$Code = 1) { Write-Output $Message; exit $Code }
function Quote-Arg([string]$Value) { if ($Value -match '[\s"]') { '"' + ($Value -replace '"', '\"') + '"' } else { $Value } }

# A native program with both streams captured and no PowerShell error wrapping; the env is this process's.
function Invoke-Native([string]$Exe, [string[]]$ArgList, [string]$Cwd = '') {
  $info = New-Object System.Diagnostics.ProcessStartInfo
  $info.FileName = $Exe
  $info.Arguments = (($ArgList | ForEach-Object { Quote-Arg $_ }) -join ' ')
  $info.UseShellExecute = $false
  $info.RedirectStandardOutput = $true
  $info.RedirectStandardError = $true
  if ($Cwd) { $info.WorkingDirectory = $Cwd }
  $proc = [System.Diagnostics.Process]::Start($info)
  $out = $proc.StandardOutput.ReadToEndAsync()
  $err = $proc.StandardError.ReadToEndAsync()
  $proc.WaitForExit()
  @{ code = $proc.ExitCode; out = $out.Result; err = $err.Result }
}
function Lines([string]$Text) { @($Text -split "`r?`n" | Where-Object { $_ -ne '' }) }

$bound = $PSBoundParameters
if ($Root -cnotmatch '^[A-Z]:/' -or $Root -match '\\' -or $Root.EndsWith('/')) { Stop-Launch "-Root $Root is not in cygpath -m form (C:/dir, forward slashes, no trailing slash)" }
if ($Folder -cnotmatch '^[A-Z]:/' -or $Folder -match '\\' -or $Folder.EndsWith('/')) { Stop-Launch "-Folder $Folder is not in cygpath -m form (C:/dir, forward slashes, no trailing slash)" }
$dryRoot = Test-Path -LiteralPath "$Root/DRYRUN"
if ($dryRoot -and -not $FakeAgent) { Stop-Launch "$Root is a DRYRUN root: pass -FakeAgent <knobs file>, so no session is paid" }
if (-not $dryRoot) {
  if ($FakeAgent) { Stop-Launch "-FakeAgent is for a DRYRUN root; $Root has no DRYRUN file" }
  if ($bound.ContainsKey('BoxCheck')) { Stop-Launch "-BoxCheck is for a DRYRUN root; $Root runs the box's own check" }
}
if ($dryRoot -and $TokenSchedule) { Stop-Launch "-TokenSchedule is for a real root; a fake agent runs on its one fake token" }
$batchOnly = @('1', '2', 'raise')
if ($OnlySeed -and $batchOnly -notcontains $Batch) { Stop-Launch "-OnlySeed goes with batch 1, 2 or raise, not $Batch" }
if ($OnlySeed -and $OnlySeed -notmatch '^[1-9][0-9]*$') { Stop-Launch "-OnlySeed must be a positive whole number, got $OnlySeed" }
if ($TOOLCHAINS -notcontains $Toolchain) { Stop-Launch "-Toolchain $Toolchain is not one s3x-env.ps1 knows: $($TOOLCHAINS -join ', ')" }
if ($Attempt -lt 1) { Stop-Launch "-Attempt $Attempt must be 1 or more" }
if ($bound.ContainsKey('Retry') -and ($Retry -lt 2 -or $Retry -gt 5)) { Stop-Launch "-Retry $Retry must be 2, 3, 4 or 5; the first launch of a folder has no -a suffix, so a retry starts at 2" }
if ($Retry -eq 4 -and ($Batch -ne 'raise' -or $OnlySeed)) { Stop-Launch '-Retry 4 is for a raise first run only (Amendment J)' }
if ($Retry -eq 5 -and ($Batch -ne 'raise' -or $OnlySeed)) { Stop-Launch '-Retry 5 is for a raise first run only (Amendment K)' }
if ($Batch -eq 'effort' -and $Effort -eq 'medium') { Stop-Launch 'the effort batch runs low or high; pass -Effort low or -Effort high' }

# The folder is a function of the batch, so two launches never share one and a retry is named by its number.
$name = switch ($Batch) {
  'smoke' { "smoke/w$Attempt" }
  'pilot' { "pilot/$Key-p$Attempt" }
  'effort' { "effort/$Effort-p$Attempt" }
  '1' { 'batch1/' + $Key + $(if ($OnlySeed) { "-e$OnlySeed" } else { '-w1' }) }
  '2' { 'batch2/' + $Key + $(if ($OnlySeed) { "-e$OnlySeed" } else { '-w1' }) }
  'raise' { 'raise/' + $Key + $(if ($OnlySeed) { "-e$OnlySeed" } else { '-w2' }) }
}
if ($Retry -ge 2) { $name = "$name-a$Retry" }
$expected = "$Root/$name"
if ($Folder -ne $expected) { Stop-Launch "-Folder $Folder does not match the layout for batch $Batch; expected $expected" }
if (-not $Resume -and ((Test-Path -LiteralPath "$Folder/run") -or (Test-Path -LiteralPath "$Folder/run.log"))) { Stop-Launch "$Folder already holds a run (run/ or run.log); pick a new -Attempt or -Retry" }
if ($Resume -and -not (Test-Path -LiteralPath "$Folder/run/plan.json")) { Stop-Launch "-Resume needs the stopped run, and $Folder/run/plan.json is missing" }
if ($Resume -and -not (Test-Path -LiteralPath $Resume)) { Stop-Launch "-Resume $Resume does not exist; write the stop's evidence there first" }
if (($ResumeOf -or $BackupDir -or $CaptureDir -or $CheckpointDir) -and -not $Resume) { Stop-Launch '-ResumeOf, -BackupDir, -CaptureDir and -CheckpointDir go with -Resume only' }
if ($Resume -and -not $BackupDir) { Stop-Launch '-Resume needs -BackupDir, the folder the stopped run is copied to before any change' }
if ($ResumeOf -and -not (Test-Path -LiteralPath "$ResumeOf/dist" -PathType Container)) { Stop-Launch "-ResumeOf $ResumeOf holds no dist folder" }
if ($CaptureDir -and -not (Test-Path -LiteralPath $CaptureDir -PathType Container)) { Stop-Launch "-CaptureDir $CaptureDir is not a folder" }
if ($CheckpointDir -and -not (Test-Path -LiteralPath $CheckpointDir -PathType Container)) { Stop-Launch "-CheckpointDir $CheckpointDir is not a folder" }
if ($Retry -eq 4 -or $Retry -eq 5) {
  foreach ($marker in @("$Root/raise/done/$Key-w2", "$Root/raise/done/$Key")) {
    if (Test-Path -LiteralPath $marker) { Stop-Launch "$marker exists, so $Key is settled and -Retry $Retry would be read as its run (Amendment J or K)" }
  }
  $stale = $null
  $savedCheckout = $env:Z0_CHECKOUT
  try {
    $env:Z0_CHECKOUT = $Checkout
    for ($n = 3; $n -lt $Retry -and -not $stale; $n++) {
      $prevFolder = "$Root/raise/$Key-w2-a$n"
      $unit = Invoke-Native $GITBASH @("$($PSScriptRoot -replace '\\', '/')/s4-units.sh", 'unit_state', $prevFolder)
      $seen = (Lines $unit.out) -join ' '
      if ($seen -cne "state failed $prevFolder") {
        $found = if ($seen -cmatch '^state (\S+) ') { $Matches[1] } else { 'unreadable: ' + ((Lines ($unit.out + "`n" + $unit.err)) -join ' ') }
        $stale = "-Retry $Retry follows a failed attempt only; $prevFolder is in state $found (Amendment J or K)"
      }
    }
  } finally {
    $env:Z0_CHECKOUT = $savedCheckout
  }
  if ($stale) { Stop-Launch $stale }
}

$tasksDir = if (@('smoke', 'pilot', 'effort') -contains $Batch) { 'pilot-tasks' } else { 'tasks' }
$tasks = "$Root/$tasksDir/$Key/tasks-run.json"
$pins = if ($Effort -eq 'medium') { "$Root/pins-r4.json" } else { "$Root/pins-r4-effort-$Effort.json" }
$constraints = "$Root/pip-constraints.txt"
$node = (Get-Command node).Source

# A launch is the only step that spends plan usage, so only it measures the box; a dry run and a plan stop before that.
if (-not $DryRun -and -not $PlanOnly) {
  $boxScript = if ($dryRoot -and $bound.ContainsKey('BoxCheck')) { $BoxCheck } else { $DEFAULT_BOX }
  $box = Invoke-Native $GITBASH @($boxScript)
  if ($box.code -ne 0) {
    foreach ($l in (Lines ($box.out + "`n" + $box.err))) { Write-Output $l }
    Stop-Launch 'box check failed: reboot before a scored session'
  }
}

$pinsArgs = @("$Checkout/scripts/token-eval/z0-pins-check.mjs", '--pins', $pins, '--checkout', $Checkout, '--roles', "$Root/pin-roles.txt", '--poetry', $POETRY)
if ($ResumeOf) { $pinsArgs += '--resume-of', $ResumeOf }
$pinsRun = Invoke-Native $node $pinsArgs
if ($pinsRun.code -ne 0) {
  foreach ($l in (Lines ($pinsRun.out + "`n" + $pinsRun.err))) { Write-Output $l }
  Stop-Launch "pins check failed (exit $($pinsRun.code))" $(if ($pinsRun.code -eq 3) { 3 } else { 1 })
}

# The token: a real root reads the user variable, a DRYRUN root the knobs file's fake one, and neither is ever printed. A plan needs none.
$token = $null
$tokenSource = $null
if (-not $PlanOnly) {
  if ($dryRoot) {
    if (-not (Test-Path -LiteralPath $FakeAgent)) { Stop-Launch "-FakeAgent $FakeAgent does not exist" }
    $knobs = Get-Content -Raw -LiteralPath $FakeAgent | ConvertFrom-Json
    $token = if ($knobs.token) { [string]$knobs.token } else { 'fake-tok-placeholder' }
    $tokenSource = $token
  } else {
    $token = [Environment]::GetEnvironmentVariable($TokenVar, 'User')
    if (-not $token) { Stop-Launch "User env var $TokenVar is not set" }
    $tokenSource = "user env var $TokenVar"
  }
}

. 'C:/eval-authors/s3x-env.ps1'
Set-S3xEnv $Toolchain $Folder
# The runner gives each task its own venv, so the launcher's one venv and its Scripts folder must not be there.
$own = ($Folder -replace '/', '\') + '\venv\Scripts'
$env:PATH = (($env:PATH -split ';') | Where-Object { $_ -and ($_.TrimEnd('\') -ne $own) }) -join ';'
Remove-Item Env:VIRTUAL_ENV -ErrorAction SilentlyContinue

$out = if ($PlanOnly -and -not $Resume) { "$Folder/dry" } else { "$Folder/run" }
$a = @("$Checkout/scripts/token-eval/ab-run.mjs", '--tasks', $tasks, '--out', $out, '--design', 'r4', '--effort', $Effort, '--pins', $pins, '--arms', $Arms)
if ($Seeds) { $a += '--seeds', $Seeds }
if ($SeedRule) { $a += '--seed-rule', $SeedRule }
if ($MaxSeed) { $a += '--max-seed', $MaxSeed }
if ($OnlySeed) { $a += '--only-seed', $OnlySeed }
if ($MaxPosition) { $a += '--max-position', $MaxPosition }
$names = @((Get-S3xTool $Toolchain).env.Keys | Where-Object { $_ -ne 'VIRTUAL_ENV' } | Sort-Object)
foreach ($n in $names) { $a += '--pass-env', $n }
if ($Toolchain -eq 'python') { $a += '--venv', '--poetry', $POETRY, '--pip-constraint', $constraints }
if ($dryRoot) { $a += '--fake-agent', $FakeAgent } else {
  $a += '--claude-bin', $CLAUDE
  if ($TokenSchedule) { $a += '--token-schedule', $TokenSchedule, '--token-var', $TokenVar }
}
if ($Resume) { $a += '--resume', $Resume, '--backup-dir', $BackupDir }
if ($ResumeOf) { $a += '--resume-of', $ResumeOf }
if ($CaptureDir) { $a += '--capture-dir', $CaptureDir }
if ($CheckpointDir) { $a += '--checkpoint-dir', $CheckpointDir }

if ($DryRun) {
  Write-Output ('ab-run argv ' + (ConvertTo-Json -Compress -InputObject @($a)))
  Write-Output "token $tokenSource"
  exit 0
}
if ($PlanOnly) {
  New-Item -ItemType Directory -Force $Folder | Out-Null
  $plan = Invoke-Native $node (($a + '--dry-run'))
  foreach ($l in (Lines $plan.out)) { Write-Output $l }
  if ($plan.code -ne 0) { foreach ($l in (Lines $plan.err)) { Write-Output $l } }
  exit $plan.code
}

New-Item -ItemType Directory -Force $Folder | Out-Null
$env:CLAUDE_CODE_OAUTH_TOKEN = $token
$argText = @($a | ForEach-Object { Quote-Arg $_ })
$logBase = if ($Resume) { "$Folder/resume-" + (@(Get-ChildItem -LiteralPath $Folder -Filter 'resume-*.log').Count + 1) } else { "$Folder/run" }
$launchedAt = [DateTime]::UtcNow
$p = Start-Process -FilePath $node -ArgumentList $argText -RedirectStandardOutput "$logBase.log" -RedirectStandardError "$logBase.err" -WorkingDirectory $Folder -WindowStyle Hidden -PassThru
Remove-Item Env:CLAUDE_CODE_OAUTH_TOKEN
# Read now, since PowerShell 5.1 loses the exit code of a process whose handle it never took.
$handle = $p.Handle
$utf8 = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::AppendAllText((Split-Path -Parent $Folder) + '/pids.txt', "$Key $($p.Id) $Folder`n", $utf8)
Write-Output "run pid $($p.Id)"
$p.WaitForExit()
$code = $p.ExitCode
if ($Resume) {
  [System.IO.File]::WriteAllText("$logBase.exit.txt", "$code`n", $utf8)
  $accepted = "$Folder/run/resume.accepted"
  $mark = if (Test-Path -LiteralPath $accepted) { Get-Item -LiteralPath $accepted } else { $null }
  $holder = if ($mark -and $mark.LastWriteTimeUtc -ge $launchedAt) { (Get-Content -Raw -LiteralPath $accepted | ConvertFrom-Json).pid } else { $null }
  if ($holder -ne $p.Id -or (Test-Path -LiteralPath "$Folder/run/exit.txt")) { exit $code }
}
New-Item -ItemType Directory -Force "$Folder/run" | Out-Null
[System.IO.File]::WriteAllText("$Folder/run/exit.txt", "$code`n", $utf8)
exit $code
