#!/usr/bin/env sh
# Heimdall one-line macOS / Linux installer.
# The repository is private: run this as a collaborator signed in to GitHub (see README.md).
# Usage: gh api -H "Accept: application/vnd.github.raw" repos/Ashish-Kumar-Dash/9984_endterm_submission/contents/source/installer/install.sh | sh
set -eu

HEIMDALL_HOME="${HOME}/.heimdall"
APP_ROOT="${HEIMDALL_HOME}/app"
BIN_DIR="${HEIMDALL_HOME}/bin"
REPO_URL="${HEIMDALL_REPO_URL:-https://github.com/Ashish-Kumar-Dash/9984_endterm_submission.git}"
BRANCH="${HEIMDALL_REPO_BRANCH:-main}"

info() { printf '  • %s\n' "$1"; }
ok()   { printf '  ✓ %s\n' "$1"; }
err()  { printf '  ✗ %s\n' "$1" >&2; }

printf '\n  Heimdall Installer\n'
printf '  Installing runtime and interactive CLI...\n\n'

mkdir -p "$HEIMDALL_HOME" "$BIN_DIR"

node_supported() {
  command -v node >/dev/null 2>&1 || return 1
  ver=$(node -v | sed 's/^v//')
  maj=$(printf '%s' "$ver" | cut -d. -f1)
  min=$(printf '%s' "$ver" | cut -d. -f2)
  if [ "$maj" -ge 25 ] 2>/dev/null; then
    [ "$maj" -lt 27 ]
  elif [ "$maj" -eq 24 ] 2>/dev/null; then
    [ "$min" -ge 15 ]
  else
    return 1
  fi
}

if ! node_supported; then
  info "Installing Node.js 24..."
  os=$(uname -s)
  arch=$(uname -m)
  node_arch=""
  case "${os}:${arch}" in
    Darwin:arm64) node_arch="darwin-arm64" ;;
    Darwin:x86_64) node_arch="darwin-x64" ;;
    Linux:x86_64) node_arch="linux-x64" ;;
    Linux:aarch64|Linux:arm64) node_arch="linux-arm64" ;;
    *) err "Unsupported platform ${os}/${arch}. Install Node 24 from https://nodejs.org"; exit 1 ;;
  esac
  NODE_VER="v24.15.0"
  NODE_DIR="${HEIMDALL_HOME}/node"
  mkdir -p "$NODE_DIR"
  curl -fsSL "https://nodejs.org/dist/${NODE_VER}/node-${NODE_VER}-${node_arch}.tar.gz" \
    | tar -xz -C "$NODE_DIR" --strip-components=1
  export PATH="${NODE_DIR}/bin:${PATH}"
fi
ok "Node.js $(node -v)"

export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
corepack enable >/dev/null 2>&1 || true
corepack prepare pnpm@10.18.0 --activate >/dev/null 2>&1 || npm install -g pnpm@10.18.0

if ! command -v git >/dev/null 2>&1; then
  err "git is required. Please install git and re-run."
  exit 1
fi

no_access() {
  err "Cannot read ${REPO_URL}."
  err "The repository is private. Accept your collaborator invite, then sign in:"
  err "  gh auth login && gh auth setup-git"
  err "or use SSH: HEIMDALL_REPO_URL=git@github.com:Ashish-Kumar-Dash/9984_endterm_submission.git"
  exit 1
}

if [ -d "${APP_ROOT}/.git" ]; then
  REPO_URL=$(git -C "$APP_ROOT" remote get-url origin)
fi
info "Checking access to ${REPO_URL}..."
git ls-remote --heads "$REPO_URL" "$BRANCH" >/dev/null 2>&1 || no_access

if [ -d "${APP_ROOT}/.git" ]; then
  info "Updating Heimdall..."
  git -C "$APP_ROOT" fetch origin "$BRANCH" --depth 1
  git -C "$APP_ROOT" reset --hard "origin/${BRANCH}"
else
  rm -rf "$APP_ROOT"
  info "Downloading Heimdall..."
  git clone --depth 1 --branch "$BRANCH" "$REPO_URL" "$APP_ROOT"
fi

WORK_DIR="$APP_ROOT"
if [ ! -f "${WORK_DIR}/package.json" ]; then
  for sub in "${APP_ROOT}"/*; do
    if [ -f "${sub}/package.json" ]; then
      WORK_DIR="$sub"
      break
    fi
  done
fi

(
  cd "$WORK_DIR"
  info "Installing dependencies..."
  corepack pnpm install --frozen-lockfile || pnpm install --frozen-lockfile
  info "Building web interface..."
  corepack pnpm run build:ui || pnpm run build:ui
)

cat > "${BIN_DIR}/heimdall" <<EOF
#!/usr/bin/env sh
cd "${WORK_DIR}" && exec corepack pnpm run heimdall "\$@"
EOF
chmod +x "${BIN_DIR}/heimdall"

for rc in "${HOME}/.zshrc" "${HOME}/.bashrc" "${HOME}/.profile"; do
  if [ -f "$rc" ] && ! grep -q '\.heimdall/bin' "$rc" 2>/dev/null; then
    printf '\nexport PATH="%s:$PATH"\n' "$BIN_DIR" >> "$rc"
  fi
done
export PATH="${BIN_DIR}:${PATH}"

ok "Installed 'heimdall' CLI"
printf '\n'
info "Launching Heimdall..."
printf '\n'

cd "$WORK_DIR"
if [ -e /dev/tty ]; then
  exec corepack pnpm run heimdall </dev/tty
else
  exec corepack pnpm run heimdall
fi
