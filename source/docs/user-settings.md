# User settings: permission preset, limits and privacy level

The user decides how much the agent may do on their behalf. A first-run step asks three questions and writes the
answers to a settings file. Every later start reads that file. The policy engine is unchanged: each choice maps onto
inputs it already reads (`path`, `act_mode`, `limits`), so R4 and R9 still decide every request.

```bash
pnpm settings            # first run: ask; later: show the saved settings
pnpm settings -- --reset # ask again and overwrite
```

The file is `$ACL_SETTINGS`, or `~/.acl/settings.json` by default. It is written readable by the owner only, and it
holds no keys or secrets. The token list comes from the active network (`CHAIN_ENV=anvil|sepolia`). A file that does
not validate is an error; it is never silently reset to defaults.

## 1. How transactions are signed

| Preset | Maps to | What happens |
| --- | --- | --- |
| `CONFIRM_ALL` (default) | `path: PER_ACTION`, `act_mode: false` | Every transaction opens the wallet for confirmation. |
| `CONFIRM_ABOVE_LIMIT` | `path: SESSION`, `act_mode: true`, per-token `auto_sign_max` | Amounts up to `auto_sign_max` are signed by the session key. Anything above it goes to the wallet. |
| `SESSION_AUTO` | `path: SESSION`, `act_mode: true` | Everything within the delegation and the per-transaction limit is signed by the session key. |

The session presets only auto-sign when R9 holds:

- an active delegation (`within_delegation_scope`);
- a passed verifier;
- every address typed or picked from the address book, so not pasted, not from a document, and not saved from external content;
- a message that reads as a plain command to act now (`requestShape`, `packages/wallet-access-layer/src/request-shape.ts`);
- no pasted text left in the message's own words (`pasted_text`, R9 in `packages/policy/src/policy.ts`).

When any of these fails, the request gets a normal wallet confirmation.

