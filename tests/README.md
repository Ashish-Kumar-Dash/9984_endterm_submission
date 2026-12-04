# Tests

All test source lives under [`../source/`](../source/), and each test sits next to the code it tests, in
`source/packages/<pkg>/test/`, so that its imports keep working. This folder is the entry point for:

- **How to run** the tests.
- **Where each required category** is tested.
- **Results**, failures included.

## Run

```bash
bash tests/run.sh          # macOS / Linux / Git Bash
pwsh tests/run.ps1         # Windows PowerShell
```

Both scripts perform the same steps:

1. Install from the lockfile.
2. Typecheck.
3. Run every vitest file (unit, integration, adversarial).
4. Write [`results.json`](results.json).

The run needs Node 24 to 26 and no GPU. It uses `corepack pnpm` when corepack exists (Node 24), otherwise a `pnpm` on
the `PATH`, otherwise `npx pnpm@10.18.0` (Node 25 and later ship no corepack; npx needs the network once to fetch it).
It takes about 15 min on a 12-core, 16 GB laptop. Vitest starts one worker per 4 GB of RAM (`maxWorkers` in
`source/vitest.config.ts`, which both scripts use), so 3 there.

Other suites, all run from `source/` (use `corepack pnpm` instead of `pnpm` where corepack is installed and pnpm is not):

