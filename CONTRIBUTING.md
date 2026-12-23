# Contributing

## How to Contribute

#### Code of Conduct

This repository has adopted the Contributor Covenant as it's Code of Conduct. It is expected that participants adhere to
it.

#### Proposing a Change

If you are unsure about whether or not a change is desired, you can create an issue. This is useful because it creates
the possibility for a discussion that's visible to everyone.

When fixing a bug it is fine to submit a pull request right away.

#### Sending a Pull Request

Steps to be performed to submit a pull request:

1. Fork the repository and create your branch from `main`.
2. Run `bun install` in the repository root.
3. If you've fixed a bug or added code that should be tested, add tests!
4. If you changed anything under `dist/` (including platform scripts), run `bun run build` and commit the updated `dist/index.js`.
   The embedded assets (`src/generated/embedded-assets.ts`) are generated automatically and are not committed;
   `bun run build` and `bun run test` regenerate them from `dist/` as git would commit it, so line endings and exec bits match on every platform.
5. Run `bun run verify`. It replays every step of the CI Tests job locally, in order, and stops at the first failure.
6. Fill out the description, link any related issues and submit your pull request.

#### Pull Request Prerequisites

You have [Bun](https://bun.sh/) at the version in `package.json`'s `packageManager`, [Node](https://nodejs.org/),
[PowerShell 7](https://aka.ms/install-powershell) (`pwsh`), the [.NET SDK](https://dotnet.microsoft.com/download),
[jq](https://jqlang.org/) and
the [GitHub CLI](https://cli.github.com/) (`gh`, signed in or with `GH_TOKEN` set) installed: the Tests job runs scripts
with each of them.

#### Resolving conflicts in the CLI bundle

Changes to platform scripts and other bundled assets can conflict in the committed
generated `dist/index.js`. GitHub can identify those conflicts, but it cannot
regenerate the file from the merged inputs. (`src/generated/embedded-assets.ts` is
regenerated automatically and no longer committed.)

During a merge or rebase, resolve the hand maintained files first.
For a conflict in `scripts/validate-platform-scripts.sh`, preserve the checks
needed by both changes. Then regenerate the bundle with the Bun version
declared in `package.json`:

```sh
git restore --source=HEAD --staged --worktree -- dist/index.js
bun run build
git add dist/index.js
```

Finish the merge or rebase and run CI on the resulting commit. The Linux CI
freshness check compares the committed bundle with a clean rebuild.

#### Windows users

Make sure your editor and terminal that run the tests are set to `Powershell 7` or above with
`Git's Unix tools for Windows` installed. Some tests require you to be able to run `sh` and other unix commands.

#### License

By contributing to this repository, you agree that your contributions will be licensed under its MIT license.

#### Cutting a release

Always cut a release with `scripts/release/cut-release.sh <tag>` from a checkout of the commit you intend to release,
rather than `gh release create` directly. `cliVersion: latest` and the `v0` major tag resolve to a release the instant
it's published, but binary build+attach happens asynchronously afterward and can fail on one platform without failing
the others visibly - a plain `gh release create` leaves "latest" pointing at a release with no usable binaries until
someone notices and fixes it (this took ~6 hours once, breaking every consumer on `latest` in the meantime - see
[#285](https://github.com/game-ci/cli/issues/285)).

The script creates the release as a draft (never resolved by `/releases/latest`), builds and attaches binaries to it
while still a draft, verifies every expected asset actually landed, and only then publishes - so `latest` never resolves
to an incomplete release.

If it stops halfway, run it again with the same tag from the same commit: it continues with the draft, and builds again
only when the last build failed or left an asset missing. Publishing keeps the assets it checked, and updates the
Homebrew tap and the Scoop bucket from their `checksums.txt`.
