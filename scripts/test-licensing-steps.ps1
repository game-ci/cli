#
# Behavioural tests for the Windows licensing helper scripts
# (dist/platforms/windows/licensing_method.ps1 - the *container* set - and
# dist/platforms/windows/steps/licensing_method.ps1 - the native host-mode
# set).
#
# Sibling of scripts/test-licensing-steps.sh, which covers the same ground
# for ubuntu/mac. No PowerShell test harness existed for these two files
# before game-ci/cli#256, which changed real behaviour in the container set
# (unifying its precedence order and return-strategy catch-all with the other
# three platforms) - a syntax check alone would not have caught a mistake in
# that change.
#
# Env vars are cleared before each case via Remove-Item so a stray value left
# over from a previous case (or the ambient environment) can't change which
# branch a later case takes.

$ErrorActionPreference = 'Stop'
$repoRoot = Resolve-Path (Join-Path $PSScriptRoot '..')
$containerScript = Join-Path $repoRoot 'dist/platforms/windows/licensing_method.ps1'
$stepsScript = Join-Path $repoRoot 'dist/platforms/windows/steps/licensing_method.ps1'

# The retry knobs are in this list for the same reason as the credentials, and
# they were added when a review pointed out the gap: an ambient
# UNITY_LICENSE_RETRY_DELAY_SECONDS changes what Get-UnityLicenseRetryDelay
# returns, so the baseline delay assertions below would grade the parent
# environment rather than the script. Clearing them here also means the
# Clear-LicenseEnv after the tunability case actually undoes the value that
# case set, instead of leaving it for whatever runs next.
$licenseVars = @(
  'UNITY_LICENSING_METHOD', 'UNITY_SERIAL', 'UNITY_LICENSE', 'UNITY_LICENSE_FILE',
  'UNITY_LICENSING_SERVER', 'UNITY_EMAIL', 'UNITY_PASSWORD', 'GAME_CI_ACTIVATED_VIA',
  'UNITY_LICENSE_RETRY_DELAY_SECONDS', 'UNITY_LICENSE_RETRY_MAX_ATTEMPTS'
)

function Clear-LicenseEnv {
  foreach ($name in $licenseVars) {
    Remove-Item "Env:$name" -ErrorAction SilentlyContinue
  }
}

$script:pass = 0
$script:fail = 0

function Check {
  param([string]$Name, $Actual, $Expected)
  if ($Actual -eq $Expected) {
    Write-Host "  PASS $Name"
    $script:pass++
  } else {
    Write-Host "  FAIL $Name"
    Write-Host "       expected: $Expected"
    Write-Host "       actual:   $Actual"
    $script:fail++
  }
}

function CheckContains {
  param([string]$Name, [string]$Haystack, [string]$Needle)
  if ($Haystack -like "*$Needle*") {
    Write-Host "  PASS $Name"
    $script:pass++
  } else {
    Write-Host "  FAIL $Name"
    Write-Host "       expected to contain: $Needle"
    Write-Host "       actual:              $Haystack"
    $script:fail++
  }
}

function CheckNotContains {
  param([string]$Name, [string]$Haystack, [string]$Needle)
  if ($Haystack -notlike "*$Needle*") {
    Write-Host "  PASS $Name"
    $script:pass++
  } else {
    Write-Host "  FAIL $Name (unexpectedly contained: $Needle)"
    $script:fail++
  }
}

# Runs $Method in a fresh child pwsh process (dot-sourcing $Script first) so
# each case gets a clean function/variable scope, and captures stdout+stderr
# together the way a real CI log would show them.
function RunMethod {
  param([string]$Script, [string]$Method)
  $out = & pwsh -NoProfile -Command "`$ErrorActionPreference = 'Stop'; . '$Script'; $Method" 2>&1
  return ($out | Out-String).Trim()
}

# The return value itself, as a real `$x = Get-UnityLicensingMethod` caller
# would see it: Write-Host bypasses the pipeline entirely in normal use, but
# RunMethod's process-level capture mixes it in with the actual return value,
# so exact-match checks need this - the last line - not the combined blob
# CheckContains/CheckNotContains below deliberately want instead.
function LastLine {
  param([string]$Combined)
  $lines = $Combined -split "`r?`n"
  return $lines[-1]
}