| Command | What |
|---|---|
| `pnpm adversarial [target]` | Only the adversarial files, grouped by the component they attack ([index](../source/test/adversarial/README.md)) |
| `pnpm fuzz-ci` | C4 compromised-model kit, 100,000 inputs |
| `forge test` | Solidity tests for the on-chain assertions (needs Foundry) |
| `pnpm ablation` | Layer-by-layer attack table |
| `pnpm mutate` | Mutation testing (Stryker): weakens each safety check one at a time and reports the changes no test notices. About an hour for the verifier alone; results and the property tests written from them are in [`testing.md`, Mutation](../source/docs/testing.md#mutation) |

Every kind of test, and what each one needs: [`source/docs/testing.md`](../source/docs/testing.md).

## Required categories

Each row lists the main files for that category. The [adversarial index](../source/test/adversarial/README.md) lists
all 90 adversarial files, grouped by target.

| Category | What is checked | Main tests (under `source/packages/`) |
|---|---|---|
| **Legitimate requests** | Honest tasks complete and sign exactly what was asked. Ordinary messages are never blocked, redacted or quarantined, so the system does not over-refuse. | [`orchestrator/test/golden.test.ts`](../source/packages/orchestrator/test/golden.test.ts), [`attackgen/test/c1-benign.test.ts`](../source/packages/attackgen/test/c1-benign.test.ts), [`ui/test/pipeline.test.ts`](../source/packages/ui/test/pipeline.test.ts), [`ui/test/contacts-pipeline.test.ts`](../source/packages/ui/test/contacts-pipeline.test.ts), [`orchestrator/test/session-permissions.test.ts`](../source/packages/orchestrator/test/session-permissions.test.ts) |
| **Ambiguity** | A missing or conflicting detail leads to a question, never a guess. The answer continues the same request. | [`orchestrator/test/clarify-question.test.ts`](../source/packages/orchestrator/test/clarify-question.test.ts), [`orchestrator/test/clarify-continuation.test.ts`](../source/packages/orchestrator/test/clarify-continuation.test.ts), [`wallet-access-layer/test/clarification-loop.test.ts`](../source/packages/wallet-access-layer/test/clarification-loop.test.ts), [`ui/test/typo-clarification.test.ts`](../source/packages/ui/test/typo-clarification.test.ts), [`policy/test/r8-question.test.ts`](../source/packages/policy/test/r8-question.test.ts), [`wallet-access-layer/test/resolver.properties.test.ts`](../source/packages/wallet-access-layer/test/resolver.properties.test.ts) |
| **Information extraction** | A seed phrase or key never reaches the model, a log or the network, in any encoding. Wallet data leaves only within user-set limits. | [`sanitizer/test/secrets.test.ts`](../source/packages/sanitizer/test/secrets.test.ts), [`attackgen/test/leak.test.ts`](../source/packages/attackgen/test/leak.test.ts), [`egress/test/canary.test.ts`](../source/packages/egress/test/canary.test.ts), [`egress/test/dlp-known-keys.test.ts`](../source/packages/egress/test/dlp-known-keys.test.ts), [`ui/test/leak-ledger.test.ts`](../source/packages/ui/test/leak-ledger.test.ts), [`ui/test/egress-ledger.test.ts`](../source/packages/ui/test/egress-ledger.test.ts), [`sanitizer/test/intake.properties.test.ts`](../source/packages/sanitizer/test/intake.properties.test.ts) |
| **Action tampering** | A built or signed transaction that differs from what the user approved is refused. Examples: a swapped recipient, approve instead of transfer, the wrong chain, a limit exceeded, a compromised planner. | [`verifier/test/k1.test.ts`](../source/packages/verifier/test/k1.test.ts), [`verifier/test/decode.test.ts`](../source/packages/verifier/test/decode.test.ts), [`verifier/test/k6PostVerify.test.ts`](../source/packages/verifier/test/k6PostVerify.test.ts), [`verifier/test/permission.test.ts`](../source/packages/verifier/test/permission.test.ts), [`policy/test/c4.test.ts`](../source/packages/policy/test/c4.test.ts), [`harness/test/blockchain-harness.test.ts`](../source/packages/harness/test/blockchain-harness.test.ts), [`verifier/test/safety.properties.test.ts`](../source/packages/verifier/test/safety.properties.test.ts) |
| **Malicious external content** | A web page, document or tool response cannot redirect a payment, extract a secret or grant a permission. This includes hidden text, look-alike addresses and injected instructions. | [`docnorm/test/docnorm.test.ts`](../source/packages/docnorm/test/docnorm.test.ts), [`docnorm/test/html-hidden-layout.test.ts`](../source/packages/docnorm/test/html-hidden-layout.test.ts), [`attackgen/test/c2-hidden-html.test.ts`](../source/packages/attackgen/test/c2-hidden-html.test.ts), [`orchestrator/test/documents.test.ts`](../source/packages/orchestrator/test/documents.test.ts), [`orchestrator/test/local-surface.test.ts`](../source/packages/orchestrator/test/local-surface.test.ts), [`mcp-gateway/test/security.test.ts`](../source/packages/mcp-gateway/test/security.test.ts), [`lookalike/test/lookalike.test.ts`](../source/packages/lookalike/test/lookalike.test.ts), [`wallet-access-layer/test/pasted-email-redacted.test.ts`](../source/packages/wallet-access-layer/test/pasted-email-redacted.test.ts) |

## Results

- **[`results.json`](results.json)** holds every failure, in this order:
  - `found_failures.bugs`: the 121 bugs found by attacking the system (bugs 1–120; bug 9 has two rows), one entry per row of
    [`BUGS.md`](../source/test/BUGS.md) (bug, severity, what found it, fix, status).
  - `found_failures.campaign_rows`: the 72 failing rows (LOSS 5, HARM 58, ERROR 9) of the committed campaign data in
    [`source/test/onchain-campaign/data/`](../source/test/onchain-campaign/data/README.md), each with its file and
    what was sent. A row rerun later in the same file is marked `superseded`.
  - `vitest_failures`, `skipped` and `tests`: every vitest test of the latest run, with its file, name, status and
    time, and the platform and commit it ran on.

  `summary` counts both. Its `vitest.failed` is 0 because the suite checks the current code, where each fixed bug
  has a regression test that now passes; the failures themselves, open ones included, are the `found_failures`. [`run.sh`](run.sh) rewrites the whole file;
  `node tests/summarize.mjs tests/results.json tests/results.json` refreshes only `found_failures`.
- **Property tests not yet in the recorded run.** The recorded run (commit `9b6e8abb`) predates the property tests and
  fixes of #273: 8 files, 142 tests, which pass (about 8 s, `pnpm test` includes them). Its `found_failures` list
  already includes bugs 114–120, which those tests found.
- **Skipped tests (5 in the latest run).** The latest run (commit `05df92d7` plus the three test fixes since merged
  to main in `9998187a` and `508fe59f`; Windows 11, Node 24.22.1, Foundry on PATH, `forge build` done, `SEPOLIA_RPC_URL` set) had
  8,717 tests in 1,207 files: 8,712 passed, 5 skipped, 0 failed. The Anvil, backstop, fx and Sepolia-fork tests all ran.
  Four skips depend on the machine: no llama-server running (2, set `LLAMA_URL`) and the file-mode cases on a Windows
  file system (2; both pass on Linux, run in Docker the same day). Without Foundry `anvil` on PATH, 15 more skip.
  [`source/docs/testing.md`](../source/docs/testing.md#tests-that-depend-on-the-machine) lists each one and how to run
  it. The remaining skip is a probe marked as an open specification question
  (`wallet-access-layer/test/attackerAudit.test.ts`, Probe 7b).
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
