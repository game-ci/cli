#!/usr/bin/env bash
#
# Behavioural tests for the licensing step scripts under
# dist/platforms/ubuntu/steps, run against a stub Unity.Licensing.Client.
#
# Sibling of validate-platform-scripts.sh, which only parses these files.
# Parsing is not enough here: the thing that actually matters about the
# licensing steps is *which* client invocation each credential combination
# produces, and whether the seat is given back on every exit path. Both are
# behaviour, and neither is visible to a syntax check or to a TypeScript unit
# test - the logic lives in bash.
#
# The seat-return case is the one worth the machinery. Unity's move of
# Personal onto per-organization seats means a leaked seat breaks every
# later run on the account, not just the run that leaked it, so
# "return_license ran even though the build hard-exited" is a real
# regression test rather than a hypothetical one.
#
# No Unity, no Docker, no network - the stub records its argv and exits with
# whatever the test asks for.

set -u

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STEPS_SRC="$REPO_ROOT/dist/platforms/ubuntu/steps"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

export ARGV_LOG="$WORK/argv.log"
: > "$ARGV_LOG"

cat > "$WORK/Unity.Licensing.Client" <<'STUB'
#!/usr/bin/env bash
# --help is a capability probe, not an activation - it is answered without
# touching ARGV_LOG so it cannot perturb the argv assertions below.
# STUB_CLIENT_NO_INCLUDE_PERSONAL=1 emulates Unity.Licensing.Client 1.12.1
# (bundled with 2020.3.49f1), which has --activate-all but not
# --include-personal. Default is a modern client that has both.
if [ "$1" = "--help" ]; then
  echo "  --username     Optional user name"
  echo "  --password     Optional password"
  echo "  --activate-all (Default: false) Activate all subscriptions"
  if [ -z "${STUB_CLIENT_NO_INCLUDE_PERSONAL:-}" ]; then
    echo "  --include-personal (Default: false) Include personal license"
  fi
  exit 0
fi
echo "CLIENT $*" >> "$ARGV_LOG"
echo "${STUB_OUTPUT:-stub output}"
exit "${STUB_EXIT:-0}"
STUB
chmod +x "$WORK/Unity.Licensing.Client"

# The serial and .ulf strategies drive the editor rather than the licensing
# client, so the backwards-compatibility checks below need it stubbed too.
cat > "$WORK/unity-editor" <<'STUB'
#!/usr/bin/env bash
echo "EDITOR $*" >> "$ARGV_LOG"
# STUB_OUTPUT lets a case drive the editor's output the same way it can the
# licensing client's - needed for the return paths, which run the editor.
if [ -n "${STUB_OUTPUT:-}" ]; then
  echo "$STUB_OUTPUT"
  exit "${STUB_EXIT:-0}"
fi
echo "LICENSE SYSTEM [CI stub] Next license update check is after 2099-01-01T00:00:00"
# Account credentials with no serial is the personal-activation route. The
# real editor answers it with an entitlement resolution and a Personal serial
# assignment, and exits non-zero anyway when run outside a project - so the
# stub reproduces both, or success detection would be tested against output
# the editor never actually produces.
if [[ "$*" == *"-username"* && "$*" != *"-serial"* ]]; then
  echo "[Licensing::Client] Successfully resolved entitlements"
  echo "[Licensing::Module] Serial number assigned to: 1375199680824-UnityPersXXXX"
  echo "Pro License: NO"
  exit "${STUB_EXIT:-1}"
fi
exit "${STUB_EXIT:-0}"
STUB
chmod +x "$WORK/unity-editor"
export PATH="$WORK:$PATH"

export UNITY_LICENSING_CLIENT_PATH="$WORK/Unity.Licensing.Client"
export ACTIVATE_LICENSE_PATH="$WORK/activate"
mkdir -p "$ACTIVATE_LICENSE_PATH"
export STEPS_DIR="$STEPS_SRC"

PASS=0
FAIL=0

# Runs a step script with only the credentials a case explicitly sets, so a
# stray UNITY_* in the ambient environment can't change which branch is taken.
run_step() {
  # RETURN_LICENSE_ONLY/ACTIVATE_ONLY are cleared too: they select which branch
  # runsteps.sh takes, so one left set in the ambient environment would make a
  # case exercise a different path than its name claims. Assignments in "$@"
  # still win - env applies -u before them.
  #
  # The retry knobs are cleared for the mirror-image reason: they do not change
  # which branch runs, but they change how long it waits and how many times it
  # tries, so an ambient value would make a case assert against the parent
  # environment instead of the script. The cases that want a specific value
  # pass it in "$@", which still wins.
  env -u UNITY_LICENSING_METHOD -u UNITY_SERIAL -u UNITY_LICENSE \
      -u UNITY_LICENSE_FILE -u UNITY_LICENSING_SERVER -u UNITY_EMAIL -u UNITY_PASSWORD \
      -u UNITY_LICENSE_RETRY_DELAY_SECONDS -u UNITY_LICENSE_RETRY_MAX_ATTEMPTS \
      -u RETURN_LICENSE_ONLY -u ACTIVATE_ONLY -u FLOATING_LICENSE -u FLOATING_LEASES_DIR \
      "$@"
}

check() {
  if [[ "$2" == *"$3"* ]]; then
    echo "  PASS $1"
    PASS=$((PASS + 1))
  else
    echo "  FAIL $1"
    echo "       expected to contain: $3"
    echo "       actual:              $2"
    FAIL=$((FAIL + 1))
  fi
}

# Exit status matters as much as the message here: the no-seat bug was
# precisely a case where the script said the right thing and still succeeded.
# This file runs under `set -u` and not `set -e`, so a status has to be
# captured and asserted explicitly - checking output alone would pass even if
# the script exited 0.
check_failed() {
  if [ "$2" -ne 0 ]; then
    echo "  PASS $1"
    PASS=$((PASS + 1))
  else
    echo "  FAIL $1"
    echo "       expected a non-zero exit status, got: $2"
    FAIL=$((FAIL + 1))
  fi
}

# Equality rather than containment: used where a wrong-but-present value would
# pass a substring match (a delay of "160" is contained in "1160").
check_eq() {
  if [ "$2" = "$3" ]; then
    echo "  PASS $1"
    PASS=$((PASS + 1))
  else
    echo "  FAIL $1"
    echo "       expected: $3"
    echo "       actual:   $2"
    FAIL=$((FAIL + 1))
  fi
}

refute() {
  if [[ "$2" != *"$3"* ]]; then
    echo "  PASS $1"
    PASS=$((PASS + 1))
  else
    echo "  FAIL $1 (unexpectedly contained: $3)"
    FAIL=$((FAIL + 1))
  fi
}

