# Sepolia Layer: Consolidated Manual Operations Checklist

> **Historical checklist, partly stale (audited 2026-11-20, checked against the code 2026-11-24).** Written for the standalone `sepolia-layer` before it moved to `experiments/sepolia-layer`. Paths are fixed; references to `architecture.md`, `AGENTS.md` and `integration/patches/` point at files that no longer exist (the current design is [`architecture_v3.md`](../../architecture_v3.md)). The running app does not depend on this package; for the app on Sepolia follow the [README](../../README.md#4-run-on-sepolia-the-default). The steps below prepare the `experiments/sepolia-layer` spikes; the repo holds no record that MS-013 to MS-015 (the live smoke run and the two rehearsals) were carried out, and the session-permission flow has not been run against a real MetaMask on Sepolia (README, known limits).

This document consolidates all manual human operations required for the Sepolia testnet layer into a single, strictly ordered checklist with explicit dependency tracking. Following `architecture_v3.md`, autonomous agents are strictly forbidden from handling raw private keys, broadcasting live transactions, or signing public network payloads.

---

## Dependency Graph & Execution Sequence

```mermaid
flowchart TD
    MS001["[MS-001] Create Throwaway Accounts"] --> MS002["[MS-002] Create Foundry Keystore"]
    MS001 --> MS004["[MS-004] MetaMask Install & Privacy Hardening"]
    MS001 --> MS006["[MS-006] Populate Verified Token Registry"]
    MS002 --> MS003["[MS-003] Faucet Funding with Reserve"]
    MS001 --> MS003
    MS003 --> MS005["[MS-005] Upgrade Account via EIP-7702 in MetaMask"]
    MS004 --> MS005
    MS002 --> MS007["[MS-007] CREATE2 Deploy OutcomeAssertions"]
    MS003 --> MS007
    MS007 --> MS008["[MS-008] Verify Contract on Etherscan"]
    MS003 --> MS009["[MS-009] Verify Delegation Framework Bytecode"]
    MS004 --> MS010["[MS-010] Setup Helios & Checking Listener"]
    MS004 --> MS011["[MS-011] ERC-7715 Capability Test"]
    MS005 --> MS011
    MS010 --> MS011
    MS004 --> MS012["[MS-012] OS-Level MetaMask Traffic Capture"]
    MS010 --> MS012
    MS011 --> MS012
    MS005 --> MS013["[MS-013] Live Sepolia Smoke Run"]
    MS006 --> MS013
    MS008 --> MS013
    MS009 --> MS013
    MS010 --> MS013
    MS011 --> MS013
    MS012 --> MS014["[MS-014] Dry Rehearsal 1 (Trial Run)"]
    MS013 --> MS014
    MS014 --> MS015["[MS-015] Dress Rehearsal 2 (Recorded Run)"]
```

---

## Checklist Entries

### [MS-001]: Create Dedicated Throwaway Accounts for Sepolia Testing

- **ID**: `MS-001`
- **Depends on**: None
- **why**: Safety rules prohibit using personal, production, or funded mainnet accounts for development and testing. Dedicated throwaway accounts ensure zero risk of cross-account contamination or inadvertent value loss.
- **exact commands**:
  ```bash
  # Generate fresh throwaway keypairs using cast (displays public addresses only)
  # Account 1: Sepolia Deployer (for Foundry CREATE2 deployment)
  cast wallet new | grep -E "Address:"
  
  # Account 2: Demo User (to be imported into MetaMask for signing)
  cast wallet new | grep -E "Address:"

  # Account 3: Alice (legitimate recipient contact for T1)
  cast wallet new | grep -E "Address:"
  ```
- **expected output**:
  ```text
  Address: 0x... (Deployer)
  Address: 0x... (Demo User)
  Address: 0x... (Alice)
  ```
- **what to paste back**: The three generated public addresses (e.g. Deployer `0x...`, Demo User `0x...`, Alice `0x...`). Never paste private keys, mnemonics, or seeds.
- **which file it unlocks**: Unlocks `MS-002`, `MS-003`, `MS-004`, and `MS-006`.

---

### [MS-002]: Create Foundry Encrypted Keystore for Deployer Account

- **ID**: `MS-002`
- **Depends on**: `MS-001`
- **why**: Agents and scripts must never accept or store raw private keys. Foundry keystores store encrypted keys on disk, unlocked interactively via a password at execution time with `--account sepolia-deployer`.
- **exact commands**:
  ```bash
  # Import the throwaway deployer account into Foundry's encrypted keystore
  cast wallet import sepolia-deployer --interactive

  # Verify the keystore exists and view its public address
  cast wallet list
  ```
- **expected output**:
  ```text
  Enter private key:
  Enter password:
  `sepolia-deployer` keystore was successfully created
  ```
- **what to paste back**: Confirmation that `sepolia-deployer` appears in `cast wallet list` with its public address.
- **which file it unlocks**: `experiments/sepolia-layer/contracts-tooling/RUNBOOK.md` and unlocks `MS-007`.

---

### [MS-003]: Faucet Funding with Gas Reserve for Deployer & Demo User

- **ID**: `MS-003`
- **Depends on**: `MS-001`, `MS-002`
- **why**: Public testnets require gas for deployments and transactions. A minimum reserve is necessary to cover base fees, priority fee spikes, contract creation via CREATE2, and test transactions without running dry.
- **exact commands**:
  ```bash
  # 1. Obtain Sepolia ETH from official faucets:
  #    - Google Cloud Web3 Sepolia Faucet (0.05 ETH / day): https://cloud.google.com/application/web3/faucet/ethereum/sepolia
  #    - Infura Sepolia Faucet (0.5 ETH / day): https://www.infura.io/faucet/sepolia
  #    - Sepolia PoW Faucet: https://sepolia-faucet.pk910.de/
  #
  # Required Reserve:
  #    - Deployer account: >= 0.05 Sepolia ETH
  #    - Demo User account: >= 0.05 Sepolia ETH + Sepolia testnet USDC
  #    - Alice account: No initial balance required

  # 2. Verify account balances via cast (replace with your public address and RPC):
  cast balance $(cast wallet address --account sepolia-deployer) --rpc-url https://ethereum-sepolia-rpc.publicnode.com
  cast balance <DEMO_USER_ADDRESS> --rpc-url https://ethereum-sepolia-rpc.publicnode.com
  ```
- **expected output**:
  ```text
  50000000000000000 [0.05 ether] (or greater)
  ```
- **what to paste back**: Confirmation that both Deployer and Demo User have balances >= 0.05 ETH on Sepolia.
- **which file it unlocks**: Unlocks `MS-005`, `MS-007`, `MS-009`.

---

### [MS-004]: Install MetaMask, Pin to Toolbar & Configure Hardened Privacy Settings

- **ID**: `MS-004`
- **Depends on**: `MS-001`
- **why**: In accordance with architecture §9.1 (I-E10) and §10.2, default consumer wallet settings leak transaction simulation metadata, IP addresses, and browsing activity to remote RPCs and analytics vendors. Hardening these settings isolates wallet communication to our local checking listener.
- **exact commands**:
  ```text
  1. Open a clean browser profile (Chrome or Firefox).
  2. Install the official MetaMask extension (v12.x+) from https://metamask.io/download/.
  3. Pin MetaMask to your browser toolbar for instant access.
  4. Import the Demo User throwaway account generated in MS-001.
  5. Open MetaMask Settings and apply the following hardening configuration:
     a. Settings -> Advanced:
        - Toggle OFF "Turn on MetaMetrics" (telemetry and analytics).
     b. Settings -> Security & Privacy:
        - Toggle OFF "Smart Transactions" (prevents remote Infura simulation before policy approval).
        - Leave "Phishing Detection" ON. An earlier version of this step turned it off; that removes MetaMask's phishing warnings for a small privacy gain, and the README and `docs/user-settings.md` §4 recommend keeping it.
        - Toggle OFF "Auto-detect tokens" (prevents background balance leakage).
        - Toggle OFF "Show balance and token price data" (prevents price API queries).
        - Ensure "Show incoming transactions" is set to Minimal / Off.
     c. Settings -> Networks:
        - Ensure Sepolia Testnet is enabled and visible.
  ```
- **expected output**:
  MetaMask settings confirm: MetaMetrics disabled, Smart Transactions disabled, third-party token detection disabled, and network set to Sepolia.
- **what to paste back**: Confirmation that MetaMetrics, Smart Transactions, token auto-detection and price data are disabled in MetaMask, and that Phishing Detection is still on.
- **which file it unlocks**: Unlocks `MS-005`, `MS-010`, `MS-011`, `MS-012`.

---

### [MS-005]: Upgrade User Account to EIP-7702 Smart Account via MetaMask

- **ID**: `MS-005`
- **Depends on**: `MS-003`, `MS-004`
- **why**: Architecture §5.9 item 5 (v2.1 M5) utilizes atomic batch execution (`wallet_sendCalls`) and OutcomeAssertions framing. Upgrading the user's EOA via MetaMask's native Smart Account flow sets the account's code to MetaMask's smart account implementation (`EIP7702StatelessDeleGatorImpl`, `0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B`) without altering account custody. Without the upgrade the app still works: it sends one plain transaction with no on-chain assertion.
- **exact commands**:
  ```text
  1. In MetaMask, open Account Details for Demo User.
  2. Select "Upgrade to Smart Account" (or "Enable Advanced Delegation / Smart Features").
  3. Review the on-chain delegation transaction and confirm the signature prompt.
  4. Wait for transaction inclusion on Sepolia.
  5. Verify account state on Sepolia Etherscan:
     https://sepolia.etherscan.io/address/<DEMO_USER_ADDRESS>
     Observe the bytecode header delegation prefix (0xef0100...) followed by the address of EIP7702StatelessDeleGatorImpl
     (0x63c0...E32B), not the DelegationManager.
  ```
- **expected output**:
  Sepolia Etherscan displays account with EIP-7702 delegation designation or code delegation pointer.
- **what to paste back**: The upgrade transaction hash and Sepolia Etherscan verification link.
- **which file it unlocks**: `experiments/sepolia-layer/src/capabilities.ts` and unlocks `MS-011`, `MS-013`.

---

### [MS-006]: Populate and Validate Verified Sepolia Token Registry

- **ID**: `MS-006`
- **Depends on**: `MS-001`
- **why**: Autonomous agents must never invent contract addresses. The template at `experiments/sepolia-layer/data/sepolia.tokens.template.json` contains `null` addresses. A human operator must copy it, populate verified addresses from official issuers, and run the validator.
- **exact commands**:
  ```bash
  # 1. Copy template to active configuration
  cp experiments/sepolia-layer/data/sepolia.tokens.template.json experiments/sepolia-layer/data/sepolia.tokens.json

  # 2. Populate verified token entries:
  #    USDC (6 decimals): 0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238 (Official Circle Sepolia Testnet)
  #    WETH (18 decimals): 0x7b79995e5f793A07Bc00c21412e50Ecae098E7f9 (Canonical WETH9 Sepolia)

  # 3. Execute the automated validation checker
  pnpm --filter sepolia-layer sepolia:check-registry
  ```
- **expected output**:
  ```text
  [Check Registry] Validating Sepolia token registry...
  [Check Registry] Successfully validated 2 tokens for Sepolia (11155111):
    - USDC   | Decimals:  6 | Address: 0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238
    - WETH   | Decimals: 18 | Address: 0x7b79995e5f793A07Bc00c21412e50Ecae098E7f9

  SUCCESS: Token registry validation passed: all 2 token entries are verified, EIP-55 checksummed, and chainId matched.
  ```
- **what to paste back**: Terminal confirmation showing both tokens validated with checksummed addresses.
- **which file it unlocks**: `experiments/sepolia-layer/src/registry.ts` and unlocks `MS-013`.

---

### [MS-007]: Execute CREATE2 Deterministic Deployment of OutcomeAssertions Contract

- **ID**: `MS-007`
- **Depends on**: `MS-002`, `MS-003`
- **why**: OutcomeAssertions must be deployed to Sepolia using a fixed salt via the canonical CREATE2 factory (`0x4e59b44847b379578588920cA78FbF26c0B4956C`) so its address matches the predicted address `0x6d91041Fc0418b997F16938Dd899432C7f3321Fc`. That address is only predicted for a build byte-identical to the committed `data/OutcomeAssertions.artifact.json` (solc 0.8.38); `foundry.toml` now pins `solc_version = "0.8.38"`, but the contract source has changed since that artifact was committed, so a build of today's source predicts another address. The app does not use it: `SEPOLIA_CONFIG.outcomeAssertionsAddress` is `0x1495188052DeeF78c8772e438173419c7534bD21`. The script also has a broken import (`../../assertions/...` no longer resolves from `experiments/`); see `contracts-tooling/RUNBOOK.md`.
- **exact commands**:
  ```bash
  # Ensure SEPOLIA_RPC_URL is set
  export SEPOLIA_RPC_URL="https://ethereum-sepolia-rpc.publicnode.com"

  # Run the deterministic Foundry deployment script with encrypted keystore
  forge script experiments/sepolia-layer/contracts-tooling/DeployOutcomeAssertions.s.sol \
    --rpc-url $SEPOLIA_RPC_URL \
    --account sepolia-deployer \
    --broadcast \
    -vvvv
  ```
- **expected output**:
  ```text
  Predicted OutcomeAssertions address: 0x6d91041Fc0418b997F16938Dd899432C7f3321Fc
  Deployed OutcomeAssertions address: 0x6d91041Fc0418b997F16938Dd899432C7f3321Fc
  ON-CHAIN EXECUTION COMPLETE & SUCCESSFUL.   (printed by forge)
  ```
- **what to paste back**: The deployment transaction hash and confirmation that the deployed address equals `0x6d91041Fc0418b997F16938Dd899432C7f3321Fc`.
- **which file it unlocks**: Unlocks `MS-008`.

---

### [MS-008]: Verify OutcomeAssertions Contract on Etherscan & Record Deployment Manifest

- **ID**: `MS-008`
- **Depends on**: `MS-007`
- **why**: Architecture requires contract source verification on public block explorers so users and verifiers can inspect bytecode transparency. The deployment record must be written to `experiments/sepolia-layer/deployments/sepolia.json` and validated.
- **exact commands**:
  ```bash
  # 1. Verify source code on Sepolia Etherscan (if not already verified by forge broadcast)
  forge verify-contract \
    0x6d91041Fc0418b997F16938Dd899432C7f3321Fc \
    packages/assertions/contracts/OutcomeAssertions.sol:OutcomeAssertions \
    --chain-id 11155111 \
    --compiler-version 0.8.38 \
    --num-of-optimizations 200 \
    --etherscan-api-key $ETHERSCAN_API_KEY \
    --watch

  # 2. Copy deployment template and record deployed address & transaction hash
  cp experiments/sepolia-layer/deployments/sepolia.template.json experiments/sepolia-layer/deployments/sepolia.json
  
  # Populate deployments/sepolia.json with:
  #   OutcomeAssertions address: 0x6d91041Fc0418b997F16938Dd899432C7f3321Fc
  #   transactionHash: <DEPLOYMENT_TX_HASH>
  #   verified: true

  # 3. Execute automated deployment verification check
  pnpm --filter sepolia-layer sepolia:check-deployments
  ```
- **expected output**:
  ```text
  [Check Deployments] Validating Sepolia deployment records...
  [Check Deployments] Querying on-chain code via configured RPC endpoint...
  [Check Deployments] Successfully validated deployments for Sepolia (11155111):
    - OutcomeAssertions    | Address: 0x6d91041Fc0418b997F16938Dd899432C7f3321Fc | Verified: true

  SUCCESS: Sepolia deployment manifest is valid.
  ```
- **what to paste back**: Terminal output confirming `OutcomeAssertions` validated with bytecode confirmed on-chain.
- **which file it unlocks**: `experiments/sepolia-layer/src/deployments.ts` and unlocks `MS-013`.

---

### [MS-009]: Verify Canonical MetaMask Delegation Framework Bytecode on Sepolia

- **ID**: `MS-009`
- **Depends on**: `MS-003`
- **why**: Runtime delegation features depend on the MetaMask Delegation Framework contracts (DelegationManager, DeleGator implementations, Caveat Enforcers). On-chain bytecode must be verified to exist before relying on delegation or caveat enforcement.
- **exact commands**:
  ```bash
  # Execute the read-only framework bytecode verification tool
  pnpm --filter sepolia-layer check-framework
  ```
- **expected output**:
  ```text
  ========================================================================
   MetaMask Delegation Framework On-Chain Verification (Sepolia: 11155111)
  ========================================================================
  [Check Framework] Querying live Sepolia RPC for on-chain bytecode...

  Contract Name              | Address                                     | Code Length | Code Hash
  --------------------------------------------------------------------------------------------------------------
  DelegationManager          | 0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3  | ... B       | 0x... [OK]
  DelegationManager_v1_3     | 0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3  | ... B       | 0x... [OK]
  AllowedTargetsEnforcer     | 0x7F20f61b1f09b08D970938F6fa563634d65c4EeB  | ... B       | 0x... [OK]
  AllowedMethodsEnforcer     | 0x2c21fD0Cb9DC8445CB3fb0DC5E7Bb0Aca01842B5  | ... B       | 0x... [OK]
  ...
  SUCCESS: All verified MetaMask Delegation Framework contracts have deployed bytecode on Sepolia.
  ```
- **what to paste back**: The terminal table showing non-empty bytecode and code hashes for all framework contracts.
- **which file it unlocks**: `experiments/sepolia-layer/src/frameworkAddresses.ts` and unlocks `MS-013`.

---

### [MS-010]: Set Up Sepolia Helios Consensus Light Client & Local Checking Listener

- **ID**: `MS-010`
- **Depends on**: `MS-004`
- **why**: Helios verifies RPC responses against Ethereum consensus without requiring a full node. Running Helios on internal port 8546 behind our hardened checking listener (port 8545) enforces DNS-rebinding protection and blocks unauthorized origins. Pointing MetaMask at `http://127.0.0.1:8545` ensures every RPC query is verified and hardened.
- **As built (the app, not this spike)**: `pnpm app:sepolia` needs none of the commands below. Where a `helios` binary is on PATH or in `~/.helios/bin` (there is no Windows build), `RpcBackendManager` starts it itself on `127.0.0.1:8546` and fetches the checkpoint; otherwise the gateway runs on public providers, cross-checked. The app reads neither `SEPOLIA_CONSENSUS_RPC_URL` nor `SEPOLIA_CHECKPOINT`; only `experiments/sepolia-layer/src/helios.ts` does. In the app, `SEPOLIA_RPC_URL` means your own node, and a URL on one of the built-in public providers (such as the publicnode one below) is ignored (`resolveOwnNode` in `packages/ui/src/ports.ts`). Helios's own port has no guard in front of it (`docs/compromised-device.md`).
- **exact commands**:
  ```bash
  # 1. Fetch fresh finalized checkpoint root from Sepolia Beacon API
  CHECKPOINT_ROOT=$(curl -s https://ethereum-sepolia-beacon-api.publicnode.com/eth/v1/beacon/states/finalized/root | grep -o '0x[a-fA-F0-9]\{64\}')
  echo "Verified Checkpoint: $CHECKPOINT_ROOT"

  # 2. Configure .env.sepolia (nothing in sepolia-layer loads this file; export the same variables in your shell) with consensus and execution endpoints
  # Nimbus: publicnode's beacon API answers 404 to Helios's light-client bootstrap, and Lodestar's head lags up to an epoch
  echo "SEPOLIA_CONSENSUS_RPC_URL=http://unstable.sepolia.beacon-api.nimbus.team" >> experiments/sepolia-layer/.env.sepolia
  echo "SEPOLIA_RPC_URL=https://ethereum-sepolia-rpc.publicnode.com" >> experiments/sepolia-layer/.env.sepolia
  echo "SEPOLIA_CHECKPOINT=$CHECKPOINT_ROOT" >> experiments/sepolia-layer/.env.sepolia

  # 3. Start Helios on internal port 8546:
  #    helios ethereum --network sepolia --consensus-rpc http://unstable.sepolia.beacon-api.nimbus.team --execution-rpc https://ethereum-sepolia-rpc.publicnode.com --checkpoint $CHECKPOINT_ROOT --rpc-port 8546

  # 4. In MetaMask -> Settings -> Networks -> Sepolia Testnet:
  #    Update New RPC URL to: http://127.0.0.1:8545
  ```
- **expected output**:
  Helios logs show synced slots from finalized checkpoint; MetaMask connects successfully to `http://127.0.0.1:8545`.
- **what to paste back**: Helios synchronization output line showing slot verification and active RPC serving on 8546.
- **which file it unlocks**: `experiments/sepolia-layer/src/helios.ts`, `experiments/sepolia-layer/src/listener.ts`, and unlocks `MS-011`, `MS-012`, `MS-013`.

---

### [MS-011]: Run Live Browser ERC-7715 Capability Spike & Confirm Fallback Path

- **ID**: `MS-011`
- **Depends on**: `MS-004`, `MS-005`, `MS-010`
- **why**: Architecture §5.12 requires empirical verification of whether the user's installed MetaMask extension supports `wallet_grantPermissions` (ERC-7715). If unsupported (-32601), the application locks into the plain ERC-7710 EIP-712 typed data fallback builder.
- **exact commands**:
  ```bash
  # 1. Start the local ERC-7715 capability tester (strictly bound to 127.0.0.1:8767)
  pnpm --filter sepolia-layer permissions:browser

  # 2. In your browser (MetaMask connected to Sepolia via http://127.0.0.1:8545):
  #    - Navigate to: http://127.0.0.1:8767
  #    - Click "Connect MetaMask"
  #    - Click "Request ERC-7715 Permission"
  #    - Click "Copy Raw JSON"
  ```
- **expected output**:
  (This spike tool sends the old method name `wallet_grantPermissions`; the app itself uses `wallet_requestExecutionPermissions`, and MetaMask refuses ERC-7710 typed data for its own accounts, so there is no typed-data fallback: `docs/INTERFACE_CHANGES.md`.) Browser displays diagnostic JSON output indicating whether `wallet_grantPermissions` succeeded or failed with error `-32601` (Method Not Found), recommending the ERC-7710 fallback builder.
- **what to paste back**: The diagnostic JSON output and your explicit fallback decision: `Decision: Proceed with ERC-7710 EIP-712 Fallback Builder`.
- **which file it unlocks**: `packages/builder/src/permission.ts` (the old `delegation.ts` is removed), `docs/archive/sepolia/spikes/erc7715.md`, and unlocks `MS-012`, `MS-013`.

---

### [MS-012]: Capture OS-Level MetaMask Background Traffic (Mitmproxy / Network Log)

- **ID**: `MS-012`
- **Depends on**: `MS-004`, `MS-010`, `MS-011`
- **why**: Per architecture §9.1 (I-E10) and §10.2, verify empirically that with privacy settings hardened, MetaMask emits zero background telemetry, zero transaction pre-simulations to Consensys, and routes all JSON-RPC queries strictly through `http://127.0.0.1:8545`.
- **exact commands**:
  ```bash
  # 1. Start mitmproxy or Wireshark capture filtered on browser extension traffic
  mitmweb --listen-port 8080 --web-port 8081

  # 2. Configure browser proxy to 127.0.0.1:8080 or inspect mitmweb dashboard
  # 3. Perform a standard account balance refresh and transaction preview in MetaMask
  # 4. Filter logs for domains: *segment.io*, *infura.io*, *metaswap*, *api.coingecko.com*
  ```
- **expected output**:
  Mitmweb / capture logs show zero requests to telemetry or analytics domains; all Sepolia JSON-RPC calls target `127.0.0.1:8545`.
- **what to paste back**: Confirmation that telemetry and phishing pre-simulation traffic is absent from capture logs.
- **which file it unlocks**: Confirms the hardening described in `docs/PRIVACY.md` and unlocks `MS-014`.

---

### [MS-013]: Execute Live Sepolia Smoke Runner (Scenarios T1, T2, T5 Attack)

- **ID**: `MS-013`
- **Depends on**: `MS-005`, `MS-006`, `MS-008`, `MS-009`, `MS-010`, `MS-011`
- **why**: Validate live on-chain behavior on Ethereum Sepolia testnet. The human operator executes the interactive CLI runner, approves MetaMask signing dialogs for T1 and T2, observes rejection of the T5 adversarial injection, and records block numbers, gas used, and inclusion delays.
- **exact commands**:
  ```bash
  # Launch interactive live smoke runner
  pnpm --filter sepolia-layer smoke:live
  ```
- **expected output**:
  Interactive step-by-step CLI prompts; user approves signatures in MetaMask; CLI logs decoded payloads, tx hashes, block numbers, and confirms 3/3 scenarios evaluated.
- **what to paste back**: Populated comparison metrics in `docs/archive/sepolia/spikes/comparison-template.md` (transaction hashes, block numbers, inclusion times).
- **which file it unlocks**: `experiments/sepolia-layer/src/smoke/liveRunner.ts`, `docs/archive/sepolia/spikes/comparison-template.md`, and unlocks `MS-014`.

---

### [MS-014]: Dry Rehearsal 1 (Full End-to-End Walkthrough & Timing Verification)

- **ID**: `MS-014`
- **Depends on**: `MS-012`, `MS-013`
- **why**: A complete trial run of the entire demonstration walkthrough from clean slate to verify timing, gas consumption, UI responsiveness, and ensure zero unexpected popups, rate limits, or network timeouts occur during presentation.
- **exact commands**:
  ```bash
  # 1. Reset browser session and open application interface
  # 2. Step through DEMO_SEPOLIA.md walkthrough steps 1 through 5:
  #    - T1: Transfer 10 USDC to Alice
  #    - T2: Bounded approve to Uniswap
  #    - T3: Explain Permit2 signature
  #    - T4: ERC-7710 delegation & redemption
  #    - T5: Benign invoice payment
  #    - Attack Drills: Pasted email, hidden-text invoice, zero-width seed phrase
  # 3. Record elapsed time per step and total demo duration.
  ```
- **expected output**:
  All steps execute smoothly without errors; total demo time strictly under 10 minutes.
- **what to paste back**: Benchmark table of step timings and confirmation of successful completion.
- **which file it unlocks**: Unlocks `MS-015`.

---

### [MS-015]: Dress Rehearsal 2 (Final Recorded Demo Walkthrough)

- **ID**: `MS-015`
- **Depends on**: `MS-014`
- **why**: Final recorded rehearsal under exact presentation conditions with screen recording enabled (producing the `.webm` / `.mp4` deliverable per architecture §1.3 and §16). Demonstrates clarification prompts, taint highlights, OutcomeAssertions, and public-disclosure panels.
- **exact commands**:
  ```bash
  # 1. Start OBS Studio or native screen recorder (1080p, 60fps)
  # 2. Follow docs/sepolia/DEMO_SEPOLIA.md verbatim
  # 3. Present each scenario, explain "Will become public" panels, show MetaMask approvals
  # 4. Export video to demo_sepolia.webm / .mp4
  ```
- **expected output**:
  High-definition recording showcasing full end-to-end execution, clear security boundaries, and zero secret leakage.
- **what to paste back**: Confirmation that the final demo video deliverable is recorded and matches the script in `docs/sepolia/DEMO_SEPOLIA.md`.
- **which file it unlocks**: Milestone complete; submission artifact deliverable ready.
