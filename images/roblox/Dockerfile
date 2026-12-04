FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl unzip git \
    && rm -rf /var/lib/apt/lists/*
ARG ROKIT_VERSION=1.2.0
ENV ROKIT_HOME=/opt/rokit
ENV PATH=/opt/rokit/bin:$PATH
WORKDIR /opt/roblox-toolchain
COPY rokit.toml .
RUN curl --fail --silent --show-error --location \
    "https://github.com/rojo-rbx/rokit/releases/download/v${ROKIT_VERSION}/rokit-${ROKIT_VERSION}-linux-x86_64.zip" \
    -o /tmp/rokit.zip \
    && mkdir -p "$ROKIT_HOME/bin" \
    && unzip /tmp/rokit.zip -d "$ROKIT_HOME/bin" \
    && rm /tmp/rokit.zip \
    && rokit install --no-trust-check \
    && rojo --version && stylua --version && selene --version && wally --version
WORKDIR /workspace
