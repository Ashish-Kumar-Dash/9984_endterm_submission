# Thin wrappers over the pnpm scripts (§15). On Windows without make, run the pnpm script directly.
.PHONY: install test typecheck fuzz-ci schemas up demo repro-small repro-full report

install:
	pnpm install --frozen-lockfile

typecheck:
	pnpm typecheck

test:
	pnpm test

fuzz-ci:
	pnpm fuzz-ci

schemas:
	pnpm schemas && pnpm invariants:doc

up demo repro-small repro-full report:
	@echo "$@: not wired yet (needs the Phase-1 walking skeleton). See docs/DECISIONS.md." && exit 1
