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

This checks the supplied assembly list. It does not discover changed files,
regenerate the Unity assembly graph, reproduce IL postprocessing, run Editor
tests or produce a player. Include affected downstream assemblies. Use the
normal build path for source additions, deletions, assembly definition or
package changes, stale or unavailable inputs, and any job that requires a
deliverable. A compiler check never silently falls through to a full build.

The same service is exported as `checkUnityAssemblies` from
`@game-ci/orchestrator/cli-plugin`. Pass `projectPath`, `compilerPath` and
`responses` in one object. A compiler error returns false and invalid inputs
raise an exception.
