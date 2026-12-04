FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl unzip git \
    && rm -rf /var/lib/apt/lists/*
RUN set -eu; \
    for asset in \
      rojo-rbx/rojo/releases/download/v7.5.1/rojo-7.5.1-linux-x86_64.zip \
      JohnnyMorganz/StyLua/releases/download/v2.0.2/stylua-linux-x86_64.zip \
      Kampfkarren/selene/releases/download/0.28.0/selene-0.28.0-linux.zip \
      UpliftGames/wally/releases/download/v0.3.2/wally-v0.3.2-linux.zip; do \
        curl -fsSL "https://github.com/$asset" -o /tmp/tool.zip; \
        unzip -o /tmp/tool.zip -d /usr/local/bin; \
        rm /tmp/tool.zip; \
    done; \
    chmod +x /usr/local/bin/rojo /usr/local/bin/stylua /usr/local/bin/selene /usr/local/bin/wally; \
    rojo --version && stylua --version && selene --version && wally --version
WORKDIR /workspace
