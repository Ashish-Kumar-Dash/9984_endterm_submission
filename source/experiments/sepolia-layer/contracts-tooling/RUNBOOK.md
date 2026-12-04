# OutcomeAssertions Deployment & Verification Runbook (Sepolia)

This runbook documents the exact, safe procedure to deterministically deploy and verify `OutcomeAssertions.sol` on Sepolia (Chain ID `11155111`).

Spec: `docs/architecture.md` §8.2 (assertions). Rules for this runbook:
- **Safety First**: Never pass `--private-key` on the command line or store private keys in `.env` files. Always use encrypted Foundry keystores (`--account <name>`).
- **Deterministic CREATE2**: Deployed via the canonical EIP-2470 Singleton Factory (`0x4e59b44847b379578588920cA78FbF26c0B4956C`) with fixed salt `keccak256("ef-access-layer.OutcomeAssertions.v1")`.
- **Chain Allowlist**: Strictly chain ID `11155111` (Sepolia) and `31337` (Anvil). Mainnet (`1`) is prohibited.
- **No Autonomous Execution on Sepolia**: Human operators run these steps manually; autonomous agents must never sign or broadcast to Sepolia.

---

## Prerequisites

1. Foundry installed (`forge`, `cast`, `anvil` >= 0.2.0).
2. Node 24.15 or newer, below 27 (`engines` in `package.json`), and pnpm installed.
3. Access to Sepolia testnet RPC (e.g. Infura, Alchemy, or public node).
4. Sepolia ETH for gas (~0.05 Sepolia ETH).

---

## Step 1: Keystore Creation & Deployer Funding

Create or import an encrypted keystore account into Foundry:

```bash
# 1. Import private key into encrypted keystore (prompts interactively for private key and secure password)
cast wallet import sepolia-deployer --interactive

# 2. Verify account is present in list
cast wallet list

# 3. Retrieve deployer address
DEPLOYER_ADDR=$(cast wallet address --account sepolia-deployer)
echo "Deployer Address: $DEPLOYER_ADDR"

# 4. Check balance on Sepolia
export SEPOLIA_RPC_URL="https://sepolia.infura.io/v3/YOUR_API_KEY"
cast balance "$DEPLOYER_ADDR" --rpc-url "$SEPOLIA_RPC_URL"
```

If the balance is 0, obtain testnet ETH from the Google Cloud Web3 Sepolia Faucet or the Sepolia PoW faucet.

---

## Step 2: Simulate CREATE2 Address Prediction (Dry Run)

Run the deployment script in simulation mode (offline / dry run) to verify compilation and print the deterministic address before spending gas:

```bash
forge script experiments/sepolia-layer/contracts-tooling/DeployOutcomeAssertions.s.sol \
  -vv
```

Expected log output (only if the local build is byte-identical to the committed `data/OutcomeAssertions.artifact.json`, solc 0.8.38; `foundry.toml` now pins `solc_version = "0.8.38"`, but the metadata hash is in the bytecode, so any build that is not byte-identical predicts another address):
```text
== Logs ==
  Predicted OutcomeAssertions address: 0x6d91041Fc0418b997F16938Dd899432C7f3321Fc
```

> **Known break:** this script imports `../../assertions/contracts/OutcomeAssertions.sol`, which resolved to `packages/assertions` before the move to `experiments/` and now points at `experiments/assertions` (missing). The equivalent script with a valid import is `packages/assertions/script/DeployOutcomeAssertions.s.sol` (same factory and salt, no predicted-address log; not re-run). The address the app uses today, `0x1495188052DeeF78c8772e438173419c7534bD21` (`SEPOLIA_CONFIG`), is a different, solc 0.8.37 build; see `docs/analysis/outcomeassertions-deployment.md`.

---

## Step 3: Broadcast Deployment to Sepolia

Broadcast the deterministic deployment transaction using the encrypted keystore account:

```bash
forge script experiments/sepolia-layer/contracts-tooling/DeployOutcomeAssertions.s.sol \
  --rpc-url "$SEPOLIA_RPC_URL" \
  --account sepolia-deployer \
  --broadcast \
  --verify \
  -vvvv
```

> **Note**: If `--verify` requires an Etherscan API key, set `export ETHERSCAN_API_KEY="YOUR_KEY"` before running, or verify independently in Step 4.

---

## Step 4: Verify Contract Source Code on Sepolia Etherscan

If not verified during broadcast, execute manual verification with exact compiler settings:

```bash
# Use the compiler that built the bytecode you deployed (the committed artifact: 0.8.38), Cancun EVM, optimizer 200 runs, via_ir (foundry.toml)
forge verify-contract \
  0x6d91041Fc0418b997F16938Dd899432C7f3321Fc \
  packages/assertions/contracts/OutcomeAssertions.sol:OutcomeAssertions \
  --chain-id 11155111 \
  --compiler-version 0.8.38 \
  --num-of-optimizations 200 \
  --etherscan-api-key "$ETHERSCAN_API_KEY" \
  --watch
```

---

## Step 5: Post-Deployment Verification & Manifest Recording

### 1. Check Deployed Bytecode On-Chain

Verify that bytecode exists at the predicted CREATE2 address:

```bash
cast code 0x6d91041Fc0418b997F16938Dd899432C7f3321Fc --rpc-url "$SEPOLIA_RPC_URL"
```

### 2. Populate Active Deployment File

Only `sepolia.template.json` is tracked. Create `sepolia.json` from it (that is the file `src/checkDeployments.ts` reads); the template has null fields and is refused until they are filled in:

```bash
cp experiments/sepolia-layer/deployments/sepolia.template.json experiments/sepolia-layer/deployments/sepolia.json
```

Edit `experiments/sepolia-layer/deployments/sepolia.json`:

```json
{
  "chainId": 11155111,
  "contracts": {
    "OutcomeAssertions": {
      "address": "0x6d91041Fc0418b997F16938Dd899432C7f3321Fc",
      "txHash": "<PASTE_TRANSACTION_HASH>",
      "deployer": "<PASTE_DEPLOYER_ADDRESS>",
      "factory": "0x4e59b44847b379578588920cA78FbF26c0B4956C",
      "salt": "0xba23cdedec0274dce94d9071c97741e5488beae60407c82ef309f879df86e929",
      "codeHash": "<PASTE_DEPLOYED_CODE_KECCAK256>",
      "verified": true,
      "source": "packages/assertions/contracts/OutcomeAssertions.sol"
    }
  }
}
```

### 3. Run Automated Deployment Verifier

```bash
pnpm --filter sepolia-layer sepolia:check-deployments
```

Expected output:
```text
[Check Deployments] Validating Sepolia deployment records...
[Check Deployments] Querying on-chain code via configured RPC endpoint...
[Check Deployments] Successfully validated deployments for Sepolia (11155111):
  - OutcomeAssertions    | Address: 0x6d91041Fc0418b997F16938Dd899432C7f3321Fc | Verified: true

SUCCESS: Sepolia deployment manifest is valid.
```
