param(
  [Parameter(Mandatory)][string]$Evidence,
  [string]$LaunchLine = '', [string]$DriveLog = '', [string]$Folder = '', [string[]]$RunFlags = @(),
  [string]$Checkout = '', [string]$TokenSchedule = '', [string]$TokenVar = '', [string]$CaptureDir = '', [string]$BackupDir = 'C:/z0-backup', [string]$CheckpointDir = '',
  [switch]$DryRun, [switch]$PrintOnly
)
$ErrorActionPreference = 'Stop'
$SWITCHES = @('PlanOnly', 'DryRun')
$DROPPED = @('PlanOnly', 'DryRun', 'Resume', 'ResumeOf', 'BackupDir', 'CaptureDir', 'CheckpointDir')

function Stop-Resume([string]$Message) { Write-Output $Message; exit 1 }

function Flags-Of([string]$Line) {
  if ($Line -notmatch '\blaunch \S+ pid \d+ (-.*)$') { Stop-Resume "not a launch line (want '<date> <time> launch <name> pid <pid> <s4-run flags>'): $Line" }
  @($Matches[1].Trim() -split ' +')
}

function Pairs-Of([string[]]$Flat) {
  $pairs = New-Object System.Collections.ArrayList
  for ($i = 0; $i -lt $Flat.Count; $i++) {
    $tok = $Flat[$i]
    if ($tok -notmatch '^-([A-Za-z]+)$') { Stop-Resume "flag $($i + 1) is '$tok', not a -Name" }
    $name = $Matches[1]
    if ($SWITCHES -contains $name) { [void]$pairs.Add(@($name, $null)); continue }
    if ($i + 1 -ge $Flat.Count) { Stop-Resume "-$name has no value" }
    [void]$pairs.Add(@($name, $Flat[++$i]))
  }
  , $pairs
}

function Value-Of($Pairs, [string]$Name) {
  foreach ($p in $Pairs) { if ($p[0] -eq $Name) { return $p[1] } }
  ''
}

function Set-Pair($Pairs, [string]$Name, [string]$Value) {
  foreach ($p in $Pairs) { if ($p[0] -eq $Name) { $p[1] = $Value; return } }
  [void]$Pairs.Add(@($Name, $Value))
}

$sources = @([bool]$LaunchLine, [bool]$DriveLog, ($RunFlags.Count -gt 0)) | Where-Object { $_ }
if (@($sources).Count -ne 1) { Stop-Resume 'pass one of -LaunchLine, -DriveLog (with -Folder) or -RunFlags' }
if (-not (Test-Path -LiteralPath $Evidence)) { Stop-Resume "-Evidence $Evidence does not exist; write the stop's error text and the watchdog lines there first" }
$Evidence = (Resolve-Path -LiteralPath $Evidence).Path -replace '\\', '/'

$flat = if ($RunFlags.Count) { $RunFlags } elseif ($LaunchLine) { Flags-Of $LaunchLine } else {
  if (-not $Folder) { Stop-Resume '-DriveLog needs -Folder, the stopped unit folder' }
  if (-not (Test-Path -LiteralPath $DriveLog)) { Stop-Resume "-DriveLog $DriveLog does not exist" }
  $mine = @(Get-Content -LiteralPath $DriveLog | Where-Object { $_ -match '\blaunch \S+ pid \d+ ' -and (" $_ ").Contains(" -Folder $Folder ") })
  if (-not $mine.Count) { Stop-Resume "$DriveLog has no launch line for -Folder $Folder" }
  Flags-Of $mine[-1]
}
$pairs = Pairs-Of $flat
$kept = New-Object System.Collections.ArrayList
foreach ($p in $pairs) { if ($DROPPED -notcontains $p[0]) { [void]$kept.Add($p) } }
$folderOf = @($kept | Where-Object { $_[0] -eq 'Folder' })
if ($folderOf.Count -ne 1) { Stop-Resume 'the launch flags name no single -Folder' }
if ($Folder -and $folderOf[0][1] -ne $Folder) { Stop-Resume "the launch flags are for $($folderOf[0][1]), not -Folder $Folder" }
$runCheckout = Value-Of $kept 'Checkout'
$root = Value-Of $kept 'Root'
if (-not $runCheckout -or -not $root) { Stop-Resume 'the launch flags name no -Checkout or no -Root' }
if ($CaptureDir -and -not (Test-Path -LiteralPath $CaptureDir -PathType Container)) { Stop-Resume "-CaptureDir $CaptureDir is not a folder" }
if ($CheckpointDir -and -not (Test-Path -LiteralPath $CheckpointDir -PathType Container)) { Stop-Resume "-CheckpointDir $CheckpointDir is not a folder" }
if (-not (Test-Path -LiteralPath "$runCheckout/dist" -PathType Container)) { Stop-Resume "the stopped run's checkout $runCheckout holds no dist folder to check the resume build against" }
if ($Checkout) { Set-Pair $kept 'Checkout' $Checkout }
if ($TokenSchedule) { Set-Pair $kept 'TokenSchedule' $TokenSchedule }
if ($TokenVar) { Set-Pair $kept 'TokenVar' $TokenVar }
Set-Pair $kept 'Resume' $Evidence
Set-Pair $kept 'ResumeOf' $runCheckout
Set-Pair $kept 'BackupDir' $BackupDir
if ($CaptureDir) { Set-Pair $kept 'CaptureDir' $CaptureDir }
if ($CheckpointDir) { Set-Pair $kept 'CheckpointDir' $CheckpointDir }
if ($DryRun) { [void]$kept.Add(@('PlanOnly', $null)) }

$args2 = @()
foreach ($p in $kept) { $args2 += "-$($p[0])"; if ($null -ne $p[1]) { $args2 += $p[1] } }
if ($PrintOnly) {
  Write-Output ('s4-run flags ' + (ConvertTo-Json -Compress -InputObject @($args2)))
  exit 0
}
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$PSScriptRoot/r4-launch/s4-run.ps1" @args2
exit $LASTEXITCODE
