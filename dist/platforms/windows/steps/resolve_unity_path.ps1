# Resolves the Unity Editor install location for a native (non-Docker,
# non-Hub-container) Windows host, for HostRunner's steps scripts.
#
# Unlike dist/platforms/windows/*.ps1 (the Docker-container script set,
# where UNITY_PATH is a fixed, image-baked value pointing at
# C:/UnityEditor/<version> - see build.ps1's own comment there, and
# game-ci/cli#77), a self-hosted machine has Unity installed by a human (or
# automation) via Unity Hub, so the version-specific install directory has
# to be resolved dynamically instead of assumed. Mirrors
# src/logic/unity/platform-setup/setup-mac.ts's own hardcoded
# `/Applications/Unity/Hub/Editor/$version` for the same reason on macOS -
# there is no existing "find the Unity executable on Windows" helper in
# src/ to reuse (UnityCliAdapter shells out to Unity Technologies' separate
# `unity` CLI tool, which is unrelated and doesn't resolve an Editor path
# either).
#
# $Env:UNITY_PATH, if set, overrides the Hub default entirely and is used
# as-is (the directory containing Editor\Unity.exe) - lets a runner operator
# point at a non-default install location without code changes.
function Get-UnityEditorRoot {
  if ($Env:UNITY_PATH) {
    return $Env:UNITY_PATH
  }

  if (-not $Env:UNITY_VERSION) {
    throw 'UNITY_VERSION is not set and UNITY_PATH was not provided - cannot locate the Unity Editor install.'
  }

  return "C:\Program Files\Unity\Hub\Editor\$Env:UNITY_VERSION"
}