foreach ($set in @(
    @{ Name = 'container'; Script = $containerScript },
    @{ Name = 'steps'; Script = $stepsScript }
  )) {
  $name = $set.Name
  $scriptPath = $set.Script

  Write-Host "Licensing method precedence ($name)"

  Clear-LicenseEnv
  $Env:UNITY_LICENSE = '<License/>'
  Check "$name`: a bare .ulf resolves to file" (LastLine (RunMethod $scriptPath 'Get-UnityLicensingMethod')) 'file'

  Clear-LicenseEnv
  $Env:UNITY_SERIAL = 'F4-XXXX'; $Env:UNITY_EMAIL = 'ci@example.com'; $Env:UNITY_PASSWORD = 'pw123456'
  Check "$name`: a complete serial triple resolves to serial" (LastLine (RunMethod $scriptPath 'Get-UnityLicensingMethod')) 'serial'

  Clear-LicenseEnv
  $Env:UNITY_LICENSE = '<License/>'; $Env:UNITY_SERIAL = 'F4-XXXX'
  $Env:UNITY_EMAIL = 'ci@example.com'; $Env:UNITY_PASSWORD = 'pw123456'
  Check "$name`: a complete serial triple beats a .ulf" (LastLine (RunMethod $scriptPath 'Get-UnityLicensingMethod')) 'serial'

  Clear-LicenseEnv
  $Env:UNITY_SERIAL = 'F4-XXXX'; $Env:UNITY_EMAIL = 'ci@example.com'; $Env:UNITY_PASSWORD = 'pw123456'
  $Env:UNITY_LICENSING_SERVER = 'http://ls:8080'
  Check "$name`: a complete serial triple beats a licensing server" (LastLine (RunMethod $scriptPath 'Get-UnityLicensingMethod')) 'serial'

  Clear-LicenseEnv
  $Env:UNITY_LICENSING_SERVER = 'http://ls:8080'
  Check "$name`: a bare licensing server resolves to floating" (LastLine (RunMethod $scriptPath 'Get-UnityLicensingMethod')) 'floating'

  Clear-LicenseEnv
  $Env:UNITY_EMAIL = 'ci@example.com'; $Env:UNITY_PASSWORD = 'pw123456'
  Check "$name`: email+password alone resolves to personal" (LastLine (RunMethod $scriptPath 'Get-UnityLicensingMethod')) 'personal'

  Clear-LicenseEnv
  Check "$name`: no usable credentials resolves to empty (not a doomed serial attempt)" (LastLine (RunMethod $scriptPath 'Get-UnityLicensingMethod')) ''

  Clear-LicenseEnv
  $Env:UNITY_LICENSING_METHOD = 'file'; $Env:UNITY_EMAIL = 'ci@example.com'; $Env:UNITY_PASSWORD = 'pw123456'
  Check "$name`: an explicit method always wins" (LastLine (RunMethod $scriptPath 'Get-UnityLicensingMethod')) 'file'

  Write-Host "Licensing return strategy ($name)"

  Clear-LicenseEnv
  $Env:UNITY_EMAIL = 'ci@example.com'; $Env:UNITY_PASSWORD = 'pw123456'
  Check "$name`: personal activation returns a personal seat" (LastLine (RunMethod $scriptPath 'Get-UnityLicenseReturnStrategy')) 'personal'

  Clear-LicenseEnv
  $Env:UNITY_LICENSE = '<License/>'
  Check "$name`: a .ulf has nothing to return" (LastLine (RunMethod $scriptPath 'Get-UnityLicenseReturnStrategy')) ''

  Clear-LicenseEnv
  Check "$name`: no usable credentials returns nothing (not a doomed serial return)" (LastLine (RunMethod $scriptPath 'Get-UnityLicenseReturnStrategy')) ''

  Write-Host "File-to-personal fallback return strategy ($name)"

  # activate.ps1's fallback (see its own comment) sets GAME_CI_ACTIVATED_VIA
  # when a .ulf's machine binding doesn't match this machine and it falls
  # back to activating through the account instead - the return step must
  # follow that, not the static env vars, which still say "file" (nothing to
  # return) and would silently leak the seat the fallback actually consumed.
  Clear-LicenseEnv
  $Env:UNITY_LICENSE = '<License/>'; $Env:GAME_CI_ACTIVATED_VIA = 'personal'
  Check "$name`: a successful fallback returns a personal seat, not nothing" `
    (LastLine (RunMethod $scriptPath 'Get-UnityLicenseReturnStrategy')) 'personal'

  Clear-LicenseEnv
  $Env:UNITY_LICENSE = '<License/>'
  Check "$name`: without the fallback marker, a .ulf still has nothing to return" `
    (LastLine (RunMethod $scriptPath 'Get-UnityLicenseReturnStrategy')) ''

  Write-Host "Ambiguous licensing method warning ($name)"

  Clear-LicenseEnv
  $Env:UNITY_LICENSE = '<License/>'; $Env:UNITY_SERIAL = 'F4-XXXX'
  $Env:UNITY_EMAIL = 'ci@example.com'; $Env:UNITY_PASSWORD = 'pw123456'
  $out = RunMethod $scriptPath 'Get-UnityLicensingMethod'
  CheckContains "$name`: warns when a .ulf is overridden by a complete serial triple" $out `
    "A Unity license file (.ulf) was provided, but 'serial' activation is being used instead"

  Clear-LicenseEnv
  $Env:UNITY_SERIAL = 'F4-XXXX'; $Env:UNITY_LICENSING_SERVER = 'http://ls:8080'
  $out = RunMethod $scriptPath 'Get-UnityLicensingMethod'
  CheckContains "$name`: warns when a bare serial is overridden by floating" $out `
    "UNITY_SERIAL was provided, but 'floating' activation is being used instead"

  Clear-LicenseEnv
  $Env:UNITY_SERIAL = 'F4-XXXX'; $Env:UNITY_EMAIL = 'ci@example.com'; $Env:UNITY_PASSWORD = 'pw123456'
  $out = RunMethod $scriptPath 'Get-UnityLicensingMethod'
  CheckNotContains "$name`: does not warn when a complete serial triple is the only thing given" $out '##[warning]'

  Clear-LicenseEnv
  $Env:UNITY_LICENSING_METHOD = 'file'; $Env:UNITY_EMAIL = 'ci@example.com'; $Env:UNITY_PASSWORD = 'pw123456'
  $out = RunMethod $scriptPath 'Get-UnityLicensingMethod'
  CheckNotContains "$name`: does not warn when an explicit UNITY_LICENSING_METHOD is set" $out '##[warning]'
}

