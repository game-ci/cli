# @game-ci/steam-deploy

> **EXPERIMENTAL.** Implemented and loaded by default, but its behaviour and options
> may still change without a major version bump. A Steam upload cannot be undone, so
> verify against a test branch before pointing it at a live one.

`game-ci deploy steam <buildPath>` - generates the app/depot VDFs and runs SteamCMD,
either locally or in Docker.

Credentials are read from the environment (never passed as CLI arguments, since argv
can leak through process listings and command logging).

## When SteamCMD cannot confirm the commit

SteamCMD sometimes ends an upload with `ERROR! Failed to commit build` although
Steam registered the build. Retrying then uploads a duplicate. To have the deploy
ask Steam instead, set `STEAM_WEB_API_KEY` to a Steamworks publisher Web API key
whose group owns the app. If the key is locked to IP addresses, the runner's
address must be on the list.

With the key set, the deploy adds a unique marker such as `[game-ci 8f3a2c1d9e0b4a76]`
to the build description. After an unconfirmed commit it reads the app's build
history for that marker for about a minute:

- **Build listed, default branch:** the deploy succeeds with a warning. Steam
  cannot set the default branch live from SteamCMD; do that in Steamworks.
- **Build listed, beta branch live on it:** the deploy succeeds with a warning.
- **Build listed, beta branch elsewhere:** the deploy fails and names the build
  to set live by hand, instead of retrying.
- **No build listed, or Steam could not be asked:** the deploy fails as before.

Without the key, the description is left as given and the failure stands.

For apps with non-consecutive depot IDs, set `--depotId` for the primary depot
and `--depotNId` alongside each extra `--depotNPath`. For example:

```sh
game-ci deploy steam steam-build \
  --appId 1136510 --depotId 1136514 --depotPath windows \
  --depot1Id 1136517 --depot1Path macos \
  --depot2Id 1136518 --depot2Path linux --branch beta
```

If the primary depot is not part of the build, pass `--skipPrimaryDepot` and
configure at least one extra depot path. Extra depot IDs default to the primary
ID plus their slot number; empty slots do not renumber later depots.
