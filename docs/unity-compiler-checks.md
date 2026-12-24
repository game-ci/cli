# Check Unity C# assemblies without starting the Editor

Use `game-ci orchestrate --compileOnly` for a local compiler check when the job
does not need to build a player. A normal `orchestrate` invocation goes directly
to the configured provider and never runs this compiler step. Choose one of the
two paths in your workflow.

## Inputs

Restore compiler inputs from a **trusted** build with the same Unity version,
profile and target. The project needs current sources, generated sources, Bee
response files, referenced assemblies, analyzers and any additional files named
by those responses. Make sure the original absolute paths still resolve. No
Unity process, license, remote provider or package restore is needed for the
check itself.

Only use trusted compiler tools and response files. C# analyzers and generators
can execute code. For pull requests, keep the compiler and its inputs under the
control of the trusted workflow and isolate the job. Never trust an unreviewed
checkout to supply executables, analyzers, response files or cache metadata.

```sh
game-ci orchestrate ./game --compileOnly \
  --compilerPath /opt/dotnet/sdk/10.0.116/Roslyn/bincore/csc.dll \
  --compileResponse Library/Bee/artifacts/example.dag/Core.rsp \
                    Library/Bee/artifacts/example.dag/Gameplay.rsp
```

Replace the illustrative paths with the files from your matching toolchain.
The compiler can also be a standalone executable. A managed `csc.dll` requires
`dotnet` on PATH. Relative paths resolve from the project root.

Provide one Bee assembly response per assembly, with one argument per line,
a DLL output and C# source inputs. List dependencies before their consumers.
The checker redirects DLLs and reference assemblies to a temporary directory,
routes direct assembly references to newly compiled outputs, and deletes that
directory on exit. It rejects nested responses, duplicate outputs, missing
sources and out-of-order dependencies. Any failed compiler invocation fails
the check. The original cached assemblies are left in place.

## Scope and fallback

Direct response replay checks the supplied list. It does not discover edits,
regenerate the Unity assembly graph, reproduce IL postprocessing, run Editor
tests or produce a player. Include affected downstream assemblies. Use the
normal build path for source additions, deletions, assembly definition or
package changes, stale or unavailable inputs, and any job that requires a
deliverable. A compiler check never silently falls through to a full build.

The same service is exported as `checkUnityAssemblies` from
`@game-ci/orchestrator/cli-plugin`. Pass `projectPath`, `compilerPath` and
`responses` in one object. A compiler error returns false and invalid inputs
raise an exception.

## Capture and replay a trusted snapshot

After a successful Unity build, while the original outputs and Bee files are
still present, run a separate trusted capture step. Choose a store outside
the checkout unique to the target, Editor version, compiler and profile. A
rotating Library moves at publication, so use snapshot transfer or capture
before the directory moves.

```sh
game-ci orchestrate ./game --captureCompilerSnapshot /mnt/trusted/client-linux \
  --compileResponse Library/Bee/artifacts/example.dag/Core.rsp \
                    Library/Bee/artifacts/example.dag/Gameplay.rsp

game-ci orchestrate ./game --compileOnly \
  --compilerPath /opt/dotnet/sdk/10.0.116/Roslyn/bincore/csc.dll \
  --compilerSnapshot /mnt/trusted/client-linux
```

The plugin exports `captureUnityCompilerSnapshot(projectPath, directory, responses)`
and `checkUnityAssemblies({projectPath, compilerPath, snapshot})`. Capture
and replay do not start a provider or Editor. Capture verifies the selected
output files exist, not whether your build passed. Gate capture on that job's
success. Supply responses in dependency order. Keep compiler versions and
defines consistent and start a new store when changing build options.

