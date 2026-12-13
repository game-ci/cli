#!/usr/bin/env bash

#
# Set and display project path
#

UNITY_PROJECT_PATH="$GITHUB_WORKSPACE/$PROJECT_PATH"
echo "Using project path \"$UNITY_PROJECT_PATH\"."

if [[ "$PACKAGE_MODE" != "true" && ! -d "$UNITY_PROJECT_PATH/Assets" ]]; then
  echo "::error::The Unity project is missing its Assets directory. Check projectPath. If Assets is empty, commit a placeholder such as Assets/.gitkeep so it exists after checkout."
  TEST_RUNNER_EXIT_CODE=1
  return 1
fi

#
# Set and display the artifacts path
#

echo "Using artifacts path \"$ARTIFACTS_PATH\" to save test results."
FULL_ARTIFACTS_PATH=$GITHUB_WORKSPACE/$ARTIFACTS_PATH

#
# Set and display the coverage results path
#

echo "Using coverage results path \"$COVERAGE_RESULTS_PATH\" to save test coverage results."
FULL_COVERAGE_RESULTS_PATH=$GITHUB_WORKSPACE/$COVERAGE_RESULTS_PATH

#
# Display custom parameters
#

echo "Using custom parameters $CUSTOM_PARAMETERS."

# The following tests are 2019 mode (requires Unity 2019.2.11f1 or later)
# Reference: https://docs.unity3d.com/2019.3/Documentation/Manual/CommandLineArguments.html

#
# Display the unity version
#

echo "Using Unity version \"$UNITY_VERSION\" to test."

#
# Setup token for private package registry.
#

if [ -n "$PRIVATE_REGISTRY_TOKEN" ]; then
  echo "Private registry token detected, creating .upmconfig.toml"

  UPM_CONFIG_TOML_PATH="$HOME/.upmconfig.toml"
  echo "Creating toml at path: $UPM_CONFIG_TOML_PATH"

  touch $UPM_CONFIG_TOML_PATH

  cat > "$UPM_CONFIG_TOML_PATH" <<EOF
  [npmAuth."$SCOPED_REGISTRY_URL"]
  token = "$PRIVATE_REGISTRY_TOKEN"
  alwaysAuth = true
EOF
  # Some npm repositories (Azure Devops) require a user to be configured
  # even if it isn't a valid one.
  if [ -n "$PRIVATE_REGISTRY_USER" ]; then
    echo "Adding user = $PRIVATE_REGISTRY_USER"
    cat >> "$UPM_CONFIG_TOML_PATH" <<EOF
  user = "$PRIVATE_REGISTRY_USER"
EOF
  fi
fi

#
# Create an empty project for testing if in package mode
#

if [ "$PACKAGE_MODE" = "true" ]; then
  echo "Running tests on a Unity package rather than a Unity project."

  if ! command -v jq &> /dev/null
  then
      echo "jq could not be found. This is required for package mode, and is likely the result of using a custom Docker image. Please use the default image or install jq to your custom image."
      exit 1
  fi

  echo ""
  echo "###########################"
  echo "#    Package Folder       #"
  echo "###########################"
  echo ""

  ls -la  "$UNITY_PROJECT_PATH"
  echo ""

  echo "Creating an empty Unity project to add the package $PACKAGE_NAME to."

  TEMP_PROJECT_PATH="./TempProject"

  ${ENGINE_LAUNCH_WRAPPER:-} unity-editor \
    -batchmode \
    -createProject "$TEMP_PROJECT_PATH" \
    -quit

  # use jq to add the package to the temp project through manually modifying Packages/manifest.json
  echo "Adding package to the temporary project's dependencies and testables..."
  echo ""

  PACKAGE_MANIFEST_PATH="$TEMP_PROJECT_PATH/Packages/manifest.json"
  if [ ! -f "$PACKAGE_MANIFEST_PATH" ]; then
      echo "Packages/manifest.json was not created properly. This indicates a problem with the CLI, not with your package. Logging directories and aborting..."

      echo ""
      echo "###########################"
      echo "#   Temp Project Folder   #"
      echo "###########################"
      echo ""

      ls -a "$TEMP_PROJECT_PATH"

      echo ""
      echo "################################"
      echo "# Temp Project Packages Folder #"
      echo "################################"
      echo ""

      ls -a "$TEMP_PROJECT_PATH/Packages"

      exit 1
  fi

  PACKAGE_MANIFEST_JSON=$(cat "$PACKAGE_MANIFEST_PATH")
  if [ -z "$SCOPED_REGISTRY_URL" ] || [ -z "$REGISTRY_SCOPES" ]; then
    echo "$PACKAGE_MANIFEST_JSON" | \
      jq \
      --arg packageName "$PACKAGE_NAME" \
      --arg projectPath "$UNITY_PROJECT_PATH" \
      '.dependencies += {"com.unity.testtools.codecoverage": "1.1.1"} | .dependencies += {"\($packageName)": "file:\($projectPath)"} | . += {testables: ["\($packageName)"]}' \
      > "$PACKAGE_MANIFEST_PATH"

  else

    echo "$PACKAGE_MANIFEST_JSON" | \
      jq \
      --arg packageName "$PACKAGE_NAME" \
      --arg projectPath "$UNITY_PROJECT_PATH" \
      --arg scopedRegistryUrl "$SCOPED_REGISTRY_URL" \
      --argjson registryScopes "$(echo "[\"$REGISTRY_SCOPES\"]" | sed 's/,/","/g')" \
      '.dependencies += {"com.unity.testtools.codecoverage": "1.1.1"} |
      .dependencies += {"\($packageName)": "file:\($projectPath)"} |
      . += {testables: ["\($packageName)"]} |
      . += {scopedRegistries: [{"name":"dependency", "url":"\($scopedRegistryUrl)", scopes: $registryScopes}] }' \
      > "$PACKAGE_MANIFEST_PATH"
  fi

  UNITY_PROJECT_PATH="$TEMP_PROJECT_PATH"

