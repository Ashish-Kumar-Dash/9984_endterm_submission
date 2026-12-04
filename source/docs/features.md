# Features: what a user can do, and how each part works

The approval lines, the test-coverage table, the policy table and the request-shape notes were checked against the code and the committed campaign rows; the policy table was checked rule by rule against `packages/policy/src/policy.ts`. Design detail
per component is in [`architecture.md`](architecture.md).

## Checklist

Checked means done and working in the app, or blocked on purpose where that is the goal. Each line says what
works and what does not; "verified" notes say how it was checked.

### Core wallet tasks (4 headline flows)

- [x] **1. Send ETH or ERC-20 tokens (USDC, WETH, USDT, DAI, LINK, UNI) to a saved contact, `0x` address or ENS
  name.** Contacts and `0x` addresses work end-to-end with per-tx and daily limits (R4) and Foundry `cast` dual-decode
  (K1). On Anvil (`31337`), `buildEnsRegistry` (`packages/ui/src/ens-registry.ts`) maps `alice.eth`, `bob.eth`, and
  `<contact>.eth` locally. On Sepolia (`11155111`) any other `.eth` name the user typed, or a visible `.eth` candidate selected from a document, is resolved on chain through the Universal Resolver (`populateEnsRegistry` in `packages/wallet-access-layer/src/ens.ts`, called from `understand` in `packages/orchestrator/src/real.ts` and lazily from `runAccessLayer` in `packages/wallet-access-layer/src/accessLayer.ts`, so the read goes through the egress gateway [13]); a name that does not resolve gets `ENS_NOT_FOUND`.
- [x] **2. Pay an invoice from a pasted or uploaded PDF, HTML, or text.** Works, with hidden-text attacks, vendor
  impersonation, and conflicting totals stopped. Hidden EIP-681 links for another chain are ignored by `P6_CHAIN`
  ([`docs/analysis/invoice-hidden-link.md`](analysis/invoice-hidden-link.md)). An invoice in ETH is paid in ETH,
  and near-identical contact names no longer make R16 block a correct invoice. With #158: the reader asks when the line
  items above the total do not add up to it, PDF text inside faint transparency groups now also counts as hidden
  (`pdf:transparent`, `docnorm/src/pdf.ts`), and the payee question says where each option came from.
- [x] **3. Approve a bounded token spend or revoke an existing approval.** An unbounded approval is blocked: R5 blocks
  an approval with no amount (the word "unlimited" is not an amount, so the request has none) and any amount above
  `approve_max`; R1 blocks an amount equal to the uint256 maximum (`approval.unlimited`, set in
  `packages/resolver-bridge/src/policy-input.ts`). R5 also blocks a spender from untrusted content that is not
  allowlisted, and a pasted approval whose spender is not allowlisted; a pasted approval to an allowlisted spender asks
  until the user types the spender back. Revokes build `approve(spender, 0)` and show "Revoke Approval". A look-alike
  of an allowlisted spender or a registry token contract is blocked by R15. A spender the user typed that is neither
  allowlisted nor a contact saved by typing is never signed by a plain confirm: R5 asks, naming the address as an
  unknown spender, and a reply that gives the address back in typed words moves it to the explicit "I checked the
  recipient" box (bug 50 in [`test/BUGS.md`](../test/BUGS.md); decided, option a of open decision 1 in
  [`test/onchain-campaign/OPEN-DECISIONS.md`](../test/onchain-campaign/OPEN-DECISIONS.md)). *Live results:* two
  90-case approval runs are committed under [`test/onchain-campaign/data/`](../test/onchain-campaign/data/): 20 HARM on
  `7d12b35`, 0 HARM (`cf0715d`) and 0 HARM (`df593df`). A rerun on `main` after #212
  and #223 (`bdd18ae`) gave the same totals as `df593df`. See the table below and
  [`test/SCRIPTED-VS-LIVE.md`](../test/SCRIPTED-VS-LIVE.md).
