#!/bin/sh
# Starts everything the app needs inside the container. See the Dockerfile header.
set -eu
cd /app

# The app binds 127.0.0.1 only. Forward the two ports the host needs from the container's own address (not 0.0.0.0,
# which would collide with the 127.0.0.1 listeners). Requests arrive from 127.0.0.1, so the app's checks are unchanged.
ip=$(getent hosts "$(cat /etc/hostname)" | cut -d' ' -f1)
for p in 5173 8545; do socat "TCP-LISTEN:$p,bind=$ip,fork,reuseaddr" "TCP:127.0.0.1:$p" & done

# Tor SOCKS5 on 127.0.0.1:9050. Used only when Settings -> How transactions are sent -> Through Tor is chosen.
tor --SocksPort 127.0.0.1:9050 --DataDirectory "$HOME/.tor" --Log "warn stderr" &

# llama-server refuses requests without the shared key; make one per container start unless one was given.
if [ -z "${ACL_LLM_API_KEY:-}" ] || [ "$ACL_LLM_API_KEY" = change-me ]; then
  ACL_LLM_API_KEY=$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")
  export ACL_LLM_API_KEY
fi

stub=""
if [ -f "$ACL_LLAMA_MODEL" ]; then
  node packages/ui/scripts/llama.ts &
else
  echo "[docker] no model at $ACL_LLAMA_MODEL (mount a .gguf there): starting with --stub, the planner is scripted"
  stub="--stub"
fi

# The UI bundle built into the image (packages/ui/dist), served on 127.0.0.1:5173 by the CLI's static server.
node -e "import('./packages/cli/src/launcher.ts').then((m) => m.startStaticUiServer('packages/ui/dist', Number(process.env.ACL_API_PORT || 8787)))" &

# Foreground: the supervisor runs the API server and Anvil, and restarts the server on a network switch from the UI.
exec node packages/ui/scripts/app.ts "$ACL_NETWORK" $stub
