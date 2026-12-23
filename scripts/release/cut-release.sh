#!/usr/bin/env bash
#
# Safely cuts a game-ci/cli release.
#
# `gh release create` makes GitHub's /releases/latest API - and therefore
# `cliVersion: latest` and the `v0` major tag every consumer resolves - point
# at the new release immediately, before release-cli.yml has built or
# attached a single binary. That build takes several minutes and can fail
# (v0.1.66 sat as "latest" with zero attached binaries for ~6 hours after a
# transient npm registry blip on one platform's build job went unnoticed -
# see game-ci/cli#285). Every consumer that resolved "latest" in that window
# got a hard 404 downloading the CLI.
#
# This script closes that gap structurally: the release is created as a
# draft (drafts are never returned by /releases/latest), binaries are built
# and attached to it while still a draft, every expected asset is verified
# present, and only then is it published - so "latest" never resolves to a
# release with missing assets, by construction.
#
# Rerun it with the same tag, from the same commit, to resume a release that
# stopped halfway: it continues with the draft and with the build that is
# running or has succeeded, and only builds again when neither is there.
#
# Usage: scripts/release/cut-release.sh <tag e.g. v0.1.67> [notes-file]
#   Requires: gh (authenticated), git, run from a checkout of the commit to
#   release (that commit does not need to be pushed as a tag beforehand).

set -euo pipefail

REPO="game-ci/cli"
WORKFLOW="release-cli.yml"
TAG="${1:?Usage: cut-release.sh <tag> [notes-file]}"
NOTES_FILE="${2:-}"
COMMIT="$(git rev-parse HEAD)"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RELEASE_URL="https://github.com/$REPO/releases/tag/$TAG"

# What release-cli.yml's run-name gives the build of this tag and commit.
RUN_TITLE="Build $TAG at $COMMIT"
POLL_SECONDS="${CUT_RELEASE_POLL_SECONDS:-5}"
FIND_RUN_ATTEMPTS="${CUT_RELEASE_FIND_RUN_ATTEMPTS:-60}"

fail() {
  printf '%s\n' "$@" >&2
  exit 1
}

# Prints "<isDraft> <commit>", or nothing when the tag has no release.
read_release() {
  local output
  if output="$(gh release view "$TAG" --repo "$REPO" --json isDraft,targetCommitish --jq '"\(.isDraft) \(.targetCommitish)"' 2>&1)"; then
    echo "$output"
  elif [ "$output" != "release not found" ]; then
    fail "Could not read release $TAG: $output"
  fi
}

# Ids of the builds of this tag and commit, newest first. The list is not
# filtered with --event: GitHub's filtered lists can miss a new run for
# minutes (game-ci/cli#372).
build_run_ids() {
  gh run list --repo "$REPO" --workflow "$WORKFLOW" --limit 50 --json databaseId,event,displayTitle \
    --jq ".[] | select(.event == \"workflow_dispatch\" and .displayTitle == \"$RUN_TITLE\") | .databaseId"
}

# Waits until run $1 has completed and prints its conclusion.
wait_for_run() {
  local state
  while true; do
    state="$(gh run view "$1" --repo "$REPO" --json status,conclusion --jq '"\(.status) \(.conclusion)"')" ||
      fail "Could not read run $1. Draft left in place, NOT published - rerun this script to continue: $RELEASE_URL"
    case "$state" in
      "completed "*)
        echo "${state#completed }"
        return
        ;;
    esac
    sleep "$POLL_SECONDS"
  done
}

