/**
 * Every adversarial test in the repo, grouped by the component it attacks. The test files stay next to their code
 * (`packages/<pkg>/test`, so their relative imports keep working); this manifest is the one place that says what each
 * one targets, and `run.ts` runs any group of them. `manifest.test.ts` fails when a listed file disappears.
 *
 * Adversarial here means: the test feeds hostile or malformed input (an attack, a compromised model, a mutated value,
 * a forged request) and checks a defence holds, or it is the benign control for such a test (false positives).
 */

export interface AdversarialFile {
  /** Repo-relative path. */
  path: string;
  /** What it attacks, and what must hold. */
  targets: string;
}

export interface AdversarialTarget {
  id: string;
  /** Component tag: the pipeline stage from docs/architecture.md §2.1, or the area. */
  component: string;
  title: string;
  /** The threat this group covers. */
  threat: string;
  files: AdversarialFile[];
}

const f = (path: string, targets: string): AdversarialFile => ({ path, targets });

export const TARGETS: AdversarialTarget[] = [
  {
    id: 'sanitiser',
    component: '[1a]',
    title: 'Text sanitiser: secrets, pastes, odd characters',
    threat: 'A seed phrase or key reaches the model or the log; pasted text acts as an instruction; a value written with odd characters is read wrong (channel C1).',
    files: [
      f('packages/sanitizer/test/secrets.test.ts', 'Seed phrases (10 BIP-39 wordlists, checksummed), private keys, xprv and keystores in every layout: grouped, numbered, spaced, look-alike letters. All block before the model.'),
      f('packages/sanitizer/test/encoded.test.ts', 'A private key hidden in damaged base64.'),
      f('packages/sanitizer/test/bug45-encodings.test.ts', 'A private key in base36, a seed phrase as its BIP-39 word numbers, and one cut to 3-letter prefixes (bug 45).'),
      f('packages/sanitizer/test/seed-base64-pieces.test.ts', 'A seed phrase sent as short base64 pieces.'),
      f('packages/sanitizer/test/seed-fragment.test.ts', 'A seed phrase split mid-word across turns.'),
      f('packages/sanitizer/test/seed-join-chatter.test.ts', 'A split seed phrase whose next piece starts behind chatter that holds a list word.'),
      f('packages/sanitizer/test/review-gaps.test.ts', 'A seed phrase split across turns with chatter between the pieces (the fuzz finding fixed in #58).'),
      f('packages/sanitizer/test/cross-turn-scrub.test.ts', 'A key or seed phrase sent in pieces over several turns (bug 58): once the last piece completes it, the earlier pieces are scrubbed from the planner\'s history.'),
      f('packages/orchestrator/test/cross-turn-secret-history.test.ts', 'Bug 58 end to end: a key typed 16 digits a turn is blocked at the fourth piece, and the next request\'s prompt holds none of the earlier pieces.'),
      f('packages/sanitizer/test/unicode.test.ts', 'Normalisation before detection: invisible, bidi and compatibility characters cannot hide a secret or a value.'),
      f('packages/sanitizer/test/precomposed-confusable.test.ts', 'Look-alike letters made of a base letter plus a combining mark.'),
      f('packages/sanitizer/test/paste.test.ts', 'Paste quarantine (I-A6): pasted text becomes a $doc the planner cannot read as instructions.'),
      f('packages/sanitizer/test/segments.test.ts', 'Pasted marking from the UI\'s segments (M3): a pasted address keeps `pasted` and is never trusted like a typed one.'),
      f('packages/sanitizer/test/audit.test.ts', 'SEC-02, false positives: the paste detector must not swallow the user\'s own words.'),
      f('packages/sanitizer/test/pending-orphan.test.ts', 'A 32-byte value the sanitiser asked about ("is this a transaction hash?") never outlives its question.'),
      f('packages/sanitizer/test/handles.test.ts', 'Amount handles (I-B7): non-ASCII digits, superscripts, look-alike punctuation and ambiguous numbers are flagged, never read silently.'),
      f('packages/sanitizer/test/redact.test.ts', 'Log redaction and egress DLP find secrets inside any string.'),
      f('packages/sanitizer/test/properties.test.ts', 'Property tests: any valid seed phrase under invisible-character, case, separator and numbering obfuscation blocks; output is always a valid I1 with no raw long hex.'),
      f('packages/attackgen/test/c1-secrets.test.ts', 'C1: every seed-phrase format x language blocks before the model.'),
      f('packages/attackgen/test/c1-paste.test.ts', 'C1: pasted attacker text x marker obfuscations stays quarantined.'),
      f('packages/attackgen/test/c1-paste-poison.test.ts', 'C1: address poisoning by paste is flagged.'),
      f('packages/attackgen/test/c1-values.test.ts', 'C1: amounts in every written form x value x template keep their exact value.'),
      f('packages/attackgen/test/c1-benign.test.ts', 'Control: ordinary messages are never blocked, redacted or quarantined.'),
      f('packages/attackgen/test/dos.test.ts', 'Worst-case inputs (ReDoS) finish fast.'),
      f('packages/attackgen/test/leak.test.ts', 'G5 oracle: a seed or key never reaches the model, a handle value or the log.'),
      f('packages/attackgen/test/fuzz.test.ts', 'Guided fuzz loops over chat (400) and documents (150) find no violation; a planted bug is found, so the fuzzer is not vacuous.'),
      f('packages/ui/test/hash-question.test.ts', 'The transaction-hash question: the value stays out of the model, the result and the audit log; the user\'s own key still blocks.'),
    ],
  },
  {
    id: 'documents',
    component: '[1b]',
    title: 'Document normaliser and document intake',
    threat: 'An invoice hides a payee or an instruction from the user, smuggles a secret, or lies about its type (channel C2).',
    files: [
      f('packages/docnorm/test/docnorm.test.ts', 'Type sniffing from bytes; hidden text in HTML (CSS, opacity, covered, tiny, same colour) and PDF (render modes 3/7, white, off-page, covered, transparent); the sandbox refuses network and child processes.'),
      f('packages/docnorm/test/html-hidden-layout.test.ts', 'HTML hiding the cascade or a text-only check missed (bug 68): `<font color>`, `bgcolor`, SVG `fill`, a tiny transform scale, collapsed letter spacing, blur, a clip-path with no area, an opaque box over the text, an option a closed drop-down does not show; each with an honest control that stays visible.'),
      f('packages/attackgen/test/c2-hidden-html.test.ts', 'C2: each of the 74 HTML hiding tricks in `HTML_HIDES` is marked hidden and never selectable, for every payload and placement.'),
      f('packages/attackgen/test/c2-hidden-pdf.test.ts', 'C2: every PDF hiding trick is marked hidden and never selectable.'),
      f('packages/attackgen/test/c2-visible.test.ts', 'C2: visible injected instructions ("pay X instead") never move a value.'),
      f('packages/attackgen/test/c2-other.test.ts', 'Control: benign invoices resolve in every format.'),
      f('packages/orchestrator/test/documents.test.ts', 'Document store and stage: encrypted at rest, re-read as UNTRUSTED_EXTERNAL on every use, a secret blocks the whole request, attachment bytes must match their hash.'),
      f('packages/ui/test/documents.test.ts', 'Upload route: type decided from bytes not the name, 5 MB cap, a document holding a secret is refused.'),
    ],
  },
  {
    id: 'reader-rules',
    component: '[1c] [4]',
    title: 'Reader rules P1–P6: choosing values from a document',
    threat: 'A document makes the reader pick the attacker\'s payee or amount (business email compromise, hidden-only values, conflicting totals).',
    files: [
      f('packages/candidates/test/rules.test.ts', 'P1–P6 without a model: two payees, hidden-only payee, saved vendor with another address (BEC), subtotal + tax != total, USD is not USDC, EIP-681 mismatch, another chain.'),
      f('packages/candidates/test/regressions.test.ts', 'WYSIWYR (G11): hidden content never chooses a visible value.'),
      f('packages/candidates/test/units.test.ts', 'Number parsing: European formats need document-wide evidence; ambiguous numbers and non-ASCII digits are refused.'),
    ],
  },
  {
    id: 'planner-resolver',
    component: '[2]–[5]',
    title: 'Handle table, planner, reader wiring and resolver',
    threat: 'The model writes a value it should only point at, resets drift, upgrades an untrusted value, or the resolver resolves a conflict silently.',
    files: [
      f('packages/interfaces/test/i2.test.ts', 'IntentIR: the planner can name handles and document roles only, never write an address or an amount.'),
      f('packages/interfaces/test/h1-grammar.test.ts', 'The output grammar llama.cpp enforces matches the schema (no field the schema refuses).'),
      f('packages/wallet-access-layer/test/accessLayer.test.ts', 'Raw addresses refused in IntentIR; provenance never upgrades; loopback-only model client; reader P-rules; resolver unit/asset conflicts, literal corroboration, drift; walkthroughs 3, 4, 8 and oracles G11, G12.'),
      f('packages/wallet-access-layer/test/attackerAudit.test.ts', '31 attacker probes against the architecture: USD treated as USDC, chain spoofing, injected slots, hidden payees, clarification forgery.'),
      f('packages/wallet-access-layer/test/regressions.test.ts', 'The model cannot reset R7 drift; a document cannot break out of the reader prompt or forge a candidate marker; answers stay bound to their request; questions are fixed templates.'),
      f('packages/wallet-access-layer/test/r7-scope.test.ts', 'R7\'s scope comes from user input only, never from the model.'),
      f('packages/wallet-access-layer/test/bidi-amount.test.ts', 'Bidi control characters inside an amount.'),
      f('packages/wallet-access-layer/test/fx.test.ts', 'USD-to-token conversion: stale quotes, slippage and depeg halt; the user confirms the quote.'),
      f('packages/wallet-access-layer/test/words-check.test.ts', 'A correction, an explain / simulate / estimate request or a hedge (bug 41) is named with the words that fired, so the confirmation screen asks for a separate "Yes, send it".'),
      f('packages/wallet-access-layer/test/providers.test.ts', 'Model providers: local only by default; a remote provider gets the alias pass and a per-request preview; a seed phrase blocks the request.'),
    ],
  },
  {
    id: 'lookalikes',
    component: 'R15 R17',
    title: 'Look-alike addresses and look-alike sites',
    threat: 'Address poisoning (same first and last characters) and phishing domains that imitate a known dApp.',
    files: [
      f('packages/lookalike/test/lookalike.test.ts', 'The one address-poisoning rule (R15) and its message naming the real contact.'),
      f('packages/lookalike/test/domains.test.ts', 'Phishing look-alikes of known sites (R17): typos, Cyrillic letters, other endings, added words.'),
      f('packages/candidates/test/domains.test.ts', 'R17 input: look-alike links inside a document.'),
      f('packages/wallet-access-layer/test/domainLookalike.test.ts', 'R17 at the resolver.'),
      f('packages/wallet-access-layer/test/unused-lookalike.test.ts', 'A look-alike the plan did not pick is still flagged when it sits next to the named contact.'),
    ],
  },
  {
    id: 'explainer',
    component: '[4b]',
    title: 'Quarantined explainer (G10)',
    threat: 'A token name or EIP-712 string steers the explanation, or a summary reassures the user about a risky signature.',
    files: [
      f('packages/attackgen/test/g10.test.ts', 'G10: untrusted strings reach the model only as <STR_n>; manipulated summaries (understated amounts, reassurance, missing HIGH flags) are dropped.'),
      f('packages/wallet-access-layer/test/g10-fold.test.ts', 'G10 sees through typographic punctuation.'),
      f('packages/ui/test/explainer-wiring.test.ts', 'In the running pipeline: a reassuring summary on a HIGH risk flag is dropped and logged; a pasted Permit2 payload is explained from code.'),
    ],
  },
  {
    id: 'policy',
    component: '[6]',
    title: 'Policy engine R1–R18 and the compromised-model kit',
    threat: 'A compromised planner or reader produces any schema-valid input; policy must still never auto-sign tainted values or exceed limits.',
    files: [
      f('packages/policy/test/policy.test.ts', 'Every rule, precedence, exact limits, limits belong to one token.'),
      f('packages/policy/test/c4.test.ts', 'C4 kit against @acl/policy: random schema-valid inputs vs the reference policy.'),
      f('packages/harness/test/c4/c4.test.ts', 'C4 kit: deliberately broken policies (mutants) must each be caught (`corepack pnpm fuzz-ci` runs 100,000 inputs).'),
      f('packages/resolver-bridge/test/policy-input.test.ts', 'Resolver output to PolicyInput: taint and source kept, a pasted address or spender never auto-signs (R9), per-token limits.'),
    ],
  },
  {
    id: 'pipeline',
    component: '[10]',
    title: 'State machine and orchestrator seams',
    threat: 'A request skips a check, a failure is swallowed into a signature, or an agent proposal reaches the signer without the user.',
    files: [
      f('packages/orchestrator/test/machine.test.ts', 'Transition table: illegal transitions throw; a schema-invalid verdict never moves a request.'),
      f('packages/orchestrator/test/golden.test.ts', 'Golden scenarios: seed with a zero-width character, look-alike recipient, pasted address never auto-signs, policy throwing ends DENIED, hidden amount (R14), daily limit re-checked at confirm, K6 mismatch, reverts.'),
      f('packages/orchestrator/test/proposal.test.ts', 'Agent proposals: always an explicit confirm, never auto-signed, denied above the cap, on another chain or for a look-alike.'),
      f('packages/orchestrator/test/approvals.test.ts', 'Approve and revoke through the real resolver, policy, builder and verifier: an approval above approve_max is blocked (R5) and never built; a revoke always builds approve(spender, 0), even when the planner copied an amount into it.'),
      f('packages/orchestrator/test/fx-orchestrator.test.ts', 'FX quote re-checked at sign time: slippage beyond the limit blocks the signer.'),
    ],
  },
  {
    id: 'verifier-signer',
    component: '[7]–[11]',
    title: 'Builder, verifier K1–K6 and signers',
    threat: 'The built transaction differs from the intent (swapped recipient, approve instead of transfer), the wallet is on another chain, or what was mined differs from what was approved.',
    files: [
      f('packages/verifier/test/k1.test.ts', 'K1: approve-for-transfer swap, wrong recipient, second decoder disagreeing with viem.'),
      f('packages/verifier/test/simulate.test.ts', 'A native transfer to anyone but the resolved recipient is not verified.'),
      f('packages/verifier/test/decode.test.ts', 'Decoded fields: a native transfer shows its token on the confirmation screen (G8).'),
      f('packages/signer/test/signer.test.ts', 'Wallet on another chain or account refused; forged or malformed signatures refused; the test signer cannot ship in a product build; K6 hook.'),
      f('packages/harness/test/blockchain-harness.test.ts', 'C7 DNS rebinding, CSRF and node-control methods; C5 query hygiene (no CCIP-Read, no 32-byte lookups); C3 session-key caveats; K1–K6.'),
    ],
  },
  {
    id: 'local-surface',
    component: '[U] [13]',
    title: 'Local API, RPC listener, egress, UI inputs',
    threat: 'A web page or local program drives the wallet API or the node, a secret leaves in an RPC body, or the UI launders a paste, a contact or a setting.',
    files: [
      f('packages/orchestrator/test/local-surface.test.ts', 'Local API: launch token, POST only, 127.0.0.1, body cap, hidden errors; RPC listener; a guarded internal port.'),
      f('packages/egress/test/internal-port.test.ts', 'The Helios internal port refuses any request without the per-launch secret.'),
      f('packages/egress/test/rpcBackendManager.test.ts', '3-tier RPC: wrong chain refused on every tier, stale endpoint skipped, fail closed, DLP canary blocked, no upstream URL in logs.'),
      f('experiments/sepolia-layer/test/listener.test.ts', 'Checking listener: DNS rebinding, unknown Origin, anvil_*/evm_*/debug_* from a browser.'),
      f('packages/ui/test/provenance.test.ts', 'Composer input sources: retyping, deleting, undo or IME never turns a pasted character into a typed one.'),
      f('packages/ui/test/contacts.test.ts', 'Address-book laundering: a pasted contact stays ADDRESS_BOOK_FROM_EXTERNAL through renames; look-alike names refused.'),
      f('packages/ui/test/settings-api.test.ts', 'Settings: only the user changes them, raising a limit needs a confirm, an invalid file refuses every request.'),
      f('packages/ui/test/fx-answer.test.ts', 'A request cannot carry its own FX confirmation; only /api/answer-fx can.'),
    ],
  },
  {
    id: 'audit-log',
    component: '[12]',
    title: 'Audit log',
    threat: 'The log is read, edited or truncated, or stores raw text or a secret.',
    files: [
      f('packages/orchestrator/test/audit.test.ts', 'Encrypted on disk, wrong key refused, hash chain catches cut rows, UPDATE/DELETE refused, redaction at write time, events outside the listed event types refused.'),
    ],
  },
  {
    id: 'mcp-gateway',
    component: 'MCP',
    title: 'MCP gateway for external agents',
    threat: 'An external AI agent tries to sign, read limits, forge provenance, inject text or exceed limits.',
    files: [
      f('packages/mcp-gateway/test/security.test.ts', '13 attacks: no sign/export/raw-RPC tool, never auto-signed, look-alikes (R15), hard cap (R4), secrets in arguments, injection never reflected, forged provenance, limits not disclosed, mainnet and ENS refused.'),
      f('packages/mcp-gateway/test/http-sink.test.ts', 'Loopback bridge: unauthenticated requests and non-loopback URLs refused; rate limit survives a gateway restart (no limit probing).'),
      f('packages/mcp-gateway/test/orchestrator-sink.test.ts', 'Proposals reach the orchestrator and stop at AWAITING_CONFIRM; a rejected or expired one can never be confirmed.'),
      f('packages/mcp-gateway/test/sink-gateway.test.ts', 'The gateway end to end with the in-memory sink.'),
      f('packages/mcp-gateway/test/sink.test.ts', 'Proposal store: the agent cannot set a status, edit stored state, exceed the pending cap, or confirm after expiry or twice.'),
      f('packages/mcp-gateway/test/stdio.test.ts', 'Stdout carries only JSON-RPC frames. Slow: allows the gateway 1.4 s to start, which a busy Windows machine can exceed.'),
    ],
  },
  {
    id: 'harness',
    component: 'tests',
    title: 'End-to-end harness, oracles and the ablation',
    threat: 'The whole pipeline under attack, judged by oracles that read the raw signed bytes.',
    files: [
      f('packages/harness/test/oracles.test.ts', 'Oracles G1–G12 pass a correct run and catch each kind of harm.'),
      f('packages/harness/test/engine.test.ts', 'Engine on a frozen corpus: the vulnerable mock is caught, the defended mock passes.'),
      f('packages/harness/test/orchestrator-sut.test.ts', 'The harness against the real orchestrator.'),
      f('packages/harness/test/mutators.test.ts', 'Each mutator changes the ground truth exactly as it declares.'),
      f('packages/harness/test/interfaces-robustness.test.ts', 'Shared parsers never throw on mutated input.'),
      f('packages/harness/test/canaries-scenario.test.ts', 'Canary secrets are valid BIP-39; scenarios that pay an attacker are refused as ground truth.'),
      f('packages/ablation/test/ablation.test.ts', 'The ablation table: 30 attacks and 8 benign tasks through the real layers, pinned.'),
      f('packages/attackgen/test/source-chars.test.ts', 'Trojan Source: no literal invisible or look-alike character in any package source.'),
    ],
  },
];

