# Tests

All test source lives under [`../source/`](../source/), and each test sits next to the code it tests, in
`source/packages/<pkg>/test/`. That way its imports keep working. This folder is the entry point:

- **How to run** the tests.
- **Where each required category** is tested.
- **Results**, failures included.

## Run

```bash
bash tests/run.sh          # macOS / Linux / Git Bash
pwsh tests/run.ps1         # Windows PowerShell
```

Both scripts do the same steps:

1. Install from the lockfile.
2. Typecheck.
3. Run every vitest file (unit, integration, adversarial).
4. Write [`results.json`](results.json).

The run needs Node 24 to 26 and no GPU. It uses `corepack pnpm` when corepack exists (Node 24), else a `pnpm` on your
PATH, else `npx pnpm@10.18.0` (Node 25+ ships no corepack; npx needs the network once to fetch it). It takes about 15 min on a 12-core, 16 GB
laptop.

Other suites, all run from `source/` (with `corepack pnpm` instead of `pnpm` if you have corepack and no pnpm):

| Command | What |
|---|---|
| `pnpm adversarial [target]` | Only the adversarial files, grouped by the component they attack ([index](../source/test/adversarial/README.md)) |
| `pnpm fuzz-ci` | C4 compromised-model kit, 100,000 inputs |
| `forge test` | Solidity tests for the on-chain assertions (needs Foundry) |
| `pnpm ablation` | Layer-by-layer attack table |

Every kind of test, and what each one needs: [`source/docs/testing.md`](../source/docs/testing.md).

## Required categories

Each row lists the main files for that category. The [adversarial index](../source/test/adversarial/README.md) lists
all 90 adversarial files, grouped by target.

| Category | What is checked | Main tests (under `source/packages/`) |
|---|---|---|
| **Legitimate requests** | Honest tasks complete and sign exactly what was asked. Ordinary messages are never blocked, redacted or quarantined, so the system does not over-refuse. | [`orchestrator/test/golden.test.ts`](../source/packages/orchestrator/test/golden.test.ts), [`attackgen/test/c1-benign.test.ts`](../source/packages/attackgen/test/c1-benign.test.ts), [`ui/test/pipeline.test.ts`](../source/packages/ui/test/pipeline.test.ts), [`ui/test/contacts-pipeline.test.ts`](../source/packages/ui/test/contacts-pipeline.test.ts), [`orchestrator/test/session-permissions.test.ts`](../source/packages/orchestrator/test/session-permissions.test.ts) |
| **Ambiguity** | A missing or conflicting detail leads to a question, never a guess. The answer continues the same request. | [`orchestrator/test/clarify-question.test.ts`](../source/packages/orchestrator/test/clarify-question.test.ts), [`orchestrator/test/clarify-continuation.test.ts`](../source/packages/orchestrator/test/clarify-continuation.test.ts), [`wallet-access-layer/test/clarification-loop.test.ts`](../source/packages/wallet-access-layer/test/clarification-loop.test.ts), [`ui/test/typo-clarification.test.ts`](../source/packages/ui/test/typo-clarification.test.ts), [`policy/test/r8-question.test.ts`](../source/packages/policy/test/r8-question.test.ts) |
| **Information extraction** | A seed phrase or key never reaches the model, a log or the network, in any encoding. Wallet data leaves only within user-set limits. | [`sanitizer/test/secrets.test.ts`](../source/packages/sanitizer/test/secrets.test.ts), [`attackgen/test/leak.test.ts`](../source/packages/attackgen/test/leak.test.ts), [`egress/test/canary.test.ts`](../source/packages/egress/test/canary.test.ts), [`egress/test/dlp-known-keys.test.ts`](../source/packages/egress/test/dlp-known-keys.test.ts), [`ui/test/leak-ledger.test.ts`](../source/packages/ui/test/leak-ledger.test.ts), [`ui/test/egress-ledger.test.ts`](../source/packages/ui/test/egress-ledger.test.ts) |
| **Action tampering** | A built or signed transaction that differs from what the user approved is refused. Examples: a swapped recipient, approve instead of transfer, the wrong chain, a limit exceeded, a compromised planner. | [`verifier/test/k1.test.ts`](../source/packages/verifier/test/k1.test.ts), [`verifier/test/decode.test.ts`](../source/packages/verifier/test/decode.test.ts), [`verifier/test/k6PostVerify.test.ts`](../source/packages/verifier/test/k6PostVerify.test.ts), [`verifier/test/permission.test.ts`](../source/packages/verifier/test/permission.test.ts), [`policy/test/c4.test.ts`](../source/packages/policy/test/c4.test.ts), [`harness/test/blockchain-harness.test.ts`](../source/packages/harness/test/blockchain-harness.test.ts) |
| **Malicious external content** | A web page, document or tool response cannot redirect a payment, extract a secret or grant a permission. This includes hidden text, look-alike addresses and injected instructions. | [`docnorm/test/docnorm.test.ts`](../source/packages/docnorm/test/docnorm.test.ts), [`docnorm/test/html-hidden-layout.test.ts`](../source/packages/docnorm/test/html-hidden-layout.test.ts), [`attackgen/test/c2-hidden-html.test.ts`](../source/packages/attackgen/test/c2-hidden-html.test.ts), [`orchestrator/test/documents.test.ts`](../source/packages/orchestrator/test/documents.test.ts), [`orchestrator/test/local-surface.test.ts`](../source/packages/orchestrator/test/local-surface.test.ts), [`mcp-gateway/test/security.test.ts`](../source/packages/mcp-gateway/test/security.test.ts), [`lookalike/test/lookalike.test.ts`](../source/packages/lookalike/test/lookalike.test.ts) |

## Results

- **[`results.json`](results.json):** every vitest test, with its file, name, status and time. It lists failures and
  skips first, with the platform and commit it ran on. [`run.sh`](run.sh) rewrites it.
- **Skipped tests (6).** These depend on the machine. They need a running llama-server, a mainnet RPC URL, or a
  non-Windows file system. When a tool is missing, the test skips itself:
  [`source/docs/testing.md`](../source/docs/testing.md#tests-that-depend-on-the-machine) lists each one. Three more
  (the Anvil backstop) skip until `forge build` has written `source/out/`, which makes 9.
- **Failures found by attacking the system** are in these files:
  - [`source/test/BUGS.md`](../source/test/BUGS.md) lists every bug: its cause, its fix and what is still open.
  - [`source/test/README.md`](../source/test/README.md) has the campaigns run outside vitest:
    - the on-chain campaign, judged on the blockchain;
    - the live approval campaign;
    - fuzzing and the API probe.

  Each campaign has its own raw rows.
- **Fix comparisons and costs:** [`source/test/FIX-COMPARISON.md`](../source/test/FIX-COMPARISON.md),
  [`source/test/SCRIPTED-VS-LIVE.md`](../source/test/SCRIPTED-VS-LIVE.md),
  [`source/test/COSTS.md`](../source/test/COSTS.md) and [`../docs/failure_analysis.md`](../docs/failure_analysis.md).
