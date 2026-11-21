# OutcomeAssertions Deployment & Verification Runbook (Sepolia)

This runbook documents the exact, safe procedure to deterministically deploy and verify `OutcomeAssertions.sol` on Sepolia (Chain ID `11155111`).

In strict compliance with `AGENTS.md` and `architecture.md` §5.9 (v2.1 M5):
- **Safety First**: NEVER pass `--private-key` on the CLI or store private keys in `.env` files. Always use encrypted Foundry keystores (`--account <name>`).
- **Deterministic CREATE2**: Deployed via the canonical EIP-2470 Singleton Factory (`0x4e59b44847b379578588920cA78FbF26c0B4956C`) with fixed salt `keccak256("ef-access-layer.OutcomeAssertions.v1")`.
- **Chain Allowlist**: Strictly chain ID `11155111` (Sepolia) and `31337` (Anvil). Mainnet (`1`) is prohibited.
- **No Autonomous Execution on Sepolia**: Human operators run these steps manually; autonomous agents must never sign or broadcast to Sepolia.

---

## Prerequisites

1. Foundry installed (`forge`, `cast`, `anvil` >= 0.2.0).
2. Pinned Node 24 and pnpm installed.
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

If balance is 0, acquire testnet ETH from Google Cloud Web3 Sepolia Faucet or PoW faucet.

---

## Step 2: Simulate CREATE2 Address Prediction (Dry Run)

Run the deployment script in simulation mode (offline / dry run) to verify compilation and print the deterministic address before spending gas:

```bash
forge script packages/sepolia-layer/contracts-tooling/DeployOutcomeAssertions.s.sol \
  -vv
```

Expected log output:
```text
== Logs ==
  Predicted OutcomeAssertions address: 0x6d91041Fc0418b997F16938Dd899432C7f3321Fc
```

---

## Step 3: Broadcast Deployment to Sepolia

Broadcast the deterministic deployment transaction using the encrypted keystore account:

```bash
forge script packages/sepolia-layer/contracts-tooling/DeployOutcomeAssertions.s.sol \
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
# Pinned compiler: 0.8.24 | Cancun EVM | Optimizer: 200 runs
forge verify-contract \
  0x6d91041Fc0418b997F16938Dd899432C7f3321Fc \
  packages/assertions/contracts/OutcomeAssertions.sol:OutcomeAssertions \
  --chain-id 11155111 \
  --compiler-version 0.8.24 \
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

Copy the template and record the verified deployment:

```bash
cp packages/sepolia-layer/deployments/sepolia.template.json experiments/sepolia-layer/deployments/sepolia.json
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
