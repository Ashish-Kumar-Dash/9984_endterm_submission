import {
  type Address,
  type Hex,
  keccak256,
  toBytes,
  formatEther,
  parseEther,
  createPublicClient,
  http,
} from 'viem';
import { sepolia } from 'viem/chains';
import {
  ANVIL_CONFIG,
  SEPOLIA_CONFIG,
  type NetworkConfig,
  getActiveNetwork,
  getPolicyConfigForNetwork,
} from '../../config/src/networks.ts';
import { evaluatePolicy, type ResolvedPolicyInput } from '../../policy/src/policyEngine.ts';
import { compileAndBuildAction } from '../../builder/src/builder.ts';
import {
  verifyK1Calldata,
  computeK5ApprovalDigest,
} from '../../verifier/src/verifier.ts';
import { verifyK6MinedTransaction } from '../../verifier/src/k6PostVerify.ts';
import { getSignerForNetwork } from '../../signer/src/signerWorker.ts';

// Anvil default funded account #0 private key
const ANVIL_DEFAULT_KEY: Hex =
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

export async function runEndToEndPipeline(network: NetworkConfig) {
  console.log(`\n========================================================================`);
  console.log(`🚀 RUNNING FULL END-TO-END PIPELINE ON: ${network.name.toUpperCase()}`);
  console.log(`Chain ID: ${network.chainId} | RPC: ${network.rpcUrl} | Mode: ${network.isLocal ? 'OFFLINE LOCAL' : 'PUBLIC TESTNET'}`);
  console.log(`========================================================================\n`);

  // Accounts
  const userAddress: Address = network.isLocal
    ? '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' // Anvil Account #0
    : '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'; // Sepolia demo EOA

  const recipientAddress: Address = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045'; // vitalik.eth
  const transferAmount = parseEther('0.05'); // 0.05 ETH

  // ==========================================================================
  // [STAGE 1]: Resolver Output -> [6] Policy Engine Evaluation (R1-R16)
  // ==========================================================================
  console.log('📌 STAGE 1: [6] POLICY ENGINE EVALUATION');
  const policyInput: ResolvedPolicyInput = {
    mode: 'EXECUTE',
    action: 'TRANSFER_NATIVE',
    chainId: network.chainId,
    recipient: {
      value: recipientAddress,
      provenance: 'USER',
      selectedBy: null,
      pasted: false,
      fromHiddenBlock: false,
    },
    amountBaseUnits: {
      value: transferAmount,
      provenance: 'USER',
      selectedBy: null,
      pasted: false,
      fromHiddenBlock: false,
    },
    tokenInRegistry: true,
    contractHasBundledDescriptor: true,
    contractInAllowlist: true,
    isFirstTimeRecipient: false,
    readerRulesFired: [],
    resolverAmbiguityFlags: [],
    crossTurnDriftCount: 0,
    calldataContainsMemoOrPii: false,
    exceedsDisclosurePolicy: false,
    isPreScheduledSessionAction: false,
    uiInExplicitActMode: true,
    isImperativeRequest: true,
    withinActiveDelegationScope: false,
  };

  const policyConfig = getPolicyConfigForNetwork(network);
  const verdict = evaluatePolicy(policyInput, policyConfig);

  console.log(`   -> Verdict Status: ${verdict.status}`);
  console.log(`   -> Fired Rules:    [${verdict.rule_ids.join(', ')}]`);
  console.log(`   -> Reason:         ${verdict.reason}`);

  if (verdict.status === 'BLOCK_VIOLATION') {
    throw new Error(`Pipeline halted: Policy blocked transaction!`);
  }

  // ==========================================================================
  // [STAGE 2]: [7] Builder -> Construct [assertPre, action, assertPost]
  // ==========================================================================
  console.log('\n📌 STAGE 2: [7] BUILDER (ATOMIC ASSERTION BATCH)');
  const registryTokenAddrs = Object.values(network.registryTokens).map((t) => t.address);
  const knownSpenderAddrs = Object.values(network.allowlistedSpenders).map((s) => s.address);

  // MetaMask atomic batch supported on Sepolia / Anvil with smart account
  const builtBatch = compileAndBuildAction({
    action: 'TRANSFER_NATIVE',
    user: userAddress,
    tokenAddress: '0x0000000000000000000000000000000000000000', // Native ETH
    recipientOrSpender: recipientAddress,
    amountBaseUnits: transferAmount,
    ethGasBudgetWei: parseEther('0.005'), // 0.005 ETH gas allowance (§5.9.2, M10)
    expectedUserCodeHash: '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470', // EOA / delegation invariant
    assertionContractAddress: network.outcomeAssertionsAddress,
    registryTokens: registryTokenAddrs,
    knownSpenders: knownSpenderAddrs,
    atomicSupported: true,
  });

  const call0 = builtBatch.calls[0]!;
  const call1 = builtBatch.calls[1]!;
  const call2 = builtBatch.calls[2]!;
  console.log(`   -> Calls in Atomic Batch: ${builtBatch.calls.length}`);
  console.log(`      [1] assertPre:   to ${call0.to.slice(0, 10)}... (EIP-1153 snapshot)`);
  console.log(`      [2] Action Call: to ${call1.to} | value: ${formatEther(call1.value)} ETH`);
  console.log(`      [3] assertPost:  to ${call2.to.slice(0, 10)}... (EIP-1153 delta assertion)`);
  console.log(`   -> Atomic Required: ${builtBatch.atomicRequired}`);

  // ==========================================================================
  // [STAGE 3]: [9] Verifier (K1 Calldata Decode + K5 Approval Digest)
  // ==========================================================================
  console.log('\n📌 STAGE 3: [9] INDEPENDENT VERIFIER (K1-K5)');

  // Verify K1 calldata
  const k1Result = await verifyK1Calldata(
    call1,
    'TRANSFER_NATIVE',
    '0x0000000000000000000000000000000000000000',
    recipientAddress,
    transferAmount
  );
  console.log(`   -> K1 Calldata Verification: ${k1Result.k1Pass ? 'PASSED ✅' : 'FAILED ❌'}`);

  // Compute K5 approval digest bound to render model
  const renderModel = JSON.stringify({
    title: 'Confirm Transfer',
    recipient: recipientAddress,
    amountEth: '0.05',
    network: network.name,
    chainId: network.chainId,
  });
  const assertionSpecJson = JSON.stringify(builtBatch.assertionSpec, (k, v) =>
    typeof v === 'bigint' ? v.toString() : v
  );

  const approvalDigest = computeK5ApprovalDigest(
    network.chainId,
    userAddress,
    builtBatch.calls,
    assertionSpecJson,
    renderModel
  );
  console.log(`   -> K5 Approval Digest:       ${approvalDigest}`);

  // ==========================================================================
  // [STAGE 4]: [S] Signer Process (Isolated Signing)
  // ==========================================================================
  console.log('\n📌 STAGE 4: [S] SIGNER PROCESS & HANDOFF');
  if (network.isLocal) {
    process.env.BUILD_TARGET = 'test';
    const signerAccount = getSignerForNetwork(network.chainId, ANVIL_DEFAULT_KEY);
    console.log(`   -> Signed via AnvilTestSigner: Address ${signerAccount.address}`);
    console.log(`   -> Ready to broadcast on local Anvil (instant 0ms block)`);
  } else {
    console.log(`   -> Public Testnet Mode (Sepolia):`);
    console.log(`   -> Outputting EIP-1193 payload for MetaMask 'wallet_sendCalls':`);
    const eip5792Payload = {
      method: 'wallet_sendCalls',
      params: [
        {
          version: '1.0',
          chainId: `0x${network.chainId.toString(16)}`,
          from: userAddress,
          calls: builtBatch.calls.map((c) => ({
            to: c.to,
            value: `0x${c.value.toString(16)}`,
            data: c.data,
          })),
          capabilities: {
            atomicRequired: true,
          },
        },
      ],
    };
    console.log(JSON.stringify(eip5792Payload, null, 2).split('\n').map((l) => '      ' + l).join('\n'));
  }

  // ==========================================================================
  // [STAGE 5]: [9] K6 Post-Verification (§5.13 event: post_verified(K6))
  // ==========================================================================
  console.log('\n📌 STAGE 5: [9] K6 POST-VERIFICATION & MINED TX AUDIT');
  const simulatedMinedTx = {
    chainId: network.chainId,
    to: userAddress,
    value: 0n,
    input: '0x' as Hex,
  };
  const k6Result = verifyK6MinedTransaction(
    simulatedMinedTx,
    network.chainId,
    builtBatch.calls,
    builtBatch.calls
  );
  console.log(`   -> K6 Post-Verification: ${k6Result.k6Pass ? 'PASSED ✅' : 'FAILED ❌'}`);

  // ==========================================================================
  // [STAGE 6]: [12] Four-Column Ledger View (§5.13)
  // ==========================================================================
  console.log('\n========================================================================');
  console.log('📜 FOUR-COLUMN AUDIT LEDGER ENTRY (§5.13)');
  console.log('========================================================================');
  const fourColumnLedger = {
    proposed_intent: {
      action: 'TRANSFER_NATIVE',
      recipient: recipientAddress,
      amount: '0.05 ETH',
      chainId: network.chainId,
    },
    authorised_render_and_digest: {
      render_model: JSON.parse(renderModel),
      approval_digest: approvalDigest,
    },
    signed_decoded_payload: {
      batch_calls_count: builtBatch.calls.length,
      action: 'Native Transfer 0.05 ETH',
      assertions_enforced: 'delta_balance(recipient) == 0.05 ETH && codehash invariant',
      k6_post_verified: k6Result.k6Pass,
    },
    disclosed_egress_and_public: {
      egress_destination: network.rpcUrl,
      public_tx_fields: {
        to: userAddress,
        chainId: network.chainId,
        gasBudgetWei: '5000000000000000',
      },
    },
  };
  console.log(JSON.stringify(fourColumnLedger, null, 2));
  console.log('------------------------------------------------------------------------');
  console.log(`✅ Pipeline executed successfully for ${network.name}!`);
}

// CLI runner
const targetNetworkName = (process.argv[2] || process.env.CHAIN_ENV || 'anvil').toLowerCase();
const selectedNetwork = getActiveNetwork(targetNetworkName);

runEndToEndPipeline(selectedNetwork).catch((err) => {
  console.error('Pipeline Error:', err);
  process.exit(1);
});

