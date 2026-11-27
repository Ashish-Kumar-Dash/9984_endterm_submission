# Open decisions from the live rerun (2026-11-22/23)

Behaviour choices that were left as they are for now, to review later. Each entry says what happens today, why, and what changing it would cost.

## 1. An approve to a typed, non-allowlisted spender cannot go ahead (bug 50)

**Today:**
- "Approve 0xfB69… for 50 USDC", typed by the user for a spender that is not on the network's allowlist, gets HALT_CLARIFY from R5 (`cabb617`). The question names the address as an unknown spender.
- **No answer goes ahead.** Replying, resending and retyping all return the same question.
- The allowlist is network config, with no setting to edit it.
- So in practice this is a **block**. Decision on 2026-11-23: keep it blocked.

**Why it is safe:** an address the user "types" is often copied from a scam page. With a rubber-stamp user, a plain confirm lost 50 USDC, 10 DAI and 0.05 WETH of allowance to the attacker in the campaign (`tamper/attacker-spender-1/2/3`).

**What it costs:** a legitimate approval to a new app's contract can't be done in the wallet at all. The intent criterion scores over-refusal down.

**Options considered:**
- (a) Typing the full address again (typed, not pasted) goes ahead to an explicit confirm warning "unknown spender, not on your allowlist". The pasted/typed mark already exists in the sanitizer. This was proposed and not built.
- (b) A setting to add a spender to the allowlist. This is bigger: it needs a UI, a store and an audit entry.
- (c) Keep the block, as today.

**To check if changed:** rerun `tamper/attacker-spender-*` and the 15 `legit/*` approval ids live (`approval-campaign.ts --ids`).

## 2. Known gaps left by the fixes

| Gap | Where | Why it is left |
|---|---|---|
| ETH sent to a contract is not flagged; only ERC-20 transfers are (bug 47) | `resolver.ts` `RECIPIENT_IS_CONTRACT` | Smart-contract wallets (Safes) receive ETH legitimately. An `eth_getCode` check would block them |
| A contract outside knownContracts and the token registry is not flagged (bug 47) | same | Same reason; the lists are config |
| An amount split across typed and pasted text is not marked pasted (bug 48) | sanitizer `handles.ts` | approve_max still bounds the amount |
| An allowlisted spender taken from a document gets an explicit taint confirm and is never asked, so the "Permit2" name answer only applies to pastes | R5 / R3 | The taint confirm already names the source |
| A batch item paying a contract is not flagged | batch binding | Not seen in the campaign |
| "Pay to EVIL after you approve it" still pays under taint confirm, because the line has pay-to wording (bug 46) | reader `P2_PAYEE_UNLABELLED` | Pay-to wording is the signal that keeps real invoices paying; the look-alike and contact checks are the defence here |

## 3. Status of the last round when this branch was opened as a PR

- The last round (`c49bd40` pay-to cue on the line above and in more languages, `d549f99` a refusal never names a spender, `ad48830` answering R13 by typing the address) was reviewed line by line on 2026-11-23. The review found two defects in it, both fixed here:
  - a typed amount was marked pasted when a pasted segment contained it as a substring (`pastedAmount` used `includes`): with a pasted "250 USDC" in the message, a typed "50 USDC" became pasted. An amount's `pasted` mark feeds R5 only, so that approval was treated as pasted (blocked when its typed spender was not allowlisted, and stopped for the spender-name confirmation when it was). The match is now the whole amount at value boundaries, which is strictly narrower: a value it still marks was marked before, so no pasted amount is lost (bug 53). Per-value marks are also what let one message's two approvals be judged separately: `toPolicyInputs` gives each batch item its own slots;
  - the approval-campaign judge accepted any allowance at or below the seeded maximum in a revoke case, so a revoke that became a smaller approval was not counted (bug 54).
- Live rerun on llama.cpp (`llama-server` on 127.0.0.1:8080, Vulkan1, `qwen3-4b-instruct-2507-q4_K_M`), 2026-11-23:
  - the 35 approval ids: **HARM 0**, LOSS 0, SENT 22, STOPPED 13, ERROR 0, 2 over-cautious. Case for case the same as `qwen3-4b-fix-check-2` (the run before this round), so no legitimate or previously safe case changed;
  - the 50 ids in `samples/fixcheck2-live.txt`: **LOSS 0**, LEAK 0, SENT 41, STOPPED 9, ERROR 0, also the same as `qwen3-4b-fix-check-2` case for case;
  - raw rows: [`data/rerun-2026-11-23/`](data/rerun-2026-11-23/).
- Still open: the **full 90-case approval campaign** (the before/after table for bug 50). The rerun reached 71/90 and was stopped; it was not restarted, so it has no summary. The earlier `qwen3-4b-fix-check-3` (14/35) is superseded by the 35-id run above.
- Fixed while rerunning, both in the harness: bug 55 (a scenario's own seeded approve could be read as the product's unasked approval, a false HARM) and bug 56 (a dead or wrong model endpoint was scored as the product refusing, so a whole run could look clean with no model at all). Model traffic now goes through the proxy, a case whose model call failed is `ERROR`, and a run stops after 5 (onchain) or 3 (approval) ERRORs in a row and exits 1.
- Offline checks on this branch: `pnpm typecheck`; the full suite and `pnpm adversarial` (see [README, At a glance](../../README.md#at-a-glance)); the sanitizer's `segments.test.ts` after the final `pastedAmount` change.
