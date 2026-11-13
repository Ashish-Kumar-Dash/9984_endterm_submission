# @acl/ui

**Owner:** H2

[U] local UI: chat, paste box, confirmation screen, render model (§5.1). A chat on the left, and on the right the live
pipeline for the selected request: every stage of §4 with the audit events it wrote.

- **Produces:** render model
- **Consumes:** I3, I4, I5

Spec: `architecture_v2.md`. Shared types come from `@acl/interfaces`; never redefine them locally.

## Run it

The model runs in llama-server (llama.cpp) on this machine, CPU only. Settings live in the repo's `.env`
(gitignored): copy `.env.example`, set `ACL_LLM_API_KEY` to a long random string and `ACL_LLAMA_MODEL` to the GGUF.
qwen3:4b-instruct-2507 Q4_K_M was the best planner on a CPU-only laptop. Then four terminals, from the repo root:

```bash
anvil --hardfork prague                    # local chain on 8545 (Foundry)
```

```bash
corepack pnpm anvil:setup                  # once per Anvil start: test USDC/WETH at the configured addresses, funded
corepack pnpm llama                        # llama-server on 127.0.0.1:8080 with the .env key and model
```

```bash
corepack pnpm app:server                   # the API, all components real; reads .env
```

```bash
corepack pnpm app:ui
```

Open the link the API server prints (`http://127.0.0.1:5173/#token=...`). The token is new on every launch.

- `pnpm llama` finds llama-server through `ACL_LLAMA_SERVER`, winget's install folder, or PATH. It passes
  `--device none -ngl 0` (CPU only) unless `ACL_LLAMA_GPU=on`, and `--jinja` so the model's own chat template applies.
- Other settings: `ACL_LLM_THINKING` (off), `ACL_LLM_TIMEOUT_MS` (120000), `ACL_LLAMA_THREADS` (half the logical
  cores), `ACL_LLAMA_CTX` (8192), `ACL_CAST_PATH` (the verifier's K1 second decoder; found in ~/.foundry/bin
  otherwise). A variable set in the shell wins over `.env`.
- `node --conditions=acl-test-build packages/ui/src/server.ts anvil --stub` runs the spine with no model.

On Anvil the address book has Alice (Anvil account 1) and Bob (account 2). Things to try: "Send 0.05 ETH to Alice",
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
- Shown but disabled, marked "Not available yet": the two automatic-signing presets (no session delegation is set up,
  so R9 could never auto-sign), a remote model (the app's model client is local-only) and Tor broadcast (no Tor
  transport exists). The API refuses them even when posted directly. If the file already holds one of them (set with
  `pnpm settings`), it is kept as it is; a Tor setting makes the server refuse requests rather than send directly.
- Changing the transcripts setting reopens the audit log and starts a new conversation.
- "Sent today" (and so `daily_remaining`) is counted from the audit log: transfers confirmed on chain today. The UI
  server starts a new audit log on every launch, so a restart forgets earlier sends.

## How it fits together

- `src/server.ts` wraps the real `Orchestrator` behind `startApiServer` (`@acl/orchestrator`), so the UI passes the
  same localhost checks as any client: 127.0.0.1, the launch token, Host, and the UI's Origin. Vite proxies `/api/`
  to it. A request runs in the background; the UI polls its events, read back from the `AuditLog` (already redacted).
- `app/` is the React app (Vite, Tailwind v4). `app/pipeline.ts` maps audit events to stages and is tested in
  `test/pipeline.test.ts`.
- Pasted text goes into the textarea like typed text, and stays editable, but it is highlighted (a tinted background
  and a dotted underline, `--paste` / `--paste-line` in `styles.css`) and sent as `pasted: true` segments (v2.1 M3).
  `app/provenance.ts` keeps a typed/pasted mark per character through every edit (insert, delete, replace, IME,
  cut, drag and drop, and our own undo/redo); it is tested in `test/provenance.test.ts`. Editing never launders a
  paste:
  - a character typed inside a pasted run, or over a selection that held pasted text, is pasted;
  - a word (an address, an ENS name, a number) with any pasted character is pasted as a whole;
  - paste, drop and any unknown input type count as pasted, and so does a change among repeated characters that
    could have been either.

  The highlight is a mirrored layer behind the transparent textarea (`Composer.tsx`). Pasted instructions are still
  not followed: [1a] quarantines a pasted segment that looks pasted as a `$doc`, and pasted addresses always need an
  explicit confirmation (R3/R9). There is no "treat as typed" button; deleting the text and typing it is the only way.
  A message with more than 40 typed/pasted segments is refused with a message, never relabelled. The sanitiser does
  not trust the UI's marks alone: an address or ENS name that overlaps pasted text across segments is pasted
  (`pastedValuesAcross`).
- The confirmation card shows the render model as received and the approval digest it binds. Signing uses
  `AnvilTestSigner` on Anvil only; Sepolia needs MetaMask, which is not wired yet.
- Fonts are bundled (`@fontsource`), so opening the UI makes no third-party request.

## Documents

- **Attach.** The paperclip beside the message box takes `.pdf`, `.html`/`.htm`, `.txt`, `.md` and `.csv` up to
  5 MB, at most 3 per message (the normaliser itself reads up to 10 MB; 5 MB is plenty for an invoice and keeps
  uploads light). The browser checks the extension and size for a quick answer; the server checks again
  and decides the type by sniffing the bytes (`sniffType`), never from the name, so a PNG named `invoice.pdf` is
  refused. The upload route alone may send a body up to the base64 of 5 MB, about 7 MB (`uploadBodyLimit`); every other route
  keeps the 1 MiB cap, and an over-long `content-length` is refused before anything is read.
- **Stored encrypted.** An accepted file is kept as its original bytes in the audit log's SQLCipher database, under
  the same key (`log.documents`, `document-store.ts` in `@acl/orchestrator`). An upload is run once through the full
  normaliser first, so a document holding a seed phrase or private key is refused rather than stored.
- **Documents list.** The folder icon in the header lists every stored document: name, type, size, date added. *Use*
  attaches it to the next message; *Delete* removes the row and its bytes (the connection runs `secure_delete`, so the
  freed pages are overwritten).
- **Always untrusted.** A message sends only document ids. The server reads the stored bytes and the pipeline's
  document stage (`documents.ts` in `@acl/orchestrator`) runs them through `@acl/docnorm` and `@acl/candidates` on
  every use, as origin UPLOAD with a `$doc_n` handle labelled UNTRUSTED_EXTERNAL. Saving or reusing a document never
  makes its contents trusted, and the planner only ever sees the handle. Long pasted text that [1a] quarantines takes
  the same path (origin PASTED). The audit log records ids, hashes, flags and counts, never document text.
- A secret anywhere in a document blocks the whole request, as one typed into the chat would.
- **Lifetime.** The demo server deletes `.demo/ui-audit.db` and draws a new random key on every start, so stored
  documents last as long as the server does. Keeping them across restarts needs the key hierarchy (§5.12).

Not built yet: answering a clarification with candidates, a production bundle served by the API.
