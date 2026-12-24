# Threat model: game-ci/cli

## What this project does and where untrusted input enters

`game-ci` builds, tests and deploys game projects (Unity, Godot, Unreal and others), mostly in CI.
It runs on GitHub Actions, on other CI systems and on developer machines.
The `game-ci/unity-builder` and `game-ci/unity-test-runner` GitHub Actions download a release of this CLI and run it.
A flaw here therefore reaches every repository that uses those Actions.

A run usually holds valuable secrets: a Unity serial, email, password or licence file, Android signing keys,
Git and registry tokens, Steam and itch.io credentials, and cloud credentials for the orchestrator.

Treat these as untrusted, because someone other than the workflow's author can control them:

- Git metadata: branch and tag names, commit messages, pull request titles and refs.
- File and folder names, and the contents of files the CLI reads as data
  (for example `ProjectVersion.txt`, `export_presets.cfg`, package manifests, `.game-ci.yml`).
- Output that the CLI parses: engine logs, test result XML, `steamcmd` output, provider and API responses.
- Cache archives and build artefacts, which an earlier or less trusted run may have written.
- Everything downloaded: releases, checksums, installers, licences and remote providers.

Trusted: whoever writes the workflow file or types the command line, the CI runner, and the Docker daemon.

An option that is trusted when typed by hand is often filled from an untrusted value in CI.
`buildName`, `versioning`, `customParameters` and image tags built from a branch name are examples.
Shell metacharacters in such a value must never run as a command.

## Components that matter most

1. `src/`: command dispatch, option parsing, and the construction of shell and `docker run` commands
   (`src/model/system/`, `src/model/docker.ts`, `src/model/image-environment-factory.ts`).
2. `dist/platforms/`: the bash and PowerShell scripts that run inside build containers and handle Unity licences.
   They are written by hand, although they live in `dist/`.
3. `scripts/install.sh`, `install.sh`, `install.ps1` and `action.yml`: how every user gets the binary.
4. `src/model/secret-redaction.ts` and every other place that logs, because CI logs are often public.
5. `plugins/orchestrator/`: remote builds on AWS, Kubernetes, Docker and others, with caching, hooks and locking.
6. The deploy plugins, such as `plugins/steam-deploy`, `plugins/itch-deploy` and `plugins/github-release-deploy`.
7. `.github/workflows/`, mainly the release workflows and anything a pull request from a fork can trigger.

## Components that matter least

- `plugins/unity/` is not used by the CLI today. Findings are welcome, one severity level lower.
- `test-project*/`, `**/test-projects/`, fixtures and mocks are test material and out of scope.
  `dist/BlankProject/` is not: Unity opens it to activate a licence on macOS.
- `dist/index.js` is a generated bundle. Report the flaw in `src/` or `plugins/` instead.
- Third-party dependencies are out of scope, unless this project uses one in an unsafe way.

## How to exercise it

- `bun run src/index.ts --help` runs the CLI from source. `/src/game-ci` is the compiled binary.
- `bun run test` runs the CLI's tests. `bun x vitest run` inside `plugins/<name>` runs a plugin's tests.
- `scripts/test-*.sh` and `scripts/test-*.ps1` test the platform scripts against stubs. PowerShell is installed as `pwsh`.
- Four `SetupMac` tests look up a Unity version online, so they fail without a network. That is expected.
- Unity, Docker and cloud accounts are not available here. A stub on `PATH` that prints its arguments is a good proof.
  For example, show the exact command string that a hostile branch name produces, and that `sh` runs the injected part.

## How we rate severity

- Critical: an outsider, such as the author of a pull request from a fork, runs code or reads secrets in a common setup.
  Also: anyone can make users install a tampered binary.
- High: the same result, but it needs a plausible non-default option or workflow.
  Also: a secret is written in plain text to a log, a build artefact or a cache at default verbosity.
- Medium: a secret leaks only at a debug log level, a path escapes its folder without running code,
  or one build can poison the cache of another build with the same trust level.
- Low: hardening, and problems that need an already trusted person to act against themselves.
- Denial of service is low, unless it leaks a Unity licence seat or leaves paid cloud resources running. Those are medium.

## Not a vulnerability

- Running the project's own code. Building a game runs its editor scripts, and hooks and plugins run what they are given.
  It does become one when code gains more access than the workflow's author gave that build.
- The author of a workflow running commands on their own runner through an option.
- Loading a plugin or provider that the author named explicitly, whether by path, package or repository.
