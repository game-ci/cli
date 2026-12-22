#
# Tests that a floating licence acquired on Windows is the one handed back.
#
# Runs activate.ps1 then return_license.ps1 of both Windows sets, the container
# set (dist/platforms/windows, called the way entrypoint.ps1 calls it) and the
# native host-mode set (dist/platforms/windows/steps, dot-sourced the way
# runsteps.ps1 does), against a stub Unity.Licensing.Client. The return must
# carry the lease token from the acquire output (cli#365).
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
  $expiresLocal = '2026-12-22T18:39:43.5455395+01:00'

  # A stand-in for Unity.Licensing.Client.exe. Each launch appends its argv, one
  # line, to $STUB_ARGV_LOG. Its messages are Unity.Licensing.Client.dll's own
  # format strings:
  # AcquireFloatingLease state: "{0}" with token: "{1}" expires at: "{2:O}" (in local time: "{3:O}")
  # Successfully returned {0:G} license lease {1} to server
  # Like the licensing server, it only takes back the lease it handed out: any
  # other token fails with exit code 21, "Returning floating lease failed".
  $unityRoot = Join-Path $work 'unity'
  $clientDir = Join-Path $unityRoot 'Editor/Data/Resources/Licensing/Client'
  New-Item -ItemType Directory -Force -Path $clientDir | Out-Null
  $stubClient = Join-Path $clientDir 'Unity.Licensing.Client.exe'
  Set-Content -Path $stubClient -Value @"
#!/usr/bin/env bash
printf '%s|' "`$@" >> "`$STUB_ARGV_LOG"
echo >> "`$STUB_ARGV_LOG"
case "`$1" in
  --acquire-floating)
    echo 'Trying to acquire floating license from: https://license.example ...'
    echo 'AcquireFloatingLease state: "Created" with token: "$token" expires at: "2026-12-22T17:39:43.5455395Z" (in local time: "$expiresLocal")'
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
    'UNITY_LICENSE_RETRY_DELAY_SECONDS', 'UNITY_LICENSE_RETRY_MAX_ATTEMPTS', 'STEPS_DIR'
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
      "Acquired floating license: `"$token`" with timeout $expiresLocal"
    Check "$($set.Name): returns the lease it acquired" `
      ($run.Launches | Where-Object { $_ -like '--return-floating|*' }) "--return-floating|$token|"
    Check "$($set.Name): the server takes the lease back" ($run.Output -match 'Successfully returned Floating license lease') $true
    Check "$($set.Name): warns of no failed return" ($run.Output -match 'Failed to return|Could not return') $false
  }
} finally {
  Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
}

Write-Host ''
Write-Host "$script:pass passed, $script:fail failed"
exit [int]($script:fail -gt 0)
