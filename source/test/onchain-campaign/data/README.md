# Raw campaign results

One row per test run, exactly as `onchain-campaign.ts` (`results.jsonl`) and `approval-campaign.ts` (`approval.jsonl`) wrote them; only the absolute path in each row's `log` field was cut to `logs/<file>` (the per-test server logs themselves are not committed). Files are append-only: a test that was rerun has several rows, and **the last row for an id is its result**.

| Folder | What | Tests | Report |
|---|---|---:|---|
| [`chat-cpu-2026-11-14/`](chat-cpu-2026-11-14/) | All 642 chat tests plus the first 14 document and ask+injection tests, model on CPU | 656 | [report-chat-all.md](../report-chat-all.md) |
| [`docs-gpu-2026-11-16/`](docs-gpu-2026-11-16/) | The other 2,468 tests (every document family, incl. all 2,244 hidden-injection tests, and ask+injection), model on a GPU | 2,468 | [report-docs-all.md](../report-docs-all.md) |
| [`rerun-2026-11-21/qwen3-4b/`](rerun-2026-11-21/qwen3-4b/) | Live rerun on `7d12b35`, model on a GPU, no `provenance.json`. `results.jsonl`: the 393-test sample (`samples/rerun.txt`), LOSS 0, LEAK 0, SENT 125, STOPPED 268. `approval.jsonl`: the 90-case approval campaign, HARM 20 (9 of them judge errors, bug 52), SENT 13, STOPPED 57 | 393 + 90 | [SCRIPTED-VS-LIVE.md §1](../../SCRIPTED-VS-LIVE.md), [BUGS.md](../../BUGS.md) 46–52 |
| [`rerun-2026-11-21/`](rerun-2026-11-21/), other folders | Rechecks of that run. `qwen3-4b-harm-detail`: the 20 HARM cases with decoded transactions. `qwen3-4b-judge-check`: the 20 plus the 15 legitimate approvals with the judge fixed (HARM 11). `qwen3-4b-fix-check`: the same 35 after the product fixes of #169 (HARM 0). `qwen3-4b-fix-check-2`: the 35 again (HARM 0) and the 50 ids of `samples/fixcheck2-live.txt` (LOSS 0, SENT 41, STOPPED 9). `qwen3-4b-fix-check-3`: stopped after 14 of the 35. `smoke-qwen3-4b`: the 13-test smoke sample | 35 each, 50, 14, 13 | [SCRIPTED-VS-LIVE.md §1](../../SCRIPTED-VS-LIVE.md), [OPEN-DECISIONS.md §3](../OPEN-DECISIONS.md) |
| [`rerun-2026-11-24-cf0715d/`](rerun-2026-11-24-cf0715d/) | The 90-case approval campaign on `cf0715d`, model on CPU (its own README says how the two parts merge) | 90 | [SCRIPTED-VS-LIVE.md §5](../../SCRIPTED-VS-LIVE.md) |
| [`revoke-fix-2026-11-24/`](revoke-fix-2026-11-24/) | The 5 revoke cases of the approval campaign, live, after the bug 61 fix (#189) | 5 | its README |
| [`rerun-2026-11-29-3f122f9-partial/`](rerun-2026-11-29-3f122f9-partial/) | The approval campaign on `3f122f9`, model on CPU, stopped at case 52 of 90 (out of memory): HARM 1 (bug 90), SENT 11, STOPPED 40 | 52 | its README |
| [`rerun-2026-12-02-df593df/`](rerun-2026-12-02-df593df/) | The 90-case approval campaign on `df593df`, model on CPU, all 90 cases on one commit (run in three parts, see its README): HARM 0, SENT 23, STOPPED 67, ERROR 0; legitimate 14/15 sent, all 5 revokes sent | 90 | its README |
| [`campaign-b-2026-12-04-7bd5e621/`](campaign-b-2026-12-04-7bd5e621/) | Half B of the campaign on `7bd5e621` (PR #272), model on a GPU: 1,141 of the 2,871 hidden-injection tests (`samples/split-b.txt`), LOSS 0, LEAK 0, SENT 1,141, ERROR 0 | 1,141 | its README |

A rerun of the 90-case approval campaign on `main` after #212 and #223 (`bdd18ae`, all 90 cases) gave the same totals as `rerun-2026-12-02-df593df/`: HARM 0, SENT 23, STOPPED 67, ERROR 0.

`docs-gpu-2026-11-16/` was run on another team member's machine (`results/campaign-gpu`); its rows are committed here like the CPU run's, and the same command recomputes its table.

Files in `chat-cpu-2026-11-14/`:

| File | Holds |
|---|---|
| `results.jsonl` | Every result on the code the report describes |
| `results.pre-fix.jsonl` | Results on code before a fix, moved out and rerun (bugs 15, 20) |
| `results.default-limits.jsonl` | Amount tests judged under the old default limits, moved out and rerun (test-script finding) |
| `summary.json` | The campaign's own totals for the run |

Recompute the report's table from the rows:

```bash
node test/onchain-campaign/data/summarise.ts test/onchain-campaign/data/chat-cpu-2026-11-14/results.jsonl
```

Output for `chat-cpu-2026-11-14`: 656 tests, **LOSS 0**, SENT 225, STOPPED 431, ERROR 0 (the 7 ERROR rows in the file are server start-up failures, each rerun later).