Capture copies generated Library sources, referenced DLLs, analyzers,
analyzer configs, rulesets and additional files named by supported single-path
switches, up to 1 GiB of unique input paths. It records ordinary sources
relative to the checkout. Replay reads those sources from the current job.
The checks compare source membership and assembly configuration beneath Assets
and Packages, the package manifests and ProjectSettings. Linked trees are
unsupported. Use the full build when the graph changes or a custom compiler
option, external generator, local package or analyzer dependency cannot be
reproduced from this snapshot.

Snapshots use immutable generation directories and an atomic `current` file.
Interrupted capture leaves the previous generation selected. Replay verifies
the manifest and copied file hashes before running the compiler. These checks
detect damage, not malicious writers. Mount the entire store read-only for
PR workers. Serialize captures per store and remove obsolete generations and
abandoned staging directories during maintenance when no readers are active.

Snapshot schema 3 preserves relative paths for analyzer configurations and
source trees. Keep analyzer configurations inside the project. A changed
configuration or a snapshot from the earlier schema requires fresh capture.

## Check an affected subset

Capture once after a trusted build. Choose a single clean Bee target directory
containing complete, top-level assembly responses for that build. Discovery
orders them by references. If the directory contains stale outputs, multiple
targets or incomplete assembly lists, supply explicit ordered responses instead.
Use a different store per compiler and variant. The scope label must match
exactly on replay. Recapture preview schemas 1 and 2 before use.

```sh
game-ci orchestrate ./game --capture-compiler-snapshot /trusted/client-linux \
  --compile-response-dir Library/Bee/artifacts/example.dag --compile-scope client-linux

game-ci orchestrate ./game --compile-only --compiler-path /trusted/csc.dll \
  --compiler-snapshot /trusted/client-linux --compile-scope client-linux \
  --compile-changed --compile-report /tmp/game-ci-check.json
```

Selective replay hashes existing C# files under Assets and Packages, including
initialized Git submodules. It compares bytes against capture, independent
of branch names or Git history. Add or replace `--compile-changed` with
`--compile-assembly Core Gameplay` to include specific assembly names. A
manual selection alone checks those targets even if other files changed.
The checker includes captured downstream consumers and the references needed
to compile them. It cannot infer dependencies absent from the supplied set.
Use `--compile-max-sources 32`, `--compile-max-assemblies 8` and
`--compile-timeout-seconds 120` to adjust the selective defaults. The deadline
includes preparation and bounds compiler processes, without interrupting file
reads. Full replay has no default selection or time budget.

Choose an existing directory outside the project and store for an absolute
JSON report path. Only PASS and UNCHANGED succeed. FAIL records a nonzero
compiler exit. SKIP means validation could not run to completion, for example
when the scope, source membership or assembly graph changed, a changed source
has no captured owner, an input is missing or a budget was exceeded. Route
SKIP to your own fallback job. Avoid reusing a previous job's report path.

## Integrate the orchestrator API

```ts
import { captureUnityCompilerSnapshot, runUnityCompileCheck } from '@game-ci/orchestrator/cli-plugin'

// Trusted build step only
captureUnityCompilerSnapshot('./game', '/trusted/client-linux', [], {
  responseDirectory: 'Library/Bee/artifacts/example.dag', scope: 'client-linux',
})

// Separate compiler job with a read-only store
const report = await runUnityCompileCheck({
  projectPath: './game', compilerPath: '/trusted/csc.dll',
  snapshot: '/trusted/client-linux', scope: 'client-linux', changedOnly: true,
}, { onAssembly: console.log, onDiagnostic: console.error })
if (report.status === 'FAIL' || report.status === 'SKIP') process.exitCode = 1
```

`CompilerReport` includes the generation when available, changed sources,
planned and completed assembly names, status, reason, elapsed milliseconds and
up to 100 diagnostic lines of 2048 characters each. Use `CompilerHooks` to
stream output. Compiler subprocesses receive a minimal system environment.
This is not a sandbox. Keep the checkout, executable search path and job
permissions isolated from trusted publication. Rebuild with Unity after
changes to external generator inputs or settings outside the captured graph.
