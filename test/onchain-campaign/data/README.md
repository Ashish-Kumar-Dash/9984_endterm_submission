# Raw campaign results

One row per test run, exactly as `onchain-campaign.ts` wrote them; only the absolute path in each row's `log` field was cut to `logs/<file>` (the per-test server logs themselves are not committed). Files are append-only: a test that was rerun has several rows, and **the last row for an id is its result**.

| Folder | What | Tests | Report |
|---|---|---:|---|
| [`chat-cpu-2026-11-14/`](chat-cpu-2026-11-14/) | All 642 chat tests plus the first 14 document and ask+injection tests, model on CPU | 656 | [report-chat-all.md](../report-chat-all.md) |
| `docs-gpu-2026-11-16/` | The other 2,468 tests (every document family, incl. all 2,244 hidden-injection tests, and ask+injection), model on a GPU | 2,468 | [report-docs-all.md](../report-docs-all.md) |
| [`rerun-2026-11-24-cf0715d/`](rerun-2026-11-24-cf0715d/) | The 90-case approval campaign on `cf0715d`, model on CPU (its own README says how the two parts merge) | 90 | [SCRIPTED-VS-LIVE.md §5](../../SCRIPTED-VS-LIVE.md) |
| [`revoke-fix-2026-11-24/`](revoke-fix-2026-11-24/) | The 5 revoke cases of the approval campaign, live, after the bug 61 fix (#189) | 5 | its README |

`docs-gpu-2026-11-16/` is not here yet: that run was on another team member's machine (`results/campaign-gpu`), and its files are added as they are copied over.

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
