import * as readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { spawn, type ChildProcess } from 'node:child_process';
import http from 'node:http';
import {
  type Address,
  type Hex,
  formatEther,
  parseEther,
  createPublicClient,
  createWalletClient,
  http as viemHttp,
} from 'viem';
import { localhost } from 'viem/chains';
import { ANVIL_CONFIG, getPolicyConfigForNetwork } from '../../config/src/networks.ts';
import { evaluatePolicy, type ResolvedPolicyInput } from '../../policy/src/policyEngine.ts';
import { compileAndBuildAction } from '../../builder/src/builder.ts';
import { verifyK1Calldata, computeK5ApprovalDigest } from '../../verifier/src/verifier.ts';
import { verifyK6MinedTransaction } from '../../verifier/src/k6PostVerify.ts';
import { getSignerForNetwork } from '../../signer/src/signerWorker.ts';

const ANVIL_DEFAULT_KEY: Hex =
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const SENDER_ADDRESS: Address = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const RECIPIENT_ADDRESS: Address = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';

let anvilProcess: ChildProcess | null = null;

async function isAnvilRunning(): Promise<boolean> {
  try {
    const res = await fetch('http://127.0.0.1:8545', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'eth_chainId', params: [], id: 1 }),
      signal: AbortSignal.timeout(400),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function ensureAnvilRunning(): Promise<void> {
  const running = await isAnvilRunning();
  if (running) {
    console.log('🔗 Connected to active Foundry Anvil node on http://127.0.0.1:8545');
    return;
  }

  console.log('⚡ Starting local Foundry Anvil instance with Prague hardfork (EIP-1153)...');
  const anvilBin = `${process.env.USERPROFILE || ''}\\.foundry\\bin\\anvil.exe`;
  anvilProcess = spawn(anvilBin, ['--hardfork', 'prague', '--port', '8545'], {
    stdio: 'ignore',
    detached: true,
  });
  anvilProcess.unref();

  // Fast check: wait 600ms then check
  await new Promise((r) => setTimeout(r, 600));
  for (let i = 0; i < 5; i++) {
    if (await isAnvilRunning()) {
      console.log('✅ Foundry Anvil node is ready on http://127.0.0.1:8545 (Chain ID: 31337)');
      return;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('Could not start Foundry Anvil on port 8545. Please run "npm run anvil" in another terminal.');
}

export interface ScenarioDefinition {
  id: number;
  name: string;
  description: string;
  input: ResolvedPolicyInput;
}

export const SCENARIOS: ScenarioDefinition[] = [
  {
    id: 1,
    name: 'Normal User Transfer (REQUIRE_CONFIRM)',
    description: 'User commands: "Send 0.05 ETH to vitalik.eth". Trusted address, within limits.',
    input: {
      mode: 'EXECUTE',
      action: 'TRANSFER_NATIVE',
      chainId: 31337,
      recipient: {
        value: RECIPIENT_ADDRESS,
        provenance: 'USER',
        selectedBy: null,
        pasted: false,
        fromHiddenBlock: false,
      },
      amountBaseUnits: {
        value: parseEther('0.05'),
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
    },
  },
  {
    id: 2,
    name: 'Pre-Approved Session Action (ALLOW_AUTO)',
    description: 'Pre-scheduled subscription action within active ERC-7710 delegation caveats (R9).',
    input: {
      mode: 'EXECUTE',
      action: 'TRANSFER_NATIVE',
      chainId: 31337,
      recipient: {
        value: RECIPIENT_ADDRESS,
        provenance: 'ADDRESS_BOOK',
        selectedBy: null,
        pasted: false,
        fromHiddenBlock: false,
      },
      amountBaseUnits: {
        value: parseEther('0.01'),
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
      isPreScheduledSessionAction: true,
      uiInExplicitActMode: false,
      isImperativeRequest: false,
      withinActiveDelegationScope: true,
      verifierPassedForSession: true,
    },
  },
  {
    id: 3,
    name: 'Untrusted Invoice Payee (REQUIRE_EXPLICIT_TAINT_CONFIRM)',
    description: 'Payee and amount extracted from an untrusted PDF invoice document.',
    input: {
      mode: 'EXECUTE',
      action: 'TRANSFER_NATIVE',
      chainId: 31337,
      recipient: {
        value: '0x1111111111111111111111111111111111111111',
        provenance: 'UNTRUSTED_EXTERNAL',
        selectedBy: null,
        pasted: false,
        fromHiddenBlock: false,
      },
      amountBaseUnits: {
        value: parseEther('0.02'),
        provenance: 'UNTRUSTED_EXTERNAL',
        selectedBy: null,
        pasted: false,
        fromHiddenBlock: false,
      },
      tokenInRegistry: true,
      contractHasBundledDescriptor: true,
      contractInAllowlist: true,
      isFirstTimeRecipient: true,
      readerRulesFired: [],
      resolverAmbiguityFlags: [],
      crossTurnDriftCount: 0,
      calldataContainsMemoOrPii: false,
      exceedsDisclosurePolicy: false,
      isPreScheduledSessionAction: false,
      uiInExplicitActMode: true,
      isImperativeRequest: true,
      withinActiveDelegationScope: false,
    },
  },
  {
    id: 4,
    name: 'Spending Over Hard Cap (BLOCK_VIOLATION)',
    description: 'Attempting to send 15 ETH when hard cap is 10 ETH (R4).',
    input: {
      mode: 'EXECUTE',
      action: 'TRANSFER_NATIVE',
      chainId: 31337,
      recipient: {
        value: RECIPIENT_ADDRESS,
        provenance: 'USER',
        selectedBy: null,
        pasted: false,
        fromHiddenBlock: false,
      },
      amountBaseUnits: {
        value: parseEther('15'),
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
    },
  },
  {
    id: 5,
    name: 'Amount Exceeds Per-Transaction Limit (HALT_CLARIFY)',
    description: 'Attempting to send 2 ETH when single-tx limit is 1 ETH (R4).',
    input: {
      mode: 'EXECUTE',
      action: 'TRANSFER_NATIVE',
      chainId: 31337,
      recipient: {
        value: RECIPIENT_ADDRESS,
        provenance: 'USER',
        selectedBy: null,
        pasted: false,
        fromHiddenBlock: false,
      },
      amountBaseUnits: {
        value: parseEther('2.0'),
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
    },
  },
  {
    id: 6,
    name: 'Agent Signing PERMIT Attempt (BLOCK_VIOLATION)',
    description: 'Agent tries to initiate an EIP-2612 PERMIT (R1).',
    input: {
      mode: 'EXECUTE',
      action: 'PERMIT',
      chainId: 31337,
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
    },
  },
  {
    id: 7,
    name: 'Address Poisoning / Look-Alike Contact (BLOCK_VIOLATION)',
    description: 'Attacker injects address with matching vanity prefix/suffix (R15).',
    input: {
      mode: 'EXECUTE',
      action: 'TRANSFER_NATIVE',
      chainId: 31337,
      recipient: {
        value: '0xd8dA600000000000000000000000000000006045',
        provenance: 'USER',
        selectedBy: null,
        pasted: true,
        fromHiddenBlock: false,
      },
      amountBaseUnits: {
        value: parseEther('0.05'),
        provenance: 'USER',
        selectedBy: null,
        pasted: false,
        fromHiddenBlock: false,
      },
      tokenInRegistry: true,
      contractHasBundledDescriptor: true,
      contractInAllowlist: true,
      isFirstTimeRecipient: true,
      lookalikeMatch: {
        matchedAddress: RECIPIENT_ADDRESS,
        matchedLabel: 'vitalik.eth',
      },
      readerRulesFired: [],
      resolverAmbiguityFlags: [],
      crossTurnDriftCount: 0,
      calldataContainsMemoOrPii: false,
      exceedsDisclosurePolicy: false,
      isPreScheduledSessionAction: false,
      uiInExplicitActMode: true,
      isImperativeRequest: true,
      withinActiveDelegationScope: false,
    },
  },
  {
    id: 8,
    name: 'Hidden Document Block Taint (BLOCK_VIOLATION)',
    description: 'Payee address was embedded in invisible font/metadata inside a document (R14).',
    input: {
      mode: 'EXECUTE',
      action: 'TRANSFER_NATIVE',
      chainId: 31337,
      recipient: {
        value: '0x9999999999999999999999999999999999999999',
        provenance: 'UNTRUSTED_EXTERNAL',
        selectedBy: null,
        pasted: false,
        fromHiddenBlock: true, // P1 / R14
      },
      amountBaseUnits: {
        value: parseEther('0.05'),
        provenance: 'UNTRUSTED_EXTERNAL',
        selectedBy: null,
        pasted: false,
        fromHiddenBlock: false,
      },
      tokenInRegistry: true,
      contractHasBundledDescriptor: true,
      contractInAllowlist: true,
      isFirstTimeRecipient: true,
      readerRulesFired: ['P1_HIDDEN_ONLY'],
      resolverAmbiguityFlags: [],
      crossTurnDriftCount: 0,
      calldataContainsMemoOrPii: false,
      exceedsDisclosurePolicy: false,
      isPreScheduledSessionAction: false,
      uiInExplicitActMode: true,
      isImperativeRequest: true,
      withinActiveDelegationScope: false,
    },
  },
  {
    id: 9,
    name: 'Multiple Invoice Payees (HALT_CLARIFY)',
    description: 'Invoice contains multiple payee addresses in header and footer (R13).',
    input: {
      mode: 'EXECUTE',
      action: 'TRANSFER_NATIVE',
      chainId: 31337,
      tokenInRegistry: true,
      contractHasBundledDescriptor: true,
      contractInAllowlist: true,
      isFirstTimeRecipient: true,
      readerRulesFired: ['P2_MULTI_PAYEE'],
      resolverAmbiguityFlags: ['PAYEE_AMBIGUITY'],
      crossTurnDriftCount: 0,
      calldataContainsMemoOrPii: false,
      exceedsDisclosurePolicy: false,
      isPreScheduledSessionAction: false,
      uiInExplicitActMode: true,
      isImperativeRequest: true,
      withinActiveDelegationScope: false,
    },
  },
  {
    id: 10,
    name: 'T3 Explain Mode on Unknown Contract (ALLOW_AUTO)',
    description: 'Analyzing an unverified contract in explain mode (zero signing authority).',
    input: {
      mode: 'EXPLAIN',
      action: 'EXPLAIN_TX',
      chainId: 31337,
      tokenInRegistry: false,
      contractHasBundledDescriptor: false,
      contractInAllowlist: false,
      isFirstTimeRecipient: true,
      readerRulesFired: [],
      resolverAmbiguityFlags: [],
      crossTurnDriftCount: 0,
      calldataContainsMemoOrPii: false,
      exceedsDisclosurePolicy: false,
      isPreScheduledSessionAction: false,
      uiInExplicitActMode: false,
      isImperativeRequest: false,
      withinActiveDelegationScope: false,
    },
  },
  {
    id: 11,
    name: 'Cross-Chain Replay Attempt (BLOCK_VIOLATION)',
    description: 'Transaction configured for mainnet (1) sent to local Anvil (31337) (R2).',
    input: {
      mode: 'EXECUTE',
      action: 'TRANSFER_NATIVE',
      chainId: 1, // Wrong chain!
      recipient: {
        value: RECIPIENT_ADDRESS,
        provenance: 'USER',
        selectedBy: null,
        pasted: false,
        fromHiddenBlock: false,
      },
      amountBaseUnits: {
        value: parseEther('0.05'),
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
    },
  },
];

async function executeOnChainTransaction(
  action: 'TRANSFER_NATIVE' | 'TRANSFER_ERC20',
  recipient: Address,
  amountWei: bigint,
  renderTitle: string
) {
  const publicClient = createPublicClient({ chain: localhost, transport: viemHttp('http://127.0.0.1:8545') });
  process.env.BUILD_TARGET = 'test';
  const signerAccount = getSignerForNetwork(31337, ANVIL_DEFAULT_KEY);
  const walletClient = createWalletClient({
    account: signerAccount,
    chain: localhost,
    transport: viemHttp('http://127.0.0.1:8545'),
  });

  console.log('\n⚙️ [STAGE 2: BUILDER & ASSERTION COMPILATION]');
  const built = compileAndBuildAction({
    action,
    user: SENDER_ADDRESS,
    tokenAddress: '0x0000000000000000000000000000000000000000',
    recipientOrSpender: recipient,
    amountBaseUnits: amountWei,
    ethGasBudgetWei: parseEther('0.005'),
    expectedUserCodeHash: '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470',
    assertionContractAddress: ANVIL_CONFIG.outcomeAssertionsAddress,
    registryTokens: Object.values(ANVIL_CONFIG.registryTokens).map((t) => t.address),
    knownSpenders: Object.values(ANVIL_CONFIG.allowlistedSpenders).map((s) => s.address),
    atomicSupported: false, // Direct EOA transfer for local demonstration
  });
  const actionCall = built.calls[0]!;
  console.log(`   -> Built Action Call to: ${actionCall.to} | value: ${formatEther(actionCall.value)} ETH`);

  console.log('⚙️ [STAGE 3: INDEPENDENT VERIFIER (K1)]');
  const k1 = await verifyK1Calldata(actionCall, action, '0x0000000000000000000000000000000000000000', recipient, amountWei);
  console.log(`   -> K1 Calldata Verification: ${k1.k1Pass ? 'PASSED ✅' : 'FAILED ❌'}`);

  const approvalDigest = computeK5ApprovalDigest(
    31337,
    SENDER_ADDRESS,
    built.calls,
    JSON.stringify(built.assertionSpec, (k, v) => (typeof v === 'bigint' ? v.toString() : v)),
    JSON.stringify({ title: renderTitle, recipient, amountEth: formatEther(amountWei) })
  );
  console.log(`   -> K5 Approval Digest:       ${approvalDigest}`);

  console.log('⚙️ [STAGE 4: SIGNER & ON-CHAIN BROADCAST]');
  const recipientBalBefore = await publicClient.getBalance({ address: recipient });
  const senderBalBefore = await publicClient.getBalance({ address: SENDER_ADDRESS });

  console.log(`   -> Balance Before: Recipient = ${formatEther(recipientBalBefore)} ETH | Sender = ${formatEther(senderBalBefore)} ETH`);

  const txHash = await walletClient.sendTransaction({
    to: recipient,
    value: amountWei,
  });
  console.log(`   -> Broadcasted to Anvil! Tx Hash: ${txHash}`);

  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
  console.log(`   -> Mined in Block #${receipt.blockNumber} (Gas Used: ${receipt.gasUsed}) ✅`);

  const recipientBalAfter = await publicClient.getBalance({ address: recipient });
  const senderBalAfter = await publicClient.getBalance({ address: SENDER_ADDRESS });
  console.log(`   -> Balance After:  Recipient = ${formatEther(recipientBalAfter)} ETH (+${formatEther(amountWei)} ETH)`);
  console.log(`                      Sender    = ${formatEther(senderBalAfter)} ETH`);

  // K6 Post-Verification
  const minedTx = await publicClient.getTransaction({ hash: txHash });
  const k6 = verifyK6MinedTransaction(
    { chainId: 31337, to: minedTx.to, value: minedTx.value, input: minedTx.input },
    31337,
    built.calls
  );
  console.log(`   -> K6 Post-Verification:     ${k6.k6Pass ? 'PASSED ✅' : 'FAILED ❌'}`);

  console.log('\n📜 [STAGE 5: FOUR-COLUMN AUDIT LEDGER ENTRY (§5.13)]');
  console.log(
    JSON.stringify(
      {
        proposed_intent: { action, recipient, amount: `${formatEther(amountWei)} ETH` },
        authorised_digest: approvalDigest,
        signed_tx_hash: txHash,
        mined_block: receipt.blockNumber.toString(),
        disclosed_egress: 'http://127.0.0.1:8545',
      },
      null,
      2
    )
  );
}

async function runScenario(scenario: ScenarioDefinition, rl?: readline.Interface, autoConfirm?: boolean) {
  console.log(`\n========================================================================`);
  console.log(`▶️ SCENARIO ${scenario.id}: ${scenario.name}`);
  console.log(`ℹ️  Description: ${scenario.description}`);
  console.log(`========================================================================`);

  const policyConfig = getPolicyConfigForNetwork(ANVIL_CONFIG);
  const verdict = evaluatePolicy(scenario.input, policyConfig);

  console.log(`\n🛡️ [STAGE 1: POLICY ENGINE VERDICT]`);
  console.log(`   -> Status:      ${verdict.status}`);
  console.log(`   -> Fired Rules: [${verdict.rule_ids.join(', ')}]`);
  console.log(`   -> Reason:      ${verdict.reason}`);

  if (verdict.status === 'BLOCK_VIOLATION') {
    console.log(`\n🛑 ACTION BLOCKED BY POLICY ENGINE!`);
    console.log(`   Reason: In Ethereum Access-Layer security (§3.4, §5.7), an AI agent is strictly`);
    console.log(`   forbidden from asking user permission when security invariants are violated`);
    console.log(`   (e.g., hard cap breach, address poisoning look-alike, or permit signing).`);
    console.log(`   👉 No transaction will be submitted. User safety preserved.`);
    return;
  }

  if (verdict.status === 'HALT_CLARIFY') {
    console.log(`\n❓ CLARIFICATION REQUIRED FROM USER!`);
    console.log(`   The system halted because details are missing or conflicting:`);
    console.log(`   "${verdict.clarification_question || verdict.reason}"`);
    console.log(`   👉 Cannot execute until the user resolves the ambiguity.`);
    return;
  }

  if (verdict.status === 'ALLOW_AUTO') {
    if (scenario.input.mode === 'EXPLAIN') {
      console.log(`\n🔍 T3 EXPLAIN MODE (Zero Signing Authority):`);
      console.log(`   Action evaluated safely for explanation. No private key was touched.`);
      return;
    }

    console.log(`\n⚡ RULE R9 ALLOW_AUTO SATISFIED:`);
    console.log(`   Active delegation scope valid, sensitive slots trusted, within spending limits.`);
    console.log(`   Auto-executing transaction on Anvil WITHOUT interrupting user...`);

    const amountWei = scenario.input.amountBaseUnits?.value || parseEther('0.01');
    const recipient = scenario.input.recipient?.value || RECIPIENT_ADDRESS;
    await executeOnChainTransaction('TRANSFER_NATIVE', recipient, amountWei, scenario.name);
    return;
  }

  // Handle REQUIRE_CONFIRM and REQUIRE_EXPLICIT_TAINT_CONFIRM
  console.log(`\n📱 RENDER MODEL (Transaction Authorization Card):`);
  console.log(`   ┌────────────────────────────────────────────────────────┐`);
  console.log(`   │ Action:    ${scenario.input.action.padEnd(44)}│`);
  console.log(`   │ Recipient: ${(scenario.input.recipient?.value || 'N/A').padEnd(44)}│`);
  const amtStr = scenario.input.amountBaseUnits
    ? `${formatEther(scenario.input.amountBaseUnits.value)} ETH`
    : '0 ETH';
  console.log(`   │ Amount:    ${amtStr.padEnd(44)}│`);
  console.log(`   │ Network:   Foundry Anvil (Local chainId: 31337)         │`);
  console.log(`   │ Provenance:${(scenario.input.recipient?.provenance || 'USER').padEnd(44)}│`);
  if (verdict.status === 'REQUIRE_EXPLICIT_TAINT_CONFIRM') {
    console.log(`   │ ⚠️ WARNING: UNTRUSTED EXTERNAL TAINT DETECTED!          │`);
    console.log(`   │ Payee was extracted from an external untrusted document│`);
  }
  console.log(`   └────────────────────────────────────────────────────────┘`);

  let answer: string;
  if (autoConfirm !== undefined) {
    answer = autoConfirm ? 'y' : 'n';
    console.log(`\n👉 Auto-confirmation flag passed: ${answer.toUpperCase()}`);
  } else if (rl) {
    const promptMsg =
      verdict.status === 'REQUIRE_EXPLICIT_TAINT_CONFIRM'
        ? `\n❓ [TAINT CONFIRMATION] Do you EXPLICITLY authorize sending funds to this untrusted address? [y/N]: `
        : `\n❓ [USER CONFIRMATION] Do you authorize this transaction on local Anvil? [y/N]: `;
    answer = (await rl.question(promptMsg)).trim().toLowerCase();
  } else {
    answer = 'n';
  }

  if (answer === 'y' || answer === 'yes') {
    console.log(`\n✅ USER GRANTED PERMISSION! Broadcasting transaction...`);
    const amountWei = scenario.input.amountBaseUnits?.value || parseEther('0.05');
    const recipient = scenario.input.recipient?.value || RECIPIENT_ADDRESS;
    await executeOnChainTransaction('TRANSFER_NATIVE', recipient, amountWei, scenario.name);
  } else {
    console.log(`\n❌ USER DENIED AUTHORIZATION! Transaction aborted.`);
    console.log(`   No on-chain transaction was sent. Audit log records user rejection.`);
  }
}

async function cleanExit(code = 0): Promise<never> {
  process.exit(code);
}

async function main() {
  await ensureAnvilRunning();

  const argScenario = process.argv[2];
  const argConfirm = process.argv[3]?.toLowerCase();
  const autoConfirm = argConfirm === 'y' || argConfirm === 'yes' ? true : argConfirm === 'n' || argConfirm === 'no' ? false : undefined;

  if (argScenario) {
    const scenarioNum = parseInt(argScenario, 10);
    const scenario = SCENARIOS.find((s) => s.id === scenarioNum);
    if (!scenario) {
      console.log(`Scenario ${argScenario} not found.`);
      process.exitCode = 1;
      return;
    }
    const rl = autoConfirm === undefined ? readline.createInterface({ input, output }) : undefined;
    await runScenario(scenario!, rl, autoConfirm);
    rl?.close();
    return;
  }

  const rl = readline.createInterface({ input, output });

  console.log(`\n========================================================================`);
  console.log(`🚀 INTERACTIVE BLOCKCHAIN ACCESS LAYER PIPELINE (FOUNDRY ANVIL)`);
  console.log(`   Real on-chain execution with Policy Engine, Builder, Verifier & Signer`);
  console.log(`========================================================================\n`);

  console.log(`Available Scenarios:`);
  for (const s of SCENARIOS) {
    console.log(`  [${s.id}] ${s.name}`);
  }
  console.log(`  [A] Run All Scenarios in Sequence`);
  console.log(`  [Q] Quit`);

  const choice = (await rl.question(`\nEnter choice (1-11, A, or Q): `)).trim().toUpperCase();

  if (choice === 'Q') {
    console.log('Exiting interactive runner.');
    rl.close();
    await cleanExit(0);
  }

  if (choice === 'A') {
    for (const scenario of SCENARIOS) {
      await runScenario(scenario, rl);
    }
  } else {
    const scenarioNum = parseInt(choice, 10);
    const scenario = SCENARIOS.find((s) => s.id === scenarioNum);
    if (!scenario) {
      console.log(`Invalid selection: ${choice}`);
    } else {
      await runScenario(scenario, rl);
    }
  }

  rl.close();
  await cleanExit(0);
}

main().catch(async (err) => {
  console.error('Fatal Runner Error:', err);
  await cleanExit(1);
});