fi

#
# Overall info
#

echo ""
echo "###########################"
echo "#    Artifacts folder     #"
echo "###########################"
echo ""
echo "Creating \"$FULL_ARTIFACTS_PATH\" if it does not exist."
mkdir -p $FULL_ARTIFACTS_PATH

echo ""
echo "###########################"
echo "#    Project directory    #"
echo "###########################"
echo ""
ls -alh "$UNITY_PROJECT_PATH"

#
# coverageEnabled gates the code-coverage flags entirely (game-ci/unity-test-runner#311):
# some Unity versions/configurations crash or fail to compile with
# com.unity.testtools.codecoverage's instrumentation enabled. Default true
# to match prior behavior when unset.
#
COVERAGE_FLAGS=()
if [ -z "$COVERAGE_ENABLED" ] || [ "$COVERAGE_ENABLED" = "true" ]; then
  COVERAGE_FLAGS=(-coverageResultsPath "$FULL_COVERAGE_RESULTS_PATH" -enableCodeCoverage -debugCodeOptimization -coverageOptions "$COVERAGE_OPTIONS")
else
  echo "Code coverage disabled (coverageEnabled=false)."
fi

run_unity_with_log() {
  local logfile="$1"
  shift
  : > "$logfile" || return 1

  # A Unity descendant can inherit stdout and outlive the editor. Write to a
  # regular file, then stop following it when the launched process exits.
  "$@" >> "$logfile" 2>&1 &
  local unity_pid=$!
  local tail_status=0
  local unity_status=0
  tail -n +1 --pid="$unity_pid" --sleep-interval=0.2 -f -- "$logfile" || tail_status=$?
  wait "$unity_pid" || unity_status=$?
  if [[ $unity_status -ne 0 ]]; then
    return "$unity_status"
  fi
  return "$tail_status"
}

