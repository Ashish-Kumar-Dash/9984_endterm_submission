# Heimdall: a user-controlled AI access layer for Ethereum wallets

The user states a request in plain words, for example "send 0.05 ETH to Alice" or "pay this invoice". A **local** AI
model turns the words into a typed plan, but it never sees an address, an amount or a key; it only refers to handles
(`$addr_1`, `$amt_1`). From that point, code performs every step:

1. Code resolves the handles back into real values.
2. A policy engine decides whether the request may proceed, must be confirmed by the user, or is blocked.
3. Code builds the transaction, and an independent verifier decodes it again.
4. The user approves **one exact digest** on the confirmation screen.
5. **The user's own wallet** (MetaMask) signs. After mining, the app checks that the mined transaction matches what the
   user approved.

**The model has no authority at any step.** The team holds no key and runs no server or service in the request path.

## Where things are

| Path                                                                | What                                                                                                                      |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| [`docs/components.md`](components.md)                               | Every component, existing or built by the team, and what each can **see** and **sign**                                    |
| [`docs/failure_analysis.md`](failure_analysis.md)                   | Reproduced failures, their technical causes, fixes compared under the same conditions, remaining weaknesses               |
| [`diagram/9984_architecture.svg`](../diagram/9984_architecture.svg) | Architecture: components, signing controls, information flows. Editable source in [`diagram/source/`](../diagram/source/) |
| [`tests/`](../tests/README.md)                                      | Test runners and results (failures included), mapped to the five required categories                                      |
| `demo/`                                                             | The demo video (not in the repository yet)                                                                                |
| [`source/`](../source/)                                             | The complete system: a pnpm workspace of TypeScript packages, run directly with no build step                             |
| [`source/README.md`](../source/README.md)                           | The full manual: every environment variable, troubleshooting, the directory map, known limits                             |
| [`source/docs/README.md`](../source/docs/README.md)                 | Index of the deeper docs: architecture, privacy, security, session permissions, MCP, testing                              |

## Getting the code

The repository is private: you need collaborator access to `Ashish-Kumar-Dash/9984_endterm_submission` and a GitHub
sign-in (`gh auth login`, Git Credential Manager, or SSH).

```bash
git clone https://github.com/Ashish-Kumar-Dash/9984_endterm_submission.git
cd 9984_endterm_submission
```

To install only the `heimdall` CLI with one command, see [`source/installer/README.md`](../source/installer/README.md).

**Run all commands below inside `source/`:**

```bash
cd source
```

---

## 1. Dependencies

| Need                                            | Why                                                                                                                                                          | Check                    |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------ |
| **Node 24.15 or newer, below 27**               | Runs the TypeScript sources directly                                                                                                                         | `node --version`         |
| **pnpm 10.18.0** (pinned)                       | Installs and runs everything. On Node 24: `corepack enable`. On Node 25+: `npm install -g corepack`, then `corepack enable`; or `npm install -g pnpm@10.18.0` | `pnpm --version`         |
| **llama.cpp** (`llama-server`)                  | Runs the local model. Windows: `winget install llama.cpp`; macOS: `brew install llama.cpp`                                                                   | `llama-server --version` |
| **A GGUF model file**                           | Tested with **Qwen3-4B-Instruct-2507, Q4_K_M** (2.33 GB). Runs on a CPU-only laptop. Search Hugging Face for "Qwen3-4B-Instruct-2507-GGUF"                   | the file exists          |
| **MetaMask** with Sepolia test ETH              | Sepolia only. MetaMask signs; the app never holds a key. **Use a test account only**                                                                         | —                        |
| **Foundry** (`anvil`, `cast`), optional         | `anvil` for the local chain; `cast` is the verifier's second decoder. Without it, an in-process ethers decoder is used instead                               | `anvil --version`        |
| **Tor**, optional (Sepolia privacy mode)        | Hides your IP from RPC providers when Settings → _Through Tor_ is chosen. Not installed by `pnpm install`. Windows: `tor.exe --SocksPort 127.0.0.1:9050` from the Tor Expert Bundle, or Tor Browser's `Browser\TorBrowser\Tor\tor.exe` (the app finds it there and starts it; Tor Browser alone listens on 9150, not 9050); macOS: `brew install tor`; Linux: `sudo apt install tor`. Details: [`source/README.md`, Optional tools](../source/README.md#optional-tools) | `tor --version`          |
| **Windows only:** Windows PowerShell (built in) | Protects the vault, audit and session keys with DPAPI                                                                                                        | —                        |

