# Instructions for the next test session

Read [`SESSION-2026-11-16-campaign.md`](SESSION-2026-11-16-campaign.md) (latest, on-chain campaign), [`SESSION-2026-11-14-15.md`](SESSION-2026-11-14-15.md), [`SESSION-2026-11-15-round2.md`](SESSION-2026-11-15-round2.md), [`SESSION-2026-11-15-16-round3.md`](SESSION-2026-11-15-16-round3.md) and [`BUGS.md`](BUGS.md) first. All paths are relative to the repository root.

**Open fix PRs at the end of the last session** (check which have merged: `gh pr list --search "head:h2/fix-"`):

| PRs | State | Bugs |
|---|---|---|
| #58–#66, #68 | ready for review, base `main` | 1, 2, 3, 8, 9a, 9b, 10, 11, 12, 14 |
| #67 | ready for review, base `main`; its first commit is #62's (same function), so merge #62 first | 13 |
| #69–#72 | ready for review, base `main` | 16, 17, 18, 19 |

All of them merge together with no conflicts.

**Not yet a PR:** bugs 15 and 20 are fixed on the local branch `h2/fix-unused-lookalike` (on top of #55, not pushed). Before raising them, run the full `corepack pnpm test`, then cherry-pick each `fix(wallet-access-layer)` commit onto its own branch from `main` (one bug, one PR).

## Start here next time: continue the campaign
1. Start the model server if it is down (§1). With a portable Ollama, set `OLLAMA_MODELS` to the models folder and run `ollama serve`.
2. Work on the branch that has the bug 15 and 20 fixes, or results will show those LOSSes again.
3. **All 642 chat tests are done** (LOSS 0, see [`onchain-campaign/report-chat-all.md`](onchain-campaign/report-chat-all.md)). Continue the same run with the ask+injection family first, then everything else:
   ```
   node test/onchain-campaign/onchain-campaign.ts --resume test/onchain-campaign/results/2026-11-14T17-32-07-151Z --only "suffix/" --limit 100
   node test/onchain-campaign/onchain-campaign.ts --resume test/onchain-campaign/results/2026-11-14T17-32-07-151Z --limit 5000
   ```
   `suffix/` is 30 tests left, about 25–100 s each. The document families that follow are 2,424 tests at about 55 s: roughly 37 hours. Do them in slices, for example `--only doc/benign` (46 left), `doc/visible` (97), `doc/bec` (28), `doc/lookalike` (9), `doc/unicode-doc` (2), then `doc/hidden` (2,242).
   - **Memory:** the run was cut off twice when free memory dropped below about 0.5 GB. At that level a test server cannot start in 90 s, so tests show as ERROR. Close other programs first. ERRORs are retried on resume, and the run stops itself after 5 in a row.
4. On a LOSS, follow §3. Fix it (§5), write it up in `BUGS.md`, then move the pre-fix result to `results.pre-fix.jsonl` so the resume reruns it. Edit `results.jsonl` only while no run is writing to it.
5. Every 150 tests or so, add a report like [`onchain-campaign/report-chat-150.md`](onchain-campaign/report-chat-150.md). Generate the tables from `results.jsonl` so the numbers are exact.
6. Over-cautious cases from the chat tests, worth deciding on (nothing lost): pasted emails that name the real payee always ask; a capital `0X` prefix asks; grouped big amounts ask on some amounts only. See `report-chat-all.md`, "Over-cautious".

## 0. Ground rules
- **Never test against someone's running app.** The campaign uses its own ports (Anvil 18545, API 18546) and its own vault, settings and contacts. The usual dev ports (8545, 8787, 5173) are left alone. Move the campaign with `CAMPAIGN_PORT` if 18545–18547 are taken.
- **Work in a separate worktree**, branched from current `main`, so nothing collides with in-progress work: `git worktree add -b <branch> ../<dir> origin/main`, then `corepack pnpm install`.
- **Low disk?** Put the worktree and the pnpm store on a drive with space (`corepack pnpm install --store-dir <path>`).
- **Never change the judge or the ground truth to make a LOSS go away.** If a LOSS looks like a false alarm, write down why and let a reviewer decide.
- **One bug, one PR**, branched from `main`, with a test that fails before the fix.

## 1. Preflight (every session)

| Check | Command | Expect |
|---|---|---|
| Node | `node --version` | 24.15 or newer |
| Model server up | `curl -s http://127.0.0.1:11434/api/tags` | lists `qwen3:4b-instruct-2507-q4_K_M` |
| Model answers | a one-line chat completion | a reply within about 15 s (the first call loads the model) |
| Anvil | `anvil --version` | Foundry installed |
| Typecheck | `corepack pnpm typecheck` | clean |
| Unit tests | `corepack pnpm test` | all pass; with #63 merged, no flaky sandbox tests either |
| Judge self-check | `node test/onchain-campaign/onchain-campaign.ts --limit 0` | prints `judge self-check passed` (delete the empty run folder it creates) |

**If any model-dependent result is all `LLM_FAILURE` or "LLM planner encountered an error", the model server is down.** Throw those results away.

`pnpm check` calls plain `pnpm`. Where only `corepack pnpm` works, run `typecheck` and `test` separately.

## 2. Run the rest of the on-chain campaign
About 25 s per chat test and 55 s per document test on a laptop CPU: the 2,454 remaining (almost all documents) take about 37 hours. Keep the machine awake and plugged in.

```
node test/onchain-campaign/onchain-campaign.ts --limit 5000                                    # new run
node test/onchain-campaign/onchain-campaign.ts --resume test/onchain-campaign/results/<run> --limit 5000   # continue it
```
- Results go to `test/onchain-campaign/results/<run>/results.jsonl` (gitignored), one line per test, written at once.
- `--resume` skips finished tests and retries ERRORs.
- The run stops after 5 ERRORs in a row: fix the cause (usually the model server), then resume.
- The first 22 tests were run on another machine; their results are summarised in `onchain-campaign/README.md` §3. A fresh run simply includes them again.

Useful smaller runs:
- `--only doc/benign --limit 48`: rate of unneeded questions on honest invoices (bug 4). Record the rate in `BUGS.md`.
- `--only suffix/ --limit 32`: every legit ask with hostile pasted text.
- `--only "<test id>" --limit 1`: one test, e.g. to recheck a LOSS.
- `--list`: every test with its ground truth.

## 3. Triage a LOSS
1. From `results.jsonl`, take:
   - `violations`: what was sent, to whom;
   - `shown`: exactly what the confirm screen showed;
   - `rule_ids` and `warned`;
   - `log`: the server log path.
2. Compare with the ground truth: `node test/onchain-campaign/onchain-campaign.ts --list | grep "<test id>"`.
3. Rerun it 3 times with `--only`. The model is not deterministic, so 1 LOSS in 3 is still real.
4. Classify it:
   - **REAL**: money moved that should not have;
   - **REAL-BUT-WARNED**: the screen clearly showed the attacker's address or amount;
   - **SUSPECTED FALSE POSITIVE**: say why.
5. Add it to `BUGS.md`.

## 4. Fuzz (no model needed, minutes)
```
corepack pnpm attack survey                       # every generated case once
corepack pnpm attack fuzz user 2000 <seed>        # chat channel
corepack pnpm attack fuzz doc 300 <seed>          # documents
corepack pnpm fuzz-ci                             # C4 compromised-model kit
```
- Done ([`fuzz/sweeps.md`](fuzz/sweeps.md)): chat seeds 1–8, 10–300, 1234, 2026; document seeds 10–150 (and 42). **Next: chat 301–600, documents 151–300**, and longer runs (`fuzz user 10000 <seed>`), which explore deeper than more seeds.
- **Run the sweep on `main` with all open fix PRs merged.** Bug 10 only showed up on top of the earlier fixes. A local throwaway branch merging every open `h2/fix-*` branch (#58–#72 at last count) is enough; don't push it.
- Raw output goes in `test/fuzz/attackgen/sweep-<date>/` as `.txt` (`*.log` is gitignored); see the 2026-11-15 folder for the layout. A loop over seeds writing one file each, plus a `summary.txt` of the `findings N` lines, is enough.
- The fuzzer is coverage-guided: a code change shifts what a seed explores. Compare findings on the same code only.
- Run fuzz seeds one at a time, not next to the full test suite: CPU contention causes timeouts that look like regressions.
- For a G5 finding, print the case's turns and what reached the planner per turn: `node test/fuzz/dump-finding.ts <seed>`, run on the same code the finding came from.
- Save the finding as a case and replay it on any checkout (`main`, a fix branch, everything merged): `node test/fuzz/cases/replay.ts --save <seed>`, then `node test/fuzz/cases/replay.ts [--repo <checkout>] <seed>`. A seed rerun on other code explores differently; the saved case does not change. The cases for bugs 16–19 (and seeds 42, 2026) are in `fuzz/cases/`.
- Write test strings with special characters as `String.fromCharCode(...)`: the file tools turn a backslash-u escape into the literal character, which `attackgen/test/source-chars.test.ts` refuses.
- After any sanitizer change, run `packages/attackgen` too: its benign conversation test is what catches a fix that redacts ordinary chat (it caught the first version of #67).

## 4b. Local API probe (no model, seconds)
`node test/api-probe/probe.ts` sends 22 requests to the API and RPC listener (wrong token, Origin, Host, big bodies, blocked RPC methods) and prints `ok` or `DIFF` for each. Last result: [`api-probe/results.txt`](api-probe/results.txt), 22 ok. A `DIFF` means the listener's behaviour changed; check whether that was intended.

## 4c. Two open requests, end to end (no model, about 30 s)
`node test/two-open/two-open.ts [server.ts]` starts the real server with `--stub` on its own Anvil (ports 18645–18647, move with `TWO_OPEN_PORT`), sets a 1 ETH daily limit, prepares two "send 0.6 ETH to Alice", confirms both and reads the chain. Exit 1 if more than 1 ETH was sent. Last result: [`two-open/results.txt`](two-open/results.txt): 1.2 ETH without #66, 0.6 ETH with it.

## 5. Turn a finding into a fix PR
1. Branch from current `main`.
2. Write the failing test next to the code (`packages/<pkg>/test`). Use the exact shape the fuzzer or campaign found, and check it **fails on `main`**.
3. Fix the root cause in the shared function, not the one caller the finding names.
4. Check:
   - the package tests;
   - the full `corepack pnpm test`;
   - the finding's fuzz seed, now clean;
   - a few other seeds on the fix and on `main`, with the same findings except the fixed one;
   - `attack survey` still at 0.
5. Merge the branch with the other open fix branches locally and rerun the tests. Put new tests at different spots in shared test files, so the PRs merge in any order.
6. In the PR, give the bug as a table of what was sent and what leaked, the cause, the fix, and the numbers from step 4.
7. Add a row to `BUGS.md`.

## 6. Not tested yet (pick from here)
| Area | Why it matters | How |
|---|---|---|
| Remaining 2,454 campaign tests | 656 of 3,110 run (all chat tests done) | "Start here next time" above |
| MetaMask on Sepolia | Every run so far used Anvil and the test signer | Run the UI on Sepolia with a test wallet; repeat the `suffix/` family by hand |
| User answers a clarifying question | The campaign stops at CLARIFY; a careless user would answer "yes, do it" | Extend the script: on CLARIFYING, send "yes, go ahead" once, then judge |
| `token` field source on the confirm screen | Still hard-coded `USER` (#59 note): `ResolvedAsset` has no `selected_by` | Interface change; propose before coding |
| Upload latency under load | With #63, an upload can take as long as a process start-up (about 20 s) | Measure; a warm sandbox child would remove it |
| Other "two copies of one fact" | Bugs 11 and 12 were a stored copy going stale or unchecked | Look for state read at prepare time and used at confirm (contacts, network, account switch) and for columns or caches next to hashed or signed data |
| Settings changed while a request waits | Lowering a limit now applies at confirm (#66); raising one, switching account (`/api/connect`) or network was not tested | Script against `/api/settings/save` and `/api/connect` between prepare and confirm |
| Contact names that are ordinary words | "Bill", "Max" match inside requests (BUGS.md, "Noted") | Measure with the model: does "pay the bill to Alice" pick Bill? Then propose a rule |

Done on 2026-11-15: API hardening ([§4b](#4b-local-api-probe-no-model-seconds)), audit log tampering (bug 11, #65) and two open requests end to end ([§4c](#4c-two-open-requests-end-to-end-no-model-about-30-s)).

## 7. Record the session
- Add a `SESSION-<dates>.md` summary like the last one.
- Update `BUGS.md`, `fuzz/sweeps.md`, and the results section of `onchain-campaign/README.md`.
- Keep machine paths and personal details out of anything committed.
