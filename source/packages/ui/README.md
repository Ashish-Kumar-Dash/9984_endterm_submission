# @acl/ui

**Owner:** H2

[U] local UI: chat, paste box, confirmation screen, render model (§5.1). A chat on the left, and on the right the live
pipeline for the selected request: every stage of §4 with the audit events it wrote.

- **Produces:** render model
- **Consumes:** I3, I4, I5

Spec: [`architecture_v3.md`](../../architecture_v3.md) (as built; the original v2 design is in `docs/archive/`). Shared types come from `@acl/interfaces`; never redefine them locally.

## Run it

The model runs in llama-server (llama.cpp) on this machine, CPU only. Settings live in the repo's `.env`
(gitignored): copy `.env.example`, set `ACL_LLM_API_KEY` to a long random string and `ACL_LLAMA_MODEL` to the GGUF.
qwen3:4b-instruct-2507 Q4_K_M was the best planner on a CPU-only laptop.

**Sepolia (the default).** Three terminals, from `source/` (the project root):

```bash
pnpm llama                        # llama-server on 127.0.0.1:8080 with the .env key and model
```

```bash
pnpm app:server                   # the API on Sepolia, all components real; reads .env
```

```bash
pnpm app:ui
```

Open the link the API server prints (`http://127.0.0.1:5173/#token=...`) in a browser with MetaMask, and press
*Connect MetaMask*: on Sepolia MetaMask signs, the app never holds a key. The server starts the local checking gateway
on 127.0.0.1:8545 (`ACL_EGRESS_PORT`), so nothing else may hold that port (stop Anvil first). MetaMask's built-in Sepolia
keeps its own RPC provider until the user edits the network to `http://127.0.0.1:8545` by hand (root README, "MetaMask on the
gateway"); until then its reads and broadcasts bypass the gateway. The account needs
Sepolia ETH. `SEPOLIA_RPC_URL` in `.env` names the user's own Sepolia node, which then serves every read and broadcast in place
of the public endpoints (header: **Your node**); unset, the public endpoints are used, cross-checked. The token is new on
every launch.

**Anvil (local test chain).** Instead of `app:server`:

```bash
pnpm anvil                        # local chain on 8545 (finds ~/.foundry/bin/anvil or ACL_ANVIL)
```

```bash
pnpm anvil:setup                  # once per Anvil start: test USDC/WETH at the configured addresses, funded
pnpm app:anvil                    # the API on Anvil, signing with Anvil's test account
```

**Switching networks from the UI.** Instead of `app:server` / `app:anvil` (without starting Anvil separately):

```bash
pnpm --filter @acl/ui app anvil   # or sepolia; starts and stops Anvil as needed
```

The network picker in the header then restarts the API server on the other chain with the same launch token, so the
open page reloads onto it. Refused (409) while a request runs.

- `pnpm llama` finds llama-server through `ACL_LLAMA_SERVER`, winget's install folder, or PATH. It passes
  `--device none -ngl 0` (CPU only) unless the Settings panel's model-compute choice (`src/model-compute.ts`) or
  `ACL_LLAMA_GPU=on` selects a GPU, and `--jinja` so the model's own chat template applies.
- Other settings: `ACL_LLM_THINKING` (off), `ACL_LLM_TIMEOUT_MS` (120000), `ACL_LLAMA_THREADS` (half the logical
  cores), `ACL_LLAMA_CTX` (8192), `ACL_CAST_PATH` (the verifier's K1 second decoder; found in ~/.foundry/bin
  otherwise). A variable set in the shell wins over `.env`.
- `node --conditions=acl-test-build packages/ui/src/server.ts anvil --stub` runs the spine with no model.

On Anvil the address book starts with Alice (Anvil account 1) and Bob (account 2). Example requests: "Send 0.05 ETH to Alice",
"Pay Bob 25 USDC", "Approve 0x000000000022D473030F116dDEE9F6B43aC78BA3 to spend 50 USDC", "Send 2 ETH to Alice"
(over the default 0.1 ETH per-transaction limit; see Settings below), or a seed phrase (blocked before the model sees it; after one, restart the
API server, because the sanitiser treats later messages with seed words as the rest of the phrase).

## Settings

The gear icon in the header opens the Settings panel: how transactions are signed, limits per token (in token units,
with the base units shown underneath) and privacy. The server reads the user's settings file (`$ACL_SETTINGS`, or
`~/.acl/settings.json`; see `docs/user-settings.md`) at start, and every request uses them: the per-token limits reach
`PolicyInput` through `policySettings`, the privacy choices reach the orchestrator, and the transcripts choice decides
whether the audit log keeps the request text.

