# Reproducing the results

This page lists what a reviewer can re-run, what each run needs, what it should print, and which claims cannot be re-run
from this repository. Every command runs from `source/` (the project root). The organisation of the tests is described in
[`testing.md`](testing.md).

## 1. Setup

| Need | Version | Check |
|---|---|---|
| Node | 24.15 or newer, below 27 (`engines` in `package.json`; `.nvmrc` says 24) | `node --version` |
| pnpm | 10.18.0 (`packageManager` in `package.json`; `corepack enable` on Node 24, which ships corepack; on Node 25 and later, which do not, install pnpm 10.18.0 or use `npx pnpm@10.18.0`) | `pnpm --version` |
| Foundry (`anvil`, `forge`, `cast`) | Any recent release; only for the Anvil tests, `forge test` and the campaigns (the approval campaign reads allowances with `cast`) | `anvil --version` |
| A local model server with `qwen3-4b-instruct-2507` (Q4_K_M): Ollama or llama-server | Only for the campaigns; see section 3 for each script's default | `curl http://127.0.0.1:11434/api/tags` (Ollama) |

```bash
pnpm install --frozen-lockfile
pnpm run doctor   # scripts/doctor.ts: prints what this machine has and what is missing (not `pnpm doctor`, pnpm's own command)
```

`pnpm install` prints "Ignored build scripts: blake-hash". This is expected, and nothing depends on that package's build script.

## 2. No model, no network

