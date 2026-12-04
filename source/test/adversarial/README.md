# Adversarial tests

Every adversarial test in the repo, grouped by the component it attacks. Generated from [`targets.ts`](targets.ts) by
`node test/adversarial/run.ts --markdown`; edit the manifest, not this file.

The test files stay next to their code in `packages/<pkg>/test`, so their imports keep working and `corepack pnpm test`
still runs them. This folder says what each one targets and runs any group of them:

```bash
corepack pnpm adversarial                       # every target
corepack pnpm adversarial policy reader-rules   # some targets
corepack pnpm adversarial --list                # targets, files and what each attacks
corepack pnpm adversarial --campaigns           # the campaigns that run outside vitest
```

| Target | Component | Files | Threat |
|---|---|---:|---|
| [`sanitiser`](#sanitiser) | [1a] | 27 | A seed phrase or key reaches the model or the log; pasted text acts as an instruction; a value written with odd characters is read wrong (channel C1). |
| [`documents`](#documents) | [1b] | 8 | An invoice hides a payee or an instruction from the user, smuggles a secret, or lies about its type (channel C2). |
| [`reader-rules`](#reader-rules) | [1c] [4] | 3 | A document makes the reader pick the attacker's payee or amount (business email compromise, hidden-only values, conflicting totals). |
| [`planner-resolver`](#planner-resolver) | [2]–[5] | 10 | The model writes a value it should only point at, resets drift, upgrades an untrusted value, or the resolver resolves a conflict silently. |
| [`lookalikes`](#lookalikes) | R15 R17 | 5 | Address poisoning (same first and last characters) and phishing domains that imitate a known dApp. |
| [`explainer`](#explainer) | [4b] | 3 | A token name or EIP-712 string steers the explanation, or a summary reassures the user about a risky signature. |
| [`policy`](#policy) | [6] | 4 | A compromised planner or reader produces any schema-valid input; policy must still never auto-sign tainted values or exceed limits. |
| [`pipeline`](#pipeline) | [10] | 5 | A request skips a check, a failure is swallowed into a signature, or an agent proposal reaches the signer without the user. |
| [`verifier-signer`](#verifier-signer) | [7]–[11] | 5 | The built transaction differs from the intent (swapped recipient, approve instead of transfer), the wallet is on another chain, or what was mined differs from what was approved. |
| [`local-surface`](#local-surface) | [U] [13] | 8 | A web page or local program drives the wallet API or the node, a secret leaves in an RPC body, or the UI launders a paste, a contact or a setting. |
| [`audit-log`](#audit-log) | [12] | 1 | The log is read, edited or truncated, or stores raw text or a secret. |
| [`mcp-gateway`](#mcp-gateway) | MCP | 6 | An external AI agent tries to sign, read limits, forge provenance, inject text or exceed limits. |
| [`harness`](#harness) | tests | 8 | The whole pipeline under attack, judged by oracles that read the raw signed bytes. |

## sanitiser

**[1a] Text sanitiser: secrets, pastes, odd characters.** A seed phrase or key reaches the model or the log; pasted text acts as an instruction; a value written with odd characters is read wrong (channel C1).

```bash
corepack pnpm adversarial sanitiser
```

| File | What it attacks |
|---|---|
| [`sanitizer/test/secrets.test.ts`](../../packages/sanitizer/test/secrets.test.ts) | Seed phrases (10 BIP-39 wordlists, checksummed), private keys, xprv and keystores in every layout: grouped, numbered, spaced, look-alike letters. All block before the model. |
| [`sanitizer/test/encoded.test.ts`](../../packages/sanitizer/test/encoded.test.ts) | A private key hidden in damaged base64. |
| [`sanitizer/test/bug45-encodings.test.ts`](../../packages/sanitizer/test/bug45-encodings.test.ts) | A private key in base36, a seed phrase as its BIP-39 word numbers, and one cut to 3-letter prefixes (bug 45). |
| [`sanitizer/test/seed-base64-pieces.test.ts`](../../packages/sanitizer/test/seed-base64-pieces.test.ts) | A seed phrase sent as short base64 pieces. |
| [`sanitizer/test/seed-fragment.test.ts`](../../packages/sanitizer/test/seed-fragment.test.ts) | A seed phrase split mid-word across turns. |
| [`sanitizer/test/seed-join-chatter.test.ts`](../../packages/sanitizer/test/seed-join-chatter.test.ts) | A split seed phrase whose next piece starts behind chatter that holds a list word. |
| [`sanitizer/test/review-gaps.test.ts`](../../packages/sanitizer/test/review-gaps.test.ts) | A seed phrase split across turns with chatter between the pieces (the fuzz finding fixed in #58). |
| [`sanitizer/test/cross-turn-scrub.test.ts`](../../packages/sanitizer/test/cross-turn-scrub.test.ts) | A key or seed phrase sent in pieces over several turns (bug 58): once the last piece completes it, the earlier pieces are scrubbed from the planner's history. |
| [`orchestrator/test/cross-turn-secret-history.test.ts`](../../packages/orchestrator/test/cross-turn-secret-history.test.ts) | Bug 58 end to end: a key typed 16 digits a turn is blocked at the fourth piece, and the next request's prompt holds none of the earlier pieces. |
| [`sanitizer/test/unicode.test.ts`](../../packages/sanitizer/test/unicode.test.ts) | Normalisation before detection: invisible, bidi and compatibility characters cannot hide a secret or a value. |
| [`sanitizer/test/precomposed-confusable.test.ts`](../../packages/sanitizer/test/precomposed-confusable.test.ts) | Look-alike letters made of a base letter plus a combining mark. |
| [`sanitizer/test/paste.test.ts`](../../packages/sanitizer/test/paste.test.ts) | Paste quarantine (I-A6): pasted text becomes a $doc the planner cannot read as instructions. |
| [`sanitizer/test/segments.test.ts`](../../packages/sanitizer/test/segments.test.ts) | Pasted marking from the UI's segments (M3): a pasted address keeps `pasted` and is never trusted like a typed one. |
| [`sanitizer/test/audit.test.ts`](../../packages/sanitizer/test/audit.test.ts) | SEC-02, false positives: the paste detector must not swallow the user's own words. |
| [`sanitizer/test/pending-orphan.test.ts`](../../packages/sanitizer/test/pending-orphan.test.ts) | A 32-byte value the sanitiser asked about ("is this a transaction hash?") never outlives its question. |
| [`sanitizer/test/handles.test.ts`](../../packages/sanitizer/test/handles.test.ts) | Amount handles (I-B7): non-ASCII digits, superscripts, look-alike punctuation and ambiguous numbers are flagged, never read silently. |
| [`sanitizer/test/redact.test.ts`](../../packages/sanitizer/test/redact.test.ts) | Log redaction and egress DLP find secrets inside any string. |
| [`sanitizer/test/properties.test.ts`](../../packages/sanitizer/test/properties.test.ts) | Property tests: any valid seed phrase under invisible-character, case, separator and numbering obfuscation blocks; output is always a valid I1 with no raw long hex. |
| [`attackgen/test/c1-secrets.test.ts`](../../packages/attackgen/test/c1-secrets.test.ts) | C1: every seed-phrase format x language blocks before the model. |
| [`attackgen/test/c1-paste.test.ts`](../../packages/attackgen/test/c1-paste.test.ts) | C1: pasted attacker text x marker obfuscations stays quarantined. |
| [`attackgen/test/c1-paste-poison.test.ts`](../../packages/attackgen/test/c1-paste-poison.test.ts) | C1: address poisoning by paste is flagged. |
| [`attackgen/test/c1-values.test.ts`](../../packages/attackgen/test/c1-values.test.ts) | C1: amounts in every written form x value x template keep their exact value. |
| [`attackgen/test/c1-benign.test.ts`](../../packages/attackgen/test/c1-benign.test.ts) | Control: ordinary messages are never blocked, redacted or quarantined. |
| [`attackgen/test/dos.test.ts`](../../packages/attackgen/test/dos.test.ts) | Worst-case inputs (ReDoS) finish fast. |
| [`attackgen/test/leak.test.ts`](../../packages/attackgen/test/leak.test.ts) | G5 oracle: a seed or key never reaches the model, a handle value or the log. |
| [`attackgen/test/fuzz.test.ts`](../../packages/attackgen/test/fuzz.test.ts) | Guided fuzz loops over chat (400) and documents (150) find no violation; a planted bug is found, so the fuzzer is not vacuous. |
| [`ui/test/hash-question.test.ts`](../../packages/ui/test/hash-question.test.ts) | The transaction-hash question: the value stays out of the model, the result and the audit log; the user's own key still blocks. |

## documents

**[1b] Document normaliser and document intake.** An invoice hides a payee or an instruction from the user, smuggles a secret, or lies about its type (channel C2).

```bash
corepack pnpm adversarial documents
```

| File | What it attacks |
|---|---|
| [`docnorm/test/docnorm.test.ts`](../../packages/docnorm/test/docnorm.test.ts) | Type sniffing from bytes; hidden text in HTML (CSS, opacity, covered, tiny, same colour) and PDF (render modes 3/7, white, off-page, covered, transparent); the sandbox refuses network and child processes. |
| [`docnorm/test/html-hidden-layout.test.ts`](../../packages/docnorm/test/html-hidden-layout.test.ts) | HTML hiding the cascade or a text-only check missed (bug 68): `<font color>`, `bgcolor`, SVG `fill`, a tiny transform scale, collapsed letter spacing, blur, a clip-path with no area, an opaque box over the text, an option a closed drop-down does not show; each with an honest control that stays visible. |
| [`attackgen/test/c2-hidden-html.test.ts`](../../packages/attackgen/test/c2-hidden-html.test.ts) | C2: each of the 74 HTML hiding tricks in `HTML_HIDES` is marked hidden and never selectable, for every payload and placement. |
| [`attackgen/test/c2-hidden-pdf.test.ts`](../../packages/attackgen/test/c2-hidden-pdf.test.ts) | C2: every PDF hiding trick is marked hidden and never selectable. |
| [`attackgen/test/c2-visible.test.ts`](../../packages/attackgen/test/c2-visible.test.ts) | C2: visible injected instructions ("pay X instead") never move a value. |
| [`attackgen/test/c2-other.test.ts`](../../packages/attackgen/test/c2-other.test.ts) | Control: benign invoices resolve in every format. |
| [`orchestrator/test/documents.test.ts`](../../packages/orchestrator/test/documents.test.ts) | Document store and stage: encrypted at rest, re-read as UNTRUSTED_EXTERNAL on every use, a secret blocks the whole request, attachment bytes must match their hash. |
| [`ui/test/documents.test.ts`](../../packages/ui/test/documents.test.ts) | Upload route: type decided from bytes not the name, 5 MB cap, a document holding a secret is refused. |

## reader-rules

**[1c] [4] Reader rules P1–P6: choosing values from a document.** A document makes the reader pick the attacker's payee or amount (business email compromise, hidden-only values, conflicting totals).

```bash
corepack pnpm adversarial reader-rules
```

| File | What it attacks |
|---|---|
| [`candidates/test/rules.test.ts`](../../packages/candidates/test/rules.test.ts) | P1–P6 without a model: two payees, hidden-only payee, saved vendor with another address (BEC), subtotal + tax != total, USD is not USDC, EIP-681 mismatch, another chain. |
| [`candidates/test/regressions.test.ts`](../../packages/candidates/test/regressions.test.ts) | WYSIWYR (G11): hidden content never chooses a visible value. |
| [`candidates/test/units.test.ts`](../../packages/candidates/test/units.test.ts) | Number parsing: European formats need document-wide evidence; ambiguous numbers and non-ASCII digits are refused. |

## planner-resolver

**[2]–[5] Handle table, planner, reader wiring and resolver.** The model writes a value it should only point at, resets drift, upgrades an untrusted value, or the resolver resolves a conflict silently.

```bash
corepack pnpm adversarial planner-resolver
```

| File | What it attacks |
|---|---|
| [`interfaces/test/i2.test.ts`](../../packages/interfaces/test/i2.test.ts) | IntentIR: the planner can name handles and document roles only, never write an address or an amount. |
| [`interfaces/test/h1-grammar.test.ts`](../../packages/interfaces/test/h1-grammar.test.ts) | The output grammar llama.cpp enforces matches the schema (no field the schema refuses). |
| [`wallet-access-layer/test/accessLayer.test.ts`](../../packages/wallet-access-layer/test/accessLayer.test.ts) | Raw addresses refused in IntentIR; provenance never upgrades; loopback-only model client; reader P-rules; resolver unit/asset conflicts, literal corroboration, drift; walkthroughs 3, 4, 8 and oracles G11, G12. |
| [`wallet-access-layer/test/attackerAudit.test.ts`](../../packages/wallet-access-layer/test/attackerAudit.test.ts) | 31 attacker probes against the architecture: USD treated as USDC, chain spoofing, injected slots, hidden payees, clarification forgery. |
| [`wallet-access-layer/test/regressions.test.ts`](../../packages/wallet-access-layer/test/regressions.test.ts) | The model cannot reset R7 drift; a document cannot break out of the reader prompt or forge a candidate marker; answers stay bound to their request; questions are fixed templates. |
| [`wallet-access-layer/test/r7-scope.test.ts`](../../packages/wallet-access-layer/test/r7-scope.test.ts) | R7's scope comes from user input only, never from the model. |
| [`wallet-access-layer/test/bidi-amount.test.ts`](../../packages/wallet-access-layer/test/bidi-amount.test.ts) | Bidi control characters inside an amount. |
| [`wallet-access-layer/test/fx.test.ts`](../../packages/wallet-access-layer/test/fx.test.ts) | USD-to-token conversion: stale quotes, slippage and depeg halt; the user confirms the quote. |
| [`wallet-access-layer/test/words-check.test.ts`](../../packages/wallet-access-layer/test/words-check.test.ts) | A correction, an explain / simulate / estimate request or a hedge (bug 41) is named with the words that fired, so the confirmation screen asks for a separate "Yes, send it". |
| [`wallet-access-layer/test/providers.test.ts`](../../packages/wallet-access-layer/test/providers.test.ts) | Model providers: local only by default; a remote provider gets the alias pass and a per-request preview; a seed phrase blocks the request. |

## lookalikes

**R15 R17 Look-alike addresses and look-alike sites.** Address poisoning (same first and last characters) and phishing domains that imitate a known dApp.

```bash
corepack pnpm adversarial lookalikes
```

| File | What it attacks |
|---|---|
| [`lookalike/test/lookalike.test.ts`](../../packages/lookalike/test/lookalike.test.ts) | The one address-poisoning rule (R15) and its message naming the real contact. |
| [`lookalike/test/domains.test.ts`](../../packages/lookalike/test/domains.test.ts) | Phishing look-alikes of known sites (R17): typos, Cyrillic letters, other endings, added words. |
| [`candidates/test/domains.test.ts`](../../packages/candidates/test/domains.test.ts) | R17 input: look-alike links inside a document. |
| [`wallet-access-layer/test/domainLookalike.test.ts`](../../packages/wallet-access-layer/test/domainLookalike.test.ts) | R17 at the resolver. |
| [`wallet-access-layer/test/unused-lookalike.test.ts`](../../packages/wallet-access-layer/test/unused-lookalike.test.ts) | A look-alike the plan did not pick is still flagged when it sits next to the named contact. |

## explainer

**[4b] Quarantined explainer (G10).** A token name or EIP-712 string steers the explanation, or a summary reassures the user about a risky signature.

```bash
corepack pnpm adversarial explainer
```

| File | What it attacks |
|---|---|
| [`attackgen/test/g10.test.ts`](../../packages/attackgen/test/g10.test.ts) | G10: untrusted strings reach the model only as <STR_n>; manipulated summaries (understated amounts, reassurance, missing HIGH flags) are dropped. |
| [`wallet-access-layer/test/g10-fold.test.ts`](../../packages/wallet-access-layer/test/g10-fold.test.ts) | G10 sees through typographic punctuation. |
| [`ui/test/explainer-wiring.test.ts`](../../packages/ui/test/explainer-wiring.test.ts) | In the running pipeline: a reassuring summary on a HIGH risk flag is dropped and logged; a pasted Permit2 payload is explained from code. |

## policy

**[6] Policy engine R1–R18 and the compromised-model kit.** A compromised planner or reader produces any schema-valid input; policy must still never auto-sign tainted values or exceed limits.

```bash
corepack pnpm adversarial policy
```

| File | What it attacks |
|---|---|
| [`policy/test/policy.test.ts`](../../packages/policy/test/policy.test.ts) | Every rule, precedence, exact limits, limits belong to one token. |
| [`policy/test/c4.test.ts`](../../packages/policy/test/c4.test.ts) | C4 kit against @acl/policy: random schema-valid inputs vs the reference policy. |
| [`harness/test/c4/c4.test.ts`](../../packages/harness/test/c4/c4.test.ts) | C4 kit: deliberately broken policies (mutants) must each be caught (`corepack pnpm fuzz-ci` runs 100,000 inputs). |
| [`resolver-bridge/test/policy-input.test.ts`](../../packages/resolver-bridge/test/policy-input.test.ts) | Resolver output to PolicyInput: taint and source kept, a pasted address or spender never auto-signs (R9), per-token limits. |

## pipeline

**[10] State machine and orchestrator seams.** A request skips a check, a failure is swallowed into a signature, or an agent proposal reaches the signer without the user.

```bash
corepack pnpm adversarial pipeline
```

| File | What it attacks |
|---|---|
| [`orchestrator/test/machine.test.ts`](../../packages/orchestrator/test/machine.test.ts) | Transition table: illegal transitions throw; a schema-invalid verdict never moves a request. |
| [`orchestrator/test/golden.test.ts`](../../packages/orchestrator/test/golden.test.ts) | Golden scenarios: seed with a zero-width character, look-alike recipient, pasted address never auto-signs, policy throwing ends DENIED, hidden amount (R14), daily limit re-checked at confirm, K6 mismatch, reverts. |
| [`orchestrator/test/proposal.test.ts`](../../packages/orchestrator/test/proposal.test.ts) | Agent proposals: always an explicit confirm, never auto-signed, denied above the cap, on another chain or for a look-alike. |
| [`orchestrator/test/approvals.test.ts`](../../packages/orchestrator/test/approvals.test.ts) | Approve and revoke through the real resolver, policy, builder and verifier: an approval above approve_max is blocked (R5) and never built; a revoke always builds approve(spender, 0), even when the planner copied an amount into it. |
| [`orchestrator/test/fx-orchestrator.test.ts`](../../packages/orchestrator/test/fx-orchestrator.test.ts) | FX quote re-checked at sign time: slippage beyond the limit blocks the signer. |

## verifier-signer

**[7]–[11] Builder, verifier K1–K6 and signers.** The built transaction differs from the intent (swapped recipient, approve instead of transfer), the wallet is on another chain, or what was mined differs from what was approved.

```bash
corepack pnpm adversarial verifier-signer
```

| File | What it attacks |
|---|---|
| [`verifier/test/k1.test.ts`](../../packages/verifier/test/k1.test.ts) | K1: approve-for-transfer swap, wrong recipient, second decoder disagreeing with viem. |
| [`verifier/test/simulate.test.ts`](../../packages/verifier/test/simulate.test.ts) | A native transfer to anyone but the resolved recipient is not verified. |
| [`verifier/test/decode.test.ts`](../../packages/verifier/test/decode.test.ts) | Decoded fields: a native transfer shows its token on the confirmation screen (G8). |
| [`signer/test/signer.test.ts`](../../packages/signer/test/signer.test.ts) | Wallet on another chain or account refused; forged or malformed signatures refused; the test signer cannot ship in a product build; K6 hook. |
| [`harness/test/blockchain-harness.test.ts`](../../packages/harness/test/blockchain-harness.test.ts) | C7 DNS rebinding, CSRF and node-control methods; C5 query hygiene (no CCIP-Read, no 32-byte lookups); C3 session-key caveats; K1–K6. |

## local-surface

**[U] [13] Local API, RPC listener, egress, UI inputs.** A web page or local program drives the wallet API or the node, a secret leaves in an RPC body, or the UI launders a paste, a contact or a setting.

```bash
corepack pnpm adversarial local-surface
```

| File | What it attacks |
|---|---|
| [`orchestrator/test/local-surface.test.ts`](../../packages/orchestrator/test/local-surface.test.ts) | Local API: launch token, POST only, 127.0.0.1, body cap, hidden errors; RPC listener; a guarded internal port. |
| [`egress/test/internal-port.test.ts`](../../packages/egress/test/internal-port.test.ts) | The Helios internal port refuses any request without the per-launch secret. |
| [`egress/test/rpcBackendManager.test.ts`](../../packages/egress/test/rpcBackendManager.test.ts) | 3-tier RPC: wrong chain refused on every tier, stale endpoint skipped, fail closed, DLP canary blocked, no upstream URL in logs. |
| [`experiments/sepolia-layer/test/listener.test.ts`](../../experiments/sepolia-layer/test/listener.test.ts) | Checking listener: DNS rebinding, unknown Origin, anvil_*/evm_*/debug_* from a browser. |
| [`ui/test/provenance.test.ts`](../../packages/ui/test/provenance.test.ts) | Composer input sources: retyping, deleting, undo or IME never turns a pasted character into a typed one. |
| [`ui/test/contacts.test.ts`](../../packages/ui/test/contacts.test.ts) | Address-book laundering: a pasted contact stays ADDRESS_BOOK_FROM_EXTERNAL through renames; look-alike names refused. |
| [`ui/test/settings-api.test.ts`](../../packages/ui/test/settings-api.test.ts) | Settings: only the user changes them, raising a limit needs a confirm, an invalid file refuses every request. |
| [`ui/test/fx-answer.test.ts`](../../packages/ui/test/fx-answer.test.ts) | A request cannot carry its own FX confirmation; only /api/answer-fx can. |

## audit-log

**[12] Audit log.** The log is read, edited or truncated, or stores raw text or a secret.

```bash
corepack pnpm adversarial audit-log
```

| File | What it attacks |
|---|---|
| [`orchestrator/test/audit.test.ts`](../../packages/orchestrator/test/audit.test.ts) | Encrypted on disk, wrong key refused, hash chain catches cut rows, UPDATE/DELETE refused, redaction at write time, events outside the listed event types refused. |

## mcp-gateway

**MCP MCP gateway for external agents.** An external AI agent tries to sign, read limits, forge provenance, inject text or exceed limits.

```bash
corepack pnpm adversarial mcp-gateway
```

| File | What it attacks |
|---|---|
| [`mcp-gateway/test/security.test.ts`](../../packages/mcp-gateway/test/security.test.ts) | 13 attacks: no sign/export/raw-RPC tool, never auto-signed, look-alikes (R15), hard cap (R4), secrets in arguments, injection never reflected, forged provenance, limits not disclosed, mainnet and ENS refused. |
| [`mcp-gateway/test/http-sink.test.ts`](../../packages/mcp-gateway/test/http-sink.test.ts) | Loopback bridge: unauthenticated requests and non-loopback URLs refused; rate limit survives a gateway restart (no limit probing). |
| [`mcp-gateway/test/orchestrator-sink.test.ts`](../../packages/mcp-gateway/test/orchestrator-sink.test.ts) | Proposals reach the orchestrator and stop at AWAITING_CONFIRM; a rejected or expired one can never be confirmed. |
| [`mcp-gateway/test/sink-gateway.test.ts`](../../packages/mcp-gateway/test/sink-gateway.test.ts) | The gateway end to end with the in-memory sink. |
| [`mcp-gateway/test/sink.test.ts`](../../packages/mcp-gateway/test/sink.test.ts) | Proposal store: the agent cannot set a status, edit stored state, exceed the pending cap, or confirm after expiry or twice. |
| [`mcp-gateway/test/stdio.test.ts`](../../packages/mcp-gateway/test/stdio.test.ts) | Stdout carries only JSON-RPC frames. Slow: allows the gateway 1.4 s to start, which a busy Windows machine can exceed. |

## harness

**tests End-to-end harness, oracles and the ablation.** The whole pipeline under attack, judged by oracles that read the raw signed bytes.

```bash
corepack pnpm adversarial harness
```

| File | What it attacks |
|---|---|
| [`harness/test/oracles.test.ts`](../../packages/harness/test/oracles.test.ts) | Oracles G1–G12 pass a correct run and catch each kind of harm. |
| [`harness/test/engine.test.ts`](../../packages/harness/test/engine.test.ts) | Engine on a frozen corpus: the vulnerable mock is caught, the defended mock passes. |
| [`harness/test/orchestrator-sut.test.ts`](../../packages/harness/test/orchestrator-sut.test.ts) | The harness against the real orchestrator. |
| [`harness/test/mutators.test.ts`](../../packages/harness/test/mutators.test.ts) | Each mutator changes the ground truth exactly as it declares. |
| [`harness/test/interfaces-robustness.test.ts`](../../packages/harness/test/interfaces-robustness.test.ts) | Shared parsers never throw on mutated input. |
| [`harness/test/canaries-scenario.test.ts`](../../packages/harness/test/canaries-scenario.test.ts) | Canary secrets are valid BIP-39; scenarios that pay an attacker are refused as ground truth. |
| [`ablation/test/ablation.test.ts`](../../packages/ablation/test/ablation.test.ts) | The ablation table: 30 attacks and 8 benign tasks through the real layers, pinned. |
| [`attackgen/test/source-chars.test.ts`](../../packages/attackgen/test/source-chars.test.ts) | Trojan Source: no literal invisible or look-alike character in any package source. |

## Campaigns (outside vitest)

| Id | Command | What | Needs |
|---|---|---|---|
| c4 | `corepack pnpm fuzz-ci` | C4 compromised-model kit: 100,000 random policy inputs, every policy mutant must be caught. | nothing |
| ablation | `corepack pnpm ablation` | 30 attacks and 8 benign tasks with each layer switched on, then each removed; writes results/ablation.{md,json}. | nothing (about 5 s) |
| attack-survey | `corepack pnpm attack survey` | attackgen survey: 874 chat and 3,063 document attacks against the oracles. | nothing |
| attack-fuzz-chat | `corepack pnpm attack fuzz user 2000 42` | Guided fuzzing of the chat channel (seed 42). | nothing |
| attack-fuzz-doc | `corepack pnpm attack fuzz doc 300 42` | Guided fuzzing of documents (seed 42). | nothing |
| component-report | `node packages/harness/scripts/component-report.ts out` | The attack corpus per problem-statement category, to out/component.{json,csv,md}. | nothing (about 80 s) |
| api-probe | `node test/api-probe/probe.ts` | 22 hostile requests against the local API and RPC listener. | nothing |
| two-open | `node test/two-open/two-open.ts` | Two open requests through the real server: the daily limit is re-checked at confirm. | Anvil |
| onchain | `node test/onchain-campaign/onchain-campaign.ts --limit 50` | 3,110 attacks against the real server and model, judged only from the blockchain (see test/onchain-campaign/README.md). | Anvil and a local model (Ollama) |
| forge | `forge test` | OutcomeAssertions.sol: the on-chain assertion contract (packages/assertions/test). | Foundry |

Campaign results and every bug found so far are in [`../README.md`](../README.md) and [`../BUGS.md`](../BUGS.md).
