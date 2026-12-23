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
Write-Host "Licensing step tests (PowerShell): $script:pass passed, $script:fail failed"
if ($script:fail -gt 0) { exit 1 }
