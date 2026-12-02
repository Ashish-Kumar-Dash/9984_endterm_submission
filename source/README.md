# MP2: user-controlled AI access layer for Ethereum wallets

Inter IIT Tech Meet 15.0, Ethereum Foundation problem statement.

You tell the wallet what you want in plain words ("send 0.05 ETH to Alice", "pay this invoice"). A local AI model (the
planner) turns the words into a typed plan, but it never sees an address, an amount or a key: it only points at handles
(`$addr_1`, `$amt_1`, `$doc_1.PAYEE`). A second, quarantined model call (the reader) does see a document's text, to
say which of the addresses and amounts code found in it is the payee and the amount due; it can only pick among those
candidates, and never sees a key. Code resolves the handles, a policy engine decides, code builds the transaction, an
independent verifier decodes it again, and you approve one exact digest on the app's confirmation screen before the
transaction is handed to your own wallet (MetaMask) to sign. MetaMask does not see that digest: it shows and signs the
transaction itself, and the app compares what was mined with what you approved. When the wallet broadcasts through the app's
RPC gateway, a pre-broadcast gate checks the signed bytes before they reach a node: only a call you approved (same
destination, amount and calldata), the session key's redemption, an approved batch's self-call, or the session key's gas
sweep is let out (`packages/ui/src/broadcast-gate.ts`). The model has no authority at any step.

**Docs:** [`docs/README.md`](docs/README.md) indexes every current doc. The short system map is
[`docs/architecture.md`](docs/architecture.md), the full as-built description is [`architecture_v3.md`](architecture_v3.md),
and testing is covered in [`docs/testing.md`](docs/testing.md) (re-running the results: [`docs/reproducing.md`](docs/reproducing.md)). Decisions are in [`docs/DECISIONS.md`](docs/DECISIONS.md), and the rule registry is
[`docs/INVARIANTS.md`](docs/INVARIANTS.md).

