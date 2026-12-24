# Builds this repository for Anthropic's OSS Scanner (https://red.anthropic.com/oss-scanner/).
# The scan itself runs offline, so everything the build and the tests need is fetched here.
#
# The .NET SDK image brings PowerShell, which the Windows platform scripts and their tests need.
FROM node:24-bookworm-slim AS node
# Keep in step with "packageManager" in package.json.
FROM oven/bun:1.4.5-debian AS bun

FROM mcr.microsoft.com/dotnet/sdk:10.0-noble

ENV DEBIAN_FRONTEND=noninteractive \
    DOTNET_CLI_TELEMETRY_OPTOUT=1 \
    DOTNET_NOLOGO=1 \
    POWERSHELL_TELEMETRY_OPTOUT=1 \
    POWERSHELL_UPDATECHECK=Off \
    HUSKY=0

RUN apt-get update \
 && apt-get install -y --no-install-recommends bash ca-certificates curl git git-lfs jq shellcheck unzip zip \
 && git lfs install --system --skip-repo \
 && rm -rf /var/lib/apt/lists/*

COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN ln -s /usr/local/bin/bun /usr/local/bin/bunx

COPY . /src
WORKDIR /src

RUN bun install --frozen-lockfile \
 && bun run build \
 && bun run build:binary

# Prove the image works, without letting a failing test fail the build.
RUN bun run test || echo "WARNING: the CLI tests reported failures"
RUN for plugin in plugins/*/; do \
      (cd "$plugin" && timeout 600 bun x vitest run --passWithNoTests) || echo "WARNING: the tests of $plugin reported failures"; \
    done
RUN bash scripts/test-licensing-steps.sh || echo "WARNING: the licensing step tests reported failures"
RUN pwsh -File scripts/test-licensing-steps.ps1 || echo "WARNING: the Windows licensing step tests reported failures"
RUN bash scripts/test-build-subtarget.sh || echo "WARNING: the build subtarget tests reported failures"