# Dispatches a build and prints its run id. The commit is passed explicitly:
# a draft's tag has no real git ref yet for actions/checkout to resolve.
dispatch_build() {
  local known id
  # `set -e` does not reach into the command substitution this runs in.
  known="$(build_run_ids)" || fail "Could not list the earlier builds of $TAG; nothing was dispatched."
  gh workflow run "$WORKFLOW" --repo "$REPO" -f "tag=$TAG" -f "commit=$COMMIT" >&2 ||
    fail "Could not dispatch $WORKFLOW. Draft left in place: $RELEASE_URL"

  for _ in $(seq 1 "$FIND_RUN_ATTEMPTS"); do
    for id in $(build_run_ids); do
      if ! grep -qxF "$id" <<< "$known"; then
        echo "$id"
        return
      fi
    done
    sleep "$POLL_SECONDS"
  done

  fail "Could not find the dispatched run. Draft left in place: $RELEASE_URL" \
    "Rerun this script once the run shows up, and it continues from there:" \
    "  gh run list --repo $REPO --workflow $WORKFLOW"
}

echo "Cutting $TAG at $COMMIT (repo: $REPO)"

# 1. Create or resume a draft. Not visible via /releases/latest, so nothing can
#    resolve it - and the `v0` major-tag-move workflow (versioning.yml)
#    doesn't fire either, since it also only triggers on `release: published`.
RELEASE="$(read_release)"
case "$RELEASE" in
  "")
    echo "==> Creating draft release..."
    if [ -n "$NOTES_FILE" ]; then
      gh release create "$TAG" --repo "$REPO" --draft --target "$COMMIT" --title "$TAG" --notes-file "$NOTES_FILE"
    else
      gh release create "$TAG" --repo "$REPO" --draft --target "$COMMIT" --title "$TAG" --generate-notes
    fi
    ;;
  "true $COMMIT")
    echo "==> Resuming the existing draft..."
    if [ -n "$NOTES_FILE" ]; then
      gh release edit "$TAG" --repo "$REPO" --notes-file "$NOTES_FILE"
    fi
    ;;
  "true "*)
    fail "The existing draft of $TAG is for ${RELEASE#true }, not $COMMIT." \
      "Check that commit out to resume it, or delete the draft to start over: $RELEASE_URL"
    ;;
  *)
    fail "$TAG is already published: $RELEASE_URL"
    ;;
esac

# 2. Build the binaries, unless the newest build of this tag and commit is
#    still running, or succeeded and left every asset on the draft.
RUN_ID="$(build_run_ids | sed -n 1p)"
CONCLUSION=""
if [ -n "$RUN_ID" ]; then
  echo "==> Found an earlier build, run $RUN_ID; waiting for its result..."
  CONCLUSION="$(wait_for_run "$RUN_ID")"
  echo "Run $RUN_ID: $CONCLUSION"
fi

MISSING="$("$SCRIPT_DIR/missing-assets.sh" "$TAG")"
if [ "$CONCLUSION" != "success" ] || [ -n "$MISSING" ]; then
  echo "==> Dispatching $WORKFLOW..."
  RUN_ID="$(dispatch_build)"
  echo "==> Waiting for https://github.com/$REPO/actions/runs/$RUN_ID (this takes several minutes)..."
  CONCLUSION="$(wait_for_run "$RUN_ID")"
  if [ "$CONCLUSION" != "success" ]; then
    fail "Build ended with '$CONCLUSION'. Draft left in place, NOT published - rerun this script to build again:" \
      "  https://github.com/$REPO/actions/runs/$RUN_ID" \
      "  $RELEASE_URL"
  fi
  MISSING="$("$SCRIPT_DIR/missing-assets.sh" "$TAG")"
fi

# 3. Verify every expected asset actually landed - the build succeeding
#    doesn't by itself prove the upload-to-release step did, so the release
#    object is checked directly rather than trusting the run's green checkmark.
if [ -n "$MISSING" ]; then
  while read -r asset; do echo "  MISSING: $asset" >&2; done <<< "$MISSING"
  fail "One or more expected assets are missing - NOT publishing. Draft left in place for inspection:" "  $RELEASE_URL"
fi
echo "All expected assets present."

# 4. Only now does this become visible as `latest` and move the `v0` tag -
#    every consumer that resolves it from this point on gets a release that
#    was already fully built and verified, never a race.
echo "==> Publishing $TAG..."
gh release edit "$TAG" --repo "$REPO" --draft=false
echo "Published: $RELEASE_URL"
