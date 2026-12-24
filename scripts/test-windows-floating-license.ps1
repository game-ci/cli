#
# Tests that a floating licence acquired on Windows is the one handed back.
#
# Runs activate.ps1 then return_license.ps1 of both Windows sets, the container
# set (dist/platforms/windows, called the way entrypoint.ps1 calls it) and the
# native host-mode set (dist/platforms/windows/steps, dot-sourced the way
# runsteps.ps1 does), against a stub Unity.Licensing.Client. The return must
# carry the lease token from the acquire output (cli#365).
#
# Then the same as two processes, as `game-ci activate` and `game-ci
# return-license` are (cli#371): the lease is recorded, a return that fails is
# reported, and no log shows the whole token.
#
# No Unity, no Docker, no network.

$ErrorActionPreference = 'Stop'
$repoRoot = Resolve-Path (Join-Path $PSScriptRoot '..')

$script:pass = 0
$script:fail = 0

# Several values never pass as one: -eq on an array would pass when any of
# them matched, so a wrong second return would go unseen.
function Check {
  param([string]$Name, $Actual, $Expected)
  $Actual = @($Actual) -join "`n"
  if ($Actual -ceq "$Expected") {
    Write-Host "  PASS $Name"
    $script:pass++
  } else {
    Write-Host "  FAIL $Name"
    Write-Host "       expected: $Expected"
    Write-Host "       actual:   $Actual"
    $script:fail++
  }
}

$work = Join-Path ([IO.Path]::GetTempPath()) "windows-floating-license-$PID"
$argvLog = Join-Path $work 'licensing-client-argv.txt'
$activationDir = Join-Path $work 'activation'
try {
  New-Item -ItemType Directory -Force -Path $activationDir | Out-Null

  $token = 'e8b1afba-895d-4c54-aa50-5eadcc4d95a7'
  $maskedToken = 'e8b1afba***'
  $expiresLocal = '2026-12-22T18:39:43.5455395+01:00'

  # A stand-in for Unity.Licensing.Client.exe. Each launch appends its argv, one
  # line, to $STUB_ARGV_LOG. Its messages are Unity.Licensing.Client.dll's own
  # format strings:
  # AcquireFloatingLease state: "{0}" with token: "{1}" expires at: "{2:O}" (in local time: "{3:O}")
  # Successfully returned {0:G} license lease {1} to server
  # Like the licensing server, it only takes back the lease it handed out: any
  # other token fails with exit code 21, "Returning floating lease failed".
  # STUB_REFUSE fails the call it names, with the token in the message.
  $unityRoot = Join-Path $work 'unity'
  $clientDir = Join-Path $unityRoot 'Editor/Data/Resources/Licensing/Client'
  New-Item -ItemType Directory -Force -Path $clientDir | Out-Null
  $stubClient = Join-Path $clientDir 'Unity.Licensing.Client.exe'
  Set-Content -Path $stubClient -Value @"
#!/usr/bin/env bash
printf '%s|' "`$@" >> "`$STUB_ARGV_LOG"
echo >> "`$STUB_ARGV_LOG"
if [ "`${STUB_REFUSE:-}" = "`$1" ]; then
  echo "Refused `$*"
  exit 13
fi
case "`$1" in
  --acquire-floating)
    echo 'Trying to acquire floating license from: https://license.example ...'
    echo 'AcquireFloatingLease state: "Created" with token: "$token" expires at: "2026-12-22T17:39:43.5455395Z" (in local time: "$expiresLocal")'
    if [ "`${STUB_REFUSE:-}" = licence ]; then echo 'Could not download floating license.'; exit 13; fi
    ;;
  --return-floating)
    if [ "`$2" != '$token' ]; then
      echo "An error occurred while returning Floating license lease `$2 to server. Reason: License lease not found for token: `$2"
      exit 21
    fi
    echo "Successfully returned Floating license lease `$2 to server"
    ;;