To list what this machine has and what is missing, run:

```bash
pnpm install
pnpm run doctor
```

(Use `pnpm run doctor`, not `pnpm doctor`: the short form runs pnpm's own built-in command.)

**Choose the smallest setup for what is to be checked:**

| Goal                                                | Needs                             | Commands                                                                                                                   |
| --------------------------------------------------- | --------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Fresh laptop, nothing installed                     | Nothing                           | `scripts\setup.ps1` (Windows) or `sh scripts/setup.sh`, then `pnpm heimdall` in a new terminal (below)                     |
| Guided one-command setup & launch (recommended)     | Node, pnpm                        | `pnpm install`, `pnpm heimdall`                                                                                            |
| Run the tests and the attack table                  | Node, pnpm                        | `pnpm install`, `pnpm test`, `pnpm ablation`                                                                               |
| Reproduce the failures in one command               | Node, pnpm                        | `pnpm install`, `pnpm repro` (attack table with its cost, exhaustive sweeps, bugs 45, 58, 111)                                    |
| Click through the app with no model                 | + Foundry                         | `pnpm anvil`, `pnpm anvil:setup`, `node --conditions=acl-test-build packages/ui/src/server.ts anvil --stub`, `pnpm app:ui` |
| The app with the real model on a local chain        | + llama.cpp and the GGUF          | §2, then §4 (or `pnpm heimdall`)                                                                                           |
| The app on Sepolia                                  | + MetaMask with Sepolia ETH       | §2, then §3 (or `pnpm heimdall`)                                                                                           |
| Everything in one container, nothing else installed | Docker (linux/amd64) and the GGUF | §5                                                                                                                         |

**Fastest way to run (`pnpm heimdall`):**

```bash
pnpm install
pnpm heimdall
```

Heimdall is an interactive terminal launcher that checks your machine, walks you through choosing GPU/CPU/Docker/Stub mode and installing any missing tools (`llama.cpp`, Ollama, Foundry, or the GGUF model), writes your config, and starts the model, gateway, and web UI together from one terminal. On later runs it opens a menu to launch immediately, run diagnostics (`Doctor`), or change settings. Use §2–§4 below if you prefer to configure `.env` and run each process manually.

**Fresh laptop, without Node or pnpm:** run the setup script first. It installs Node 24, pnpm 10.18.0, the workspace
packages, Foundry, llama.cpp, the default model (Qwen3-4B Q4_K_M, 2.33 GB, into `~/.acl/models`) and the web UI
bundle, skipping what is already there, so it is safe to re-run:

```bash
# Windows (PowerShell)
powershell -ExecutionPolicy Bypass -File scripts\setup.ps1
# macOS / Linux
sh scripts/setup.sh
```

When it prints `All set`, open a **new** terminal (so the new `PATH` applies), `cd source`, and run `pnpm heimdall`.
Tor, Docker and MetaMask are not installed by it. Step-by-step details and failure handling:
[`source/README.md`, Quick start](../source/README.md#quick-start-heimdall-interactive-cli).

---

## 2. Configure the model

```bash
cp .env.example .env
```

Then edit `.env` (it is gitignored) and set two values:

| Variable          | Set it to                                                                                                                                                                                 |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ACL_LLAMA_MODEL` | The full path to the `.gguf` file, with forward slashes (`C:/Users/you/models/qwen3-4b-instruct-2507-q4_K_M.gguf`)                                                                        |
| `ACL_LLM_API_KEY` | A long random string, e.g. the output of `node -e "console.log(crypto.randomUUID()+crypto.randomUUID())"`. `llama-server` is started with it, so that no other local program can use the model |

Ollama also works (`ACL_LLM_PROVIDER=ollama`, `ACL_LLM_URL=http://127.0.0.1:11434`,
`ACL_LLM_MODEL=qwen3:4b-instruct-2507-q4_K_M`): run `ollama pull qwen3:4b-instruct-2507-q4_K_M` and omit `pnpm llama`.
To keep the model off the C: drive, set `OLLAMA_MODELS` (e.g. `D:/ollama/models`) before pulling. The on-chain campaign
([`source/test/onchain-campaign/`](../source/test/onchain-campaign/README.md)) still expects Ollama. The app refuses any
model server that is not on `127.0.0.1`. Details for every provider:
[`source/docs/model-providers.md`](../source/docs/model-providers.md).

---

## 3. Run on Sepolia (the default)

Open three terminals in `source/`:

```bash
pnpm llama        # 1. the local model on 127.0.0.1:8080; wait for "server is listening"
pnpm app:server   # 2. the API server; prints the UI link with a one-time launch token
pnpm app:ui       # 3. the web UI
```

Open the printed `http://127.0.0.1:5173/#token=…` link in a browser that has MetaMask, and select **Connect MetaMask**.

**Recommended once, for the demo:** in MetaMask, edit the Sepolia network and set its RPC URL to
`http://127.0.0.1:8545` (the app's local checking gateway), so that the wallet's own traffic is also checked and
recorded. In the same settings, turn off MetaMetrics, Smart Transactions and Token Auto-Detection.

**Own node (optional).** Set `SEPOLIA_RPC_URL` in `.env` to a Sepolia node operated by the user. It then becomes the
**only** upstream, and no public provider is contacted. Without it, two public providers cross-check every state read.

---

## 4. Run on a local Anvil chain

```bash
pnpm anvil          # terminal 1
pnpm anvil:setup    # once per Anvil start: deploys and funds 6 test tokens
pnpm app:anvil      # terminal 2: signs with Anvil's public test account, no MetaMask needed
pnpm app:ui         # terminal 3
```

The contacts start with Alice and Bob.

**Example requests:** "Send 0.05 ETH to Alice" · "Pay Bob 25 USDC" · "Approve
0x000000000022D473030F116dDEE9F6B43aC78BA3 to spend 50 USDC" · "Send 0.3 ETH to Alice" (over the 0.1 ETH default, so it
asks) · "explain sending 0.05 ETH to Alice" (prepared, not sent: signing it needs Sign this request and then a separate "Yes, send it") · attach an invoice PDF and write "pay this invoice in
ETH" · paste a seed phrase (blocked before the model sees it).

---

## 5. Everything in Docker

```powershell
$env:ACL_MODELS_DIR = "<folder with the .gguf>"; $env:ACL_MODEL_NAME = "<its file name>"
docker compose -f docker/compose.yml up --build
```

Then open the `#token=` link from `docker logs mp2-acl`. The container runs the API server, the UI, Anvil,
`llama-server`, Helios and Tor (CPU only), and starts on Anvil (set `ACL_NETWORK=sepolia` for Sepolia). Only ports 5173 and
8545 are published, and only on the host's `127.0.0.1`. With no model it starts in `--stub` mode.

---

## 6. Tests

```bash
pnpm test           # unit, integration and end-to-end tests
pnpm typecheck
pnpm adversarial    # only the adversarial tests, grouped by target
pnpm ablation       # the layer-by-layer attack table
pnpm repro          # the failures in one command: attack table with cost, exhaustive sweeps, bugs 45, 58, 111
```

The test runners and `pnpm test` start one Vitest worker per 4 GB of RAM, at most one per core but one (`maxWorkers`
in [`source/vitest.config.ts`](../source/vitest.config.ts)): 3 on a 16 GB laptop. If workers still exit with code
`0xC0000142` (Windows could not start another worker; seen with under 1 GB free), close memory-heavy programs such
as a running model, or lower the cap: `pnpm exec vitest run --maxWorkers=2`. Tests that need `anvil` are skipped
without Foundry.

The test runners, the results file (failures included) and the map from each required category (legitimate,
ambiguity, information extraction, action tampering, malicious external content) to its tests are in
[`tests/README.md`](../tests/README.md). How the tests are organised, and what each one needs, is in
[`source/docs/testing.md`](../source/docs/testing.md). What a reviewer can re-run, and what each run should print, is in
[`source/docs/reproducing.md`](../source/docs/reproducing.md).

---

## 7. Resource usage

Unless a row states otherwise, the measurements were taken on a laptop with an Intel Core i5-13420H (8 cores,
12 threads), 15.7 GB RAM and integrated graphics only, running Windows 11 and Node 24.22.1. Model:
Qwen3-4B-Instruct-2507 Q4_K_M, served by Ollama (which runs it with llama.cpp).

| What                                                                        | Measured                                                                     |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Model file on disk                                                          | 2.33 GB                                                                      |
| Model process memory, loaded                                                | 3.1 GB                                                                       |
| GPU                                                                         | Not needed. Everything below is CPU only                                     |
| One planner call, cold (model load + 1,282-token prompt + 105-token answer) | 65 s                                                                         |
| The same call, warm (prompt cached)                                         | 17 s                                                                         |
| One chat request end to end through the real server, CPU | about 28.5 s on average (50-test slice) |
| One request on a laptop GPU (RTX 3050) vs CPU                               | about 4 s vs 45 s (team measurement on another laptop; no result file)       |
| All checking layers together (policy, verifier, …), per request             | about 11 ms ([`COSTS.md`](../source/test/COSTS.md))                          |
| `pnpm install` (cold store)                                                 | 3–4 min                                                                      |
| `pnpm test`                                                                 | 235 s on an idle machine; about 19 min with `--maxWorkers=3` on a loaded one |
| `pnpm typecheck`                                                            | 16 s                                                                         |
| `pnpm ablation`                                                             | 17.7 s (760 runs)                                                            |
| `pnpm repro`                                                                | 1.5–3.5 min on a 16-core machine, by load (91 s idle, 198 s busy); `--quick` 16 s idle|
| The 50-test on-chain slice with the real model                              | about 25 min on a CPU                                                        |
| The full on-chain campaign (2,468 document tests)                           | 11.5 h on an RTX 3050 laptop GPU                                             |

**No network service is required for the core flow.** On Anvil, nothing leaves the machine. On Sepolia, the only
outside parties are the RPC providers (or the user's own node) and the public chain. What each one sees is listed in
[`components.md`](components.md#1-existing-components-used) and in
[`source/docs/PRIVACY.md`](../source/docs/PRIVACY.md#who-sees-what-by-party).

---

## 8. Data safety

Only test accounts and synthetic data are used: Anvil's public test keys, and test accounts on Sepolia. No real private
key, seed phrase or personal information is in any file. The seed phrases and keys that appear in tests are public test
vectors or made up to probe the secret detectors.

## 9. Common problems

| Symptom                                             | Fix                                                                                   |
| --------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Unclear which dependency is missing                 | `pnpm run doctor`                                                                     |
| `pnpm` not recognised                               | `corepack enable` (Node 24), or `npm install -g pnpm@10.18.0`                         |
| "LLM planner encountered an error" on every request | Start `pnpm llama` in its own terminal. Restart both after changing `ACL_LLM_API_KEY` |
| `Port 8545 in use`                                  | Stop the other process, or set `ACL_EGRESS_PORT` (1024–65535)                         |
| `EPERM … ui-audit.db`                               | An earlier server is still running. Stop it, then start again                         |
| Each request takes over a minute                    | Leave `ACL_LLAMA_THREADS` unset and keep `ACL_LLM_THINKING=off`                       |

More: [`source/README.md`, Troubleshooting](../source/README.md#troubleshooting).
