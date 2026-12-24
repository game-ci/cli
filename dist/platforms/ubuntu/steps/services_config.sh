#!/usr/bin/env bash

# Unity's licensing client reads the address of the licence server from one
# machine-wide file. Containers get it mounted. Any other machine is lent it, for
# as long as a lease is needed, and gets back what it had. `game-ci activate`
# leaves it in place, because its lease is used and returned by later commands.
#
# UNITY_SERVICES_CONFIG is the file the CLI wrote for --unityLicensingServer.
# Without it, the machine's own config decides.
case "$(uname -s)" in
  Darwin) UNITY_MACHINE_DIR="/Library/Application Support/Unity" ;;
  *) UNITY_MACHINE_DIR="/usr/share/unity3d" ;;
esac
SERVICES_CONFIG_DIR="${UNITY_LICENSE_PATH:-$UNITY_MACHINE_DIR}/config"
SERVICES_CONFIG_FILE="$SERVICES_CONFIG_DIR/services-config.json"
# What the machine had before, empty when it had nothing.
SERVICES_CONFIG_ORIGINAL="$SERVICES_CONFIG_FILE.before-game-ci"

as_services_config_owner() {
  if [ -w "$SERVICES_CONFIG_DIR" ]; then "$@"; else sudo "$@"; fi
}

set_original_services_config_aside() {
  # From here on there is something to restore, also when a next step fails.
  SERVICES_CONFIG_BORROWED=true
  if [ -e "$SERVICES_CONFIG_ORIGINAL" ]; then return 0; fi

  if [ -e "$SERVICES_CONFIG_FILE" ]; then
    as_services_config_owner mv "$SERVICES_CONFIG_FILE" "$SERVICES_CONFIG_ORIGINAL"
  else
    as_services_config_owner touch "$SERVICES_CONFIG_ORIGINAL"
  fi
}

install_services_config() {
  if [ -z "${UNITY_SERVICES_CONFIG:-}" ]; then return 0; fi

  # Renamed into place, so a client never reads half a file.
  local staging="$SERVICES_CONFIG_FILE.$$"
  if [ -r "$UNITY_SERVICES_CONFIG" ] &&
     { mkdir -p "$SERVICES_CONFIG_DIR" 2>/dev/null || sudo mkdir -p "$SERVICES_CONFIG_DIR"; } &&
     as_services_config_owner install -m 644 "$UNITY_SERVICES_CONFIG" "$staging" &&
     set_original_services_config_aside &&
     as_services_config_owner mv -f "$staging" "$SERVICES_CONFIG_FILE"; then
    echo "Pointed Unity's licensing client at the licensing server, in $SERVICES_CONFIG_FILE"
    return 0
  fi

  if [ -e "$staging" ]; then as_services_config_owner rm -f "$staging"; fi
  restore_services_config
  echo "::error::Could not install $UNITY_SERVICES_CONFIG as $SERVICES_CONFIG_FILE, so Unity does not know which licensing server to use. This user needs write access to that folder, or sudo."
  return 1
}

restore_services_config() {
  if [ "${SERVICES_CONFIG_BORROWED:-}" != "true" ]; then return 0; fi
  SERVICES_CONFIG_BORROWED=false

  # Gone when another run on this machine restored it already.
  if [ ! -e "$SERVICES_CONFIG_ORIGINAL" ]; then return 0; fi

  if [ -s "$SERVICES_CONFIG_ORIGINAL" ]; then
    as_services_config_owner mv -f "$SERVICES_CONFIG_ORIGINAL" "$SERVICES_CONFIG_FILE"
  else
    as_services_config_owner rm -f "$SERVICES_CONFIG_FILE" "$SERVICES_CONFIG_ORIGINAL"
  fi || echo "::warning::Could not restore $SERVICES_CONFIG_FILE. What it held before is in $SERVICES_CONFIG_ORIGINAL."
}
