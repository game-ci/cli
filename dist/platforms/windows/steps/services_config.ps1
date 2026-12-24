# PowerShell twin of ../../ubuntu/steps/services_config.sh: lends the machine
# the config that tells Unity's licensing client which licence server to ask,
# for as long as a lease is needed, and gives back what the machine had.
#
# UNITY_SERVICES_CONFIG is the file the CLI wrote for --unityLicensingServer.
# Without it, the machine's own config decides.

function Get-ServicesConfigPath {
  return Join-Path (Join-Path (Join-Path $Env:ProgramData 'Unity') 'config') 'services-config.json'
}

# What the machine had before, empty when it had nothing.
function Get-OriginalServicesConfigPath {
  return "$(Get-ServicesConfigPath).before-game-ci"
}

function Install-ServicesConfig {
  if (-not $Env:UNITY_SERVICES_CONFIG) { return $true }

  $installed = Get-ServicesConfigPath
  $original = Get-OriginalServicesConfigPath
  # Renamed into place, so a client never reads half a file.
  $staging = "$installed.$PID"
  try {
    New-Item -ItemType Directory -Force -Path (Split-Path $installed) -ErrorAction Stop | Out-Null
    Copy-Item -LiteralPath $Env:UNITY_SERVICES_CONFIG -Destination $staging -ErrorAction Stop

    # From here on there is something to restore, also when a next step fails.
    $global:SERVICES_CONFIG_BORROWED = $true
    if (-not (Test-Path -LiteralPath $original)) {
      if (Test-Path -LiteralPath $installed) {
        Move-Item -LiteralPath $installed -Destination $original -ErrorAction Stop
      } else {
        New-Item -ItemType File -Path $original -ErrorAction Stop | Out-Null
      }
    }

    Move-Item -Force -LiteralPath $staging -Destination $installed -ErrorAction Stop
    Write-Host "Pointed Unity's licensing client at the licensing server, in $installed"
    return $true
  } catch {
    Remove-Item -Force -LiteralPath $staging -ErrorAction SilentlyContinue
    Restore-ServicesConfig
    Write-Host "::error::Could not install $Env:UNITY_SERVICES_CONFIG as $installed, so Unity does not know which licensing server to use. This user needs write access to that folder. $($_.Exception.Message)"
    return $false
  }
}

function Restore-ServicesConfig {
  if (-not $global:SERVICES_CONFIG_BORROWED) { return }
  $global:SERVICES_CONFIG_BORROWED = $false

  $installed = Get-ServicesConfigPath
  $original = Get-OriginalServicesConfigPath
  # Gone when another run on this machine restored it already.
  if (-not (Test-Path -LiteralPath $original)) { return }

  try {
    if ((Get-Item -LiteralPath $original -ErrorAction Stop).Length -gt 0) {
      Move-Item -Force -LiteralPath $original -Destination $installed -ErrorAction Stop
    } else {
      if (Test-Path -LiteralPath $installed) { Remove-Item -Force -LiteralPath $installed -ErrorAction Stop }
      Remove-Item -Force -LiteralPath $original -ErrorAction Stop
    }
  } catch {
    Write-Host "::warning::Could not restore $installed. What it held before is in $original. $($_.Exception.Message)"
  }
}
