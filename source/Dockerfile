# The whole app in one image: API server + network supervisor, built UI bundle, Anvil, llama-server, Helios, Tor.
#
#   docker compose -f docker/compose.yml up --build
#
# Then open the `http://127.0.0.1:5173/#token=...` line from the logs. Every service still binds 127.0.0.1 inside the
# container (the app refuses anything else); docker/entrypoint.sh forwards the UI (5173) and the checking gateway
# MetaMask uses on Sepolia (8545) from the container's own address, and compose publishes them on the host's loopback.
# linux/amd64 only: the llama.cpp CPU build below is x64.
FROM node:24.23.0-trixie-slim

ARG FOUNDRY_VERSION=v1.10.1
ARG FOUNDRY_SHA256=577ba5548f74748c7e75bd324a98084b8812b1a34001b5c9527c832975ad06bc
ARG HELIOS_VERSION=0.12.1
ARG HELIOS_SHA256=9913fd8595d94f7d2a13619e508fe5c30ad99830fceda046b869fdcdcf380cfe
ARG LLAMA_CPP_VERSION=b12774
ARG LLAMA_CPP_SHA256=ab5837cca2317cfb7ecb5f85b550934e7355cd9df74cdde6e106581457034dbb

# libssl3t64 + libgomp1: llama-server's only libraries beyond what the image has. socat: the port forward. tor: SOCKS5.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl libgomp1 libssl3t64 socat tor \
 && rm -rf /var/lib/apt/lists/*

# Release binaries, each checked against its pinned SHA-256 (Foundry's matches its published .sha256).
RUN set -eux; \
  get() { curl -fsSL -o /tmp/t.tgz "$1" && echo "$2  /tmp/t.tgz" | sha256sum -c - && mkdir -p "$3" && tar xzf /tmp/t.tgz -C "$3" $4 && rm /tmp/t.tgz; }; \
  get "https://github.com/foundry-rs/foundry/releases/download/${FOUNDRY_VERSION}/foundry_${FOUNDRY_VERSION}_linux_amd64.tar.gz" "$FOUNDRY_SHA256" /usr/local/bin ""; \
  get "https://github.com/a16z/helios/releases/download/${HELIOS_VERSION}/helios_linux_amd64.tar.gz" "$HELIOS_SHA256" /usr/local/bin ""; \
  get "https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_CPP_VERSION}/llama-${LLAMA_CPP_VERSION}-bin-ubuntu-x64.tar.gz" "$LLAMA_CPP_SHA256" /opt/llama --strip-components=1; \
  anvil --version; helios --help >/dev/null; /opt/llama/llama-server --version

ENV PATH=/opt/llama:$PATH \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    ACL_NETWORK=anvil \
    ACL_LLM_PROVIDER=llamacpp \
    ACL_LLM_URL=http://127.0.0.1:8080 \
    ACL_LLM_THINKING=off \
    ACL_LLAMA_MODEL=/models/model.gguf \
    ACL_AUDIT_DB=/home/node/.acl/ui-audit.db

RUN corepack enable && mkdir -p /app /home/node/.acl && chown node:node /app /home/node/.acl
USER node
WORKDIR /app

# Dependencies first (lockfile only), so a source change does not re-download them.
COPY --chown=node:node package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
RUN pnpm fetch --frozen-lockfile
COPY --chown=node:node . .
RUN pnpm install --offline --frozen-lockfile && pnpm build:ui

# Vault, settings, Anvil state, audit log and their keys.
VOLUME /home/node/.acl
EXPOSE 5173 8545
ENTRYPOINT ["sh", "/app/docker/entrypoint.sh"]