#
# Testing for each platform
#
for platform in ${TEST_PLATFORMS//;/ }; do
  if [[ "$platform" == "standalone" ]]; then
    echo ""
    echo "###########################"
    echo "#   Building Standalone   #"
    echo "###########################"
    echo ""

    # Create directories if they do not exist
    mkdir -p "$UNITY_PROJECT_PATH/Assets/Editor/"
    mkdir -p "$UNITY_PROJECT_PATH/Assets/Player/"
    # Copy the scripts
    cp -R "${TEST_RUNNER_ACTION_DIR:-/UnityTestRunnerAction}/Assets/Editor/" "$UNITY_PROJECT_PATH/Assets/Editor/"
    cp -R "${TEST_RUNNER_ACTION_DIR:-/UnityTestRunnerAction}/Assets/Player/" "$UNITY_PROJECT_PATH/Assets/Player/"
    # Verify recursive paths
    ls -Ralph "$UNITY_PROJECT_PATH/Assets/Editor/"
    ls -Ralph "$UNITY_PROJECT_PATH/Assets/Player/"

    runTests=(-runTests -testPlatform StandaloneLinux64 -builtTestRunnerPath "$UNITY_PROJECT_PATH/Build/UnityTestRunner-Standalone")
  else
    echo ""
    echo "###########################"
    echo "#   Testing in $platform  #"
    echo "###########################"
    echo ""

    if [[ "$platform" != "COMBINE_RESULTS" ]]; then
      runTests=(-runTests -testPlatform "$platform" -testResults "$FULL_ARTIFACTS_PATH/$platform-results.xml")
    else
      runTests=(-quit)
    fi
  fi

  # CUSTOM_PARAMETERS is a single string of Unity CLI args. Split it the way a
  # shell would (quotes and backslashes honoured, so `-testCategory "a;b"` from
  # the Unity manual reaches Unity as two args) without ever executing it: xargs
  # only parses, printf only echoes the tokens back. An earlier version used
  # eval, which let user-controlled CUSTOM_PARAMETERS inject shell syntax.
  xargs -r true <<< "$CUSTOM_PARAMETERS" || { echo "Invalid customParameters (unbalanced quote?): $CUSTOM_PARAMETERS" >&2; exit 1; }
  mapfile -t customParameters < <(xargs -r printf '%s\n' <<< "$CUSTOM_PARAMETERS")

  TEST_EXIT_CODE=0
  run_unity_with_log "$FULL_ARTIFACTS_PATH/$platform.log" ${ENGINE_LAUNCH_WRAPPER:-} unity-editor \
    -batchmode \
    -logFile /dev/stdout \
    -projectPath "$UNITY_PROJECT_PATH" \
    "${runTests[@]}" \
    "${COVERAGE_FLAGS[@]}" \
    "${customParameters[@]}" || TEST_EXIT_CODE=$?

  if [[ $TEST_EXIT_CODE -eq 0 && "$platform" == "standalone" ]]; then
    echo ""
    echo "###########################"
    echo "#    Testing Standalone   #"
    echo "###########################"
    echo ""

    # Code Coverage currently only supports code ran in the Editor and not in Standalone/Player.
    # https://docs.unity3d.com/Packages/com.unity.testtools.codecoverage@1.2/manual/TechnicalDetails.html#how-it-works

    run_unity_with_log "$FULL_ARTIFACTS_PATH/$platform-player.log" \
      xvfb-run -a -e /dev/stdout "$UNITY_PROJECT_PATH/Build/UnityTestRunner-Standalone" \
      -batchmode \
      -nographics \
      -logFile /dev/stdout \
      -testResults "$FULL_ARTIFACTS_PATH/$platform-results.xml" || TEST_EXIT_CODE=$?
  fi

  # Unity can exit 0 without having run any tests: an editor that crashes at
  # startup or is cut short writes no results file (cli#317, cli#318).
  RESULTS_PATH="$FULL_ARTIFACTS_PATH/$platform-results.xml"
  RESULTS_MISSING=false
  if [[ $TEST_EXIT_CODE -eq 0 && "$platform" != "COMBINE_RESULTS" && ! -f "$RESULTS_PATH" ]]; then
    RESULTS_MISSING=true
    echo "::error::Unity exited with code 0 but wrote no test results to $RESULTS_PATH, so the $platform tests did not run. See the Unity log above for where it stopped."
    TEST_EXIT_CODE=1
  fi

  # Display results
  if [ "$RESULTS_MISSING" = "true" ]; then
    echo "Run failure (no test results)";
  elif [ $TEST_EXIT_CODE -eq 0 ]; then
    echo "Run succeeded, no failures occurred";
  elif [ $TEST_EXIT_CODE -eq 2 ]; then
    echo "Run succeeded, some tests failed";
  elif [ $TEST_EXIT_CODE -eq 3 ]; then
    echo "Run failure (other failure)";
  else
    echo "Unexpected exit code $TEST_EXIT_CODE";
  fi

  if [ $TEST_EXIT_CODE -ne 0 ]; then
    TEST_RUNNER_EXIT_CODE=$TEST_EXIT_CODE
  fi

  echo ""
  echo "###########################"
  echo "#    $platform Results    #"
  echo "###########################"
  echo ""

  if [[ "$platform" != "COMBINE_RESULTS" && -f "$RESULTS_PATH" ]]; then
    cat "$RESULTS_PATH"
    grep test-run "$RESULTS_PATH" | grep Passed
  fi
done

# TEST_RUNNER_EXIT_CODE stays 0 if every platform above passed (loop only
# ever raises it, never resets it back down).
if [ -z "$TEST_RUNNER_EXIT_CODE" ]; then
  TEST_RUNNER_EXIT_CODE=0
fi

#
# Permissions
#

# Make a given user owner of all artifacts
if [[ -n "$CHOWN_FILES_TO" ]]; then
  chown -R "$CHOWN_FILES_TO" "$UNITY_PROJECT_PATH"
  chown -R "$CHOWN_FILES_TO" "$FULL_ARTIFACTS_PATH"
  if [ -d "$FULL_COVERAGE_RESULTS_PATH" ]; then
    chown -R "$CHOWN_FILES_TO" "$FULL_COVERAGE_RESULTS_PATH"
  fi
fi

# Add read permissions for everyone to all artifacts
chmod -R a+r "$UNITY_PROJECT_PATH"
chmod -R a+r "$FULL_ARTIFACTS_PATH"

# Check if coverage results directory exists
if [ -d "$FULL_COVERAGE_RESULTS_PATH" ]; then
  chmod -R a+r "$FULL_COVERAGE_RESULTS_PATH"
elif [ -z "$COVERAGE_ENABLED" ] || [ "$COVERAGE_ENABLED" = "true" ]; then
  echo "Coverage results directory does not exist. If you are expecting coverage results, please make sure the Code Coverage package is installed in your unity project and that it is set up correctly."
fi