function Get-UnityEditorExePath {
  $root = Get-UnityEditorRoot
  $exePath = Join-Path $root 'Editor\Unity.exe'

  if (-not (Test-Path $exePath)) {
    throw (
      "Unity Editor not found at `"$exePath`". Install Unity $Env:UNITY_VERSION via Unity Hub " +
      '(the default self-hosted-runner install location is used automatically), or set the ' +
      'UNITY_PATH environment variable to the Editor root directory (the one containing Editor\Unity.exe) ' +
      'if Unity is installed somewhere else.'
    )
  }

  return $exePath
}

# Splits a space-separated argument string (CUSTOM_PARAMETERS,
# ENGINE_LAUNCH_WRAPPER) into words, the way bash word-splits an unquoted
# $VAR, without Invoke-Expression's shell injection.
#
# Always an array, also for a single word. A pipeline that yields one item
# returns that item itself, and splatting a [string] passes its characters
# one by one: "-nographics" reached Unity as "-", "n", "o", ... (cli#317).
# The leading comma keeps PowerShell from unrolling the returned array.
function Split-ArgumentString {
  param([string]$Value)

  return , [string[]]@($Value -split '\s+' | Where-Object { $_ -ne '' })
}

# Invokes the Unity Editor executable, transparently prefixing the
# invocation with $Env:ENGINE_LAUNCH_WRAPPER when it is set (e.g. a
# self-hosted runner's own launch-serialization lock). $Arguments is passed
# through unmodified via splatting so each call site's exact existing
# argument list (flags, quit args, custom-parameter arrays, etc.) is
# preserved unchanged.
#
# Waits for Unity to exit and leaves its exit code in $LASTEXITCODE. Unity.exe
# is a GUI-subsystem executable, and PowerShell neither waits for one nor
# records its exit code when it is the last command of its pipeline - which a
# launch inside this function always is, whatever the caller pipes it into.
# Piping its output to Write-UnityOutput here makes PowerShell block until it
# exits (cli#318: the test step reported success while the editor was starting).
#
# With -LogPath, Unity logs to stdout (-logFile -) instead of a file, so each
# line shows while Unity runs, and is copied to $LogPath for the artifacts.
# Unity's own -logFile <path> writes only the file, which a step can print
# only after Unity exits (cli#299). The Linux steps do the same with tee.
#
# ENGINE_LAUNCH_WRAPPER may itself be a multi-word command (e.g.
# "flock /tmp/unity.lock --"), matching the Linux side's unquoted
# $ENGINE_LAUNCH_WRAPPER, which bash word-splits. PowerShell's `&` call
# operator does not split a single string argument the same way - passing
# the whole value as one token would make it look for a single (nonexistent)
# executable literally named "flock /tmp/unity.lock --" - so it's split into
# tokens here first, the same way this script set already splits
# CUSTOM_PARAMETERS elsewhere (build.ps1/test.ps1).
function Invoke-UnityLaunch {
  param(
    [Parameter(Mandatory)]
    [string]$ExePath,
    [string]$LogPath,
    [Parameter(ValueFromRemainingArguments)]
    [string[]]$Arguments
  )

  $Arguments = @($Arguments | Where-Object { $null -ne $_ })
  if ($LogPath) { $Arguments += @('-logFile', '-') }

  $Log = Open-UnityLog $LogPath
  try {
    if ($Env:ENGINE_LAUNCH_WRAPPER) {
      $WrapperParts = Split-ArgumentString $Env:ENGINE_LAUNCH_WRAPPER
      $WrapperExe = $WrapperParts[0]
      $WrapperArgs = @($WrapperParts | Select-Object -Skip 1)
      & $WrapperExe @WrapperArgs $ExePath @Arguments | Write-UnityOutput -Log $Log
    } else {
      & $ExePath @Arguments | Write-UnityOutput -Log $Log
    }
  } finally {
    Close-UnityLog $Log
  }
}

# Starts a log file for a Unity process whose log goes to stdout; $null
# without a path. Close it with Close-UnityLog.
#
# Windows PowerShell decodes a native command's output with the console's code
# page, which would garble Unity's UTF-8 log on the console and in the file,
# so the console is switched to UTF-8 until the log is closed. A session with
# no console cannot switch, and keeps its code page.
function Open-UnityLog {
  param([string]$LogPath)

  if (-not $LogPath) { return $null }

  $PreviousEncoding = $null
  try {
    $PreviousEncoding = [Console]::OutputEncoding
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
  } catch {
    Write-Host "Unity log keeps the console code page: $($_.Exception.Message)"
  }

  $Writer = [IO.StreamWriter]::new($LogPath, $false, [Text.UTF8Encoding]::new($false))
  # Flushed per line, so the artifact holds everything up to a step that is cut short.
  $Writer.AutoFlush = $true
  return @{ Writer = $Writer; PreviousEncoding = $PreviousEncoding }
}

function Close-UnityLog {
  param($Log)

  if (-not $Log) { return }
  $Log.Writer.Dispose()
  if ($Log.PreviousEncoding) {
    try {
      [Console]::OutputEncoding = $Log.PreviousEncoding
    } catch {
      Write-Host "Console code page not restored after the Unity log: $($_.Exception.Message)"
    }
  }
}

# Shows each line of a Unity process's output as it arrives, then copies it to
# the log from Open-UnityLog when there is one.
function Write-UnityOutput {
  param(
    [Parameter(ValueFromPipeline)]
    [AllowEmptyString()]
    [string]$Line,
    $Log
  )

  process {
    Write-Host $Line
    if ($Log) { $Log.Writer.WriteLine($Line) }
  }
}

# Whether the bundled licensing client can request a Personal seat at all,
# and which flags to use if so.
#
# Unity 2020.3 ships Unity.Licensing.Client 1.12.1, which rejects
# --include-personal outright ("Option 'include-personal' is unknown", exit
# 33) and whose --activate-all covers only subscriptions, so it answers a
# Personal activation with "No seat available". Newer clients accept both.
# Probed from the client's own help rather than inferred from the editor
# version, because the client is versioned independently of the editor that
# bundles it.
#
# Defined here rather than in activate.ps1 because both the container and the
# native activation scripts need it, and both already dot-source this file.
#
# Retry policy for licensing calls that fail with a known-transient error.
#
# Both halves live here - how long to wait, and what to tell the user while they
# wait - because they used to be copied into every retry loop in this
# repository: thirty-odd near-identical messages across two languages and four
# platforms, each with its own variable names. That made the wording impossible
# to change once and the delay impossible to tune at all, since the base was a
# bare literal in each file.
#
# The notice is a ::warning:: rather than a plain Write-Host so it surfaces in
# the Actions UI where a user actually looks, instead of several thousand lines
# into a build log. Retrying is a decision this tool makes on the user's behalf,
# and a run that quietly re-tries for five minutes then succeeds looks identical
# to one that was never in trouble - which is information they are entitled to.
#
$UnityLicenseRetryDelaySecondsDefault = 20

# Seconds to wait after a failed attempt: 20, then 40 each time, half to one and
# a half times that.
#
# Unity accepts about 10 logins a minute per account, and every activation and
# every return is one, so the jobs of a large matrix mostly fail because they
# compete for logins (game-ci/cli#362). A job that waits long misses its turn to
# jobs that have only just started, hence the cap. Jobs that failed together
# should not try again together, hence the spread.
#
# Override UNITY_LICENSE_RETRY_DELAY_SECONDS to widen or narrow the whole window
# without editing anything here.
function Get-UnityLicenseRetryDelay {
  param([int]$Attempt)

  $Base = if ($Env:UNITY_LICENSE_RETRY_DELAY_SECONDS) { [int]$Env:UNITY_LICENSE_RETRY_DELAY_SECONDS } else { $UnityLicenseRetryDelaySecondsDefault }
  $Delay = if ($Attempt -gt 1) { $Base * 2 } else { $Base }
  return [int][Math]::Floor($Delay / 2) + (Get-Random -Minimum 0 -Maximum ($Delay + 1))
}

function Write-UnityLicenseRetryNotice {
  param([string]$What, [int]$Attempt, [int]$Max, [int]$Delay)

  Write-Host "::warning::$What hit a known-transient Unity licensing error (attempt $Attempt of $Max). This is normally a temporary problem at Unity's end rather than anything wrong with your project or credentials, so it will retry in ${Delay}s."
}

function Test-UnityLicensingClientSupportsPersonal {
  $ClientPath = Get-UnityLicensingClientExePath
  $HelpText = (& $ClientPath --help 2>&1 | Out-String)

  return ($HelpText -match '--include-personal')
}

function Get-UnityLicensingPersonalFlags {
  if (Test-UnityLicensingClientSupportsPersonal) {
    return @('--activate-all', '--include-personal')
  }

  return @('--activate-all')
}

function Get-UnityLicensingClientExePath {
  $root = Get-UnityEditorRoot
  $exePath = Join-Path $root 'Editor\Data\Resources\Licensing\Client\Unity.Licensing.Client.exe'

  if (-not (Test-Path $exePath)) {
    throw "Unity Licensing Client not found at `"$exePath`"."
  }

  return $exePath
}