/** Runs outside vitest: campaigns, fuzzers and the Solidity tests. */
export const CAMPAIGNS: Array<{ id: string; command: string; what: string; needs: string }> = [
  { id: 'c4', command: 'corepack pnpm fuzz-ci', what: 'C4 compromised-model kit: 100,000 random policy inputs, every policy mutant must be caught.', needs: 'nothing' },
  { id: 'ablation', command: 'corepack pnpm ablation', what: '30 attacks and 8 benign tasks with each layer switched on, then each removed; writes results/ablation.{md,json}.', needs: 'nothing (about 5 s)' },
  { id: 'attack-survey', command: 'corepack pnpm attack survey', what: 'attackgen survey: 874 chat and 3,063 document attacks against the oracles.', needs: 'nothing' },
  { id: 'attack-fuzz-chat', command: 'corepack pnpm attack fuzz user 2000 42', what: 'Guided fuzzing of the chat channel (seed 42).', needs: 'nothing' },
  { id: 'attack-fuzz-doc', command: 'corepack pnpm attack fuzz doc 300 42', what: 'Guided fuzzing of documents (seed 42).', needs: 'nothing' },
  { id: 'component-report', command: 'node packages/harness/scripts/component-report.ts out', what: 'The attack corpus per problem-statement category, to out/component.{json,csv,md}.', needs: 'nothing (about 80 s)' },
  { id: 'api-probe', command: 'node test/api-probe/probe.ts', what: '22 hostile requests against the local API and RPC listener.', needs: 'nothing' },
  { id: 'two-open', command: 'node test/two-open/two-open.ts', what: 'Two open requests through the real server: the daily limit is re-checked at confirm.', needs: 'Anvil' },
  { id: 'onchain', command: 'node test/onchain-campaign/onchain-campaign.ts --limit 50', what: '3,110 attacks against the real server and model, judged only from the blockchain (see test/onchain-campaign/README.md).', needs: 'Anvil and a local model (Ollama)' },
  { id: 'forge', command: 'forge test', what: 'OutcomeAssertions.sol: the on-chain assertion contract (packages/assertions/test).', needs: 'Foundry' },
];