echo "Personal activation"
: > "$ARGV_LOG"
OUT=$(run_step UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" \
  bash -c 'source "$STEPS_DIR/activate.sh"' 2>&1)
check "email+password resolves to the personal strategy" "$OUT" "Licensing method: personal"
check "activation succeeds" "$OUT" "Activation complete."
check "invokes the licensing client, not the editor" "$(cat "$ARGV_LOG")" \
  "CLIENT --activate-all --include-personal --username ci@example.com --password pw123456"

# Regression: the licensing client exits 0 when it has *processed* an
# activation request, not when it has been granted a seat. Unity 2020.3.49f1's
# client 1.12.1 ends a personal activation with "No seat available." and still
# exits 0, so activate.sh reported "Activation complete." and the build went on
# to fail later with an unrelated-looking licensing error. Measured against
# real editors by .github/workflows/licensing-capability-matrix.yml.
: > "$ARGV_LOG"
OUT=$(run_step UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" \
  STUB_OUTPUT="Activation processed successfully.
No seat available.
Trying to update entitlement license file ...
No license activation found for this computer. (UnityEntitlementLicense.xml)" \
  bash -c 'source "$STEPS_DIR/activate.sh"' 2>&1)
NO_SEAT_STATUS=$?
refute "does not report success when no seat was assigned" "$OUT" "Activation complete."
check "and says so explicitly" "$OUT" "assigned no seat"
check_failed "and exits non-zero, not merely warning" "$NO_SEAT_STATUS"

# The inverse: a genuine seat assignment must still be treated as success.
: > "$ARGV_LOG"
OUT=$(run_step UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" \
  STUB_OUTPUT="Activation processed successfully.
Seat ID: 1375199680824-UnityPersonal
Status: [200] ASSIGN_SEAT" \
  bash -c 'source "$STEPS_DIR/activate.sh"' 2>&1)
check "still reports success when a seat was assigned" "$OUT" "Activation complete."

# On editors whose licensing client cannot request a Personal seat (2020.3's
# 1.12.1 has no --include-personal), activation goes through the EDITOR with
# account credentials and no serial. Measured working on 2020.3.49f1 by
# .github/workflows/licensing-diagnostic.yml - the route had never been tried,
# and 2020.3 was nearly documented as unable to use Personal seats at all.
: > "$ARGV_LOG"
OUT=$(run_step UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" \
  STUB_CLIENT_NO_INCLUDE_PERSONAL=1 \
  bash -c 'source "$STEPS_DIR/activate.sh"' 2>&1)
check "uses the editor when the client cannot request a Personal seat" "$OUT" \
  "activating through the editor instead"
check "and the editor call carries no serial" "$(cat "$ARGV_LOG")" \
  "EDITOR -logFile /dev/stdout -quit -username ci@example.com -password pw123456"
refute "and really passes no -serial" "$(cat "$ARGV_LOG")" "-serial"
check "and reports success" "$OUT" "Activation complete."

# Regression, live on 2020.3.49f1 despite the success case just above: this
# editor route treated "Successfully resolved entitlements" alone as proof of
# a granted seat, but that line only means the query to Unity's server
# succeeded - it prints on the failing runs too. Only "Serial number assigned
# to" reports a real grant.
: > "$ARGV_LOG"
OUT=$(run_step UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" \
  STUB_CLIENT_NO_INCLUDE_PERSONAL=1 UNITY_LICENSE_RETRY_MAX_ATTEMPTS=1 \
  STUB_OUTPUT="[Licensing::Client] Error: Code 500 while processing request (status: Unable to update licenses. Errors: No ULF license found.,No license activation found for this computer.)
[Licensing::Client] Successfully resolved entitlements
[Licensing::Module] Error: License is not active (com.unity.editor.headless). HasEntitlements will fail.
No valid Unity Editor license found. Please activate your license." \
  bash -c 'source "$STEPS_DIR/activate.sh"' 2>&1)
NO_ENTITLEMENT_STATUS=$?
refute "editor route does not report success on resolved-but-empty entitlements" "$OUT" "Activation complete."
check_failed "and exits non-zero" "$NO_ENTITLEMENT_STATUS"
check "and names the failure Unity actually reported" "$OUT" \
  "Unity did not grant a Personal seat for this editor version"
check "and rules out a seat-limit problem" "$OUT" \
  "not a credentials or seat-limit problem"

# What this message is allowed to conclude, and what it is not.
#
# It used to end with "this editor version may not support headless Personal
# activation on this account at all". That is a statement about a Unity version,
# and it was wrong: the identical route on the identical editor, account and
# image tag was measured granting a seat on 2026-09-11
# ("Serial number assigned to: <id>-UnityPersXXXX") and failing on 2026-09-18,
# with no code change between them. A user was told their version was
# unsupported on the strength of one of those runs.
#
# So the message must offer what actually works rather than a verdict. Pinned
# because the wrong version of this sentence is the single most expensive thing
# in this file: it sends people to change Unity versions, or to give up, when
# re-running or switching to the serial route is what helps.
refute "does not tell the user their Unity version is unsupported" "$OUT" \
  "may not support headless Personal"
refute "and offers no other 'no known fix' verdict" "$OUT" \
  "no known code-side fix"
refute "and never points a user at a file in this repository" "$OUT" \
  "licensing-capability-matrix.yml"
check "instead saying a re-run can clear it" "$OUT" "Re-run the job"
check "and pointing at the serial route as the working alternative" "$OUT" \
  "UNITY_SERIAL"
check "and at the newer editors, which activate differently" "$OUT" \
  "2022.3 or newer"
# The message is read by someone whose build just failed, not by a maintainer.
# It got long enough once to cite a workflow file and explain our own grading
# history at them; this keeps it to what happened plus what to do.
MESSAGE_LINES="$(printf '%s\n' "$OUT" \
  | sed -n '/Unity did not grant a Personal seat/,/activates a different way/p' \
  | wc -l | tr -d ' ')"
if [ "$MESSAGE_LINES" -le 8 ]; then
  echo "  PASS and stays short enough to read in a build log"
  PASS=$((PASS + 1))
else
  echo "  FAIL it is $MESSAGE_LINES lines long - too long for someone whose build just failed"
  FAIL=$((FAIL + 1))
fi

# The modern client must keep using the client route, not regress onto the
# editor - the editor route exists only for editors that cannot do it.
: > "$ARGV_LOG"
OUT=$(run_step UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" \
  bash -c 'source "$STEPS_DIR/activate.sh"' 2>&1)
refute "still prefers the licensing client where it is capable" "$OUT" \
  "activating through the editor instead"
check "and that is the client, not the editor" "$(cat "$ARGV_LOG")" "CLIENT --activate-all"

echo "Personal return"
: > "$ARGV_LOG"
run_step UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" \
  bash -c 'source "$STEPS_DIR/return_license.sh"' > /dev/null 2>&1
check "returns the seat with --return-ulf" "$(cat "$ARGV_LOG")" "CLIENT --return-ulf"

echo "Strategy precedence"
OUT=$(run_step UNITY_LICENSING_SERVER="http://ls:8080" UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" \
  bash -c 'source "$STEPS_DIR/activate.sh"' 2>&1)
# Floating-server users commonly set account credentials too; personal must
# not steal those runs away from their license server.
check "a licensing server still wins over personal" "$OUT" "Licensing method: floating"

OUT=$(run_step UNITY_SERIAL="F4-XXXX" UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" \
  bash -c 'source "$STEPS_DIR/activate.sh"' 2>&1)
check "a serial still wins over personal" "$OUT" "Licensing method: serial"

: > "$ARGV_LOG"
OUT=$(run_step UNITY_LICENSING_METHOD="personal" UNITY_SERIAL="F4-XXXX" \
  UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" \
  bash -c 'source "$STEPS_DIR/activate.sh"' 2>&1)
check "an explicit method overrides detection" "$OUT" "Licensing method: personal"
check "and actually takes the personal branch" "$(cat "$ARGV_LOG")" "--activate-all"

OUT=$(run_step bash -c 'source "$STEPS_DIR/activate.sh"' 2>&1)
check "no credentials still reports undetermined" "$OUT" "could not be determined"
check "and lists the personal option" "$OUT" "UNITY_EMAIL + UNITY_PASSWORD"

echo "Exhaustive precedence parity with the pre-personal script"
# The strongest guard available here: for all 64 combinations of the six
# licensing env vars, the strategy chosen today must equal the branch the
# original activate.sh took, with `personal` allowed only where the original
# matched nothing and exited 1.
#
# Spot checks miss this. Routing activation through a resolver is exactly the
# kind of change that looks equivalent and quietly reorders one branch for one
# credential combination that nobody on the team happens to use.
source "$STEPS_SRC/licensing_method.sh"

# The original chain, verbatim from before `personal` existed.
original_strategy() {
  if { [ -z "$UNITY_SERIAL" ] || [ -z "$UNITY_EMAIL" ] || [ -z "$UNITY_PASSWORD" ]; } &&
     { [ -n "$UNITY_LICENSE" ] || [ -n "$UNITY_LICENSE_FILE" ]; }; then
    echo "file"
  elif [ -n "$UNITY_SERIAL" ] && [ -n "$UNITY_EMAIL" ] && [ -n "$UNITY_PASSWORD" ]; then
    echo "serial"
  elif [ -n "$UNITY_LICENSING_SERVER" ]; then
    echo "floating"
  else
    echo ""
  fi
}

MATRIX_MISMATCHES=0
MATRIX_NEW=0
for mask in $(seq 0 63); do
  UNITY_LICENSING_METHOD=''
  (( mask & 1 ))  && UNITY_SERIAL='F4-XXXX'          || UNITY_SERIAL=''
  (( mask & 2 ))  && UNITY_EMAIL='ci@example.com'    || UNITY_EMAIL=''
  (( mask & 4 ))  && UNITY_PASSWORD='pw123456'       || UNITY_PASSWORD=''
  (( mask & 8 ))  && UNITY_LICENSE='<License/>'      || UNITY_LICENSE=''
  (( mask & 16 )) && UNITY_LICENSE_FILE='/tmp/a.ulf' || UNITY_LICENSE_FILE=''
  (( mask & 32 )) && UNITY_LICENSING_SERVER='http://ls:8080' || UNITY_LICENSING_SERVER=''

  before="$(original_strategy)"
  after="$(resolve_unity_licensing_method)"

  if [ "$before" = "$after" ]; then
    continue
  fi

  # The one sanctioned difference: a combination the original refused to
  # activate at all now resolves to personal.
  if [ -z "$before" ] && [ "$after" = "personal" ] &&
     [ -n "$UNITY_EMAIL" ] && [ -n "$UNITY_PASSWORD" ]; then
    MATRIX_NEW=$((MATRIX_NEW + 1))
    continue
  fi

  echo "  FAIL mask=$mask changed strategy: '$before' -> '$after'"
  echo "       SERIAL='$UNITY_SERIAL' EMAIL='$UNITY_EMAIL' PASSWORD='$UNITY_PASSWORD'"
  echo "       LICENSE='$UNITY_LICENSE' LICENSE_FILE='$UNITY_LICENSE_FILE' SERVER='$UNITY_LICENSING_SERVER'"
  MATRIX_MISMATCHES=$((MATRIX_MISMATCHES + 1))
done
unset UNITY_SERIAL UNITY_EMAIL UNITY_PASSWORD UNITY_LICENSE UNITY_LICENSE_FILE UNITY_LICENSING_SERVER UNITY_LICENSING_METHOD

check "all 64 credential combinations keep their original strategy" "$MATRIX_MISMATCHES" "0"
check "exactly one combination newly resolves to personal" "$MATRIX_NEW" "1"

echo "Backwards compatibility (pre-existing setups must not change branch)"
# These are the combinations most at risk from routing activation through a
# resolved strategy instead of the original inline conditions. Each asserts the
# branch this script took before `personal` existed.

OUT=$(run_step UNITY_LICENSE="<License/>" UNITY_LICENSING_SERVER="http://ls:8080" \
  bash -c 'source "$STEPS_DIR/activate.sh"' 2>&1)
check "a .ulf still beats a licensing server" "$OUT" "Licensing method: file"

OUT=$(run_step UNITY_SERIAL="F4-XXXX" UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw" \
  UNITY_LICENSING_SERVER="http://ls:8080" \
  bash -c 'source "$STEPS_DIR/activate.sh"' 2>&1)
check "serial credentials still beat a licensing server" "$OUT" "Licensing method: serial"

OUT=$(run_step UNITY_SERIAL="F4-XXXX" UNITY_LICENSE="<License/>" \
  bash -c 'source "$STEPS_DIR/activate.sh"' 2>&1)
# Incomplete serial credentials must still fall through to the .ulf, which is
# what the original "all three or nothing" condition did.
check "a bare serial does not beat a .ulf" "$OUT" "Licensing method: file"

# The dangerous direction: a return that used to happen must still happen.
# The original return conditions keyed off the raw env vars, not the strategy.
: > "$ARGV_LOG"
run_step UNITY_SERIAL="F4-XXXX" UNITY_LICENSE="<License/>" \
  bash -c 'source "$STEPS_DIR/return_license.sh"' > /dev/null 2>&1
check "a .ulf run with UNITY_SERIAL set still issues a serial return" "$(cat "$ARGV_LOG")" "EDITOR"
check "and it is a -returnlicense call" "$(cat "$ARGV_LOG")" "-returnlicense"

: > "$ARGV_LOG"
run_step UNITY_LICENSE="<License/>" UNITY_LICENSING_SERVER="http://ls:8080" FLOATING_LICENSE="lease" \
  bash -c 'source "$STEPS_DIR/return_license.sh"' > /dev/null 2>&1
check "a run with a licensing server still issues a floating return" "$(cat "$ARGV_LOG")" "--return-floating"

: > "$ARGV_LOG"
run_step UNITY_LICENSING_METHOD="serial" UNITY_SERIAL="F4-XXXX" UNITY_LICENSING_SERVER="http://ls:8080" \
  bash -c 'source "$STEPS_DIR/return_license.sh"' > /dev/null 2>&1
# An explicit strategy has to govern the return too, or the run would activate
# one license and hand back a different one.
check "an explicit strategy governs the return" "$(cat "$ARGV_LOG")" "-returnlicense"
refute "and does not fall back to floating" "$(cat "$ARGV_LOG")" "--return-floating"

# A serial-mode return has to authenticate, exactly like the activation it
# undoes. Without credentials the returning editor starts a fresh licensing
# client with no session and reports "Access token is unavailable; failed to
# update", then "Failed to return entitlement license" - and because that
# string is in the transient pattern above, it is retried through the full
# backoff before the seat is leaked anyway. mac/steps/return_license.sh and
# both windows return scripts have always passed these; the ubuntu steps
# script lost them, which is what this asserts can not happen again.
: > "$ARGV_LOG"
run_step UNITY_LICENSING_METHOD="serial" UNITY_SERIAL="F4-XXXX" \
  UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" \
  bash -c 'source "$STEPS_DIR/return_license.sh"' > /dev/null 2>&1
check "a serial return authenticates with the account username" "$(cat "$ARGV_LOG")" "-username ci@example.com"
check "a serial return authenticates with the account password" "$(cat "$ARGV_LOG")" "-password pw123456"

echo "Ambiguous licensing method warning"
# A credential that names a specific strategy (a .ulf, a real serial, a
# licensing server) but gets silently overridden by a different strategy is
# exactly what took two real regressions (game-ci/cli#254, #255) to fully
# diagnose - nothing said out loud which of several plausible strategies
# actually got used. warn_if_licensing_method_ambiguous exists so it does.
OUT=$(run_step UNITY_LICENSE="<License/>" UNITY_SERIAL="F4-XXXX" UNITY_EMAIL="ci@example.com" \
  UNITY_PASSWORD="pw123456" \
  bash -c 'source "$STEPS_DIR/licensing_method.sh"; resolve_unity_licensing_method' 2>&1)
check "warns when a .ulf is overridden by a complete serial triple" "$OUT" \
  "A Unity license file (.ulf) was provided, but 'serial' activation is being used instead"

OUT=$(run_step UNITY_SERIAL="F4-XXXX" UNITY_LICENSING_SERVER="http://ls:8080" \
  bash -c 'source "$STEPS_DIR/licensing_method.sh"; resolve_unity_licensing_method' 2>&1)
check "warns when a bare serial is overridden by floating" "$OUT" \
  "UNITY_SERIAL was provided, but 'floating' activation is being used instead"

OUT=$(run_step UNITY_SERIAL="F4-XXXX" UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" \
  bash -c 'source "$STEPS_DIR/licensing_method.sh"; resolve_unity_licensing_method' 2>&1)
refute "does not warn when a complete serial triple is the only thing given" "$OUT" "##[warning]"

OUT=$(run_step UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" \
  bash -c 'source "$STEPS_DIR/licensing_method.sh"; resolve_unity_licensing_method' 2>&1)
refute "does not warn for a plain personal setup - nothing more specific was given" "$OUT" "##[warning]"

OUT=$(run_step UNITY_LICENSING_METHOD="file" UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" \
  bash -c 'source "$STEPS_DIR/licensing_method.sh"; resolve_unity_licensing_method' 2>&1)
refute "does not warn when an explicit UNITY_LICENSING_METHOD is set" "$OUT" "##[warning]"

echo "License file activation output"
# Regression test for game-ci/cli#252: the .ulf branch used to capture
# unity-editor's output into a variable via command substitution instead of
# streaming it through `tee` like every other strategy here, so a genuine
# (non-transient) failure surfaced nothing but the generic "Unclassified
# error" summary - the actual reason Unity gave was silently discarded.
: > "$ARGV_LOG"
cat > "$WORK/unity-editor" <<'STUB'
#!/usr/bin/env bash
echo "EDITOR $*" >> "$ARGV_LOG"
echo "DistinctiveActivationFailureReason: seat already in use by another machine"
exit 1
STUB
chmod +x "$WORK/unity-editor"
OUT=$(run_step UNITY_LICENSE="<License/>" UNITY_LICENSE_RETRY_MAX_ATTEMPTS=1 \
  bash -c 'source "$STEPS_DIR/activate.sh"' 2>&1)
check "a failed license-file activation surfaces Unity's actual output" "$OUT" \
  "DistinctiveActivationFailureReason"
check "and still reports the generic summary alongside it" "$OUT" "Unclassified error"

# Restore the always-succeeding stub for every test below.
cat > "$WORK/unity-editor" <<'STUB'
#!/usr/bin/env bash
echo "EDITOR $*" >> "$ARGV_LOG"
echo "LICENSE SYSTEM [CI stub] Next license update check is after 2099-01-01T00:00:00"
exit "${STUB_EXIT:-0}"
STUB
chmod +x "$WORK/unity-editor"

echo "File-to-personal activation fallback"
# Regression coverage for game-ci/cli#254/#255/#256's own history: a personal
# .ulf is bound to whichever machine originally requested it, so loading it
# directly fails with "Machine bindings don't match" on any other machine -
# every ephemeral CI container, every run (reported live against
# MirrorNetworking/Mirror). Two earlier, narrower fixes here didn't hold up -
# one couldn't reliably reuse a real personal .ulf's embedded serial, the
# other unconditionally preferred personal over file and broke activation on
# Unity versions whose bundled licensing client predates the
# --activate-all/--include-personal flags personal activation needs (also
# confirmed live: 2020.3.49f1 had been activating fine via plain file
# loading). The fix that actually holds for both: try file first,
# unconditionally, and fall back to personal only on this one specific,
# recognisable failure signature.
cat > "$WORK/unity-editor" <<'STUB'
#!/usr/bin/env bash
echo "EDITOR $*" >> "$ARGV_LOG"
# Mirrors the real failure exactly (MirrorNetworking/Mirror 2020.3.49f1): a
# machine-binding mismatch also emits "Access token is unavailable", which IS a
# transient signature. Without both lines the retry-budget test below passes
# trivially, because nothing would have triggered a retry in the first place.
echo "[Licensing::Module] Error: Access token is unavailable; failed to update"
echo "[Licensing::Client] Error: Code 400 while processing request (status: Machine bindings don't match)"
exit 1
STUB
chmod +x "$WORK/unity-editor"

: > "$ARGV_LOG"
OUT=$(run_step UNITY_LICENSE="<License/>" UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" \
  UNITY_LICENSE_RETRY_MAX_ATTEMPTS=1 \
  bash -c 'source "$STEPS_DIR/activate.sh"' 2>&1)
check "falls back to personal on a machine-binding mismatch" "$OUT" \
  "falling back to activating with the Unity account"
check "and the fallback actually succeeds" "$OUT" "Activation complete."
refute "and does not also report the generic failure summary" "$OUT" "Unclassified error"
check "the file activation is attempted first" "$(head -n 1 "$ARGV_LOG")" "EDITOR"
check "the fallback invokes the licensing client, not another editor call" "$(cat "$ARGV_LOG")" \
  "CLIENT --activate-all --include-personal --username ci@example.com --password pw123456"

# Regression: the fallback used to pass --include-personal unconditionally, which
# Unity.Licensing.Client 1.12.1 (bundled with 2020.3.49f1) rejects outright with
# "Option 'include-personal' is unknown" and exit 33 - so the fallback failed on
# exactly the older editors it existed to rescue. Observed against
# MirrorNetworking/Mirror's 2020.3.49f1 matrix cell. The flags are now probed from
# the client's own --help output.
: > "$ARGV_LOG"
OUT=$(run_step UNITY_LICENSE="<License/>" UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" \
  UNITY_LICENSE_RETRY_MAX_ATTEMPTS=1 STUB_CLIENT_NO_INCLUDE_PERSONAL=1 \
  bash -c 'source "$STEPS_DIR/activate.sh"' 2>&1)
check "falls back to personal on an older licensing client too" "$OUT" \
  "falling back to activating with the Unity account"
check "and that fallback succeeds rather than erroring on an unknown option" "$OUT" \
  "Activation complete."
check "and omits --include-personal when the client does not support it" "$(cat "$ARGV_LOG")" \
  "CLIENT --activate-all --username ci@example.com --password pw123456"
refute "and really does not pass --include-personal" "$(cat "$ARGV_LOG")" "--include-personal"

# A machine-binding mismatch is permanent, so it must not burn the retry budget
# before reaching the fallback - the same failing activation also emits
# "Access token is unavailable", which IS a transient signature.
: > "$ARGV_LOG"
OUT=$(run_step UNITY_LICENSE="<License/>" UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" \
  UNITY_LICENSE_RETRY_MAX_ATTEMPTS=4 \
  bash -c 'source "$STEPS_DIR/activate.sh"' 2>&1)
refute "does not retry a machine-binding mismatch as though it were transient" "$OUT" \
  "known-transient Unity licensing error (attempt 1 of 4)"
check "the file activation is tried exactly once before falling back" \
  "$(grep -c '^EDITOR' "$ARGV_LOG")" "1"

: > "$ARGV_LOG"
OUT=$(run_step UNITY_LICENSE="<License/>" UNITY_LICENSE_RETRY_MAX_ATTEMPTS=1 \
  bash -c 'source "$STEPS_DIR/activate.sh"' 2>&1)
refute "does not fall back without account credentials to fall back with" "$OUT" \
  "falling back to activating with the Unity account"
refute "and never invokes the licensing client" "$(cat "$ARGV_LOG")" "CLIENT"
check "so it still reports the generic failure summary" "$OUT" "Unclassified error"

cat > "$WORK/unity-editor" <<'STUB'
#!/usr/bin/env bash
echo "EDITOR $*" >> "$ARGV_LOG"
echo "Some other, unrelated activation failure"
exit 1
STUB
chmod +x "$WORK/unity-editor"

: > "$ARGV_LOG"
OUT=$(run_step UNITY_LICENSE="<License/>" UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" \
  UNITY_LICENSE_RETRY_MAX_ATTEMPTS=1 \
  bash -c 'source "$STEPS_DIR/activate.sh"' 2>&1)
refute "does not fall back for a different, unrelated failure" "$OUT" \
  "falling back to activating with the Unity account"
refute "and never invokes the licensing client either" "$(cat "$ARGV_LOG")" "CLIENT"

cat > "$WORK/unity-editor" <<'STUB'
#!/usr/bin/env bash
echo "EDITOR $*" >> "$ARGV_LOG"
echo "[Licensing::Client] Error: Code 400 while processing request (status: Machine bindings don't match)"
exit 1
STUB
chmod +x "$WORK/unity-editor"

OUT=$(run_step UNITY_LICENSE="<License/>" UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" \
  UNITY_LICENSE_RETRY_MAX_ATTEMPTS=1 \
  bash -c 'source "$STEPS_DIR/activate.sh"; resolve_unity_license_return_strategy' 2>&1)
check "a successful fallback returns a personal seat, not nothing" "$OUT" "personal"

# Restore the always-succeeding stub for every test below.
cat > "$WORK/unity-editor" <<'STUB'
#!/usr/bin/env bash
echo "EDITOR $*" >> "$ARGV_LOG"
echo "LICENSE SYSTEM [CI stub] Next license update check is after 2099-01-01T00:00:00"
exit "${STUB_EXIT:-0}"
STUB
chmod +x "$WORK/unity-editor"

echo "Failure classification"
OUT=$(run_step UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" \
  STUB_EXIT=1 STUB_OUTPUT="Error: no available seats for this organization" \
  UNITY_LICENSE_RETRY_MAX_ATTEMPTS=1 \
  bash -c 'source "$STEPS_DIR/activate.sh"' 2>&1)
check "seat exhaustion is named" "$OUT" "no available Personal seats"
refute "and not confused with 2FA" "$OUT" "second factor"

OUT=$(run_step UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" \
  STUB_EXIT=1 STUB_OUTPUT="Error: verification code required" \
  UNITY_LICENSE_RETRY_MAX_ATTEMPTS=1 \
  bash -c 'source "$STEPS_DIR/activate.sh"' 2>&1)
check "a 2FA challenge is named" "$OUT" "second factor"

# Earlier cases in this file redefine the editor stub, so this one defines the
# behaviour it needs rather than inheriting whatever ran last.
cat > "$WORK/unity-editor" <<'STUB'
#!/usr/bin/env bash
echo "EDITOR $*" >> "$ARGV_LOG"
echo "[Licensing::Module] Error: Access token is unavailable; failed to update"
echo "[Licensing::Module] Error: Failed to return entitlement license"
echo "[Licensing::Client] An error occurred attempting to return the ULF license (status code: 1400, message: \"Machine bindings don't match\")"
exit 1
STUB
chmod +x "$WORK/unity-editor"

# Unity returns the licence and THEN exits non-zero. The seat really is
# returned ("Successfully returned ULF license"), but the exit code says
# failure and the log carries "Access token is unavailable", which is in the
# transient list - so this retried four times against an already-returned
# licence and warned that the return had failed. Measured on 2022.3.62f3 in
# .github/workflows/licensing-diagnostic.yml, same container, matching machine
# id, and reported by a user still seeing "attempt 3/4" on v0.1.64.
cat > "$WORK/unity-editor" <<'STUB'
#!/usr/bin/env bash
echo "EDITOR $*" >> "$ARGV_LOG"
echo "[Licensing::Module] Error: Access token is unavailable; failed to update"
echo "[Licensing::Module] Error: Failed to return entitlement license"
echo "[Licensing::Client] Successfully returned ULF license with serial number : \"F4-XXXX\""
exit 1
STUB
chmod +x "$WORK/unity-editor"

: > "$ARGV_LOG"
OUT=$(run_step UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" UNITY_SERIAL="F4-XXXX-XXXX-XXXX-XXXX-XXXX" \
  UNITY_LICENSE_RETRY_MAX_ATTEMPTS=4 \
  bash -c 'source "$STEPS_DIR/return_license.sh"' 2>&1)
refute "treats a logged successful return as success despite a non-zero exit" "$OUT" \
  "known-transient Unity licensing error"
refute "and does not warn that the return failed" "$OUT" "Failed to return the Unity license after"
check "and only calls the editor once" "$(grep -c '^EDITOR' "$ARGV_LOG")" "1"

# Re-declared here because the case above redefines the shared editor stub.
cat > "$WORK/unity-editor" <<'STUB'
#!/usr/bin/env bash
echo "EDITOR $*" >> "$ARGV_LOG"
echo "[Licensing::Module] Error: Access token is unavailable; failed to update"
echo "[Licensing::Module] Error: Failed to return entitlement license"
echo "[Licensing::Client] An error occurred attempting to return the ULF license (status code: 1400, message: \"Machine bindings don't match\")"
exit 1
STUB
chmod +x "$WORK/unity-editor"

# A machine-binding mismatch on RETURN is permanent - the entitlement is bound
# to the machine that activated it. It was being retried because the same
# failing return also emits "Access token is unavailable; failed to update",
# which IS a transient signature, so the real reason was masked and the run
# burned all four attempts (~2.5 minutes) before warning anyway. Reported by a
# user, and reproduced in this repo's own licensing capability matrix.
: > "$ARGV_LOG"
OUT=$(run_step UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" UNITY_SERIAL="F4-XXXX-XXXX-XXXX-XXXX-XXXX" \
  UNITY_LICENSE_RETRY_MAX_ATTEMPTS=4 \
  bash -c 'source "$STEPS_DIR/return_license.sh"' 2>&1)
refute "does not retry a machine-binding mismatch on return" "$OUT" \
  "known-transient Unity licensing error (attempt 1 of 4)"
check "and names the real cause instead of implying a leaked seat" "$OUT" \
  "bound to a different machine"
refute "and does not send the user hunting a leak" "$OUT" "may still be held"

# Return must not inherit activation's broad error classifier.  Unity emits an
# unavailable access token both after a successful return and beside permanent
# failures; without a success line it is ambiguous, not evidence that waiting
# will make a second return possible.
cat > "$WORK/unity-editor" <<'STUB'
#!/usr/bin/env bash
echo "EDITOR $*" >> "$ARGV_LOG"
echo "[Licensing::Module] Error: Access token is unavailable; failed to update"
echo "[Licensing::Module] Error: Failed to return entitlement license"
exit 1
STUB
chmod +x "$WORK/unity-editor"

: > "$ARGV_LOG"
OUT=$(run_step UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" UNITY_SERIAL="F4-XXXX-XXXX-XXXX-XXXX-XXXX" \
  UNITY_LICENSE_RETRY_MAX_ATTEMPTS=4 UNITY_LICENSE_RETRY_DELAY_SECONDS=0 \
  bash -c 'source "$STEPS_DIR/return_license.sh"' 2>&1)
refute "does not retry an ambiguous access-token message on return" "$OUT" \
  "known-transient Unity licensing error"
check "and only attempts the return once" "$(grep -c '^EDITOR' "$ARGV_LOG")" "1"

# The return has to use the same route the activation used. activate.sh falls
# back to the editor when the bundled client predates --include-personal
# (2020.3.49f1 ships 1.12.1), and that route takes an *entitlement* seat - no
# Unity_lic.ulf is written, so --return-ulf can only ever answer "Ulf license
# file not found ... (1404)". Measured on a user's 2020.3.49f1 run that
# activated cleanly and then could not release the seat it had just taken, on
# exactly the versions the editor fallback exists to rescue.
cp "$WORK/Unity.Licensing.Client" "$WORK/Unity.Licensing.Client.modern"

cat > "$WORK/unity-editor" <<'STUB'
#!/usr/bin/env bash
echo "EDITOR $*" >> "$ARGV_LOG"
echo "[Licensing::Client] Successfully returned ULF license with serial number : \"1375518599162-UnityPersXXXX\""
exit 0
STUB
chmod +x "$WORK/unity-editor"

: > "$ARGV_LOG"
OUT=$(run_step UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" \
  STUB_CLIENT_NO_INCLUDE_PERSONAL=1 \
  bash -c 'source "$STEPS_DIR/return_license.sh"' 2>&1)
check "an old client returns the personal seat through the editor" "$(cat "$ARGV_LOG")" \
  "-returnlicense"
refute "and does not ask it for a .ulf it never wrote" "$(cat "$ARGV_LOG")" "--return-ulf"
refute "so the seat is not reported as leaked" "$OUT" "likely still held"

# The capability probe says which route activate.sh *would* take, not which one
# it did, so the client route still has to recognise an entitlement seat and
# switch rather than warn about a seat no correct command was ever run against.
cat > "$WORK/Unity.Licensing.Client" <<'STUB'
#!/usr/bin/env bash
if [ "$1" = "--help" ]; then
  echo "  --activate-all (Default: false) Activate all subscriptions"
  echo "  --include-personal (Default: false) Include personal license"
  exit 0
fi
echo "CLIENT $*" >> "$ARGV_LOG"
echo "An error occured while trying to return the ULF license. Ulf license file not found (/root/.local/share/unity3d/Unity/Unity_lic.ulf) (1404)"
exit 1
STUB
chmod +x "$WORK/Unity.Licensing.Client"

: > "$ARGV_LOG"
OUT=$(run_step UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" \
  bash -c 'source "$STEPS_DIR/return_license.sh"' 2>&1)
check "the client route is tried first" "$(cat "$ARGV_LOG")" "CLIENT --return-ulf"

# Without credentials the editor cannot refresh its access token, so the
# entitlement return fails and it falls through to a ULF return it also cannot
# do ("Serial number unavailable for ULF return"). Measured in this repo's own
# licensing matrix on three Unity versions, with an identical Machine Id either
# side - so it is the credentials, not a binding mismatch.
check "the editor return is given the credentials it needs" "$(cat "$ARGV_LOG")" "-username ci@example.com"
check "and the password too" "$(cat "$ARGV_LOG")" "-password pw123456"

# The editor's real output for a Personal entitlement return, measured on
# 2020.3.49f1: it hands the seat back, then tries a ULF return it cannot do.
# The second line is in the transient list, so before the success string was
# recognised this returned the same already-returned licence four times, burnt
# ~2.5 minutes of backoff, and warned that the return had failed.
cat > "$WORK/unity-editor" <<'STUB'
#!/usr/bin/env bash
echo "EDITOR $*" >> "$ARGV_LOG"
echo "[Licensing::Module] Successfully returned the entitlement license"
echo "[Licensing::Module] Error: Serial number unavailable for ULF return; aborting operation"
exit 1
STUB
chmod +x "$WORK/unity-editor"

: > "$ARGV_LOG"
OUT=$(run_step UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456"   STUB_CLIENT_NO_INCLUDE_PERSONAL=1 UNITY_LICENSE_RETRY_MAX_ATTEMPTS=4   bash -c 'source "$STEPS_DIR/return_license.sh"' 2>&1)
refute "an entitlement return is recognised as success" "$OUT" "known-transient Unity licensing error"
refute "and does not warn about a seat it just handed back" "$OUT" "Failed to return the Personal"
check "and returns it exactly once" "$(grep -c '^EDITOR' "$ARGV_LOG")" "1"
check "a missing .ulf on the client route falls back to the editor" "$(cat "$ARGV_LOG")" \
  "-returnlicense"
refute "and does not burn retries on it" "$OUT" "known-transient Unity licensing error"
refute "and does not warn once the editor has returned it" "$OUT" "Failed to return the Personal"

# Nothing to hand back on either route means no seat is held - which is the
# opposite of the leak the warning describes, so it must not fire.
cat > "$WORK/unity-editor" <<'STUB'
#!/usr/bin/env bash
echo "EDITOR $*" >> "$ARGV_LOG"
echo "An error occured while trying to return the ULF license. Ulf license file not found (/root/.local/share/unity3d/Unity/Unity_lic.ulf) (1404)"
exit 1
STUB
chmod +x "$WORK/unity-editor"

OUT=$(run_step UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" \
  STUB_CLIENT_NO_INCLUDE_PERSONAL=1 \
  bash -c 'source "$STEPS_DIR/return_license.sh"' 2>&1)
check "no seat held is reported as nothing to return" "$OUT" "nothing to return"
refute "and not as a leaked seat" "$OUT" "likely still held"

cp "$WORK/Unity.Licensing.Client.modern" "$WORK/Unity.Licensing.Client"

# The warning hardcoded UNITY_LICENSE_RETURN_MAX_ATTEMPTS, so a return that
# broke out on attempt 1 still told the user it had tried four times. Two users
# read that number off their logs while diagnosing this.
cat > "$WORK/unity-editor" <<'STUB'
#!/usr/bin/env bash
echo "EDITOR $*" >> "$ARGV_LOG"
echo "Some unrecognised failure"
exit 1
STUB
chmod +x "$WORK/unity-editor"

OUT=$(run_step UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" \
  STUB_CLIENT_NO_INCLUDE_PERSONAL=1 UNITY_LICENSE_RETRY_MAX_ATTEMPTS=4 \
  bash -c 'source "$STEPS_DIR/return_license.sh"' 2>&1)
check "reports the attempts that actually happened" "$OUT" "after 1 attempt(s)"
refute "and not the maximum it never reached" "$OUT" "after 4 attempt"


# licensing-capability-matrix.yml grades the return by reading this pattern out
# of the script rather than restating it, because a restated copy went stale
# within hours of being written. That extraction is a text match against a
# variable name, so it breaks silently if the variable is renamed - and a matrix
# that cannot read the pattern grades every successful return as a failure.
MATRIX_EXTRACTED="$(sed -n "s/^UNITY_LICENSE_RETURN_SUCCESS_PATTERN='\(.*\)'$/\1/p" "$STEPS_SRC/return_license.sh" | head -n 1)"
check "the matrix can still read the return success pattern" "${MATRIX_EXTRACTED:-<nothing>}" "Successfully returned"
check "and it covers the entitlement wording the editor emits" "${MATRIX_EXTRACTED:-<nothing>}" "Successfully returned the entitlement license"
MATRIX_PERMANENT="$(sed -n 's/^UNITY_LICENSE_RETURN_PERMANENT_PATTERN="\(.*\)"$/\1/p' "$STEPS_SRC/return_license.sh" | head -n 1)"
check "and the permanent pattern it uses to mark a cell unmeasurable" "${MATRIX_PERMANENT:-<nothing>}" "Machine bindings"

echo "Seat return on every exit path"
# A steps directory of the real licensing scripts plus a build.sh that hard-
# exits the way a crashed Unity does. Before runsteps.sh armed an EXIT trap,
# this path silently skipped return_license.sh and leaked the seat.
FAKE_STEPS="$WORK/steps"
mkdir -p "$FAKE_STEPS"
cp "$STEPS_SRC"/{activate.sh,return_license.sh,runsteps.sh,licensing_method.sh,resolve_unity_path.sh,services_config.sh} "$FAKE_STEPS/"
echo 'true' > "$FAKE_STEPS/set_extra_git_configs.sh"
echo 'true' > "$FAKE_STEPS/set_gitcredential.sh"
printf '#!/usr/bin/env bash\necho "build starting"\nexit 42\n' > "$FAKE_STEPS/build.sh"

# The entrypoint gives every invocation its own directory. runsteps.sh can
# remove it when the invocation finishes, without affecting other cases.
run_all_steps() {
  local activate_dir
  activate_dir="$(mktemp -d "$WORK/activate.XXXXXXXX")" || return 1
  run_step STEPS_DIR="$FAKE_STEPS" ACTIVATE_LICENSE_PATH="$activate_dir" \
    UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" \
    "$@" bash "$FAKE_STEPS/runsteps.sh"
}

: > "$ARGV_LOG"
run_all_steps > /dev/null 2>&1
EXIT_CODE=$?
check "seat is returned even when the build hard-exits" "$(cat "$ARGV_LOG")" "CLIENT --return-ulf"
check "the build's exit code is still propagated" "$EXIT_CODE" "42"

printf '#!/usr/bin/env bash\necho "build ok"\nBUILD_EXIT_CODE=0\n' > "$FAKE_STEPS/build.sh"
: > "$ARGV_LOG"
run_all_steps > /dev/null 2>&1
check "the happy path returns exactly once, not twice" "$(grep -c -- '--return-ulf' "$ARGV_LOG")" "1"

: > "$ARGV_LOG"
run_all_steps RETURN_LICENSE_ONLY=true > /dev/null 2>&1
check "RETURN_LICENSE_ONLY returns the seat" "$(cat "$ARGV_LOG")" "--return-ulf"
refute "RETURN_LICENSE_ONLY does not activate first" "$(cat "$ARGV_LOG")" "--activate-all"

: > "$ARGV_LOG"
run_all_steps ACTIVATE_ONLY=true > /dev/null 2>&1
check "ACTIVATE_ONLY activates" "$(cat "$ARGV_LOG")" "--activate-all"
# Deliberate: `game-ci activate` hands a live license to a later step, which
# is what `game-ci return-license` then releases.
refute "ACTIVATE_ONLY leaves the seat held by design" "$(cat "$ARGV_LOG")" "--return-ulf"

echo "Floating licences across activate and return-license"
# `game-ci activate` and `game-ci return-license` are two processes, so the
# lease id has to survive on disk, a failed return has to fail the command, and
# neither may print the whole id (cli#371). Both platforms' own entry scripts
# run here: mac's is entrypoint.sh, which hard-codes a system folder only for
# activation, so mac activates through its step script instead.
LEASE="e8b1afba-895d-4c54-aa50-5eadcc4d95a7"
MASKED_LEASE='"e8b1afba***"'
LEASES_DIR="$WORK/leases"

# Answers like Unity.Licensing.Client 1.19.0 in front of a licence server that
# knows one lease. STUB_RETURN: "refuse" fails the return, "gone" is the
# server's answer for a lease that is no longer held.
cat > "$WORK/floating-client" <<STUB
#!/usr/bin/env bash
echo "CLIENT \$*" >> "\$ARGV_LOG"
case "\$1" in
  --acquire-floating)
    echo 'Trying to acquire floating license from: license.example ...'
    if [ "\${STUB_ACQUIRE:-}" = refuse ]; then echo 'Could not download floating license.'; exit 13; fi
    echo 'License lease state: "Created" with token: "$LEASE", next renewal time: "2026-12-22T17:39:43.0" (in local time: "2026-12-22T18:39:43.0+01:00")'
    if [ "\${STUB_ACQUIRE:-}" = no-licence ]; then echo 'Could not download floating license.'; exit 13; fi
    ;;
  --return-floating)
    echo "Trying to return floating license lease (\$2) to: license.example ..."
    case "\${STUB_RETURN:-}" in
      refuse) echo "Could not return floating lease \$2."; exit 21 ;;
      gone) echo "[status: 404 | title: Can not release Floating license | detail: License lease not found for token: \$2]"; exit 21 ;;
    esac
    printf 'License lease returned successfully'
    ;;
esac
STUB
chmod +x "$WORK/floating-client"

floating_step() {
  run_step UNITY_LICENSING_CLIENT_PATH="$WORK/floating-client" UNITY_LICENSING_SERVER="http://ls:8080" "$@"
}

MAC_ACTION="$WORK/mac-action"
mkdir -p "$MAC_ACTION/platforms"
cp -r "$REPO_ROOT/dist/platforms/mac" "$MAC_ACTION/platforms/mac"

floating_activate() {
  local platform="$1"
  shift
  case "$platform" in
    ubuntu) floating_step STEPS_DIR="$FAKE_STEPS" ACTIVATE_LICENSE_PATH="$(mktemp -d "$WORK/activate.XXXXXXXX")" ACTIVATE_ONLY=true "$@" bash "$FAKE_STEPS/runsteps.sh" ;;
    mac) floating_step STEPS_DIR="$MAC_ACTION/platforms/mac/steps" ACTIVATE_LICENSE_PATH="$(mktemp -d "$WORK/activate.XXXXXXXX")" "$@" bash -c 'source "$STEPS_DIR/activate.sh"' ;;
  esac
}

floating_return() {
  local platform="$1"
  shift
  case "$platform" in
    ubuntu) floating_step STEPS_DIR="$FAKE_STEPS" ACTIVATE_LICENSE_PATH="$(mktemp -d "$WORK/activate.XXXXXXXX")" RETURN_LICENSE_ONLY=true "$@" bash "$FAKE_STEPS/runsteps.sh" ;;
    mac) floating_step STEPS_DIR="$MAC_ACTION/platforms/mac/steps" ACTION_FOLDER="$MAC_ACTION" RETURN_LICENSE_ONLY=true "$@" bash "$MAC_ACTION/platforms/mac/entrypoint.sh" ;;
  esac
}

for PLATFORM in ubuntu mac; do
  rm -rf "$LEASES_DIR"; mkdir "$LEASES_DIR"
  OUT="$(floating_activate "$PLATFORM" FLOATING_LEASES_DIR="$LEASES_DIR" 2>&1)"
  check_eq "$PLATFORM: an activation succeeds" "$?" "0"
  check_eq "$PLATFORM: and records its lease" "$(ls "$LEASES_DIR")" "$LEASE"
  check "$PLATFORM: and announces it" "$OUT" "Acquired floating license: $MASKED_LEASE with timeout"
  refute "$PLATFORM: without the whole id" "$OUT" "$LEASE"

  : > "$ARGV_LOG"
  OUT="$(floating_activate "$PLATFORM" FLOATING_LEASES_DIR="$WORK/missing" 2>&1)"
  check_failed "$PLATFORM: an activation that cannot record its lease fails" "$?"
  check "$PLATFORM: and says why" "$OUT" "::error::Could not record the floating license"
  check "$PLATFORM: and hands the lease back" "$(cat "$ARGV_LOG")" "CLIENT --return-floating $LEASE"
  refute "$PLATFORM: without the whole id" "$OUT" "$LEASE"

  rm -rf "$LEASES_DIR"; mkdir "$LEASES_DIR"
  OUT="$(floating_activate "$PLATFORM" FLOATING_LEASES_DIR="$LEASES_DIR" STUB_ACQUIRE=refuse 2>&1)"
  check_failed "$PLATFORM: a refused activation fails" "$?"
  check "$PLATFORM: and says why" "$OUT" "Could not download floating license."
  refute "$PLATFORM: and claims no lease" "$OUT" "Acquired floating license"
  check_eq "$PLATFORM: and records none" "$(ls "$LEASES_DIR")" ""

  : > "$ARGV_LOG"
  OUT="$(floating_activate "$PLATFORM" FLOATING_LEASES_DIR="$LEASES_DIR" STUB_ACQUIRE=no-licence 2>&1)"
  check_failed "$PLATFORM: an activation that fails after the lease was granted fails" "$?"
  check "$PLATFORM: and hands the lease back" "$(cat "$ARGV_LOG")" "CLIENT --return-floating $LEASE"
  check_eq "$PLATFORM: and records none" "$(ls "$LEASES_DIR")" ""
  refute "$PLATFORM: without the whole id" "$OUT" "$LEASE"

  : > "$ARGV_LOG"
  OUT="$(floating_return "$PLATFORM" FLOATING_LICENSE="$LEASE" 2>&1)"
  check_eq "$PLATFORM: return-license succeeds" "$?" "0"
  check_eq "$PLATFORM: and returns the lease it was given" "$(cat "$ARGV_LOG")" "CLIENT --return-floating $LEASE"
  check "$PLATFORM: and shows the client's answer to its last character" "$OUT" "License lease returned successfully"
  refute "$PLATFORM: without the whole id" "$OUT" "$LEASE"

  OUT="$(floating_return "$PLATFORM" FLOATING_LICENSE="$LEASE" STUB_RETURN=refuse 2>&1)"
  check_failed "$PLATFORM: return-license fails when the return does" "$?"
  check "$PLATFORM: and names the lease" "$OUT" "::warning::Failed to return floating license $MASKED_LEASE"
  refute "$PLATFORM: without the whole id" "$OUT" "$LEASE"

  OUT="$(floating_return "$PLATFORM" FLOATING_LICENSE="$LEASE" STUB_RETURN=gone 2>&1)"
  check_eq "$PLATFORM: a lease the server no longer has needs no return" "$?" "0"
  check "$PLATFORM: and says so" "$OUT" "::warning::The license server has no lease $MASKED_LEASE"

  : > "$ARGV_LOG"
  OUT="$(floating_return "$PLATFORM" 2>&1)"
  check_failed "$PLATFORM: return-license fails without a lease" "$?"
  check "$PLATFORM: and says there is none" "$OUT" "::warning::There is no floating license id to return"
  check_eq "$PLATFORM: and asks the server nothing" "$(cat "$ARGV_LOG")" ""
done

echo "Outside a container, the licensing client is told which server to ask"
# There is no container to mount services-config.json into on macOS or with
# --local, so the scripts lend it to the machine: installed while a lease is
# needed, and the machine's own put back.
UNITY_DIR="$WORK/Application Support/Unity"
CONFIG="$UNITY_DIR/config/services-config.json"
OUR_CONFIG="$WORK/generated-services-config.json"
echo '{"licensingServiceBaseUrl":"http://ls:8080"}' > "$OUR_CONFIG"
OURS="$(cat "$OUR_CONFIG")"
OWN_CONFIG='{"licensingServiceBaseUrl":"http://own:8080"}'

cat > "$WORK/config-client" <<STUB
#!/usr/bin/env bash
echo "\$1 \$(cat "$CONFIG" 2>/dev/null || echo none)" >> "$WORK/config.log"
exec "$WORK/floating-client" "\$@"
STUB
chmod +x "$WORK/config-client"

HOST_STEPS="$WORK/host-steps"
cp -r "$FAKE_STEPS" "$HOST_STEPS"
for STEPS in "$HOST_STEPS" "$MAC_ACTION/platforms/mac/steps"; do
  cat > "$STEPS/build.sh" <<STUB
echo "build \$(cat "$CONFIG" 2>/dev/null || echo none)" >> "$WORK/config.log"
if [ -n "\${STUB_BUILD_CRASH:-}" ]; then exit 42; fi
BUILD_EXIT_CODE=0
STUB
done

host_run() {
  local platform="$1" steps script
  shift
  case "$platform" in
    ubuntu) steps="$HOST_STEPS"; script="$HOST_STEPS/runsteps.sh" ;;
    mac) steps="$MAC_ACTION/platforms/mac/steps"; script="$MAC_ACTION/platforms/mac/entrypoint.sh" ;;
  esac
  : > "$WORK/config.log"
  floating_step STEPS_DIR="$steps" ACTION_FOLDER="$MAC_ACTION" \
    ACTIVATE_LICENSE_PATH="$(mktemp -d "$WORK/activate.XXXXXXXX")" \
    UNITY_LICENSE_PATH="$UNITY_DIR" UNITY_SERVICES_CONFIG="$OUR_CONFIG" \
    UNITY_LICENSING_CLIENT_PATH="$WORK/config-client" "$@" bash "$script" 2>&1
}
# $1 is the config the machine has of its own, empty for nothing.
fresh_machine() {
  rm -rf "$UNITY_DIR"; mkdir -p "$UNITY_DIR"
  if [ -n "$1" ]; then mkdir "$UNITY_DIR/config"; echo "$1" > "$CONFIG"; fi
}
config() { cat "$CONFIG" 2>/dev/null || echo none; }
beside_config() { ls "$UNITY_DIR/config" 2>/dev/null; }

mkdir "$WORK/failing-tools"
for PLATFORM in ubuntu mac; do
  for OWN in "" "$OWN_CONFIG" "$OURS"; do
    case "$OWN" in "") HOST="$PLATFORM without a config" ;; "$OURS") HOST="$PLATFORM with the same config" ;; *) HOST="$PLATFORM with its own config" ;; esac
    BEFORE="${OWN:-none}"
    FILES="$([ -z "$OWN" ] || echo services-config.json)"

    fresh_machine "$OWN"
    OUT="$(host_run "$PLATFORM")"
    check_eq "$HOST: a build succeeds" "$?" "0"
    check_eq "$HOST: activation, build and return all see the server" "$(cat "$WORK/config.log")" \
      "$(printf '%s\n' "--acquire-floating $OURS" "build $OURS" "--return-floating $OURS")"
    check_eq "$HOST: and the machine gets back what it had" "$(config)" "$BEFORE"
    check_eq "$HOST: with nothing left beside it" "$(beside_config)" "$FILES"

    fresh_machine "$OWN"
    OUT="$(host_run "$PLATFORM" STUB_BUILD_CRASH=1)"
    check_eq "$HOST: a crashed build keeps its exit code" "$?" "42"
    check "$HOST: and its lease goes back to the server" "$(cat "$WORK/config.log")" "--return-floating $OURS"
    check_eq "$HOST: and the machine gets back what it had" "$(config)" "$BEFORE"

    fresh_machine "$OWN"
    OUT="$(host_run "$PLATFORM" STUB_ACQUIRE=refuse)"
    check_failed "$HOST: a refused activation fails" "$?"
    check_eq "$HOST: and the machine gets back what it had" "$(config)" "$BEFORE"

    fresh_machine "$OWN"
    for _ in 1 2; do OUT="$(host_run "$PLATFORM" ACTIVATE_ONLY=true)"; done
    check_eq "$HOST: activate leaves the server for later steps" "$(config)" "$OURS"
    for _ in 1 2; do
      OUT="$(host_run "$PLATFORM" RETURN_LICENSE_ONLY=true FLOATING_LICENSE="$LEASE")"
      check_eq "$HOST: return-license asks that server" "$(cat "$WORK/config.log")" "--return-floating $OURS"
      check_eq "$HOST: and the machine gets back what it had" "$(config)" "$BEFORE"
    done
  done

  fresh_machine "$OWN_CONFIG"
  OUT="$(host_run "$PLATFORM" UNITY_SERVICES_CONFIG= UNITY_LICENSING_SERVER= UNITY_LICENSING_METHOD=floating)"
  check_eq "$PLATFORM: without a server, the machine's own config is used" "$(head -n 1 "$WORK/config.log")" "--acquire-floating $OWN_CONFIG"
  check_eq "$PLATFORM: and kept" "$(config)" "$OWN_CONFIG"

  fresh_machine "$OWN_CONFIG"
  OUT="$(host_run "$PLATFORM" UNITY_SERVICES_CONFIG="$WORK/missing.json")"
  check_failed "$PLATFORM: a config that cannot be installed fails the activation" "$?"
  check "$PLATFORM: and says why" "$OUT" "::error::Could not install $WORK/missing.json"
  check_eq "$PLATFORM: and asks no server" "$(cat "$WORK/config.log")" ""
  check_eq "$PLATFORM: and leaves the machine's own config" "$(config)" "$OWN_CONFIG"

  for TOOL in install mv; do
    # Only the step onto the machine's config fails, not the ones that keep it safe.
    cat > "$WORK/failing-tools/$TOOL" <<STUB
#!/usr/bin/env bash
if [ "\${!#}" = "$CONFIG" ] && [ "\$1" = -f ] && [[ "\$2" != *before-game-ci ]] || [ $TOOL = install ]; then exit 1; fi
exec "$(command -v "$TOOL")" "\$@"
STUB
    chmod +x "$WORK/failing-tools/$TOOL"
    for OWN in "" "$OWN_CONFIG"; do
      fresh_machine "$OWN"
      OUT="$(host_run "$PLATFORM" PATH="$WORK/failing-tools:$PATH")"
      check_failed "$PLATFORM: a config whose $TOOL fails, over '$OWN', fails the activation" "$?"
      check_eq "$PLATFORM: and asks no server" "$(cat "$WORK/config.log")" ""
      check_eq "$PLATFORM: and the machine gets back what it had" "$(config)" "${OWN:-none}"
      check_eq "$PLATFORM: with nothing left beside it" "$(beside_config)" "$([ -z "$OWN" ] || echo services-config.json)"
    done
    rm "$WORK/failing-tools/$TOOL"
  done

  fresh_machine "$OWN_CONFIG"
  OUT="$(host_run "$PLATFORM" UNITY_SERVICES_CONFIG="$WORK/missing.json" RETURN_LICENSE_ONLY=true FLOATING_LICENSE="$LEASE")"
  check_failed "$PLATFORM: nor does a return ask another server for the lease" "$?"
  check_eq "$PLATFORM: and asks no server" "$(cat "$WORK/config.log")" ""
done
check_eq "macOS and Linux lend the config with the same script" \
  "$(cat "$REPO_ROOT/dist/platforms/ubuntu/steps/services_config.sh" 2>&1)" "$(cat "$REPO_ROOT/dist/platforms/mac/steps/services_config.sh")"

# A good build does not fail on its clean-up.
OUT="$(floating_step STEPS_DIR="$FAKE_STEPS" ACTIVATE_LICENSE_PATH="$(mktemp -d "$WORK/activate.XXXXXXXX")" STUB_RETURN=refuse bash "$FAKE_STEPS/runsteps.sh" 2>&1)"
check_eq "a build whose return fails still passes" "$?" "0"
check "and warns" "$OUT" "::warning::Failed to return floating license $MASKED_LEASE"

OUT="$(run_all_steps RETURN_LICENSE_ONLY=true STUB_EXIT=1 2>&1)"
check_failed "return-license fails for any licence it could not return" "$?"

echo "Machine ID of the container"
# A serial that starts with F gets a random machine ID per container, which a
# licence shared between containers cannot survive (fixture
# serial-return-machine-bindings.log).
machine_id_with() {
  echo image-id > "$WORK/machine-id"
  run_step -u SKIP_ACTIVATION MACHINE_ID_FILE="$WORK/machine-id" "$@" bash -c '
    dbus-uuidgen() { echo random-id; }
    mkdir() { :; }
    ln() { :; }
    source "$STEPS_DIR/randomize_machine_id.sh"' > /dev/null
  cat "$WORK/machine-id"
}
check_eq "a build with an F serial gets its own" "$(machine_id_with UNITY_SERIAL=F4-XXXX)" "random-id"
check_eq "any other serial keeps the image's" "$(machine_id_with UNITY_SERIAL=SC-XXXX)" "image-id"
for SHARED in ACTIVATE_ONLY RETURN_LICENSE_ONLY SKIP_ACTIVATION; do
  check_eq "and so does a container that shares its licence ($SHARED)" \
    "$(machine_id_with UNITY_SERIAL=F4-XXXX "$SHARED=true")" "image-id"
done
check "entrypoint.sh decides it before it runs the steps" \
  "$(grep -nE 'randomize_machine_id|runsteps' "$REPO_ROOT/dist/platforms/ubuntu/entrypoint.sh" | head -n 1)" "randomize_machine_id"

echo "Platform parity: one fact, written once per platform"
# Each of these strings describes what Unity prints, so every platform has to
# agree on it - and each is written out separately, in two languages, under
# three different variable names. Fixes have landed on one platform only before
# (#280 was written to restore parity after exactly that), and the capability
# matrix reads the *ubuntu* patterns and grades every other platform's output
# against them, so a divergence there is invisible to the matrix by design.
#
# Checked by VALUE, not by variable name: the names genuinely differ
# (UNITY_ACTIVATE_TRANSIENT_PATTERN on ubuntu,
# ACTIVATE_TRANSIENT_LICENSE_ERROR_PATTERN on mac, $TransientPattern on
# Windows), so a name-based check would need a mapping table that rots the
# moment someone renames a variable - and would then pass while the values
# disagreed. Reading the value out of the script that owns it and requiring the
# same literal everywhere else catches both directions, a pattern edited on one
# platform and a pattern dropped from one.
pattern_parity() {
  local label="$1" var="$2" source_rel="$3"
  shift 3

  local source_file="$REPO_ROOT/$source_rel" value missing="" f
  value="$(sed -n "s/^$var=['\"]\(.*\)['\"]\$/\1/p" "$source_file" | head -n 1)"

  if [ -z "$value" ]; then
    echo "  FAIL $label: could not read $var from $source_rel"
    FAIL=$((FAIL + 1))
    return
  fi

  for f in "$@"; do
    grep -qF -- "$value" "$REPO_ROOT/$f" || missing="$missing $f"
  done

  if [ -z "$missing" ]; then
    echo "  PASS $label agrees on every platform"
    PASS=$((PASS + 1))
  else
    echo "  FAIL $label missing or different in:$missing"
    FAIL=$((FAIL + 1))
  fi
}

RETURN_SCRIPTS="dist/platforms/mac/steps/return_license.sh \
dist/platforms/windows/return_license.ps1 \
dist/platforms/windows/steps/return_license.ps1"
ACTIVATE_SCRIPTS="dist/platforms/mac/steps/activate.sh \
dist/platforms/windows/activate.ps1 \
dist/platforms/windows/steps/activate.ps1"

# shellcheck disable=SC2086
pattern_parity "the return success pattern" UNITY_LICENSE_RETURN_SUCCESS_PATTERN \
  dist/platforms/ubuntu/steps/return_license.sh $RETURN_SCRIPTS
# shellcheck disable=SC2086
pattern_parity "the permanent-failure pattern" UNITY_LICENSE_RETURN_PERMANENT_PATTERN \
  dist/platforms/ubuntu/steps/return_license.sh $RETURN_SCRIPTS
# shellcheck disable=SC2086
pattern_parity "the return transient pattern" UNITY_LICENSE_RETURN_TRANSIENT_PATTERN \
  dist/platforms/ubuntu/steps/return_license.sh $RETURN_SCRIPTS
# shellcheck disable=SC2086
pattern_parity "the nothing-held pattern" UNITY_LICENSE_RETURN_NO_ULF_PATTERN \
  dist/platforms/ubuntu/steps/return_license.sh $RETURN_SCRIPTS
# shellcheck disable=SC2086
pattern_parity "the lease-gone pattern" UNITY_LICENSE_RETURN_LEASE_GONE_PATTERN \
  dist/platforms/ubuntu/steps/return_license.sh $RETURN_SCRIPTS
# This one is the reason the check exists: it is named differently on every
# platform, and mac is the one that would silently lose it in a rename.
# shellcheck disable=SC2086
pattern_parity "the activation transient pattern" UNITY_ACTIVATE_TRANSIENT_PATTERN \
  dist/platforms/ubuntu/steps/activate.sh $ACTIVATE_SCRIPTS

echo
echo "Retrying a known-transient failure"
# The message a user sees when licensing is retried lives in one place now
# (unity_license_retry_notice), and these assertions are the reason it can be
# trusted there: retrying is a decision the tool makes on the user's behalf, and
# a run that quietly retries for five minutes and then succeeds looks exactly
# like a run that was never in trouble.
#
# UNITY_LICENSE_RETRY_DELAY_SECONDS is what makes this testable without paying
# the wait - the same knob a user reaches for when Unity is having a bad day.
# A transient failure that clears on the second attempt must end in success.
cat > "$WORK/Unity.Licensing.Client" <<'STUB'
#!/usr/bin/env bash
if [ "$1" = "--help" ]; then
  echo "  --include-personal (Default: false) Include personal license"
  exit 0
fi
echo "CLIENT $*" >> "$ARGV_LOG"
# Fails transiently the first time, succeeds the second - the shape of the
# Unity-side blips this exists to absorb.
if [ "$(grep -c '^CLIENT' "$ARGV_LOG")" -lt 2 ]; then
  echo "TimeoutPolicy did not complete"
  exit 1
fi
echo "Seat ID: 1375199680824-UnityPersonal"
echo "Status: [200] ASSIGN_SEAT"
exit 0
STUB
chmod +x "$WORK/Unity.Licensing.Client"

: > "$ARGV_LOG"
OUT=$(run_step UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" \
  UNITY_LICENSE_RETRY_MAX_ATTEMPTS=3 UNITY_LICENSE_RETRY_DELAY_SECONDS=0 \
  bash -c 'source "$STEPS_DIR/activate.sh"' 2>&1)
check "a transient failure is retried, not failed" "$OUT" "Activation complete."
# A GitHub annotation rather than a bare print, so it reaches the Actions UI
# where a user looks. The prefix is the assertion for that.
check "and the retry says what is happening" "$OUT" \
  "::warning::Personal activation hit a known-transient Unity licensing error"
check "with the attempt it is on" "$OUT" "(attempt 1 of 3)"
check "and tells the user it is not their fault" "$OUT" \
  "rather than anything wrong with your project or credentials"
check "and how long until it tries again" "$OUT" "it will retry in 0s"
check "the backing-off attempt actually ran again" "$(grep -c '^CLIENT' "$ARGV_LOG")" "2"

# A transient error on the last attempt has nothing left to retry into, so it
# must stop rather than announce an attempt that will not happen.
: > "$ARGV_LOG"
OUT=$(run_step UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" \
  UNITY_LICENSE_RETRY_MAX_ATTEMPTS=1 UNITY_LICENSE_RETRY_DELAY_SECONDS=0 \
  bash -c 'source "$STEPS_DIR/activate.sh"' 2>&1)
LAST_STATUS=$?
refute "no retry is announced when there is no attempt left" "$OUT" \
  "::warning::Personal activation hit a known-transient"
check_failed "and the run fails instead" "$LAST_STATUS"

# The window is configurable, which is the whole point of exposing it: a base of
# zero keeps this suite fast, and a user can widen it without editing anything.
# The baseline case goes through run_step so an ambient
# UNITY_LICENSE_RETRY_DELAY_SECONDS cannot decide the answer - it asserts the
# shipped default, and has to fail if that default changes. A hostile value is
# set on the call itself, so this is also the assertion that fails if run_step
# ever stops clearing the knob.
# Prints the shortest and longest of 200 waits after attempt $1, for the
# assignments in the rest of the arguments.
delay_range() {
  local attempt="$1"
  shift
  run_step "$@" bash -c 'source "$STEPS_DIR/licensing_method.sh"
    for _ in $(seq 200); do unity_license_retry_delay "$1"; echo; done' _ "$attempt" | grep . | sort -n | sed -n '1p;$p' | paste -sd' '
}

check_range() {
  local name="$1" actual="$2" least="$3" most="$4" low high
  read -r low high <<< "$actual"
  # 200 samples come close to both ends, so at least half the range has to show.
  if [ "$low" -ge "$least" ] && [ "$high" -le "$most" ] && [ $(((high - low) * 2)) -ge $((most - least)) ]; then
    echo "  PASS $name"
    PASS=$((PASS + 1))
  else
    echo "  FAIL $name"
    echo "       expected waits that vary within: $least to $most"
    echo "       actual:                          $low to $high"
    FAIL=$((FAIL + 1))
  fi
}

# Set to show that run_step clears it: these three have to see the default of 20.
export UNITY_LICENSE_RETRY_DELAY_SECONDS=7
check_range "the first wait is about 20s, and differs between jobs" "$(delay_range 1)" 10 30
check_range "the next is about 40s" "$(delay_range 2)" 20 60
check_range "and the wait stays there, so a job keeps getting its turn" "$(delay_range 11)" 20 60
unset UNITY_LICENSE_RETRY_DELAY_SECONDS
check_range "the base is overridable" "$(delay_range 3 UNITY_LICENSE_RETRY_DELAY_SECONDS=2)" 2 6
check_range "and zero does not wait" "$(delay_range 3 UNITY_LICENSE_RETRY_DELAY_SECONDS=0)" 0 0

echo "Refused logins"
# A real log line: 66 of the 84 jobs of one unity-test-runner matrix had it,
# with credentials that were fine (cli#362).
REFUSED='No sufficient permissions while processing request "https://core.cloud.unity3d.com/api/login", HTTP error code 401
[Licensing::Module] Error: License activation has failed'
cat > "$WORK/unity-editor" <<'STUB'
#!/usr/bin/env bash
echo "EDITOR $*" >> "$ARGV_LOG"
echo "$STUB_OUTPUT"
exit 1
STUB
chmod +x "$WORK/unity-editor"

refused_activation() {
  run_step UNITY_SERIAL="F4-XXXX" UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" \
    UNITY_LICENSE_RETRY_MAX_ATTEMPTS=2 UNITY_LICENSE_RETRY_DELAY_SECONDS=0 "$@" \
    bash -c 'source "$STEPS_DIR/activate.sh"' 2>&1
}
: > "$ARGV_LOG"
OUT="$(refused_activation STUB_OUTPUT="$REFUSED")"
check_failed "a login that stays refused fails the activation" "$?"
check_eq "after every attempt" "$(grep -c '^EDITOR' "$ARGV_LOG")" "2"
check "and names the limit on logins" "$OUT" "::error::Unity refused the login (HTTP error code 401)"
refute "which another failure does not" "$(refused_activation STUB_OUTPUT='License is not active')" "refused the login"

echo
echo "Seat assigned, licence file missing"
# Unity 6000.x sometimes assigns the seat and then fails to write the
# entitlement licence file, printing the same "No license activation found for
# this computer" line that 2020.3.49f1's client prints when it assigned nothing.
# The first is transient (the same job passes when run again), the second is
# not. The guard that tells them apart used to run after the retry loop, so
# neither could be retried. Logs are the fixtures under
# scripts/fixtures/licensing; the stub plays them back one per call.
FIXTURES="$REPO_ROOT/scripts/fixtures/licensing"
MISSING_FIXTURE="$FIXTURES/6000.x-personal-client-route-seat-assigned-license-file-missing.log"
GRANTED_FIXTURE="$FIXTURES/personal-client-route-seat-assigned.log"
NO_SEAT_FIXTURE="$FIXTURES/2020.3.49f1-personal-client-route-no-seat.log"

# The "granted" cases pass on an empty log too (no failure line means ok), so
# they only mean something if the fixture really records an assignment.
check "the granted fixture records a seat assignment" \
  "$(grep -v '^#' "$GRANTED_FIXTURE" 2>/dev/null)" "Status: [200] ASSIGN_SEAT"
check "and so does the licence-file-missing one" \
  "$(grep -v '^#' "$MISSING_FIXTURE" 2>/dev/null)" "Status: [200] ASSIGN_SEAT"

cat > "$WORK/Unity.Licensing.Client" <<'STUB'
#!/usr/bin/env bash
if [ "$1" = "--help" ]; then
  echo "  --include-personal (Default: false) Include personal license"
  exit 0
fi
echo "CLIENT $*" >> "$ARGV_LOG"
# STUB_LOG_SEQUENCE is a newline-separated list of fixture paths (newlines, so
# a checkout path with spaces stays one argument): call N prints
# fixture N (the last one once the list runs out), minus its '#' header. Every
# call exits 0, as the real client does for both failures under test.
call="$(grep -c '^CLIENT' "$ARGV_LOG")"
IFS=$'\n'
set -f
set -- $STUB_LOG_SEQUENCE
[ "$call" -gt "$#" ] && call="$#"
grep -v '^#' "${!call}"
exit 0
STUB
chmod +x "$WORK/Unity.Licensing.Client"

# Both bash platforms share the logic: mac/steps is the same code under
# different variable names, so it is run rather than trusted to match.
for PLATFORM in ubuntu mac; do
  PLATFORM_STEPS="$REPO_ROOT/dist/platforms/$PLATFORM/steps"

  # Missing once, then granted: retried, and passes.
  : > "$ARGV_LOG"
  OUT=$(run_step UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" \
    UNITY_LICENSE_RETRY_MAX_ATTEMPTS=3 UNITY_LICENSE_RETRY_DELAY_SECONDS=0 \
    STEPS_DIR="$PLATFORM_STEPS" STUB_LOG_SEQUENCE="$MISSING_FIXTURE"$'\n'"$GRANTED_FIXTURE" \
    bash -c 'source "$STEPS_DIR/activate.sh"' 2>&1)
  STATUS=$?
  check "$PLATFORM: a missing licence file after ASSIGN_SEAT is retried" "$OUT" \
    "::warning::Personal activation hit a known-transient Unity licensing error (attempt 1 of 3)"
  check_eq "$PLATFORM: and the client runs again" "$(grep -c '^CLIENT' "$ARGV_LOG")" "2"
  check "$PLATFORM: and the retry succeeds" "$OUT" "Activation complete."
  check_eq "$PLATFORM: with a zero exit status" "$STATUS" "0"
  refute "$PLATFORM: and the failed attempt is not reported as a failure" "$OUT" "assigned no seat"

  # Missing every time: fails after the last attempt, with the same error.
  : > "$ARGV_LOG"
  OUT=$(run_step UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" \
    UNITY_LICENSE_RETRY_MAX_ATTEMPTS=3 UNITY_LICENSE_RETRY_DELAY_SECONDS=0 \
    STEPS_DIR="$PLATFORM_STEPS" STUB_LOG_SEQUENCE="$MISSING_FIXTURE" \
    bash -c 'source "$STEPS_DIR/activate.sh"' 2>&1)
  STATUS=$?
  check_eq "$PLATFORM: a licence file missing every time uses every attempt" \
    "$(grep -c '^CLIENT' "$ARGV_LOG")" "3"
  refute "$PLATFORM: and announces no attempt it will not make" "$OUT" "(attempt 3 of 3)"
  check "$PLATFORM: then says what happened" "$OUT" \
    "##[error] Unity assigned a Personal seat, but wrote no licence file."
  check "$PLATFORM: and that the seat may still be held" "$OUT" "The seat may still be held"
  refute "$PLATFORM: and does not claim that there was no seat" "$OUT" "assigned no seat"
  refute "$PLATFORM: nor blames the editor version" "$OUT" "Unity 2022.3 or newer"
  refute "$PLATFORM: and does not report success" "$OUT" "Activation complete."
  check_failed "$PLATFORM: and exits non-zero" "$STATUS"

  # No seat at all (2020.3.49f1): fails on the first attempt, no retry.
  : > "$ARGV_LOG"
  OUT=$(run_step UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" \
    UNITY_LICENSE_RETRY_MAX_ATTEMPTS=3 UNITY_LICENSE_RETRY_DELAY_SECONDS=0 \
    STEPS_DIR="$PLATFORM_STEPS" STUB_LOG_SEQUENCE="$NO_SEAT_FIXTURE"$'\n'"$GRANTED_FIXTURE" \
    bash -c 'source "$STEPS_DIR/activate.sh"' 2>&1)
  STATUS=$?
  check_eq "$PLATFORM: no seat assigned is not retried" "$(grep -c '^CLIENT' "$ARGV_LOG")" "1"
  refute "$PLATFORM: and announces no retry" "$OUT" "known-transient"
  check "$PLATFORM: and fails with the no-seat error" "$OUT" \
    "##[error] Unity processed the activation request but assigned no seat."
  check_failed "$PLATFORM: and exits non-zero" "$STATUS"
done

# The .ulf fallback uses the same client call and the same guard, so it gets the
# same retry. The editor refuses the .ulf on machine bindings, which is what
# sends the run down the fallback.
cat > "$WORK/unity-editor" <<'STUB'
#!/usr/bin/env bash
echo "EDITOR $*" >> "$ARGV_LOG"
echo "[Licensing::Client] Error: Code 400 while processing request (status: Machine bindings don't match)"
exit 1
STUB
chmod +x "$WORK/unity-editor"

# mac/steps/activate.sh runs the editor at its Unity Hub path rather than from
# PATH, so a function with that absolute name stands in for it: bash allows
# slashes in function names, and a function wins over the (absent) file.
MAC_EDITOR_SHIM='function /Applications/Unity/Hub/Editor/stub/Unity.app/Contents/MacOS/Unity { unity-editor "$@"; }'

for PLATFORM in ubuntu mac; do
  PLATFORM_STEPS="$REPO_ROOT/dist/platforms/$PLATFORM/steps"
  SHIM=""
  [ "$PLATFORM" = mac ] && SHIM="$MAC_EDITOR_SHIM"

  : > "$ARGV_LOG"
  OUT=$(run_step UNITY_LICENSE="<License/>" UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" \
    UNITY_LICENSE_RETRY_MAX_ATTEMPTS=3 UNITY_LICENSE_RETRY_DELAY_SECONDS=0 UNITY_VERSION=stub \
    STEPS_DIR="$PLATFORM_STEPS" STUB_LOG_SEQUENCE="$MISSING_FIXTURE"$'\n'"$GRANTED_FIXTURE" \
    bash -c "$SHIM"'
source "$STEPS_DIR/activate.sh"' 2>&1)
  check "$PLATFORM: the .ulf fallback falls back as before" "$OUT" "falling back to activating with the Unity account"
  check_eq "$PLATFORM: after the editor refused the .ulf" "$(grep -c '^EDITOR' "$ARGV_LOG")" "1"
  check "$PLATFORM: and retries a missing licence file" "$OUT" "(attempt 1 of 3)"
  check_eq "$PLATFORM: and the client runs again" "$(grep -c '^CLIENT' "$ARGV_LOG")" "2"
  check "$PLATFORM: and succeeds" "$OUT" "Activation complete."

  : > "$ARGV_LOG"
  OUT=$(run_step UNITY_LICENSE="<License/>" UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" \
    UNITY_LICENSE_RETRY_MAX_ATTEMPTS=3 UNITY_LICENSE_RETRY_DELAY_SECONDS=0 UNITY_VERSION=stub \
    STEPS_DIR="$PLATFORM_STEPS" STUB_LOG_SEQUENCE="$NO_SEAT_FIXTURE" \
    bash -c "$SHIM"'
source "$STEPS_DIR/activate.sh"' 2>&1)
  STATUS=$?
  check_eq "$PLATFORM: the .ulf fallback does not retry no seat at all" "$(grep -c '^CLIENT' "$ARGV_LOG")" "1"
  check "$PLATFORM: and fails with its own error" "$OUT" "The fallback processed the activation request but assigned no seat."
  check_failed "$PLATFORM: and exits non-zero" "$STATUS"
done

for PLATFORM in ubuntu mac; do
  SHIM=""
  [ "$PLATFORM" = mac ] && SHIM="$MAC_EDITOR_SHIM"

  : > "$ARGV_LOG"
  OUT=$(run_step UNITY_LICENSE="<License/>" UNITY_EMAIL="ci@example.com" UNITY_PASSWORD="pw123456" \
    UNITY_LICENSE_RETRY_MAX_ATTEMPTS=2 UNITY_LICENSE_RETRY_DELAY_SECONDS=0 UNITY_VERSION=stub \
    STEPS_DIR="$REPO_ROOT/dist/platforms/$PLATFORM/steps" STUB_LOG_SEQUENCE="$MISSING_FIXTURE" \
    bash -c "$SHIM"'
source "$STEPS_DIR/activate.sh"' 2>&1)
  check_failed "$PLATFORM: the .ulf fallback fails when the licence file stays missing" "$?"
  check "$PLATFORM: and says what happened" "$OUT" "##[error] Unity assigned a Personal seat, but wrote no licence file."
  refute "$PLATFORM: and does not claim that there was no seat" "$OUT" "assigned no seat"
done

# The classifier itself, against each fixture's log lines. The '#' headers are
# stripped first: they describe the failure in Unity's own words, so they
# contain the very strings being classified.
for CASE in "$MISSING_FIXTURE|license-file-missing" "$NO_SEAT_FIXTURE|no-seat" "$GRANTED_FIXTURE|ok"; do
  CASE_LOG="$WORK/$(basename "${CASE%%|*}")"
  grep -v '^#' "${CASE%%|*}" > "$CASE_LOG"
  check_eq "unity_personal_client_outcome: $(basename "$CASE_LOG")" \
    "$(run_step bash -c 'source "$STEPS_DIR/licensing_method.sh" >/dev/null 2>&1; unity_personal_client_outcome "$1"' _ "$CASE_LOG")" \
    "${CASE##*|}"
done

echo
if [ "$FAIL" -gt 0 ]; then
  echo "Licensing step tests: $PASS passed, $FAIL FAILED"
  exit 1
fi

echo "Licensing step tests: $PASS passed"
