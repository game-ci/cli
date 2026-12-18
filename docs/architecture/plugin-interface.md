# The plugin interface, and where the engine boundary actually is

This is the cross-cutting document — the one that had no home while `cli`,
`unity-engine-core`, and `orchestrator` lived in separate repos, because it
describes the *relationship* between them rather than any one of them.

## The contract

`GameCIPlugin` (`src/plugin/plugin-interface.ts`) is what an engine or
provider implements. Plugins reach the registry three ways:

1. **Built-in** — registered in `src/cli.ts` (`unity`, `godot`, `unreal`).
2. **Runtime, in-process** — `--plugin @scope/pkg` or `--plugin ./local/path`,
   loaded by `PluginLoader`. The `github:` source is reserved and currently
   has no loader implementation.
3. **Runtime, out-of-process** — `--plugin executable:/path/to/bin`, over the
   CLI provider protocol.

A built-in can be deferred with `PluginRegistry.registerLazy`: the package is
imported only when a command or option set matching its hints is used, so
unrelated invocations (`--help`, `build`, `test`, ...) do not load its
dependencies. The orchestrator's provider SDKs are registered this way.

## Dependency direction

The app owns command dispatch and plugin discovery. The CLI app lives in
`src/` today. Independently loaded workspace plugins live in `plugins/`.
A plugin can also provide a standalone executable. The plugin interface
describes how the host consumes it.

- Apps and plugins may depend on shared packages.
- A shared package may depend on another shared package. Keep the
  dependency graph acyclic.
- Apps load plugins through their public exports or the plugin loader.
  Literal imports of public exports at the registration boundary also let Bun
  bundle a deliberate set of built-ins. Avoid imports into plugin internals.
- Plugins may use the public host contract. If they need reusable CLI
  implementation code, extract it to a shared package so the plugin can work
  independently of the CLI app.

There is currently no `packages/` tier. Introduce one when an app and plugin
need a shared contract or implementation. Keep the package independent of apps
and plugins.

`bun run lint` (the `Code conventions` CI step) enforces these rules with
`scripts/import-boundaries.ts`:

- A relative import stays inside its own app, plugin or package.
- An import of a workspace package by name uses a subpath its `exports` map
  lists; without a subpath map, only the package root is public.
- Plugins and packages never import an app, and packages never import a
  plugin.
- Plugins are self-contained: they never import another plugin. Code two
  plugins share belongs in a package.

The check reads type-only, dynamic and `require` imports too. Each workspace's
kind comes from its folder: `apps/`, `plugins/` or `packages/`.

### Classification: folder first, `bin` is not a kind

A workspace's kind is decided by where it lives, not by what it ships. Having
a `bin` entry does not turn a plugin into an app: running standalone and being
loaded into the host are two consumption modes of the same package, not
mutually exclusive roles. `@game-ci/orchestrator` is therefore a plugin that
also ships a `bin`; it may import its own files and `packages/*`, but it still
may not import `src/` or another plugin. Code it needs to share with the CLI
app (or with another plugin) moves to `packages/`, not across the boundary.

A package under `plugins/` that exposes no plugin export yet, such as the
library-style `plugins/unity`, is likewise classified by its folder and
follows the same rules. The rules are about the direction of dependencies, not
about whether a package has an executable entry point.

## Known gap: the contract is duck-typed, not shared

`@game-ci/orchestrator` implements `GameCIPlugin` **structurally**. It does
not import the type — `plugins/orchestrator/src/cli-plugin/index.ts`
references `@game-ci/cli` only in comments. Nothing fails if the interface
changes underneath it.

That was invisible while the two lived in separate repos with no integration
test between them. Now that they're co-located, the fix is cheap and should
follow: export the interface type, have orchestrator import it, and add a
conformance test that loads the plugin through the **public** path
(`PluginLoader`), not a direct import — so the test proves what a third-party
plugin would actually experience.

## Two Unity implementations exist, and neither imports the other

`plugins/unity/` (formerly the separate `unity-engine-core` repo) and
`src/plugin/builtin/unity-plugin.ts` (the CLI's actual, built-in Unity
plugin) are both real, both maintained, and **zero files in either import
from the other.** This isn't new — it predates the monorepo consolidation
(see [cli#69](https://github.com/game-ci/cli/issues/69)) — but bringing
`plugins/unity/` in-repo makes the duplication visible in a way a separate
repo didn't. Landing it here doesn't wire it in; that's the extraction work
below.

## The Unity boundary does not exist yet (in `src/`)

The stated architecture is "CLI is an engine-agnostic dispatcher; Unity is
one plugin among peers." `src/` does not currently match that. Five
non-test files in the core import `src/logic/unity/` and `src/model/unity/`
directly:

| File | Imports | Why it's there |
| --- | --- | --- |
| `src/model/docker.ts` | `UnityEnvironment` | Needs Unity's Docker env vars |
| `src/model/mac-builder.ts` | `UnityEnvironment` | Same, for native macOS builds |
| `src/model/index.ts` | `CacheValidation`, `RunnerImageTag` | Re-exports Unity types from the core barrel |
| `src/command/activate/activate-command.ts` | `PlatformSetup`, `PlatformValidation` | Unity-only command living in core |

Plus soft coupling — `options.engine === 'unity'` string checks in
`docker.ts`, `mac-builder.ts`, `engine.ts`, `recipe-file.ts`.

So Unity is not a module that happens to live here. It is **wired into the
dispatcher**. Extracting it is a decoupling refactor, not a file move.

## Sequenced plan for the Unity extraction

Deliberately *not* done in the same change that established the monorepo —
the two have very different risk profiles.

1. **Add an environment hook to the plugin interface.** Something like
   `engineEnvironment?(options): DockerParameter[]`. `docker.ts` and
   `mac-builder.ts` then ask the registry for the active engine's env vars
   instead of importing `UnityEnvironment`. This removes 2 of the 4 imports
   and is independently valuable — Godot and Unreal currently have no way to
   contribute env vars at all.
2. **Stop re-exporting Unity types from `src/model/index.ts`.** Import sites
   move to the Unity module directly. Mechanical, low risk.
3. **Move `activate` into the Unity plugin's command set.** It is a Unity
   licensing command; it should not sit in core.
4. **Reconcile `src/logic/unity/` + `src/model/unity/` with the already-landed
   `plugins/unity/`** into one implementation, and wire the result into
   `src/plugin/builtin/unity-plugin.ts`. Only worth doing *after* 1–3 - until
   then the dependency graph makes core and Unity mutually dependent, and
   this step also needs a decision on which implementation wins where they
   disagree (`plugins/unity/`'s test suite is more extensive; `src/`'s is
   the one actually shipping today).

Steps 1–3 are worth doing regardless of whether step 4 ever happens: they
make the engine-agnostic claim true in code, not just in the README.

## Related

- [cli#69](https://github.com/game-ci/cli/issues/69) — `unity-engine-core` is
  unreferenced and divergent from this repo's Unity implementation; retire it
  rather than merging two implementations.
- [cli#73](https://github.com/game-ci/cli/issues/73) — compiled-binary asset
  path resolution.
- [cli#75](https://github.com/game-ci/cli/issues/75) — `buildMethod` sentinel;
  an example of core/Unity coupling causing a silent production failure.
