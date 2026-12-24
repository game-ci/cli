# Reuse Unity imports across jobs

Use `--libraryCachePolicy` on retained workers that can access a trusted local or mounted directory. Leave it unset to keep existing cache behavior. Use separate workspaces for concurrent jobs and isolate trusted workers from untrusted checkouts.

## Choose a strategy

| Worker or existing setup | Choice | Effect |
| --- | --- | --- |
| Existing community workflows, including local tar, move or copy | Leave the policy unset | Keep current restore, save and retention settings |
| Disposable hosted workers | Leave the policy unset | Keep using your provider or CI cache |
| Trusted persistent machine with spare disk | `retained` | Copy the Library and keep the working directory |
| Dedicated worker after the final job using that Library | `rotate` | Move the Library into a generation on the same filesystem |
| Shared, explicitly trusted infrastructure | JSON | Specify a store, scope and any permitted donors |
| One job that inherits a policy but needs its previous behavior | `off` | Bypass generations and use any configured legacy cache |

No runner label, provider, cached folder or existing cache option activates
generations. CLI flags or `GAME_CI_LIBRARY_CACHE_POLICY`, the action's
`libraryCachePolicy` input and the local plugin parameter are explicit opt-ins.
A generation policy replaces only the orchestrator's local Library transfer.
It does not cancel cache steps outside the orchestrator. Use separate roots
when combining strategies across jobs. Only stores marked by generation
publication are exempt from legacy cleanup. CLI and action versions without
generation support do not know that exemption. While any of them still run
with `cacheRetentionDays`, never point `root` at their local cache root, or
their cleanup can delete the whole store.

## Start with one flag

```sh
game-ci build ./game --target-platform StandaloneLinux64 --library-cache-policy retained
game-ci test ./game --docker --local --target-platform StandaloneLinux64 --library-cache-policy retained
game-ci orchestrate ./game --provider-strategy local --target-platform StandaloneLinux64 --library-cache-policy retained
```

Choose `retained` when you want to keep the working Library. Choose `rotate` for the last job that needs it on a dedicated worker. Both presets use `~/.game-ci/unity-libraries`, retain two successful generations per scope and platform family and reserve 5 GiB during copies. The scope includes the hostname, canonical checkout path, profiles and GitHub repository, event and ref when available. LFS scans, timestamp repair and additional donor roots stay off.

Set `GAME_CI_LIBRARY_CACHE_POLICY=retained` for repeated supported CLI steps. Override it on one invocation with `--library-cache-policy off`. This disables the generation layer only. It keeps the Library and any independent legacy caching. It only discards the workspace receipt, because an ordinary build can change the Library. The next generation job then restores a sealed copy. Keep local cache options unset for fresh hosted machines and use provider-backed storage if needed.

## Custom policy

Replace the preset with a JSON string to choose an explicit store, adjust disk reserves or allow reuse across compatible trusted checkouts.

```sh
policy='{"root":"/mnt/cache/trusted","scope":"sample/client","minFreeGiB":20}'
game-ci build ./game --engine unity --targetPlatform StandaloneLinux64 --libraryCachePolicy "$policy"
game-ci test ./game --docker --local --targetPlatform StandaloneLinux64 --libraryCachePolicy "$policy"
game-ci orchestrate ./game --providerStrategy local --targetPlatform StandaloneLinux64 --libraryCachePolicy "$policy"
```

The orchestrator plugin exposes the same `libraryCachePolicy` input through its local lifecycle and action. On `orchestrate`, use `local` or `local-system`. The `build` and `test --docker` commands manage the host project's Library, including on a bind-mounted Docker workspace. Package tests and the experimental native `unity test` frontend are excluded. For compiler-only validation see [Unity compiler checks](unity-compiler-checks.md).

## Choosing a policy

| Field | Behavior |
| --- | --- |
| `root` | Absolute writable cache path outside Library. Use separate stores for each trust boundary. |
| `scope` | Required project/profile identity. Include relevant build flags, architecture, content set and a revision when changing cache compatibility. Changing branches does not require a new scope. |
| `fallbackScopes` | Ordered list of other compatible profiles to try after exhausting the primary scope. No implicit cross-project reuse. |
| `seeds` | Additional absolute roots to read in the same layout. Mount these read-only. An operator can populate a seed by running a trusted build with that root as its primary store. |
| `transfer` | `snapshot` by default. Uses filesystem copy-on-write where available and preserves modification times. `rotate` uses same-volume directory renames for fast dedicated runners. |
| `retain` | Number of complete generations per scope and platform family. Defaults to two, minimum two. A separate failed-build floor can also be kept. |
| `readOnly` | Suppress publication and consuming moves. Use filesystem permissions to enforce this for untrusted builds. |
| `requireWarm` | Stop on a miss before starting Unity. Omit it on initial population. |
| `minFreeGiB` | Optional spare space to retain on the destination volume when copying. Capacity is sampled before copying and at most every 256 MiB of file data. This is a best-effort check, not an OS reservation. |
| `preserveDllTimestamps` | Opt in to restoring older modification times on byte-identical Git-tracked DLLs after hydration. Defaults to false. |
| `lfs` | Optional `{"mode":"verify"}` or `{"mode":"repair","donors":["/mnt/repo/.git/lfs/objects"]}`. |

