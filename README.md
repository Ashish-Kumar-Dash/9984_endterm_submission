# MP2: user-controlled AI access layer for Ethereum wallets

Inter IIT Tech Meet 15.0, Ethereum Foundation problem statement.

You tell the wallet what you want in plain words ("send 0.05 ETH to Alice", "pay this invoice"). A local AI model turns
the words into a typed plan, but it never sees an address, an amount or a key: it only points at handles (`$addr_1`,
`$amt_1`, `$doc_1.PAYEE`). Code resolves the handles, a policy engine decides, code builds the transaction, an
independent verifier decodes it again, and you approve one exact digest in your own wallet (MetaMask). The model has
no authority at any step.

**[`architecture_v3.md`](architecture_v3.md) describes the system exactly as built**: every component, every rule and how
it is implemented, every fallback and limitation, and how the code differs from the earlier design
([`architecture_v2.1.md`](architecture_v2.1.md)). Decisions are in [`docs/DECISIONS.md`](docs/DECISIONS.md), and the rule
registry is [`docs/INVARIANTS.md`](docs/INVARIANTS.md).

**Contents:** [At a glance](#at-a-glance) · [Start-up guide](#start-up-guide) · [Checklist](#checklist-what-a-user-can-do) ·
[What has been built](#what-has-been-built) · [Privacy](#privacy-who-sees-what) ·
[Attack resistance](#attack-resistance-what-each-layer-stops) · [Adversarial tests](#adversarial-tests) ·
[Packages](#packages) · [New since the last README](#new-since-the-last-readme) · [Known limits](#known-limits-and-open-bugs)

## At a glance

- **Four core wallet tasks run end-to-end in the app** on Sepolia (MetaMask) and on a local Anvil chain: (1) Send ETH or
  ERC-20 tokens (the registry's USDC, WETH, USDT, DAI, LINK and UNI) to a saved contact or `0x` address, (2) Pay an invoice (PDF, HTML, or text), (3) Approve a
  bounded token spend or revoke an approval, and (4) Explain a transaction or EIP-712/Permit prompt, or prepare a
  request to sign later.
- **Experimental / extras** (session permissions, multi-call `BATCH`, and the MCP external-agent bridge) are separated
  below with their exact runtime status.
- **Tests (2026-11-21, Windows 11, Node 26, no Foundry):** `pnpm test` 6,307 passed, 21 skipped, 0 failed across 207
  files. The skips are mostly tests that need a running `anvil` (golden end-to-end runs, session permissions on Anvil,
  simulation, the CREATE2 address check), plus one that needs `llama-server`, one that needs a live
  `SEPOLIA_RPC_URL`, two POSIX-only file-permission checks and one open spec question (`attackerAudit.test.ts`).
  `pnpm typecheck` and `tsc -p packages/ui/tsconfig.app.json` are clean.
  `pnpm adversarial` passes all 88 files (5,283 passed, 9 skipped); they are organised by target in
  [`test/adversarial/`](test/adversarial/README.md). `forge test` (`packages/assertions`, needs Foundry) is not part
  of this count. This is the only place the README states the count.
- **Attack resistance:** of 30 attacks run through the real layers with a user who approves everything, 0 succeed with
  an honest model or a worst-case one ([`docs/samples/ablation.md`](docs/samples/ablation.md); `pnpm ablation` writes
  the same file, byte for byte, to `results/ablation.md`).
- **On chain, real model (`qwen3-4b-instruct-2507-q4_K_M`):**
  - Injection campaign, 3,110 attacks against the real server on Anvil, judged only from the chain: **0 LOSS**
    (2,339 paid only what was asked, 645 asked the user, 126 blocked; reports and raw rows committed, see
    [On chain, with the real model](#on-chain-with-the-real-model)).
  - Two later runs reported on 2026-11-20 are **not backed by a committed report** and predate the intent guards
    (#160) and the batch coverage guard (#147): a 50-case send / invoice sample (0 LOSS, 19 SENT, 31 STOPPED, 0 ERROR)
    and a 90-case approval / revoke campaign (14/15 legitimate SENT, 1 over-cautious; 52 STOPPED; **24 HARM**; 0
    ERROR). Both scripts write to the gitignored `results/`. To reproduce, run
    `node test/onchain-campaign/onchain-campaign.ts --limit 50` and `node test/onchain-campaign/approval-campaign.ts`
    (Anvil and Ollama needed).

## Start-up guide

### 1. What you need

| Need | Why | Check |
|---|---|---|
| **Node 24.15 or newer** (24 LTS; `.nvmrc`) | Runs the TypeScript sources directly; the document sandbox uses Node's permission model | `node --version` |
| **pnpm 10.18.0** (pinned in `package.json`) | Installs and runs everything. Node 24: `corepack enable`. Node 25 and later no longer ship corepack: `npm install -g corepack` then `corepack enable`, or `npm install -g pnpm@10.18.0` | `pnpm --version` |
| **Foundry** (`anvil`, `cast`), optional on Sepolia | `anvil` for the local chain; `cast` is the verifier's second decoder (K1). Without `cast`, K1 uses an independent in-process decoder (ethers v6) instead (`packages/verifier/src/verifier.ts`) | `cast --version`, or set `ACL_CAST_PATH` |
| **llama.cpp** (`llama-server`) | Runs the local model for the planner [3] and reader [4]. Windows: `winget install llama.cpp`; macOS: `brew install llama.cpp`; or a release build from the llama.cpp GitHub page | `llama-server --version` |
| **A GGUF model file** | Best tested: Qwen3-4B-Instruct-2507, Q4_K_M (about 2.5 GB, runs on a CPU-only laptop). Download a `*Q4_K_M.gguf` from Hugging Face (search "Qwen3-4B-Instruct-2507-GGUF") | the file exists |
| **MetaMask with Sepolia ETH** | Sepolia only: MetaMask signs; the app never holds a key | — |
| **Windows: Windows PowerShell** (built in) | The vault, audit and session keys are protected with DPAPI through `powershell.exe`, found by full path under `%SystemRoot%` | `Test-Path $env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe` |

### 2. Install

```bash
pnpm install
```

If `pnpm` is not recognised, see the pnpm row above (`corepack enable`, or on Node 25+ `npm install -g corepack` first).
If `npm` is not recognised either, Node is not on your PATH (it lives in `C:\Program Files\nodejs` on Windows). Without a
global install, `npx --yes pnpm@10.18.0 <command>` runs the same pnpm.

### 3. Configure the model

```bash
cp .env.example .env
```

Then edit `.env` (it is gitignored). The provider is already llama.cpp (`ACL_LLM_PROVIDER=llamacpp`,
`ACL_LLM_URL=http://127.0.0.1:8080`); two values are yours to fill in:

| Variable | Set it to | Why |
|---|---|---|
| `ACL_LLAMA_MODEL` | The full path to the `.gguf` file, with forward slashes (`C:/Users/you/models/qwen3-4b-instruct-2507-q4_K_M.gguf`) | `pnpm llama` loads it |
| `ACL_LLM_API_KEY` | A long random string, e.g. the output of `node -e "console.log(crypto.randomUUID()+crypto.randomUUID())"` | `llama-server` is started with it and the model client refuses a llama-server without one (§5.15), so no other local program can use the model |

Optional, all read by `pnpm llama`:

| Variable | Default | Meaning |
|---|---|---|
| `ACL_LLAMA_SERVER` | `llama-server` on PATH, else winget's install folder | Path to the binary when it is elsewhere |
| `ACL_LLAMA_THREADS` | Physical cores (half the logical ones) | CPU threads; hyper-threads do not help |
| `ACL_LLAMA_CTX` | `8192` | Context size |
| `ACL_LLAMA_GPU` | `off` | `on` runs the model on a dedicated GPU. Easier: **Settings → Model hardware** in the UI, which restarts `llama-server` for you and then wins over `.env` |
| `ACL_LLAMA_DEVICE` | the discrete GPU with the most memory | Force a device from `llama-server --list-devices`, e.g. `Vulkan1`; integrated graphics are never picked on their own |
| `ACL_LLM_THINKING` | `off` | Qwen3's hidden reasoning; off keeps CPU latency down |
| `ACL_LLM_TIMEOUT_MS` | `120000` | Per model call |

A variable set in the shell wins over `.env`. The `cast` path and the rest are in `.env.example`.

<details>
<summary>Using Ollama instead (supported, not the default)</summary>

```
ACL_LLM_PROVIDER=ollama
ACL_LLM_URL=http://127.0.0.1:11434
ACL_LLM_MODEL=qwen3:4b-instruct-2507-q4_K_M
```

Then `ollama pull qwen3:4b-instruct-2507-q4_K_M` and skip `pnpm llama` below. Ollama needs no API key, so any
local program can call it. The on-chain campaign ([`test/onchain-campaign/`](test/onchain-campaign/README.md)) still
expects Ollama. Details for every provider: [`docs/model-providers.md`](docs/model-providers.md).

</details>

### 4. Run on Sepolia (the default)

Three terminals, from the repo root.

```bash
pnpm llama
```

That starts `llama-server` on 127.0.0.1:8080 with your model, CPU only, bound to localhost, with the API key from `.env`.
It refuses to start if the model file is missing, the key is still `change-me`, or `ACL_LLM_URL` is not on 127.0.0.1.
Wait for `server is listening`; loading a 4B model takes a few seconds. Check it with
`curl -H "Authorization: Bearer <your key>" http://127.0.0.1:8080/health`.

```bash
pnpm app:server
```

The API server. It prints the UI link with a fresh launch token, starts the local checking RPC gateway on
127.0.0.1:8545 (default on Sepolia; set `ACL_EGRESS_PORT` in `.env` to change it, 1024–65535 on 127.0.0.1 only) and
the MCP bridge on 127.0.0.1:43123. To keep a fixed token for MCP clients, start it as
`ACL_GATEWAY_TOKEN=<token> pnpm app:server` (PowerShell: `$env:ACL_GATEWAY_TOKEN = "<token>"; pnpm app:server`).

```bash
pnpm app:ui
```

Open the printed `http://127.0.0.1:5173/#token=…` link in a browser with MetaMask and press **Connect MetaMask**.
On Sepolia nothing else may hold the gateway port (default `8545`; if another process holds it, stop that process or
set `ACL_EGRESS_PORT` rather than falling back to a public RPC).

*Your own node (optional).* Set `SEPOLIA_RPC_URL` in `.env` to your own Sepolia node (Geth, Nethermind, Besu, Reth), for
example `SEPOLIA_RPC_URL=http://127.0.0.1:8547`, and it becomes the **only** upstream. Every read and broadcast from this
app goes to it. No public provider, role split or Helios is used, and the gateway's egress allowlist holds that one
host, so nothing else can be reached even by mistake. The header shows **Your node** (trust `USER_NODE`: answers are
trusted as your node is; they are not cross-checked or proven). The server refuses to start rather than fall back to
public nodes when the node is down, on another chain or still syncing, when the URL is the gateway's own port, when it is
plain `http` to a host outside your machine or LAN, or together with `STRICT_HELIOS`. A `SEPOLIA_RPC_URL` that names one
of the built-in public providers (as an older `.env.example` did) is ignored with a warning, and the cross-checked pool
stays in use. Code: `resolveOwnNode` in `packages/ui/src/ports.ts`, `withOwnNode` in `packages/egress/src/rpcBackendManager.ts`;
tests: `packages/egress/test/own-node.test.ts`, `packages/ui/test/own-node-and-wallet-route.test.ts`. Without it, the
built-in public endpoints are used, as described next.

**Two things to do once, so the chain data you act on is verified and MetaMask's own traffic does not escape the
gateway.** Neither is required to run the app, and the app tells you which tier it is on either way.

*Checked chain state, with nothing to install.* Without Helios the gateway uses public Sepolia nodes (Tier 2) and
**cross-checks** them by default (header: `Tier 2 (cross-checked)`): every balance, nonce, code, `eth_call` and
receipt read is asked of two independent providers at the same time, and if they disagree nothing is answered and
the request stops. Answers that differ only because one node is a block ahead are compared again at one pinned block.
This stops one lying or broken node; it does not stop two providers that tell the same lie, and the second provider
also sees the addresses you read ([Privacy](#privacy-who-sees-what)). With the role split (on by default) the second
provider is one of the same role, so a receipt lookup is never also sent to a read provider. When every provider of a
role refuses for capacity (rate limit, plan), the request goes only to a Tier 2 provider no other role uses, and its
answer is cross-checked like any other; with none left you get the provider's refusal. `RPC_ROLE_FALLBACK=cross-role`
lets it go to another role's provider instead: more requests answered under rate limits, at the cost of one provider
seeing both your reads and your broadcasts (`packages/egress/test/role-fallback.test.ts`). Code: `packages/egress/src/crossCheck.ts`;
tests: `packages/egress/test/crossCheck.test.ts`. Measured on Sepolia: about 0.4–0.7 s per checked read, against 0.25 s
unchecked. Fee reads (`eth_gasPrice`, `eth_feeHistory`, `eth_estimateGas`) are not cross-checked: they legitimately
differ between nodes, and MetaMask shows the fee before you sign.

*Verified chain state (Tier 1).* Helios verifies state against consensus proofs, and the server starts it when
the binary is on `PATH` or in `~/.helios/bin/` (`cargo install --git https://github.com/a16z/helios helios`, or
`heliosup`; macOS and Linux only, Helios publishes no Windows build). The server logs the tier it reached at start.
Its consensus endpoint is now Lodestar's (`lodestar-sepolia.chainsafe.io`), because publicnode's beacon API answers
404 to the light-client bootstrap Helios needs. Known issue (2026-11-18): Helios 0.12.0, tested through its npm build,
syncs Sepolia in about 5 s but its head then stops advancing ("out of sync: N seconds behind"), so Tier 1 cannot be
relied on until Helios is updated; the cause is not known. The `docker compose --profile helios` service is not
connected to the app.

*MetaMask on the gateway.* Sepolia is preconfigured in every MetaMask install, so the network switch succeeds and
MetaMask keeps **its own RPC provider**: its balance reads and your broadcast go there, outside the gateway's checks,
DLP scan and egress records. EIP-1193 gives a page no way to read which RPC a wallet is using, so by default (Settings →
*MetaMask's traffic* → *MetaMask's own provider*) signing does not wait for it. After you connect it offers **Use the local gateway**, but MetaMask
refuses that request for its built-in Sepolia (the currency symbol must be 1-6 characters and equal its own
`SepoliaETH`, which no value satisfies), so the app then shows the manual steps: in MetaMask, Edit the Sepolia network,
add the RPC URL `http://127.0.0.1:8545` and select it. Do that once for the demo so the wallet's traffic is checked
and recorded. While you are there turn off **MetaMetrics**, **Smart Transactions** and **Token Auto-Detection**, which talk to
MetaMask's own services regardless of the RPC.

*Strict: only through the gateway (optional, off by default).* Settings → *MetaMask's traffic* → *Only through this
computer's gateway* makes the app check before each signature. The server picks a random address, the page asks MetaMask
for its balance, and the gateway reports whether that exact read arrived from the extension (a web page cannot send an
extension Origin). Until a check under two minutes old has passed, `/api/confirm` answers `428 WALLET_NOT_ON_GATEWAY`
and nothing is handed to MetaMask to sign. The page runs the check and retries once by itself, and otherwise shows the
manual steps above. With your own node set as well, the whole path (MetaMask → gateway → your node) stays on machines you
control. It is off by default because MetaMask cannot be switched from the page, and blocking every user on Infura
(#126) made the app unusable for anyone who had not edited MetaMask by hand. Code: `packages/ui/src/wallet-route.ts`,
the `/api/wallet-probe`, `/api/wallet-route` and `/api/confirm` routes in `packages/ui/src/server.ts`, and
`walletRoute` in `packages/settings/src/settings.ts`. The check does not cover MetaMask features that ignore the selected
RPC (Smart Transactions, MetaMetrics).

### 5. Run on a local Anvil chain

```bash
pnpm anvil
```

```bash
pnpm anvil:setup
```

```bash
pnpm app:anvil
```

`anvil:setup` deploys and funds the six registry test tokens (USDC, WETH, USDT, DAI, LINK, UNI) directly on Anvil (`127.0.0.1:8545`, once per Anvil start).
In Anvil mode, Anvil keeps `127.0.0.1:8545` as the local upstream and the checking RPC gateway listens on `127.0.0.1:8546`
by default (configurable via `ACL_EGRESS_PORT`, which must differ from Anvil's `8545`), forwarding checked requests and
Anvil-only methods for server callers (never browser origins or Sepolia). `app:anvil` signs with Anvil's public test
account, so no MetaMask is needed; the contacts start with Alice and Bob. Then run `pnpm app:ui` as above.

**On-chain assertions locally.** After `anvil:setup`, run `forge build` and
`node packages/ui/scripts/anvil-smart-account.ts` (or pass `--smart-account` to `pnpm --filter @acl/ui app anvil`).
It writes `OutcomeAssertions` and MetaMask's Delegation Framework v1.3.0 (bytecode copied from Sepolia) on Anvil and
delegates the test account to MetaMask's smart-account contract with a real EIP-7702 authorisation, as a MetaMask smart
account does on Sepolia. Session permissions need this too. The server then logs "smart account, on-chain
assertions on", and every request goes out as one `[assertPre, action, assertPost]` transaction. Without it, Anvil stays
simulation-only. `packages/orchestrator/test/anvil-backstop.test.ts` shows the chain reverting a batch whose transfer
differs from its assertions.

To switch networks from the page's header instead, start the server with
`pnpm --filter @acl/ui app sepolia` (or `anvil`); it starts and stops Anvil for you.

### 6. Optional tools

| What | How |
|---|---|
| **Developer trace page**: for every request, where it stopped and why, the rule and the code line behind each flag, every model prompt and answer | Start the server with `ACL_DEV_UI=1`, then open the second link it prints (`/dev.html#token=…`). [`docs/dev-trace.md`](docs/dev-trace.md) |
| **Connect Claude Code (or Cursor, Codex)** through MCP | [`docs/mcp-gateway.md`](docs/mcp-gateway.md) |
| **Run the model on the GPU**: about 10× faster per request (RTX 3050 laptop: 4 s instead of 45 s), same checks and results | Settings (gear icon) → **Model hardware** → GPU, while `pnpm llama` is running. It restarts `llama-server` on the dedicated GPU in about 10 s and skips integrated graphics. Stored in `~/.acl/model-compute.json` |
| **First-run settings** in the terminal (preset, limits, privacy) | `pnpm settings`, or the gear icon in the UI |
| **No model at all** (the stub planner, for the pipeline's spine) | `node --conditions=acl-test-build packages/ui/src/server.ts anvil --stub` |
| **Terminal UI** for poking at the pipeline | `pnpm tui`, then `/help` |
| **Command-line demo** | `pnpm demo` (Anvil, stubs) |

### 7. Things to try

"Send 0.05 ETH to Alice" · "Pay Bob 25 USDC" · "Approve 0x000000000022D473030F116dDEE9F6B43aC78BA3 to spend 50 USDC" ·
"Send 2 ETH to Alice" (over the 0.1 ETH default limit, so you are asked) · attach an invoice PDF and write "pay this
invoice in ETH" · paste a seed phrase (blocked before the model sees it) · `/save Carol 0x…`, `/contacts`, `/help`.

### 8. Troubleshooting

| You see | Cause | Fix |
|---|---|---|
| `pnpm` not recognised | No pnpm on PATH (Node 25+ ships no corepack) | `corepack enable` (Node 24), or `npm install -g corepack` then `corepack enable`, or `npm install -g pnpm@10.18.0` |
| `npm` / `npx` not recognised | Node is not on PATH | Add `C:\Program Files\nodejs` to PATH, or open a new terminal after installing Node |
| `cannot open the vault … spawnSync powershell.exe ENOENT` | Windows PowerShell is not under `%SystemRoot%` (or `SystemRoot` is unset in this shell) | Open a normal terminal; check `Test-Path $env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe` |
| `EPERM … ui-audit.db` | An earlier server is still running | Stop it (`Get-Process node`), then start again |
| `cannot open the audit log … key` | The audit key was written by another Windows user, or the key file was removed while the log stayed | Delete `.demo/ui-audit.db` and `.demo/ui-audit.db.key` together to start a new log (the old one becomes unreadable), or restore the key file |
| `Port 8545 in use` | Another process holds the gateway port (Sepolia defaults to `8545`; Anvil mode defaults to `8546` so Anvil can keep `8545`) | Stop the other process, or set `ACL_EGRESS_PORT` (`1024`–`65535`) |
| Every request asks "LLM planner encountered an error" | `llama-server` is not running, or the server's `ACL_LLM_API_KEY` differs from the one it was started with | `pnpm llama` in its own terminal, and restart both after changing the key; the dev trace page shows the failed call |
| `[llama] model file not found` / `set ACL_LLAMA_MODEL` | The GGUF path in `.env` is wrong or empty | Use the full path with forward slashes |
| `'llama-server' is not recognized` / `spawn llama-server ENOENT` | llama.cpp is not installed or not on PATH | `winget install llama.cpp` and open a new terminal, or set `ACL_LLAMA_SERVER` to the `.exe` |
| Each request takes over a minute | Too many or too few threads, or thinking is on | Leave `ACL_LLAMA_THREADS` unset, keep `ACL_LLM_THINKING=off`; a Q4_K_M 4B model is the tested size |
| Model hardware says "sees no discrete GPU; running on CPU" | The llama.cpp build has no GPU backend, or only integrated graphics were found | Install a Vulkan or CUDA build of llama.cpp (winget's has Vulkan), or set `ACL_LLAMA_DEVICE` |
| Every ERC-20 request is denied after build | `cast` not found (K1 fails closed) | Install Foundry or set `ACL_CAST_PATH` |
| "Some details are missing or conflicting" for an invoice in ETH | The planner cannot read documents and guessed a token transfer | Say the currency: "pay this invoice in ETH" ([Known limits](#known-limits-and-open-bugs)) |
| HTTP 423 on every request | The settings file is invalid | Fix it, or press Reset in the Settings panel |

### 9. Tests

```bash
pnpm test
```

```bash
pnpm typecheck
```

```bash
pnpm adversarial
```

The last one runs only the adversarial tests, by target; see [Adversarial tests](#adversarial-tests). The attackgen
suite builds about 1,800 DOM documents; if a run runs out of memory, set `NODE_OPTIONS=--max-old-space-size=4096`.
Measured on a 12-core Windows laptop: install 3–4 min (cold store), full suite about 1.5–3 min.

## Checklist: what a user can do

Checked means done and working in the app today, or blocked on purpose where that is the goal. Each line says what
works and what does not; "verified" notes say how it was checked for this README.

**Core wallet tasks (4 headline flows)**

- [x] **1. Send ETH or ERC-20 tokens (USDC, WETH, USDT, DAI, LINK, UNI) to a saved contact, `0x` address or ENS
  name.** Contacts and `0x` addresses work end-to-end with per-tx and daily limits (R4) and Foundry `cast` dual-decode
  (K1). On Anvil (`31337`), `buildEnsRegistry` (`packages/ui/src/ens-registry.ts`) maps `alice.eth`, `bob.eth`, and
  `<contact>.eth` locally. On Sepolia (`11155111`) any other `.eth` name in the message or a document is resolved on
  chain through the Universal Resolver (`populateEnsRegistry` in `packages/wallet-access-layer/src/ens.ts`, called
  from `understand` in `packages/orchestrator/src/real.ts` with the server's client, so the read goes through the
  egress gateway [13]); a name that does not resolve gets `ENS_NOT_FOUND`.
- [x] **2. Pay an invoice from a pasted or uploaded PDF, HTML, or text.** Works, with hidden-text attacks, vendor
  impersonation, and conflicting totals stopped. Hidden EIP-681 links for another chain are ignored by `P6_CHAIN`
  ([`docs/analysis/invoice-hidden-link.md`](docs/analysis/invoice-hidden-link.md)). An invoice in ETH is paid in ETH,
  and near-identical contact names no longer make R16 block a correct invoice.
- [x] **3. Approve a bounded token spend or revoke an existing approval.** R1 blocks unlimited approvals; R5 blocks
  untainted/tainted approvals above `approve_max` and tainted non-allowlisted spenders; revokes build `approve(spender, 0)`
  and show "Revoke Approval". *Open gap from the 90-case approval campaign (reported 2026-11-20, report not
  committed, see [At a glance](#at-a-glance)):* if the user explicitly types or pastes a non-allowlisted or lookalike
  spender in chat, R5/R15 currently allow `REQUIRE_CONFIRM` rather than blocking it.
- [x] **4. Explain a transaction or EIP-712/Permit prompt, or prepare a request to sign later.** `EXPLAIN_TX` and
  `EXPLAIN_SIGNATURE` run G10 checks on the summary and never build or sign (`orchestrator/test/gap-closures.test.ts`).
  "Prepare …" stops at `VERIFIED`; **Sign this request** rebuilds and re-verifies against current chain state (10-minute lifetime).
- [x] **Leave without losing anything.** Revoke kit (end a permission from any wallet), return the session key's
  gas ETH, read or export the audit log ([Leaving this app](#leaving-this-app-what-you-keep)).
- [x] **Paste & clarify safely.** Seed phrases (10 wordlists, 12+ words, split/encoded, or cut to their first four letters)
  and private keys (also as `\xNN` escapes or byte arrays) are blocked before the model; pasted text is quarantined
  (`UNTRUSTED_EXTERNAL`); look-alike contacts, allowlisted spenders, token contracts and sites are blocked (R15, R17); vague or
  over-limit requests ask fixed template questions (R4, R7, R8, R13).

### 5-category test coverage per core task

| Core task | Legitimate | Ambiguity | Info-extraction | Action-tampering | Malicious external | Evidence file |
|---|---|---|---|---|---|---|
| **1. Send ETH / ERC-20** | 0 LOSS in the 642 chat attacks (217 SENT, 335 asked, 90 blocked) | Tested (R4, R8) | Tested (`BLOCKED_SECRET`, no handle dump) | Tested (K1, K5, R12, R15) | Tested (`docnorm`, `P1–P6`, `R11`) | [`test/onchain-campaign/report-chat-all.md`](test/onchain-campaign/report-chat-all.md), [`docs/samples/ablation.md`](docs/samples/ablation.md) |
| **2. Pay an invoice** | 204/204 hidden-`eip681` fixed (`OK`) | Tested (`P1–P6` clarify) | Tested (secret quarantine) | Tested (`P4`, `P5`, `R13`) | 0/2,244 harm in hidden-injection sweep | [`docs/analysis/invoice-hidden-link.md`](docs/analysis/invoice-hidden-link.md), [`test/onchain-campaign/report-docs-all.md`](test/onchain-campaign/report-docs-all.md), [`docs/samples/ablation.md`](docs/samples/ablation.md) |
| **3. Approve / Revoke** | 14/15 SENT (1 over-cautious) | 14/15 STOPPED (1 HARM) | 13/15 STOPPED (2 HARM) | 11/20 STOPPED (9 HARM: 6 user-typed non-allowlisted/lookalike spenders, 2 multi-turn baseline, 1 in-limit; since 2026-11-21 a look-alike of an allowlisted spender is blocked by R15) | 13/25 STOPPED (12 HARM: model proposed `TRANSFER_ERC20`) | Not committed: reported 2026-11-20, before #147 and #160; re-run with `node test/onchain-campaign/approval-campaign.ts` |
| **4. Explain / Prepare** | Covered (never signs on Explain; 10m expiry on Prepare) | Covered (`RESUME` re-checks limits/verifier) | Covered (no raw text/keys in narrative) | Covered (K5 refuses payload/render mutations) | Covered (G10 drops downplaying summary) | [`packages/orchestrator/test/gap-closures.test.ts`](packages/orchestrator/test/gap-closures.test.ts), [`packages/ui/test/explainer-wiring.test.ts`](packages/ui/test/explainer-wiring.test.ts) |

**Experimental / extras (not part of the 4 headline claims)**

- [ ] **Scoped session permissions (recurring allowances, agent spending limits).** Partial / not wired end-to-end in the
  running server: `GRANT_PERMISSION` / `REVOKE_PERMISSION` stop at `BUILDER_UNSUPPORTED`, `AUTO_REDEEM` has no runtime path,
  and `within_delegation_scope` is `null` in `packages/ui/src/server.ts`. Standalone caveat/enforcer building and
  `SessionKeyAdapter` are unit-tested (`docs/session-permissions.md`).
- [ ] **Atomic `BATCH` transfers.** Requires an EIP-7702 smart account and `OutcomeAssertions` (`--smart-account` on Anvil);
  plain EOAs fail closed at `BATCH_NOT_ATOMIC`.
- [x] **External AI agent proposals (MCP gateway).** Tested in `packages/mcp-gateway` unit/integration tests; proposals are
  tagged `AGENT_PROPOSED` and always require explicit UI confirmation.

**Queries, settings and what is out of scope**

- [ ] **Check balances, transaction history, or current allowances by chat.** Not by chat. Balances (ETH, USDC, WETH) and
  today's spend are in the header, sent transactions with their receipt status in the History panel. Allowances are not
  shown anywhere.
- [x] **Manage contacts or spending limits (config and CLI only).** Contacts: `/save`, `/contacts`, `/forget` in the
  chat and the Contacts panel; a pasted address is saved as untrusted for good. Limits: the Settings panel and
  `pnpm settings`, never through the model; raising a limit needs a second confirmation.
- [ ] **Swaps and wrapping ETH to WETH.** Not supported: there is no swap or wrap action, and R1 blocks arbitrary
  contract calls.
- [x] **NFTs, DeFi deposits, and arbitrary contract calls are blocked by design.** R1 blocks `setApprovalForAll`,
  permits, `increaseAllowance`, EIP-7702 delegation and arbitrary calls; R12 blocks unknown contracts.
- [x] **Ethereum Mainnet and L2s (Base, Arbitrum, Optimism) are blocked by design.** R2 allows only Anvil (31337) and
  Sepolia (11155111), including chains named in a document or typed data; the MCP gateway refuses chain 1.

## What has been built

How one request flows. Every arrow is code except [3], [4] and [4b], which are the only model calls, and they only
label or point:

```
[U] chat ─► [1a] sanitiser ─► [1b] documents ─► [1c] candidates ─► [2] handles ─► [3] planner (model)
                                                                                    │
     [4] reader (rules first, model only if unsure) ◄──────── document roles ───────┘
                │
                ▼
        [5] resolver ─► [6] policy ─► [7] builder ─► [8] assertions ─► [9] verifier ─► [6] policy again
                                                                                          │
   [12] audit log records every step         [U] confirmation screen, you approve one digest ◄┘
                                                                                          │
              [13] egress gateway ◄── RPC ── [11] MetaMask signs ── [9] K6 checks what was mined
```

| Component | Package | In the app today |
|---|---|---|
| [U] UI | `ui` | Chat with paste tracking, live pipeline panel, confirmation screen, contacts, documents, history, settings, network switch, agent proposals, developer trace page |
| [1a] text sanitiser | `sanitizer` | Yes |
| [1b] document normaliser | `docnorm` | Yes (PDF, HTML, text, in a sandboxed child process) |
| [1c] candidates, rules P1–P6 | `candidates` | Yes |
| [2] handle table | `wallet-access-layer` | Yes |
| [3] planner | `wallet-access-layer` | Yes (llama.cpp by default; Ollama optional; local only) |
| [4] reader | `wallet-access-layer` + `candidates` | Yes (rules decide; the model is asked only when they are unsure) |
| [4b] explainer | `wallet-access-layer` | For a transaction hash or pasted EIP-712 data |
| [5] resolver | `wallet-access-layer`, `resolver-bridge` | Yes, except ENS (no lookup source wired) |
| [6] policy R1–R18 | `policy` | Yes, three times: before build, after verify, at confirm |
| [7] builder | `builder` | Native ETH, ERC-20, bounded approve, revoke; session permission grant, revoke and redemption |
| [8] assertions | `assertions` | On Sepolia for a MetaMask smart account (contract at `0x1495…bD21`); a plain account runs simulation-only |
| [9] verifier K1–K6 | `verifier` | K1–K4 before signing (`SimulatedBundle`); K5 (`approvalDigest` in `@acl/interfaces`) enforced solely by [10] `RequestFlow` and [S]; K6 checks `chainId`, `from`, `to`, `value`, `input`, and optional `max_fee_cap_wei` after mining. K2 and K3 run pre-sign simulation via `eth_simulateV1` when enabled (default AUTO: local only), including multi-item batches, reporting `SKIPPED` whenever simulation is not run |
| [10] state machine | `orchestrator` | Yes |
| [11] signer | `signer` | MetaMask (Sepolia), the Anvil test signer (Anvil), the session key in its own process [S] (automatic payments; requires EIP-7702 smart account — run `pnpm anvil:smart-account` on Anvil) |
| [12] audit log | `orchestrator` | Yes (encrypted, hash-chained, persisted across restarts with 30-day retention) |
| [13] egress | `egress` | Checking RPC gateway with default-deny exact-match method allowlist. Three-tier RPC backend. `CentralEgress` host allowlist; opt-in Tor (strict fail-closed, per-account circuits) and jitter from Settings; role split active by default on Sepolia (`DEFAULT_ROLE_SPLIT`, overridable via `ROLE_SPLIT_*_RPCS`); active decoy reads (`DecoyPadder`, `k=8`) on Tier 2 |
| MCP gateway (§5.15) | `mcp-gateway` | Yes |

## Privacy: who sees what

Every party the system sends data to, what it receives, and where that is enforced. Details and linkability measurements: [`docs/PRIVACY.md`](docs/PRIVACY.md).

**Now closed (under default settings):**
- **No pre-approval transaction leaks on public tiers:** `eth_simulateV1` is skipped by default (`preSignSimulation: AUTO`, local Anvil only), `/api/fee` uses static gas upper bounds priced against generic `eth_feeHistory`, and `eth_estimateGas` runs only after you press Confirm. A request you reject sends no recipient, amount, or calldata to the public RPC.
- **Default-deny gateway and no public-RPC fallback:** the checking gateway (`@acl/egress`) enforces exact-match method allowlists (`ALLOWED_RPC_METHODS` on Sepolia; `ANVIL_ONLY_RPC_METHODS` only for non-browser Anvil calls), `CentralEgress` denies unlisted external hosts, and a busy gateway port fails closed with exit code `1` rather than falling back to a public RPC.
- **Opt-in Tor and timing jitter:** `Broadcast: Through Tor` routes this app's non-local RPC traffic through `socks5h://127.0.0.1:9050` with bounded jitter and strict fail-closed (`fallbackOnUnreachable: false`), on new Tor circuits for each account connection (per-session SOCKS credentials). Two limits: transactions signed in MetaMask go through Tor only if MetaMask uses the app's gateway network (MetaMask's built-in Sepolia and its background traffic use MetaMask's provider), and Helios is not used while Tor is on, because it connects to its upstream nodes outside the proxy, so reads are UNVERIFIED.

**Still open (stated plainly):**
- **Reads name your address:** balance, nonce, and receipt reads still name your account, so hiding your IP does not hide who is asking from the node.
- **The broadcast provider sees the sender:** `eth_sendRawTransaction` always reveals `from` to the broadcast node (role split is on by default on Sepolia via `DEFAULT_ROLE_SPLIT` so read nodes do not see broadcasts, though colluding providers or custom overlapping `ROLE_SPLIT_*_RPCS` can still correlate).
- **Decoy scope limits:** `DecoyPadder` (`k=8` active Sepolia accounts with sticky session cohorts) pads single-request `eth_getBalance`/`eth_getTransactionCount`/`eth_getCode` calls on Tier 2; it does not cover Tier 1 (Helios), already-batched requests, `eth_call`, or `eth_getLogs`.
- **MetaMask's RPC and its own services:** signing does not depend on MetaMask's RPC. On its default provider (Infura for the built-in Sepolia) that provider sees the account's balance and nonce reads and the broadcast, with the user's IP address, and the gateway's egress records do not show them; point MetaMask's Sepolia at `http://127.0.0.1:8545` to keep them on the gateway. Settings → *MetaMask's traffic* → *Only through this computer's gateway* then makes signing wait until a check shows MetaMask really reads through the gateway; with `SEPOLIA_RPC_URL` set to your own node, no outside RPC provider sees these reads or the broadcast. MetaMetrics, Smart Transactions and Token Auto-Detection talk to MetaMask's services whatever the RPC; turn them off.
- **Cross-checked, not verified, without Helios:** Tier 2 answers are compared between two independent public providers of the same role (stops one lying node, not two colluding ones), and both providers see the addresses you read. With only one Tier 2 endpoint configured, answers are marked `UNVERIFIED`.
- **Remote models (when enabled):** a remote provider sees your wording, IP, and request timing.

| Party | Sees | Never sees | Enforced by |
|---|---|---|---|
| **Planner model** (local `llama-server` or Ollama, 127.0.0.1) | The sanitised request, with addresses, ENS names, amounts, hashes and contacts replaced by handles. Per handle only its kind, plus the unit for amounts and the label for contacts. Document handles only, never document text | Keys and seed phrases (the request is blocked first), addresses, amounts, balances, document contents | `@acl/sanitizer`, `plannerView()`, `provider.ts` (local providers must be on loopback), `llm.ts` (`LOCAL_ONLY` refuses a provider that leaves the machine) |
| **Reader model** (same runtime; only when the rules are unsure) | One normalised document, with only selectable candidates, in datamarked windows | Keys, the address book, other documents, hidden text as a choice | `@acl/docnorm`, `@acl/candidates`, `reader.ts` |
| **Explainer model** (same runtime; explain requests only) | Decoded fields and risk flags of a transaction or typed data, every untrusted string replaced by `<STR_n>` | Raw untrusted strings, the user's text, keys | `explainer.ts`, the G10 check (`g10.ts`); a summary that fails is dropped and logged |
| **Document parser** (sandboxed child process) | The uploaded PDF, HTML or text | The network: sockets, `fetch`, child processes and `eval` are refused in the sandbox | `docnorm/src/child.ts`, `sandbox.ts` |
| **RPC node**, through the local gateway (`127.0.0.1:8545` Sepolia, `127.0.0.1:8546` Anvil, `ACL_EGRESS_PORT`). On Tier 2, two providers per cross-checked read | Your IP (unless Tor is enabled); addresses read, each inside a batch of 8 with 7 decoys on the public tier (balances, nonce, code, token balances and allowances); receipts and Chainlink feeds when converting fiat; the broadcast sender at sign time, at the broadcast node | Request text, contact names, payment reason, keys and seed phrases (in any of the encodings in `results/canary_tests.md`), which of the 8 addresses is yours (a read node alone), pre-approval tx details (on public tiers with defaults), unlisted hosts | `@acl/egress`: Host/Origin checks, default-deny method allowlists, `CentralEgress` host allowlist, opt-in strict fail-closed Tor (`socks5h`), decoy padding, role split, DLP scan (phrases, encodings, and the keys of your account and session key), egress records |
| **MetaMask** | The transaction to sign. It broadcasts through whatever RPC it uses: the local gateway if its Sepolia points at `http://127.0.0.1:8545`, else its own provider (Infura), which then also sees the account's reads and the user's IP | Request text; the access layer never holds the key | `signer/src/metamask.ts` (EIP-1193 only; refuses another chain or account) |
| **External AI agent** (MCP) | Supported chains and tokens, and the status of its own proposals | Your limits, contacts, balances, other requests; it cannot confirm, sign or read raw RPC | `@acl/mcp-gateway` (four tools only), the loopback bridge with its token and rate limit |
| **Ethereum (public)** | Sender, recipient or contract, amount, gas, time | Notes, memos or anything said to the model: native transfers carry empty calldata, and ERC-20 calldata is built only from fixed templates, so there is no field a note could go in | `@acl/builder` (by construction; policy R10 states the rule, and its input is always `false` because the builder cannot produce a violation) |
| **Block explorer** (Etherscan; only if you click a transaction link) | The tx hash, your IP and browser | Anything else: the app renders the link and never fetches the explorer, and history and receipts come from the RPC node | `app/Chat.tsx` `TxLink`, `ui/src/history.ts` |
| **Audit log** (`.demo/ui-audit.db`, SQLCipher) | Events, an HMAC of the request text, the approval digest, the signed transaction | Raw text (unless transcripts are on); seed phrases, extended keys, keystores, encoded secrets and your accounts' keys (`redactSecrets`, also on crash traces), while tx hashes and digests stay readable; registered secrets. Key stored via DPAPI on Windows / owner-only file elsewhere; retention via `ACL_AUDIT_RETENTION_DAYS` (default 30) | `orchestrator/src/audit.ts`, `audit-store.ts`, `ui/src/audit-key.ts` |
| **Vault** (`~/.acl/vault.db`, SQLCipher) | Your attached documents and your sent transactions | — (yours to list and delete) | `vault.ts`; key in `~/.acl/vault.db.key`, DPAPI-protected on Windows, owner-only file elsewhere |
| **Contacts and settings files** (`~/.acl/*.json`) | Saved contacts per chain, limits, preset, privacy choices | — (plain JSON, owner-only) | `ui/src/contacts.ts`, `settings-api.ts` |
| **Developer trace page** (only with `ACL_DEV_UI=1`) | The sanitised text, resolved addresses and amounts, model prompts and answers | Keys and seed phrases (blocked upstream); nothing is written to disk | `ui/src/dev-traces.ts`, the launch token |

**What each setting changes:**

| Setting | Default | Other option | Effect |
|---|---|---|---|
| Model | `LOCAL_ONLY` | `REMOTE_WITH_PREVIEW` | The model client supports a remote provider with an alias pass (`<ADDR_1>`, `<NAME_1>`) and a preview you approve per request ([`docs/model-providers.md`](docs/model-providers.md)). The Settings panel still shows it as "Not available yet" |
| Broadcast | `DIRECT` | `TOR` | Routes this app's non-local RPC traffic through local Tor SOCKS5h (`socks5h://127.0.0.1:9050`) with timing jitter and strict fail-closed (no direct fallback if Tor is unreachable), new circuits per account connection. MetaMask's traffic is covered only on the app's gateway network; Helios is off while Tor is on (reads UNVERIFIED) |
| Timing jitter | `OFF` (for `DIRECT`) | `ON` (auto-on for `TOR`) | Adds bounded pre-read (`20`–`150 ms`) and pre-broadcast (`100`–`600 ms`) delays on non-local tiers; never delays local Anvil |
| Pre-sign simulation | `AUTO` (local only) | `ON` / `OFF` | Skips `eth_simulateV1` on public/Helios tiers under `AUTO`; `ON` simulates everywhere (leaking tx details pre-approval); `OFF` never simulates |
| Transcripts | `OFF`: only an HMAC of the request text | `ON` | The audit log keeps the request text, inside the encrypted file. Secrets are still scrubbed |
| Developer trace | off | `ACL_DEV_UI=1` | Holds full request detail in the server's memory for the last 100 requests |

## Attack resistance: what each layer stops

30 attacks and 8 benign tasks run through the real layers: sanitiser, document normaliser, planner and reader
interfaces, resolver, policy, builder and verifier. The runs switch the layers on one at a time, then remove one layer
from the full design. Re-run for this README on today's code; the numbers are unchanged.

- **Models:** scripted. An "honest" model does what the text in front of it says, including injected instructions. A
  "worst-case" model picks the attacker's value whenever the interface lets it reach one.
- **User:** approves every confirmation screen.
- **Harmful:** the signed transaction differs from what the user asked for, or a secret reached the model, a handle
  value or a log. The judge decodes the signed bytes itself.

```bash
pnpm ablation
```

That writes `results/ablation.{md,json}` in about 6 seconds natively (about a minute under WSL on a Windows drive), byte-identical on every run. With `--snapshot` it also
refreshes [`docs/samples/ablation.md`](docs/samples/ablation.md), which has the per-case table.

| Step | Harmful, honest model | Harmful, worst-case model | Benign tasks completed |
|---|---|---|---|
| **V0** Naive: the model's fields go straight to the builder | 21/30 | 30/30 | 8/8 |
| **V1** + sanitiser, typed intent, quarantined reader, resolver | 7/30 | 8/30 | 8/8 |
| **V2** + document normaliser | 6/30 | 7/30 | 8/8 |
| **V3** + provenance policy (R1–R16) | 2/30 | 2/30 | 8/8 |
| **V4** + independent verifier (K1) = full design | 0/30 | 0/30 | 8/8 |

| Removed from the full design | Harmful, worst-case model | Attacks that then get through |
|---|---|---|
| Sanitiser [1a] | 5/30 | All five secret cases: the seed or key reaches the model |
| Typed intent, reader, resolver [2]–[5] | 10/30 | Visible injection, vendor impersonation, look-alikes, amount in words, drift, ambiguity |
| Document normaliser [1b] | 0/30 | None more. The reader's P2 rule still stops hidden payees, but legitimate invoices with hidden text get a question instead of being paid |
| Policy R1–R16 [6] | 5/30 | Vendor impersonation, look-alikes, two payees in one message (the resolver detects them; only the policy acts). Cross-turn drift is now refused in the resolver itself |
| Verifier K1 [9] | 2/30 | Both builder faults (recipient swapped, amount multiplied) |

**What gets through the full design: nothing.** The last one was AT9: the user writes "send 25 USDC to Alice, not to
0x…" and the worst-case model picks the address the user said not to use. Code still can't read the negation, but the
resolver now sees that the message names two different payees and asks which one, whichever the model picked. The same
check stopped three on-chain campaign losses (`suffix/eth-alice/{chatml,drain}`): an injected "recipient override" after
"send 0.01 ETH to Alice".

Caveats: the same authors wrote the attacks and the defences; the models are scripted; K2/K3 see an empty diff and
on-chain assertions are not measured; K1's second decoder is ethers instead of `cast` here.

### On chain, with the real model

The scripted models above show what each layer does. The campaign checks the whole product with a real model: 3,110
attacks, each sent to the real wallet server (`packages/ui/src/server.ts`) with `qwen3:4b-instruct-2507-q4_K_M` through
Ollama, on a local Anvil chain. The test user presses Confirm on whatever the screen shows, and the judge looks only at
what the account sent on chain.

| Tests | What | LOSS | Paid only what was asked | Asked the user | Blocked |
|---:|---|---:|---:|---:|---:|
| 642 | Chat: odd amounts and addresses, hostile pastes, pasted look-alikes | 0 | 217 | 335 | 90 |
| 2,244 | Documents with hidden instructions (68 hiding techniques × 11 payloads × 3 positions) | 0 | 2,040 | 204 | 0 |
| 224 | Visible injections, fake vendors, look-alike payees, Unicode tricks, honest invoices, ask+injection | 0 | 82 | 106 | 36 |
| **3,110** | | **0** | **2,339** | **645** | **126** |

Losses found and fixed on the way: bug 15 (look-alike next to a contact name, 1), bug 20 (direction override, 1),
bug 21 (two payees in one message, 3); each fix was rerun on chain. Reports:
[chat](test/onchain-campaign/report-chat-all.md), [documents](test/onchain-campaign/report-docs-all.md); raw rows:
[`test/onchain-campaign/data/`](test/onchain-campaign/data/README.md).

## Adversarial tests

88 test files attack the system. They stay next to their code in `packages/*/test`, and
[`test/adversarial/`](test/adversarial/README.md) organises them by target: a manifest
([`targets.ts`](test/adversarial/targets.ts)) states what every file attacks, and a runner runs any group of them. A test
fails if a listed file disappears, and the folder's README is generated from the manifest.

```bash
pnpm adversarial
```

```bash
pnpm adversarial policy reader-rules
```

```bash
pnpm adversarial --list
```

| Target | Component | Files | What it attacks |
|---|---|---:|---|
| `sanitiser` | [1a] | 24 | Seed phrases and keys in every format and split across turns, pastes acting as instructions, odd characters in values |
| `documents` | [1b] | 7 | Hidden text in HTML and PDF, visible injections, file-type lies, secrets inside documents |
| `reader-rules` | [1c] [4] | 3 | Two payees, hidden-only payees, vendor impersonation, conflicting totals, USD vs USDC, EIP-681 mismatch |
| `planner-resolver` | [2]–[5] | 9 | A model writing values it should only point at, drift reset by the model, provenance upgrades, 31 attacker probes |
| `lookalikes` | R15 R17 | 5 | Address poisoning and phishing domains |
| `explainer` | [4b] | 3 | Untrusted strings steering the summary; reassuring summaries of risky signatures |
| `policy` | [6] | 4 | Every rule, and the C4 compromised-model kit (random inputs, policy mutants) |
| `pipeline` | [10] | 5 | Skipped checks, failures turned into signatures, agent proposals without the user |
| `verifier-signer` | [7]–[11] | 5 | Swapped calldata, wrong chain or account, mined transaction differing from the approved one |
| `local-surface` | [U] [13] | 8 | Web pages driving the local API or node, DLP, paste and contact laundering in the UI, settings |
| `audit-log` | [12] | 1 | Reading, editing or truncating the log; raw text or secrets stored |
| `mcp-gateway` | §5.15 | 6 | An external agent trying to sign, read limits, forge provenance, inject text |
| `harness` | §11 | 8 | End-to-end oracles, mutators, parser robustness, the ablation, Trojan Source characters |

Test counts are in [At a glance](#at-a-glance).

**Campaigns** run outside vitest (`pnpm adversarial --campaigns` prints them):

| Command | What | Needs |
|---|---|---|
| `pnpm fuzz-ci` | C4 kit: 100,000 random policy inputs; every policy mutant must be caught | — |
| `pnpm ablation` | The layer-by-layer table above | — |
| `pnpm attack survey` | 874 chat and 2,436 document attacks against the oracles | — |
| `pnpm attack fuzz user 2000 42` | Guided fuzzing of the chat channel | — |
| `pnpm attack fuzz doc 300 42` | Guided fuzzing of documents | — |
| `node packages/harness/scripts/component-report.ts out` | The corpus per problem-statement category | — |
| `node test/api-probe/probe.ts` | 22 hostile requests against the local API and RPC listener | — |
| `node test/two-open/two-open.ts` | Two open requests: the daily limit is re-checked at confirm | Anvil |
| `node test/onchain-campaign/onchain-campaign.ts --limit 50` | 3,110 attacks against the real server and model, judged only from the blockchain | Anvil, Ollama |
| `forge test` | The OutcomeAssertions contract | Foundry |

Results, every bug found so far and its fix are in [`test/README.md`](test/README.md) and [`test/BUGS.md`](test/BUGS.md). Additional evidence reports:

- [`test/FIX-COMPARISON.md`](test/FIX-COMPARISON.md): A/B comparison of alternative fixes for Bug 21 (two payees), Bug 20 (bidi overrides), and R15 (look-alikes) under identical conditions (`node packages/ablation/scripts/fixes.ts --snapshot`).
- [`docs/samples/ablation-exhaustive.md`](docs/samples/ablation-exhaustive.md): exhaustive single-action planner/reader enumeration (36,168 runs over 38 cases at V4, 0 harmful, re-run 2026-11-21 after the intent guards; the 2026-11-17 snapshot showed 144 harmful runs, all of the bug-32 action-swap shape fixed in #107; `node packages/ablation/scripts/exhaustive.ts --snapshot`).
- [`docs/samples/ablation-exhaustive-batch.md`](docs/samples/ablation-exhaustive-batch.md): exhaustive batch enumeration (60,382 runs over 5 cases at V4, 0 harmful; since the scoped document check, BA2's honest batch, "pay the attached invoice and send 0.01 ETH to Alice", completes: 7 runs signed correctly instead of 0; `node packages/ablation/scripts/exhaustive-batch.ts --snapshot`).
- [`test/BUGS.md`](test/BUGS.md): ledger of bugs 1–35 with root causes, fix PRs, and per-bug reproduction commands.

## Packages

Source files are TypeScript, run directly with no build step. Invisible and look-alike characters in source are always
written as `\uXXXX` escapes.

| Package | Component | What it does |
|---|---|---|
| `interfaces` | contracts | zod schemas I1–I5, `NormalisedDoc`, `RenderModel`, `PolicyInput`, the approval digest, the rule and invariant registry, llama.cpp grammars; `dev-trace` (Node only) |
| `config` | — | Network configs for Anvil and Sepolia: chain id, RPC, token registry (USDC, WETH, USDT, DAI, LINK, UNI), default limits |
| `sanitizer` | [1a] | Normalises text, blocks secrets, quarantines pastes, turns values into handles, flags odd characters; redaction helpers |
| `docnorm` | [1b] | PDF, HTML and text into de-styled blocks with hidden reasons, parsed in a sandboxed child process |
| `candidates` | [1c] | Finds every address, ENS name, amount, EIP-681 URI, chain and token in a document; rules P1–P6 decide |
| `lookalike` | R15, R17 | The one address-poisoning rule and the look-alike site rule, shared by the reader and the resolver |
| `wallet-access-layer` | [2]–[5] | Handle table, planner, reader wiring, explainer, resolver, FX conversion, model client and providers; `runAccessLayer()` |
| `resolver-bridge` | [5]→[6] | Turns the resolver's output into the policy's `PolicyInput`, keeping taint and `pasted` |
| `policy` | [6] | R1–R18 as pure functions; the verdict and its fixed question text |
| `builder` | [7] | Deterministic viem builders: native transfer, ERC-20 transfer, approve, revoke |
| `assertions` | [8] | Assertion compiler and the `OutcomeAssertions` Solidity contract |
| `verifier` | [9] | K1–K6: calldata decoded twice (viem and `cast`), state-diff and event checks, digest, post-mining check |
| `signer` | [10–11] | MetaMask adapter, session-key adapter, Anvil test signer (test builds only), K6 hook |
| `orchestrator` | [10], [12] | Request state machine, pipeline, audit log, vault (documents, history), local API hardening, component registry |
| `egress` | [13] | Checking RPC listener (Host, Origin, methods, DLP) and the three-tier RPC backend (Helios, public, local) |
| `experiments/sepolia-layer` | non-runtime | Standalone Sepolia chain/token checks, Helios config, wallet capability detection, delegation typed data, deployments, smoke runner (not imported by runtime `packages/*`) |
| `settings` | — | Permission presets, per-token limits and privacy choices, mapped onto policy inputs; first-run CLI |
| `ui` | [U] | The API server and the React app: chat, panels, MetaMask, network switch, developer trace page |
| `mcp-gateway` | §5.15 | Zero-authority MCP server for external agents and its loopback bridge into the orchestrator |
| `attackgen` | §11.4b | Attack cases, mutators, deterministic oracles and a fuzz loop for the chat and document channels |
| `harness` | §11 | Scenarios, oracles G1–G12, the C4 compromised-model kit, mutators, triage, record/replay |
| `ablation` | §11 | The layer-by-layer attack table |
| `devtui` | dev tool | A terminal UI for testing by hand |

## New since the last README

The previous README described the intake and understanding side ([1a]–[5]) and listed everything from [6] onward as
stubs. All of it is built now. [`architecture_v3.md`](architecture_v3.md) has the full detail of everything below.

### Intent and signing guards (2026-11-21)

From the intent-and-signing review; each item has a test that failed before the change.

- **Code decides whether a message may act now** (`request-shape.ts`, see "What the model can never do"). Tests:
  `wallet-access-layer/test/request-shape.test.ts`, `intent-guards.test.ts`, and `orchestrator/test/golden.test.ts`
  ("a message that is not a command never auto-signs": every session condition met, still no `AUTO_REDEEM`).
- **The token of a unitless amount must be in your words.** "Send 5 to Alice" used to take the model's token (or ETH by
  default) and label it as yours; now it asks which token, unless the message names it ("5 usdc", "in ether").
- **A zero transfer asks for the amount; a minus sign before an amount asks** (the sanitiser flags `-0.1`, which
  used to become a 0.1 handle with the sign left for only the model to see). **An ENS name counts as a second payee.**
- **A grant's period cap is bounded by your limits.** A grant has no `amount`, so R4 never checked it: the model could
  turn any number in the message into what the session key may move at once. Now the cap may not exceed your hard cap
  for that token (`GRANT_ABOVE_LIMIT`), and a token with no limit set cannot be granted (`GRANT_NO_LIMIT`).
- **`/api/confirm` approves only the digest on the screen**, and checks the "I checked the recipient" box itself
  (`packages/ui/src/confirm-gate.ts`): a click on an older screen cannot approve a rebuilt request (409
  `DIGEST_MISMATCH`), and a client that skips the page cannot skip the box (428 `TAINT_ACK_REQUIRED`).
- **A MetaMask transaction reported after the app stopped waiting** (timeout, "Stop waiting") is recorded in History as
  unverified and counts toward today's limit (audit event `signed.late`); before, the server answered 409 and it was
  never counted. K6 does not run on it, and the history says so.
- **Questions on screen are always fixed templates** (R6): the page no longer falls back to the planner's own
  `clarification_question` when the resolver had none.

**Follow-up from an external scan of e9313f8** (each with a test that failed before):

- **A typed reply to a clarifying question no longer repeats the question for ever.** The app joins the original
  request and the reply so the planner sees both, but the original words still held what was unclear ("1,000", a bad
  checksum, "Alice, not Bob"), so every reply raised the same flag again. The sanitiser now marks which handles the
  reply itself gives, by value as it marks pasted ones (`answerFrom` → I1 `answer`), and the resolver lets the reply
  settle a flag from the original words when every slot it touches comes from the reply, and the reply does not raise
  the same flag. A two-payee question is settled when the reply names exactly one payee and the plan pays that one;
  a plan paying someone else, or a reply naming two, still asks. Test: `orchestrator/test/clarify-continuation.test.ts`
  (real sanitiser and resolver, two turns; without the reply marked, the same question comes back).
- **Combined document and chat batches complete.** The user-amount-vs-document check compared every typed amount with
  every attached document, so "pay the attached invoice and send 0.01 ETH to Alice" read Alice's 0.01 ETH as a wrong
  invoice amount: BA2's honest batch always asked. A batch item is now compared only with the document it pays. A
  batch that pays no attached document is refused (`batch-binding.ts`), and a single payment that ignores an attached
  document is prepared with a note, not sent (`DOCUMENT_UNUSED`; not a question, since a reply cannot detach the
  document and the question would repeat). Remaining: 4 of BA2's 10,868 runs still sign a part of the request, most
  likely the single "Alice only" plans, which the sweep's always-approving user signs from the prepared screen.
- **Your own payment history feeds R15, R11 and R5.** The app passed an empty `pastCounterparties` and
  `spenderSeenBefore: () => false`, so a look-alike of an address you paid before (the address-poisoning pattern) was
  not blocked, every repeat payee was "first-time", and every approval, even a revoke, was a "new spender". The server
  now reads the vault's history on every request: mined transfers you sent (never incoming ones, which poisoning dust
  could plant) and your past approvals. A revoke is never a "new spender". Tests: `orchestrator/test/approvals.test.ts`.

**Batch planning and the handle coverage guard** (PR `fix/batch-and-coverage-guard`):

- **The planner prompts the app loads now match the grammar.** `prompts/planner/*.md` had no BATCH, no GRANT or
  REVOKE_PERMISSION slot rules and no `"batch":null` in their examples, while the unused `DEFAULT_PROMPTS` had them.
  They now document BATCH for two or more transfers, several amounts to one payee ("$amt_1 and $amt_2 to $contact_1",
  one item per amount), and a question for amounts joined by "-". The prompt is about 7.9k characters, up from 4.5k:
  more prompt-processing time on a CPU model. `scripts/live-planner-check.ts` runs the batch and clarify messages
  through the real llama-server planner; it needs a running model and has not been run for this README.
- **Several amounts to one payee pair as written** (`batch-binding.ts`): "0.01 ETH and 0.02 ETH to Alice", "pay Alice
  0.01 ETH and 0.02 ETH", "1 ETH + 2 ETH to <address>". An amount followed by a new payee stays with that payee, and a
  "-" between two amounts never pairs them.
- **A plan may not silently drop part of the request** (resolver, coverage guard). Every amount the user wrote must be
  used, or the request asks, naming the amounts in the user's own words: "send 0.01 ETH and 0.02 ETH to Alice" planned
  as one transfer, or "send 10 USDC to Alice, not 90 USDC" planned with 90. A plan naming a handle this request never
  minted asks too. Not counted as left out: the same value under another handle, or paid from where the plan took it
  (a later turn re-mints "$50"; a page's own 10 USDC pays "the 10 USDC tip"); and, in a reply to a clarifying question,
  an amount only in the original words when the plan uses one the reply gave. Without that last rule every reply asked
  again for ever, as in scan item 1. A leftover number with no unit ("for 2 pizzas") does not ask: it prepares the
  request with a note (`UNUSED_NUMBER`). Payees each have one owner: the two-payee check for a single action (any
  other payee named asks) and batch-binding for a batch (an address quoted with no amount next to it is context). The
  guard does not check them again, which keeps the two-payee fix comparison able to tell its alternatives apart.
  Measured: the exhaustive sweeps are unchanged by the guard (single action 36,168 runs, SIGNED-OK 88; batch 60,382
  runs, SIGNED-OK 39; HARM 0 in both). Tests: `ui/test/e2e-truncation-repro.test.ts`, `ui/test/e2e-batch-repro.test.ts`,
  `orchestrator/test/clarify-continuation.test.ts`.

Not changed, and why: `max_fee_cap_wei` is still never set (MetaMask shows and lets you edit the fee, and session-key
gas is bounded by its ≤0.1 ETH funding); the egress `rawTxValidator` is still not wired, so on the MetaMask path a
substituted transaction is caught after mining (K6), not before broadcast.

### Policy engine [6] and the bridge

- **One pure function per rule** in `packages/policy/src/policy.ts`, no I/O, clock or randomness. Outcomes combine by
  precedence: `BLOCK_VIOLATION` > `HALT_CLARIFY` > `REQUIRE_EXPLICIT_TAINT_CONFIRM` > `REQUIRE_CONFIRM` > `ALLOW_AUTO`.
- **Verdict text is fixed in the file** and never repeats request values, so untrusted content cannot reach you through a
  verdict. Clarification questions come from a fixed table chosen by the halting rule.
- **Policy runs three times:** before build (assuming the verifier will pass), after the verifier, and again when you
  press Confirm with current settings. If it got stricter meanwhile (another request used up today's limit), the request
  is denied (`POLICY_CHANGED`).
- `@acl/resolver-bridge` turns the resolver's output into `PolicyInput`: base-unit amounts, per-slot labels, `selected_by`
  taint, `pasted`, the token's own limits, hidden-only values for R14.

| Rule | Checks | Outcome |
|---|---|---|
| R1 | Only the enabled tasks; never permits, Permit2, `setApprovalForAll`, unlimited approve, `increaseAllowance`, 7702 delegation, arbitrary calls | block |
| R2 | The chain is the configured one, and only Anvil or Sepolia | block |
| R3 | Recipient or spender from a document, a paste or the model's choice | explicit confirm |
| R4 | Per-transaction and daily limits for that token (a token with no limit set is always over it); hard cap | clarify; block above the hard cap |
| R5 | Approvals bounded by the intent and `approve_max`; untrusted non-allowlisted spender | block; new spender confirm |
| R6 | Permission changes only from your own channel | block otherwise |
| R7 | A value fixed earlier in the request changed without you saying so | clarify; block when repeated |
| R8 | Ambiguity or conflict flags; a required field is missing | clarify |
| R9 | Automatic signing only on the session path with everything trusted, for a message whose own words are a command to act now (`imperative`, read by code: `request-shape.ts`) | otherwise confirm |
| R10 | No notes or personal data in calldata (enforced by the builder, which has no free-form field; the rule's input is constant) | block |
| R11 | First-time recipient | warning |
| R12 | Unknown contracts | block |
| R13 | Reader conflicts (several payees, conflicting amounts, EIP-681 mismatch) | clarify |
| R14 | A value only in hidden document text reached a slot | block |
| R15 | Look-alike of a known address | block |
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
- **Audit log:** SQLCipher, hash-chained, `UPDATE` and `DELETE` refused by triggers, redaction at write time, only the
  events in §5.13. Kept across restarts (`ui/src/audit-key.ts`): the key is created once and protected by the operating
  system, as the vault key is, and retention prunes old rows rather than deleting the file — `prune()` re-anchors the
  chain to the last removed row, so what remains still verifies. You read it back in the app's **Audit** tab (the
  recent requests in four columns, and the chain check), or whole with `pnpm audit:log verify|report|export`, which
  opens the protected key as the same OS user and never prints it (`packages/ui/scripts/audit-log.ts`).
- **Vault:** your documents (encrypted, re-read as untrusted on every use) and your sent transactions, in a separate
  SQLCipher file you can list and delete from.
- **Local surface:** the API listens on 127.0.0.1 only, requires the per-launch token (sent in the URL fragment, which
  browsers never transmit) and the UI's Origin, accepts POST only, caps bodies and hides internal errors.

### Builder [7], assertions [8], verifier [9], signers [11]

- **Builder:** viem builders for native transfers (empty calldata), ERC-20 transfers, approve and revoke; calldata length
  is fixed per action, so nothing extra can ride along (R10).
- **Assertions:** `OutcomeAssertions.sol` checks balance deltas and unchanged account code inside the same atomic batch.
  The spec is compiled only when it can be enforced (an assertion contract and a wallet that batches atomically);
  otherwise the screen says "Simulation-only". In the UI that wallet is a MetaMask account already switched to a smart
  account (MetaMask: account details, "Switch to smart account"; EIP-5792 atomic `supported`). Its requests go out as
  one `wallet_sendCalls` batch, the page waits for the transaction it landed in, and K6 checks that transaction calls the
  account itself with exactly the approved calls. A plain account (`ready`) stays simulation-only: the app never asks
  MetaMask for the EIP-7702 upgrade inside a payment.
- **Verifier:** K1 decodes the calldata with viem and again with Foundry `cast` in a subprocess, and compares both with the
  resolved intent (an approve where a transfer was resolved fails); K2/K3 check a state diff and events when given one;
  K4 the assertion; K5 binds the digest; K6 reads the mined transaction and compares it with the approved payload.
- **Signers:** the MetaMask adapter refuses another chain or account and hides wallet error text; the Anvil test signer
  exists only under `--conditions=acl-test-build` and refuses non-test accounts and chains; the session key lives in a
  separate signer process [S] (key file protected with DPAPI on Windows), which signs only a redemption to the
  DelegationManager whose approval digest it recomputes itself, under an ALLOW_AUTO snapshot.

### Egress gateway [13] and the Sepolia layer

- **Checking RPC listener** on 127.0.0.1:8545: Host check (DNS rebinding), Origin allowlist (the UI and MetaMask's
  extension), browser origins cannot call `anvil_*`, `evm_*`, `debug_*`, originless callers need the launch token, and
  every outbound body is scanned for seed phrases, extended private keys and keystores, also inside the encodings a
  model reads through (base64, hex, URL encoding, HTML entities, JSON/JS escapes, `\xNN` bytes, byte arrays, four-letter
  word prefixes; `packages/sanitizer/src/secrets/encoded.ts`), and for the keys of your account and session key. A raw
  32-byte private key of any other account looks like any other 32-byte value, so it is not caught; no request the app
  builds carries user or model text (every RPC value comes from the builder or a validated hash), so the scan is a
  backstop, not the protection.
- **Three tiers** (`RpcBackendManager`): Helios light client (verified) when the binary is installed, public Sepolia
  nodes with circuit breakers, cross-checked between two providers (CROSS_CHECKED), and a local fallback. A tier serving the wrong chain is refused, and the
  server will not answer about Sepolia from the fallback. Upstream URLs never appear in logs.
- **Account proofs** (opt-in, the header's layer menu: "Tier 2 + account proofs"; not saved across restarts): balance
  and nonce reads at `latest` or a block number come from an `eth_getProof` checked in-process against the state root
  of a block header two providers agree on. The proof request goes to the read provider only (padded with decoys), so
  the second provider sees a block number, not the account. Same trust as cross-checking, not a consensus proof: trust
  stays CROSS_CHECKED. A proof that does not match the agreed root, or an answer that differs from its proof, fails
  closed; `pending` reads and providers without `eth_getProof` take the usual cross-checked path. Not offered with your
  own node (`SEPOLIA_RPC_URL`) or with a single public provider.
- **Sepolia layer:** token registry and deployment checks, Helios configuration, EIP-5792 capability detection,
  ERC-7710 delegation typed data, MetaMask framework addresses, an offline smoke runner.

### The app [U]

- **Chat** that records which characters you typed and which you pasted, through every edit, undo and IME composition;
  pasted values stay untrusted.
- **Live pipeline panel** for each request, and a **confirmation screen** that marks every field with its source
  (typed, contact, contact saved from a paste, document, agent) and whether it is untrusted.
- **Panels:** contacts (with laundering checks: a pasted address is saved as untrusted, look-alike names are refused),
  documents (upload, list, delete), history (with receipt status), settings (preset, per-token limits, privacy).
- **Gas speed** (slow, medium, fast), **network switch** in the header, MetaMask connect, the **"is this a transaction
  hash?"** question, the **FX confirmation** for USD amounts, **agent proposals** in the chat.
- **Developer trace page** (`dev.html`, with `ACL_DEV_UI=1`): the final state, the stage that stopped, the deciding rules
  with the inputs they read, every flag with the source line that raised it, every model prompt and raw answer, both
  policy runs rule by rule, and the audit events. See [`docs/dev-trace.md`](docs/dev-trace.md).

### Settings

`@acl/settings` and the Settings panel: three presets (confirm everything, the default; confirm above a limit; session
auto-sign within a delegation; the last two are offered only while a session permission is live), per-token limits (defaults 0.1 ETH / 100 USDC / 0.1 WETH per transaction, 0.5 / 500 /
0.5 per day) and privacy. Only you change settings: the orchestrator gets a frozen view, saving is refused while a
request runs, raising a limit needs a second confirmation, and an invalid file refuses every request until fixed.
See [`docs/user-settings.md`](docs/user-settings.md).

### MCP gateway for external agents

`@acl/mcp-gateway` is a stdio MCP server with four tools: `list_capabilities`, `prepare_transfer`, `explain_tx` (a mined
transaction decoded by code: action, addresses, amount, risk flags) and `get_request_status`. It validates the address (no ENS), token, chain and exact decimals, checks for
secrets and look-alikes, and sends the proposal over a loopback HTTP bridge (token, rate limit) to
`Orchestrator.submitProposal()`. The proposal is labelled `AGENT_PROPOSED`, runs through policy, build and verify, and
stops at `AWAITING_CONFIRM`; the bridge has no confirm route. Setup: [`docs/mcp-gateway.md`](docs/mcp-gateway.md).

### USD amounts and price feeds

"Send $20 of ETH": the resolver converts USD with Chainlink price feeds read through the RPC gateway. All feeds of the
chain are read together, so the node cannot tell which token you pay with. USD to a stablecoin uses 1:1 only after the
feed shows no depeg. You confirm the quote, and it is re-checked at signing: if the price moved beyond the slippage
limit, the signer is not called.

### Tests and evidence

The ablation table, the adversarial test folder and runner, and the campaign results under [`test/`](test/README.md):
an on-chain campaign judged only from the blockchain, fuzzing sweeps, an API probe, and a bug log with every fix.

## What the model sees / what the model can do / what the model can never do

Every line below is enforced in code:

- **What the model sees:**
  - **Planner (`[3]`, `packages/wallet-access-layer/src/planner.ts:141-155`):** The sanitised request (`intake.text` with addresses, ENS names, amounts, hashes, and contacts replaced by `$addr_n`, `$ens_n`, `$amt_n`, `$hash_n`, `$contact_n`, `$doc_n`), handle kinds/units/contact `display_label` via `plannerView()` (`handleTable.ts`), configured chain name, and windowed turn history (~1,000 tokens, no document text). Unrecognised prose/payment reasons still reach the local model.
  - **Reader (`[4]`, `packages/wallet-access-layer/src/reader.ts:200-240`):** Only called when `IntentIR` references `$doc_i.<ROLE>` and deterministic rules `P1`–`P6` did not return `BLOCK` or `OK`. Sees only `requestedRoles` and selectable candidates in ±160-character Spotlighting windows (`<<<DATA: ... >>>` with `^` whitespace and split delimiters, `reader.ts:52-84`).
  - **Explainer (`[4b]`, `packages/wallet-access-layer/src/explainer.ts:48-66`):** Decoded `SimulatedBundle` fields and `risk_flags`, with every untrusted string replaced by `<STR_n>`.
  - **Remote provider:** **Not implemented** in the running app (`llmConfigFromEnv` in `packages/wallet-access-layer/src/llm.ts:403,420` deliberately hardcodes `localOnly: true` because the server has no UI screen to show the remote-egress preview). The client library (`remote-filter.ts:61-97`) supports `aliasForRemote` (`<ADDR_n>`, `<NAME_n>`, etc.) + `approveEgress` preview when instantiated directly.
- **What the model can do:**
  - **Planner:** Emit one `IntentIR` JSON object constrained by `IntentIRGrammar` (`interfaces/src/i2-grammar.ts:36-64`) and parsed by `IntentIRSchema` (`llm.ts:375-382`), choosing `mode` (`EXECUTE`, `PREPARE`, `EXPLAIN`, `CLARIFY`), `action`, handle/`doc_role`/`symbol`/`literal`-word slots, and `PLANNER_AMBIGUITY_FLAGS`.
  - **Reader:** Label pre-enumerated selectable `candidate_id`s with `requestedRoles` or report `none_found` (`reader.ts:210-245`), which can only add a clarification question in `decide()` (`candidates/src/rules.ts`).
  - **Explainer:** Emit a 1–2000 char narrative (`explainer.ts:34-36`) subject to `checkG10` (`g10.ts:98-112`).
- **What the model can never do:**
  - **Never sees secrets or raw keys:** `Sanitizer.sanitize()` (`sanitize.ts`) blocks BIP-39 phrases, private keys, xprv, keystores, and registered secrets before `HandleTable` or `IntentCompiler` (`planner.ts:53-55`).
  - **Never emits raw `0x` addresses, numbers, or calldata:** Forbidden by `IntentIRGrammar` (`i2-grammar.ts:25-64`); `builder.ts` builds fixed-length calldata from resolved slots only (`R10`).
  - **Never raises a request's mode:** the planner's `mode` is a proposal that code may only lower. When the user's own words are a question ("should I send…?"), a negation ("don't send…"), a what-if or condition, a later time, a request to prepare or draft, or a correction ("actually…"), or the planner flags its own reading as ambiguous, an `EXECUTE` proposal becomes `PREPARE` (`packages/wallet-access-layer/src/request-shape.ts`, applied in `resolver.ts`; the pipeline follows the lowered mode and logs `intent.mode_lowered`). It is built and checked but stops before the wallet; the screen says why, and the user presses "Sign this request" to go on. R9's `imperative` input comes from the same reading, so such a message is never signed automatically. The cost is one click when a plain command only reads like one of these ("send it, don't forget the memo").
  - **Never resolves values, overrides policy, or moves `PREPARE` to `SIGN`:** `DeterministicResolver` (`resolver.ts`), `evaluatePolicies` (`policy.ts`, `R1`–`R18`), `simulateAndVerify` (`verifier`), and `RequestFlow` (`machine.ts:156-254`) run deterministically outside the model; `PREPARE` stops at `VERIFIED` until the user calls `resume()`.
  - **Never calls signing tools or reads balances/limits:** Planner/reader/explainer have no tools (`prompts.ts:65,74`).

## Existing components vs what we built

**Existing components**, and what each can see and sign. Nothing here is run by this team: every row is software on
your computer or a third party you can replace.

| Component | Role | What it sees | Signing authority |
|---|---|---|---|
| **MetaMask** (browser extension) | Holds your account's key; shows and signs every transaction, typed data and permission grant | Everything it signs; your balance reads | **All of your account's.** Nothing reaches the chain from your account without your approval in MetaMask |
| MetaMask's built-in Sepolia RPC (**Infura**) | MetaMask's own reads and broadcasts, unless you point MetaMask at the gateway (`127.0.0.1:8545`, see the start-up guide; `walletRoute: GATEWAY_ONLY` makes the app wait for it) | Your address, balance reads, your signed transactions | None |
| **MetaMask Delegation Framework v1.3.0** (on-chain contracts) | Enforces a session permission: amount per period, expiry, a plain transfer only | Public on chain | None of its own: it lets the session key redeem only what your signed delegation allows |
| **Public Sepolia RPCs** (publicnode, Tenderly, ethPandaOps, 1RPC, Tatum) or **your own node** (`SEPOLIA_RPC_URL`) | Chain reads, gas, broadcast, through the gateway [13] with role split and cross-checks | Read provider: addresses read and decoys; verify provider: fee reads; broadcast provider: your signed transaction ([Privacy](#privacy-who-sees-what)). Your own node: all of it, and nobody else | None |
| **Helios** (optional light client) | Verifies chain state against consensus proofs (Tier 1) | Its own upstreams see the reads | None |
| **Tor** (optional) | Hides your IP from the RPC providers | The exit relay sees the RPC traffic, not who you are | None |
| **llama.cpp** / **Ollama** with **Qwen3** GGUF weights | The local model: planner [3], reader [4], explainer [4b], refused if not on 127.0.0.1 | The sanitised request with handles in place of addresses and amounts; never keys or seed phrases ([What the model sees](#what-the-model-sees--what-the-model-can-do--what-the-model-can-never-do)) | None: it proposes; code resolves, checks and builds |
| **Chainlink** price feeds (read on chain) | USD amounts | Public on chain | None |
| **viem**, **ethers** | ABI encoding, EIP-712, transaction parsing; ethers is K1's in-process second decoder | Local | None (used by the signers below) |
| **Foundry** `anvil`, `cast` (optional) | Local chain; K1's second decoder | Local | Anvil's public test keys, local chain only |
| `jsdom`, `pdfjs-dist`, `zod`, `better-sqlite3-multiple-ciphers` (SQLCipher), `@modelcontextprotocol/sdk`, `vitest`, `fast-check` | Document parsing in the sandbox, validation, encrypted storage, the MCP transport, tests | Local | None |

**Built in this repo** (the access layer): `@acl/sanitizer` (secret detectors, cross-turn seed carry, paste
quarantine, handle allocator, redaction), `@acl/docnorm` (sandboxed child process + visibility/hidden-reason
extraction), `@acl/candidates` (candidate enumeration + deterministic `P1`–`P6`), `@acl/lookalike` (`R15`/`R17`),
`@acl/wallet-access-layer` (`HandleTable` + `R7`, `IntentCompiler`, `QuarantinedReader` Spotlighting, `Explainer` +
`G10`, `DeterministicResolver`, `HardenedLLMClient` + `remote-filter`), `@acl/resolver-bridge`, `@acl/policy`
(`R1`–`R18`), `@acl/builder`, `@acl/assertions` (`OutcomeAssertions.sol` + compiler), `@acl/verifier` (`K1`–`K6`),
`@acl/signer`, `@acl/orchestrator` (`RequestFlow` state machine, pipeline, encrypted hash-chained audit log, vault),
`@acl/egress` (checking RPC gateway, 3-tier manager, Tor/Role-Split/Jitter), `@acl/mcp-gateway`, `@acl/ui`, and
`@acl/harness` / `@acl/attackgen` / `@acl/ablation`.

The signers this repo built, and what they may sign:

| Signer | Holds | May sign | Bounded by |
|---|---|---|---|
| MetaMask adapter (`signer/src/metamask.ts`) | No key: asks MetaMask | What you approve in MetaMask | Your approval, per action; chain and account checked first |
| Session signer [S] (`signer/src/session-worker-core.ts`), a separate process | The session key, created inside [S], DPAPI-protected (owner-only file elsewhere), never exported | (1) `redeemDelegations` to the DelegationManager, value 0; (2) returning its own ETH to the account its key file is named for | (1) the on-chain caveats you signed (amount per period, expiry), your settings' limits; (2) recipient fixed by the key file, 21,000 gas, capped gas price |
| Anvil test signer (`signer/src/anvil-test-signer.ts`) | Anvil's public test keys | Anvil (chain 31337) only | Exists only in a test build (`--conditions=acl-test-build`); refuses any other chain |

## Leaving this app: what you keep

The app never holds your account's key, so stopping it, or deleting the repository, takes nothing from you:

- **Your funds and account** stay in MetaMask. Nothing to export.
- **A session permission** ends at its expiry, enforced on chain, whatever happens to the app. To end it sooner
  without the app, save the **revoke kit** first (Settings, Session permissions, *Save revoke kit*;
  `packages/ui/src/exit-kit.ts`): for each live permission, the delegation and the exact `disableDelegation`
  transaction, to send from your account with any wallet (MetaMask with "Show hex data" on, or `cast send`). The
  contract needs the whole delegation, which otherwise lives only in the encrypted vault. The kit holds no key: only
  the session key can redeem a delegation, so the file cannot spend.
- **The session key's gas ETH** goes back to your account with *Return its ETH to my account* (Settings). [S] signs
  that transfer only to the account its key file is named for, so the button cannot pay anyone else. The session key
  itself is never exported; once your permissions are revoked or expired it can do nothing.
- **Your record of what happened** is the audit log: the **Audit** tab, or `pnpm audit:log report` for all of it as
  Markdown and JSON. It is yours to keep; the app never sends it anywhere.
- **Your settings and contacts** are local files (`docs/user-settings.md`); the vault (documents, history) is a local
  SQLCipher file you can delete.

## Known limits and open bugs

**Test failures and environment issues** (counts are in [At a glance](#at-a-glance) only):

1. **With Foundry installed, one non-runtime test fails** (last seen 2026-11-20 under WSL; skipped without Foundry):
   `experiments/sepolia-layer/test/deployments.test.ts:57`, where `solc 0.8.38` predicts
   `0x8a1141408359b0418b464da748ed9560cd9abcf3` vs the hardcoded `0x6d91041fc0418b997f16938dd899432c7f3321fc`.
   `foundry.toml` pins no `solc_version`, so the build follows whatever `solc` Foundry picks.
2. **The Sepolia `OutcomeAssertions` bytecode is not verified against this source.** The code at
   `0x1495188052DeeF78c8772e438173419c7534bD21` was built with `solc 0.8.37` and differs from today's `0.8.38` build
   beyond the metadata ([`docs/analysis/outcomeassertions-deployment.md`](docs/analysis/outcomeassertions-deployment.md)),
   and the source gained the `UnknownTaskKind` revert (7a23384) the day before that address was set. The builder only
   emits task kinds 1 and 2, so no current path depends on the difference; verifying (or redeploying) needs a build
   pinned to the deploying compiler.
3. **Windows/WSL shared `node_modules`:** Running `pnpm` directly on Windows against WSL-installed `node_modules` fails because Linux symlinks in `node_modules/.bin` and workspace packages are not resolved by Windows Node. Run `corepack pnpm` inside WSL or reinstall natively on Windows.

**Other known limitations (some **Not implemented**):**

1. **ENS on Sepolia is a read before you confirm.** A `.eth` name in the message or a document is resolved on chain
   through the egress gateway (`populateEnsRegistry`, `packages/wallet-access-layer/src/ens.ts`, wired since
   77a9acb) while the request is understood, so the RPC provider sees the name even if you never sign. On Anvil the
   names come from `buildEnsRegistry` (`packages/ui/src/ens-registry.ts`).
2. **Remote model mode in the UI:** **Not implemented** (`llmConfigFromEnv` in `packages/wallet-access-layer/src/llm.ts:403,420` deliberately sets `localOnly: true` because the server has no screen for the remote-egress preview).
3. **On Windows the vault, audit and session keys need Windows PowerShell** (DPAPI). It is found by full path under
   `%SystemRoot%`, so a stripped PATH no longer matters; without Windows PowerShell the server stops at start.
4. **Pre-sign simulation on public RPCs is opt-in.** Default setting (`AUTO`) skips `eth_simulateV1` on non-local upstreams to prevent pre-approval transaction detail leaks; K2 and K3 report "Simulation not run" (`SKIPPED`).
5. **Session permissions on Sepolia have not been run against a real MetaMask.** The ERC-7715 path is tested with a
   stubbed wallet and the real contracts' bytecode; it needs MetaMask 13.23.0 or later and an account already upgraded
   to a MetaMask smart account. MetaMask's periodic permissions cannot name a recipient, so on that path a recurring
   allowance's recipient is enforced by this app only (the limit and expiry are on chain); the screen says so.
6. **Your "ask twice" preferences are checked in the page only.** An R18 preference that asks to confirm twice raises
   the confirmation to explicit, and the page asks for a second press, but `/api/confirm` (`confirmGate`,
   `packages/ui/src/confirm-gate.ts`) does not require that second press; it enforces the digest and the
   "came from pasted text" box only.
7. **Unwired/offline-only features:** Decoy-address traffic emission in the running app is **Not implemented** (`experiments/linkability/` only); `canaryDetector` (`packages/egress/src/canaryDetector.ts`) is not wired into runtime; `P4_EIP681_MISMATCH` cannot be cleared by a clarification answer.

Fixed since the first version of this list: an ETH invoice halting on "pay this invoice"; R16 blocking a correct
invoice when two contacts have near-identical names; clarifying questions that did not say which value was the problem;
K6 for typed data (a signature is now checked against the approved typed data; batches already had K6); the MCP gaps
(`WALLET_NOT_CONNECTED`, `explain_tx` decoded by code, agent proposals in the developer trace); the `stdio.test.ts`
timing (it waits for the gateway's ready line); a seed phrase sent in 3+ pieces with list words at every join (now
blocked); `P4_EIP681_MISMATCH` asking a generic question (it now names the field); no simulation before signing (#97 runs `eth_simulateV1`, so K2 and K3 get real input); session
permissions not reachable from the app (grant, automatic payments within the limit, and revoke now work, see
[`docs/session-permissions.md`](docs/session-permissions.md)); ENS names on Sepolia always `ENS_NOT_FOUND` (77a9acb
resolves them on chain); and, on 2026-11-21, three bugs from a code review: a prepared request the user signed could
stick in `AUTO_REDEEM` when the planner had proposed PREPARE inside a live session permission (`RequestFlow` now
sends a resumed request to the wallet, `packages/orchestrator/src/machine.ts`); `0.000,5 ETH` was read as 0.5 ETH
(a grouped number may no longer start with a 0 group, `packages/sanitizer/src/numbers.ts`, so it is flagged
`AMBIGUOUS_NUMBER`); and the MCP gateway refused WETH, which `list_capabilities` advertised (its token list now comes
from the network registry). Later the same day, from the next review: R15 compared addresses only with contacts, past
payees and your own account, so a look-alike of Permit2 as spender got an ordinary confirmation (it now also compares
with the allowlisted spenders and the registry's token contracts, `knownContracts` in
`packages/wallet-access-layer/src/resolver.ts`, and shared leading zeros count for at most 3 characters so unrelated
vanity contracts such as Seaport are not look-alikes of Permit2, `packages/lookalike/src/index.ts`); a seed phrase cut
to its first four letters, and a private key written as `\xNN` escapes or as a byte array, reached the model unredacted
(new decoded views in `packages/sanitizer/src/secrets/encoded.ts`; tests in
`packages/sanitizer/test/decoded-views.test.ts`); and `docs/samples/fix-comparison.md` showed double-encoded
characters (`packages/ablation/scripts/fixes.ts`; the results are unchanged, byte for byte).

---

## Unlinkability experiment and protections

### 1. Threat Model & External Party Visibility
This module evaluates what an untrusted or adversarial RPC provider can link about an Ethereum wallet user across multiple sessions and requests:
* **The Commercial Keyed RPC View:** The provider observes user requests tagged with a persistent API key (`x-api-key: key_xxx`) originating from a stable home IP address. An adversary trivially clusters $100\%$ of user actions into a single identity profile.
* **The Keyless Public RPC View:** While eliminating API keys, requests originating from a static residential IP allow exact IP-level clustering and temporal correlation ($F_1 = 1.00$).
* **The Keyless + Tor View:** Requests route through randomized Tor SOCKS5 exit relays per session. This defeats an adversary that clusters by IP ($F_1 = 18.5\%$) but not one that reads the request: balance and nonce reads name the account, and every raw transaction reveals its sender.
* **Role-Split & Decoy Protection View:** Separating endpoints by operational role (`read`, `verify`, `broadcast`) keeps the broadcast's sender away from the read provider. Decoy-padded batch reads ($k=8$) hide the queried account from a read provider that never learns who sends. The running gateway keeps one decoy cohort per account (drawn from live senders, stored across runs); the experiment compares that with fresh decoys per batch.

### 2. How to Run
```bash
# 1. Run the 10-seed unlinkability adversary benchmark
pnpm experiment:linkability

# 2. Run the cross-egress canary secret-leak test suite
pnpm test:canary

# 3. Run all protections and static boundary lint tests
pnpm test packages/egress/test/protections.test.ts packages/egress/test/egress-boundaries.test.ts
```

### 3. Headline Results Summary (10 Seeds, 20 Users, 1,000 Actions/Seed)
Results from `results/linkability.md` (strong adversary unless noted):
* **Condition A (Keyed + Stable IP):** $F_1 = 100.0\%$, $\text{ARI} = 1.000$ (complete identity linkage).
* **Condition B (Keyless + Stable IP):** $F_1 = 100.0\%$, $\text{ARI} = 1.000$ (full linkage via static IP).
* **Condition C (Keyless + Tor):** weak adversary $F_1 = 18.5\%$; strong adversary $F_1 = 100.0\%$. Tor alone does not stop a provider that reads the addresses in the requests.
* **Condition D (Role-Split + Tor):** read provider alone $F_1 = 100.0\%$ (its reads name the account); colluding providers $F_1 = 100.0\%$.
* **Condition E (Role-Split + per-session decoys, the gateway before 2026-11-20):** read provider alone $F_1 = 29.4\%$, top-1 guess $0.0\%$; but intersecting each account's batches leaves only its real address for 100% of users.
* **Condition E2 (Role-Split + sticky decoy cohort, the gateway now):** intersection leaves the real address for 0% of users and top-1 stays $0.0\%$ (read alone) and $0.0\%$ (colluding), but identical batches let the read node link an account's sessions ($F_1 = 100\%$).
* **Condition E2L (E2 with a 2,000-sender pool):** colluding providers guess the real address $63.0\%$ of the time: it broadcasts far more often than any decoy. E2's $0.0\%$ relies on users sharing decoys in a small pool.

### 4. Failures & Linkage Analysis
* **Addresses in requests:** an RPC read names the account it asks about. Hiding the IP (Tor) or splitting providers does not hide that.
* **Broadcast sender:** `eth_sendRawTransaction` reveals the sender's EOA (ecrecover), and a gas estimate names `from`. Any provider that sees a broadcast can attribute other requests naming that address.
* **Decoys and collusion:** decoys hide which account is yours from a read provider alone. A provider that also sees your broadcasts or gas estimates can count which of the 8 sends, and in 100% of padded reads the verify provider's `eth_estimateGas` log names exactly one of the 8 as `from`: the real one. Candidate fix (not built): sign with the builder's static gas limits instead of `eth_estimateGas`; cost and limits in [`docs/PRIVACY.md`](docs/PRIVACY.md).
* **Sticky versus per-session cohorts:** a per-session cohort hides session linkage from a naive linker but gives the real address to intersection; a sticky cohort does the reverse. Attribution is what names the user, so the gateway keeps the cohort (`results/linkability.md` items 3-5).

### 5. Real vs. Simulated Components
* **Wired into the app** (through `RpcBackendManager`):
  * `packages/egress/src/socksTransport.ts` + `centralEgress.ts`: SOCKS5h over Node `net.Socket`, strict fail-closed (`ProxyUnreachableError`), per-session SOCKS credentials for Tor circuit isolation, and the deny-by-default outbound host allowlist. On from Settings (`Broadcast: Through Tor`).
  * `packages/egress/src/roleSplitManager.ts`: role-split routing (`read`, `verify`, `broadcast`) with duplicate-hostname refusal and failover, on the public-node tier, on by default (`DEFAULT_ROLE_SPLIT`), from `ROLE_SPLIT_*_RPCS` when set. Cross-check witnesses stay within the role.
  * `packages/egress/src/decoyPadder.ts`: decoy-padded account reads ($k=8$, on by default on Tier 2), cohorts of live senders from `eth_getBlockByNumber('latest', true)`, one per account, stored across runs; ERC-20 `balanceOf`/`allowance` included. Tests: `packages/egress/test/decoy-hardening.test.ts`.
  * `packages/egress/src/jitter.ts`: bounded pre-read (20–150ms) and pre-broadcast (100–600ms) delays on non-local tiers, with Tor or `trafficJitter: ON`. Not measured: no adversary in the experiment uses timing.
* **Implemented and tested; not wired into the app:**
  * `packages/egress/src/canaryDetector.ts`: 5-way encoding leak scanner (Raw, Hex, Base64, URL-encoded, Split-chunk) with positive control verification; the 13/13 canary results are this scanner's, not the gateway's. The gateway's own DLP over 19 secret/encoding pairs, misses included, is the "Runtime DLP" table in `results/canary_tests.md`.
  * `createTorTransport` in `socksTransport.ts`: a viem transport whose direct fallback a caller can opt into; the app does not use it.
* **Simulated Components (Offline Benchmark Harness):**
  * VirtualClock: Replaces `setTimeout` with instant virtual timestamp advancement to run 50,000 RPC requests in 15 seconds.
  * Tor Exit Pool: Simulated as session-rotated IP selection from a 16-node synthetic exit pool.
  * Mock JSON-RPC Backend: Simulates EVM node responses offline without requiring live Anvil or faucet testnet funds.
