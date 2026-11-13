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

On Anvil the address book starts with Alice (Anvil account 1) and Bob (account 2). Things to try: "Send 0.05 ETH to Alice",
"Pay Bob 25 USDC", "Approve 0x000000000022D473030F116dDEE9F6B43aC78BA3 to spend 50 USDC", "Send 2 ETH to Alice"
(over the 1 ETH per-transaction limit), or a seed phrase (blocked before the model sees it; after one, restart the
API server, because the sanitiser treats later messages with seed words as the rest of the phrase).

## Contacts

Save a recipient once and pay them by name. The **Contacts** tab lists, adds, renames and deletes contacts; in the chat:

| Command | What it does |
|---|---|
| `/save <name> <address>` | Checks the name and address, shows the checksummed address in groups of four, and saves after you confirm. |
| `/contacts` | Lists the saved contacts. |
| `/forget <name>` | Deletes a contact after you confirm. |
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
- **Addresses**: `0x` and 40 hex characters with a valid EIP-55 checksum if mixed case; never the zero address or your
  own account. An address already saved under another name, or one that resembles a saved address (the R15
  look-alike rule, `@acl/lookalike`), is shown as a warning before you confirm.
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
- Pasted text never enters the textarea: it becomes its own block and is sent as a `pasted: true` segment (v2.1 M3).
- The confirmation card shows the render model as received and the approval digest it binds. Signing uses
  `AnvilTestSigner` on Anvil only; Sepolia needs MetaMask, which is not wired yet.
- Fonts are bundled (`@fontsource`), so opening the UI makes no third-party request.

Not built yet: documents (`@acl/docnorm`), answering a clarification with candidates, MetaMask, a production bundle
served by the API.
