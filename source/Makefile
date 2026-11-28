# Thin wrappers over the pnpm scripts (§15). On Windows without make, run the pnpm script directly.
#
# `corepack pnpm` uses the version pinned in package.json's `packageManager` field. `npx pnpm` would fetch
# whatever is newest instead, so the local toolchain could drift from CI's.
PNPM ?= corepack pnpm

.PHONY: install typecheck test fuzz-ci schemas up demo repro-small repro-full report

# --frozen-lockfile matches .github/workflows/ci.yml. Without it a local install silently rewrites
# pnpm-lock.yaml to match package.json, and the drift only surfaces when CI refuses the install.
install:
	$(PNPM) install --frozen-lockfile

typecheck:
	$(PNPM) typecheck

test:
	$(PNPM) test

fuzz-ci:
	$(PNPM) fuzz-ci

schemas:
	$(PNPM) schemas && $(PNPM) invariants:doc

# `up` starts no long-running stack: it runs the same one-shot stub demo as `demo` (pnpm demo), which needs Anvil
# already listening on 127.0.0.1:8545 (pnpm anvil). The app itself is started with pnpm app:server and pnpm app:ui.
up:
	@echo "Starting ACL Local Stack..."
	node --conditions=acl-test-build packages/orchestrator/src/runOrchestratedDemo.ts anvil --stub

demo:
	node --conditions=acl-test-build packages/orchestrator/src/runOrchestratedDemo.ts anvil --stub

repro-small:
	$(PNPM) repro-small

# Needs Foundry (forge). Same as the `repro-full` script in package.json.
repro-full:
	forge test && $(PNPM) test

# Regenerates docs/INVARIANTS.md from the rule registry (the same script as `pnpm invariants:doc`); it reads no audit log.
report:
	node packages/interfaces/scripts/invariants-doc.ts
	@echo "Audit & Invariants Report generated in docs/INVARIANTS.md"
