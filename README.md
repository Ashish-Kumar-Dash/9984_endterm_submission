# EF access layer (Inter IIT Tech Meet 15.0, Ethereum Foundation PS)

A private, user-controlled AI access layer between a local open-weight LLM and the user's own Ethereum wallet.
Design: `architecture_v2.md` (team doc). Decisions that amend it: [`docs/DECISIONS.md`](docs/DECISIONS.md).

## Layout

| Package | Owner | What |
|---|---|---|
| `packages/interfaces` | H1 | I1–I5 zod schemas, NormalisedDoc, RenderModel, PolicyInput, approval digest, llama.cpp grammars + lint, invariant registry |
| `packages/harness` | H1 (+AI2 channels) | signature-conformance harness: oracles G1–G12, ladder, stats, C4 kit, mutators, runner, replay, scheduler, triage |
| `packages/sanitizer`, `docnorm`, `candidates`, `reader`, `explainer`, `attackgen` | AI2 | see each README |
| `packages/planner` | AI1 | planner LLM + model runtime |
| `packages/resolver`, `policy`, `orchestrator`, `ui` | H2 | runtime, policy implementation, UI |
| `packages/builder`, `verifier`, `egress` | BC1 | signing path |
| `packages/assertions`, `signer` (with H2) | BC2 | scoped authority, assertions |

Generated: `docs/INVARIANTS.md` (from the registry). Samples from the mock A/B run: `docs/samples/`.

## Setup

```sh
nvm use            # Node 24 (CI also runs 26)
corepack enable    # or install pnpm 12 globally
pnpm install
pnpm check         # typecheck + all tests
pnpm fuzz-ci       # C4 property kit with 100k inputs
pnpm invariants:doc
```

TypeScript runs without a build step (Node type stripping, D-004): every package exports `./src/index.ts`; use
`as const` objects instead of `enum`, no parameter properties, `.ts` extensions on relative imports.
Windows: if `pnpm install` aborts with "thread '<unknown>' has overflowed its stack", set `RUST_MIN_STACK=67108864`.
