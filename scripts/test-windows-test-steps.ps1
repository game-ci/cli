#
# Tests how dist/platforms/windows/steps/test.ps1 grades a test run.
#
# Sibling of scripts/test-test-steps.sh. Unity can exit 0 without having run
# any tests: an editor that crashes at startup or is cut short writes no
# results file (cli#317, cli#318). A run is only a success when Unity's exit
# code says so AND the results file exists.
#
# Runs the real step on Linux pwsh against a stub Unity.exe: no Unity, no
# Docker, no network.

$ErrorActionPreference = 'Stop'
$repoRoot = Resolve-Path (Join-Path $PSScriptRoot '..')
$step = Join-Path $repoRoot 'dist/platforms/windows/steps/test.ps1'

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

$work = Join-Path ([IO.Path]::GetTempPath()) "windows-test-steps-$PID"

# A stand-in for Unity.exe: exits with $STUB_EXIT_CODE, writes its log where
# -logFile points (stdout for '-'), with $STUB_LOG_LINE appended, and writes the file
# passed as -testResults when $STUB_WRITES_RESULTS is true, or names that file's
# platform. Given -builtTestRunnerPath, it builds that "player" as a copy of
# itself. Given -createProject, it creates that project's Packages/manifest.json.
# Each launch appends its name and argv, one line, to $STUB_ARGV_LOG.
$unityRoot = Join-Path $work 'unity'
New-Item -ItemType Directory -Force -Path (Join-Path $unityRoot 'Editor') | Out-Null
$stubExe = Join-Path $unityRoot 'Editor/Unity.exe'
Set-Content -Path $stubExe -Value @'
#!/usr/bin/env bash
if [ -n "${STUB_ARGV_LOG:-}" ]; then
  printf '%s|' "${0##*/}" "$@" >> "$STUB_ARGV_LOG"
  echo >> "$STUB_ARGV_LOG"
fi
while [ $# -gt 0 ]; do
  if [ "$1" = "-logFile" ]; then
    line="Unity log from ${0##*/}${STUB_LOG_LINE:+: $STUB_LOG_LINE}"
    if [ "$2" = "-" ]; then echo "$line"; else echo "$line" >> "$2"; fi
  fi
  if [ "$1" = "-testResults" ] && { [ "$STUB_WRITES_RESULTS" = "true" ] || [[ "$2" == *"/$STUB_WRITES_RESULTS-results.xml" ]]; }; then
    echo '<test-run result="Passed" />' > "$2"
  fi
  if [ "$1" = "-createProject" ]; then
    mkdir -p "$2/Packages" && echo '{"dependencies":{}}' > "$2/Packages/manifest.json"
  fi
  if [ "$1" = "-builtTestRunnerPath" ]; then
    mkdir -p "$(dirname "$2")" && cp "$0" "$2"
  fi
  shift
done
exit "${STUB_EXIT_CODE:-0}"
'@
chmod +x $stubExe

$testRunnerActionDir = Join-Path $work 'test-runner-action'
New-Item -ItemType Directory -Force -Path (Join-Path $testRunnerActionDir 'Assets/Editor') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $testRunnerActionDir 'Assets/Player') | Out-Null

$caseNumber = 0

# Dot-sources the step the way entrypoint.ps1 does, in a child scope so its
# variables don't leak into the next case. Returns the step's exit code and output.
function Invoke-TestStep {
  param([string]$Platforms, [int]$ExitCode, [string]$WritesResults, [string]$LogLine = '', [switch]$PackageMode)

  $script:caseNumber++
  $workspace = Join-Path $work "workspace-$script:caseNumber"
  New-Item -ItemType Directory -Force -Path (Join-Path $workspace 'project') | Out-Null

  $Env:UNITY_PATH = $unityRoot
  $Env:GITHUB_WORKSPACE = $workspace
  $Env:PROJECT_PATH = 'project'
  $Env:ARTIFACTS_PATH = 'artifacts'
  $Env:COVERAGE_RESULTS_PATH = 'coverage'
  $Env:COVERAGE_ENABLED = 'false'
  $Env:TEST_RUNNER_ACTION_DIR = $testRunnerActionDir
  $Env:TEST_PLATFORMS = $Platforms
  $Env:STUB_EXIT_CODE = "$ExitCode"
  $Env:STUB_WRITES_RESULTS = $WritesResults
  $Env:STUB_LOG_LINE = $LogLine
  $Env:STUB_ARGV_LOG = Join-Path $workspace 'argv.log'
  $global:TEST_RUNNER_EXIT_CODE = $null

  # Package mode creates its TempProject in the current directory.
  if ($PackageMode) {
    $Env:PACKAGE_MODE = 'true'
    $Env:PACKAGE_NAME = 'com.example.package'
    Push-Location $workspace
  }
  try {
    $output = & { . $step *>&1 | Out-String -Stream } | Out-String
  } finally {
    if ($PackageMode) {
      Pop-Location
      Remove-Item Env:PACKAGE_MODE, Env:PACKAGE_NAME
    }
  }
  return @{ ExitCode = $global:TEST_RUNNER_EXIT_CODE; Output = $output }
}

function Get-Artifact {
  param([string]$Name)
  $path = Join-Path (Join-Path $work "workspace-$script:caseNumber") "artifacts/$Name"
  if (Test-Path $path) { return Get-Content -Raw $path }
  return ''
}

