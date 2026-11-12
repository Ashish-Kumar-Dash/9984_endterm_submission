# @acl/ui

**Owner:** H2

[U] local UI: chat, paste box, confirmation screen, render model (§5.1). A chat on the left, and on the right the live
pipeline for the selected request: every stage of §4 with the audit events it wrote.

- **Produces:** render model
- **Consumes:** I3, I4, I5

Spec: `architecture_v2.md`. Shared types come from `@acl/interfaces`; never redefine them locally.

## Run it

Three terminals, from the repo root:

```bash
anvil --hardfork prague
corepack pnpm --filter @acl/ui server:stub   # or `server` for the real [1a] and [2]-[5] (needs llama-server)
corepack pnpm --filter @acl/ui dev
```

Open the link the server prints (`http://127.0.0.1:5173/#token=...`). The token is new on every launch.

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
