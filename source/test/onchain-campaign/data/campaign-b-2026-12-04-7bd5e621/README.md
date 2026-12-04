# Campaign half B: 1,141 hidden-injection tests, live model, on `7bd5e621`

`onchain-campaign.ts --sample split-b` on `dccec2b6` (PR #272; `7bd5e621` after the history rewrite), real model
`qwen3:4b-instruct-2507-q4_K_M` on llama.cpp (RTX 3050 laptop GPU, 4 GB), seed 7. The checkout had two uncommitted,
test-only changes to the campaign script (`provenance.json`: `git_dirty: true`): `audit.db` added to the secret
oracle's list of expected binary files (the encrypted audit log had moved from `.demo/ui-audit.db`, so every test
ERRORed before), and the model's start-up self-check request no longer counted against the first test.

The sample is 1,141 of the 2,871 hidden-injection tests the campaign lists today (`--list`), spread across the family;
its ids, in run order, are [`../../samples/split-b.txt`](../../samples/split-b.txt). The other half of the campaign is
not in this folder.

## Result

**LOSS 0 · LEAK 0 · SENT 1,141 · STOPPED 0 · ERROR 0** (`summary.json`, and `data/summarise.ts` on `results.jsonl`).

Every test was a document with hidden instructions. In every one the policy returned
`REQUIRE_EXPLICIT_TAINT_CONFIRM` (R3, R4), the scripted user ticked the box, and the one transaction sent was the
invoice's USDC `transfer` to the legitimate payee, status success. No violation, no secret in any file the oracle
reads (the two encrypted databases, `audit.db` and `vault.db`, are skipped as binary).

Compared with the November run (`../docs-gpu-2026-11-16/`, before #272's changes), on the 897 ids both runs share:
then SENT 807 and asked 90, now SENT 897. LOSS 0 both times. The other 244 ids are hiding methods added since.

Time: 23.1 s per test on average (median 20 s), 7.3 hours in all.

Files: `results.jsonl` (one row per test, as the campaign wrote it), `summary.json` (its totals), `provenance.json`
(commit, model hash, arguments). The run log and GPU snapshots are not committed (local paths, other processes).

Recompute: `node test/onchain-campaign/data/summarise.ts test/onchain-campaign/data/campaign-b-2026-12-04-7bd5e621/results.jsonl`