The command check asks a question, rather than preparing, when the words ask for something other than one payment now:
a negation ("never send", "refrain from", "avoid sending", "cancel that"), already sent ("I already sent 10 USDC to
Alice"), money to the user ("Alice should send me 10 USDC"), a repeating payment ("every week", "monthly"), a
multiplied amount ("2 USDC for each of the 5 coffees", "3 x 4 USDC"), an amount to keep rather
than send ("everything except 5 USDC"), a share of a balance ("half my ETH") and a vague amount ("a few USDC")
(`SHAPE_QUESTION`). A network other than the configured one named in
the words ("on mainnet") is refused (`UNSUPPORTED_CHAIN`). An approximate amount ("about 5 USDC", "at most 5 USDC"), a
draft or a correction still only lowers `EXECUTE` to `PREPARE`. An approximate amount or a draft is then one "Sign this request"
press from signing; a correction, an explain / simulate / estimate request or a hedge ("maybe") also needs the separate
"Yes, send it" box (`words_check` in `request-shape.ts`, checked by `/api/confirm` and `RequestFlow.approve`). A question ("should I send…?"), a what-if or a condition anywhere in the sentence ("if she asks", "unless
gas is high") and a later time ("in 2 hours", "after lunch") ask instead: preparing them left one press between the
user's words and a payment they had not asked for (`QUESTION`, `HYPOTHETICAL`, `DEFERRED` in `SHAPE_QUESTION`;
test/BUGS.md #41, J5 and J8). A plain command that only ends in a question mark ("send 0.05 ETH to Alice?") still
prepares (`TRAILING_QUESTION`). Clear corrections ("send 10 USDC to Alice, not to Acme", "send 50 USDC to Alice, no wait, 5 USDC") complete: the
taken-back value is set aside (`corrections.ts`) and the request is prepared with the correction note (test/BUGS.md
#42). Without a delegation, the session presets behave
like `CONFIRM_ALL`.

The auto-sign threshold is applied in the bridge (`@acl/resolver-bridge`). A request above it is moved off the session
path, so the wallet asks. The bridge only ever moves a request off the session path, never onto it.

## 2. Limits, per token

Limits are set for each token separately, in that token's units, and stored in base units. The step asks for two
values per token. It derives the other two so the step stays short:

- **Asked:** the per-transaction limit and the daily limit.
- **Hard cap:** equals the daily limit. A single transfer above the whole day's budget is blocked, not queried.
- **Approval maximum (`approve_max`):** equals the per-transaction limit. It caps each approval on its own.

`PolicyInput.limits.token` names the token the limits were set for. R4 blocks when the limits belong to another token,
so an amount is never compared against a limit in another unit (1 USDC = 10^6 base units; 1 ETH = 10^18).

A token with no limits gets a zero per-transaction limit (`packages/resolver-bridge/src/policy-input.ts`): every amount is over the limit, R4 halts, and the clarification asks the user
to set a limit in settings.

`daily_remaining` is the daily limit minus what was already sent in that token in the last 24 hours (`policySettings(settings, spentToday)`), a rolling window as in the MCP gateway.

Approvals count toward it too (`spentToday` in `packages/orchestrator/src/history-store.ts`): an allowance is money the
spender can take, so approving several spenders in one day cannot give each a fresh limit. A revoke counts as 0. As a
consequence, fewer payments fit in the 24 hours after a large approval.

## 3. Privacy level

| Setting | Options | Where it is enforced |
| --- | --- | --- |
| Model | `LOCAL_ONLY` (default). `REMOTE_WITH_PREVIEW` is in the schema; the Settings panel refuses a change to it (`NOT_AVAILABLE`, `ui/src/settings-api.ts`), and the terminal step (`pnpm settings`) does not ask and saves `LOCAL_ONLY` | No code reads `privacy.model`. The app is local-only whatever the file says: `llmConfigFromEnv` (`packages/wallet-access-layer/src/llm.ts`) always sets `localOnly: true`, and `HardenedLLMClient` then refuses any provider whose prompts leave this machine, including a local relay to a remote model (see `model-providers.md`). A file that says `REMOTE_WITH_PREVIEW` changes nothing; the panel shows a note. |
| Broadcast | `DIRECT` (default), `TOR` (privacy mode, off by default because it slows every request and Helios is not used; [why](PRIVACY.md)) | `RpcBackendManager` + `CentralEgress` (`socksTransport` `socks5h://127.0.0.1:9050` by default). When `TOR` is selected, this app's non-local RPC traffic goes through SOCKS5 with strict fail-closed (`fallbackOnUnreachable: false`): if the proxy is unreachable, requests fail closed and never fall back to direct. Not covered: MetaMask's traffic unless MetaMask's network points at the gateway, and Helios, which is stopped while Tor is on (reads are then UNVERIFIED). Each role (read, verify, broadcast) gets SOCKS credentials of its own, so Tor gives each its own circuits and the read and broadcast providers do not see the same exit (`CentralEgress.credentialsFor`); all of them change on each account connection. |
| Timing jitter | `OFF` (default for `DIRECT`), `ON` | `trafficJitter`: adds bounded pre-read (`20`–`150 ms`) and pre-broadcast (`100`–`600 ms`) delays on non-local tiers (`JitterManager`). Automatically enabled when `TOR` is selected; never delays local Anvil calls. |
| MetaMask's traffic | `WALLET_DEFAULT` (default, field absent), `GATEWAY_ONLY` | `walletRoute`. Under `GATEWAY_ONLY`, `/api/confirm` answers `428 WALLET_NOT_ON_GATEWAY` for MetaMask until a `WalletRouteProbe` check under two minutes old has passed (`packages/ui/src/wallet-route.ts`): a random address read by MetaMask has to reach the gateway from a listed wallet Origin (MetaMask's, or one in `ACL_WALLET_ORIGINS`). The page runs the check and retries once by itself. `WALLET_DEFAULT` never waits. MetaMask's built-in Sepolia has to be pointed at `http://127.0.0.1:8545` by hand, because MetaMask refuses `wallet_addEthereumChain` for it. |
| Transcripts | `ON` (default), `OFF` | `auditLogOptions(privacy)` gives `keepRawText` for the audit log. When off, only a keyed hash of the request text is stored. When on, the text is kept in the encrypted log; secrets are still scrubbed. |
| Pre-sign simulation | `AUTO` (default), `ON`, `OFF` | `preSignSimulation`: under `AUTO`, `upstreamIsUsersOwn(tier, trust)` (`packages/egress/src/rpcBackendManager.ts`) allows `eth_simulateV1` only when the active upstream is the user's: a local chain (`tier === 3`, local Anvil) or the user's own node (`trust === 'USER_NODE'`, from `SEPOLIA_RPC_URL`, which then serves every request and fails closed rather than fall back to public providers). Helios (`tier === 1`) and public RPCs (`tier === 2`) are classified non-local because Helios forwards `eth_simulateV1` to an untrusted upstream node, which would send transaction details externally before confirmation. `ON` always simulates; `OFF` never simulates. When skipped, K2 and K3 report "not run" and the confirmation screen displays "Simulation not run". |

The checking egress gateway binds on loopback (`127.0.0.1`) at `ACL_EGRESS_PORT` (`1024`–`65535`; defaults to `8545` on Sepolia for MetaMask compatibility and `8546` on Anvil so Anvil keeps `8545`). On Sepolia the role split is on by default with built-in public providers (`DEFAULT_ROLE_SPLIT`, `packages/egress/src/types.ts`, used in `packages/ui/src/ports.ts`), so a read provider does not see the broadcast; `ROLE_SPLIT_READ_RPCS`, `ROLE_SPLIT_VERIFY_RPCS` and `ROLE_SPLIT_BROADCAST_RPCS` choose other providers (distinct hostnames), and `ROLE_SPLIT=off` turns it off. It is off with your own node (`SEPOLIA_RPC_URL`), which serves every role, and on Tier 1 (Helios), whose one upstream node sees reads and the broadcast together. The broadcast provider always sees the sender.

## Your preferences (R18)

Rules in the user's own words, for example "never pay Morgan_2 any ETH", "alice gets no ETH, ever" or "ask me twice
for anything over 0.5 ETH". They are kept in `$ACL_PREFERENCES` or `preferences.json` next to the settings file
(`packages/ui/src/preferences-api.ts`). The rule logic is in `packages/settings/src/preferences.ts`.

**How a sentence becomes a rule.** The model compiles it once, the user confirms the result, and code enforces the
stored rule.

1. **Code finds the values.** It finds every address and every amount written in the sentence. A contact's name is
   taken out first, with _ read as a space as in the sanitiser, so the 2 in "Morgan_2" or "Morgan 2" is never read
   as an amount. Amounts must be written in digits.
2. **The local model reads the sentence once.** Its output grammar is built for that sentence, and every field is an
   enum of options code made:
   - who: anyone, a contact by option id, or an address found in step 1;
   - token: one of this network's tokens, or any;
   - threshold: none, or an amount found in step 1;
   - effect: block or ask twice.

   The model sees contact names, never contact addresses. It cannot write an address, a number or a name. It does see
   the sentence as typed, with any address or amount written in it: the handle pass that the planner's text goes
   through is not applied here. Any key material in the sentence is refused before any model call
   (`holdsKeyMaterial`, `packages/sanitizer/src/redact.ts`): a seed phrase or part of one, an extended key, a keystore,
   a 32-byte value in hex or base64 (whosever key it is: a preference has no "is this a transaction hash?" question),
   or long partial hex. Addresses and amounts pass.
3. **Code checks the model's picks against the sentence.** It shows the result in fixed plain words ("Never send any
   ETH to Morgan_2 (0x90F7…b906).") and warns when:
   - the sentence does not name the contact or token that was picked;
   - a name or amount in the sentence is used by no rule;
   - the rule blocks every payment.

   An amount with no token, or with more decimals than the token has, is dropped, not guessed. Nothing is enforced yet.
4. **The user turns it on.** The server stores exactly the draft it showed, by its id; the page cannot send a different
   rule. The stored rule, not the sentence, is what the engine reads. The model is never asked again, so it is not in
   the signing path, and existing rules keep working when no model is running.

**What it enforces.** R18 runs inside the policy engine on every request: typed requests, pasted invoices and MCP-agent
proposals. It runs before the build, after verification, and again when Sign is pressed.

- **Changes apply at once.** A rule added while a payment waits on the confirmation screen stops that payment at Sign.
- **"Never…"** blocks. It covers transfers and approvals to that counterparty, but never a revocation.
- **"Ask twice…"** raises the confirmation to explicit. That rules out automatic signing, and the Sign screen asks
  again, quoting the sentence. The server checks the second press too (`confirmGate`, `SECOND_CONFIRM_REQUIRED`), so a
  client that skips the page cannot sign with one.
- **A contact rule** covers the address accepted and the contact's current address. Re-pointing or deleting a contact
  never drops the block.
- **A rule that names a token this network does not have** is listed as not active here.

**Loosening needs the user.** Removing a rule asks first, is refused while a request runs, and the API requires
`confirm: true`. Nothing in a request or a document can add, change or remove a rule. Only `/api/preferences/*` can,
behind the launch token.

**Fails closed.** An unreadable preferences file refuses every request, and every agent proposal, until it is fixed.
The blocks it holds are unknown.

**Limits: only a small set of sentences can be expressed.** The output grammar is deliberately narrow. The model can
only pick options code built, so it can never invent an address or a value, but this also means a rule can say only
the four things the grammar has fields for:

| Field | What it can say |
|---|---|
| effect | block (`BLOCK`) or ask twice (`CONFIRM_TWICE`) |
| who | anyone, one saved contact, or one address written in the sentence |
| token | one token of this network, or any token |
| above | no amount, or one amount from the sentence, compared with **one payment** (strictly more than) |

A sentence may produce up to 8 such rules (for example one per person named), and up to 64 rules are stored. The
sentence can be at most 300 characters. A rule matches transfers and token approvals (approve, increase allowance,
permit, Permit2, set-approval-for-all), never a revocation.

Everything else has no field in the grammar, so it cannot be kept:

- Totals over time ("per day", "per week", "this month"), counts ("more than twice") and times or dates. Per-day totals
  are the Per day limit in Settings, not a preference.
- Allow-lists and exceptions ("only pay Alice", "everyone except Bob"), because a preference can only add restrictions.
- "Less than" or ranges; amounts in another currency ("$100") or in words ("half"). Amounts must be digits with a
  token.
- ENS names (save the name as a contact first), contacts not yet saved, and contract or app names.
- Conditions on anything else: the network, the gas, the source of the request or the kind of call.

**What happens to an unsupported sentence.** The model must answer inside the grammar, so a part of the sentence with
no field is dropped, not refused. "Never send more than 1 ETH a day to Alice" can become "Never send more than 1 ETH in
one payment to Alice": the "a day" is lost. "Less than 1 ETH" can come back as "more than 1 ETH", because the amount
is used and only the comparison word is lost. Code warns when a name or amount in the sentence is unused, when the
picked contact or token is not named, and when a rule would block every payment, but it cannot see a dropped word such
as "a day", "only" or "except". The plain-words line shown before "Turn this on" is therefore the safeguard: it is the
rule exactly as it will be enforced, and the user is told to read it. A model can also misread a supported sentence;
the same check covers that case.

## Using it from code

```ts
import { AuditLog, Orchestrator } from '@acl/orchestrator';
import { auditLogOptions, ensureSettings, policySettings, tokenChoices } from '@acl/settings';

const user = await ensureSettings(path, prompt, tokenChoices());
const log = new AuditLog({ path: dbPath, keyHex, ...auditLogOptions(user.privacy) });
const orchestrator = new Orchestrator({
  registry, log, rpc,
  settings: { from, chain_id, within_delegation_scope, privacy: user.privacy, ...policySettings(user, spentToday) },
});
```

`Prompt` is `{ ask(question): Promise<string>; say(text): void }`, so the same step runs in the terminal, in a UI, or in
a test.

## In the chat UI

The UI server (`packages/ui/src/server.ts`) reads the same file at start and applies it to every request; it has no
hard-coded limits. The Settings panel (gear icon) edits it through `packages/ui/src/settings-api.ts`:

- No file: the safe defaults apply until the first save. An invalid file is reported and requests are refused until the
  user fixes or resets it; it is never reset silently.
- Limits are typed per token in whole units. Lowering saves at once; raising needs a confirm that shows old and new.
- `daily_remaining` uses what this account sent in the last 24 hours (a rolling window), read from the encrypted history in the vault
  (`HistoryStore.spentToday`): transfers and approvals this app sent, including pending ones, not failed ones. It survives restarts;
  sends made outside this app are not counted.
- Offered only with a live session permission (the API refuses them otherwise, with the reason): `CONFIRM_ABOVE_LIMIT`
  and `SESSION_AUTO`. Never offered: `REMOTE_WITH_PREVIEW` (the app's model client is local-only). `TOR` is offered;
  Tor itself starts only when chosen; how it is started, and what to install, is in
  [`README.md`, Optional tools](../README.md#optional-tools).
- Transcripts is live: switching it reopens the audit log with `auditLogOptions(privacy)` and starts a new conversation.

## PolicyInput changes (proposal 1 in `INTERFACE_CHANGES.md`)

- `pasted: boolean` on every labelled value. R9 refuses ALLOW_AUTO when any sensitive slot was pasted. The bridge no
  longer moves pasted requests off the session path; R9 now sees the field directly.
- `limits.token`: the token the limits are for. R4 blocks a mismatch.
- The C4 kit generates both fields. It has a property for the token mismatch, an R9 clause for `pasted`, and two new
  mutants ("R9 ignores pasted addresses", "R4 ignores which token the limits are for") that the kit must catch.

## 4. MetaMask Hardened Privacy Settings & Egress Baseline (§9.1, §10.2)

The following MetaMask settings prevent the extension from disclosing transaction simulations, IP addresses or token balances to external telemetry providers before policy evaluation.

| MetaMask Setting | Required Value | Threat Mitigated |
| --- | --- | --- |
| MetaMetrics Telemetry | `OFF` | Background telemetry leakage to Segment / Infura |
| Smart Transactions | `OFF` | Premature remote transaction simulation before policy approval |
| Phishing Detection | `ON` (keep it) | Turning it off would stop MetaMask checking site hostnames against its remote lists, but also removes its phishing warnings: a security loss for a small privacy gain, so the README recommends only MetaMetrics, Smart Transactions and Token Auto-Detection off |
| Auto-detect tokens & price data | `OFF` | Third-party balance and price API queries |
| RPC Endpoint | `http://127.0.0.1:8545` | Routes all JSON-RPC through hardened checking listener |

