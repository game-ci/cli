#!/usr/bin/env bash

#
# Gives this container a machine ID of its own when it activates a serial that
# starts with F, so concurrent containers on one host do not collide on the
# machine binding (see game-ci/cli#65, item 4). Sourced by entrypoint.sh.
#
# A licence is bound to the machine ID it was activated with. `game-ci activate`,
# `game-ci return-license` and a build that skips activation each run in another
# container and share one licence, so those keep the fixed ID of the image.
#

if [[ "$UNITY_SERIAL" = F* && "$ACTIVATE_ONLY" != "true" && "$RETURN_LICENSE_ONLY" != "true" && "$SKIP_ACTIVATION" != "true" ]]; then
  echo "Randomizing machine ID for personal license activation"
  dbus-uuidgen > "${MACHINE_ID_FILE:-/etc/machine-id}" && mkdir -p /var/lib/dbus/ && ln -sf /etc/machine-id /var/lib/dbus/machine-id
fi