Clear-LicenseEnv

Write-Host ""
Write-Host "Retrying a known-transient failure"
# The retry policy - how long to wait and what to tell the user - lives in one
# place now (Get-UnityLicenseRetryDelay / Write-UnityLicenseRetryNotice in
# resolve_unity_path.ps1), and these assertions are what make that safe to rely
# on. The notice is a ::warning:: rather than a plain Write-Host so it reaches
# the Actions UI: retrying is a decision the tool makes on the user's behalf,
# and a run that silently retries for five minutes and then succeeds looks
# exactly like a run that was never in trouble.
$retryHelpers = Join-Path $repoRoot 'dist/platforms/windows/steps/resolve_unity_path.ps1'

# RunMethod's shape: a child process, because the notice is written with
# Write-Host, which bypasses the pipeline in-process and would not be captured.
function RunRetryHelpers {
  param([string]$Body)
  $out = & pwsh -NoProfile -Command "`$ErrorActionPreference = 'Stop'; . '$retryHelpers'; $Body" 2>&1
  return ($out | Out-String).Trim()
}

# Both sets have their own copy, and the waits vary, so each is sampled.
foreach ($helpers in 'steps/resolve_unity_path.ps1', 'licensing_method.ps1') {
  $retryHelpers = Join-Path $repoRoot "dist/platforms/windows/$helpers"
  foreach ($case in @(
      @{ Name = 'the first wait is about 20s, and differs between jobs'; Attempt = 1; Base = ''; Least = 10; Most = 30 },
      @{ Name = 'the next is about 40s'; Attempt = 2; Base = ''; Least = 20; Most = 60 },
      @{ Name = 'and the wait stays there, so a job keeps getting its turn'; Attempt = 11; Base = ''; Least = 20; Most = 60 },
      @{ Name = 'the whole window is tunable without editing the scripts'; Attempt = 3; Base = '2'; Least = 2; Most = 6 }
    )) {
    Clear-LicenseEnv
    $Env:UNITY_LICENSE_RETRY_DELAY_SECONDS = $case.Base
    $range = (RunRetryHelpers "`$d = 1..200 | ForEach-Object { Get-UnityLicenseRetryDelay -Attempt $($case.Attempt) } | Measure-Object -Minimum -Maximum; `"`$(`$d.Minimum) `$(`$d.Maximum)`"") -split ' '
    $within = [int]$range[0] -ge $case.Least -and [int]$range[1] -le $case.Most -and
      ([int]$range[1] - [int]$range[0]) * 2 -ge ($case.Most - $case.Least)
    Check "$helpers`: $($case.Name) (saw $range)" $within $true
  }
}
Clear-LicenseEnv

