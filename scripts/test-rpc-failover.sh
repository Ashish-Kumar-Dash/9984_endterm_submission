#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
cd "$REPO_ROOT"

echo "=========================================================="
echo "Testing RpcBackendManager in isolated headless environment"
echo "(Simulating CI without Foundry / Anvil on PATH)"
echo "=========================================================="

# Create temporary bin with only node and pnpm (no anvil)
TMP_BIN="$(mktemp -d)"
trap 'rm -rf "$TMP_BIN"' EXIT

NODE_PATH="$(which node)"
PNPM_PATH="$(which pnpm)"

ln -sf "$NODE_PATH" "$TMP_BIN/node"
ln -sf "$PNPM_PATH" "$TMP_BIN/pnpm"

# Verify that anvil is absent in this sandbox environment
if PATH="$TMP_BIN:/usr/bin:/bin" which anvil >/dev/null 2>&1; then
  echo "WARNING: anvil was still found in /usr/bin or /bin"
else
  echo "Verified: 'anvil' binary is completely absent from PATH (matching CI ubuntu-latest)"
fi

echo ""
echo "Running vitest for packages/egress/test/rpcBackendManager.test.ts..."
PATH="$TMP_BIN:/usr/bin:/bin" pnpm vitest run packages/egress/test/rpcBackendManager.test.ts

echo ""
echo "Running vitest for packages/egress/test/internal-port.test.ts..."
PATH="$TMP_BIN:/usr/bin:/bin" pnpm vitest run packages/egress/test/internal-port.test.ts

echo ""
echo "=========================================================="
echo "SUCCESS: All egress tests passed in anvil-free environment!"
echo "=========================================================="
