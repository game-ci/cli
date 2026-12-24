# Activates Unity
#
# $ACTIVATE_LICENSE_PATH (no $Env: prefix) is an unset local PowerShell
# variable, not the environment variable set by the caller - always empty,
# so Push-Location silently did nothing and every path built from it below
# resolved wrong. Confirmed live: "Changing to "" directory." followed by
# Unity's own "CreateDirectory ... failed" / "Unable to open log file,
# exiting" cascade into "Unclassified error occured while trying to
# activate license." on unity-builder#844's Windows CI (game-ci/cli#844
# investigation). dist/platforms/windows/steps/activate.ps1 (the native,
# non-container path) already uses $Env: correctly.
. (Join-Path $PSScriptRoot 'licensing_method.ps1')

Write-Host "Changing to `"$Env:ACTIVATE_LICENSE_PATH`" directory."
Push-Location $Env:ACTIVATE_LICENSE_PATH

# Which strategy to activate with. Normally resolved by the CLI and passed in
# as UNITY_LICENSING_METHOD; Get-UnityLicensingMethod falls back to deriving it
# from the individual credentials. See licensing_method.ps1.
$LicensingMethod = Get-UnityLicensingMethod
Write-Host "Licensing method: $(if ($LicensingMethod) { $LicensingMethod } else { '<none>' })"

# See build.ps1 for why UNITY_PATH (game-ci/cli#77), not Hub's default install location.
$LicensingClientPath = "$Env:UNITY_PATH\Editor\Data\Resources\Licensing\Client\Unity.Licensing.Client.exe"

# Whether the bundled licensing client can request a Personal seat, and which
# flags to use if so. Unity 2020.3 ships client 1.12.1, which rejects
# --include-personal ("Option 'include-personal' is unknown", exit 33) and
# whose --activate-all covers only subscriptions. Probed from the client's own
# help rather than the editor version, because the two are versioned
# independently.
#
# Defined here rather than shared from steps/resolve_unity_path.ps1 because
# this container script does not dot-source that file - it builds
# $LicensingClientPath itself, above.
function Get-UnityLicensingPersonalFlags {
  $HelpText = (& $LicensingClientPath --help 2>&1 | Out-String)

  if ($HelpText -match '--include-personal') {
    return @('--activate-all', '--include-personal')
  }

  return @('--activate-all')
}

# Same UNITY_LICENSE_RETRY_MAX_ATTEMPTS as build.ps1's matching retry - one
# knob covers every activation mode below since they're the same underlying
# flakiness.
$MaxAttempts = if ($Env:UNITY_LICENSE_RETRY_MAX_ATTEMPTS) { [int]$Env:UNITY_LICENSE_RETRY_MAX_ATTEMPTS } else { 12 }
$TransientPattern = 'TimeoutPolicy did not complete|Access token is unavailable|entitlement groups and 0 free entitlements|License activation has failed|No valid Unity Editor license found|License is not active'

if ($LicensingMethod -eq 'file') {
  #
  # LICENSE FILE MODE
  #
  # Formerly the only way to activate a PERSONAL license. It no longer is:
  # Unity restricted manual (offline) activation to Enterprise and Industry
  # seats, so a .ulf can't be obtained on a free account at all. Free-tier
  # users want the `personal` branch below. Kept working for the seats that
  # can still produce a .ulf, and for runners with an existing valid one.
  Write-Host "Requesting activation (license file)"

  $FilePath = Join-Path $Env:ACTIVATE_LICENSE_PATH 'UnityLicenseFile.ulf'
  if ($Env:UNITY_LICENSE) {
    ($Env:UNITY_LICENSE -replace "`r", '') | Set-Content -Path $FilePath -NoNewline
  } elseif ($Env:UNITY_LICENSE_FILE) {
    (Get-Content -Raw $Env:UNITY_LICENSE_FILE) -replace "`r", '' | Set-Content -Path $FilePath -NoNewline
  }

  for ($Attempt = 1; $Attempt -le $MaxAttempts; $Attempt++) {
    # The exit code for personal activation is always 1 - success is
    # determined from the output instead (same as ubuntu's own personal-
    # license branch).
    $ActivationOutput = & "$Env:UNITY_PATH\Editor\Unity.exe" -batchmode -quit -nographics `
                                                                              -manualLicenseFile $FilePath `
                                                                              -projectPath $Env:ACTIVATE_LICENSE_PATH 2>&1 | Tee-Object -Variable ActivationOutputVar
    $ActivationOutput | Out-Host
    $ActivationText = ($ActivationOutputVar | Out-String)

    if ($ActivationText -match 'Next license update check is after') {
      $global:UNITY_EXIT_CODE = 0
      break
    }
    $global:UNITY_EXIT_CODE = 1

    if ($Attempt -lt $MaxAttempts -and $ActivationText -match $TransientPattern) {
      $CurrentRetryDelay = Get-UnityLicenseRetryDelay -Attempt $Attempt
      Write-UnityLicenseRetryNotice -What "Unity activation" -Attempt $Attempt -Max $MaxAttempts -Delay $CurrentRetryDelay
      Start-Sleep -Seconds $CurrentRetryDelay
      continue
    }
    break
  }

  # A personal .ulf is bound to whichever machine originally requested it,
  # so loading it directly fails with "Machine bindings don't match" on any
  # *other* machine - which is every ephemeral CI container, every run. When
  # that is the exact failure and full account credentials are also
  # available, fall back to activating through the account instead, which
  # works on any machine. Gated on this one specific, recognisable failure
  # signature (not "any failure", and not a blanket preference applied up
  # front) so every setup that already worked keeps working exactly as
  # before - see ubuntu/steps/activate.sh's matching comment for the full
  # history of why a static, version-blind preference can't get this right.
  if ($global:UNITY_EXIT_CODE -ne 0 -and $Env:UNITY_EMAIL -and $Env:UNITY_PASSWORD -and
      $ActivationText -imatch "Machine bindings don't match") {
    Write-Host "##[warning] The license file's machine binding doesn't match this machine - falling back to activating with the Unity account (UNITY_EMAIL/UNITY_PASSWORD) instead."

    for ($Attempt = 1; $Attempt -le $MaxAttempts; $Attempt++) {
      $ActivationOutput = & $LicensingClientPath @(Get-UnityLicensingPersonalFlags) `
                                                 --username $Env:UNITY_EMAIL `
                                                 --password $Env:UNITY_PASSWORD 2>&1 | Tee-Object -Variable ActivationOutputVar
      $ActivationOutput | Out-Host
      $global:UNITY_EXIT_CODE = $LASTEXITCODE
      $ActivationText = ($ActivationOutputVar | Out-String)

      # The licensing client exits 0 when it has *processed* the request, not
      # when it has been given a seat. Unity 2020.3's client ends a personal
      # activation with "No seat available." / "No license activation found for
      # this computer." and still exits 0 - see the matching comment in
      # ubuntu/steps/activate.sh, and the measurements in
      # .github/workflows/licensing-capability-matrix.yml. Checked inside the
      # loop because 6000.x prints the same line after assigning the seat
      # ("Status: [200] ASSIGN_SEAT"), and that case is transient: it is
      # retried, the no-seat case is not.
      #
      # This used to run after the loop against $ActivateText, a variable this
      # file never sets (it uses $ActivationText), so on Windows containers the
      # guard never fired at all and a no-seat activation reported success.
      if ($global:UNITY_EXIT_CODE -eq 0) {
        $PersonalOutcome = Get-UnityPersonalClientOutcome -LogText $ActivationText
        if ($PersonalOutcome -eq 'ok') { break }

        $global:UNITY_EXIT_CODE = 1
        # Unity assigned a seat but wrote no licence file. Publish the return
        # marker now, before the retry wait, so the seat is owed back from the
        # moment it is taken rather than only once the loop ends.
        if ($PersonalOutcome -eq 'license-file-missing') { $Env:GAME_CI_ACTIVATED_VIA = 'personal' }

        if ($PersonalOutcome -eq 'license-file-missing' -and $Attempt -lt $MaxAttempts) {
          $CurrentRetryDelay = Get-UnityLicenseRetryDelay -Attempt $Attempt
          Write-UnityLicenseRetryNotice -What "Personal activation" -Attempt $Attempt -Max $MaxAttempts -Delay $CurrentRetryDelay
          Start-Sleep -Seconds $CurrentRetryDelay
          continue
        }

        if ($PersonalOutcome -eq 'no-seat') {
          Write-Host "##[error] Unity processed the activation request but assigned no seat."
          Write-Host "This happens when the account has no Personal seat available, or when"
          Write-Host "the editor's licensing client cannot request one (Unity 2020.3 and"
          Write-Host "older). Use UNITY_SERIAL with a Plus/Pro seat on those versions."
        }
        break
      }

      if ($Attempt -lt $MaxAttempts -and $ActivationText -match $TransientPattern) {
        $CurrentRetryDelay = Get-UnityLicenseRetryDelay -Attempt $Attempt
        Write-UnityLicenseRetryNotice -What "Personal activation" -Attempt $Attempt -Max $MaxAttempts -Delay $CurrentRetryDelay
        Start-Sleep -Seconds $CurrentRetryDelay
        continue
      }
      break
    }

    if ($global:UNITY_EXIT_CODE -ne 0) {
      Write-PersonalActivationFailureHelp -LogText $ActivationText | Out-Null
    }

    # Consumed by Get-UnityLicenseReturnStrategy (licensing_method.ps1).
    # Also set, inside the loop above, when the fallback failed after Unity
    # assigned a seat but wrote no licence file: entrypoint.ps1 runs
    # return_license.ps1 in a finally block whatever activation's outcome, and
    # without the marker an explicit `file` method resolves to "nothing to
    # return", so the seat would leak.
    if ($global:UNITY_EXIT_CODE -eq 0) {
      $Env:GAME_CI_ACTIVATED_VIA = 'personal'
    }
  }

  Remove-Item -Force -ErrorAction SilentlyContinue $FilePath
}
elseif ($LicensingMethod -eq 'floating') {
  #
  # Custom Unity License Server
  #
  Write-Host "Adding licensing server config"

  & $LicensingClientPath --acquire-floating | Out-File -FilePath license.txt -Encoding UTF8 # Note: using Out-File instead of redirection
  $global:UNITY_EXIT_CODE = $LASTEXITCODE

  # The client prints the lease as one line, AcquireFloatingLease state: ".."
  # with token: ".." expires at: ".." (in local time: ".."), so every quoted
  # value on a line is needed, not just its first.
  $PARSEDFILE = @(Select-String -Path license.txt -Pattern '"[^"]*"' -AllMatches |
    ForEach-Object { $_.Matches } | ForEach-Object { $_.Value -replace '"', '' })
  $global:FLOATING_LICENSE = $PARSEDFILE[1]
  $global:FLOATING_LICENSE_TIMEOUT = $PARSEDFILE[3]

  if ($global:UNITY_EXIT_CODE -eq 0) {
    Write-Host "Acquired floating license: `"$(Get-MaskedFloatingLicense $global:FLOATING_LICENSE)`" with timeout $($global:FLOATING_LICENSE_TIMEOUT)"
    if (-not (Save-FloatingLicense $global:FLOATING_LICENSE)) {
      $global:UNITY_EXIT_CODE = 1
      Undo-FloatingLicense -ClientPath $LicensingClientPath -Output (Get-Content license.txt | Out-String)
    }
  } else {
    Undo-FloatingLicense -ClientPath $LicensingClientPath -Output (Get-Content license.txt | Out-String)
  }
}
elseif ($LicensingMethod -eq 'personal') {
  #
  # PERSONAL (FREE) LICENSE MODE
  #
  # Acquires a Personal seat straight from Unity's licensing service using the
  # account credentials - the replacement for the .ulf route, which Unity
  # closed off for free seats. Note this is the *licensing client*, not the
  # editor: Unity.exe -serial -username -password is the serial path, which
  # Unity documents as not applying to Personal.
  #
  # The seat stays held until returned, unlike a .ulf. return_license.ps1 has
  # a matching branch and runsteps.ps1/entrypoint.ps1 run it from a finally
  # block, because a leaked Personal seat breaks every subsequent run on the
  # account rather than just this one.
  Write-Host "Requesting activation (personal license via Unity account)"

  # UNITY_PASSWORD is passed as an argument because the licensing client offers
  # no stdin or file-based alternative, so it is briefly visible in the
  # container's process list. Nothing here echoes it.
  for ($Attempt = 1; $Attempt -le $MaxAttempts; $Attempt++) {
    $ActivationOutput = & $LicensingClientPath @(Get-UnityLicensingPersonalFlags) `
                                               --username $Env:UNITY_EMAIL `
                                               --password $Env:UNITY_PASSWORD 2>&1 | Tee-Object -Variable ActivationOutputVar
    $ActivationOutput | Out-Host
    $global:UNITY_EXIT_CODE = $LASTEXITCODE
    $ActivationText = ($ActivationOutputVar | Out-String)

    # The licensing client exits 0 when it has *processed* the request, not
    # when it has been given a seat. Unity 2020.3's client ends a personal
    # activation with "No seat available." / "No license activation found for
    # this computer." and still exits 0 - see the matching comment in
    # ubuntu/steps/activate.sh, and the measurements in
    # .github/workflows/licensing-capability-matrix.yml. Checked inside the
    # loop because 6000.x prints the same line after assigning the seat
    # ("Status: [200] ASSIGN_SEAT"), and that case is transient: it is
    # retried, the no-seat case is not.
    #
    # This used to run after the loop against $ActivateText, a variable this
    # file never sets (it uses $ActivationText), so on Windows containers the
    # guard never fired at all and a no-seat activation reported success.
    if ($global:UNITY_EXIT_CODE -eq 0) {
      $PersonalOutcome = Get-UnityPersonalClientOutcome -LogText $ActivationText
      if ($PersonalOutcome -eq 'ok') { break }

      $global:UNITY_EXIT_CODE = 1

      if ($PersonalOutcome -eq 'license-file-missing' -and $Attempt -lt $MaxAttempts) {
        $CurrentRetryDelay = Get-UnityLicenseRetryDelay -Attempt $Attempt
        Write-UnityLicenseRetryNotice -What "Personal activation" -Attempt $Attempt -Max $MaxAttempts -Delay $CurrentRetryDelay
        Start-Sleep -Seconds $CurrentRetryDelay
        continue
      }

      if ($PersonalOutcome -eq 'no-seat') {
        Write-Host "##[error] Unity processed the activation request but assigned no seat."
        Write-Host "This happens when the account has no Personal seat available, or when"
        Write-Host "the editor's licensing client cannot request one (Unity 2020.3 and"
        Write-Host "older). Use UNITY_SERIAL with a Plus/Pro seat on those versions."
      }
      break
    }

    if ($Attempt -lt $MaxAttempts -and $ActivationText -match $TransientPattern) {
      $CurrentRetryDelay = Get-UnityLicenseRetryDelay -Attempt $Attempt
      Write-UnityLicenseRetryNotice -What "Personal activation" -Attempt $Attempt -Max $MaxAttempts -Delay $CurrentRetryDelay
      Start-Sleep -Seconds $CurrentRetryDelay
      continue
    }
    break
  }

  # Seat exhaustion and 2FA both surface as a generic non-zero exit but need
  # completely different fixes - say which one it was.
  if ($global:UNITY_EXIT_CODE -ne 0) {
    Write-PersonalActivationFailureHelp -LogText $ActivationText | Out-Null
  }
}
elseif ($LicensingMethod -eq 'serial') {
  # -logfile needs a real path - without one, Unity has nowhere to write
  # and exits immediately with "Unable to open log file, exiting." (compounded
  # by $ACTIVATE_LICENSE_PATH being wrong before the fix above). Also: this
  # branch never captured $LASTEXITCODE at all, so $global:UNITY_EXIT_CODE
  # silently kept whatever value it already had (uninitialized/stale) rather
  # than reflecting whether activation actually succeeded.
  $LogPath = Join-Path $Env:ACTIVATE_LICENSE_PATH 'activate.log'

  for ($Attempt = 1; $Attempt -le $MaxAttempts; $Attempt++) {
    & "$Env:UNITY_PATH\Editor\Unity.exe" -batchmode -quit -nographics `
                                                                              -username $Env:UNITY_EMAIL `
                                                                              -password $Env:UNITY_PASSWORD `
                                                                              -serial $Env:UNITY_SERIAL `
                                                                              -logfile $LogPath | Out-Host
    $global:UNITY_EXIT_CODE = $LASTEXITCODE
    $LogContent = if (Test-Path $LogPath) { Get-Content $LogPath -Raw } else { '' }
    if ($LogContent) { Get-Content $LogPath | Out-Host }

    if ($global:UNITY_EXIT_CODE -eq 0) { break }

    if ($Attempt -lt $MaxAttempts -and $LogContent -match $TransientPattern) {
      $CurrentRetryDelay = Get-UnityLicenseRetryDelay -Attempt $Attempt
      Write-UnityLicenseRetryNotice -What "Unity activation" -Attempt $Attempt -Max $MaxAttempts -Delay $CurrentRetryDelay
      Start-Sleep -Seconds $CurrentRetryDelay
      continue
    }

    break
  }
  if ($global:UNITY_EXIT_CODE -ne 0) { Write-RefusedLoginHelp -LogText $LogContent }
}
else {
  #
  # NO LICENSE ACTIVATION STRATEGY MATCHED
  #
  # Previously the serial branch was the catch-all `else`, so a run with no
  # credentials at all silently attempted activation with empty ones and
  # failed with Unity's generic licensing errors instead of saying what was
  # missing. Now every strategy is explicit and this is the real fallthrough.
  Write-Host 'License activation strategy could not be determined.'
  Write-Host ''
  Write-Host 'Set one of the following:'
  Write-Host '  * UNITY_EMAIL + UNITY_PASSWORD                 - Personal (free) seat'
  Write-Host '  * UNITY_EMAIL + UNITY_PASSWORD + UNITY_SERIAL  - Pro/Plus seat'
  Write-Host '  * UNITY_LICENSE or UNITY_LICENSE_FILE          - a .ulf (Enterprise/Industry)'
  Write-Host '  * UNITY_LICENSING_SERVER                       - floating license server'
  Write-Host ''
  Write-Host 'Visit https://game.ci/docs/github/getting-started for more'
  Write-Host 'details on how to set up one of the possible activation strategies.'

  Pop-Location
  exit 1
}

#
# Display information about the result
#
if ($global:UNITY_EXIT_CODE -eq 0) {
  # Activation was a success
  Write-Host "Activation complete."
}
else {
  # Activation failed so exit with the code from the license verification step
  Write-Host "Unclassified error occured while trying to activate license."
  Write-Host "Exit code was: $($global:UNITY_EXIT_CODE)"
  Write-Host 'See the activation output above (starting at "Requesting activation") for the actual reason Unity gave.'
  exit $global:UNITY_EXIT_CODE
}

Pop-Location