Write-Host "Refused logins"
foreach ($helpers in 'steps/licensing_method.ps1', 'licensing_method.ps1') {
  $retryHelpers = Join-Path $repoRoot "dist/platforms/windows/$helpers"
  $refused = RunRetryHelpers "Write-RefusedLoginHelp -LogText 'request `"https://core.cloud.unity3d.com/api/login`", HTTP error code 401'"
  CheckContains "$helpers`: a refused login names the limit on logins" $refused '::error::Unity refused the login (HTTP error code 401)'
  Check "$helpers`: another failure does not" (RunRetryHelpers "Write-RefusedLoginHelp -LogText 'License is not active'") ''
}
$retryHelpers = Join-Path $repoRoot 'dist/platforms/windows/steps/resolve_unity_path.ps1'

$notice = RunRetryHelpers "Write-UnityLicenseRetryNotice -What 'Unity activation' -Attempt 2 -Max 5 -Delay 40"
CheckContains "the notice is an annotation, so it reaches the Actions UI" $notice '::warning::'
CheckContains "and names what was being done" $notice 'Unity activation'
CheckContains "and which attempt this is" $notice '(attempt 2 of 5)'
CheckContains "and that it is not the user's fault" $notice "rather than anything wrong with your project or credentials"
CheckContains "and how long until it tries again" $notice 'retry in 40s'
Write-Host ""
Write-Host "Seat assigned, licence file missing"
# Unity 6000.x sometimes assigns the seat and then fails to write the
# entitlement licence file, printing the same "No license activation found for
# this computer" line that 2020.3.49f1's client prints when it assigned nothing.
# The first is transient and retried, the second fails at once. See
# unity_personal_client_outcome in dist/platforms/ubuntu/steps/licensing_method.sh.
$fixtures = Join-Path $repoRoot 'scripts/fixtures/licensing'
$missingFixture = Join-Path $fixtures '6000.x-personal-client-route-seat-assigned-license-file-missing.log'
$grantedFixture = Join-Path $fixtures 'personal-client-route-seat-assigned.log'
$noSeatFixture = Join-Path $fixtures '2020.3.49f1-personal-client-route-no-seat.log'

# The fixtures' '#' headers describe the failure in Unity's own words, so they
# contain the strings being classified - only the log lines are fed in.
function Get-FixtureLog {
  param([string]$Path)
  return ((Get-Content $Path | Where-Object { $_ -notmatch '^#' }) -join "`n")
}

foreach ($set in @(
    @{ Name = 'container'; Script = $containerScript },
    @{ Name = 'steps'; Script = $stepsScript }
  )) {
  foreach ($case in @(
      @{ Fixture = $missingFixture; Expected = 'license-file-missing' },
      @{ Fixture = $noSeatFixture; Expected = 'no-seat' },
      @{ Fixture = $grantedFixture; Expected = 'ok' }
    )) {
    $logFile = Join-Path ([IO.Path]::GetTempPath()) "outcome-$PID.log"
    Set-Content -Path $logFile -Value (Get-FixtureLog $case.Fixture)
    $outcome = LastLine (RunMethod $set.Script "Get-UnityPersonalClientOutcome -LogText (Get-Content -Raw '$logFile')")
    Check "$($set.Name): Get-UnityPersonalClientOutcome classifies $(Split-Path -Leaf $case.Fixture)" $outcome $case.Expected
    Remove-Item -Force $logFile
  }
}

