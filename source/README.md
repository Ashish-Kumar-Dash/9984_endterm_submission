# Heimdall: user-controlled AI access layer for Ethereum wallets

Inter IIT Tech Meet 15.0, Ethereum Foundation problem statement.

The user tells the wallet what to do in plain words ("send 0.05 ETH to Alice", "pay this invoice"). A local AI model (the
planner) turns the words into a typed plan, but it never sees an address, an amount or a key: it only points at handles
(`$addr_1`, `$amt_1`, `$doc_1.PAYEE`). A second, quarantined model call (the reader) does see a document's text, to
say which of the addresses and amounts code found in it is the payee and the amount due; it can only pick among those
candidates, and never sees a key. Code resolves the handles, a policy engine decides, code builds the transaction, an
independent verifier decodes it again, and the user approves one exact digest on the app's confirmation screen before the
transaction is handed to the user's own wallet (MetaMask) to sign. MetaMask does not see that digest: it shows and signs the
transaction itself, and the app compares what was mined with what the user approved. When the wallet broadcasts through the app's
RPC gateway, a pre-broadcast gate checks the signed bytes before they reach a node: only a call the user approved (same
destination, amount and calldata), the session key's redemption, an approved batch's self-call, or the session key's gas
sweep is let out (`packages/ui/src/broadcast-gate.ts`). The model has no authority at any step.

**Docs:** [`docs/README.md`](docs/README.md) indexes every current doc. The as-built architecture is
[`docs/architecture.md`](docs/architecture.md),
and testing is covered in [`docs/testing.md`](docs/testing.md) (re-running the results: [`docs/reproducing.md`](docs/reproducing.md)). Decisions are in [`docs/DECISIONS.md`](docs/DECISIONS.md), and the rule registry is
[`docs/INVARIANTS.md`](docs/INVARIANTS.md).

