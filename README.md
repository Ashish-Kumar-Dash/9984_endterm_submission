# MP2: user-controlled AI access layer for Ethereum wallets

Inter IIT Tech Meet 15.0, Ethereum Foundation problem statement. The design is in [architecture_v2.md](architecture_v2.md).

## Quick start

Requires Node 24 LTS (pinned in `package.json` and `.nvmrc`; the document sandbox relies on Node 24 permission-model behaviour). pnpm is pinned in `package.json`; run it through corepack, so no global install is needed:

```bash
corepack pnpm install
```

```bash
corepack pnpm test
```

```bash
corepack pnpm typecheck
```

## Packages

| Package | Component | Owner | Status |
|---|---|---|---|
| `packages/interfaces` | zod schemas for the five interfaces (§6). I1 `SanitizedIntake` and I3 `QuarantinedExtraction` done, with JSON fixtures in `fixtures/` | H1 (I1/I3 by AI2) | I1, I3 ready |
| `packages/sanitizer` | [1a] text sanitiser (§5.2): normalise → secrets → paste quarantine → handles → value flags; plus log/egress redaction helpers | AI2 | ready |
| `packages/docnorm` | [1b] document normaliser (§5.2b): PDF / HTML / text → de-styled blocks with hidden reasons, parsed in a sandboxed child process; `NormalisedDoc` schema in `interfaces` | AI2 | ready |
| `packages/candidates` | [1c] candidate enumerator + post-rules P1–P6 (§5.2c, §5.5): `extractFromDocument()` returns an I3 with no LLM (T5 safe fallback) | AI2 | ready (LLM reader: week 3) |
| `packages/attackgen` | Adversarial cases, mutators and deterministic oracles for the chat (C1) and document (C2) channels, a feedback-guided fuzz loop and a resource-abuse suite (§11.4b). Campaigns: `corepack pnpm attack survey`, `corepack pnpm attack fuzz user 2500 42`, `corepack pnpm attack corpus out.jsonl` | AI2 | ~3,950 tests |
| `packages/lookalike` | The one address-poisoning look-alike rule (≥ 3 leading + ≥ 3 trailing hex, or ≥ 6 at one end): `isLookalike`, `findLookalike` (names the closest known address), `lookalikeMessage` for R15 (v2.1 M9). No dependencies; shared by [1c] and the resolver | AI2 (for H2's R15) | ready |
| `packages/devtui` | Throwaway terminal UI for testing by hand (not the product [U]): `corepack pnpm tui`, then `/help` and `/demo` | AI2 | dev tool |

Source files are TypeScript run directly (no build step). Invisible and look-alike characters in source are always
written as `\uXXXX` escapes, never as literal characters, so reviewers can see them.