# The activation scripts themselves, run on this pwsh against a stub client
# that plays back one fixture per call (the last once the list runs out) and
# always exits 0, as the real client does for both failures under test.
#
# The stub is a bash script, so this part runs on Linux and macOS pwsh only (CI
# runs it on ubuntu-latest). On Windows it is skipped and the classifier cases
# above still run, so the suite stays usable there.
if ($IsWindows) {
  Write-Host '  SKIP activation script cases: the stub client needs bash (non-Windows pwsh)'
} else {
$activateWork = Join-Path ([IO.Path]::GetTempPath()) "licensing-activate-$PID"
$unityRoot = Join-Path $activateWork 'unity'
$clientDir = Join-Path $unityRoot 'Editor/Data/Resources/Licensing/Client'
New-Item -ItemType Directory -Force -Path $clientDir | Out-Null
$clientStub = Join-Path $clientDir 'Unity.Licensing.Client.exe'
Set-Content -Path $clientStub -Value @'
#!/usr/bin/env bash
if [ "$1" = "--help" ]; then
  echo "  --include-personal (Default: false) Include personal license"
  exit 0
fi
echo "CLIENT $*" >> "$ARGV_LOG"
call="$(grep -c '^CLIENT' "$ARGV_LOG")"
# Newline-separated, so a checkout path with spaces stays one argument.
IFS=$'\n'
set -f
set -- $STUB_LOG_SEQUENCE
[ "$call" -gt "$#" ] && call="$#"
grep -v '^#' "${!call}"
exit 0
'@
chmod +x $clientStub
# steps/activate.ps1 resolves the editor before it picks a strategy, so one has
# to exist even though the personal route never runs it.
Set-Content -Path (Join-Path $unityRoot 'Editor/Unity.exe') -Value "#!/usr/bin/env bash`nexit 1"
chmod +x (Join-Path $unityRoot 'Editor/Unity.exe')
$activateDir = Join-Path $activateWork 'activate'
New-Item -ItemType Directory -Force -Path $activateDir | Out-Null
$argvLog = Join-Path $activateWork 'argv.log'

function Invoke-Activate {
  param([string]$Script, [string]$Sequence)
  Clear-LicenseEnv
  Set-Content -Path $argvLog -Value $null
  $Env:UNITY_EMAIL = 'ci@example.com'; $Env:UNITY_PASSWORD = 'pw123456'
  $Env:UNITY_LICENSE_RETRY_MAX_ATTEMPTS = '3'; $Env:UNITY_LICENSE_RETRY_DELAY_SECONDS = '0'
  $Env:UNITY_PATH = $unityRoot; $Env:ACTIVATE_LICENSE_PATH = $activateDir
  $Env:ARGV_LOG = $argvLog; $Env:STUB_LOG_SEQUENCE = $Sequence
  $out = & pwsh -NoProfile -File $Script 2>&1
  $status = $LASTEXITCODE
  $calls = @(Get-Content $argvLog | Where-Object { $_ -like 'CLIENT*' }).Count
  Clear-LicenseEnv
  foreach ($name in 'UNITY_PATH', 'ACTIVATE_LICENSE_PATH', 'ARGV_LOG', 'STUB_LOG_SEQUENCE') {
    Remove-Item "Env:$name" -ErrorAction SilentlyContinue
  }
  return @{ Output = ($out | Out-String); Status = $status; Calls = $calls }
}

foreach ($set in @(
    @{ Name = 'container'; Script = (Join-Path $repoRoot 'dist/platforms/windows/activate.ps1') },
    @{ Name = 'steps'; Script = (Join-Path $repoRoot 'dist/platforms/windows/steps/activate.ps1') }
  )) {
  $name = $set.Name

  $r = Invoke-Activate $set.Script "$missingFixture`n$grantedFixture"
  CheckContains "$name`: a missing licence file after ASSIGN_SEAT is retried" $r.Output `
    '::warning::Personal activation hit a known-transient Unity licensing error (attempt 1 of 3)'
  Check "$name`: and the client runs again" $r.Calls 2
  CheckContains "$name`: and the retry succeeds" $r.Output 'Activation complete.'
  Check "$name`: with a zero exit status" $r.Status 0

  $r = Invoke-Activate $set.Script "$missingFixture"
  Check "$name`: a licence file missing every time uses every attempt" $r.Calls 3
  CheckNotContains "$name`: and announces no attempt it will not make" $r.Output '(attempt 3 of 3)'
  CheckContains "$name`: then says what happened" $r.Output `
    'Unity assigned a Personal seat, but wrote no licence file.'
  CheckContains "$name`: and that the seat may still be held" $r.Output 'The seat may still be held'
  CheckNotContains "$name`: and does not claim that there was no seat" $r.Output 'assigned no seat'
  CheckNotContains "$name`: and does not report success" $r.Output 'Activation complete.'
  Check "$name`: and exits non-zero" ($r.Status -ne 0) $true

  # Also the container set's regression: its guard used to read a variable the
  # script never set, so this run reported success.
  $r = Invoke-Activate $set.Script "$noSeatFixture`n$grantedFixture"
  Check "$name`: no seat assigned is not retried" $r.Calls 1
  CheckNotContains "$name`: and announces no retry" $r.Output 'known-transient'
  CheckContains "$name`: and fails with the no-seat error" $r.Output `
    'Unity processed the activation request but assigned no seat.'
  Check "$name`: and exits non-zero" ($r.Status -ne 0) $true
}

# The container set's .ulf fallback: a machine-binding mismatch falls back to
# the account, and entrypoint.ps1 returns the licence in a finally block even
# when activation failed. A seat assigned without a licence file must still
# leave the marker that makes that return step release it.
$unityExe = Join-Path $unityRoot 'Editor/Unity.exe'
Set-Content -Path $unityExe -Value "#!/usr/bin/env bash`necho `"Machine bindings don't match`"`nexit 1"
chmod +x $unityExe
$containerActivate = Join-Path $repoRoot 'dist/platforms/windows/activate.ps1'
foreach ($case in @(
    @{ Sequence = "$missingFixture"; Expected = 'personal'; What = 'a seat assigned on every attempt but never usable' },
    @{ Sequence = "$noSeatFixture"; Expected = ''; What = 'no seat assigned' }
  )) {
  Clear-LicenseEnv
  Set-Content -Path $argvLog -Value $null
  $Env:UNITY_LICENSE = '<License/>'
  $Env:UNITY_EMAIL = 'ci@example.com'; $Env:UNITY_PASSWORD = 'pw123456'
  $Env:UNITY_LICENSE_RETRY_MAX_ATTEMPTS = '2'; $Env:UNITY_LICENSE_RETRY_DELAY_SECONDS = '0'
  $Env:UNITY_PATH = $unityRoot; $Env:ACTIVATE_LICENSE_PATH = $activateDir
  $Env:ARGV_LOG = $argvLog; $Env:STUB_LOG_SEQUENCE = $case.Sequence
  $out = & pwsh -NoProfile -Command "& '$containerActivate' *> `$null; Write-Output `"MARKER=`$Env:GAME_CI_ACTIVATED_VIA`"" 2>&1
  Clear-LicenseEnv
  foreach ($name in 'UNITY_PATH', 'ACTIVATE_LICENSE_PATH', 'ARGV_LOG', 'STUB_LOG_SEQUENCE') {
    Remove-Item "Env:$name" -ErrorAction SilentlyContinue
  }
  Check "container: a failed .ulf fallback after $($case.What) leaves GAME_CI_ACTIVATED_VIA='$($case.Expected)'" `
    (LastLine (($out | Out-String).Trim())) "MARKER=$($case.Expected)"
}

Remove-Item -Recurse -Force $activateWork
}

Write-Host ""
Write-Host "Licensing step tests (PowerShell): $script:pass passed, $script:fail failed"
if ($script:fail -gt 0) { exit 1 }
# Explicit, because CI's pwsh wrapper exits with $LASTEXITCODE - the status of
# the last native command, which above is an activation that is meant to fail.
exit 0