function Get-EditorLaunches {
  $path = Join-Path (Join-Path $work "workspace-$script:caseNumber") 'argv.log'
  if (-not (Test-Path $path)) { return @() }
  return @(Get-Content $path | Where-Object { $_ -like 'Unity.exe|*' })
}

function Get-MatchCount {
  param([string]$Output, [string]$Needle)
  return @(($Output -split "`n") | Where-Object { $_ -like "*$Needle*" }).Count
}

function Get-ErrorLine {
  param([string]$Output)
  return (($Output -split "`n") | Where-Object { $_ -like '*::error::*' }) -join "`n"
}

Write-Host '== test.ps1 grading =='

$result = Invoke-TestStep -Platforms 'editmode' -ExitCode 0 -WritesResults 'true'
Check 'a run with results passes' $result.ExitCode 0
Check 'editor output appears once on the console' (Get-MatchCount $result.Output 'Unity log from Unity.exe') 1
CheckContains 'editor output is kept as an artifact' (Get-Artifact 'editmode.log') 'Unity log from Unity.exe'

$result = Invoke-TestStep -Platforms 'editmode' -ExitCode 2 -WritesResults 'true'
Check 'failing tests keep exit code 2' $result.ExitCode 2

$result = Invoke-TestStep -Platforms 'editmode' -ExitCode 0 -WritesResults 'false'
Check 'exit code 0 without a results file fails' $result.ExitCode 1
$errorLine = Get-ErrorLine $result.Output
CheckContains 'reports it as an error annotation' $errorLine 'wrote no test results'
CheckContains 'the error names the missing results file' $errorLine 'editmode-results.xml'

# The retry reads the log that Invoke-UnityLaunch -LogPath writes.
$Env:UNITY_LICENSE_RETRY_MAX_ATTEMPTS = '2'
$Env:UNITY_LICENSE_RETRY_DELAY_SECONDS = '0'
$result = Invoke-TestStep -Platforms 'editmode' -ExitCode 1 -WritesResults 'false' -LogLine 'License is not active'
Check 'a transient licensing error is retried' (Get-MatchCount $result.Output 'known-transient Unity licensing error (attempt 1 of 2)') 1
Check 'each attempt shows its own log' (Get-MatchCount $result.Output 'Unity log from Unity.exe: License is not active') 2
Check 'the retried run still fails' $result.ExitCode 1
$result = Invoke-TestStep -Platforms 'editmode' -ExitCode 1 -WritesResults 'false' -LogLine 'Compilation failed'
Check 'any other failure is not retried' (Get-MatchCount $result.Output 'known-transient') 0
Remove-Item Env:UNITY_LICENSE_RETRY_MAX_ATTEMPTS, Env:UNITY_LICENSE_RETRY_DELAY_SECONDS

$result = Invoke-TestStep -Platforms 'editmode;playmode' -ExitCode 0 -WritesResults 'editmode'
Check 'a later platform without results still fails the run' $result.ExitCode 1

$result = Invoke-TestStep -Platforms 'standalone' -ExitCode 0 -WritesResults 'true'
Check 'a standalone run with player results passes' $result.ExitCode 0
Check 'player output appears once on the console' (Get-MatchCount $result.Output 'Unity log from UnityTestRunner-Standalone.exe') 1
CheckContains 'player output is kept as an artifact' (Get-Artifact 'standalone-player.log') 'Unity log from UnityTestRunner-Standalone.exe'

$result = Invoke-TestStep -Platforms 'standalone' -ExitCode 0 -WritesResults 'false'
Check 'a standalone player without results fails' $result.ExitCode 1

$result = Invoke-TestStep -Platforms 'COMBINE_RESULTS' -ExitCode 0 -WritesResults 'false'
Check 'COMBINE_RESULTS writes no results file and passes' $result.ExitCode 0

Write-Host '== test.ps1 editor launches =='

# A Windows container has no graphics device: an Editor started without
# -nographics aborts with "Failed to initialize unity graphics" (unity-test-runner#356).
function Test-EditorLaunchesWithoutGraphics {
  param([string]$Name)
  $launches = Get-EditorLaunches
  Check "$Name starts the editor" ($launches.Count -gt 0) $true
  $withGraphics = @($launches | Where-Object { $_ -notlike '*|-nographics|*' })
  Check "$Name starts the editor without a graphics device" ($withGraphics -join "`n") ''
}

foreach ($platforms in 'editmode', 'playmode', 'standalone', 'playmode;editmode;COMBINE_RESULTS') {
  $null = Invoke-TestStep -Platforms $platforms -ExitCode 0 -WritesResults 'true'
  Test-EditorLaunchesWithoutGraphics $platforms
}

$result = Invoke-TestStep -Platforms 'editmode' -ExitCode 0 -WritesResults 'true' -PackageMode
Check 'a package-mode run passes' $result.ExitCode 0
Check 'package mode creates a project, then runs its tests' ((Get-EditorLaunches | ForEach-Object { if ($_ -like '*|-createProject|*') { 'create' } elseif ($_ -like '*|-runTests|*') { 'test' } }) -join ',') 'create,test'
Test-EditorLaunchesWithoutGraphics 'package mode'

Remove-Item -Recurse -Force $work

Write-Host ''
Write-Host "$script:pass passed, $script:fail failed"
# Explicit, because GitHub's pwsh shell otherwise exits with $LASTEXITCODE,
# which the stub left non-zero on purpose.
exit [int]($script:fail -gt 0)
