#!/usr/bin/env sh
# Fresh-laptop setup for Heimdall (macOS / Linux). Afterwards, `pnpm heimdall` is the only command needed.
# Installs Node 24 (into ~/.heimdall/node if no supported Node), pnpm 10.18.0, the workspace packages,
# Foundry, llama.cpp (Linux x64 build, or Homebrew on macOS), the default model (Qwen3-4B, 2.33 GB) and the
# web UI bundle. Safe to re-run: skips what is already there.
# Usage: sh scripts/setup.sh
set -eu
cd "$(dirname "$0")/.."

HEIMDALL_HOME="$HOME/.heimdall"
PATH_LINES=""

node_supported() {
  command -v node >/dev/null 2>&1 || return 1
  ver=$(node -v | sed 's/^v//'); maj=${ver%%.*}; rest=${ver#*.}; min=${rest%%.*}
  if [ "$maj" -ge 25 ]; then [ "$maj" -lt 27 ]; else [ "$maj" -eq 24 ] && [ "$min" -ge 15 ]; fi
}

# 1. Node 24
if ! node_supported; then
  case "$(uname -s):$(uname -m)" in
    Darwin:arm64) arch=darwin-arm64 ;;
    Darwin:x86_64) arch=darwin-x64 ;;
    Linux:x86_64) arch=linux-x64 ;;
    Linux:aarch64|Linux:arm64) arch=linux-arm64 ;;
    *) echo "  x Unsupported platform. Install Node 24 from https://nodejs.org and re-run." >&2; exit 1 ;;
  esac
  echo "  .. Installing Node.js 24 into $HEIMDALL_HOME/node..."
  mkdir -p "$HEIMDALL_HOME/node"
  curl -fsSL "https://nodejs.org/dist/v24.15.0/node-v24.15.0-$arch.tar.gz" | tar -xz -C "$HEIMDALL_HOME/node" --strip-components=1
  export PATH="$HEIMDALL_HOME/node/bin:$PATH"
  PATH_LINES="$HEIMDALL_HOME/node/bin"
fi
echo "  ok Node.js $(node -v)"

# 2. `pnpm` on PATH (corepack shim; falls back to a user-owned folder when Node's folder needs root)
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
if ! command -v pnpm >/dev/null 2>&1; then
  if ! corepack enable 2>/dev/null; then
    mkdir -p "$HEIMDALL_HOME/bin"
    corepack enable --install-directory "$HEIMDALL_HOME/bin"
    export PATH="$HEIMDALL_HOME/bin:$PATH"
    PATH_LINES="$PATH_LINES $HEIMDALL_HOME/bin"
  fi
fi
echo "  ok pnpm $(pnpm --version)"

# Make new terminals see what was installed above (a fresh Mac has no ~/.zshrc yet)
if [ -n "$PATH_LINES" ] && [ "$(uname -s)" = Darwin ]; then touch "$HOME/.zshrc"; fi
for dir in $PATH_LINES; do
  for rc in "$HOME/.zshrc" "$HOME/.bashrc" "$HOME/.profile"; do
    if [ -f "$rc" ] && ! grep -qF "$dir" "$rc"; then printf '\nexport PATH="%s:$PATH"\n' "$dir" >> "$rc"; fi
  done
done

# 3. Workspace packages
echo "  .. Installing workspace packages (pnpm install)..."
pnpm install --frozen-lockfile

# 4. Foundry, llama.cpp, model, web UI (same installers `pnpm heimdall` uses)
node scripts/setup-deps.ts