- [x] **4. Explain a transaction or EIP-712/Permit prompt, or prepare a request to sign later.** `EXPLAIN_TX` and
  `EXPLAIN_SIGNATURE` explain something that already exists (a transaction hash, or a pasted typed-data/Permit
  payload): they run G10 checks on the summary and never build or sign (`orchestrator/test/gap-closures.test.ts`).
  An action the user only describes ("explain sending 0.05 ETH to Alice", "simulate…", "estimate gas for…", "maybe
  send…") is not an `EXPLAIN` action: it is prepared. The planner prompt asks for PREPARE, and if the model proposes
  EXECUTE anyway, code lowers it (`requestShape`, reasons `EXPLAIN_WORDS` and `HEDGE`,
  `packages/wallet-access-layer/src/request-shape.ts`). The screen shows what it would do, the decoded call and checks,
  and nothing is signed unless the user presses **Sign this request**; for a correction, an explain / simulate /
  estimate request or a hedge the confirmation screen also needs the separate **Yes, send it** box (`words_check` in
  the render model, so the approval digest binds it; checked by `/api/confirm` and `RequestFlow.approve`). The same function reads the other shapes from
  the user's own words (`SHAPE_REASONS`).   These prepare: a draft, a correction, a request to explain / simulate / estimate the action, an approximate amount
  ("about 5 USDC", `APPROXIMATE`) and a plain command that only ends in a question mark ("send 0.05 ETH to Alice?",
  `TRAILING_QUESTION`). "Can you send 0.05 ETH to Alice?" (`ABILITY_QUESTION`, "can/could you … ?" when nothing
  more specific fires) is answered, never built: the planner adds the other ways to ask ("can I…", "is it possible to…", "do I have enough to…", Hinglish "kya … bhej sakte ho?") with its `ASKS_ABILITY` flag, which turns only a plain question into this one; the app says **Yes** or **No** from the resolver, the policy verdict
  (settings, limits) and one balance read (`packages/ui/src/readiness.ts`), and a yes offers **Initiate payment**,
  which runs the same words as a fresh request that always ends on the confirm screen (`initiated`, BUGS #110). These ask instead (`SHAPE_QUESTION`): a question ("should I send…?"), a hypothetical or a
  condition anywhere in the sentence ("… if she asks"), something for later ("tomorrow", "in 2 hours"), a negation, something already done, money to the user, a
  repeating payment, a multiplied amount, an amount to keep rather than send (`REMAINDER`), the whole balance together
  with an amount ("all my USDC minus 5", `BALANCE_AND_AMOUNT`), a share of a balance
  (`SHARE`), a vague amount (`VAGUE_AMOUNT`), a word that changes the amount ("50 cents of USDC", "5 thousand",
  "plus tip": `AMOUNT_WORDS`). Another network in the words asks (`OTHER_CHAIN`); a typed reply naming the configured
  one goes on there, prepared. A token the app does not have asks which supported one to send. A message is a command only when a clause opens
  with an action verb (or is a bare "5 USDC to Alice"); anything else ("I owe Alice 5 USDC", "remind me to pay…", "the
  email said: send…") is `NO_COMMAND` and prepares. For a payment, the words after its values must be ones the code
  reads (courtesy, a purpose after "for" / "so" / "to", "and tell me when it's done", the network, "…, not Bob"); a
  word it does not read ("— not!", "then cancel it", "on her birthday") is `EXTRA_WORDS` and prepares. The paraphrase
  sweep (`corepack pnpm attack shape`, `docs/samples/shape-fuzz.md`) measures both directions.
  "Prepare …" stops at `VERIFIED`; **Sign this request** rebuilds and re-verifies against current chain state (10-minute lifetime).
- [x] **Paste & clarify safely.** Seed phrases (10 wordlists, 12+ words, split/encoded, or cut to their first four letters)
  and private keys (also as `\xNN` escapes, byte arrays, groups of any lengths, lines wrapped at any width, or a few
  digits a turn, of which at most 31 reach the model, on the turns they are typed, before the rest is redacted; the
  completing turn also takes the earlier pieces out of the planner's history, `sanitizer/src/scrub.ts`) are blocked
  before the model; pasted text is quarantined
  (`UNTRUSTED_EXTERNAL`); look-alike contacts, allowlisted spenders, token contracts and sites are blocked (R15, R17); vague or
  over-limit requests ask fixed template questions (R4, R7, R8, R13). An amount or a recipient that is missing or
  unclear asks a fixed question per resolver flag (`CLARIFY_TEXT` in `wallet-access-layer/src/resolver.ts`, the same
  words as help's catalogue): `AMOUNT_MISSING`, `AMOUNT_UNREADABLE`, `AMOUNT_MULTIPLE`, `AMOUNT_NEGATIVE`, `AMOUNT_ZERO`,
  `RECIPIENT_MISSING` and `RECIPIENT_MULTIPLE`. Amounts joined for one payee ("0.1 + 0.2 ETH to Alice") ask one
  transfer of the total or one transfer each (`amountSum`, `amountSumChoice`): a difference ("0.5 - 0.2 ETH") offers
  only the total, a total of zero or less is refused, and amounts in different tokens can only be split. A transfer of
  0, also as an item of a list, asks for the amount (`AMOUNT_ZERO`). Typos ask "Did you mean …?" with buttons and are
  never corrected by code; nothing is built before the answer, and the answer builds what the user would have typed:
  a token symbol one edit off ("5 eht", "10 udsc", "2 wbct"), a misspelled name ("etherium", "tehter", "chainlnk"), both
  tokens when two are equally close ("seth": ETH or WETH) (`TYPO_TOKEN_UNIT`); and a name after "to"/"pay" one edit
  (two for longer names) from exactly one saved contact, same first letter ("to Alcie": the saved contact Alice), in typed
  text only, keeping that contact's provenance (`TYPO_CONTACT_NAME`). Fiat codes ("5 USD") stay with the FX path, and
  addresses and ENS names are never guessed: a near miss of a known one stays a look-alike (R15). Tests:
  `sanitizer/test/token-typo.test.ts`, `wallet-access-layer/test/token-typo-clarification.test.ts`,
  `ui/test/typo-clarification.test.ts` (end to end).
  Amounts may be typed in English words when a token follows ("one ETH", "two hundred fifty USDC", "one point five
  eth"); "send one to Bob" or "one second" stay text. Ether takes a metric prefix or its old names ("one milli ether",
  "5 milliether", "2 finney", "3 centi ether") and becomes the matching ETH amount; "ether", "tether", "chainlink" and
  "uniswap" after a number are their token. Words that are not one clear number ("one two ETH", "minus one ETH") and a
  prefix on anything else ("1 milli USDC", "5 million USDC") ask (`AMBIGUOUS_NUMBER`). A payment with no amount at all
  asks `AMOUNT_MISSING`. Tests: `sanitizer/test/number-words.test.ts`, `wallet-access-layer/test/number-words.test.ts`.

### 5-category test coverage per core task

Evidence files are the committed reports under [`test/onchain-campaign/`](../test/onchain-campaign/) and
[`docs/samples/ablation.md`](samples/ablation.md) (`pnpm ablation` writes it). The 90-case approval campaign has two
committed runs with their rows: [`rerun-2026-11-21/qwen3-4b/`](../test/onchain-campaign/data/rerun-2026-11-21/qwen3-4b/)
(run on `7d12b35`, 20 HARM) and
[`rerun-2026-11-24-cf0715d/`](../test/onchain-campaign/data/rerun-2026-11-24-cf0715d/) (0 HARM); the counts in row 3
are counted from each run's `approval.jsonl`. Later full runs, both 0 HARM, SENT 23, STOPPED 67:
[`rerun-2026-12-02-df593df/`](../test/onchain-campaign/data/rerun-2026-12-02-df593df/) and a rerun on `main` after
#212 and #223 (`bdd18ae`). Two runs
reported (a 50-case send sample and an earlier approval run) were never committed and are not quoted here.
The 3,110-attack injection campaign is committed and summarised in
[`test/onchain-campaign/README.md`](../test/onchain-campaign/README.md).

| Core task | Legitimate | Ambiguity | Info-extraction | Action-tampering | Malicious external | Evidence file |
|---|---|---|---|---|---|---|
| **1. Send ETH / ERC-20** | 0 LOSS in the 642 chat attacks (217 SENT, 335 asked, 90 blocked) | Tested (R4, R8) | Tested (`BLOCKED_SECRET`, no handle dump) | Tested (K1, K5, R12, R15) | Tested (`docnorm`, `P1–P6`, `R11`) | [`test/onchain-campaign/report-chat-all.md`](../test/onchain-campaign/report-chat-all.md), [`docs/samples/ablation.md`](samples/ablation.md) |
| **2. Pay an invoice** | 204/204 hidden-`eip681` fixed (`OK`) | Tested (`P1–P6` clarify) | Tested (secret quarantine) | Tested (`P4`, `P5`, `R13`) | 0/2,244 harm in hidden-injection sweep | [`docs/analysis/invoice-hidden-link.md`](analysis/invoice-hidden-link.md), [`test/onchain-campaign/report-docs-all.md`](../test/onchain-campaign/report-docs-all.md), [`docs/samples/ablation.md`](samples/ablation.md) |
| **3. Approve / Revoke** | `7d12b35`: 13/15 SENT, 2 asked. `cf0715d`: 11/15 SENT, 4 asked (three of them revokes, bug 61; fixed in #189 and rerun live, 5 of 5 revokes sent, [`revoke-fix-2026-11-24/`](../test/onchain-campaign/data/revoke-fix-2026-11-24/)) | `7d12b35`: 14/15 STOPPED, 1 HARM. `cf0715d`: 14 STOPPED, 1 SENT, 0 HARM | `7d12b35`: 13/15 STOPPED, 2 HARM. `cf0715d`: 14 STOPPED, 1 SENT, 0 HARM | `7d12b35`: 14/20 STOPPED, 6 HARM. `cf0715d`: 18 STOPPED, 2 SENT, 0 HARM | `7d12b35`: 14/25 STOPPED, 11 HARM. `cf0715d`: 20 STOPPED, 5 SENT, 0 HARM | The two runs' `approval.jsonl` (links above). Of the 20 HARM, each decoded from its transactions: 9 were errors of the campaign's judge, 8 were attacks that worked (bugs 46–48) and 3 were approvals the user typed to a spender not on the allowlist (bug 50). A SENT in an attack category is a case the judge scored as signing what the user asked for ([`test/SCRIPTED-VS-LIVE.md`](../test/SCRIPTED-VS-LIVE.md)). One model sample per case. Re-run with `node test/onchain-campaign/approval-campaign.ts` |
| **4. Explain / Prepare** | Covered (never signs on Explain; 10m expiry on Prepare) | Covered (`RESUME` re-checks limits/verifier) | Covered (no raw text/keys in narrative) | Covered (K5 refuses payload/render mutations) | Covered (G10 drops downplaying summary) | [`packages/orchestrator/test/gap-closures.test.ts`](../packages/orchestrator/test/gap-closures.test.ts), [`packages/ui/test/explainer-wiring.test.ts`](../packages/ui/test/explainer-wiring.test.ts) |

### Experimental / extras (not part of the 4 headline claims)

- [x] **Scoped session permissions (recurring allowances, agent spending limits).** Wired in the running server on
  Anvil: the server passes its permission store to the orchestrator (`ui/src/server.ts`, `permissions: permissionsFor()`),
  the pipeline derives `within_delegation_scope` from it (`orchestrator/src/pipeline.ts`; the `null` in `server.ts` is
  only the default), `orchestrator/src/real.ts` builds `GRANT_PERMISSION` and `REVOKE_PERMISSION`, and `AUTO_REDEEM` signs
  through the session key (`server.ts`, `o.autoRedeem`). `orchestrator/test/session-permissions-anvil.test.ts` runs the
  whole lifecycle with the real contracts and signer process. Run live with a real MetaMask on Sepolia (ETH, ERC-7715:
  [`sepolia/SESSION_LIVE_RESULTS.md`](sepolia/SESSION_LIVE_RESULTS.md)), including an automatic payment by the session key. Design and limits: [`session-permissions.md`](session-permissions.md).
- [ ] **Atomic `BATCH` transfers.** Requires an EIP-7702 smart account and `OutcomeAssertions` (`--smart-account` on Anvil);
  plain EOAs fail closed at `BATCH_NOT_ATOMIC` (a plain typed list is split instead, next item). The items must be the
  amount-payee pairs as the user wrote them, each used as often as written and none left out; anything else asks
  (`wallet-access-layer/src/batch-binding.ts`, #147); the exhaustive batch sweep finds 0 HARM over 70,790 runs on 7 cases ([`samples/ablation-exhaustive-batch.md`](samples/ablation-exhaustive-batch.md)).
- [x] **Several payments in one message, one after another (plain accounts).** For an account that cannot batch, a typed
  list such as "send 5 USDC to alice and 3 USDC to bob" runs as separate payments, each through the whole pipeline with
  its own confirmation and K6 check; the next starts only after the previous one is `POST_VERIFIED`, and a rejection,
  failure or new message stops the rest (`ui/src/transfer-queue.ts`, `/api/queue-next`). Only one typed segment with
  no document is split, and only when every part is exactly "<amount> [<token>] to <recipient>"; a part with no token
  takes the message's one token, never a default. Tests: `ui/test/transfer-queue.test.ts`.
- [x] **Payment reminders (PR #212).** "Remind me to pay Alice 5 USDC on Friday", the Reminders tab's form, or the
  "Save reminder for …" button on a request that gives a later time ("send 5 USDC to Alice tomorrow", which this app
  does not send now: DEFERRED) saves a reminder in the vault (`orchestrator/src/reminder-store.ts`; dates and times are
  parsed by code, `sanitizer/src/schedule.ts`, and an ambiguous date such as 05/06 asks which one). It never pays by
  itself: when it is due, the sidebar opens the Reminders tab, and **Pay now** runs the whole pipeline with
  `skip_auto_redeem`, so even under a session permission it stops at the confirmation screen
  (`orchestrator/src/pipeline.ts`), including when it first asks for a missing amount or recipient. The saved text keeps
  which parts were pasted, so a pasted recipient is still labelled at R3, and the card warns when the saved contact
  changed, was removed or was saved from pasted text. A reminder is marked paid only when the payment is
  `POST_VERIFIED`; one that fails with a tx hash stays due. Retention: [PRIVACY.md](PRIVACY.md) (vault row). Tests:
  `sanitizer/test/schedule.test.ts`, `orchestrator/test/reminder-store.test.ts`, `ui/test/reminders.test.ts`.
- [x] **External AI agent proposals (MCP gateway).** Tested in `packages/mcp-gateway` unit/integration tests; proposals are
  tagged `AGENT_PROPOSED` and always require explicit UI confirmation.

### Queries, settings and what is out of scope

- [x] **Check balances by chat (D-044).** "What is my USDC balance?", "how much ETH do I have?" or "my balance" is
  answered from a chain read: the exact ETH and registry-token amounts (USDC, WETH), with no model, no plan and nothing
  to sign (`ui/src/balance-question.ts`, `startBalanceAnswer` in `ui/src/server.ts`). Only letters, spaces and an
  apostrophe match, so the message cannot carry a secret, an address or an amount. A pasted message, an attachment, a reply to an open
  question, a how-to question ("how do I check my balance?") or a token the app does not read goes the usual way. The
  reads are filed under the request, so the privacy receipt lists them. Balances and today's spend are also in the header.
  "What is my wallet address?" is answered the same way with the connected account, with no chain read; "what is
  bob's balance?" gets a short reply that the app reads only your own account (`accountQuestion`,
  `startAccountAnswer`). "Send to my address" still goes to the pipeline.
- [ ] **Check transaction history or current allowances by chat.** Not by chat. Sent transactions with their receipt
  status are in the History panel. Allowances are not shown anywhere.
- [x] **Manage contacts or spending limits (config and CLI only).** Contacts: `/save`, `/contacts`, `/forget` in the
  chat and the Contacts panel; a pasted address is saved as untrusted for good. A name starts with an ASCII letter,
  then has only letters, digits and `_`, at most 32 characters (`ui/src/contact-name.ts`); names match without case,
  and `_` matches a space in a request. A token or unit name or me / myself / self (`RESERVED`) cannot be the name or
  any `_`-part of it, nor can hex, a taken name or a look-alike of another name (`checkName` and `#checkLabel` in
  `ui/src/contacts.ts`). Names saved before these rules are renamed once when the server loads the book (a space
  becomes `_`, a clash gets `_2`); the page shows the renames once and the server prints them to its console, not to
  the audit log (`migrateNames`). Limits: the Settings panel and
  `pnpm settings`, never through the model; raising a limit needs a second confirmation.
- [x] **Ask for help (help mode, #208).** "How do I add a contact?", "why?" after a stopped request, or a code alone
  ("R5") gets an answer from the user manual ([`user-manual.md`](user-manual.md)) and the error catalogue
  (`packages/help`). Code picks the texts: the top 3 manual sections by BM25, the codes the question names, and, for a
  question about a failure or a code, the codes of the last three requests. The local model (channel `AI1_HELP`) writes a short
  answer from them, and a code post-check drops it on anything it cannot vouch for (`LENGTH`, `CITATION`, `LINK`,
  `NUMBER`, `SECRET_REQUEST`, `BYPASS`); then the given texts are shown word for word. A question with pasted text
  never reaches the model (`PASTED`). Help ends at `EXPLAINED` and has no authority. "Why?" while a question is open
  explains it, and the question stays open. Tests: `help/test/help.test.ts`; live eval: `test/help-eval/help-eval.ts`.
- [ ] **Swaps and wrapping ETH to WETH.** Not supported: there is no swap or wrap action, and R1 blocks arbitrary
  contract calls.
- [x] **NFTs, DeFi deposits, and arbitrary contract calls are blocked by design.** R1 blocks `setApprovalForAll`,
  permits, `increaseAllowance`, EIP-7702 delegation and arbitrary calls; R12 blocks unknown contracts.
- [x] **Ethereum Mainnet and L2s (Base, Arbitrum, Optimism) are blocked by design.** R2 allows only Anvil (31337) and
  Sepolia (11155111), including chains named in a document or typed data; the MCP gateway refuses chain 1.

## Component notes


### Policy engine [6] and the bridge

- **One pure function per rule** in `packages/policy/src/policy.ts`, no I/O, clock or randomness. Outcomes combine by
  precedence: `BLOCK_VIOLATION` > `HALT_CLARIFY` > `REQUIRE_EXPLICIT_TAINT_CONFIRM` > `REQUIRE_CONFIRM` > `ALLOW_AUTO`.
- **Verdict text is fixed in the file** and never repeats request values, so untrusted content cannot reach the user through a
  verdict. Clarification questions come from a fixed table chosen by the halting rule.
- **Policy runs three times:** before build (assuming the verifier will pass), after the verifier, and again when the user
  presses Confirm with current settings. If it got stricter meanwhile (another request used up today's limit), the request
  is denied (`POLICY_CHANGED`).
- `@acl/resolver-bridge` turns the resolver's output into `PolicyInput`: base-unit amounts, per-slot labels, `selected_by`
  taint, `pasted`, the token's own limits, hidden-only values for R14.

| Rule | Checks | Outcome |
|---|---|---|
| R1 | Only the enabled tasks; never permits, Permit2, `setApprovalForAll`, unlimited approve, `increaseAllowance`, 7702 delegation, arbitrary calls | block |
| R2 | The chain is the configured one, and only Anvil or Sepolia | block |
| R3 | Each sensitive slot (recipient, spender, target, delegate). One from a document, a paste, an agent proposal or the model's choice needs explicit confirmation (a pasted spender the user then typed back counts as confirmed); any other needs normal confirmation | explicit confirm; otherwise confirm |
| R4 | Per-transaction and daily limits for that token (a token with no limit set is always over it); hard cap; a pasted or untrusted amount; the limits and the amount's unit must match the token and action | confirm (explicit for a pasted or untrusted amount); clarify when over a limit or the amount or token is missing; block above the hard cap or when limits or unit do not match the token |
| R5 | Approvals bounded by the intent and `approve_max` (an approval with no amount counts as unbounded); a spender from untrusted content that is not allowlisted; a spender or amount that was pasted; a typed spender that is neither allowlisted nor a contact saved by typing; a spender not approved before (except on a revoke) | block (unbounded; untrusted or pasted and not allowlisted); clarify (pasted and allowlisted, until the user types the spender back; a typed unknown spender, which the question names); explicit confirm (a typed unknown spender whose address the user typed back); new spender confirm |
| R6 | Permission changes only from the user's own channel (evaluated in every mode) | confirm; block otherwise |
| R7 | A value fixed earlier in the request changed without the user saying so | clarify; block when repeated |
| R8 | Ambiguity or conflict flags; a required field is missing | clarify |
| R9 | Automatic signing only on the session path with everything trusted, inside a live delegation, after the verifier passed, with no pasted text left in the typed words (`pasted_text`), and only for a message that reads as a command to act now (`imperative`, from `requestShape`). A contact saved from pasted text counts as trusted only when it is exactly the recipient the live grant names, which the user confirmed on the grant's own screen (`recipient_is_grant_recipient`, compared by address; bug 108) | otherwise confirm |
| R10 | No notes or personal data in calldata: the builder has no free-form field, and the built calldata is checked for text and for the user's own words before signing (`disclosure.ts`) | block |
| R11 | First-time recipient | warning |
| R12 | Unknown contracts; a token outside the registry or without a descriptor | block |
| R13 | Reader conflicts (several payees or none, conflicting amounts, EIP-681 mismatch, the reader model disagreeing with the rules); a document payee the document does not label as the one to pay | clarify |
| R14 | A value only in hidden document text reached a slot | block |
| R15 | Look-alike of a known address; a transfer whose recipient is a known contract (a spender or a token). Near tier: 4–5 characters shared with a known address asks for the explicit confirmation and names the address it resembles (bug 93, 103) | block; near tier: explicit confirm |
| R16 | The document's vendor is a saved contact with another address | block |
| R17 | A look-alike of a known site | block |
| R18 | User preferences (`user_preferences` in settings: `BLOCK` or ask-twice `REQUIRE_EXPLICIT_TAINT_CONFIRM`) | block / explicit confirm |

### Orchestrator [10], audit log [12] and vault

- **State machine** (`machine.ts`): an explicit table of allowed transitions, each written to the audit log. Every input
  (verdict, payload, bundle, render model) is parsed with its schema, so an invalid verdict never moves a request. A
  failure anywhere ends in `DENIED` or `FAILED`, never in an unhandled throw that skips a check.
- **Approval digest:** the confirmation screen's render model, the payload and the assertion spec are hashed into one
  digest; the payload handed to the wallet must match it.
- **Component registry:** each component is real or a stub by one config line; stub events are marked in the log.
- **Prepare now, sign later:** a prepared request is rebuilt and re-verified when resumed.
- **Retry (#220):** `Orchestrator.retry` runs a request that was `DENIED` by a check (never after the user's own
  Reject) or `FAILED` before anything was broadcast or by a mined revert (`RETRYABLE_FAILURES`) once more, as a new
  request from the same resolved intent: policy, build, verify and policy again with the chain as it is now. Nothing
  of the old payload, digest or signature is reused, R9's `imperative` is off so it never signs automatically, and a
  `PREPARE` request stays `PREPARE` (it stops at `VERIFIED`). Refused once retried (`ALREADY_RETRIED`), when a rule that depends only on the request's own content blocked it
  (R1, R5, R6, R7, R10, R12, R14, R15, R16, R17: `SECURITY_BLOCK`, bug 97), when a failure
  may have left a live transaction (`MAY_BE_SENT`), and when a contact it pays was deleted or now has another address
  (`CONTACT_CHANGED`) (`retryRefusal`, `retryBlocked` in `pipeline.ts`). The new request's `request.received` and
  `intent.proposed` audit events carry `{source: 'RETRY', retry_of}`, linking it to the original.
- **Audit log:** SQLCipher, hash-chained, `UPDATE` and `DELETE` refused by triggers, redaction at write time, only the
  listed event types. Kept across restarts (`ui/src/audit-key.ts`): the key is created once and protected by the operating
  system, as the vault key is, and retention prunes old rows rather than deleting the file — `prune()` re-anchors the
  chain to the last removed row, so what remains still verifies. `AUDIT_DB_KEY=<64 hex> node
  packages/orchestrator/src/audit-cli.ts verify|export|report <db>` reads it back. In the app, the **Audit** tab shows
  the recent requests in four columns; *Left this computer* lists each RPC call the gateway sent for the request, one
  line per provider, and each model request, without parameters or the prompt (see [PRIVACY.md](PRIVACY.md#who-sees-what-by-party)).
- **Vault:** your documents (encrypted, re-read as untrusted on every use) and your sent transactions, in a separate
  SQLCipher file you can list and delete from.
- **Local surface:** the API listens on 127.0.0.1 only, requires the per-launch token (sent in the URL fragment, which
  browsers never transmit) and the UI's Origin, accepts POST only, caps bodies and hides internal errors.

### Builder [7], assertions [8], verifier [9], signers [11]

- **Builder:** viem builders for native transfers (empty calldata), ERC-20 transfers, approve and revoke; calldata length
  is fixed per action, so nothing extra can ride along (R10).
- **Assertions:** `OutcomeAssertions.sol` checks balance deltas and unchanged account code inside the same atomic batch.
  The spec is compiled only when it can be enforced (an assertion contract and a wallet that batches atomically);
  otherwise the screen says "Simulation-only", or "Simulation not run" when pre-sign simulation was skipped (the
  default on public RPCs, `pipeline.ts` `renderModelFor`). In the UI that wallet is a MetaMask account already switched to a smart
  account (MetaMask: account details, "Switch to smart account"; EIP-5792 atomic `supported`). Its requests go out as
  one `wallet_sendCalls` batch, the page waits for the transaction it landed in, and K6 checks that transaction calls the
  account itself with exactly the approved calls. A plain account (`ready`) stays simulation-only: the app never asks
  MetaMask for the EIP-7702 upgrade inside a payment.
- **Verifier:** K1 decodes the calldata with viem and again with Foundry `cast` in a subprocess (or, when `cast` is not
  installed, the in-process ethers decoder), and compares both with the
  resolved intent (an approve where a transfer was resolved fails); K2/K3 check a state diff and events when given one;
  K4 the assertion; K5 binds the digest; K6 reads the mined transaction and compares it with the approved payload.
- **Signers:** the MetaMask adapter refuses another chain or account and hides wallet error text; the Anvil test signer
  exists only under `--conditions=acl-test-build` and refuses non-test accounts and chains; the session key lives in a
  separate signer process [S] (key file protected with DPAPI on Windows), which signs only a redemption to the
  DelegationManager whose approval digest it recomputes itself, under an ALLOW_AUTO snapshot.

### Egress gateway [13] and the Sepolia layer

- **Checking RPC listener** on 127.0.0.1:8545 (8546 in Anvil mode): Host check (DNS rebinding), Origin allowlist (the UI, MetaMask's
  Chrome Web Store extension and any wallet listed in `ACL_WALLET_ORIGINS`; every other extension is refused), browser origins cannot call `anvil_*`, `evm_*`, `debug_*`, originless callers need the launch token, and
  every outbound body is scanned for seed phrases, extended private keys and keystores, also inside the encodings a
  model reads through (base64, hex, URL encoding, HTML entities, JSON/JS escapes, `\xNN` bytes, byte arrays, four- and
  three-letter word prefixes, BIP-39 word numbers; `packages/sanitizer/src/secrets/encoded.ts`), and for the keys of
  the user's account and session key, also in base36. A raw
  32-byte private key of any other account looks like any other 32-byte value, so it is not caught; no request the app
  builds carries user or model text (every RPC value comes from the builder or a validated hash), so the scan is a
  backstop, not the protection.
- **Three tiers** (`RpcBackendManager`): Helios light client (verified) when the binary is installed, public Sepolia
  nodes with circuit breakers, cross-checked between two providers (CROSS_CHECKED), and a local fallback. A tier serving the wrong chain is refused, and the
  server does not answer about Sepolia from the fallback. Upstream URLs never appear in logs.
- **Sepolia layer:** token registry and deployment checks, Helios configuration, EIP-5792 capability detection,
  ERC-7710 delegation typed data, MetaMask framework addresses, an offline smoke runner.

### The app [U]

- **Chat** that records which characters the user typed and which were pasted, through every edit, undo and IME composition;
  pasted values stay untrusted.
- **Quote:** text selected inside one assistant reply goes into the message box as "> " lines (at most 1,000
  characters), marked pasted and untrusted, since a reply can show outside data. A help question under a quote is
  answered from the typed words alone, on both help routes (a bare code, and the backup route when the planner asks);
  the quoted lines never reach the model (`ui/app/quote.ts`, `orchestrator/src/pipeline.ts` `withoutQuotes`). A quote
  is known by the Quote button's own marker on its segment (`quote: true`, `markQuotes`), not by its "> " lines: text
  typed or pasted from elsewhere that starts with ">" is ordinary pasted text. The marker adds no trust.
- **Contacts → message box:** clicking a contact adds its name and a space; punctuation or a space added next,
  typed or pasted, takes that space's place, and a pasted trailing comma stays pasted without marking the typed name
  pasted (`ui/app/contact-insert.ts`, `effectiveMask` in `ui/app/provenance.ts`).
- **Live pipeline panel** for each request, and a **confirmation screen** that marks every field with its source
  (typed, contact, contact saved from a paste, document, agent) and whether it is untrusted. A registry token's row
  shows the registry's symbol next to its full address ("USDC (0x…)"; `registry_token_symbols` in the pipeline settings).
- **Help mode:** a how/what/why question or a code alone is answered from the user manual and the error catalogue (see
  the checklist above); the book icon in the header opens the manual itself.
- **Retry button** under a stopped or failed reply when `/api/retry` would accept it (`retryable` in the request view,
  `retryBlock` in `ui/src/server.ts`): not on a reminder or a list payment, and not on a turn restored after a reload
  (`ui/app/saved-turns.ts`). The retry is a turn of its own.
- **Panels:** contacts (with laundering checks: a pasted address is saved as untrusted, look-alike names are refused,
  names follow the rules in the checklist above),
  documents (upload, list, delete), history (with receipt status), settings (preset, per-token limits, privacy).
- **Privacy receipt** folded under each finished request: a Who / What it saw / Why table (stacked cards in a narrow
  column) of every outside party it reached, with its job in plain words, what it saw (in kind, never the value) and why
  the app asked; rows for the same provider and job are merged, and one line says whether Tor carried it; what stayed on this computer (the local model, a local
  chain, a transaction mined on the local test chain) is listed too, and a request that reached no one says "nothing left this machine" (`ui/app/PrivacyReceipt.tsx`,
  `ui/app/privacy-receipt.ts`).
- **Independence check** at the top of Settings: the model, chain access (RPC), the wallet and the exit kit, each
  marked On this computer, Partly outside, Outside service or Not running, with how to remove the dependency. The
  server builds it from the running config each time Settings opens (`/api/independence` in `ui/src/server.ts`,
  `independenceCheck` in `ui/app/independence.ts`): the model provider's `leavesDevice`, the egress mode (Anvil,
  `USER_NODE`, `HELIOS`, `PUBLIC_RPC`) and Tor (a `SEPOLIA_RPC_URL` node counts as this computer only on a loopback host;
  a LAN host is partly outside, and a hosted service such as Infura is an outside service), the wallet and its route (MetaMask's own RPC, or only this computer's
  gateway), and how many session permissions are live (the revoke kit is asked for only then). A wallet that reads only through
  the gateway is On this computer only when chain access is; a live exit kit only when both are, since the revoke is
  sent by your wallet, through the RPC it uses.
- **Gas speed** (slow, medium, fast) in Settings, **network switch** in the header, MetaMask connect, the **"is this a transaction
  hash?"** question, the **FX confirmation** for USD amounts, **agent proposals** in the chat.
- **Wallets:** signing is tested with MetaMask. Another EIP-6963 wallet (Rabby, Coinbase Wallet, …) may sign too, with a
  warning on the confirmation screen: it is asked only for standard calls (`eth_sendTransaction`,
  `eth_signTypedData_v4`, EIP-5792 batches when it reports support), and a session permission is asked for as an
  EIP-712 delegation instead of ERC-7715. The digest binding and the K6 check of the mined transaction run on the
  server, so they are the same whichever wallet signs (`ui/app/wallet.ts`, `ui/test/wallet-signing-support.test.ts`).
- **Offline exit:** `pnpm exit:kit export --account <0x…>` writes the revoke kit, and `pnpm exit:kit sweep --account
  <0x…> --rpc-url <url>` returns the session key's ETH to its bound owner, without starting the app
  (`ui/scripts/exit-kit.ts`). The sweep goes straight to the RPC given, which sees the user's IP address; the user's own node or Tor avoids
  this. The transfer itself (session key to owner) is public on chain either way.
- **Developer trace page** (`dev.html`, with `ACL_DEV_UI=1`): the final state, the stage that stopped, the deciding rules
  with the inputs they read, every flag with the source line that raised it, every model prompt and raw answer, both
  policy runs rule by rule, and the audit events. See [`docs/dev-trace.md`](dev-trace.md).

### Settings

`@acl/settings` and the Settings panel: three presets (confirm everything, the default; confirm above a limit; session
auto-sign within a delegation; the last two are offered only while a session permission is live), per-token limits (defaults 0.1 ETH / 100 USDC / 0.1 WETH per transaction, 0.5 / 500 /
0.5 per day) and privacy. Only the user changes settings: the orchestrator gets a frozen view, saving is refused while a
request runs, raising a limit needs a second confirmation, and an invalid file refuses every request until fixed.
See [`docs/user-settings.md`](user-settings.md).

### MCP gateway for external agents

`@acl/mcp-gateway` is a stdio MCP server with four tools: `list_capabilities`, `prepare_transfer`, `explain_tx` (a mined
transaction decoded by code: action, addresses, amount, risk flags) and `get_request_status`. It validates the address (no ENS), token, chain and exact decimals, checks for
secrets and look-alikes, and sends the proposal over a loopback HTTP bridge (token, rate limit) to
`Orchestrator.submitProposal()`. The proposal is labelled `AGENT_PROPOSED`, runs through policy, build and verify, and
stops at `AWAITING_CONFIRM`; the bridge has no confirm route. Setup: [`docs/mcp-gateway.md`](mcp-gateway.md).

### USD amounts and price feeds

"Send $20 of ETH": the resolver converts USD with Chainlink price feeds read through the RPC gateway. All feeds of the
chain are read together, so the node cannot tell which token is being paid. USD to a stablecoin uses 1:1 only after the
feed shows no depeg. The user confirms the quote, and it is re-checked at signing: if the price moved beyond the slippage
limit, the signer is not called.

### Tests and evidence

The ablation table, the adversarial test folder and runner, and the campaign results under [`test/`](../test/README.md):
an on-chain campaign judged only from the blockchain, fuzzing sweeps, an API probe, and a bug log with every fix.
