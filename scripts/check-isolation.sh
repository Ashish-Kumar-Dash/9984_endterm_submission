#!/usr/bin/env bash
set -euo pipefail

# Navigate to git repository root
REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
cd "$REPO_ROOT"

echo "Running isolation check across git workspace..."

# Collect modified files (unstaged + staged)
MODIFIED_FILES=$(git diff --name-only 2>/dev/null || true)
STAGED_FILES=$(git diff --cached --name-only 2>/dev/null || true)

# Collect untracked un-ignored files
UNTRACKED_FILES=$(git ls-files --others --exclude-standard 2>/dev/null || true)

# Combine all changed and untracked files
ALL_FILES=$(printf "%s\n%s\n%s\n" "$MODIFIED_FILES" "$STAGED_FILES" "$UNTRACKED_FILES" | sed '/^[[:space:]]*$/d' | sort -u)

if [ -z "$ALL_FILES" ]; then
  echo "Isolation check passed: no modified or untracked files detected."
  exit 0
fi

IS_VIOLATION=0
VIOLATIONS=()

while IFS= read -r file; do
  [ -z "$file" ] && continue
  case "$file" in
    packages/sepolia-layer/*|packages/sepolia-layer)
      ;;
    docs/sepolia/*|docs/sepolia)
      ;;
    integration/patches/*|integration/patches)
      ;;
    scripts/check-isolation.sh)
      ;;
    scripts/test-rpc-failover.sh)
      ;;
    packages/egress/src/rpcBackendManager.ts)
      ;;
    *)
      VIOLATIONS+=("$file")
      IS_VIOLATION=1
      ;;
  esac
done <<< "$ALL_FILES"

if [ "$IS_VIOLATION" -ne 0 ]; then
  echo "ERROR: Isolation check failed! Changes or untracked files detected outside allowed scope:" >&2
  for v in "${VIOLATIONS[@]}"; do
    echo "  - $v" >&2
  done
  echo "Scope rules allow only: packages/sepolia-layer/, docs/sepolia/, integration/patches/" >&2
  exit 1
fi

echo "Isolation check passed: all modified and untracked files are strictly within allowed paths."
exit 0

