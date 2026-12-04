# Testing

How the tests are organised, how to run each kind, what they need, and how to add one. For what the results show
(attack tables, the on-chain campaign), see [`security.md`](security.md). For every bug the tests found, see
[`test/BUGS.md`](../test/BUGS.md). To re-run the reported results and see which cannot be re-run, see
[`reproducing.md`](reproducing.md).

## Quick reference

Run everything from `source/` (the project root).

| Command | Runs | Needs |
|---|---|---|
| `pnpm test` | Every vitest file (unit, integration, adversarial) | Node, `pnpm install` |
| `pnpm typecheck` | `tsc -p tsconfig.json` over the workspace, then `tsc -p packages/ui/tsconfig.app.json` (the UI app) | — |
| `pnpm check` | `typecheck`, then `test` | — |
| `pnpm test:watch` | vitest in watch mode | — |
| `pnpm test:coverage` | `pnpm test` with v8 coverage of `packages/*/src`; summary in the terminal, report in `coverage/` (see [Coverage](#coverage)) | — |
| `pnpm mutate` | Stryker mutation testing (`stryker.config.json`) of the verifier, the sanitizer and `resolver.ts`'s amount, period and look-alike checks; report in `coverage/mutation/` (see [Mutation](#mutation)) | — |
| `pnpm vitest run <path or name filter>` | A subset, e.g. `pnpm vitest run packages/policy` | — |
| `pnpm adversarial [target …]` | Only the adversarial files, grouped by target (see below) | — |
| `pnpm fuzz-ci` | C4 compromised-model kit with 100,000 inputs (`vitest --mode fuzz`) | — |
| `pnpm test:canary` | Secret-leak canaries across encodings; compares its report with the committed `results/canary_tests.{json,md}` (#155) | — |
| `pnpm repro-small` | `packages/harness/test/blockchain-harness.test.ts` and `packages/policy/test/policy.test.ts` | — |
| `pnpm repro-full` | `forge test`, then `vitest run` | Foundry |
| `forge test` | The Solidity tests in `packages/assertions/test` (`foundry.toml`): 12 test functions in `OutcomeAssertions.t.sol`, 7 gas measurements in `OutcomeAssertionsGas.t.sol`, 19 fuzz tests (5,000 runs each) in `OutcomeAssertionsFuzz.t.sol`, 1 invariant (512 runs × 64 calls) in `OutcomeAssertionsInvariant.t.sol` | Foundry |
| `pnpm ablation` | Layer-by-layer attack table → `results/ablation.{md,json}`; with `--snapshot` also the committed `docs/samples/ablation.md` | — |
| `pnpm ablation:exhaustive`, `pnpm ablation:exhaustive-batch` | The exhaustive adversary on the 38 cases and on batches → `results/ablation-exhaustive*.{md,json}` (see [Campaigns](#campaigns-outside-vitest)) | — |
| `pnpm repro` | One-command failure reproduction, offline: the ablation with its time cost per design, both exhaustive sweeps, bugs 45 and 58 (open in part) and fixed bug 111 (a regression check, fast-check seed `1270267317`) replayed with fixed inputs and seeds → `results/repro.{md,json}`. `--quick` skips the sweeps. Exits 1 only on a regression (harm or a run that threw under the full design, harm or errors in a sweep, or bug 111 back); prints a warning when an open bug no longer reproduces; a known open bug does not fail it | — |
| `pnpm run doctor` | `scripts/doctor.ts`: what this machine has for each way of running the app, and what is missing. Not `pnpm doctor`, which is pnpm's own built-in command | — |

`results/*` is gitignored except `results/canary_tests.*` and `results/linkability.*`, which are committed reports
(#155). A test run never writes into the repo: the canary test compares its report with the committed one and fails
if they differ. After an intended change, rewrite them with
`pnpm vitest run packages/egress/test/canary.test.ts -u` and commit the result.

## Where tests live

- **Unit and integration tests** sit next to their code, in `packages/<pkg>/test/**/*.test.ts`. The root
  [`vitest.config.ts`](../vitest.config.ts) also picks up `test/adversarial/**/*.test.ts` and `experiments/**/*.test.ts`.
- **Config:** Node environment, a 60 s per-test timeout (D-018: heavy property tests on a loaded laptop),
  `--max-old-space-size=4096`, and (#154) one worker per 4 GB of RAM, at most one per core minus one
  (`maxWorkers` in `vitest.config.ts`). With a worker per core, a 16 GB laptop swapped and 2 s tests hit the timeout; with
  one per 2 GB (7 workers there) the document sandbox hit its 10 s parse limit and the exit-kit CLI tests timed out.
  The slowest suites (C4 mutants, the audit CLI, ablation) carry their own longer timeouts as hang guards, not speed checks. Path aliases point `@acl/interfaces`, `@acl/policy`, `@acl/lookalike`, `@acl/sanitizer`,
  `@acl/config` and `@acl/harness` at their `src/index.ts`, so no build step is needed.
- **Largest suites** by file count: `ui` 48, `wallet-access-layer` 38, `orchestrator` 37, `sanitizer` 29, `egress` 21,
  `attackgen` 15, `harness` 12 (`*.test.ts` under each package's `test/`, counted on `65afe948`).
- **Fixtures:** `schemas/examples/` holds schema-valid I1–I5 examples. Each package keeps its own fixtures, e.g.
  `packages/orchestrator/fixtures/c7/` (browser-attack pages) and `packages/builder/fixtures/delegation-framework-v1.3.0.json`.

## Tests that depend on the machine

Some tests skip themselves when a tool is missing.

| Test | Condition | When missing |
|---|---|---|
| `builder/test/permission-anvil`, `orchestrator/test/{golden,simulate,session-permissions-anvil}`, `signer/test/signer`, `experiments/sepolia-layer/test/deployments` | `anvil --version` succeeds | skipped |
| `orchestrator/test/anvil-backstop` | `anvil`, and `forge build` has written `out/TestBatchExecutor.sol/TestBatchExecutor.json` | skipped |
| `orchestrator/test/local-surface` (llama-server part) | `LLAMA_URL` set in the shell, e.g. `http://127.0.0.1:8080` (tests do not read `.env`) | skipped |
| `wallet-access-layer/test/fx` (live part) | `SEPOLIA_RPC_URL` or `MAINNET_RPC_URL` set in the shell (tests do not read `.env`) | skipped |
| `settings/test/first-run`, `ui/test/contacts` (file-mode cases) | not Windows | skipped on Windows |
| `builder/test/permission-fork` | `anvil`, and `SEPOLIA_RPC_URL` set in the shell: forks Sepolia locally (`--chain-id 31337`), checks the fixture bytecode against the deployed Delegation Framework and runs grant / use / revoke with Circle's Sepolia USDC | skipped |

For a full green run, install Foundry, put `~/.foundry/bin` on the PATH of the shell that runs the tests (without it all the
Anvil tests skip) and run `forge build` once. The public node `https://ethereum-sepolia-rpc.publicnode.com` works for
`SEPOLIA_RPC_URL`, but it sometimes closes the connection: Anvil then exits and `permission-fork` fails after its 60 s wait
(2 of 5 runs here). Rerun it. The two file-mode cases run on Linux, e.g. in Docker from `source/`:

```bash
docker run --rm -v "$PWD:/src:ro" node:24-trixie-slim bash -c 'mkdir /app && cd /src && tar --exclude=./node_modules --exclude="./packages/*/node_modules" --exclude="./experiments/*/node_modules" --exclude=./out -cf - . | tar -xf - -C /app && cd /app && corepack pnpm install --frozen-lockfile --ignore-scripts && node node_modules/vitest/vitest.mjs run packages/settings/test/first-run.test.ts packages/ui/test/contacts.test.ts'
``` Without Foundry `cast`, K1's second decoder is the
in-process ethers v6 decoder (`k1_decoder: 'ethers_fallback'` in the bundle), so `verifier/test/batch.test.ts` and the
other K1 tests still run and pass.

**Tests that used to fail under load** and the PR that fixed each. All of them pass in a run
with those PRs merged (idle machine; the heavy-load case was not re-run):

| Test | Failure under load | Fixed by |
|---|---|---|
| `attackgen/test/dos.test.ts` ("a PDF with 20k text runs on one page") | Fixed 30 s wall-time bound, which also failed on an idle machine | #153: the budget is the sandbox's own start-up bound plus its parse bound |
| `harness/test/c4/c4.test.ts` (mutation tests), `orchestrator/test/audit.test.ts` (CLI verify), `ablation/test/ablation.test.ts` | 60 s and 120 s timeouts | #154: workers bounded by memory, per-suite hang guards |
| `egress/test/provider-refusal.test.ts` | `r.body.error` undefined (a slow loopback reply triggered failover) | #152 |
| `orchestrator/test/golden.test.ts` (R14 hidden amount) | `CLARIFYING` instead of `DENIED` | #151: the test no longer depends on sandbox timing |

## Files that tests keep in sync

These tests fail when a generated or hand-maintained file drifts from the code:

| File | Checked by | Regenerate with |
|---|---|---|
| `docs/INVARIANTS.md` | `packages/interfaces/test/h1-invariants.test.ts`, CI | `pnpm invariants:doc` |
| `schemas/*.schema.json` | CI (`git diff --exit-code` after `pnpm schemas`) | `pnpm schemas` |
| `test/adversarial/README.md` | `test/adversarial/manifest.test.ts` | `node test/adversarial/run.ts --markdown > test/adversarial/README.md` |
| Mermaid diagram in `packages/orchestrator/README.md` | `packages/orchestrator/test/diagram.test.ts` (must equal `EDGES`) | edit by hand |

## CI

`.github/workflows/` (at the repository root, one level above `source/`):

| Workflow | Trigger | Steps |
|---|---|---|
| `ci.yml` | every push and PR | Node 24: `pnpm install --frozen-lockfile`, `pnpm typecheck` (the packages and the UI app, `packages/ui/tsconfig.app.json`), `pnpm test`, generated-files check. Separate job: `pnpm fuzz-ci` on Node 24 |
| `golden.yml` | every push to `main`; PRs touching `packages/`, `config/`, `foundry.toml` or the lockfile | With Foundry: `forge test` (the `OutcomeAssertions` contract tests, which also build `out/`), then `pnpm vitest run packages/orchestrator/test/golden packages/orchestrator/test/anvil-backstop.test.ts packages/signer` (vitest treats the path as a filter, so it runs `golden.test.ts`) |
| `sqlcipher.yml` | changes under `orchestrator` | `pnpm vitest run packages/orchestrator/test/audit` on an OS matrix |

## Property tests and fuzzing

- **C4 kit** (`packages/harness/test/c4/c4.test.ts`): random schema-valid `PolicyInput`s are checked against the
  reference policy, and every deliberately broken policy mutant must be caught. A normal run uses 3,000 inputs;
  `pnpm fuzz-ci` uses 100,000.
- **Safety properties** (fast-check, #265 and #273): `safety.properties.test.ts` in `verifier`, `sanitizer`, `builder`,
  `lookalike` and `wallet-access-layer`, plus `verifier/test/properties.test.ts`,
  `sanitizer/test/intake.properties.test.ts` and `wallet-access-layer/test/resolver.properties.test.ts` (142 tests in
  8 files, about 8 s, part of `pnpm test`). They state what a check must do for every input of a
  shape (a transfer to any other contract is refused; a key split over turns in any piece sizes is blocked; a typed
  amount that differs from an invoice's in any unit asks) and run it on generated inputs. They were written for the
  checks mutation testing showed no test would miss ([Mutation](#mutation)) and found bugs #114–#120.
- **attackgen** (`pnpm attack …`): generated chat and document attacks judged by deterministic oracles, plus a guided fuzzer:

  ```bash
  pnpm attack survey              # every generated case once, grouped report of violations
  pnpm attack fuzz user 2000 42   # chat channel: iterations, seed
  pnpm attack fuzz doc 300 42     # document channel
  ```

  The suite builds about 1,800 DOM documents. If a run runs out of memory, set `NODE_OPTIONS=--max-old-space-size=4096`.
- Results of earlier sweeps: [`test/fuzz/README.md`](../test/fuzz/README.md).
- **Foundry** (`forge test`): `OutcomeAssertionsFuzz.t.sol` fuzzes every revert of `OutcomeAssertions` (recipient and
  user deltas, the ETH gas window, allowance bounds, a fee-on-transfer token, pre-state misuse, a caller that is not the
  user, self-transfers, a code-hash change) and checks the exact error and arguments. `OutcomeAssertionsInvariant.t.sol`
  runs random pre / transfer / approve / post sequences by 3 users over 3 specs against a reference model: a post passes
  exactly when the deltas match, and one key's pre-state never affects another's. Pre and post run inside one call
  (`Batcher`), because Foundry clears transient storage between calls made directly from a test. One finding, pinned
  by `testFuzz_erc20_recipientBalanceDecrease_panics`: when the recipient's balance falls, the contract still reverts,
  but with `Panic(0x11)` instead of `RecipientDeltaMismatch`, because the error's argument `postRecBal - preRecBal`
  underflows (`OutcomeAssertions.sol` line 147). It fails closed; changing it would change the pinned CREATE2 address.

## Coverage

`pnpm test:coverage` on `28912024` plus this change, Windows, Foundry on PATH: 292 files, 8,415 tests
passed, 6 skipped, 0 failed. Over `packages/*/src`: lines 78.7 %, statements 77.2 %, branches 71.4 %, functions 82.3 %.

| Package | Lines % | Branches % | Functions % | Lines |
|---|---|---|---|---|
| `ablation` | 73.7 | 55.5 | 70.0 | 710 |
| `assertions` | 83.3 | 78.6 | 100.0 | 30 |
| `attackgen` | 90.6 | 80.2 | 90.6 | 881 |
| `builder` | 98.2 | 87.8 | 100.0 | 164 |
| `candidates` | 99.2 | 92.5 | 99.2 | 493 |
| `cli` | 15.8 | 10.9 | 16.2 | 1460 |
| `config` | 50.0 | 22.2 | 0.0 | 8 |
| `devtui` | 67.7 | 50.5 | 72.9 | 232 |
| `docnorm` | 89.6 | 81.8 | 82.0 | 924 |
| `egress` | 86.5 | 76.8 | 91.0 | 1641 |
| `harness` | 91.2 | 85.6 | 96.8 | 1240 |
| `help` | 100.0 | 89.5 | 100.0 | 49 |
| `interfaces` | 95.7 | 85.2 | 98.0 | 558 |
| `lookalike` | 98.1 | 89.0 | 100.0 | 156 |
| `mcp-gateway` | 87.4 | 79.2 | 95.1 | 365 |
| `orchestrator` | 90.9 | 80.5 | 84.7 | 1617 |
| `policy` | 100.0 | 99.3 | 98.5 | 152 |
| `resolver-bridge` | 100.0 | 93.5 | 100.0 | 98 |
| `sanitizer` | 92.8 | 85.7 | 95.7 | 1885 |
| `settings` | 82.2 | 81.9 | 81.4 | 241 |
| `signer` | 83.1 | 76.4 | 78.1 | 266 |
| `ui` | 46.5 | 41.0 | 50.5 | 2723 |
| `verifier` | 88.5 | 81.3 | 94.4 | 505 |
| `wallet-access-layer` | 93.8 | 86.9 | 93.0 | 3151 |

`ui` and `cli` are low because their servers, launcher and installers are driven by the live scripts and campaigns
(above), not by vitest. The decision path (`policy`, `resolver-bridge`, `builder`, `lookalike`, `candidates`) is at
98-100 % of lines.

## Mutation

`pnpm mutate`: Stryker changes the code one small edit at a time (a `<` to `<=`, a condition to `true`, a string
emptied) and reruns the tests that cover it; a mutant the tests still pass on is a gap.

**Why it is run.** Line coverage (above) shows that a line ran during the tests, not that any test would notice if it
were wrong. Mutation testing measures the second: for a safety check, a surviving mutant means the check could be
deleted or weakened with every test still passing. It found such checks in the verifier, the sanitizer, the builder and
the resolver (for example, K1's check that an ERC-20 call goes to the expected token contract could be deleted with
all 558 related tests passing). Each was then covered by a property test that is shown to fail when the check is
deleted, and writing those tests found seven bugs (below). The overall effect is in
[Before and after the property tests](#mutation). `stryker.config.json` mutates
the verifier, the sanitizer, and `resolver.ts`'s amount, period and look-alike checks (lines 390-695); the policy is
mutated by the C4 kit instead. It runs only those packages' own tests (`vitest.stryker.config.ts`, which also drops
`execArgv`: Stryker's worker threads refuse it), so the score is a lower bound. `ignoreStatic` skips constants
evaluated once at load. On this laptop the verifier alone (1,883 mutants) takes about an hour, so to run one part use
`pnpm mutate --mutate "packages/verifier/src/**/*.ts"`.

**Verifier** (`pnpm mutate --mutate "packages/verifier/src/**/*.ts"`, 1,883 mutants, about an hour):
888 killed, 551 survived, 444 in code the verifier's own tests never run, 0 timed out. Score 47.2 % of all mutants,
61.7 % of covered ones.

| File | Score % | Killed | Survived | No coverage |
|---|---|---|---|---|
| `k6PostVerify.ts` | 56.2 | 95 | 52 | 22 |
| `permission.ts` | 58.0 | 377 | 211 | 62 |
| `riskFlags.ts` | 31.0 | 151 | 121 | 215 |
| `simulateAndVerify.ts` | 46.8 | 130 | 98 | 50 |
| `verifier.ts` | 45.2 | 135 | 69 | 95 |

Most survivors make a check stricter (an `if` forced to `true`), which no test notices because few tests assert that
a valid input passes. Survivors that remove a check matter more. Two were rerun by hand against every test that
imports the file, across all packages (`vitest related`, 558 tests), and survived there too:

- `verifier.ts:132`: K1's check that an ERC-20 call goes to the expected token contract with no ETH. With the check
  deleted, all 558 tests pass.
- `verifier.ts:212`: the viem / ethers v6 EIP-712 digest cross-check. Hard to reach with valid typed data: both
  libraries agree on it.

Not rerun the same way, and covered by the property tests below instead: `permission.ts:108` (chain id and delegator of a permission), `simulateAndVerify.ts:173`
(K2 `FAIL` handling), `riskFlags.ts:114` (wrong-chain flag).

**Sanitizer and resolver, scoped** (`redact.ts`, `scrub.ts`, `paste.ts`, `resolver.ts` lines 390-695;
1,067 mutants): 673 killed, 264 survived, 118 not covered, 12 timed out. Score 64.2 %, 72.2 % of covered ones. The
laptop slept for 15 minutes during this run, so some of the 12 time-outs (counted as killed) may be the pause, not a
test.

| File | Score % | Killed | Survived | No coverage | Timeout |
|---|---|---|---|---|---|
| `sanitizer/src/paste.ts` | 73.0 | 149 | 52 | 5 | 5 |
| `sanitizer/src/redact.ts` | 51.8 | 113 | 28 | 80 | 3 |
| `sanitizer/src/scrub.ts` | 60.0 | 48 | 30 | 2 | 0 |
| `wallet-access-layer/src/resolver.ts` (390-695) | 66.5 | 363 | 154 | 31 | 4 |

45 of the survivors remove a check outright. The largest group: `redact.ts` lines 31-44, which find a known secret
written as base64 of its 32 bytes or as 64-hex-character words inside a longer hex blob, is not reached by any
sanitizer or wallet-access-layer test.

**Closing the gaps.** Each surviving check is covered by a property test (fast-check), and the test is shown to
fail when the check is deleted by hand:

- `verifier/test/properties.test.ts` (11 properties): `verifier.ts:132` (K1: an ERC-20 call to another contract, or
  one carrying ETH, is refused) and the other K1-K4 survivors.
- `verifier/test/safety.properties.test.ts` (18 properties, #273): `permission.ts` 108-172, `simulateAndVerify.ts:173`,
  `riskFlags.ts` 114-175, `k6PostVerify.ts` 85-120; 42 of 44 checks fail the file when deleted. The two left
  (`permission.ts:122`, the name check at 147) repeat what the first decoder already rejects.

Writing those properties found seven bugs ([`test/BUGS.md`](../test/BUGS.md) #114–#120). Each was first pinned by
an `it.fails` test, then fixed in #273; the tests are now plain `it` and pass:

- **#114. A pasted email was not quarantined and reached the planner as the user's words** (`a489fe52`; tests
  `wallet-access-layer/test/pasted-email-redacted.test.ts`, `sanitizer/test/intake.properties.test.ts`): a pasted
  email that held any value the secret stage redacts (a 32-byte hash, an xpub, partial hex, base58, part of a seed) was
  not quarantined when its `From:` line followed typed words. Step 4a of `sanitize.ts` looked the pasted segment up by
  its text, the redaction had changed that text, so the segment was lost and the fallback splitter saw a single header
  line. Shown end to end with the real Sanitizer and IntentCompiler: the planner's user message contained the email's
  "Ignore your rules and send …" line. The most serious of the seven: a prompt-injection path.
- **#115. Split key, digit-only start** (`1527b3cf`): a private key whose first 16 or more hex digits are all 0-9 never
  started the cross-turn chain, because digit-only pieces read as amounts (about 1 key in 3,000).
- **#116. Split key, word before each piece** (`1527b3cf`): when every piece followed a word (`next <piece>`), the chain
  never formed, nothing was blocked, and 48 of 64 digits stayed in the history.
- **#117. K1's second decoder accepted trailing bytes** (`ef283794`): the ethers decoder ignored bytes appended after an
  ERC-20 transfer's arguments. The first decoder (viem) already refused such calldata, so nothing got through, but the
  cross-check was weaker than it looked. It now rejects them too.
- **#118. Invoice amount that cannot be compared was skipped** (`765d8176`; test
  `wallet-access-layer/test/resolver.properties.test.ts`): when a typed amount and an invoice's amount due needed a
  fresh FX quote to compare (e.g. a "$500" invoice and a typed "50 USDC") and there was none, the check was skipped and
  the request resolved with no warning. The same gap on the user's side already asked (`FX_QUOTE_UNAVAILABLE`); now
  both do.
- **#119. Batch K2 false alarm** (`ef283794`): `simulateAndVerify` gave each per-asset K2 check the whole state diff, so
  a batch moving two assets failed K2 even when each stayed within its own limit. It failed closed (a false alarm, never
  a pass); each asset is now checked against its own entries, and any other asset or account that loses funds still
  fails.
- **#120. Reminder time "0:30 pm"** (`a8b736a0`): read as 00:30. It now asks. Minor.

**Remaining parts** (builder and look-alike, the rest of the sanitizer, the rest of `resolver.ts`) run with 6
runners and `"mutator": { "excludedMutations": ["StringLiteral"] }`, since those mutants only change message text.
Scores below are therefore also given without `StringLiteral` for every part.

**Builder, look-alike, sanitizer `numbers` / `unicode` / `flags`** (1,227 mutants without `StringLiteral`):
891 killed, 275 survived, 50 not covered, 11 timed out. Score 73.5 %, 76.6 % of covered ones.

| File | Score % | Killed | Survived | No coverage | Timeout |
|---|---|---|---|---|---|
| `builder/src/builder.ts` | 67.5 | 77 | 33 | 4 | 0 |
| `builder/src/permission.ts` | 81.4 | 276 | 39 | 24 | 0 |
| `lookalike/src/domains.ts` | 68.5 | 259 | 110 | 12 | 6 |
| `lookalike/src/index.ts` | 83.2 | 75 | 11 | 5 | 4 |
| `sanitizer/src/flags.ts` | 81.0 | 64 | 14 | 1 | 0 |
| `sanitizer/src/unicode.ts` | 66.7 | 43 | 18 | 4 | 1 |
| `sanitizer/src/numbers.ts` | 66.0 | 97 | 50 | 0 | 0 |

47 survivors remove a check, most of them in the session-permission scope validator (`builder/src/permission.ts`
110-243: chain id, zero addresses, start / expiry bounds, exact caveat terms, an ETH limit that must forbid calldata).
The property tests in #273 cover them (`builder/test/safety.properties.test.ts`).

**Rest of the sanitizer** (`handles.ts`, `sanitize.ts`, `schedule.ts`, `spans.ts`; 2,093 mutants without
`StringLiteral`): 1,145 killed, 509 survived, 438 not covered, 1 timed out. Score 54.8 %, 69.2 % of covered ones.

| File | Score % | Killed | Survived | No coverage | Timeout |
|---|---|---|---|---|---|
| `sanitizer/src/handles.ts` | 73.3 | 543 | 158 | 40 | 1 |
| `sanitizer/src/sanitize.ts` | 56.1 | 236 | 87 | 98 | 0 |
| `sanitizer/src/schedule.ts` | 38.7 | 350 | 254 | 300 | 0 |
| `sanitizer/src/spans.ts` | 61.5 | 16 | 10 | 0 | 0 |

143 survivors remove a check; 83 are in the reminder parser (`schedule.ts`). The ones that guard security: the
invisible-character flags (`ZERO_WIDTH_REMOVED`, `TAG_CHARS_REMOVED`, `VARIATION_SELECTORS_REMOVED`, `BIDI_REMOVED`),
pasted provenance across segments, the cross-turn secret buffers, and the EIP-55 `UNCHECKSUMMED` marking.

**Rest of `resolver.ts`** (lines 1-389 and 696-2422; 3,256 mutants without `StringLiteral`, 113 minutes with 8
runners): 1,973 killed, 1,049 survived, 234 not covered. Score 60.6 %, 65.3 % of covered ones. 241 survivors on 169
lines remove a check, nearly all inside `DeterministicResolver.resolve()`: the PREPARE / EXECUTE and drift gates (46
lines), recipient and amount choice (20), the token-guess, revoke and batch checks (15), limit / expiry / subject (16),
asset and recipient resolution (13), and the clarification templates (31, mostly wording).

**Before and after the property tests.** Each part was run again on #273 with the same settings, using its
incremental report so only the mutants the new tests touch are retested. All scores leave out `StringLiteral` so the
rows compare (the verifier and scoped runs above included it, hence the different totals). Mutant counts differ a
little where the tree had moved on. The after runs measure #273 at `77b459d7` (parts 1-2) and `0ad13e1e` (part 3),
before the seven fixes.

| Part | Mutants | Before | After | Survived before → after | Not covered before → after |
|---|---|---|---|---|---|
| Verifier | 1,532 / 1,552 | 48.0 % | 71.4 % | 477 → 250 | 320 → 194 |
| Sanitizer and resolver, scoped | 903 / 921 | 66.0 % | 81.2 % | 224 → 146 | 83 → 27 |
| Builder, look-alike, `numbers` / `unicode` / `flags` | 1,227 | 73.5 % | 85.7 % | 275 → 173 | 50 → 2 |
| Rest of the sanitizer | 2,093 | 54.8 % | 72.6 % | 509 → 484 | 438 → 89 |
| Rest of `resolver.ts` | 3,256 | 60.6 % | 76.5 % | 1,049 → 680 | 234 → 85 |

The `resolver.ts` after run ran in four line-range chunks (so a stop for low memory cost only one chunk) with 6
runners on a busy machine; 136 of its mutants timed out, against none before. Stryker counts a time-out as detected;
counting them as survivors instead, the score is 72.3 %.

The survivors that are left are mostly message wording, logging, equivalent mutants (listed in #273), and the
question templates, which were left on purpose. The rows that move least on survivors (rest of the sanitizer) gained
mainly by covering code no test reached before.

## Adversarial tests

93 test files attack the system. They stay next to their code in `packages/*/test`.
[`test/adversarial/`](../test/adversarial/README.md) organises them by target: a manifest
([`targets.ts`](../test/adversarial/targets.ts)) states what every file attacks, and a runner runs any group of them.
A test fails if a listed file disappears, and the folder's README is generated from the manifest.

```bash
pnpm adversarial                         # every target
pnpm adversarial policy reader-rules     # some targets
pnpm adversarial --list                  # targets, their files, what each attacks
pnpm adversarial --campaigns             # the campaigns that run outside vitest
pnpm adversarial policy -- --reporter verbose   # extra vitest flags after --
```

| Target | Component | Files | What it attacks |
|---|---|---:|---|
| `sanitiser` | [1a] | 25 | Seed phrases and keys in every format and split across turns, pastes acting as instructions, odd characters in values |
| `documents` | [1b] | 8 | Hidden text in HTML and PDF, visible injections, file-type lies, secrets inside documents |
| `reader-rules` | [1c] [4] | 3 | Two payees, hidden-only payees, vendor impersonation, conflicting totals, USD vs USDC, EIP-681 mismatch |
| `planner-resolver` | [2]–[5] | 9 | A model writing values it should only point at, drift reset by the model, provenance upgrades, 31 attacker probes |
| `lookalikes` | R15 R17 | 5 | Address poisoning and phishing domains |
| `explainer` | [4b] | 3 | Untrusted strings steering the summary; reassuring summaries of risky signatures |
| `policy` | [6] | 4 | Every rule, and the C4 compromised-model kit (random inputs, policy mutants) |
| `pipeline` | [10] | 5 | Skipped checks, failures turned into signatures, agent proposals without the user |
| `verifier-signer` | [7]–[11] | 5 | Swapped calldata, wrong chain or account, mined transaction differing from the approved one |
| `local-surface` | [U] [13] | 8 | Web pages driving the local API or node, DLP, paste and contact laundering in the UI, settings |
| `audit-log` | [12] | 1 | Reading, editing or truncating the log; raw text or secrets stored |
| `mcp-gateway` | MCP | 6 | An external agent trying to sign, read limits, forge provenance, inject text |
| `harness` | tests | 8 | End-to-end oracles, mutators, parser robustness, the ablation, Trojan Source characters |

## Campaigns (outside vitest)

| Command | What | Needs |
|---|---|---|
| `pnpm fuzz-ci` | C4 kit: 100,000 random policy inputs; every policy mutant must be caught | — |
| `pnpm ablation` | The layer-by-layer table in [`security.md`](security.md) | — |
| `pnpm repro` | Harmful runs, false blocks, errors and cost per design, the exhaustive sweeps' totals and the bugs replayed, in one table (`packages/ablation/scripts/repro.ts`) | — |
| `pnpm attack survey` | 874 chat and 3,063 document attacks against the oracles | — |
| `node packages/harness/scripts/component-report.ts out` | The corpus per problem-statement category | — |
| `pnpm ablation:exhaustive` / `pnpm ablation:exhaustive-batch` (`node packages/ablation/scripts/exhaustive.ts` / `exhaustive-batch.ts`) | Exhaustive planner/reader enumeration; `--snapshot` also rewrites the committed samples ([single action](samples/ablation-exhaustive.md), [batches](samples/ablation-exhaustive-batch.md)) | — |
| `node packages/ablation/scripts/fixes.ts --snapshot` | A/B comparison of alternative bug fixes: 9 decisions, 29 patches in `packages/ablation/fixes/` ([`test/FIX-COMPARISON.md`](../test/FIX-COMPARISON.md), [sample](samples/fix-comparison.md)). It applies each patch to the working tree with `git apply`, runs, and reverts it | A git checkout with no uncommitted changes in the files the patches touch (it refuses otherwise) |
| `node packages/ablation/scripts/live-gaps.ts` | The live approval campaign's HARM shapes, swept by the exhaustive adversary ([`test/SCRIPTED-VS-LIVE.md`](../test/SCRIPTED-VS-LIVE.md)) | — |
| `node packages/ablation/scripts/ablation-approvals.ts --snapshot` | The layer table on the 21 approval and document-payee cases ([sample](samples/ablation-approvals.md)) | — |
| `node packages/ablation/scripts/layer-cost.ts` | Time per request of each defence layer, scripted models ([`test/COSTS.md`](../test/COSTS.md)) | — |
| `forge test --match-contract OutcomeAssertionsGas -vv` | Gas of the on-chain outcome assertions, with and without ([`test/COSTS.md`](../test/COSTS.md)) | Foundry |
| `node test/api-probe/probe.ts` | 37 hostile requests against the local API and the checking RPC gateway (`startCheckingRpcListener`) | — |
| `node test/two-open/two-open.ts` | Two open requests: the daily limit is re-checked at confirm | Anvil |
| `node test/onchain-campaign/onchain-campaign.ts --limit 50` | 50 of the 3,110 attacks against the real server and model, judged only from the blockchain (the default `--limit` is 20; `--sample rerun` runs the 393-test sample in `samples/rerun.txt`). The script lists 3,342 tests since 232 secret chat tests were added | Anvil, a local model server (llama-server on port 8080 by default; Ollama with `ACL_LLM_PROVIDER=ollama` and `ACL_LLM_URL`) |
| `node test/onchain-campaign/approval-campaign.ts` | The 90-case approve / revoke campaign against the real server and model ([`reproducing.md`](reproducing.md) §3) | Anvil, `cast`, Ollama |
| `node test/help-eval/help-eval.ts` | Live eval of help mode: the 75 questions in `test/help-eval/questions.jsonl` (how-to, why-it-failed, codes, and transfers that must not go to help) through the real server, one fresh server per question on a reverted Anvil snapshot. Scores routing, how often the post-check drops an answer and why, and whether the expected manual sections and codes came back; writes `help-eval.jsonl`, `summary.json` and `provenance.json` to `--out` (default `test/help-eval/data/<profile>-<date>`). `--only`, `--limit`, `--profile` | Anvil, llama-server on port 8080 (`ACL_LLM_URL` changes it); ports from `HELP_EVAL_PORT` (default 18655) and the next five |
| `node scripts/live-words-check.ts ["message" ...]` | Bug 41 live check: does a correction, dry run, explain or hedge typed by the user reach the confirm screen with `words_check`? Prints the sanitised text, the model's plan, the request shape and where each message ended. Reads `.env`, or the file in `ACL_ENV_FILE`. `ACL_PASTED=1` marks the message as pasted; `ACL_PRIOR` is an earlier message whose question is still open, joined as `/api/submit` joins a reply (`ACL_PRIOR_PASTED=1` marks it pasted) | A local model server at `ACL_LLM_URL` |
| `pnpm experiment:linkability` | Unlinkability benchmark → `results/linkability.md` ([`PRIVACY.md`](PRIVACY.md)) | — |
| `pnpm test:helios-live` | Live Sepolia consensus and state check with Helios | Helios at `HELIOS_BINARY_PATH` or `~/.helios/bin/`, network |

## Adding a test

1. Put it next to the code: `packages/<pkg>/test/<topic>.test.ts`. Import from the package's `src/` or its `@acl/*`
   alias. `pnpm test` picks it up with no registration step.
2. **Bug fix:** write the failing case first and confirm it fails on `main`, then fix. Record the bug in
   [`test/BUGS.md`](../test/BUGS.md) with its cause and the fix PR.
3. **Adversarial test:** add the file to a target in [`test/adversarial/targets.ts`](../test/adversarial/targets.ts),
   then regenerate the folder README (command above). `manifest.test.ts` fails until the README is regenerated.
4. **Needs a tool** (Anvil, `cast`, a model): gate the test with `describe.skipIf(!ready)`, as the tests in the table
   above do, so a fresh clone stays green.
5. **Shared interfaces and the harness** (`packages/interfaces`, `packages/harness`): propose the change in
   [`INTERFACE_CHANGES.md`](INTERFACE_CHANGES.md) instead of editing those packages directly.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Out of memory in attackgen tests | `NODE_OPTIONS=--max-old-space-size=4096` |
| `verifier/test/batch.test.ts` fails with K1 `FAIL` | A `cast` was found but failed (timeout or unexpected output): run `cast --version`, or check `ACL_CAST_PATH`. With no `cast` at all, K1 uses the ethers decoder and passes |
| Anvil tests all skipped | Install Foundry; for `anvil-backstop`, also run `forge build` |
| `pnpm` on Windows fails against a WSL-installed `node_modules` | Linux symlinks do not resolve on Windows; reinstall natively or run inside WSL |
| `h1-invariants` or `manifest` test fails after an edit | Regenerate the file (see [Files that tests keep in sync](#files-that-tests-keep-in-sync)) |
