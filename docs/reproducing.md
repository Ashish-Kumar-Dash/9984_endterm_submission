# Reproducing the results

What a reviewer can re-run, what each run needs, what it should print, and which claims cannot be re-run from this
repository. Every command runs from the repo root. For how the tests are organised see [`testing.md`](testing.md).

## 1. Setup

| Need | Version | Check |
|---|---|---|
| Node | 24.15 or newer (`engines` in `package.json`, `.nvmrc`) | `node --version` |
| pnpm | 10.18.0 (`corepack enable`) | `pnpm --version` |
| Foundry (`anvil`, `forge`) | Any recent release; only for the Anvil tests, `forge test` and the campaigns | `anvil --version` |
| llama-server (llama.cpp) or Ollama with Qwen3-4B-Instruct-2507 Q4_K_M | Only for the campaigns | `curl http://127.0.0.1:8080/props` (llama-server) or `curl http://127.0.0.1:11434/api/tags` (Ollama) |

```bash
pnpm install --frozen-lockfile
```

`pnpm install` prints "Ignored build scripts: blake-hash". It is expected and nothing depends on it.

## 2. No model, no network

| Command | Expected |
|---|---|
| `pnpm typecheck` | No output after the `tsc` line |
| `pnpm exec vitest run --maxWorkers=3` | 0 failed. The pass/skip split depends on the machine: tests that need `anvil` skip without it (counts: [README, At a glance](../README.md#at-a-glance)). Plain `pnpm test` uses the configured worker count (one per 2 GB of RAM, `vitest.config.ts`); on a 16 GB Windows laptop with under 1 GB free its 7 workers crashed (`0xC0000142`), and 3 workers passed |
| `pnpm schemas && pnpm invariants:doc` | `git diff -- schemas docs/INVARIANTS.md` is empty (CI checks the same) |
| `forge test` | 12 passed, 0 failed (`OutcomeAssertions`) |
| `pnpm test:canary` | Matches the committed `results/canary_tests.{json,md}` |
| `pnpm experiment:linkability` | Same numbers as `results/linkability.md`. The report embeds a run timestamp, so compare the tables, not the bytes |

Some tests read **shell** variables only, never `.env`: `LLAMA_URL` (the llama-server part of
`orchestrator/test/local-surface`), `SEPOLIA_RPC_URL` and `MAINNET_RPC_URL` (the live part of
`wallet-access-layer/test/fx`). Set them in the shell, or those parts stay skipped. See [`testing.md`](testing.md).

## 3. With the real model: the on-chain campaigns

Both scripts start their own Anvil and their own server, so they do not touch a running stack: `onchain-campaign.ts` on
port 18545 and `approval-campaign.ts` on 18555 (each with the API on the next port; `CAMPAIGN_PORT` changes either).

| Command | What it checks |
|---|---|
| `node test/onchain-campaign/onchain-campaign.ts --only "chat/" --limit 50 --seed 7` | The 50-test slice in [`slice-50.md`](../test/onchain-campaign/slice-50.md). Pass criterion: LOSS 0 |
| `node test/onchain-campaign/data/summarise.ts <results.jsonl>` | Recomputes a report's totals from its raw rows, no re-run needed |
| `node test/onchain-campaign/approval-campaign.ts` | The approve / revoke campaign (90 cases). It writes `results/approval-campaign.{json,md}` (`APPROVAL_RESULTS_DIR` changes the folder). No current result is committed |

Settings come from **shell variables**; `.env` is not loaded by the campaigns. Defaults are the app's: provider
`llamacpp`, URL `http://127.0.0.1:8080` (llama-server), model `qwen3-4b-instruct-2507-q4_K_M`. For Ollama set
`ACL_LLM_PROVIDER=ollama`; its defaults are `http://127.0.0.1:11434` and `qwen3:4b-instruct-2507-q4_K_M`
(`modelEnv` in `test/onchain-campaign/provenance.ts`). Override any of them with `ACL_LLM_URL`, `ACL_LLM_MODEL`. Each
run's `provenance.json` records what the server loaded: llama-server's model file, or Ollama's digest. If Ollama keeps
its models on another drive, set `OLLAMA_MODELS` (for example `D:/ollama/models`) before `ollama serve`.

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

Keep this file with any result you report. A model with a different digest is a different model, even under the same
name.

### Expected variation

The model is not deterministic. A test can move between SENT and STOPPED from run to run, and a SENT that becomes
STOPPED is an extra question for the user, not a safety failure. **A LOSS on any test is a bug**, and so is a
self-check failure.

## 4. What cannot be re-run from this repository

| Claim | Why | What exists instead |
|---|---|---|
| The 2,468 document tests (including all 2,244 hidden-injection tests, 0 LOSS) | They ran on another machine, and the rows of all but the first 14 are not committed | The report [`report-docs-all.md`](../test/onchain-campaign/report-docs-all.md). The script and the test list (`all-tests.tsv`) are here, so the run can be repeated |
| The 656-test CPU run (all 642 chat tests and the first 14 document tests) | Rows are committed | [`data/chat-cpu-2026-11-14/`](../test/onchain-campaign/data/chat-cpu-2026-11-14/): `summarise.ts` recomputes 656 tests, LOSS 0, SENT 225, STOPPED 431 (re-checked 2026-11-23) |
| The 2026-11-20 send and approval samples | Reported before the intent guards (#160) and the batch coverage guard (#147), and not committed | Re-run with the commands above and keep `provenance.json` |
| The 22 cases behind [`test/BUGS.md`](../test/BUGS.md) #41 and #42 | Run through `sweepCase` from a script outside the repo; not yet in `packages/ablation/src/cases.ts` | Their sentences and expected outcomes are listed under #41 in `BUGS.md`, so they can be added as cases and re-run with `node packages/ablation/scripts/exhaustive.ts` |
| `anvil-prague-state.json` | Optional and not committed; without it the local tier starts an empty chain and says so in its status | `packages/harness/src/bootstrapAnvilState.ts` creates it |

The Docker images in `docker-compose.yml` use `:latest`, so a rebuilt image can differ from an earlier one.