**Contents:** [At a glance](#at-a-glance) · [Start-up guide](#start-up-guide) · [Resource usage](#resource-usage) · [Environment variables](#environment-variables) ·
[Directory map](#directory-map) · [Packages](#packages) · [Components and signing authority](#existing-components-and-components-built-for-heimdall) ·
[Leaving this app](#leaving-this-app-what-the-user-keeps) · [Known limits](#known-limits-and-open-bugs)

## At a glance

- **Four core wallet tasks run end-to-end in the app** on Sepolia (MetaMask) and on a local Anvil chain: (1) Send ETH or
  ERC-20 tokens (the registry's USDC, WETH, USDT, DAI, LINK and UNI) to a saved contact or `0x` address, (2) Pay an invoice (PDF, HTML, or text), (3) Approve a
  bounded token spend or revoke an approval, and (4) Explain a transaction or EIP-712/Permit prompt, or prepare a
  request to sign later. A payment the user only asks about ("explain / simulate / estimate sending…", "maybe
  send…") is prepared and shown, never sent: code lowers it whatever mode the model picked (`requestShape`).
- **Experimental / extras** (session permissions, multi-call `BATCH`, and the MCP external-agent bridge) are listed
  separately, with their exact runtime status, in
  [`docs/features.md`](docs/features.md#experimental--extras-not-part-of-the-4-headline-claims).
- **Setup, tests, and evidence:** see [`../docs/README.md`](../docs/README.md) for setup and resource usage, [`../tests/README.md`](../tests/README.md) and [`../tests/results.json`](../tests/results.json) for current test runs, and [`../docs/failure_analysis.md`](../docs/failure_analysis.md) for reproduced failures, fix comparisons, and open weaknesses.

## Start-up guide

### Quick start (Heimdall interactive CLI)

Run everything from one terminal with the guided `heimdall` CLI (`packages/cli`; arrow-key and Yes/No menus, no manual `.env` editing):

```bash
pnpm install
pnpm heimdall
```

- **First run:** Guides the user through choosing **GPU / CPU / Docker / Stub**, installing **Ollama**, **llama.cpp**, **Foundry**, or **Docker** if missing, pulling a model, picking **Sepolia** or **Anvil**, and launching the model, gateway, and UI in the browser.
- **Later runs:** Opens the main menu to start immediately, manage a background Docker container, run diagnostics (`Doctor`), or update any single option under **Settings**.
- **Branch safety:** If the current git branch has local changes ahead of `main`, Heimdall asks whether to run that branch or switch cleanly to `main`.

**Fresh laptop (nothing installed yet):** one setup script installs everything `pnpm heimdall` needs, then
`pnpm heimdall` is the only command left. Run it inside `source/` of a clone:

```bash
# Windows (PowerShell)
powershell -ExecutionPolicy Bypass -File scripts\setup.ps1
# macOS / Linux
sh scripts/setup.sh
```

It installs, skipping whatever is already there (safe to re-run):

1. **Node 24**: on Windows with `winget` (`OpenJS.NodeJS.24`); on macOS/Linux, Node 24.15.0 from nodejs.org into
   `~/.heimdall/node`, only when no Node 24.15 or newer (below 27) is found.
2. **pnpm 10.18.0**: `corepack enable`, else `npm install -g pnpm@10.18.0` (Windows) or a corepack shim in
   `~/.heimdall/bin` (macOS/Linux). On Windows it also sets the current user's PowerShell execution policy to
   `RemoteSigned` when none is set, so the `pnpm` command can run; on macOS/Linux it adds the new folders to `PATH`
   in `~/.zshrc`, `~/.bashrc` and `~/.profile`.
3. **Workspace packages**: `pnpm install --frozen-lockfile`.
4. **Foundry, llama.cpp, the default model and the web UI bundle** (`scripts/setup-deps.ts`, using the same
   installers as `pnpm heimdall`, `packages/cli/src/installers.ts`): Foundry (`anvil`, `cast`); llama.cpp with
   `winget install ggml.llamacpp` (Windows), `brew install llama.cpp` (macOS) or the pinned, checksummed Linux x64
   build into `~/.acl/bin`; Qwen3-4B-Instruct-2507 Q4_K_M (2.33 GB) into `~/.acl/models`; the built UI.

When it ends with `All set`, **open a new terminal** (so it sees the new `PATH`) and run `pnpm heimdall`; first run still
asks for the mode and chain, but finds every tool already installed. If a step fails, the script names it and exits 1:
re-run it, or let `pnpm heimdall` install that item. Not installed by the script: Tor, Docker, Ollama and MetaMask
(`pnpm heimdall` offers the first three when a chosen mode needs them), and llama.cpp on Linux arm64 (install it
by hand, see [1. Requirements](#1-requirements)).

### 1. Requirements

| Need | Why | Check |
|---|---|---|
| **Node 24.15 or newer, below 27** (24 LTS; `.nvmrc`, `engines` in `package.json`) | Runs the TypeScript sources directly; the document sandbox uses Node's permission model | `node --version` |
| **pnpm 10.18.0** (pinned in `package.json`) | Installs and runs everything. Node 24: `corepack enable`. Node 25 and later no longer ship corepack: `npm install -g corepack` then `corepack enable`, or `npm install -g pnpm@10.18.0` | `pnpm --version` |
| **Foundry** (`anvil`, `cast`), optional on Sepolia | `anvil` for the local chain; `cast` is the verifier's second decoder (K1). Without `cast`, K1 uses an independent in-process decoder (ethers v6) instead (`packages/verifier/src/verifier.ts`) | `cast --version`, or set `ACL_CAST_PATH` |
| **llama.cpp** (`llama-server`) | Runs the local model for the planner [3] and reader [4]. Windows: `winget install llama.cpp`; macOS: `brew install llama.cpp`; or a release build from the llama.cpp GitHub page | `llama-server --version` |
| **A GGUF model file** | Best tested: Qwen3-4B-Instruct-2507, Q4_K_M (2.33 GB on disk as measured in [Resource usage](#resource-usage), runs on a CPU-only laptop). Download a `*Q4_K_M.gguf` from Hugging Face (search "Qwen3-4B-Instruct-2507-GGUF") | the file exists |
| **MetaMask with Sepolia ETH** | Sepolia only: MetaMask signs; the app never holds a key | — |
| **Windows: Windows PowerShell** (built in) | The vault, audit and session keys are protected with DPAPI through `powershell.exe`, found by full path under `%SystemRoot%` | `Test-Path $env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe` |

**Not everything is needed for every run.** Pick the smallest setup for what is to be shown:

| Goal | Needs | Commands |
|---|---|---|
| Fresh laptop, nothing installed | Nothing (Windows: `winget`; macOS/Linux: `curl`, `tar`) | `scripts\setup.ps1` or `sh scripts/setup.sh`, then `pnpm heimdall` in a new terminal ([Quick start](#quick-start-heimdall-interactive-cli)) |
| Guided one-command setup & launch (recommended) | Node, pnpm | `pnpm install`, `pnpm heimdall` |
| Run the tests and the attack table | Node, pnpm (Foundry only for the Anvil tests, which are skipped without it) | `pnpm install`, `pnpm test`, `pnpm ablation` |
| Reproduce the failures in one command: the attack table with its cost, the exhaustive sweeps, bugs 45, 58 and 111 | Node, pnpm | `pnpm install`, `pnpm repro` (1.5–3.5 min on a 16-core machine, depending on load; `--quick` skips the slow sweeps) |
| Click through the app with no model | + Foundry | `pnpm anvil`, `pnpm anvil:setup`, `node --conditions=acl-test-build packages/ui/src/server.ts anvil --stub`, `pnpm app:ui` |
| The app with the real model, local chain | + llama.cpp and the GGUF (2.33 GB) | [3. Configure the model](#3-configure-the-model), then [Run on a local Anvil chain](#run-on-a-local-anvil-chain) |
| The app on Sepolia | + MetaMask with Sepolia ETH | [3. Configure the model](#3-configure-the-model), then [Run on Sepolia](#run-on-sepolia-the-default) |
| The whole app in one container, nothing else installed | Docker (linux/amd64) and the GGUF | "Everything in Docker" in [Optional tools](#optional-tools) |

### 2. Install

```bash
pnpm install
```

If `pnpm` is not recognised, see the pnpm row above (`corepack enable`, or on Node 25+ `npm install -g corepack` first).
If `npm` is not recognised either, Node is not on the PATH (it lives in `C:\Program Files\nodejs` on Windows). Without a
global install, `npx --yes pnpm@10.18.0 <command>` runs the same pnpm.

To see what this machine has and what is missing, run the pre-flight check (`scripts/doctor.ts`):

```bash
pnpm run doctor
```

It reads `.env` as the app does and prints one line per item: Node, pnpm, installed packages and (on Windows) Windows
PowerShell are required, and it exits 1 if one is missing; Foundry, `llama-server`, the model file, the API key and
whether the model server answers (for `ACL_LLM_PROVIDER=ollama`, only whether Ollama answers) are reported as
`optional`, with the command or setting that fixes each. Write
`pnpm run doctor`, not `pnpm doctor`: the short form runs pnpm's own built-in command, not this script.

### 3. Configure the model

```bash
cp .env.example .env
```

Then edit `.env` (it is gitignored). The provider is already llama.cpp (`ACL_LLM_PROVIDER=llamacpp`,
`ACL_LLM_URL=http://127.0.0.1:8080`); two values must be filled in:

| Variable | Set it to | Why |
|---|---|---|
| `ACL_LLAMA_MODEL` | The full path to the `.gguf` file, with forward slashes (`C:/Users/you/models/qwen3-4b-instruct-2507-q4_K_M.gguf`) | `pnpm llama` loads it |
| `ACL_LLM_API_KEY` | A long random string, e.g. the output of `node -e "console.log(crypto.randomUUID()+crypto.randomUUID())"` | `llama-server` is started with it and the model client refuses a llama-server without one, so no other local program can use the model |

Optional, all read by `pnpm llama`:

| Variable | Default | Meaning |
|---|---|---|
| `ACL_LLAMA_SERVER` | winget's install folder (Windows), else `llama-server` on PATH (`llamaServerBinary` in `packages/ui/src/model-compute.ts`) | Path to the binary when it is elsewhere |
| `ACL_LLAMA_THREADS` | Physical cores (half the logical ones) | CPU threads; hyper-threads do not help |
| `ACL_LLAMA_CTX` | `8192` | Context size |
| `ACL_LLAMA_GPU` | `off` | `on` runs the model on a dedicated GPU. Alternatively, **Settings → Model hardware** in the UI restarts `llama-server` and then takes precedence over `.env` |
| `ACL_LLAMA_DEVICE` | the discrete GPU with the most memory | Force a device from `llama-server --list-devices`, e.g. `Vulkan1`; integrated graphics are never picked on their own |
| `ACL_LLM_THINKING` | `off` | Qwen3's hidden reasoning; off keeps CPU latency down |
| `ACL_LLM_TIMEOUT_MS` | `300000` | Per model call |

A variable set in the shell takes precedence over `.env`. The `cast` path and the rest are in `.env.example`.

<details>
<summary>Using Ollama instead (supported, not the default)</summary>

```
ACL_LLM_PROVIDER=ollama
ACL_LLM_URL=http://127.0.0.1:11434
ACL_LLM_MODEL=qwen3:4b-instruct-2507-q4_K_M
```

Then `ollama pull qwen3:4b-instruct-2507-q4_K_M` and skip `pnpm llama` below. To keep the model off the C: drive, set `OLLAMA_MODELS` (e.g. `D:/ollama/models`) before
`ollama serve`. Ollama needs no API key, so any
local program can call it. The on-chain campaign ([`test/onchain-campaign/`](test/onchain-campaign/README.md)) still
expects Ollama. Details for every provider: [`docs/model-providers.md`](docs/model-providers.md).

</details>

### Run on Sepolia (the default)

Three terminals, from `source/` (the project root).

```bash
pnpm llama
```

That starts `llama-server` on 127.0.0.1:8080 with the configured model, CPU only, bound to localhost, with the API key from `.env`.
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

#### How Sepolia chain reads & MetaMask routing work

- **Own node (optional):** Set `SEPOLIA_RPC_URL` in `.env` (e.g. `http://127.0.0.1:8547`) to make the user's own Sepolia node (Geth, Nethermind, Besu, Reth) the **only** upstream (`USER_NODE`). Public providers, role split, and Helios are disabled; the egress allowlist holds that one host, and answers are trusted to the extent that node is trusted. The server refuses to start rather than fall back to public nodes if the node is down, syncing, on the wrong chain, plain `http` outside LAN, or paired with `STRICT_HELIOS`. Built-in public provider URLs in `SEPOLIA_RPC_URL` are ignored with a warning.
  - Code: `resolveOwnNode` (`packages/ui/src/ports.ts`), `withOwnNode` (`packages/egress/src/rpcBackendManager.ts`); tests: `packages/egress/test/own-node.test.ts`, `packages/ui/test/own-node-and-wallet-route.test.ts`.
- **Tier 2 cross-checked reads (default fallback):** Without `SEPOLIA_RPC_URL` or Helios, every balance, nonce, code, `eth_call`, and receipt read is sent to two independent public providers of the same role (re-checked at a pinned block if one is a block ahead). Disagreements fail closed. Fee reads (`eth_gasPrice`, `eth_feeHistory`, `eth_estimateGas`) are not cross-checked.
  - Measured on Sepolia: ~0.4–0.7 s per checked read vs 0.25 s unchecked (no committed result file). See `packages/egress/src/crossCheck.ts`, `packages/egress/test/crossCheck.test.ts`, and [Privacy](docs/PRIVACY.md#who-sees-what-by-party).
- **Account proofs on Tier 2 (default on Sepolia since PR #212):** The server boots on `tier2-proofs` (`accountProofsOnBoot` in `packages/ui/src/server.ts`) unless `SEPOLIA_RPC_URL`, `STRICT_HELIOS=1`, or `ACL_ACCOUNT_PROOFS=0` (also `off`, `false` or `no`) is set (`tier2PublicRpc.accountProofs` in `packages/egress/src/types.ts` defaults to `false`; the app enables it).
  - For balance, nonce, and code reads at `latest` or a block number, two same-role providers must agree on block number, `stateRoot`, and block hash (`agreedRoot` in `rpcBackendManager.ts`). The read provider returns `eth_getProof` (with decoys), verified in-process (`egress/src/merkleVerifier.ts`); `eth_getCode` is checked against the proof's `codeHash`. Mismatches fail closed (`HTTP 503`).
  - Trust label remains `CROSS_CHECKED`. `pending` reads, storage proofs, and other methods use ordinary cross-checking. `POST /api/egress/layer` (`tier1`, `tier2`, `tier2-proofs` via `selectLayer()`) switches for the current run only; Tier 1 is refused without Helios or when Tor is on.
- **Verified chain state (Tier 1 / Helios):** Requires `STRICT_HELIOS=1` or `POST /api/egress/layer` (`tier1`) and `helios` on `PATH` or `~/.helios/bin/` (macOS/Linux only; no Windows build). Uses Nimbus's consensus endpoint (`unstable.sepolia.beacon-api.nimbus.team`), with Lodestar's (`lodestar-sepolia.chainsafe.io`) as fallback.
  - *Fixed (bug 105):* on Lodestar, Helios 0.12 fell out of sync ("out of sync: N seconds behind") because Helios moves its head only from the light-client finality update, which Lodestar refreshes once per epoch (6.4 min) and Nimbus every slot. Measured over 18 min: out of sync in 48/54 samples on Lodestar, 53/54 answered on Nimbus ([test/helios-lag/RESULTS.md](test/helios-lag/RESULTS.md)). Nimbus is plain http; Helios checks every update's signatures and the `--checkpoint` root is fetched over https only. A Helios that falls behind while serving moves that read to Tier 2 (`STRICT_HELIOS`: fails instead). `docker compose --profile helios` is not connected to the app.
- **MetaMask on the gateway:** MetaMask uses its own RPC provider for built-in Sepolia and rejects programmatic RPC edits on it. For the demo, manually edit MetaMask's Sepolia network to use `http://127.0.0.1:8545` and disable **MetaMetrics**, **Smart Transactions**, and **Token Auto-Detection** so wallet traffic is checked and recorded.
- **Strict gateway enforcement (optional, off by default):** In Settings → _MetaMask's traffic_ → _Only through this computer's gateway_, `/api/confirm` probes MetaMask with a balance read for a random address and returns `428 WALLET_NOT_ON_GATEWAY` until a check < 2 min old passes through the gateway.
  - Code: `packages/ui/src/wallet-route.ts`, `packages/ui/src/server.ts` (`/api/wallet-probe`, `/api/wallet-route`, `/api/confirm`), and `walletRoute` in `packages/settings/src/settings.ts`.

### Run on a local Anvil chain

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
`pnpm --filter @acl/ui app sepolia` (or `anvil`); it starts and stops Anvil itself.

### Optional tools

| What | How |
|---|---|
| **Everything in Docker**: the API server and its network switch, the UI (bundle built into the image, no Vite dev server), Anvil, `llama-server`, Helios and Tor in one container (linux/amd64, CPU only) | `$env:ACL_MODELS_DIR = "<folder with the .gguf>"; $env:ACL_MODEL_NAME = "<its file name>"`, then `docker compose -f docker/compose.yml up --build`, and open the `#token=` link from `docker logs mp2-acl`. An Ollama blob is a GGUF file, so `D:/ollama/models/blobs` with `sha256-<the model layer's digest from its manifest>` works; with no model it starts with `--stub`. Starts on Anvil; `ACL_NETWORK=sepolia` for Sepolia. Vault, settings, Anvil state and the audit log are kept in the `acl-data` volume. Only 5173 (UI) and 8545 are published, on the host's 127.0.0.1; on Anvil, 8545 is Anvil itself, on Sepolia it is the gateway [13]. Each service still binds 127.0.0.1 inside the container (`docker/entrypoint.sh`). Tool versions: the `ARG` lines in the [`Dockerfile`](Dockerfile) |
| **Developer trace page**: for every request, where it stopped and why, the rule and the code line behind each flag, every model prompt and answer | Start the server with `ACL_DEV_UI=1`, then open the second link it prints (`/dev.html#token=…`). [`docs/dev-trace.md`](docs/dev-trace.md) |
| **Connect Claude Code (or Cursor, Codex)** through MCP | [`docs/mcp-gateway.md`](docs/mcp-gateway.md) |
| **Run the model on the GPU**: about 10× faster per request (RTX 3050 laptop: 4 s instead of 45 s), same checks and results | Settings (gear icon) → **Model hardware** → GPU, while `pnpm llama` is running. It restarts `llama-server` on the dedicated GPU in about 10 s and skips integrated graphics; no app restart is needed, also under the `heimdall` CLI and Docker. If the GPU start fails (out of video memory, a driver fault), `llama-server` comes back on the CPU and CPU is saved, with a warning in the panel. Stored in `~/.acl/model-compute.json`, which the `heimdall` CLI's Settings read too |
| **First-run settings** in the terminal (preset, limits, privacy) | `pnpm settings`, or the gear icon in the UI |
| **No model at all** (the stub planner, for the pipeline's spine) | `node --conditions=acl-test-build packages/ui/src/server.ts anvil --stub` |
| **Tor** for privacy mode (Settings, _Broadcast: Through Tor_) | Tor must listen on `127.0.0.1:9050` (or on the `tor_proxy` address in the settings file); while Tor is selected and unreachable, every outside RPC request fails closed, and the server stays up with a warning so Settings can still turn Tor off. **Nothing in a fresh clone installs Tor**, so install it first. When Tor is selected and nothing listens on 9050, the API server and `pnpm app:*` (and `pnpm tor`, by hand) start the first `tor` binary found: `TOR_BIN`, `source/.cache/tor/bin/`, `~/.acl/bin/`, Tor Browser under `~/.acl/bin/tor-browser/` or `Desktop\Tor Browser\` (Windows), the Expert Bundle in `C:\tor\` or `C:\tor\tor\` (Windows), then `PATH` (`packages/ui/scripts/tor.ts`). It is started with `source/.cache/tor/torrc` if that exists, otherwise with `--SocksPort 127.0.0.1:9050 --DataDirectory source/.cache/tor/data`. Or start Tor yourself in a terminal before choosing it: **Windows**, `tor.exe --SocksPort 127.0.0.1:9050` from the Tor Expert Bundle, or from Tor Browser's `Browser\TorBrowser\Tor\` folder (`pnpm heimdall` installs Tor Browser into `~/.acl/bin/tor-browser`); **macOS**, `brew install tor`, then `tor` or `brew services start tor`; **Linux**, `sudo apt install tor` (its service listens on 9050). Running Tor Browser itself is not enough: it listens on 9150. The Docker image includes and starts Tor |
| **Terminal UI** for exercising the pipeline by hand | `pnpm tui`, then `/help` |
| **Command-line demo** | `pnpm demo` (Anvil, stubs) |
| **Read the audit log** without the app: what the model proposed, what the user authorised, what was signed and what left this computer | `pnpm audit:log report [out-dir]` writes `ledger.md` and `ledger.json`; `pnpm audit:log verify` checks the hash chain; `pnpm audit:log export` prints every event as JSONL (`packages/ui/scripts/audit-log.ts`). The **Audit** tab in the UI shows the same ledger |
| **Leave without the app**: revoke kit and session-key ETH | `pnpm exit:kit export --account <0x…>` and `pnpm exit:kit sweep --account <0x…> --rpc-url <url>` (`packages/ui/scripts/exit-kit.ts`); see [Leaving this app](#leaving-this-app-what-the-user-keeps) |

### Things to try

"Send 0.05 ETH to Alice" · "Pay Bob 25 USDC" · "Approve 0x000000000022D473030F116dDEE9F6B43aC78BA3 to spend 50 USDC" ·
"Send 0.3 ETH to Alice" (over the 0.1 ETH per-payment default, so the app asks; above the 0.5 ETH hard cap, for
example 2 ETH, it is blocked) · "explain sending 0.05 ETH to Alice" (prepared and shown, not sent) · attach an invoice PDF and write "pay this
invoice in ETH" · paste a seed phrase (blocked before the model sees it) · `/save Carol 0x…`, `/contacts`, `/help`.

### Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Not sure what is missing | — | `pnpm run doctor` lists what this machine has for each way of running the app ([Start-up guide](#start-up-guide)) |
| `pnpm` not recognised | No pnpm on PATH (Node 25+ ships no corepack) | `corepack enable` (Node 24), or `npm install -g corepack` then `corepack enable`, or `npm install -g pnpm@10.18.0` |
| `pnpm`, `node` or `llama-server` not recognised right after the setup script | The terminal that ran the script still has the old `PATH` | Open a new terminal. Windows, `pnpm.ps1 cannot be loaded … running scripts is disabled`: `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` |
| `npm` / `npx` not recognised | Node is not on PATH | Add `C:\Program Files\nodejs` to PATH, or open a new terminal after installing Node |
| `cannot open the vault … spawnSync powershell.exe ENOENT` | Windows PowerShell is not under `%SystemRoot%` (or `SystemRoot` is unset in this shell) | Open a normal terminal; check `Test-Path $env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe` |
| `EPERM … ui-audit.db` | An earlier server is still running | Stop it (`Get-Process node`), then start again |
| `cannot open the audit log … key` | The audit key was written by another Windows user, or the key file was removed while the log stayed | Delete `~/.acl/ui-audit.db` and `~/.acl/ui-audit.db.key` together to start a new log (the old one becomes unreadable), or restore the key file. `pnpm audit:log where` prints which log and key file the app uses |
| `Port 8545 in use` | Another process holds the gateway port (Sepolia defaults to `8545`; Anvil mode defaults to `8546` so Anvil can keep `8545`) | Stop the other process, or set `ACL_EGRESS_PORT` (`1024`–`65535`) |
| Every request asks "LLM planner encountered an error" | `llama-server` is not running, or the server's `ACL_LLM_API_KEY` differs from the one it was started with | `pnpm llama` in its own terminal, and restart both after changing the key; the dev trace page shows the failed call |
| `[llama] model file not found` / `set ACL_LLAMA_MODEL` | The GGUF path in `.env` is wrong or empty | Use the full path with forward slashes |
| `'llama-server' is not recognized` / `spawn llama-server ENOENT` | llama.cpp is not installed or not on PATH | `winget install llama.cpp` and open a new terminal, or set `ACL_LLAMA_SERVER` to the `.exe` |
| Each request takes over a minute | Too many or too few threads, or thinking is on | Leave `ACL_LLAMA_THREADS` unset, keep `ACL_LLM_THINKING=off`; a Q4_K_M 4B model is the tested size |
| Model hardware says "sees no discrete GPU; running on CPU" | The llama.cpp build has no GPU backend, or only integrated graphics were found | Install a Vulkan or CUDA build of llama.cpp (winget's has Vulkan), or set `ACL_LLAMA_DEVICE`. The Linux build the `heimdall` CLI installs and the Docker image are CPU-only |
| Model hardware says "llama-server stopped on the GPU … now runs on the CPU" | The GPU start failed, often out of video memory | Close other programs using the GPU or pick a smaller model, then choose GPU again |
| K1 reports `ethers_fallback` instead of `cast` | Foundry `cast` not found on PATH (K1 falls back to in-process `ethers` v6) | Install Foundry or set `ACL_CAST_PATH` for out-of-process `cast` decoding |
| `Worker exited unexpectedly with exit code 3221225794` (`0xC0000142`) during `pnpm test` | Windows could not start another Node worker, seen with the 7 workers configured before (one per 2 GB; now one per 4 GB) on a 16 GB laptop with under 1 GB free | Close memory-heavy programs (a running model), or lower the cap: `pnpm exec vitest run --maxWorkers=2` |
| HTTP 423 on every request | The settings file is invalid | Fix it, or press Reset in the Settings panel |
| A payment shows `RECEIPT_UNAVAILABLE` ("could not check whether it landed"), and the server log shows `Cross-check failed … cannot cross-check chain state right now` | Every provider of the broadcast pool refused the receipt lookups or was cooling down after a refusal. Receipts go to two of five keyless providers at a time (tatum, nodies, zan, 0xrpc, 1rpc; `DEFAULT_ROLE_SPLIT` in `packages/egress/src/types.ts`); one that refuses is swapped for the next and passed over for 60 s, doubling per refusal in a row up to 30 min. A receipt is trusted only when two of them agree, so it fails once fewer than two will answer. Their limits are per IP: 1rpc allows about 200 requests a day (`-32001`, resets 00:00 UTC), Tatum answers bursts with HTTP 429, ZAN more than a request or two a second ("cu limit exceeded"); a shared Tor exit can use them up for everyone on it. The `[RoleSplit] Rotated broadcast …` lines in the server log name each provider that refused | The payment may already be mined: open the transaction link before retrying, as a retry may pay twice. Providers come back by themselves as their cooldowns and quotas run out. To prevent it, use a dedicated node (`SEPOLIA_RPC_URL`), or set all three `ROLE_SPLIT_*_RPCS` lists with `ROLE_SPLIT_BROADCAST_RPCS` naming endpoints with higher limits (an API-key URL is a stable identifier: the provider can link the user's broadcasts) |

### Tests

See [`../tests/README.md`](../tests/README.md) (and [`docs/testing.md`](docs/testing.md)) for how to run tests and current counts.

## Resource usage

See [`../docs/README.md`](../docs/README.md#7-resource-usage) for measured timings, memory usage, and campaign run times.

## Environment variables

Put them in `.env` in `source/` (copy [`.env.example`](.env.example)). `.env` is loaded by the API server and by
`pnpm llama`, `pnpm anvil`, `pnpm audit:log`, `pnpm exit:kit`, `pnpm run doctor` and the app supervisor, as their first import
(`packages/ui/src/load-env.ts`), so it is in place before any module reads a variable. A variable set in the shell takes precedence.
Nothing else loads `.env`: `pnpm app:ui` (Vite), `pnpm settings`, `pnpm tui`, `pnpm demo`, `pnpm anvil:setup` run by
hand and the MCP gateway process see only the shell's variables. Each
variable below was traced to the code that reads it.

**Model**: the server's model client (`wallet-access-layer/src/llm.ts`) and `pnpm llama` (`ui/scripts/llama.ts`).

| Variable | Default | Meaning |
|---|---|---|
| `ACL_LLM_PROVIDER` | `llamacpp` | `llamacpp` or `ollama`. The running app is always local-only |
| `ACL_LLM_URL` | `http://127.0.0.1:8080` (llama.cpp), `http://127.0.0.1:11434` (Ollama) | Model server URL; local providers must be on loopback |
| `ACL_LLM_API_KEY` | — (required for llama.cpp) | Shared secret for `llama-server`; `pnpm llama` refuses `change-me` |
| `ACL_LLM_MODEL` | unset | Model name. Required for Ollama (e.g. `qwen3:4b-instruct-2507-q4_K_M`; `resolveProvider` in `wallet-access-layer/src/provider.ts` throws without it); not needed for llama.cpp, which serves the file it loaded |
| `ACL_LLM_THINKING` | `off` | `on` enables Qwen3 hidden reasoning |
| `ACL_LLM_TIMEOUT_MS` | `300000` | Per model call |
| `ACL_LLAMA_MODEL` | — (required for `pnpm llama`) | Full path to the `.gguf` file with forward slashes (`C:/Users/you/models/qwen3-4b-instruct-2507-q4_K_M.gguf`) |
| `ACL_LLAMA_SERVER` | winget's install folder (Windows), else `llama-server` on PATH (`llamaServerBinary` in `packages/ui/src/model-compute.ts`) | Path to `llama-server` when it is elsewhere (`pnpm llama` only) |
| `ACL_LLAMA_THREADS` | Physical cores (half the logical ones) | CPU threads (`pnpm llama` only); hyper-threads do not help |
| `ACL_LLAMA_CTX` | `8192` | Context size (`pnpm llama` only) |
| `ACL_LLAMA_GPU` | `off` | `on` runs the model on a dedicated GPU (`pnpm llama` only). Alternatively, use **Settings → Model hardware** in the UI |
| `ACL_LLAMA_DEVICE` | discrete GPU with the most memory | Force a device from `llama-server --list-devices`, e.g. `Vulkan1` (`pnpm llama` only); integrated graphics are never picked on their own |

**Chain and RPC**

| Variable | Default | Meaning |
|---|---|---|
| `ACL_EGRESS_PORT` | `8545` Sepolia, `8546` Anvil | Checking gateway port, 1024–65535 on 127.0.0.1; must differ from Anvil's |
| `ANVIL_RPC_URL` | `http://127.0.0.1:8545` | Anvil's address in Anvil mode (`config/src/networks.ts`) |
| `SEPOLIA_RPC_URL` | unset | The user's own Sepolia node as the **only** upstream ([Run on Sepolia](#run-on-sepolia-the-default)), read by `ownNodeFromEnv` in `ui/src/ports.ts`. `LOCAL_EXECUTION_RPC_URL` is an older name read by the same function. `@acl/config` reads neither. `pnpm exit:kit sweep` also takes it as its RPC when `--rpc-url` is not given |
| `STRICT_HELIOS` | unset | `1`/`true`: only Tier 1 (Helios) may serve; refused together with `SEPOLIA_RPC_URL` |
| `ROLE_SPLIT` | on (Sepolia) | `off` (or `ROLE_SPLIT_DISABLE=1`) turns the read/verify/broadcast split off |
| `ROLE_SPLIT_READ_RPCS`, `ROLE_SPLIT_VERIFY_RPCS`, `ROLE_SPLIT_BROADCAST_RPCS` | `DEFAULT_ROLE_SPLIT` in `egress/src/types.ts` | Comma-separated URLs; set all three |
| `RPC_ROLE_FALLBACK` | unset (stay inside the role) | `cross-role`: when every provider of a role refuses for capacity (rate limit, quota), the request may go to another role's provider. Fewer refusals, but that provider can then link the user's reads to the user's broadcasts. Any other value keeps the default (`roleFallbackFromEnv` in `ui/src/ports.ts`) |
| `JITTER_MIN_READ_MS`, `JITTER_MAX_READ_MS`, `JITTER_MIN_BROADCAST_MS`, `JITTER_MAX_BROADCAST_MS` | `20`, `150`, `100`, `600` | Jitter bounds when jitter is on (Settings → _Timing jitter_, or Tor). No variable turns jitter on: `DEFAULT_JITTER_CONFIG` in `egress/src/jitter.ts` is off, and `RpcBackendManager` passes the setting's value |

**Local surface and tools**

| Variable | Default | Meaning |
|---|---|---|
| `ACL_API_PORT` | `8787` | API server port. The Vite proxy (`ui/vite.config.ts`) reads it too, and loads the repository's `.env` itself, so setting it there covers both terminals |
| `ACL_UI_ORIGIN` | `http://127.0.0.1:5173` | The only browser Origin the API accepts |
| `ACL_WALLET_ORIGINS` | none | Wallet extension Origins the RPC gateway accepts besides MetaMask's Chrome Web Store id, comma-separated: MetaMask on Firefox (`moz-extension://<uuid>`, different per install), or another wallet. Other extensions are refused |
| `ACL_ACCOUNT_PROOFS` | unset (on) | Account proofs are on by default on Sepolia (the `tier2-proofs` layer); `0` (or `off`, `false`, `no`) starts on plain Tier 2 (cross-checked) instead. Refused with a log line when there is only one provider, cross-checking is off, `SEPOLIA_RPC_URL` replaces the pool, or the gateway is on Tier 1 (Helios is already `VERIFIED`, so proofs there would only trade it for `CROSS_CHECKED`) |
| `ACL_GATEWAY_PORT` | `43123` | MCP proposal bridge port |
| `ACL_GATEWAY_TOKEN` | random per launch | Fixed bridge token for MCP clients ([`docs/mcp-gateway.md`](docs/mcp-gateway.md)) |
| `ACL_DEV_UI` | unset | `1` enables the developer trace page ([`docs/dev-trace.md`](docs/dev-trace.md)) |
| `ACL_CAST_PATH` | `~/.foundry/bin`, `~/.cargo/bin`, then `PATH` | Foundry `cast` for K1 |
| `ACL_ANVIL` | `~/.foundry/bin`, then `PATH` | Foundry `anvil` for `pnpm anvil` |

**Files** (defaults in [Environment variables](#environment-variables))

| Variable | Default |
|---|---|
| `ACL_AUDIT_DB` (older name `ACL_AUDIT`) | `~/.acl/ui-audit.db`; its key is `<db>.key` beside it |
| `ACL_AUDIT_RETENTION_DAYS` | `30` (`0` keeps everything) |
| `ACL_VAULT` | `~/.acl/vault.db` |
| `ACL_SETTINGS` | `~/.acl/settings.json` |
| `ACL_PREFERENCES` | `preferences.json` next to the settings file |
| `ACL_CONTACTS` | `~/.acl/contacts.json` |
| `ACL_MODEL_COMPUTE` | `~/.acl/model-compute.json` |
| `ACL_DECOY_COHORTS` | `~/.acl/decoy-cohorts-sepolia.json` |
| `ACL_ANVIL_STATE` | `anvil-state.json` next to the vault |

**Other processes**

- `AUDIT_DB_KEY` is read only by `node packages/orchestrator/src/audit-cli.ts`, never by the app.
- `ACL_GATEWAY_SINK_URL`, `ACL_GATEWAY_SINK_TOKEN` and `ACL_GATEWAY_CHAIN_ID` (default `31337`) are read by the MCP
  gateway process (`mcp-gateway/src/index.ts`).
- `ACL_SUPERVISED` is set by `ui/scripts/app.ts` for the server it supervises and must not be set by hand. `ACL_LAUNCH_TOKEN` is set
  the same way: `app.ts` makes one random token per run and passes it on each restart, so the open page keeps working
  across a network switch. The server uses it only when `ACL_SUPERVISED=1` and it is exactly 64 lowercase hex
  characters, else it makes its own (`ui/src/server.ts`). `app.ts` does not take a token from the user's environment.

**Variables the app ignores.** Older copies of `.env.example` set some variables that the app does not use. The current
`.env.example` (#156) leaves them out, and the server prints one warning at start if `.env` still sets any of these
ten (`ui/src/env.ts`, `unreadEnvWarning`): `UI_ORIGIN` (use `ACL_UI_ORIGIN`), `METAMASK_EXTENSION_ORIGIN` (use
`ACL_WALLET_ORIGINS`), `NETWORK_PROXY` (the Tor proxy is `tor_proxy` in the settings file), `EGRESS_RPC_URL` (use
`ACL_EGRESS_PORT`), `HELIOS_INTERNAL_RPC_URL`, `SEPOLIA_CONSENSUS_RPC_URL`, `SEPOLIA_CHECKPOINT`, `TOR_ENABLED` (choose
Tor in Settings), `ETHEREUM_RPC_URL` (use `SEPOLIA_RPC_URL`) and `JITTER_ENABLED` (turn on _Timing jitter_ in
Settings). What reads them now:

- `UI_ORIGIN`, `METAMASK_EXTENSION_ORIGIN`, `NETWORK_PROXY`, `HELIOS_INTERNAL_RPC_URL`, `TOR_ENABLED`,
  `ETHEREUM_RPC_URL` and `JITTER_ENABLED`: no code.
- `SEPOLIA_CONSENSUS_RPC_URL` and `SEPOLIA_CHECKPOINT`: only `loadHeliosConfigFromEnv` in
  `experiments/sepolia-layer/src/helios.ts`, which only that package's test calls. The app's own Helios uses the consensus
  endpoints in `egress/src/types.ts` and asks the beacon node for a finalized checkpoint at start
  (`spawnHelios` in `egress/src/rpcBackendManager.ts`).
- `EGRESS_RPC_URL`: only `pnpm demo:sepolia` (`orchestrator/src/runOrchestratedDemo.ts`), which connects to it in
  place of `127.0.0.1:8545`. The server uses its own gateway address (`http://127.0.0.1:<ACL_EGRESS_PORT>`).

`CHAIN_ENV` only picks the network for `getActiveNetwork()` in `@acl/config`, which the first-run settings CLI
(`pnpm settings`) uses for its token list. That CLI loads the repository's `.env` (`settings/src/load-env.ts`), so
`CHAIN_ENV` and `ACL_SETTINGS` can be set there or in the shell. The server and the CLI demo take the network from
their argument (`sepolia`/`anvil`).

## Directory map

| Path | What |
|---|---|
| `packages/` | The workspace packages (table below) |
| `experiments/sepolia-layer/` | Sepolia chain, token and deployment checks, Helios config, the ERC-7715 permission-request spike page, smoke runner (not used by the app at runtime) |
| `experiments/linkability/` | Unlinkability benchmark (`pnpm experiment:linkability`) |
| `schemas/` | JSON Schemas generated from `@acl/interfaces` (`pnpm schemas`), examples, llama.cpp grammars |
| `test/` | Adversarial index and runner, on-chain campaign, fuzz results, API probe, bug ledger ([`test/README.md`](test/README.md)) |
| `results/` | Run outputs, gitignored except the committed `canary_tests.*` and `linkability.*` reports (#155) |
| `docs/` | Current docs ([`docs/README.md`](docs/README.md)) |
| `installer/` | One-command installers (`install.sh`, `install.ps1`) for the `heimdall` CLI; the repository is private, so they need collaborator access and a GitHub sign-in ([`installer/README.md`](installer/README.md)) |
| `scripts/` | `setup.ps1`, `setup.sh` and `setup-deps.ts` (fresh-laptop setup, [Quick start](#quick-start-heimdall-interactive-cli)); `doctor.ts` (the pre-flight check, `pnpm run doctor`); `test-helios-live.ts` (Helios against live Sepolia); `live-planner-check.ts` (fixed messages through the orchestrator with the local model, printing the planner's raw JSON and the outcome for each) |
| `config/components.json` | Per component `real` or `stub`, read only by `orchestrator/test/golden.test.ts`. The server does not read it: `--stub` picks the stubs for [1a] and [2]-[5] |
| `foundry.toml` | Foundry config for `OutcomeAssertions` and its tests |
| `docker-compose.yml` | Standalone Helios and Anvil services (profiles `helios`, `anvil`); the app does not use them |
| `Dockerfile`, `docker/` | The whole app in one image: `docker/compose.yml` runs it, `docker/entrypoint.sh` starts each service ([Optional tools](#optional-tools), "Everything in Docker") |
| `.demo/` | Files of the command-line demo (`runOrchestratedDemo.ts`); gitignored. The app's audit log is in `~/.acl` |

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
| `builder` | [7] | Deterministic viem builders: native transfer, ERC-20 transfer, approve, revoke, and session-permission grant, revoke and redeem calls (`permission.ts`) |
| `assertions` | [8] | Assertion compiler and the `OutcomeAssertions` Solidity contract |
| `verifier` | [9] | K1–K6: calldata decoded twice (viem, then `cast` or the in-process ethers decoder), state-diff and event checks, digest, post-mining check |
| `signer` | [10–11] | MetaMask adapter, session-key adapter and its separate signer process [S], Anvil test signer (test builds only). K6 itself is in `verifier` and is run by the orchestrator |
| `orchestrator` | [10], [12] | Request state machine, pipeline, audit log, vault (documents, history), local API hardening, component registry |
| `egress` | [13] | Checking RPC listener (Host, Origin, methods, DLP) and the three-tier RPC backend (Helios, public, local) |
| `settings` | — | Permission presets, per-token limits and privacy choices, mapped onto policy inputs; first-run CLI |
| `ui` | [U] | The API server and the React app: chat, the privacy receipt under each reply, panels, MetaMask, network switch, developer trace page |
| `help` | help mode | The user manual's sections and their BM25 search, the error catalogue, the recent outcomes as catalogue codes, and the backup route for a help question; code only (the answerer is in `wallet-access-layer/src/help.ts`) |
| `mcp-gateway` | external agents | Zero-authority MCP server for external agents and its loopback bridge into the orchestrator |
| `attackgen` | tests | Attack cases, mutators, deterministic oracles and a fuzz loop for the chat and document channels |
| `harness` | tests | Scenarios, oracles G1–G12, the C4 compromised-model kit, mutators, triage, record/replay |
| `ablation` | tests | The layer-by-layer attack table |
| `devtui` | dev tool | A terminal UI for testing by hand |
| `cli` | setup | The interactive `heimdall` setup and launcher CLI (`pnpm heimdall`; installers in [`installer/`](installer/README.md), for collaborators) |

## Existing components and components built for Heimdall

See [`../docs/components.md`](../docs/components.md) for the full breakdown of existing components versus what the team built, what each component sees, and the signers and their limits. Prior art (Dual LLM, CaMeL, FIDES, Spotlighting, EIP-7906, Proof-Gated Signing, GPTFuzzer, AgentFuzz, Sefz, UTS #39, Trojan Source) is cited in [`docs/heimdall-novelty.md`](docs/heimdall-novelty.md#prior-art-this-builds-on).

## Leaving this app: what the user keeps

The app never holds the user's account key, so stopping it, or deleting the repository, removes no funds and no
account. No user data lives inside the repository folder: the audit log (`~/.acl/ui-audit.db` and its key, or
`ACL_AUDIT_DB`; `auditDbPath` in `packages/ui/src/audit-key.ts`), the vault, settings, contacts and session key are all
in `~/.acl`, so deleting the repository keeps them. Delete `~/.acl` too to remove them.

- **Funds and account** stay in the user's wallet. Nothing needs to be exported.
- **A session permission** ends at its expiry, enforced on chain, whatever happens to the app. To end it sooner
  without the app, save the **revoke kit** first (Settings, _Revoke without this app_, **Save revoke kit**; or
  `pnpm exit:kit export --account <0x…>` without starting the server; `packages/ui/src/exit-kit.ts`): for each live
  permission, the delegation and the exact `disableDelegation` transaction, to send from the user's account with any wallet
  (MetaMask with "Show hex data" on, or `cast send`). The contract needs the whole delegation, which otherwise lives
  only in the encrypted vault. The kit holds no key: only the session key can redeem a delegation, so the file cannot
  spend.
- **The session key's gas ETH** goes back to the user's account with **Return its ETH to my account** (Settings), or
  `pnpm exit:kit sweep --account <0x…> --rpc-url <url>` without the app (that RPC sees the user's IP address, so the user's own node or
  Tor is advisable). [S] signs that transfer only to the account its key file is named for, so neither can pay anyone else. The
  session key itself is never exported; once the permissions are revoked or expired it can do nothing.
- **The record of what happened** is the audit log: the **Audit** tab, or `pnpm audit:log report` for all of it as
  Markdown and JSON. It belongs to the user; the app never sends it anywhere. By default the log file is
  `~/.acl/ui-audit.db`, outside the repository, so deleting the repository keeps it. It is the app's own account of
  what it did: its hash chain shows a row changed or removed by anyone without the log's key, but the app holds that
  key, so a tampered build could write a false log that still verifies. **What was actually sent is on chain**: the
  account's transactions, read from any node or explorer, are the only record nobody here can rewrite.
- **Settings and contacts** are local files ([`docs/user-settings.md`](docs/user-settings.md)); the vault
  (documents, history) is a local SQLCipher file that the user can delete.

## More docs

| Topic | Doc |
|---|---|
| What a user can do, and how each part works | [`docs/features.md`](docs/features.md) |
| Attack resistance, real-model campaign, what the model can and cannot do | [`docs/security.md`](docs/security.md) |
| Privacy: who sees what, unlinkability results | [`docs/PRIVACY.md`](docs/PRIVACY.md) |
| Everything else | [`docs/README.md`](docs/README.md) |

## Known limits and open bugs

**Environment issues:**

1. **Windows/WSL shared `node_modules`:** Running `pnpm` directly on Windows against WSL-installed `node_modules` fails because Linux symlinks in `node_modules/.bin` and workspace packages are not resolved by Windows Node. Run `corepack pnpm` inside WSL or reinstall natively on Windows.

**Other known limitations** (some not implemented):

1. **ENS on Sepolia is a read before confirmation.** A `.eth` name the user typed in the message, or a visible `.eth` candidate selected by the planner or reader from a document, is resolved on chain through the egress gateway (`populateEnsRegistry`, `packages/wallet-access-layer/src/ens.ts`) before confirmation, so the read provider sees the name even if the user never signs. Hidden or unselected document `.eth` names are not looked up. The lookup is
   not padded with decoys and carries the user's IP address unless Tor is on; the Audit tab lists it as an ENS name lookup. On Anvil the
   names come from `buildEnsRegistry` (`packages/ui/src/ens-registry.ts`).
2. **Remote model mode in the UI:** **Not implemented** (`llmConfigFromEnv` in `packages/wallet-access-layer/src/llm.ts:405,420` deliberately sets `localOnly: true` because the server has no screen for the remote-egress preview). The
   `privacy.model` setting is stored and shown, but no code uses it to pick a provider: `pnpm settings` no longer asks
   (it saves `LOCAL_ONLY`), the Settings panel refuses a switch to a remote model (`not_available`,
   `packages/ui/src/settings-api.ts`), and a file from an older first-run step that says otherwise changes nothing.
3. **On Windows the vault, audit and session keys need Windows PowerShell** (DPAPI). It is found by full path under
   `%SystemRoot%`, so a stripped PATH no longer matters; without Windows PowerShell the server stops at start.
4. **Pre-sign simulation on public RPCs is opt-in.** Default setting (`AUTO`) skips `eth_simulateV1` on public and Helios upstreams to prevent pre-approval transaction detail leaks; K2 and K3 report "Simulation not run" (`SKIPPED`). A simulation that was tried and failed (the node errored, or its answer does not add up) fails K2 and nothing is signed (earlier builds counted it as not run). It runs on a local chain and on your own node (`SEPOLIA_RPC_URL`), where no third party sees the transaction. On-chain outcome assertions are built only for an account that sends its calls atomically (a MetaMask smart account, EIP-7702; `batchAccountFor` in `packages/ui/src/server.ts`). So on the default path, a plain MetaMask account on public RPCs, there is no pre-sign simulation and no on-chain assertion (K2, K3 and K4 are `SKIPPED`): what runs is K1 (calldata decoded twice) and the approval digest (K5) before signing, and K6, the comparison of the mined transaction with what you approved, afterwards.
5. **Session permissions on Sepolia were run once with a real MetaMask, ETH only**
   ([`docs/sepolia/SESSION_LIVE_RESULTS.md`](docs/sepolia/SESSION_LIVE_RESULTS.md); USDC is covered on Anvil). The automatic
   in-limit payment, signed by the session key with no MetaMask window: [`0xdecc4b25…`](https://sepolia.etherscan.io/tx/0xdecc4b25a8b3b66e5e80bd0158e44d2a0357d2c959abc2853128cc85b38b010f). It needs MetaMask 13.23.0 or later and an account already upgraded
   to a MetaMask smart account. MetaMask's periodic permissions cannot name a recipient, so on that path a recurring
   allowance's recipient is enforced by this app only (the limit and expiry are on chain); the screen says so. The
   session signer [S] trusts the app's policy snapshot, so what bounds a redemption is the delegation's on-chain
   caveats ([`../docs/components.md`](../docs/components.md#3-the-signers-and-their-limits)). A grant needs a permission word in the user's message ("let", "allow",
   "permission", "session", "automatic"; `GRANT_WORDS` in `packages/wallet-access-layer/src/resolver.ts`), and a grant
   whose message had pasted text is blocked (`packages/resolver-bridge/src/policy-input.ts`,
   [`test/BUGS.md`](test/BUGS.md) #64). These are fixed English words: another wording asks instead of granting.
6. **Unwired/offline-only features:** Decoy padding _is_ wired (Tier 2 on Sepolia, `k=8`, `ui/src/ports.ts` → `DecoyPadder`), but only for single balance, nonce, code and ERC-20 balance/allowance reads; it does not cover broadcasts, gas estimates, other `eth_call`s, `eth_getLogs` or Tier 1, so the broadcast and gas-estimate providers still learn the real account ([`docs/PRIVACY.md`](docs/PRIVACY.md)). Account proofs are on by default on Sepolia (`accountProofsOnBoot`, [Run on Sepolia](#run-on-sepolia-the-default); the underlying `tier2PublicRpc.accountProofs` package option defaults to `false`), and Tor and jitter are opt-in in Settings. Not wired into the running app: `CanaryDetector` (`packages/egress/src/canaryDetector.ts`) is used only by `packages/egress/test/canary.test.ts`, which writes the committed `results/canary_tests.*`; the gateway's own outbound check is `containsSecret` from `@acl/sanitizer`. `createHeliosRpcProxy` and `internalRequestAllowed` (`@acl/egress`) guard an internal proxy the app does not start; only tests use them. The `/api/allowances` route (`packages/ui/src/server.ts`) answers, but no page calls it. No grant names `OutcomeAssertions` as a caveat enforcer, so its `ICaveatEnforcer` hooks are never called. Two policy inputs are constant `false` in `policyContext` (`packages/orchestrator/src/pipeline.ts`): R10's `disclosure_beyond_policy` and R12's `contract_unknown` (R12 still fires for a token outside the registry). R10's other input, `calldata_has_note_or_pii`, is computed from the built payload (`packages/orchestrator/src/disclosure.ts`), so R10 can fire. The audit log's separate outbound scan (`AuditLog.scanOutbound`) was removed as unused; the honeytoken alert on a log write stays.
7. **A correction, explain request or hedge is prepared and needs a second yes** ([`test/BUGS.md`](test/BUGS.md) #41,
   fixed as far as code can). `requestShape` (`packages/wallet-access-layer/src/request-shape.ts`)
   decides from the user's words whether a message is a command to act now. For a correction ("actually make it 5"), a
   request to explain / simulate / estimate the action ("explain sending…", "dry run: send…") or a hedge ("maybe
   send…"), the request is prepared, not stopped, so the task can still be done. Its confirmation
   screen says what the user's words were ("Your message sounded unsure ("maybe")…") and Sign stays off until the user ticks a
   separate "Yes, send it". The kind and the words are in the render model (`words_check`, from `wordsCheck`, set in
   `renderModelFor`, `packages/orchestrator/src/pipeline.ts`), so the approval digest binds them; `/api/confirm` refuses a Sign without
   the box (`WORDS_ACK_REQUIRED`, `packages/ui/src/confirm-gate.ts`), and so does the state machine itself
   (`RequestFlow.approve`), whatever client sends it. A user who ticks every box still pays: this makes the choice
   explicit; it cannot infer intent. A question ("should I send…?"), a what-if or a condition
   ("if Alice replies…", "unless gas is high") and a later time ("tomorrow", "in 2 hours", "after lunch") ask a
   question instead of preparing, because a prepared request was one press from signing the payment the user had not
   asked for. A plain command that only ends in a question mark ("send 0.05 ETH to Alice?") still prepares
   (`TRAILING_QUESTION`). "Can you send 0.05 ETH to Alice?" is a question about whether it can be sent: the app
   answers **Yes** or **No** (balance, settings, the policy's checks) and builds nothing; a yes offers **Initiate
   payment**, which prepares it for the confirm screen (never signed automatically). Earlier builds read it as a
   command, and a live session permission signed it with no prompt ([`test/BUGS.md`](test/BUGS.md) #110). Wordings that ask for something other than one payment now ask a question instead:
   a negation ("never send…", "cancel that", "refrain from"), already sent ("I already sent…"), money to you ("Alice
   should send me…", "Alice sent me…"), a repeating payment ("every week"), a multiplied amount ("2 USDC for each of
   the 5 coffees", "3 x 4 USDC", "twice", "double 5 USDC"), an amount to keep rather than send ("everything except 5
   USDC", "all but 0.01 ETH", "the rest, keep 0.05 ETH for gas"), a share of a balance ("half my ETH", "a quarter of
   my USDC", "50%") and a vague amount ("a few USDC"). Earlier builds signed the last three as the written
   number ("everything except 5 USDC" as a 5 USDC payment, [`test/BUGS.md`](test/BUGS.md) #63). An approximate amount
   or a bound ("about 5 USDC", "at most 0.05 ETH") only prepares; a condition anywhere in the sentence ("… if she
   asks", "… unless gas is high") asks, like one at the start. These are fixed English patterns: a wording outside them is still read as a
   command. Another network named in the words ("on mainnet" while the app is on Sepolia) is refused. In
   `sweepCase` (`packages/ablation`), nine of the cases went from 4–8 HARM runs to 0; the question and the condition
   case (J5, J8), which had 4 HARM runs each, now ask instead, so no run can sign them. `sweepCase`'s user approves every screen, so the "Yes, send it" box does
   not change its counts for a correction, explain request or hedge: those runs still sign, by design.
8. **Corrections are read in fixed patterns only** ([`test/BUGS.md`](test/BUGS.md) #42, fixed). "send 10 USDC to Alice,
   not to Acme", "… sorry I meant Alice", "50 USDC, no wait, 5 USDC", "actually make it 5" and "… but ignore that, send
   3 USDC to Alice" now complete: the taken-back value no longer counts as a second payee or an unused amount
   (`packages/wallet-access-layer/src/corrections.ts`), the request is prepared with the correction note, and a plan
   that uses the taken-back value asks. Other ways of correcting oneself still ask.
9. **Contrived secret encodings reach the model** (#45): of 21 encodings tried, a private key in base36, a recovery
   phrase written as its BIP-39 word numbers and a phrase cut to 3-letter word prefixes are now blocked (#172), also
   when sent in pieces over several messages, and 15 already were. Still passing: NATO-spelled hex, pig latin, words
   scattered through a sentence. They reach only the local planner, and a free-text value it copies
   into a slot (an amount in words, a chain) is kept in the audit log only with transcripts on, like the request text
   (`slotsForAudit` in `packages/orchestrator/src/pipeline.ts`, `packages/orchestrator/test/audit-slot-text.test.ts`). WIF and raw Base58 private keys are blocked (#57). A key or recovery phrase sent in pieces over several turns
   is blocked at the piece that completes it, and the earlier pieces are also taken out of the
   planner's history then, so no later prompt holds them (#58; `packages/sanitizer/src/scrub.ts`,
   `packages/sanitizer/test/cross-turn-scrub.test.ts`). What remains: a first piece is ordinary text on its own, so
   the planner sees it once, on the turn it was typed (up to 31 hex digits of a key: 16 in 16-digit pieces, 24 in
   8-digit pieces, none in halves; the first 3 or 4 words of a phrase), before a later piece shows what it was.
   Pieces of a base36 key or of a phrase in 3-letter prefixes are blocked but not yet scrubbed from the history.
   A run of words in which two thirds or more are everyday or wallet words is treated as conversation, not a
   recovery phrase (`isChat` in `packages/sanitizer/src/secrets/bip39.ts`, [`test/BUGS.md`](test/BUGS.md) #62), so a
   phrase made mostly of such words is not recognised.

For fixed bugs and their history, see [`test/BUGS.md`](test/BUGS.md) and [`../docs/failure_analysis.md`](../docs/failure_analysis.md).