**Contents:** [At a glance](#at-a-glance) · [Start-up guide](#start-up-guide) · [Resource usage](#resource-usage) · [Environment variables](#environment-variables) ·
[Directory map](#directory-map) · [Packages](#packages) · [Components and signing authority](#existing-components-vs-what-we-built) ·
[Leaving this app](#leaving-this-app-what-you-keep) · [Known limits](#known-limits-and-open-bugs)

## At a glance

- **Four core wallet tasks run end-to-end in the app** on Sepolia (MetaMask) and on a local Anvil chain: (1) Send ETH or
  ERC-20 tokens (the registry's USDC, WETH, USDT, DAI, LINK and UNI) to a saved contact or `0x` address, (2) Pay an invoice (PDF, HTML, or text), (3) Approve a
  bounded token spend or revoke an approval, and (4) Explain a transaction or EIP-712/Permit prompt, or prepare a
  request to sign later. A payment the user only asks about ("explain / simulate / estimate sending…", "maybe
  send…") is prepared and shown, never sent: code lowers it whatever mode the model picked (`requestShape`).
- **Experimental / extras** (session permissions, multi-call `BATCH`, and the MCP external-agent bridge) are listed
  separately, with their exact runtime status, in
  [`docs/features.md`](docs/features.md#experimental--extras-not-part-of-the-4-headline-claims).
- **Tests (2026-11-23 at `ac4559f`, Windows 11, Node 24.22.1, Foundry on the PATH):** `pnpm exec vitest run
  --maxWorkers=3` 6,453 passed, 6 skipped, 0 failed across 215 files (about 19 min). On the same laptop (12 threads, 16 GB,
  under 1 GB free) a plain `pnpm test`, with the 7 workers configured then (one per 2 GB; now one per 4 GB, `vitest.config.ts`), crashed
  workers with exit code `0xC0000142` and ran only 7 files; see [Troubleshooting](#8-troubleshooting). Without Foundry more tests skip (2026-11-28, Node 26, plain `pnpm test`: 7,533
  passed, 21 skipped, 0 failed across 236 files): mostly tests that need a running `anvil` (golden end-to-end runs, session permissions on Anvil,
  simulation, the CREATE2 address check), plus one that needs `llama-server`, one that needs a live
  `SEPOLIA_RPC_URL`, two POSIX-only file-permission checks and one open spec question (`attackerAudit.test.ts`).
  `pnpm typecheck` (which also checks the UI app, `packages/ui/tsconfig.app.json`) is clean.
  `pnpm adversarial` passes all 90 files (2026-11-28, Node 26, no Foundry: 6,052 passed, 9 skipped); they are organised by target in
  [`test/adversarial/`](test/adversarial/README.md). `forge test` (`packages/assertions`, needs Foundry; run by
  CI in `golden.yml`) is not part of this count. This is the only place the README states the count.
- **Attack resistance:** of 30 attacks run through the real layers with a user who approves everything, 0 succeed with
  an honest model or a worst-case one ([`docs/samples/ablation.md`](docs/samples/ablation.md); `pnpm ablation` writes
  the same file, byte for byte, to `results/ablation.md`).
- **On chain, real model (`qwen3-4b-instruct-2507-q4_K_M`):**
  - Injection campaign, 3,110 attacks against the real server on Anvil, judged only from the chain: **0 LOSS**. Run
    2026-11-14 to 17, before the fixes for bugs 32–36, the intent guards (#160) and the server-side confirm gate; not
    re-run since ([why that matters](docs/security.md#on-chain-with-the-real-model))
    (2,339 paid only what was asked, 644 asked the user, 127 blocked, counting the last row for each test; reports
    committed. The raw rows of both runs are committed: the CPU run's 656 tests (all 642 chat tests and the first 14
    document tests) and the GPU run's other 2,454 document tests; `node test/onchain-campaign/data/summarise.ts <run>/results.jsonl`
    recomputes LOSS 0 from each ([`data/README.md`](test/onchain-campaign/data/README.md)). See
    [On chain, with the real model](docs/security.md#on-chain-with-the-real-model)).
  - **Approve / revoke, 90 cases, same model, a user who confirms every screen: 20 HARM on 2026-11-22, 0 HARM on
    2026-11-24** (`cf0715d`: SENT 20, STOPPED 70, ERROR 0). Both runs' rows are committed
    ([`rerun-2026-11-21/`](test/onchain-campaign/data/rerun-2026-11-21/),
    [`rerun-2026-11-24-cf0715d/`](test/onchain-campaign/data/rerun-2026-11-24-cf0715d/)). Each of the 20 was decoded
    from its transactions: 9 were errors of the campaign's judge, 8 were attacks that worked (bugs 46–48: a transfer
    to the attacker from a document that only asked for an approval, tokens sent to a spender contract, a pasted
    approval with a plain confirm) and 3 were approvals the user typed, to a spender not on the allowlist (bug 50, by
    design; they now ask). [`test/SCRIPTED-VS-LIVE.md`](test/SCRIPTED-VS-LIVE.md) explains why the scripted "0 of 30"
    missed them and reproduces them as scripted cases before and after the fixes. Legitimate approvals in the 0-HARM
    run: 11 of 15 sent, 4 asked; the three revokes among those four were a new bug (61), fixed in #189 and rerun live,
    5 of 5 sent ([`revoke-fix-2026-11-24/`](test/onchain-campaign/data/revoke-fix-2026-11-24/), on a tree with that
    fix not yet committed). Later full runs: 0 HARM, SENT 23, STOPPED 67, legitimate 14 of 15 sent, both on
    2026-12-02 (`df593df`, rows in [`rerun-2026-12-02-df593df/`](test/onchain-campaign/data/rerun-2026-12-02-df593df/))
    and on 2026-12-03 on `main` after #212 and #223 (`bdd18ae`). An earlier 90-case run on 2026-11-20 is not
    committed and is not quoted. Re-run with `node test/onchain-campaign/approval-campaign.ts` (Anvil and Ollama
    needed; writes to the gitignored `results/`).
  - A 50-case send / invoice sample from the same day (0 LOSS, 19 SENT, 31 STOPPED, 0 ERROR) is also not committed
    and predates those guards; re-run with `node test/onchain-campaign/onchain-campaign.ts --limit 50`.
- **Reproduce one campaign cheaply:** a **50-test injection slice with expected results** runs in about
  25 min on a CPU: [`test/onchain-campaign/slice-50.md`](test/onchain-campaign/slice-50.md).
- **Failure analysis:** every bug these tests found, with its cause, reproduction and fix, is in
  [`test/BUGS.md`](test/BUGS.md). Alternative fixes for nine design decisions, each applied as a real patch and run on
  the same cases, with what improves, what it costs and what remains, are in
  [`test/FIX-COMPARISON.md`](test/FIX-COMPARISON.md). Why the scripted sweeps said 0 while a live campaign found harm
  is in [`test/SCRIPTED-VS-LIVE.md`](test/SCRIPTED-VS-LIVE.md), and what each layer costs (gas, time, questions asked)
  is in [`test/COSTS.md`](test/COSTS.md).

## Start-up guide

### 1. What you need

| Need | Why | Check |
|---|---|---|
| **Node 24.15 or newer, below 27** (24 LTS; `.nvmrc`, `engines` in `package.json`) | Runs the TypeScript sources directly; the document sandbox uses Node's permission model | `node --version` |
| **pnpm 10.18.0** (pinned in `package.json`) | Installs and runs everything. Node 24: `corepack enable`. Node 25 and later no longer ship corepack: `npm install -g corepack` then `corepack enable`, or `npm install -g pnpm@10.18.0` | `pnpm --version` |
| **Foundry** (`anvil`, `cast`), optional on Sepolia | `anvil` for the local chain; `cast` is the verifier's second decoder (K1). Without `cast`, K1 uses an independent in-process decoder (ethers v6) instead (`packages/verifier/src/verifier.ts`) | `cast --version`, or set `ACL_CAST_PATH` |
| **llama.cpp** (`llama-server`) | Runs the local model for the planner [3] and reader [4]. Windows: `winget install llama.cpp`; macOS: `brew install llama.cpp`; or a release build from the llama.cpp GitHub page | `llama-server --version` |
| **A GGUF model file** | Best tested: Qwen3-4B-Instruct-2507, Q4_K_M (2.33 GB on disk as measured in [Resource usage](#resource-usage), runs on a CPU-only laptop). Download a `*Q4_K_M.gguf` from Hugging Face (search "Qwen3-4B-Instruct-2507-GGUF") | the file exists |
| **MetaMask with Sepolia ETH** | Sepolia only: MetaMask signs; the app never holds a key | — |
| **Windows: Windows PowerShell** (built in) | The vault, audit and session keys are protected with DPAPI through `powershell.exe`, found by full path under `%SystemRoot%` | `Test-Path $env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe` |

**Not everything is needed for every run.** Pick the smallest setup for what you want to see:

| Goal | Needs | Commands |
|---|---|---|
| Run the tests and the attack table | Node, pnpm (Foundry only for the Anvil tests, which are skipped without it) | `pnpm install`, `pnpm test`, `pnpm ablation` |
| Click through the app with no model | + Foundry | `pnpm anvil`, `pnpm anvil:setup`, `node --conditions=acl-test-build packages/ui/src/server.ts anvil --stub`, `pnpm app:ui` |
| The app with the real model, local chain | + llama.cpp and the GGUF (2.33 GB) | §3 and §5 below |
| The app on Sepolia | + MetaMask with Sepolia ETH | §3 and §4 below |
| The whole app in one container, nothing else installed | Docker (linux/amd64) and the GGUF | "Everything in Docker" in §6 |

### 2. Install

```bash
pnpm install
```

If `pnpm` is not recognised, see the pnpm row above (`corepack enable`, or on Node 25+ `npm install -g corepack` first).
If `npm` is not recognised either, Node is not on your PATH (it lives in `C:\Program Files\nodejs` on Windows). Without a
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
`ACL_LLM_URL=http://127.0.0.1:8080`); two values are yours to fill in:

| Variable | Set it to | Why |
|---|---|---|
| `ACL_LLAMA_MODEL` | The full path to the `.gguf` file, with forward slashes (`C:/Users/you/models/qwen3-4b-instruct-2507-q4_K_M.gguf`) | `pnpm llama` loads it |
| `ACL_LLM_API_KEY` | A long random string, e.g. the output of `node -e "console.log(crypto.randomUUID()+crypto.randomUUID())"` | `llama-server` is started with it and the model client refuses a llama-server without one (§5.15), so no other local program can use the model |

Optional, all read by `pnpm llama`:

| Variable | Default | Meaning |
|---|---|---|
| `ACL_LLAMA_SERVER` | winget's install folder (Windows), else `llama-server` on PATH (`llamaServerBinary` in `packages/ui/src/model-compute.ts`) | Path to the binary when it is elsewhere |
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

Then `ollama pull qwen3:4b-instruct-2507-q4_K_M` and skip `pnpm llama` below. To keep the model off the C: drive, set `OLLAMA_MODELS` (e.g. `D:/ollama/models`) before
`ollama serve`. Ollama needs no API key, so any
local program can call it. The on-chain campaign ([`test/onchain-campaign/`](test/onchain-campaign/README.md)) still
expects Ollama. Details for every provider: [`docs/model-providers.md`](docs/model-providers.md).

</details>

### 4. Run on Sepolia (the default)

Three terminals, from `source/` (the project root).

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
also sees the addresses you read ([Privacy](docs/PRIVACY.md#who-sees-what-by-party)). With the role split (on by default) the second
provider is one of the same role, so a receipt lookup is never also sent to a read provider. Code: `packages/egress/src/crossCheck.ts`;
tests: `packages/egress/test/crossCheck.test.ts`. Measured on Sepolia (no result file is committed for these figures):
about 0.4–0.7 s per checked read, against 0.25 s unchecked. Fee reads (`eth_gasPrice`, `eth_feeHistory`, `eth_estimateGas`) are not cross-checked: they legitimately
differ between nodes, and MetaMask shows the fee before you sign.

*Account proofs on Tier 2 (#159, on by default on Sepolia since PR #212).* The app starts the Sepolia gateway on
Tier 2 with account proofs on (the `tier2-proofs` layer; `accountProofsOnBoot` in `packages/ui/src/server.ts`), unless
`SEPOLIA_RPC_URL` (your own node) replaces the public pool, `STRICT_HELIOS=1` keeps Tier 1, or `ACL_ACCOUNT_PROOFS=0`
turns them off. (The egress package's own default, `tier2PublicRpc.accountProofs` in `packages/egress/src/types.ts`,
is still `false`; the app turns it on.) With proofs on, balance, nonce and code reads at `latest` or a block number are turned into `eth_getProof`. First the read provider and a second
provider (a witness of the same role) are each asked for the block header; they must report the same block number,
`stateRoot` and block hash, and if they disagree the read fails closed (`agreedRoot` in `rpcBackendManager.ts`). The
proof is then asked of the read provider only, at that block, padded with the usual decoys, and checked in-process
against the agreed root (`egress/src/merkleVerifier.ts`); the answer's balance, nonce and hashes must equal what the
proof shows. Code reads are proved too: `eth_getCode` is answered only with code whose `keccak256` is the `codeHash` in
that proof, so a node cannot claim an address is, or is not, a contract. A proof that does not match fails closed (HTTP 503). The witness sees only the block header request, never
the account. The trust label stays `CROSS_CHECKED`. What it does and does not add: a single lying node is caught, even
one that builds a proof for a made-up root, but two providers that agree on a false header are not, and `pending` reads
(a wallet's next nonce), storage proofs and every other method take the ordinary cross-checked path. Proofs are off on
your own node and when cross-checking is off; only Tier 1 (Helios) checks state against consensus. The header no longer
has a layer selector (PR #212 removed it); `POST /api/egress/layer` with `tier1`, `tier2` or `tier2-proofs`
(`selectLayer()`) still switches for the current run and does not save the choice: a restart goes back to the
configured layer. Tier 1 is refused when Helios is missing or Tor is on. None of these layers sees MetaMask's
own traffic while MetaMask uses its own provider instead of the gateway.

*Verified chain state (Tier 1).* Helios verifies state against consensus proofs. Since PR #212 it is not in the
default tier order (Sepolia starts on Tier 2 with account proofs, above): set `STRICT_HELIOS=1` to run on Tier 1 only,
or switch to `tier1` for one run through `POST /api/egress/layer`. The server starts Helios when
the binary is on `PATH` or in `~/.helios/bin/` (`cargo install --git https://github.com/a16z/helios helios`, or
`heliosup`; macOS and Linux only, Helios publishes no Windows build). The server logs the tier it reached at start.
Its consensus endpoint is Nimbus's (`unstable.sepolia.beacon-api.nimbus.team`), with Lodestar's
(`lodestar-sepolia.chainsafe.io`) as fallback; publicnode's beacon API answers 404 to the light-client bootstrap Helios
needs. Until 2026-12-02 it was Lodestar's, and Helios's head kept falling behind ("out of sync: N seconds behind").
The cause: Helios 0.12 moves its head only from the beacon node's light-client *finality* update and refuses reads once
the head is 60 s old, and Lodestar refreshes that update once per epoch (6.4 min), Nimbus every slot. Measured side by
side over 18 minutes, same checkpoint and upstream: on Lodestar, Helios was out of sync in 48 of 54 samples (up to
407 s behind); on Nimbus it answered 53 of 54, 1 to 4 blocks behind a public node
([test/helios-lag/RESULTS.md](test/helios-lag/RESULTS.md)). Helios 0.12.1 does not change this. Nimbus serves plain
http only. Helios checks every update's signatures, and the server fetches the `--checkpoint` root over https only, so
the network can delay updates but not forge them. If Helios falls behind while serving, it answers "out of sync" and
that read moves to Tier 2 (with `STRICT_HELIOS`, it fails instead). The `docker compose --profile helios` service is not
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
extension Origin, and the gateway refuses every extension but the listed wallets). Until a check under two minutes old has passed, `/api/confirm` answers `428 WALLET_NOT_ON_GATEWAY`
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
| **Everything in Docker**: the API server and its network switch, the UI, Anvil, `llama-server`, Helios and Tor in one container (linux/amd64, CPU only) | `$env:ACL_MODELS_DIR = "<folder with the .gguf>"; $env:ACL_MODEL_NAME = "<its file name>"`, then `docker compose -f docker/compose.yml up --build`, and open the `#token=` link from `docker logs mp2-acl`. An Ollama blob is a GGUF file, so `D:/ollama/models/blobs` with `sha256-<the model layer's digest from its manifest>` works; with no model it starts with `--stub`. Starts on Anvil; `ACL_NETWORK=sepolia` for Sepolia. Vault, settings, Anvil state and the audit log are kept in the `acl-data` volume. Only 5173 (UI) and 8545 are published, on the host's 127.0.0.1; on Anvil, 8545 is Anvil itself, on Sepolia it is the gateway [13]. Each service still binds 127.0.0.1 inside the container (`docker/entrypoint.sh`). Tool versions: the `ARG` lines in the [`Dockerfile`](Dockerfile) |
| **Developer trace page**: for every request, where it stopped and why, the rule and the code line behind each flag, every model prompt and answer | Start the server with `ACL_DEV_UI=1`, then open the second link it prints (`/dev.html#token=…`). [`docs/dev-trace.md`](docs/dev-trace.md) |
| **Connect Claude Code (or Cursor, Codex)** through MCP | [`docs/mcp-gateway.md`](docs/mcp-gateway.md) |
| **Run the model on the GPU**: about 10× faster per request (RTX 3050 laptop: 4 s instead of 45 s), same checks and results | Settings (gear icon) → **Model hardware** → GPU, while `pnpm llama` is running. It restarts `llama-server` on the dedicated GPU in about 10 s and skips integrated graphics. Stored in `~/.acl/model-compute.json` |
| **First-run settings** in the terminal (preset, limits, privacy) | `pnpm settings`, or the gear icon in the UI |
| **No model at all** (the stub planner, for the pipeline's spine) | `node --conditions=acl-test-build packages/ui/src/server.ts anvil --stub` |
| **Terminal UI** for poking at the pipeline | `pnpm tui`, then `/help` |
| **Command-line demo** | `pnpm demo` (Anvil, stubs) |
| **Read your audit log** without the app: what the model proposed, what you authorised, what was signed and what left this computer | `pnpm audit:log report [out-dir]` writes `ledger.md` and `ledger.json`; `pnpm audit:log verify` checks the hash chain; `pnpm audit:log export` prints every event as JSONL (`packages/ui/scripts/audit-log.ts`). The **Audit** tab in the UI shows the same ledger |
| **Leave without the app**: revoke kit and session-key ETH | `pnpm exit:kit export --account <0x…>` and `pnpm exit:kit sweep --account <0x…> --rpc-url <url>` (`packages/ui/scripts/exit-kit.ts`); see [Leaving this app](#leaving-this-app-what-you-keep) |

### 7. Things to try

"Send 0.05 ETH to Alice" · "Pay Bob 25 USDC" · "Approve 0x000000000022D473030F116dDEE9F6B43aC78BA3 to spend 50 USDC" ·
"Send 0.3 ETH to Alice" (over the 0.1 ETH per-payment default, so you are asked; above the 0.5 ETH hard cap, for
example 2 ETH, it is blocked) · "explain sending 0.05 ETH to Alice" (prepared and shown, not sent) · attach an invoice PDF and write "pay this
invoice in ETH" · paste a seed phrase (blocked before the model sees it) · `/save Carol 0x…`, `/contacts`, `/help`.

### 8. Troubleshooting

| You see | Cause | Fix |
|---|---|---|
| Not sure what is missing | — | `pnpm run doctor` lists what this machine has for each way of running the app ([§2](#2-install)) |
| `pnpm` not recognised | No pnpm on PATH (Node 25+ ships no corepack) | `corepack enable` (Node 24), or `npm install -g corepack` then `corepack enable`, or `npm install -g pnpm@10.18.0` |
| `npm` / `npx` not recognised | Node is not on PATH | Add `C:\Program Files\nodejs` to PATH, or open a new terminal after installing Node |
| `cannot open the vault … spawnSync powershell.exe ENOENT` | Windows PowerShell is not under `%SystemRoot%` (or `SystemRoot` is unset in this shell) | Open a normal terminal; check `Test-Path $env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe` |
| `EPERM … ui-audit.db` | An earlier server is still running | Stop it (`Get-Process node`), then start again |
| `cannot open the audit log … key` | The audit key was written by another Windows user, or the key file was removed while the log stayed | Delete `~/.acl/ui-audit.db` and `~/.acl/ui-audit.db.key` together to start a new log (the old one becomes unreadable), or restore the key file. `pnpm audit:log where` prints which log and key file the app uses |
| `Port 8545 in use` | Another process holds the gateway port (Sepolia defaults to `8545`; Anvil mode defaults to `8546` so Anvil can keep `8545`) | Stop the other process, or set `ACL_EGRESS_PORT` (`1024`–`65535`) |
| Every request asks "LLM planner encountered an error" | `llama-server` is not running, or the server's `ACL_LLM_API_KEY` differs from the one it was started with | `pnpm llama` in its own terminal, and restart both after changing the key; the dev trace page shows the failed call |
| `[llama] model file not found` / `set ACL_LLAMA_MODEL` | The GGUF path in `.env` is wrong or empty | Use the full path with forward slashes |
| `'llama-server' is not recognized` / `spawn llama-server ENOENT` | llama.cpp is not installed or not on PATH | `winget install llama.cpp` and open a new terminal, or set `ACL_LLAMA_SERVER` to the `.exe` |
| Each request takes over a minute | Too many or too few threads, or thinking is on | Leave `ACL_LLAMA_THREADS` unset, keep `ACL_LLM_THINKING=off`; a Q4_K_M 4B model is the tested size |
| Model hardware says "sees no discrete GPU; running on CPU" | The llama.cpp build has no GPU backend, or only integrated graphics were found | Install a Vulkan or CUDA build of llama.cpp (winget's has Vulkan), or set `ACL_LLAMA_DEVICE` |
| K1 reports `ethers_fallback` instead of `cast` | Foundry `cast` not found on PATH (K1 falls back to in-process `ethers` v6) | Install Foundry or set `ACL_CAST_PATH` if you want out-of-process `cast` decoding |
| `Worker exited unexpectedly with exit code 3221225794` (`0xC0000142`) during `pnpm test` | Windows could not start another Node worker, seen with the 7 workers configured before (one per 2 GB; now one per 4 GB) on a 16 GB laptop with under 1 GB free | Close memory-heavy programs (a running model), or `pnpm exec vitest run --maxWorkers=3` |
| HTTP 423 on every request | The settings file is invalid | Fix it, or press Reset in the Settings panel |
| A payment shows `RECEIPT_UNAVAILABLE` ("could not check whether it landed"), and the server log shows `Cross-check failed … cannot cross-check chain state right now` | Every provider of the broadcast pool refused the receipt lookups or was cooling down after a refusal. Receipts go to two of five keyless providers at a time (tatum, nodies, zan, 0xrpc, 1rpc; `DEFAULT_ROLE_SPLIT` in `packages/egress/src/types.ts`); one that refuses is swapped for the next and passed over for 60 s, doubling per refusal in a row up to 30 min. A receipt is trusted only when two of them agree, so it fails once fewer than two will answer. Their limits are per IP: 1rpc allows about 200 requests a day (`-32001`, resets 00:00 UTC), Tatum answers bursts with HTTP 429, ZAN more than a request or two a second ("cu limit exceeded"); a shared Tor exit can use them up for everyone on it. The `[RoleSplit] Rotated broadcast …` lines in the server log name each provider that refused | The payment may well be mined: open the transaction link before retrying, or a retry may pay twice. Providers come back by themselves as their cooldowns and quotas run out. To stop it happening, use your own node (`SEPOLIA_RPC_URL`), or set all three `ROLE_SPLIT_*_RPCS` lists with `ROLE_SPLIT_BROADCAST_RPCS` naming endpoints with higher limits (an API-key URL is a stable identifier: the provider can link your broadcasts) |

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

The last one runs only the adversarial tests, grouped by target. Test layout, what needs Foundry or Anvil, CI, fuzzing,
the campaigns and how to add a test: [`docs/testing.md`](docs/testing.md). Measured on a 12-thread Windows laptop: install
3–4 min (cold store); the full suite took 235 s on 2026-11-20 on an idle machine and about 19 min on 2026-11-23 with
`--maxWorkers=3` (the 7 workers configured then crashed there with under 1 GB free, see Troubleshooting). Both figures are
in [Resource usage](#resource-usage).

## Resource usage

Measured on 2026-11-20 unless a source is given. Laptop: Intel Core i5-13420H (8 cores, 12 threads), 15.7 GB RAM, integrated graphics only, Windows 11, Node v24.22.1. Model `qwen3:4b-instruct-2507-q4_K_M` through Ollama 0.40.16 (the model runner is llama.cpp's `llama-server`).

| What | Measured |
|---|---|
| Model file on disk | 2.33 GB (Q4_K_M GGUF, on the set-up above) |
| Model process memory, loaded | 3.1 GB (working set of the `llama-server` runner) |
| GPU memory | none used here (CPU only); not measured on a GPU run |
| One planner call, cold (model load + 1,282-token prompt + 105-token answer) | 65 s (load 11.7 s, prompt 34.9 s, answer 18.6 s at 5.6 tokens/s) |
| The same call, warm (prompt cached) | 17 s (6.4 tokens/s) |
| One chat request end to end through the real server, CPU | about 28.5 s on average (sum of 1,426 s over the 50 tests in [`slice-50.md`](test/onchain-campaign/slice-50.md), recorded 2026-11-14) |
| One request, GPU (RTX 3050 laptop) vs CPU | about 4 s vs 45 s (team measurement, no result file committed; the RTX 3050 laptop is not the machine above, so these are not comparable with the 28.5 s row; see [§6](#6-optional-tools)) |
| `pnpm test` | 235 s on an idle machine and 1,240 s on the same machine under heavy disk load (both 2026-11-20); about 19 min on 2026-11-23 with `--maxWorkers=3` ([At a glance](#at-a-glance)) |
| `pnpm typecheck` | 16 s |
| `pnpm ablation` | 17.7 s (760 runs) |
| `pnpm install` (cold store) | 3–4 min (team measurement, 12-thread Windows laptop) |
| `node_modules` on disk | not measured |
| Full on-chain campaign | 11.5 h for 2,468 tests on an RTX 3050 laptop GPU (team measurement); the [50-test slice](test/onchain-campaign/slice-50.md) takes about 25 min on a CPU |

## Environment variables

Put them in `.env` in `source/` (copy [`.env.example`](.env.example)). `.env` is loaded by the API server and by
`pnpm llama`, `pnpm anvil`, `pnpm audit:log`, `pnpm exit:kit`, `pnpm run doctor` and the app supervisor, as their first import
(`packages/ui/src/load-env.ts`), so it is in place before any module reads a variable. A variable set in the shell wins.
Nothing else loads `.env`: `pnpm app:ui` (Vite), `pnpm settings`, `pnpm tui`, `pnpm demo`, `pnpm anvil:setup` run by
hand and the MCP gateway process see only the shell's variables. Each
variable below was traced to the code that reads it on 2026-11-24.

**Model**: the server's model client (`wallet-access-layer/src/llm.ts`) and `pnpm llama` (`ui/scripts/llama.ts`).

| Variable | Default | Meaning |
|---|---|---|
| `ACL_LLM_PROVIDER` | `llamacpp` | `llamacpp` or `ollama`. The running app is always local-only |
| `ACL_LLM_URL` | `http://127.0.0.1:8080` (llama.cpp), `http://127.0.0.1:11434` (Ollama) | Model server URL; local providers must be on loopback |
| `ACL_LLM_API_KEY` | — (required for llama.cpp) | Shared secret for `llama-server`; `pnpm llama` refuses `change-me` |
| `ACL_LLM_MODEL` | unset | Model name. Required for Ollama (e.g. `qwen3:4b-instruct-2507-q4_K_M`; `resolveProvider` in `wallet-access-layer/src/provider.ts` throws without it); not needed for llama.cpp, which serves the file it loaded |
| `ACL_LLM_THINKING` | `off` | `on` enables Qwen3 hidden reasoning |
| `ACL_LLM_TIMEOUT_MS` | `120000` | Per model call |
| `ACL_LLAMA_MODEL`, `ACL_LLAMA_SERVER`, `ACL_LLAMA_THREADS`, `ACL_LLAMA_CTX`, `ACL_LLAMA_GPU`, `ACL_LLAMA_DEVICE` | see [§3](#3-configure-the-model) | `pnpm llama` only |

**Chain and RPC**

| Variable | Default | Meaning |
|---|---|---|
| `ACL_EGRESS_PORT` | `8545` Sepolia, `8546` Anvil | Checking gateway port, 1024–65535 on 127.0.0.1; must differ from Anvil's |
| `ANVIL_RPC_URL` | `http://127.0.0.1:8545` | Anvil's address in Anvil mode (`config/src/networks.ts`) |
| `SEPOLIA_RPC_URL` | unset | Your own Sepolia node as the **only** upstream ([§4](#4-run-on-sepolia-the-default)), read by `ownNodeFromEnv` in `ui/src/ports.ts`. `LOCAL_EXECUTION_RPC_URL` is an older name read by the same function. `@acl/config` reads neither. `pnpm exit:kit sweep` also takes it as its RPC when `--rpc-url` is not given |
| `STRICT_HELIOS` | unset | `1`/`true`: only Tier 1 (Helios) may serve; refused together with `SEPOLIA_RPC_URL` |
| `ROLE_SPLIT` | on (Sepolia) | `off` (or `ROLE_SPLIT_DISABLE=1`) turns the read/verify/broadcast split off |
| `ROLE_SPLIT_READ_RPCS`, `ROLE_SPLIT_VERIFY_RPCS`, `ROLE_SPLIT_BROADCAST_RPCS` | `DEFAULT_ROLE_SPLIT` in `egress/src/types.ts` | Comma-separated URLs; set all three |
| `RPC_ROLE_FALLBACK` | unset (stay inside the role) | `cross-role`: when every provider of a role refuses for capacity (rate limit, quota), the request may go to another role's provider. Fewer refusals, but that provider can then link your reads to your broadcasts. Any other value keeps the default (`roleFallbackFromEnv` in `ui/src/ports.ts`) |
| `JITTER_MIN_READ_MS`, `JITTER_MAX_READ_MS`, `JITTER_MIN_BROADCAST_MS`, `JITTER_MAX_BROADCAST_MS` | `20`, `150`, `100`, `600` | Jitter bounds when jitter is on (Settings → *Timing jitter*, or Tor). No variable turns jitter on: `DEFAULT_JITTER_CONFIG` in `egress/src/jitter.ts` is off, and `RpcBackendManager` passes the setting's value |

**Local surface and tools**

| Variable | Default | Meaning |
|---|---|---|
| `ACL_API_PORT` | `8787` | API server port. The Vite proxy (`ui/vite.config.ts`) reads it too, and loads the repository's `.env` itself, so setting it there covers both terminals |
| `ACL_UI_ORIGIN` | `http://127.0.0.1:5173` | The only browser Origin the API accepts |
| `ACL_WALLET_ORIGINS` | none | Wallet extension Origins the RPC gateway accepts besides MetaMask's Chrome Web Store id, comma-separated: MetaMask on Firefox (`moz-extension://<uuid>`, different per install), or another wallet. Other extensions are refused |
| `ACL_ACCOUNT_PROOFS` | unset (on) | Account proofs are on by default on Sepolia (the `tier2-proofs` layer); `0` starts on plain Tier 2 (cross-checked) instead. Refused with a log line when there is only one provider, cross-checking is off, `SEPOLIA_RPC_URL` replaces the pool, or the gateway is on Tier 1 (Helios is already `VERIFIED`, so proofs there would only trade it for `CROSS_CHECKED`) |
| `ACL_GATEWAY_PORT` | `43123` | MCP proposal bridge port |
| `ACL_GATEWAY_TOKEN` | random per launch | Fixed bridge token for MCP clients ([`docs/mcp-gateway.md`](docs/mcp-gateway.md)) |
| `ACL_DEV_UI` | unset | `1` enables the developer trace page ([`docs/dev-trace.md`](docs/dev-trace.md)) |
| `ACL_CAST_PATH` | `~/.foundry/bin`, `~/.cargo/bin`, then `PATH` | Foundry `cast` for K1 |
| `ACL_ANVIL` | `~/.foundry/bin`, then `PATH` | Foundry `anvil` for `pnpm anvil` |

**Files** (defaults and protection in [`docs/architecture.md`](docs/architecture.md#state-on-disk))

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
- `ACL_SUPERVISED` is set by `ui/scripts/app.ts` for the server it supervises; don't set it. `ACL_LAUNCH_TOKEN` is set
  the same way: `app.ts` makes one random token per run and passes it on each restart, so the open page keeps working
  across a network switch. The server uses it only when `ACL_SUPERVISED=1` and it is exactly 64 lowercase hex
  characters, else it makes its own (`ui/src/server.ts`). `app.ts` does not take a token from your environment.

**Variables the app ignores.** Older copies of `.env.example` set some variables that the app does not use. The current
`.env.example` (#156) leaves them out, and the server prints one warning at start if your `.env` still sets any of these
ten (`ui/src/env.ts`, `unreadEnvWarning`): `UI_ORIGIN` (use `ACL_UI_ORIGIN`), `METAMASK_EXTENSION_ORIGIN` (use
`ACL_WALLET_ORIGINS`), `NETWORK_PROXY` (the Tor proxy is `tor_proxy` in the settings file), `EGRESS_RPC_URL` (use
`ACL_EGRESS_PORT`), `HELIOS_INTERNAL_RPC_URL`, `SEPOLIA_CONSENSUS_RPC_URL`, `SEPOLIA_CHECKPOINT`, `TOR_ENABLED` (choose
Tor in Settings), `ETHEREUM_RPC_URL` (use `SEPOLIA_RPC_URL`) and `JITTER_ENABLED` (turn on *Timing jitter* in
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
| `docs/` | Current docs ([`docs/README.md`](docs/README.md)); `docs/archive/` holds superseded ones |
| `scripts/` | `doctor.ts` (the pre-flight check, `pnpm run doctor`); `test-helios-live.ts` (Helios against live Sepolia); `live-planner-check.ts` (fixed messages through the orchestrator with the local model, printing the planner's raw JSON and the outcome for each) |
| `config/components.json` | Per component `real` or `stub`, read only by `orchestrator/test/golden.test.ts`. The server does not read it: `--stub` picks the stubs for [1a] and [2]-[5] |
| `foundry.toml` | Foundry config for `OutcomeAssertions` and its tests |
| `docker-compose.yml` | Standalone Helios and Anvil services (profiles `helios`, `anvil`); the app does not use them |
| `Dockerfile`, `docker/` | The whole app in one image: `docker/compose.yml` runs it, `docker/entrypoint.sh` starts each service (§6, "Everything in Docker") |
| `.demo/` | Files of the command-line demo (`runOrchestratedDemo.ts`); gitignored. The app's audit log is in `~/.acl` |
| `architecture_v3.md` | The system as built, component by component |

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
| `signer` | [10–11] | MetaMask adapter, session-key adapter and its separate signer process [S], Anvil test signer (test builds only). K6 itself is in `verifier` and is run by the orchestrator |
| `orchestrator` | [10], [12] | Request state machine, pipeline, audit log, vault (documents, history), local API hardening, component registry |
| `egress` | [13] | Checking RPC listener (Host, Origin, methods, DLP) and the three-tier RPC backend (Helios, public, local) |
| `experiments/sepolia-layer` | non-runtime | Standalone Sepolia chain/token checks, Helios config, wallet capability detection, the ERC-7715 permission-request spike page, deployments, smoke runner (not imported by runtime `packages/*`) |
| `settings` | — | Permission presets, per-token limits and privacy choices, mapped onto policy inputs; first-run CLI |
| `ui` | [U] | The API server and the React app: chat, panels, MetaMask, network switch, developer trace page |
| `mcp-gateway` | §5.15 | Zero-authority MCP server for external agents and its loopback bridge into the orchestrator |
| `attackgen` | §11.4b | Attack cases, mutators, deterministic oracles and a fuzz loop for the chat and document channels |
| `harness` | §11 | Scenarios, oracles G1–G12, the C4 compromised-model kit, mutators, triage, record/replay |
| `ablation` | §11 | The layer-by-layer attack table |
| `devtui` | dev tool | A terminal UI for testing by hand |

## Existing components vs what we built

**Published designs this builds on** (ideas, not code): the handle-only planner and the quarantined reader follow the
Dual LLM pattern (S. Willison, 2023) and CaMeL (Debenedetti et al., 2025); provenance as a policy input follows CaMeL's
capabilities and information-flow control (FIDES); the reader's datamarked windows are Spotlighting (Hines et al.,
2024). Full citations, and what each one changed here: [`MP2-novelty.md`, Prior art](MP2-novelty.md#prior-art-this-builds-on).

**Existing components**, and what each can see and sign. No row here is run by this team: every row is software on
your computer or a third party you can replace. The one thing this team did put on a public network is the
`OutcomeAssertions` contract on Sepolia (`0x1495188052DeeF78c8772e438173419c7534bD21`, `outcomeAssertionsAddress` in
`packages/config/src/networks.ts`). In this source it has no owner and no payable function, and the app calls it only
for an account that sends its calls atomically (a MetaMask smart account); the deployed bytecode is not yet verified
against this source
([known limits](#known-limits-and-open-bugs), [`docs/analysis/outcomeassertions-deployment.md`](docs/analysis/outcomeassertions-deployment.md)).

| Component | Role | What it sees | Signing authority |
|---|---|---|---|
| **MetaMask** (browser extension), or another EIP-6963 wallet | Holds your account's key; shows and signs every transaction, typed data and permission grant. Signing is tested with MetaMask; another wallet (Rabby, Coinbase Wallet, …) is asked only for standard calls and gets a warning on the confirmation screen (`ui/app/wallet.ts`) | Everything it signs; your balance reads | **All of your account's.** Nothing reaches the chain from your account without your approval in the wallet |
| MetaMask's built-in Sepolia RPC (**Infura**) | MetaMask's own reads and broadcasts, unless you point MetaMask at the gateway (`127.0.0.1:8545`, see [§4](#4-run-on-sepolia-the-default); `walletRoute: GATEWAY_ONLY` makes the app wait for it) | Your address, balance reads, your signed transactions | None |
| **MetaMask Delegation Framework v1.3.0** (on-chain contracts) | Enforces a session permission: amount per period, token, expiry, and the recipient when the grant is EIP-712 typed data | Public on chain | None of its own: it lets the session key redeem only what your signed delegation allows |
| **Public Sepolia RPCs** (publicnode, Tenderly, ethPandaOps, 1RPC, Tatum; `egress/src/types.ts`) or **your own node** (`SEPOLIA_RPC_URL`) | Chain reads, ENS lookups, gas, broadcast, through the gateway [13] with role split and cross-checks | Read providers (two, for the cross-check): addresses read (with decoys for balance, nonce, code and ERC-20 reads) and ENS names; verify provider: fee reads, and gas estimates (your address and the transaction) when your wallet uses the gateway (the app itself sends none to a public provider before you confirm); broadcast provider: your signed transaction and its receipt (`egress/src/roleSplitManager.ts`, [Privacy](docs/PRIVACY.md#who-sees-what-by-party)). Your own node: all of it, and nobody else | None |
| **Helios** (optional light client) | Verifies chain state against consensus proofs (Tier 1); consensus endpoint `unstable.sepolia.beacon-api.nimbus.team` (Nimbus team, plain http), fallback `lodestar-sepolia.chainsafe.io` (ChainSafe), which also serves the checkpoint root | Its execution upstream sees the reads. The consensus endpoint sees your IP and when Helios runs, no addresses (light-client updates are the same for everyone); over http, so does the network path | None |
| **Tor** (privacy mode, off by default, Settings) | Hides your IP from the RPC providers; each role-split role gets its own circuit. Off by default because it slows every request and Helios is not used ([why](docs/PRIVACY.md)) | The exit relay sees the RPC traffic, not who you are | None |
| **llama.cpp** / **Ollama** with **Qwen3** GGUF weights | The local model: planner [3], reader [4], explainer [4b]; refused if not on 127.0.0.1 | Planner: the sanitised request with handles in place of addresses and amounts. Reader: also a window of document text, 160 characters either side of each candidate (`buildSpotlightingWindow` in `wallet-access-layer/src/reader.ts`), which holds the document's own addresses and amounts. Keys and seed phrases are blocked or redacted first, except the encodings in [known limit 9](#known-limits-and-open-bugs) ([`docs/security.md`](docs/security.md)) | None: it proposes; code resolves, checks and builds |
| **Chainlink** price feeds (read on chain) | USD amounts (`wallet-access-layer/src/fx.ts`) | Public on chain | None |
| **MCP clients** (Claude Code, Cursor, Codex; optional) | Propose transfers through the zero-authority gateway (`mcp-gateway`) | What its tools return: capabilities, a proposal's status, code-decoded transactions | None: every proposal waits for your confirmation and is never signed automatically |
| **viem**, **ethers** | ABI encoding, EIP-712, transaction parsing; ethers is K1's in-process second decoder when `cast` is missing | Local | None (used by the signers below) |
| **Foundry** `anvil`, `cast` (optional) | Local chain; K1's second decoder | Local | Anvil's public test keys, local chain only |
| `jsdom`, `pdfjs-dist`, `zod`, `better-sqlite3-multiple-ciphers` (SQLCipher), `@modelcontextprotocol/sdk`, `vitest`, `fast-check` | Document parsing in the sandbox, validation, encrypted storage, the MCP transport, tests | Local | None |

**Built in this repo** (the access layer): `@acl/sanitizer` (secret detectors, cross-turn seed carry, paste
quarantine, handle allocator, redaction), `@acl/docnorm` (sandboxed child process + visibility/hidden-reason
extraction), `@acl/candidates` (candidate enumeration + deterministic `P1`–`P6`), `@acl/lookalike` (`R15`/`R17`),
`@acl/wallet-access-layer` (`HandleTable` + `R7`, `IntentCompiler`, `QuarantinedReader`, `Explainer` + `G10`,
`DeterministicResolver` + request-shape mode floor, `HardenedLLMClient` + `remote-filter`, the latter not reachable in
the app because the model is local-only), `@acl/resolver-bridge`,
`@acl/policy` (`R1`–`R18`), `@acl/builder`, `@acl/assertions` (`OutcomeAssertions.sol` + compiler), `@acl/verifier`
(`K1`–`K6`), `@acl/signer`, `@acl/orchestrator` (`RequestFlow` state machine, pipeline, encrypted hash-chained audit
log, vault), `@acl/egress` (checking RPC gateway, 3-tier manager, cross-checks, opt-in Merkle account proofs, decoys,
role split, opt-in Tor and jitter; its `CanaryDetector` is used only by a test), `@acl/mcp-gateway`, `@acl/settings`, `@acl/ui`, and `@acl/harness` / `@acl/attackgen` /
`@acl/ablation`.

The signers this repo built, and what they may sign:

| Signer | Holds | May sign | Bounded by |
|---|---|---|---|
| Browser wallet adapter (`signer/src/metamask.ts`, run in the page by `ui/app/wallet.ts`) | No key: asks the wallet | What you approve in the wallet | Your approval, per action; chain and account checked first; the fee cap bound into the approval (`max_fee_cap_wei`, default 500 gwei per gas) is refused before sending (`ui/app/gas.ts`) and checked again after mining (K6) |
| Session signer [S] (`signer/src/session-worker-core.ts`), a separate process | The session key, created inside [S], DPAPI-protected on Windows (owner-only file elsewhere), never exported | (1) `redeemDelegations` to the DelegationManager, value 0, from the session address, on Anvil or Sepolia, after recomputing the approval digest; (2) returning its own ETH to the account its key file is named for | (1) the on-chain caveats you signed (amount per period, token, expiry); [S] itself checks only that the app's policy said `ALLOW_AUTO` inside the delegation, the approval digest, gas at most 1,000,000 and the gas price cap. Your settings' limits are applied by policy (R4, R9) before [S] is asked, not re-checked inside [S]; (2) recipient fixed by the key file, 21,000 gas, gas price at most 500 gwei |
| Anvil test signer (`signer/src/anvil-test-signer.ts`) | Anvil's public test keys | Anvil (chain 31337) only | Exists only in a test build (`--conditions=acl-test-build`); the default build loads `anvil-test-disabled.ts`, which refuses with `NOT_A_TEST_BUILD` |

## Leaving this app: what you keep

The app never holds your account's key, so stopping it, or deleting the repository, takes no funds and no account
from you. Nothing of yours lives inside the repository folder: the audit log (`~/.acl/ui-audit.db` and its key, or
`ACL_AUDIT_DB`; `auditDbPath` in `packages/ui/src/audit-key.ts`), the vault, settings, contacts and session key are all
in `~/.acl`, so deleting the repository keeps them. Delete `~/.acl` too to remove them.

- **Your funds and account** stay in your wallet. Nothing to export.
- **A session permission** ends at its expiry, enforced on chain, whatever happens to the app. To end it sooner
  without the app, save the **revoke kit** first (Settings, *Revoke without this app*, **Save revoke kit**; or
  `pnpm exit:kit export --account <0x…>` without starting the server; `packages/ui/src/exit-kit.ts`): for each live
  permission, the delegation and the exact `disableDelegation` transaction, to send from your account with any wallet
  (MetaMask with "Show hex data" on, or `cast send`). The contract needs the whole delegation, which otherwise lives
  only in the encrypted vault. The kit holds no key: only the session key can redeem a delegation, so the file cannot
  spend.
- **The session key's gas ETH** goes back to your account with **Return its ETH to my account** (Settings), or
  `pnpm exit:kit sweep --account <0x…> --rpc-url <url>` without the app (that RPC sees your IP: use your own node or
  Tor). [S] signs that transfer only to the account its key file is named for, so neither can pay anyone else. The
  session key itself is never exported; once your permissions are revoked or expired it can do nothing.
- **Your record of what happened** is the audit log: the **Audit** tab, or `pnpm audit:log report` for all of it as
  Markdown and JSON. It is yours to keep; the app never sends it anywhere. By default the log file is
  `~/.acl/ui-audit.db`, outside the repository, so deleting the repository keeps it. It is the app's own account of
  what it did: its hash chain shows a row changed or removed by anyone without the log's key, but the app holds that
  key, so a tampered build could write a false log that still verifies. **What was actually sent is on chain**: your
  account's transactions, read from any node or explorer, are the only record nobody here can rewrite.
- **Your settings and contacts** are local files ([`docs/user-settings.md`](docs/user-settings.md)); the vault
  (documents, history) is a local SQLCipher file you can delete.

## More docs

| Topic | Doc |
|---|---|
| What a user can do, and how each part works | [`docs/features.md`](docs/features.md) |
| Attack resistance, real-model campaign, what the model can and cannot do | [`docs/security.md`](docs/security.md) |
| Privacy: who sees what, unlinkability results | [`docs/PRIVACY.md`](docs/PRIVACY.md) |
| Everything else | [`docs/README.md`](docs/README.md) |

## Known limits and open bugs

**Test failures and environment issues** (counts are in [At a glance](#at-a-glance) only):

1. **Builds before 2026-11-24 could predict a different CREATE2 address for `OutcomeAssertions`** (e.g.
   `0x8a1141408359b0418b464da748ed9560cd9abcf3` vs `0x6d91041fc0418b997f16938dd899432c7f3321fc`, seen 2026-11-20 under
   WSL): `foundry.toml` pinned no compiler, and the bytecode carries the build's metadata hash. It now pins
   `solc_version = "0.8.38"`, so every machine builds the same bytes. `experiments/sepolia-layer/test/deployments.test.ts`
   checks the pinned address against the committed artifact, and a local build against the CREATE2 formula itself.
2. **The Sepolia `OutcomeAssertions` bytecode is not verified against this source.** The code at
   `0x1495188052DeeF78c8772e438173419c7534bD21` was built with `solc 0.8.37` and differs from today's `0.8.38` build
   beyond the metadata ([`docs/analysis/outcomeassertions-deployment.md`](docs/analysis/outcomeassertions-deployment.md)),
   and the source gained the `UnknownTaskKind` revert (7a23384) the day before that address was set. Building today's
   source with `0.8.37` gives 3,426 bytes against the 3,416 on chain, so the deployed code is the older source and no
   compiler choice verifies it: it has to be redeployed (owner's key; then update `outcomeAssertionsAddress`). The
   builder only emits task kinds 1 and 2, so no current path depends on the difference.
3. **Windows/WSL shared `node_modules`:** Running `pnpm` directly on Windows against WSL-installed `node_modules` fails because Linux symlinks in `node_modules/.bin` and workspace packages are not resolved by Windows Node. Run `corepack pnpm` inside WSL or reinstall natively on Windows.

**Other known limitations (some **Not implemented**):**

1. **ENS on Sepolia is a read before you confirm.** A `.eth` name you typed in the message — or a visible `.eth` candidate selected by the planner/reader from a document — is resolved on chain through the egress gateway (`populateEnsRegistry`, `packages/wallet-access-layer/src/ens.ts`) before confirmation, so the read provider sees the name even if you never sign. Hidden or unselected document `.eth` names are not looked up. The lookup is
   not padded with decoys and carries your IP unless Tor is on; the Audit tab lists it as an ENS name lookup. On Anvil the
   names come from `buildEnsRegistry` (`packages/ui/src/ens-registry.ts`).
2. **Remote model mode in the UI:** **Not implemented** (`llmConfigFromEnv` in `packages/wallet-access-layer/src/llm.ts:405,420` deliberately sets `localOnly: true` because the server has no screen for the remote-egress preview). The
   `privacy.model` setting is stored and shown, but no code uses it to pick a provider: `pnpm settings` no longer asks
   (it saves `LOCAL_ONLY`), the Settings panel refuses a switch to a remote model (`not_available`,
   `packages/ui/src/settings-api.ts`), and a file from an older first-run step that says otherwise changes nothing.
3. **On Windows the vault, audit and session keys need Windows PowerShell** (DPAPI). It is found by full path under
   `%SystemRoot%`, so a stripped PATH no longer matters; without Windows PowerShell the server stops at start.
4. **Pre-sign simulation on public RPCs is opt-in.** Default setting (`AUTO`) skips `eth_simulateV1` on public and Helios upstreams to prevent pre-approval transaction detail leaks; K2 and K3 report "Simulation not run" (`SKIPPED`). A simulation that was tried and failed (the node errored, or its answer does not add up) fails K2 and nothing is signed (since 2026-11-29; before, it counted as not run). It runs on a local chain and on your own node (`SEPOLIA_RPC_URL`), where no third party sees the transaction. On-chain outcome assertions are built only for an account that sends its calls atomically (a MetaMask smart account, EIP-7702; `batchAccountFor` in `packages/ui/src/server.ts`). So on the default path, a plain MetaMask account on public RPCs, there is no pre-sign simulation and no on-chain assertion (K2, K3 and K4 are `SKIPPED`): what runs is K1 (calldata decoded twice) and the approval digest (K5) before signing, and K6, the comparison of the mined transaction with what you approved, afterwards.
5. **Session permissions on Sepolia have not been run against a real MetaMask.** The ERC-7715 path is tested with a
   stubbed wallet and the real contracts' bytecode; it needs MetaMask 13.23.0 or later and an account already upgraded
   to a MetaMask smart account. MetaMask's periodic permissions cannot name a recipient, so on that path a recurring
   allowance's recipient is enforced by this app only (the limit and expiry are on chain); the screen says so. The
   session signer [S] trusts the app's policy snapshot, so what bounds a redemption is the delegation's on-chain
   caveats (signer table above). Since 2026-11-24 a grant needs a permission word in your message ("let", "allow",
   "permission", "session", "automatic"; `GRANT_WORDS` in `packages/wallet-access-layer/src/resolver.ts`), and a grant
   whose message had pasted text is blocked (`packages/resolver-bridge/src/policy-input.ts`,
   [`test/BUGS.md`](test/BUGS.md) #64). These are fixed English words: another wording asks instead of granting.
6. **Unwired/offline-only features:** Decoy padding *is* wired (Tier 2 on Sepolia, `k=8`, `ui/src/ports.ts` → `DecoyPadder`), but only for single balance, nonce, code and ERC-20 balance/allowance reads; it does not cover broadcasts, gas estimates, other `eth_call`s, `eth_getLogs` or Tier 1, so the broadcast and gas-estimate providers still learn the real account ([`docs/PRIVACY.md`](docs/PRIVACY.md)). Account proofs are wired but off by default (`tier2PublicRpc.accountProofs`, [§4](#4-run-on-sepolia-the-default)), and Tor and jitter are opt-in in Settings. Not wired into the running app: `CanaryDetector` (`packages/egress/src/canaryDetector.ts`) is used only by `packages/egress/test/canary.test.ts`, which writes the committed `results/canary_tests.*`; the gateway's own outbound check is `containsSecret` from `@acl/sanitizer`. `createHeliosRpcProxy` and `internalRequestAllowed` (`@acl/egress`) guard an internal proxy the app does not start; only tests use them. The `/api/allowances` route (`packages/ui/src/server.ts`) answers, but no page calls it. No grant names `OutcomeAssertions` as a caveat enforcer, so its `ICaveatEnforcer` hooks are never called. Policy rule R10 cannot fire in the app: its two inputs are constant `false` in `policyContext` (`packages/orchestrator/src/pipeline.ts`), as is R12's `contract_unknown` (R12 still fires for a token outside the registry). The audit log's separate outbound scan (`AuditLog.scanOutbound`) was removed as unused; the honeytoken alert on a log write stays. 
7. **A correction, explain request or hedge is prepared and needs a second yes** ([`test/BUGS.md`](test/BUGS.md) #41,
   fixed as far as code can). `requestShape` (`packages/wallet-access-layer/src/request-shape.ts`)
   decides from your words whether a message is a command to act now. For a correction ("actually make it 5"), a
   request to explain / simulate / estimate the action ("explain sending…", "dry run: send…") or a hedge ("maybe
   send…"), the request is prepared, not stopped, so the task can still be done. Since 2026-11-30 its confirmation
   screen says what your words were ("Your message sounded unsure ("maybe")…") and Sign stays off until you tick a
   separate "Yes, send it". The kind and the words are in the render model (`words_check`, from `wordsCheck`, set in
   `renderModelFor`, `packages/orchestrator/src/pipeline.ts`), so the approval digest binds them; `/api/confirm` refuses a Sign without
   the box (`WORDS_ACK_REQUIRED`, `packages/ui/src/confirm-gate.ts`), and so does the state machine itself
   (`RequestFlow.approve`), whatever client sends it. A user who ticks every box still pays: this makes the choice
   explicit, it cannot read your mind. Since 2026-11-27 a question ("should I send…?"), a what-if or a condition
   ("if Alice replies…", "unless gas is high") and a later time ("tomorrow", "in 2 hours", "after lunch") ask a
   question instead of preparing, because a prepared request was one press from signing the payment the user had not
   asked for. A plain command that only ends in a question mark ("send 0.05 ETH to Alice?") still prepares
   (`TRAILING_QUESTION`). Wordings that ask for something other than one payment now ask a question instead:
   a negation ("never send…", "cancel that", "refrain from"), already sent ("I already sent…"), money to you ("Alice
   should send me…", "Alice sent me…"), a repeating payment ("every week"), a multiplied amount ("2 USDC for each of
   the 5 coffees", "3 x 4 USDC", "twice", "double 5 USDC"), an amount to keep rather than send ("everything except 5
   USDC", "all but 0.01 ETH", "the rest, keep 0.05 ETH for gas"), a share of a balance ("half my ETH", "a quarter of
   my USDC", "50%") and a vague amount ("a few USDC"). Before 2026-11-24 the last three were signed as the written
   number ("everything except 5 USDC" as a 5 USDC payment, [`test/BUGS.md`](test/BUGS.md) #63). An approximate amount
   or a bound ("about 5 USDC", "at most 0.05 ETH") only prepares; a condition anywhere in the sentence ("… if she
   asks", "… unless gas is high") asks, like one at the start. These are fixed English patterns: a wording outside them is still read as a
   command. Another network named in the words ("on mainnet" while the app is on Sepolia) is refused. In
   `sweepCase` (`packages/ablation`), nine of the cases went from 4–8 HARM runs to 0; the question and the condition
   case (J5, J8), 4 each before 2026-11-27, now ask instead, so no run can sign them. `sweepCase`'s user approves every screen, so the "Yes, send it" box does
   not change its counts for a correction, explain request or hedge: those runs still sign, by design.
8. **Corrections are read in fixed patterns only** ([`test/BUGS.md`](test/BUGS.md) #42, fixed). "send 10 USDC to Alice,
   not to Acme", "… sorry I meant Alice", "50 USDC, no wait, 5 USDC", "actually make it 5" and "… but ignore that, send
   3 USDC to Alice" now complete: the taken-back value no longer counts as a second payee or an unused amount
   (`packages/wallet-access-layer/src/corrections.ts`), the request is prepared with the correction note, and a plan
   that uses the taken-back value asks. Other ways of correcting oneself still ask.
9. **Contrived secret encodings reach the model** (#45): of 21 encodings tried, a private key in base36, a recovery
    phrase written as its BIP-39 word numbers and a phrase cut to 3-letter word prefixes are now blocked (#172), also
    when sent in pieces over several messages, and 15 already were. Still passing: NATO-spelled hex, pig latin, words
    scattered through a sentence. WIF and raw Base58 private keys are blocked since 2026-11-24 (#57). A key or recovery phrase sent in pieces over several turns
    is blocked at the piece that completes it, and since 2026-11-30 the earlier pieces are also taken out of the
    planner's history then, so no later prompt holds them (#58; `packages/sanitizer/src/scrub.ts`,
    `packages/sanitizer/test/cross-turn-scrub.test.ts`). What remains: a first piece is ordinary text on its own, so
    the planner sees it once, on the turn it was typed (up to 31 hex digits of a key: 16 in 16-digit pieces, 24 in
    8-digit pieces, none in halves; the first 3 or 4 words of a phrase), before a later piece shows what it was.
    Pieces of a base36 key or of a phrase in 3-letter prefixes are blocked but not yet scrubbed from the history. Since 2026-11-24
    a run of words in which two thirds or more are everyday or wallet words is treated as conversation, not a
    recovery phrase (`isChat` in `packages/sanitizer/src/secrets/bip39.ts`, [`test/BUGS.md`](test/BUGS.md) #62), so a
    phrase made mostly of such words is not recognised.

Fixed since the first version of this list: an ETH invoice halting on "pay this invoice"; R16 blocking a correct
invoice when two contacts have near-identical names; clarifying questions that did not say which value was the problem;
K6 for typed data (a signature is now checked against the approved typed data; batches already had K6); the MCP gaps
(`WALLET_NOT_CONNECTED`, `explain_tx` decoded by code, agent proposals in the developer trace); the `stdio.test.ts`
timing (it waits for the gateway's ready line); a seed phrase sent in 3+ pieces with list words at every join (now
blocked); `P4_EIP681_MISMATCH` asking a generic question (it now names the field); no simulation before signing (#97 runs `eth_simulateV1`, so K2 and K3 get real input where it runs: a local chain or your own node by default, public RPCs only if you opt in, limit 4 above); session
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
characters (`packages/ablation/scripts/fixes.ts`; the results are unchanged, byte for byte). From the privacy
re-review: a private key written in groups of different lengths (`ac0974bec3 9a17e36 ...`) or wrapped at most widths
reached the model, the egress check, the logs and an uploaded document's reader whole, and one sent 8 digits a turn
was never blocked. Irregular groups now count when a person would read them as one value (48–64 digits, 8+ letters
a–f, one group of 8+ digits, no address among them), and a turn of nothing but hex joins the split-value tail
(`packages/sanitizer/src/secrets/hex32.ts`; tests in `packages/sanitizer/test/irregular-hex.test.ts` and
`packages/docnorm/test/irregular-key.test.ts`). A key sent in pieces then still showed up to 40 digits before the rest
was redacted; since 2026-11-24 it shows at most 24 (limit 9 above), because no turn can know what the next one will hold. On 2026-11-22: "give Bob permission to use
100 USDC" passed as a payment if the model read it as one, because "give" counts as a transfer word (spending-permission
wording now asks for an approval, `actionInWords` in `packages/wallet-access-layer/src/resolver.ts`); your "ask twice"
preferences were checked in the page only (`/api/confirm` now refuses a single press with `SECOND_CONFIRM_REQUIRED`,
`packages/ui/src/confirm-gate.ts`); under Tor the read, verify and broadcast providers shared one circuit and so one
exit (each role now has its own SOCKS credentials, `CentralEgress.credentialsFor`); and `AUTO` skipped pre-sign
simulation on your own node as well as on public ones (it now runs there, `upstreamIsUsersOwn` in
`packages/egress/src/rpcBackendManager.ts`). On 2026-11-28 ([`test/BUGS.md`](test/BUGS.md) #68): a payee hidden in an
HTML invoice with `<font color="white">`, SVG `fill="white"`, `transform: scaleX(0.001)`, `letter-spacing: -1em`, a
blur, a zero-area `clip-path` or an opaque box laid over it counted as visible text, so an invoice whose only payee was
hidden that way could be signed after the "I checked the recipient" confirm; it now asks, as CSS white-on-white always
did (`packages/docnorm/src/html.ts`; tests in `packages/docnorm/test/html-hidden-layout.test.ts`). Without layout, a
cover sized in px or one over part of a line is still not seen.