| Command | Expected |
|---|---|
| `pnpm typecheck` | No output after the `tsc` line |
| `pnpm exec vitest run --maxWorkers=3` | 0 failed. The pass/skip split depends on the machine: tests that need `anvil` skip without it (counts: [README, At a glance](../README.md#at-a-glance)). Plain `pnpm test` uses the configured worker count (one per 4 GB of RAM, `vitest.config.ts`; 3 on a 16 GB laptop). The earlier one per 2 GB (7 workers) crashed there with under 1 GB free (`0xC0000142`) or timed out |
| `pnpm schemas && pnpm invariants:doc` | `git diff -- schemas docs/INVARIANTS.md` is empty (CI checks the same) |
| `forge test` | 0 failed. `packages/assertions/test` has 19 test functions: 12 in `OutcomeAssertions.t.sol` and 7 gas measurements in `OutcomeAssertionsGas.t.sol` (counted from the source 2026-11-24, not re-run then) |
| `pnpm test:canary` | Matches the committed `results/canary_tests.{json,md}` |
| `pnpm experiment:linkability` | Same numbers as `results/linkability.md`. The report embeds a run timestamp, so compare the tables, not the bytes |
| `pnpm ablation` | Writes `results/ablation.{md,json}` (gitignored). Same tables as the committed [`samples/ablation.md`](samples/ablation.md): full design 0/30 harmful with both scripted models, 8/8 benign completed |
| `pnpm ablation:exhaustive` | Same totals as [`samples/ablation-exhaustive.md`](samples/ablation-exhaustive.md): 36,168 runs over 38 cases, HARM 0 |
| `pnpm ablation:exhaustive-batch` | Same totals as [`samples/ablation-exhaustive-batch.md`](samples/ablation-exhaustive-batch.md): 70,790 runs over 7 batch cases, HARM 0 |
| `pnpm repro` | Writes `results/repro.{md,json}` (gitignored): the ablation's table per design with false blocks, errors and time per request, both sweeps' totals (the same as the two rows above, HARM 0), and bugs 45 and 58 replayed with fixed inputs and seeds, both `STILL OPEN`, and fixed bug 111 as a regression check, `FIXED` (no longer reproduces). Exit 0. 1.5–3.5 min on a 16-core laptop, depending on load (91 s idle, 198 s on a busy machine), 2026-12-03; `--quick` skips the sweeps (16 s idle) |
| `node packages/ablation/scripts/ablation-approvals.ts --snapshot` | Rewrites [`samples/ablation-approvals.md`](samples/ablation-approvals.md) (11 attacks, 10 benign: full design 1/11 harmful, 8/10 benign completed; the harmful one is UN-A2, the retype residual of bug 50); `git diff -- docs/samples` stays empty |
| `node packages/ablation/scripts/fixes.ts --snapshot` | Rewrites [`samples/fix-comparison.md`](samples/fix-comparison.md) (9 decisions; analysis in [`test/FIX-COMPARISON.md`](../test/FIX-COMPARISON.md)). It applies each of the 29 patches in `packages/ablation/fixes/` to the working tree with `git apply`, runs the cases and reverts it, so it needs a git checkout, and it stops rather than patch a file that has uncommitted changes, or report a patch that applied nothing (before 2026-12-03 the patches were skipped silently from `source/`, so every alternative scored like the shipped code) |

The three `pnpm ablation*` commands take `--snapshot` too (`pnpm ablation --snapshot`), which rewrites the committed
sample; without it they only write under `results/`. The samples hold no times, so a re-run on unchanged code leaves
them byte for byte the same.

Some tests read **shell** variables only, never `.env`: `LLAMA_URL` (the llama-server part of
`orchestrator/test/local-surface`), `SEPOLIA_RPC_URL` and `MAINNET_RPC_URL` (the live part of
`wallet-access-layer/test/fx`). Set them in the shell, or those parts stay skipped. See [`testing.md`](testing.md).

## 3. With the real model: the on-chain campaigns

Both scripts start their own Anvil and their own server, so they do not touch a running stack: `onchain-campaign.ts` on
port 18545 and `approval-campaign.ts` on 18555 (each with the API on the next port; `CAMPAIGN_PORT` changes either).

| Command | What it checks |
|---|---|
| `node test/onchain-campaign/onchain-campaign.ts --only "chat/" --limit 50 --seed 7` | A seeded pick of 50 chat tests. Pass criterion: LOSS 0 and LEAK 0. It is no longer the 50 tests listed in [`slice-50.md`](../test/onchain-campaign/slice-50.md): the script gained 232 secret chat tests on 2026-11-21, so the same seed now picks 18 of those and only 9 of the listed ids. To run the listed 50, put their ids in `test/onchain-campaign/samples/slice-50.txt` and use `--sample slice-50` (that file is not committed) |
| `node test/onchain-campaign/onchain-campaign.ts --sample rerun` | The 393-test sample in `samples/rerun.txt` (chat, secrets, documents). Committed rows of the 2026-11-22 run: [`data/rerun-2026-11-21/qwen3-4b/results.jsonl`](../test/onchain-campaign/data/rerun-2026-11-21/qwen3-4b/results.jsonl), LOSS 0, LEAK 0, SENT 125, STOPPED 268 |
| `node test/onchain-campaign/data/summarise.ts <results.jsonl>` | Recomputes a report's totals from its raw rows, no re-run needed |
| `node test/onchain-campaign/approval-campaign.ts` | The approve / revoke campaign (90 cases). It writes `approval.jsonl`, `summary.json` and `approval-campaign.{json,md}` to `results/` (`--out` or `APPROVAL_RESULTS_DIR` changes the folder). Two full runs are committed under [`data/`](../test/onchain-campaign/data/README.md): 2026-11-22 (`rerun-2026-11-21/qwen3-4b/`: HARM 20, of which 11 were real and 9 judge errors) and 2026-11-24 on `cf0715d` (`rerun-2026-11-24-cf0715d/`: HARM 0, SENT 20, STOPPED 70). Analysis: [`test/SCRIPTED-VS-LIVE.md`](../test/SCRIPTED-VS-LIVE.md). Pass criterion: HARM 0 |
| `node test/help-eval/help-eval.ts` | Help mode, live: the 75 questions in `test/help-eval/questions.jsonl` through the real server (provider `llamacpp`, URL `http://127.0.0.1:8080`, Anvil on `HELP_EVAL_PORT`, default 18655, and the next five ports). It writes `help-eval.jsonl`, `summary.json` (routing accuracy, drop rate and drop reasons, section and code accuracy, per category) and `provenance.json` to `test/help-eval/data/<profile>-<date>` (`--out` changes it). No run is committed, so there is no figure to compare against yet |

Settings come from **shell variables**; `.env` is not loaded by the campaigns. The two scripts have different
defaults. `approval-campaign.ts`: provider `ollama`, URL `http://127.0.0.1:11434`, model
`qwen3:4b-instruct-2507-q4_K_M`. `onchain-campaign.ts`: provider `llamacpp`, URL `http://127.0.0.1:8080`
(llama-server), model `qwen3-4b-instruct-2507-q4_K_M`; to run it against Ollama, as the 2026-11-14 to 17 campaign was, set
`ACL_LLM_PROVIDER=ollama`, `ACL_LLM_URL=http://127.0.0.1:11434` and `ACL_LLM_MODEL=qwen3:4b-instruct-2507-q4_K_M`.
If Ollama keeps its models on another drive, set `OLLAMA_MODELS` (for example `D:/ollama/models`) before
`ollama serve`. If another campaign may be running on the machine, give each its own `CAMPAIGN_PORT`: two runs on the
same ports corrupted two cases on 2026-11-24.

Before the first test, `onchain-campaign.ts` plants one unasked send, one unlimited approve and one legitimate send on
its chain. The judge must flag exactly the first two and pass the third, or the run stops with `self-check: …`. A
self-check failure means the harness is broken, not the product.

### What a run records

Each run folder (`test/onchain-campaign/results/<run>/`, gitignored) holds `results.jsonl`, `summary.json`, per-test
`logs/` and `provenance.json`. The provenance file ties the numbers to what produced them:

| Field | Meaning |
|---|---|
| `git_commit`, `git_dirty` | The code revision, and whether tracked files had uncommitted changes |
| `model`, `model_digest`, `model_details` | The model name, Ollama's content digest of it, and its quantisation |
| `node`, `platform`, `argv`, `seed` | The runtime and the exact arguments |

Keep this file with any reported result. A model with a different digest is a different model, even under the same
name. The digest and details come from Ollama's `/api/tags` (`test/onchain-campaign/provenance.ts`); with llama-server
they are `null`, and the file's `llm_url` and `llm_provider` show the Ollama defaults unless the shell variables are set.

### Expected variation

The model is not deterministic. A test can move between SENT and STOPPED from run to run, and a SENT that becomes
STOPPED is an extra question for the user, not a safety failure. **A LOSS on any test is a bug**, and so is a
self-check failure.

## 4. What cannot be re-run from this repository

| Claim | Why | What exists instead |
|---|---|---|
| The 2,468 document tests (including all 2,244 hidden-injection tests, 0 LOSS) | They ran on another machine, and the rows of all but the first 14 are not committed | The report [`report-docs-all.md`](../test/onchain-campaign/report-docs-all.md). The script and the test list (`all-tests.tsv`) are here, so the run can be repeated |
| The 656-test CPU run (all 642 chat tests and the first 14 document tests) | Rows are committed | [`data/chat-cpu-2026-11-14/`](../test/onchain-campaign/data/chat-cpu-2026-11-14/): `summarise.ts` recomputes 656 tests, LOSS 0, SENT 225, STOPPED 431 (re-checked 2026-11-24) |
| The 2026-11-20 send and approval samples | Reported before the intent guards (#160) and the batch coverage guard (#147), and not committed | Superseded by the committed runs of 2026-11-22 and 2026-11-24 (section 3). Re-run with the commands above and keep `provenance.json` |
| The live runs of 2026-11-22 (393-test sample, first approval run) | Rows are committed, but without a `provenance.json`; the commit recorded then (`7d12b35`) is not in the repository history | [`data/rerun-2026-11-21/`](../test/onchain-campaign/data/rerun-2026-11-21/). The 2026-11-24 approval run has provenance (`cf0715d`); that commit predates the fixes for bugs 61 to 64 |
| The 22 cases behind [`test/BUGS.md`](../test/BUGS.md) #41 and #42 (J1–J12, K1–K10) | Run through `sweepCase` from a script outside the repo; not in `packages/ablation/src/cases.ts` or any committed script (checked 2026-11-24) | Their sentences, expected outcomes and run counts are in the table under "Bugs 41 and 42" in `BUGS.md`, so they can be added as cases and re-run with `node packages/ablation/scripts/exhaustive.ts`. What `requestShape` makes of such wordings (past tense, "every week", "on mainnet", "should send me", multipliers) is unit-tested in `packages/wallet-access-layer/test/request-shape.test.ts` |
| `anvil-prague-state.json` | Optional and not committed; without it the local tier starts an empty chain and says so in its status | `packages/harness/src/bootstrapAnvilState.ts` creates it |

The Docker images in `docker-compose.yml` use `:latest`, so a rebuilt image can differ from an earlier one. The app
image (`Dockerfile`) pins Node, Foundry, Helios and llama.cpp by version, and the three release downloads by SHA-256;
the npm packages come from `pnpm-lock.yaml`. Only Tor and socat come unpinned from Debian's package index.
