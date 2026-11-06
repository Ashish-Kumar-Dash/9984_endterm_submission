# MP2: user-controlled AI access layer for Ethereum wallets

Inter IIT Tech Meet 15.0, Ethereum Foundation problem statement. The design is in [architecture_v2.md](architecture_v2.md).

## Quick start

Requires Node 22.12+ (Node 24 tested). pnpm is pinned in `package.json`; run it through corepack, so no global install is needed:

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

Source files are TypeScript run directly (no build step). Invisible and look-alike characters in source are always
written as `\uXXXX` escapes, never as literal characters, so reviewers can see them.