esac
exit 0
"@
  chmod +x $stubClient
  # The host set looks for the editor before it looks for the licensing client.
  New-Item -ItemType File -Force -Path (Join-Path $unityRoot 'Editor/Unity.exe') | Out-Null

  $licenseVars = @(
    'UNITY_LICENSING_METHOD', 'UNITY_SERIAL', 'UNITY_LICENSE', 'UNITY_LICENSE_FILE',
    'UNITY_LICENSING_SERVER', 'UNITY_EMAIL', 'UNITY_PASSWORD', 'GAME_CI_ACTIVATED_VIA',
    'UNITY_LICENSE_RETRY_DELAY_SECONDS', 'UNITY_LICENSE_RETRY_MAX_ATTEMPTS', 'STEPS_DIR',
    'FLOATING_LICENSE', 'FLOATING_LEASES_DIR', 'STUB_REFUSE', 'ACTIVATE_ONLY', 'RETURN_LICENSE_ONLY'
  )
  foreach ($name in $licenseVars) {
    Remove-Item "Env:$name" -ErrorAction SilentlyContinue
  }
  $Env:UNITY_LICENSING_SERVER = 'https://license.example'
  $Env:UNITY_PATH = $unityRoot
  $Env:ACTIVATE_LICENSE_PATH = $activationDir
  $Env:STUB_ARGV_LOG = $argvLog

  # Activates, then returns, in one child session, so the lease the activation
  # leaves in $global:FLOATING_LICENSE is the one the return reads. Neither
  # script exits non-zero on every failure: activation leaves its verdict in
  # $global:UNITY_EXIT_CODE, and a failed return only prints a warning. So the
  # child exits 10 when activation failed, and the checks below read the return's
  # output, not the child's exit code alone.
  function Invoke-ActivateThenReturn {
    param([string]$ScriptsDir, [string]$Invocation)
    Remove-Item $argvLog -ErrorAction SilentlyContinue
    # Doubled apostrophes keep a checkout path with one inside its quotes.
    $activate = (Join-Path $ScriptsDir 'activate.ps1').Replace("'", "''")
    $return = (Join-Path $ScriptsDir 'return_license.ps1').Replace("'", "''")
    $child = "$Invocation '$activate'; if (`$global:UNITY_EXIT_CODE -ne 0) { exit 10 }; $Invocation '$return'"
    $output = & pwsh -NoProfile -NonInteractive -Command $child 2>&1 | Out-String
    return @{
      Output = $output
      ExitCode = $LASTEXITCODE
      Launches = @(if (Test-Path $argvLog) { Get-Content $argvLog })
    }
  }

  $sets = @(
    @{ Name = 'container'; Dir = (Join-Path $repoRoot 'dist/platforms/windows'); Invocation = '&' },
    @{ Name = 'host'; Dir = (Join-Path $repoRoot 'dist/platforms/windows/steps'); Invocation = '.' }
  )

  foreach ($set in $sets) {
    Write-Host "== $($set.Name) set =="
    $run = Invoke-ActivateThenReturn -ScriptsDir $set.Dir -Invocation $set.Invocation

    Check "$($set.Name): activation and return exit cleanly" $run.ExitCode 0
    Check "$($set.Name): activation completes" ($run.Output -match 'Activation complete\.') $true
    Check "$($set.Name): reports the lease token and its expiry" `
      ($run.Output -split '\r?\n' | Where-Object { $_ -like 'Acquired floating license:*' }) `
      "Acquired floating license: `"$maskedToken`" with timeout $expiresLocal"
    Check "$($set.Name): shows the whole token nowhere" $run.Output.Contains($token) $false
    Check "$($set.Name): returns the lease it acquired" `
      ($run.Launches | Where-Object { $_ -like '--return-floating|*' }) "--return-floating|$token|"
    Check "$($set.Name): the server takes the lease back" ($run.Output -match 'Successfully returned Floating license lease') $true
    Check "$($set.Name): warns of no failed return" ($run.Output -match 'Failed to return|Could not return') $false
  }

  # One script in a process of its own, with the environment the CLI gives it.
  # Exits with the verdict the script leaves for its caller.
  function Invoke-Step {
    param([hashtable]$Set, [string]$Script, [string]$Verdict, [hashtable]$Environment)
    Remove-Item $argvLog -ErrorAction SilentlyContinue
    foreach ($name in $Environment.Keys) { Set-Item "Env:$name" $Environment[$name] }
    $path = (Join-Path $Set.Dir $Script).Replace("'", "''")
    $output = & pwsh -NoProfile -NonInteractive -Command "$($Set.Invocation) '$path'; exit `$global:$Verdict" 2>&1 | Out-String
    $exitCode = $LASTEXITCODE
    foreach ($name in $Environment.Keys) { Remove-Item "Env:$name" }
    return @{
      Output = $output
      ExitCode = $exitCode
      Launches = @(if (Test-Path $argvLog) { Get-Content $argvLog })
    }
  }

  $leasesDir = Join-Path $work 'leases'
  foreach ($set in $sets) {
    Write-Host "== $($set.Name) set, activate and return-license =="
    $activate = { param($Environment) Invoke-Step $set 'activate.ps1' 'UNITY_EXIT_CODE' $Environment }
    $return = { param($Environment) Invoke-Step $set 'return_license.ps1' 'UNITY_LICENSE_RETURN_EXIT_CODE' $Environment }

    Remove-Item -Recurse $leasesDir -ErrorAction SilentlyContinue
    New-Item -ItemType Directory $leasesDir | Out-Null
    $run = & $activate @{ FLOATING_LEASES_DIR = $leasesDir }
    Check "$($set.Name): records the lease it acquired" (Get-ChildItem -Name $leasesDir) $token

    $run = & $activate @{ FLOATING_LEASES_DIR = (Join-Path $work 'missing') }
    Check "$($set.Name): an activation that cannot record its lease fails" $run.ExitCode 1
    Check "$($set.Name): and says why" $run.Output.Contains('::error::Could not record the floating license') $true
    Check "$($set.Name): and hands the lease back" $run.Launches "--acquire-floating|`n--return-floating|$token|"
    Check "$($set.Name): without the whole token" $run.Output.Contains($token) $false

    Remove-Item (Join-Path $leasesDir $token)
    $run = & $activate @{ FLOATING_LEASES_DIR = $leasesDir; STUB_REFUSE = '--acquire-floating' }
    Check "$($set.Name): a refused activation fails" $run.ExitCode 13
    Check "$($set.Name): and says why" $run.Output.Contains('Refused --acquire-floating') $true
    Check "$($set.Name): and claims no lease" ($run.Output.Contains('Acquired floating license') -or (Get-ChildItem $leasesDir)) $false

    $run = & $activate @{ FLOATING_LEASES_DIR = $leasesDir; STUB_REFUSE = 'licence' }
    Check "$($set.Name): an activation that fails after the lease was granted fails" $run.ExitCode 13
    Check "$($set.Name): and hands the lease back" $run.Launches "--acquire-floating|`n--return-floating|$token|"
    Check "$($set.Name): and records none" (Get-ChildItem -Name $leasesDir) ''
    Check "$($set.Name): without the whole token" $run.Output.Contains($token) $false

    $run = & $return @{ FLOATING_LICENSE = $token }
    Check "$($set.Name): returns the lease it is given" $run.Launches "--return-floating|$token|"
    Check "$($set.Name): and succeeds" $run.ExitCode 0
    Check "$($set.Name): without the whole token" $run.Output.Contains($token) $false

    $run = & $return @{ FLOATING_LICENSE = $token; STUB_REFUSE = '--return-floating' }
    Check "$($set.Name): a refused return fails" $run.ExitCode 13
    Check "$($set.Name): and names the lease" $run.Output.Contains("Failed to return floating license `"$maskedToken`"") $true
    Check "$($set.Name): without the whole token" $run.Output.Contains($token) $false

    $run = & $return @{ FLOATING_LICENSE = 'ffffffff-895d-4c54-aa50-5eadcc4d95a7' }
    Check "$($set.Name): a lease the server no longer has needs no return" $run.ExitCode 0
    Check "$($set.Name): and says so" $run.Output.Contains('::warning::The license server has no lease "ffffffff***"') $true

    $run = & $return @{}
    Check "$($set.Name): fails without a lease" $run.ExitCode 1
    Check "$($set.Name): and asks the server nothing" $run.Launches ''
  }

  # The container's entrypoint.ps1 only runs in its image, so the exit code of
  # the whole command is checked on the host set.
  $runsteps = Join-Path $repoRoot 'dist/platforms/windows/steps/runsteps.ps1'
  foreach ($case in @(@{ Refuse = 'nothing'; ExitCode = 0 }, @{ Refuse = '--return-floating'; ExitCode = 13 })) {
    New-Item -ItemType Directory -Force -Path $activationDir | Out-Null
    $Env:RETURN_LICENSE_ONLY = 'true'; $Env:FLOATING_LICENSE = $token; $Env:STUB_REFUSE = $case.Refuse
    & pwsh -NoProfile -NonInteractive -File $runsteps *> $null
    Check "host: return-license exits $($case.ExitCode) when the server refuses $($case.Refuse)" $LASTEXITCODE $case.ExitCode
  }

  # With --local there is no container to mount services-config.json into, so
  # runsteps.ps1 lends it to the machine and puts the machine's own back.
  Write-Host '== host set, services-config.json =='
  $Env:ProgramData = Join-Path $work 'ProgramData'
  $configDir = Join-Path $Env:ProgramData 'Unity/config'
  $config = Join-Path $configDir 'services-config.json'
  $configLog = Join-Path $work 'config.log'
  $ours = '{"licensingServiceBaseUrl":"https://license.example"}'
  $ownConfig = '{"licensingServiceBaseUrl":"https://own.example"}'
  $ourConfig = Join-Path $work 'generated.json'
  Set-Content $ourConfig $ours

  Move-Item $stubClient "$stubClient.real"
  Set-Content -Path $stubClient -Value @"
#!/usr/bin/env bash
echo "`$1 `$(cat '$config' 2>/dev/null || echo none)" >> '$configLog'
exec '$stubClient.real' "`$@"
"@
  chmod +x $stubClient

  $hostSteps = Join-Path $work 'host-steps'
  Copy-Item -Recurse (Join-Path $repoRoot 'dist/platforms/windows/steps') $hostSteps
  foreach ($name in 'set_extra_git_configs.ps1', 'set_gitcredential.ps1') { Set-Content (Join-Path $hostSteps $name) '' }
  Set-Content (Join-Path $hostSteps 'build.ps1') @"
Add-Content '$configLog' "build `$(Get-Content -Raw '$config' -ErrorAction SilentlyContinue)".Trim()
if (`$Env:STUB_BUILD_CRASH) { throw 'crashed' }
`$global:BUILD_EXIT_CODE = 0
"@

  function Get-Config { if (Test-Path $config) { Get-Content $config } else { 'none' } }
  function Reset-Machine {
    param([string]$Own)
    Remove-Item -Recurse -Force $Env:ProgramData -ErrorAction SilentlyContinue
    if ($Own) { New-Item -ItemType Directory -Force $configDir | Out-Null; Set-Content $config $Own }
  }
  function Invoke-HostRun {
    param([hashtable]$Environment = @{}, [string]$ServicesConfig = $ourConfig)
    Remove-Item $configLog -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Force -Path $activationDir | Out-Null
    foreach ($name in 'RETURN_LICENSE_ONLY', 'FLOATING_LICENSE', 'STUB_REFUSE') { Remove-Item "Env:$name" -ErrorAction SilentlyContinue }
    $all = @{ STEPS_DIR = $hostSteps; UNITY_SERVICES_CONFIG = $ServicesConfig } + $Environment
    foreach ($name in $all.Keys) { Set-Item "Env:$name" $all[$name] }
    $output = & pwsh -NoProfile -NonInteractive -File (Join-Path $hostSteps 'runsteps.ps1') 2>&1 | Out-String
    $exitCode = $LASTEXITCODE
    foreach ($name in $all.Keys) { Remove-Item "Env:$name" -ErrorAction SilentlyContinue }
    return @{ Output = $output; ExitCode = $exitCode; Log = @(if (Test-Path $configLog) { Get-Content $configLog }) }
  }

  foreach ($own in '', $ownConfig, $ours) {
    $machine = if (-not $own) { 'no config' } elseif ($own -eq $ours) { 'the same config' } else { 'its own config' }
    $before = if ($own) { $own } else { 'none' }

    Reset-Machine $own
    $run = Invoke-HostRun
    Check "$($machine): a build succeeds" $run.ExitCode 0
    Check "$($machine): activation, build and return all see the server" $run.Log "--acquire-floating $ours`nbuild $ours`n--return-floating $ours"
    Check "$($machine): and the machine gets back what it had" (Get-Config) $before
    Check "$($machine): with nothing left beside it" (Get-ChildItem -Name $configDir) $(if ($own) { 'services-config.json' } else { '' })

    Reset-Machine $own
    $run = Invoke-HostRun @{ STUB_BUILD_CRASH = '1' }
    Check "$($machine): a crashed build fails" ($run.ExitCode -ne 0) $true
    Check "$($machine): and its lease goes back to the server" ($run.Log[-1]) "--return-floating $ours"
    Check "$($machine): and the machine gets back what it had" (Get-Config) $before

    Reset-Machine $own
    $run = Invoke-HostRun @{ STUB_REFUSE = '--acquire-floating' }
    Check "$($machine): a refused activation fails" $run.ExitCode 13
    Check "$($machine): and the machine gets back what it had" (Get-Config) $before

    Reset-Machine $own
    $run = Invoke-HostRun @{ ACTIVATE_ONLY = 'true' }
    Check "$($machine): activate leaves the server for later steps" (Get-Config) $ours
    $run = Invoke-HostRun @{ RETURN_LICENSE_ONLY = 'true'; FLOATING_LICENSE = $token }
    Check "$($machine): return-license asks that server" $run.Log "--return-floating $ours"
    Check "$($machine): and the machine gets back what it had" (Get-Config) $before
  }

  Reset-Machine $ownConfig
  $run = Invoke-HostRun @{ UNITY_LICENSING_METHOD = 'floating' } -ServicesConfig ''
  Check "without a server, the machine's own config is used" $run.Log[0] "--acquire-floating $ownConfig"
  Check 'and kept' (Get-Config) $ownConfig

  $missing = Join-Path $work 'missing.json'
  foreach ($case in @(@{ Name = 'an activation'; Environment = @{} }, @{ Name = 'a return'; Environment = @{ RETURN_LICENSE_ONLY = 'true'; FLOATING_LICENSE = $token } })) {
    Reset-Machine $ownConfig
    $run = Invoke-HostRun $case.Environment -ServicesConfig $missing
    Check "$($case.Name) whose config cannot be installed fails" ($run.ExitCode -ne 0) $true
    Check "and says why" $run.Output.Contains("::error::Could not install $missing") $true
    Check "and asks no server" $run.Log ''
    Check "and leaves the machine's own config" (Get-Config) $ownConfig
  }
} finally {
  Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
}

Write-Host ''
Write-Host "$script:pass passed, $script:fail failed"
exit [int]($script:fail -gt 0)
