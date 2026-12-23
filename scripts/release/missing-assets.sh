#!/usr/bin/env bash
#
# Prints the assets a complete release has and this one lacks, one per line;
# nothing when it is complete. An asset that did not finish uploading counts
# as missing.
#
# cut-release.sh reads it before publishing, and release-cli.yml before
# deciding whether a published release still needs a build.
#
# Usage: scripts/release/missing-assets.sh <tag>
#   Requires: gh (authenticated; drafts need write access).

set -euo pipefail

REPO="game-ci/cli"
TAG="${1:?Usage: missing-assets.sh <tag>}"

EXPECTED_ASSETS=(
  checksums.txt
  game-ci-linux-arm64 game-ci-linux-arm64.tar.gz
  game-ci-linux-x64 game-ci-linux-x64.tar.gz
  game-ci-macos-arm64 game-ci-macos-arm64.tar.gz
  game-ci-macos-x64 game-ci-macos-x64.tar.gz
  game-ci-windows-x64.exe game-ci-windows-x64.zip
)

UPLOADED="$(gh release view "$TAG" --repo "$REPO" --json assets --jq '.assets[] | select(.state == "uploaded") | .name')"

for asset in "${EXPECTED_ASSETS[@]}"; do
  if ! grep -qxF "$asset" <<< "$UPLOADED"; then
    echo "$asset"
  fi
done