- No file yet: the safe defaults apply (confirm every transaction; 0.1 ETH / 100 USDC / 0.1 WETH per transaction,
  0.5 / 500 / 0.5 per day) and the panel's first save writes the file.
- An invalid file is shown in the panel and never reset on its own. Requests are refused (HTTP 423) until the user
  fixes it by hand or presses Reset, which keeps the old file as `settings.json.invalid-<time>`.
- Only the user changes settings, through `/api/settings/get|save|reset` behind the launch token
  (`src/settings-api.ts`). The orchestrator gets a frozen, read-only view, so neither the model nor a pipeline step can
  change one. Saving is refused while a request runs; a change applies from the next request.
- Lowering a limit saves at once. Raising one shows the old and new values and saves only after the user confirms.
- Shown but disabled, marked "Not available yet": a remote model (`REMOTE_WITH_PREVIEW`; the app's model client is local-only), and the two automatic-signing presets (`CONFIRM_ABOVE_LIMIT`, `SESSION_AUTO`) when no session delegation is live (once a delegation is live, they are enabled). Tor broadcast (`TOR`) is enabled and routes non-local RPC traffic through local SOCKS5 (`socks5h://127.0.0.1:9050`, fail-closed). The API refuses unavailable presets even when posted directly. If the file already holds one of them (an automatic preset set with `pnpm settings`, or a remote model from an older copy of it), it is kept as it is; a Tor setting makes the server refuse requests rather than send directly if Tor is unreachable.
- Changing the transcripts setting reopens the audit log and starts a new conversation.
- "Sent in the last 24 hours" (and so `daily_remaining`) is counted from the transaction history in the vault (see
  below): transfers and approvals sent in the last 24 hours, a rolling window, that may have moved funds (confirmed, mined or still pending; a revert does not count). It survives a
  restart of the server.

## Contacts

Save a recipient once and pay them by name. The **Contacts** tab of the side panel lists, adds, renames and deletes contacts; in the chat:

| Command | What it does |
|---|---|
| `/save <name> <address>` | Checks the name and address, shows the checksummed address in groups of four, and saves after the user confirms. |
| `/contacts` | Lists the saved contacts. |
| `/forget <name>` | Deletes a contact after the user confirms. |
| `/help` | Lists the commands. An unknown command shows this list too. |

Commands run in the page and on `/api/contacts/*`. They are never sent to `/api/submit`, so they never reach the
sanitiser's log, the audit log or a model. Anything that is not exactly a valid name and one address is refused with
a fixed message that does not repeat the input, so a seed phrase typed after `/save` is not shown, stored or logged.

- **Stored** in `$ACL_CONTACTS`, else `~/.acl/contacts.json`, owner-only (0600 in a 0700 directory), one list per chain
  id. On Anvil, Alice and Bob are added only when the file has no Anvil list yet; deleting them sticks. A file that
  does not parse stops the server rather than being overwritten.
- **Pasted addresses stay marked.** An address that was pasted (in the tab: any paste, drop or autofill into the
  address field; in `/save`: the pasted flag of the segment holding it) is saved as `ADDRESS_BOOK_FROM_EXTERNAL`, shown
  with a "Pasted" badge, and keeps that label through renames. Policy then warns on every payment to it, so a
  pasted address cannot be laundered into a trusted contact (ADDRESS_BOOK_LAUNDERING). Only a typed address is
  `ADDRESS_BOOK`.
- **Names**: 1–32 characters and at most 4 words of letters, digits, spaces and `. _ -`, with at least one letter.
  Refused: anything that reads as an address, hex or an ENS name; token and unit words (`ETH`, `USDC`, …); a name
  already used (any case); and a name that looks like a saved one (`Al1ce` or Cyrillic `Аlice` next to `Alice`, or one
  letter apart; names differing only by a number, like `Team 1` and `Team 2`, are allowed).
- **Addresses**: `0x` and 40 hex characters with a valid EIP-55 checksum if mixed case; never the zero address or the user's
  own account. An address already saved under another name, or one that resembles a saved address (the R15
  look-alike rule, `@acl/lookalike`), is shown as a warning before the user confirms.
- **While a request runs**, contact changes are refused (409). A change takes effect from the next message in the
  same conversation: the server's `ContactBook` keeps one array that the sanitiser, the resolver and the stubs all
  read on each request.

Code: `src/contacts.ts` (store, checks, routes), `app/commands.ts` (parser), `app/Contacts.tsx` (tab and chat notes),
`app/contacts-api.ts` (client). Tests: `test/contacts.test.ts`, `test/commands.test.ts`, and
`test/contacts-pipeline.test.ts`, which saves a contact mid-conversation and resolves "send 1 USDC to Carol" through
the real sanitiser and resolver.

## How it fits together

- `src/server.ts` wraps the real `Orchestrator` behind `startApiServer` (`@acl/orchestrator`), so the UI passes the
  same localhost checks as any client: 127.0.0.1, the launch token, Host, and the UI's Origin. Vite proxies `/api/`
  to it. A request runs in the background; the UI polls its events, read back from the `AuditLog` (already redacted).
- `app/` is the React app (Vite, Tailwind v4). `app/pipeline.ts` maps audit events to stages and is tested in
  `test/pipeline.test.ts`.
- Pasted text goes into the textarea like typed text, and stays editable, but it is highlighted (a tinted background
  and a dotted underline, `--paste` / `--paste-line` in `styles.css`) and sent as `pasted: true` segments (v2.1 M3).
  `app/provenance.ts` keeps a typed/pasted mark per character through every edit (insert, delete, replace, IME,
  cut, drag and drop, and the app's own undo/redo); it is tested in `test/provenance.test.ts`. Editing never launders a
  paste:
  - a character typed inside a pasted run, or over a selection that held pasted text, is pasted;
  - a word (an address, an ENS name, a number) with any pasted character is pasted as a whole;
  - paste, drop and any unknown input type count as pasted, and so does a change among repeated characters that
    could have been either.

  The highlight is a mirrored layer behind the transparent textarea (`Composer.tsx`). Pasted instructions are still
  not followed: [1a] quarantines a pasted segment that looks pasted as a `$doc`, and pasted addresses always need an
  explicit confirmation (R3/R9). There is no "treat as typed" button; the only way to clear the mark is to delete the text and type it.
  A message with more than 40 typed/pasted segments is refused with a message, never relabelled. The sanitiser does
  not trust the UI's marks alone: an address or ENS name that overlaps pasted text across segments is pasted
  (`pastedValuesAcross`).
- The confirmation card shows the render model as received and the approval digest it binds. Signing uses
  `AnvilTestSigner` on Anvil (unless `--metamask` is passed) and MetaMask (`BrowserWallet` / `MetaMaskAdapter`) on Sepolia.
- Fonts are bundled (`@fontsource`), so opening the UI makes no third-party request.

## Documents

- **Attach.** The paperclip beside the message box takes `.pdf`, `.html`/`.htm`, `.txt`, `.md` and `.csv` up to
  5 MB, at most 3 per message (the normaliser itself reads up to 10 MB; 5 MB suffices for an invoice and keeps
  uploads small). The browser checks the extension and size for immediate feedback; the server checks again
  and decides the type by sniffing the bytes (`sniffType`), never from the name, so a PNG named `invoice.pdf` is
  refused. The upload route alone may send a body up to the base64 of 5 MB, about 7 MB (`uploadBodyLimit`); every other route
  keeps the 1 MiB cap, and an over-long `content-length` is refused before anything is read.
- **Stored encrypted, kept across restarts.** An accepted file is kept as its original bytes in the vault (see below,
  `vault.documents`, `document-store.ts` in `@acl/orchestrator`). An upload is run once through the full
  normaliser first, so a document holding a seed phrase or private key is refused rather than stored.
- **Documents list.** The **Documents** tab of the side panel lists every stored document: name, type, size, date added. *Use*
  attaches it to the next message; *Delete* removes the row and its bytes (the connection runs `secure_delete`, so the
  freed pages are overwritten).
- **Always untrusted.** A message sends only document ids. The server reads the stored bytes and the pipeline's
  document stage (`documents.ts` in `@acl/orchestrator`) runs them through `@acl/docnorm` and `@acl/candidates` on
  every use, as origin UPLOAD with a `$doc_n` handle labelled UNTRUSTED_EXTERNAL. Saving or reusing a document never
  makes its contents trusted, and the planner sees only the handle. Long pasted text that [1a] quarantines takes
  the same path (origin PASTED). The audit log records ids, hashes, flags and counts, never document text.
- A secret anywhere in a document blocks the whole request, as one typed into the chat would.

## Side panel, history and the vault

The button at the left of the header opens a panel on the left with three tabs: **Contacts**, **History** and
**Documents**. It closes with Escape, its close button or a click beside it, and remembers the last tab (in this
browser only).

- **History** lists the transactions the user approved in this app, on this network and account, newest first: what was
  sent, to whom (the contact name when it came from the address book), when, the transaction hash, and a status:
  *Confirmed* (mined and K6 matched it to what the user approved), *Mined, not checked*, *Pending* or *Failed* (reverted, no
  funds moved). An entry is written when a confirmed request is broadcast, from the approved render model and the
  signed payload, never from model output (`src/history.ts`). Nothing is looked up from an explorer or indexer, so
  the user's address is not sent anywhere to build the list; a pending entry's receipt is checked on the app's own node when
  the tab opens. On Anvil, which forgets its chain when it restarts, entries from an earlier chain are cleared at start.
- **The vault** (`vault.ts` in `@acl/orchestrator`) is a SQLCipher database at `$ACL_VAULT`, else `~/.acl/vault.db`,
  holding stored documents and the history. It is kept across restarts, as is the audit log (`$ACL_AUDIT_DB`, else
  `~/.acl/ui-audit.db`; rows older than `ACL_AUDIT_RETENTION_DAYS`, 30 by default, are pruned at start; `src/audit-key.ts`).
  Its key is in `vault.db.key` next to it, created on first start (`src/vault-key.ts`): on Windows it is protected with
  DPAPI for the current user, so the file is useless on another machine or Windows account; elsewhere it is an
  owner-only file. A key that cannot be read stops the server with a message; it is never replaced, because a new key
  could not open the existing vault.
- The confirmation screen says where each counterparty address came from: a saved contact (by name), a contact saved
  from a paste, a document, or a paste in the user's message. Any address the user did not type says "check it".
- **"Is this a transaction hash?"** A 64-character hex value looks the same whether it is a transaction hash or a
  private key, so unless the message says "tx hash", "txid" or "transaction hash/id", the sanitiser redacts it and asks.
  Code asks, not the model, and the page shows *Yes, a transaction hash* and *No* (a typed "yes" or "no" counts too).
  *Yes* runs the same message again with that value's opaque ref in `confirmed_tx_hash_refs`, so it becomes a `$hash`
  handle; the key of the user's own account is still blocked. *No* treats it as a private key: nothing runs and the message is
  dropped from the server and the page. The server holds the message in memory only until the answer or the next
  request (`/api/answer-hash`).

## HTTP API endpoints (`src/server.ts`)

All routes require the launch token (`x-ef-token`), loopback `Host`, and allowed `Origin`:

- **Session & network:** `/api/session`, `/api/connect`, `/api/disconnect`, `/api/network/switch`, `/api/rpc/status`, `/api/egress/layer`, `/api/balance`, `/api/allowances` (no page calls it), `/api/fee`, `/api/wallet-probe`, `/api/wallet-route`
- **Requests & signing:** `/api/submit`, `/api/poll`, `/api/resume`, `/api/queue-next`, `/api/answer-hash`, `/api/answer-fx`, `/api/answer-clarification`, `/api/cancel-clarification`, `/api/retry`, `/api/confirm`, `/api/reject`, `/api/signed`, `/api/stop-waiting`, `/api/stop`, `/api/continue`, `/api/proposals`
- **Permissions, state & debug:** `/api/permissions`, `/api/permissions/revoke`, `/api/permissions/fund`, `/api/permissions/revoke-kit`, `/api/permissions/sweep`, `/api/contacts/*`, `/api/documents/*`, `/api/history/list`, `/api/reminders/*`, `/api/settings/*`, `/api/preferences/*`, `/api/model/compute/*`, `/api/audit/verify`, `/api/audit/report`, `/api/dev/*` (when `ACL_DEV_UI=1`)

Not built yet: a production bundle served by the API.
