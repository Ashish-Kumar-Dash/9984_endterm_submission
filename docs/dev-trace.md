# Developer trace page

A second page next to the chat that shows, for every request, where it stopped and why, in one look.

## Turn it on

The page needs the server started with `ACL_DEV_UI=1`, either in `.env` or in the shell:

```powershell
$env:ACL_DEV_UI = "1"; pnpm app:server
```

Then, in a second terminal, start the page server (Vite, port 5173):

```bash
pnpm app:ui
```

The server prints a second link next to the chat link:

```
[ui-server] developer trace page (ACL_DEV_UI=1):

  http://127.0.0.1:5173/dev.html#token=…
```

Open it in a second tab and use the chat as usual. Each request shows up in the list on the left within about 1.5 s.

## What it shows

- **Diagnosis** (top). The final state; the stage that stopped; the question the user was shown; and for each deciding
  policy rule its text, the policy-input fields it reads with their values, and the flags behind it. Each flag has a
  plain-language meaning, its severity, and the **source line that raised it**, with the comment above that line.
  "Likely cause" boxes name known patterns, for example the planner choosing TRANSFER_ERC20 for an invoice in ETH, a
  near-duplicate contact name tripping R16, limits set for another token, or the model server being down.
- **State machine**. Every transition in order, with its detail (rule ids, reasons). A refused transition is struck through.
- **Pipeline, stage by stage**. Sanitise [1a], Documents [1b–1c], Plan [3], Read documents [4], Resolve [5], Policy [6],
  Build [7–8], Verify [9], Policy again, Your approval [U], Sign & broadcast [10–11] (which also holds the third policy
  run, at Confirm; `packages/ui/app/dev/diagnose.ts`). Each card has its status, its time,
  the key facts it produced, the flags raised during it, and the raw JSON of every step. Model calls show the exact
  messages sent and the raw answer.
- **Policy input** of the last evaluation, field by field, and **every rule outcome** of each policy run (the deciding
  ones marked).
- **Audit log events**: what the chat page itself sees.
- **Download JSON** saves the whole trace, to attach to an issue.

## How it works

- `@acl/interfaces/dev-trace` (Node only) opens a trace with `AsyncLocalStorage`. Stages call `devStep(stage, () => data)`;
  the resolver's flags and the reader's rules are `TracedSet`s, which record the caller's file and line when a member is
  first added. With no trace open, both do nothing (the data thunk is never called).
- `packages/ui/src/dev-traces.ts` keeps the last 100 traces in memory and serves `/api/dev/requests`, `/api/dev/trace`
  and `/api/dev/meta` behind the same launch token and Origin checks as the chat API. Off, they answer 404 `dev_ui_off`.
- `packages/ui/app/dev/diagnose.ts` turns a trace into the diagnosis (pure, tested in `packages/ui/test/dev-diagnose.test.ts`).

## Privacy

The trace holds what the chat page never shows: the sanitised text, addresses, amounts, document candidates, and the
full model prompts and answers. It stays in the server's memory and is gone when the server stops. Keep the switch off
unless you are debugging. Requests proposed by an MCP agent are traced like chat requests (kind `agent_proposal`, `packages/ui/src/server.ts` `agentTrace`).