Use a unique trusted root for each security domain. Only consume cache entries produced by trusted jobs. A Library can contain executable code. Do not give PR code writable access to a shared trusted store or reuse its working directory for trusted jobs. Treat paths, policy, compiler inputs and workflow definitions as trusted configuration.

## Recovery and speed

The store groups snapshots by exact Editor version, host platform, host architecture and build target. Each scope prefers matching package manifests and lockfiles, then the same branch, successful imports and newer starts. A different branch or package set remains a usable donor. Unity decides what needs reimporting. An exactly matching clean workspace can be reused without restoring any files. A workspace with pre-existing unmanaged content is left in place on a miss.

Each generation retains the entire Library including Bee and shader caches. Restore probes the recorded sizes of SourceAssetDB and ArtifactDB and requires an Artifacts or DataStore directory. These inexpensive checks catch missing and truncated metadata, not arbitrary corruption. A failed restore proceeds to the next compatible generation. The working receipt is consumed before launch, so cancellation or a hard shutdown cannot falsely mark a dirty working Library clean. Restores stage content before replacing managed files. Failed snapshots leave older generations available. Publication is skipped with a warning when `ScriptAssemblies` or `PackageCache` still holds a DLL, SO or DYLIB that is an unhydrated Git LFS pointer, whatever the `lfs` setting. Partial staging folders are ignored. If the host was killed, remove abandoned staging folders only when no jobs are using that cache.

Use `rotate` only when the job is finished with its Library after publication. A successful same-volume publish moves the whole Library into the store. The next exact restore can move the newest entry back when another complete generation remains. With only one generation, on fallback or across volumes it copies instead. Prefer `snapshot` if downstream jobs need the Library in place. For jobs requiring a second editor phase, finish that phase before publishing a rotating cache.

When enabled, generation management supersedes the legacy local Library transfer. Existing local LFS and UPM controls are independent. Existing tar, move, copy, remote hooks and storage backends keep their own behavior. Avoid configuring multiple writers for the same Library. `orchestrate --localCacheSaveOnFailure` may publish a separate floor if diagnostics confirm a completed import without crash or corruption evidence. The evidence must come from the failed run itself: its own log, or an ArtifactDB written after Unity started. A restored database does not count. Keep enough storage for the retained generations, a live checkout and one incoming staged copy. Review `[LibraryCache]` messages for source, generation, quality and elapsed milliseconds.

### Hydration before the Editor

The optional LFS gate checks the containing repository and initialized submodules before accepting a Library hit. It requires Git LFS with `ls-files --json`. Initialize any required submodules first. Repair uses local objects or verifies size and SHA-256 of objects copied from configured donor directories, then checks out affected repositories and verifies again. Neither mode downloads missing objects. If pointers remain, the job stops so the workflow can fetch the missing content through its normal authenticated checkout step.

## Avoid a second submodule download

After checking out the desired superproject commit in an independent retained
child checkout, and before its usual submodule update, optionally run

```sh
game-ci orchestrate ./child --seedSubmodulesFrom /mnt/trusted/parent
git -C ./child submodule update --init --recursive
```

The orchestrator CLI plugin exports `seedSubmodulePins(child, parent)`. This
standalone step inspects the child index. It fetches a missing commit locally
only if the initialized direct parent submodule at the same path has precisely
the requested commit checked out. It retains one replaceable local ref in each
affected child module, without changing checkout state, remote URLs or the
parent. It skips mismatched or missing sources and reports counts. Keep the
usual recursive update to apply the pins and fetch anything still missing.

Use independent, non-nested trusted clones with ordinary Git directories.
Linked worktrees and paths through symlinks are unsupported. The command
does not start a build, initialize new modules or hydrate LFS objects.

## Rotation lock recovery

Publication pruning and same-volume consuming restores share a per-slot
`.rotation-lock` directory. Contention skips pruning and falls back to copies.
A warning names the lock. If a runner dies inside the critical section, first
stop all users of the affected slot, then remove only the abandoned empty
lock directory.

## Preserve unchanged compiler references

On workers where checkout or LFS repair repeatedly replaces DLLs, try
`"preserveDllTimestamps":true` inside `libraryCachePolicy`. Each published
generation records the tracked DLL paths under Assets and Packages, sizes,
SHA-256 hashes and input timestamps. On the next hit, the CLI enumerates
files from the local Git index and restores an older timestamp only on a
matching path, size and hash. Changed files, links, pointer files and
untracked DLLs are excluded. The option does not change Git's index or DLL
contents. Run it in a dedicated checkout without concurrent writers.

Use `trackedDlls`, `timestampsRestored` and `elapsedMs` to compare the hash
cost with the assembly rebuilds avoided. Timestamp precision depends on the
host filesystem. The scan covers the current repository, excluding nested
submodule contents.
