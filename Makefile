# Thin wrappers over the pnpm scripts (§15). On Windows without make, run the pnpm script directly.
PNPM ?= npx pnpm --config.engine-strict=false

.PHONY: install typecheck test fuzz-ci schemas up demo repro-small repro-full report

install:
	$(PNPM) install --no-engine-strict

typecheck:
	$(PNPM) typecheck

test:
	$(PNPM) test

fuzz-ci:
	$(PNPM) fuzz-ci

schemas:
	$(PNPM) schemas && $(PNPM) invariants:doc

up:
	@echo "Starting ACL Local Stack..."
	node --conditions=acl-test-build packages/orchestrator/src/runOrchestratedDemo.ts anvil --stub

demo:
	node --conditions=acl-test-build packages/orchestrator/src/runOrchestratedDemo.ts anvil --stub

repro-small:
	npx vitest run packages/harness/test/blockchain-harness.test.ts packages/policy/test/policy.test.ts

repro-full:
	forge test && $(PNPM) test

report:
	node packages/interfaces/scripts/invariants-doc.ts
	@echo "Audit & Invariants Report generated in docs/INVARIANTS.md"
