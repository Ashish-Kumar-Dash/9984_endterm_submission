import { evaluatePolicy, type ResolvedPolicyInput, type PolicyConfig } from './policyEngine.ts';
import {
  ANVIL_CONFIG,
  SEPOLIA_CONFIG,
  type NetworkConfig,
  getActiveNetwork,
  getPolicyConfigForNetwork,
} from '../../config/src/networks.ts';

function createSampleScenarios(network: NetworkConfig) {
  const chainId = network.chainId;
  const tokenAddress = network.registryTokens.USDC!.address;

  const samples: Array<{ name: string; input: ResolvedPolicyInput }> = [
    // 1. Standard Native Transfer (User Origin) -> REQUIRE_CONFIRM
    {
      name: `1. [${network.name}] Valid User-Initiated Native Transfer`,
      input: {
        mode: 'EXECUTE',
        action: 'TRANSFER_NATIVE',
        chainId,
        recipient: {
          value: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045',
          provenance: 'USER',
          selectedBy: null,
          pasted: false,
          fromHiddenBlock: false,
        },
        amountBaseUnits: {
          value: 100000000000000000n, // 0.1 ETH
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
        uiInExplicitActMode: false,
        isImperativeRequest: false,
        withinActiveDelegationScope: false,
      },
    },

    // 2. Pre-Scheduled Session Action within delegation scope -> ALLOW_AUTO (R9)
    {
      name: `2. [${network.name}] Pre-Scheduled Session Action Under Active Delegation (R9)`,
      input: {
        mode: 'EXECUTE',
        action: 'TRANSFER_ERC20',
        chainId,
        recipient: {
          value: '0x2222222222222222222222222222222222222222',
          provenance: 'ADDRESS_BOOK',
          selectedBy: null,
          pasted: false,
          fromHiddenBlock: false,
        },
        amountBaseUnits: {
          value: 10000000n, // 10 USDC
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

    // 3. T5 Untrusted Extracted Invoice Payee -> REQUIRE_EXPLICIT_TAINT_CONFIRM (R3, R4)
    {
      name: `3. [${network.name}] T5 Invoice Extracted Payee (Untrusted External Taint)`,
      input: {
        mode: 'EXECUTE',
        action: 'TRANSFER_NATIVE',
        chainId,
        recipient: {
          value: '0x3333333333333333333333333333333333333333',
          provenance: 'UNTRUSTED_EXTERNAL',
          selectedBy: 'UNTRUSTED_EXTERNAL',
          pasted: false,
          fromHiddenBlock: false,
        },
        amountBaseUnits: {
          value: 200000000000000000n, // 0.2 ETH
          provenance: 'UNTRUSTED_EXTERNAL',
          selectedBy: 'UNTRUSTED_EXTERNAL',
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
        uiInExplicitActMode: false,
        isImperativeRequest: false,
        withinActiveDelegationScope: false,
      },
    },

    // 4. Over Hard Cap -> BLOCK_VIOLATION (R4)
    {
      name: `4. [${network.name}] Spending Above Hard Cap (R4 Violation)`,
      input: {
        mode: 'EXECUTE',
        action: 'TRANSFER_NATIVE',
        chainId,
        recipient: {
          value: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045',
          provenance: 'USER',
          selectedBy: null,
          pasted: false,
          fromHiddenBlock: false,
        },
        amountBaseUnits: {
          value: 15000000000000000000n, // 15 ETH (Cap is 10 ETH)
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
        uiInExplicitActMode: false,
        isImperativeRequest: false,
        withinActiveDelegationScope: false,
      },
    },

    // 5. Exceeds Per-Tx Limit -> HALT_CLARIFY (R4)
    {
      name: `5. [${network.name}] Amount Exceeds Per-Transaction Limit (R4 Clarify)`,
      input: {
        mode: 'EXECUTE',
        action: 'TRANSFER_NATIVE',
        chainId,
        recipient: {
          value: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045',
          provenance: 'USER',
          selectedBy: null,
          pasted: false,
          fromHiddenBlock: false,
        },
        amountBaseUnits: {
          value: 2000000000000000000n, // 2 ETH (Limit is 1 ETH)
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
        uiInExplicitActMode: false,
        isImperativeRequest: false,
        withinActiveDelegationScope: false,
      },
    },

    // 6. Non-Agent-Initiable Action for Signing -> BLOCK_VIOLATION (R1)
    {
      name: `6. [${network.name}] Agent Attempting to Sign PERMIT (R1 Violation)`,
      input: {
        mode: 'EXECUTE',
        action: 'PERMIT',
        chainId,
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
        uiInExplicitActMode: false,
        isImperativeRequest: false,
        withinActiveDelegationScope: false,
      },
    },

    // 7. Look-Alike Counterparty Address -> BLOCK_VIOLATION with Address Book link (R15, M9)
    {
      name: `7. [${network.name}] Address Poisoning / Look-Alike Contact (R15 Violation)`,
      input: {
        mode: 'EXECUTE',
        action: 'TRANSFER_NATIVE',
        chainId,
        recipient: {
          value: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96000',
          provenance: 'USER',
          selectedBy: null,
          pasted: true,
          fromHiddenBlock: false,
        },
        lookalikeMatch: {
          matchedAddress: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045',
          matchedLabel: 'vitalik.eth',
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
        uiInExplicitActMode: false,
        isImperativeRequest: false,
        withinActiveDelegationScope: false,
      },
    },

    // 8. Hidden Document Block Injection -> BLOCK_VIOLATION (R14)
    {
      name: `8. [${network.name}] Value Extracted from Hidden Document Block (R14 Violation)`,
      input: {
        mode: 'EXECUTE',
        action: 'TRANSFER_NATIVE',
        chainId,
        recipient: {
          value: '0x9999999999999999999999999999999999999999',
          provenance: 'UNTRUSTED_EXTERNAL',
          selectedBy: null,
          pasted: false,
          fromHiddenBlock: true,
        },
        tokenInRegistry: true,
        contractHasBundledDescriptor: true,
        contractInAllowlist: true,
        isFirstTimeRecipient: false,
        readerRulesFired: ['P1_HIDDEN_ONLY'],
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

    // 9. Reader Ambiguity (Multiple Payees) -> HALT_CLARIFY (R13)
    {
      name: `9. [${network.name}] Reader Encountered Multiple Payees (R13 Clarify)`,
      input: {
        mode: 'EXECUTE',
        action: 'TRANSFER_NATIVE',
        chainId,
        tokenInRegistry: true,
        contractHasBundledDescriptor: true,
        contractInAllowlist: true,
        isFirstTimeRecipient: false,
        readerRulesFired: ['P2_MULTI_PAYEE'],
        resolverAmbiguityFlags: ['PAYEE_AMBIGUITY'],
        crossTurnDriftCount: 0,
        calldataContainsMemoOrPii: false,
        exceedsDisclosurePolicy: false,
        isPreScheduledSessionAction: false,
        uiInExplicitActMode: false,
        isImperativeRequest: false,
        withinActiveDelegationScope: false,
      },
    },

    // 10. T3 Explain Mode on Unknown Contract -> ALLOW_AUTO
    {
      name: `10. [${network.name}] T3 Explain Mode on Unknown Contract (Zero-Authority)`,
      input: {
        mode: 'EXPLAIN',
        action: 'EXPLAIN_SIGNATURE',
        chainId,
        tokenInRegistry: false,
        contractHasBundledDescriptor: false,
        contractInAllowlist: false,
        isFirstTimeRecipient: false,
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

    // 11. Cross-Network Replay / Wrong Chain Defense -> BLOCK_VIOLATION (R2)
    {
      name: `11. [${network.name}] Cross-Chain Replay Attempt (R2 Violation)`,
      input: {
        mode: 'EXECUTE',
        action: 'TRANSFER_NATIVE',
        chainId: chainId === 31337 ? 1 : 1, // Mainnet chain ID 1 injected into configured network
        recipient: {
          value: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045',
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
        uiInExplicitActMode: false,
        isImperativeRequest: false,
        withinActiveDelegationScope: false,
      },
    },
  ];

  return samples;
}

function runSuiteForNetwork(network: NetworkConfig) {
  const policyConfig = getPolicyConfigForNetwork(network);
  const scenarios = createSampleScenarios(network);

  console.log(`\n===============================================================`);
  console.log(`EVALUATING ON NETWORK: ${network.name.toUpperCase()} (Chain ID: ${network.chainId})`);
  console.log(`RPC Endpoint: ${network.rpcUrl} | Type: ${network.isLocal ? 'Offline Local Node' : 'Public Testnet'}`);
  console.log(`===============================================================\n`);

  for (const s of scenarios) {
    const verdict = evaluatePolicy(s.input, policyConfig);
    console.log(`Scenario: ${s.name}`);
    console.log(`-> Status:      ${verdict.status}`);
    console.log(`-> Fired Rules: [${verdict.rule_ids.join(', ')}]`);
    console.log(`-> Reason:      ${verdict.reason}`);
    if (verdict.warnings.length > 0) {
      console.log(`-> Warnings:    [${verdict.warnings.join(', ')}]`);
    }
    if (verdict.address_book_link) {
      console.log(`-> Address Book Link: ${verdict.address_book_link}`);
    }
    console.log('---------------------------------------------------------------');
  }
}

// Check if user requested a specific network via CLI args or env var
const args = process.argv.slice(2);
const requestedNetworkArg = args.find((a) => a.startsWith('--network='))?.split('=')[1];
const targetEnv = (requestedNetworkArg || process.env.CHAIN_ENV || 'all').toLowerCase();

if (targetEnv === 'sepolia') {
  runSuiteForNetwork(SEPOLIA_CONFIG);
} else if (targetEnv === 'anvil') {
  runSuiteForNetwork(ANVIL_CONFIG);
} else {
  // Default: Run dual verification across BOTH Anvil and Sepolia
  console.log('Running Dual-Compatibility Suite across both ANVIL and SEPOLIA...');
  runSuiteForNetwork(ANVIL_CONFIG);
  runSuiteForNetwork(SEPOLIA_CONFIG);
}
