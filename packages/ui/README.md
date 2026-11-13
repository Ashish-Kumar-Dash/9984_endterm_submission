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
(over the 1 ETH per-transaction limit), or a seed phrase (blocked before the model sees it; after one, restart the
API server, because the sanitiser treats later messages with seed words as the rest of the phrase).

## How it fits together

- `src/server.ts` wraps the real `Orchestrator` behind `startApiServer` (`@acl/orchestrator`), so the UI passes the
  same localhost checks as any client: 127.0.0.1, the launch token, Host, and the UI's Origin. Vite proxies `/api/`
  to it. A request runs in the background; the UI polls its events, read back from the `AuditLog` (already redacted).
- `app/` is the React app (Vite, Tailwind v4). `app/pipeline.ts` maps audit events to stages and is tested in
  `test/pipeline.test.ts`.
- Pasted text never enters the textarea: it becomes its own block and is sent as a `pasted: true` segment (v2.1 M3).
- The confirmation card shows the render model as received and the approval digest it binds. Signing uses
  `AnvilTestSigner` on Anvil only; Sepolia needs MetaMask, which is not wired yet.
- Fonts are bundled (`@fontsource`), so opening the UI makes no third-party request.

## Documents

- **Attach.** The paperclip beside the message box takes `.pdf`, `.html`/`.htm`, `.txt`, `.md` and `.csv` up to
  10 MB, at most 3 per message. The browser checks the extension and size for a quick answer; the server checks again
  and decides the type by sniffing the bytes (`sniffType`), never from the name, so a PNG named `invoice.pdf` is
  refused. The upload route alone may send a body up to the base64 of 10 MB (`uploadBodyLimit`); every other route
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
