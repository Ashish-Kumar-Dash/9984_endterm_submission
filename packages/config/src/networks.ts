import {
  type Address,
  type Hex,
  createPublicClient,
  fallback,
  http,
  type PublicClient,
  type Transport,
} from 'viem';
import { sepolia, localhost } from 'viem/chains';

export interface TokenMetadata {
  address: Address;
  symbol: string;
  decimals: number;
}

export interface SpenderMetadata {
  address: Address;
  label: string;
}

export interface NetworkConfig {
  networkId: 'anvil' | 'sepolia';
  name: string;
  chainId: number;
  rpcUrl: string; // Default endpoint (routes through [13] Egress Gateway)
  heliosInternalRpcUrl?: string; // Internal Helios port (127.0.0.1:8546)
  upstreamExecutionRpcUrl?: string; // Upstream Sepolia Execution RPC
  fallbackExecutionRpcUrls?: string[]; // Upstream fallback Execution RPCs
  consensusRpcUrl?: string; // Upstream Beacon Consensus RPC for Helios
  weakSubjectivityCheckpoint?: string; // Pinned consensus checkpoint root
  explorerUrl?: string;
  isLocal: boolean;
  outcomeAssertionsAddress: Address;
  registryTokens: Record<string, TokenMetadata>;
  allowlistedSpenders: Record<string, SpenderMetadata>;
  policyLimits: {
    perTxLimitBaseUnits: bigint;
    dailyLimitBaseUnits: bigint;
    hardCapBaseUnits: bigint;
    maxApproveBaseUnits: bigint;
  };
}

/**
 * Deterministic CREATE2 address for OutcomeAssertions across Anvil and Sepolia (§5.9.8).
 * Factory: 0x4e59b44847b379578588920cA78FbF26c0B4956C | salt: bytes32(0)
 */
export const DETERMINISTIC_OUTCOME_ASSERTIONS_ADDRESS: Address =
  '0x29aa2FF7484548305307182604EE39985A1C2928';

/**
 * 1. Anvil Local Configuration (100% Offline / Harness Testing)
 * Chain ID: 31337
 * Used for Deliverable #3, #4, fast CI, and offline un-plug test.
 */
export const ANVIL_CONFIG: NetworkConfig = {
  networkId: 'anvil',
  name: 'Foundry Anvil Local',
  chainId: 31337,
  rpcUrl: process.env.ANVIL_RPC_URL || 'http://127.0.0.1:8545',
  isLocal: true,
  outcomeAssertionsAddress: DETERMINISTIC_OUTCOME_ASSERTIONS_ADDRESS,
  registryTokens: {
    USDC: {
      address: '0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0',
      symbol: 'USDC',
      decimals: 6,
    },
    WETH: {
      address: '0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9',
      symbol: 'WETH',
      decimals: 18,
    },
    USDT: {
      address: '0x0165878A594ca255338adfa4d48449f69242Eb8F',
      symbol: 'USDT',
      decimals: 6,
    },
    DAI: {
      address: '0xa513E6E4b8f2a923D98304ec87F64353C4D5C853',
      symbol: 'DAI',
      decimals: 18,
    },
    LINK: {
      address: '0x2279B7a0A67E3424514797733643AB599749223a',
      symbol: 'LINK',
      decimals: 18,
    },
    UNI: {
      address: '0x8A791620dd6260079BF849Dc5567aDC3F2FdC318',
      symbol: 'UNI',
      decimals: 18,
    },
  },
  allowlistedSpenders: {
    Permit2: {
      address: '0x000000000022D473030F116dDEE9F6B43aC78BA3',
      label: 'Canonical Permit2',
    },
    DelegationManager: {
      address: '0xDc64a140Aa3E981100a9becA4E685f962f0cF6C9',
      label: 'MetaMask Delegation Framework (Local)',
    },
    UniswapRouter: {
      address: '0x5FC8d32690cc91D4c39d9d3abcBD16989F875707',
      label: 'Local Router Mock',
    },
  },
  policyLimits: {
    perTxLimitBaseUnits: 1000000000000000000n, // 1.0 ETH
    dailyLimitBaseUnits: 5000000000000000000n, // 5.0 ETH
    hardCapBaseUnits: 10000000000000000000n,   // 10.0 ETH
    maxApproveBaseUnits: 1000000000n,           // 1000 USDC
  },
};

/**
 * 2. Sepolia Testnet Configuration (Public Testnet / MetaMask Demo)
 * Chain ID: 11155111
 * Used for Deliverable #1 (MetaMask EIP-7702 atomic batches, real OutcomeAssertions, Helios verification).
 * §5.14: rpcUrl points through [13] Egress Gateway checking listener, which routes to Helios light client
 * (or fails over across upstream public execution RPCs without stable identifiers/API keys).
 */
export const SEPOLIA_CONFIG: NetworkConfig = {
  networkId: 'sepolia',
  name: 'Ethereum Sepolia Testnet',
  chainId: 11155111,
  rpcUrl: process.env.EGRESS_RPC_URL || 'http://127.0.0.1:8545',
  heliosInternalRpcUrl: process.env.HELIOS_INTERNAL_RPC_URL || 'http://127.0.0.1:8546',
  upstreamExecutionRpcUrl:
    process.env.LOCAL_EXECUTION_RPC_URL ||
    process.env.SEPOLIA_RPC_URL ||
    process.env.ETHEREUM_RPC_URL ||
    'https://ethereum-sepolia-rpc.publicnode.com',
  fallbackExecutionRpcUrls: process.env.FALLBACK_RPC_URLS
    ? process.env.FALLBACK_RPC_URLS.split(',').map((s) => s.trim())
    : [
        'https://sepolia.drpc.org',
        'https://public.1rpc.io/sepolia',
      ],
  consensusRpcUrl:
    process.env.SEPOLIA_CONSENSUS_RPC_URL ||
    'https://ethereum-sepolia-beacon-api.publicnode.com',
  weakSubjectivityCheckpoint: process.env.SEPOLIA_CHECKPOINT,
  explorerUrl: 'https://sepolia.etherscan.io',
  isLocal: false,
  // Where `forge script packages/assertions/script/DeployOutcomeAssertions.s.sol` puts the current bytecode (CREATE2,
  // EIP-2470 factory). It moves whenever the contract changes. The previous value was never deployed on Sepolia. The UI
  // server batches only when it finds code here.
  outcomeAssertionsAddress: '0x1495188052DeeF78c8772e438173419c7534bD21',
  registryTokens: {
    USDC: {
      address: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238', // Official Sepolia USDC (Circle)
      symbol: 'USDC',
      decimals: 6,
    },
    WETH: {
      address: '0x7b79995e5f793A07Bc00c21412e50Ecae098E7f9', // Official Sepolia WETH
      symbol: 'WETH',
      decimals: 18,
    },
    USDT: {
      address: '0xaA8E23Fb1079EA71e0a56F48a2aA51851D8433D0', // Official Sepolia USDT
      symbol: 'USDT',
      decimals: 6,
    },
    DAI: {
      address: '0x68194a729C2450ad26072b3D33ADaCbcef39D574', // Official Sepolia DAI
      symbol: 'DAI',
      decimals: 18,
    },
    LINK: {
      address: '0x779877A7B0D9E8603169DdbD7836e478b4624789', // Official Sepolia LINK (Chainlink)
      symbol: 'LINK',
      decimals: 18,
    },
    UNI: {
      address: '0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984', // Official Sepolia UNI (Uniswap)
      symbol: 'UNI',
      decimals: 18,
    },
  },
  allowlistedSpenders: {
    Permit2: {
      address: '0x000000000022D473030F116dDEE9F6B43aC78BA3',
      label: 'Canonical Permit2',
    },
    MetaMaskDelegationManager: {
      address: '0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3', // MetaMask DelegationManager v1.3 (has code on Sepolia; 0xDb6f…5896 has none)
      label: 'MetaMask Delegation Framework (Sepolia)',
    },
    AllowedTargetsEnforcer: {
      address: '0x7F20f61b1f09b08D970938F6fa563634d65c4EeB',
      label: 'MetaMask AllowedTargetsEnforcer',
    },
    AllowedMethodsEnforcer: {
      address: '0x2c21fD0Cb9DC8445CB3fb0DC5E7Bb0Aca01842B5',
      label: 'MetaMask AllowedMethodsEnforcer',
    },
    UniswapRouter: {
      address: '0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E', // Official Sepolia SwapRouter02
      label: 'Uniswap SwapRouter02',
    },
  },
  policyLimits: {
    perTxLimitBaseUnits: 1000000000000000000n, // 1.0 ETH
    dailyLimitBaseUnits: 5000000000000000000n, // 5.0 ETH
    hardCapBaseUnits: 10000000000000000000n,   // 10.0 ETH
    maxApproveBaseUnits: 1000000000n,           // 1000 USDC
  },
};

export const SUPPORTED_NETWORKS: Record<number, NetworkConfig> = {
  31337: ANVIL_CONFIG,
  11155111: SEPOLIA_CONFIG,
};

/** Configured/supported chain IDs derived from `SUPPORTED_NETWORKS` (Anvil 31337, Sepolia 11155111). */
export const ALLOWED_CHAIN_IDS: ReadonlySet<number> = new Set(
  Object.values(SUPPORTED_NETWORKS).map((n) => n.chainId),
);

/** Known chain names to chain IDs (used by resolver/access-layer to recognise chain mentions). */
export const BUNDLED_CHAINS: Readonly<Record<string, { chainId: number; name: string }>> = {
  ethereum: { chainId: 1, name: 'ethereum' },
  mainnet: { chainId: 1, name: 'ethereum' },
  sepolia: { chainId: 11155111, name: 'sepolia' },
  base: { chainId: 8453, name: 'base' },
  arbitrum: { chainId: 42161, name: 'arbitrum' },
  optimism: { chainId: 10, name: 'optimism' },
  anvil: { chainId: 31337, name: 'anvil' },
};

export interface BundledTokenInfo {
  symbol: string;
  address: string;
  decimals: number;
  chainId: number;
}

/** Single canonical bundled token registry: Anvil & Sepolia derived from `SUPPORTED_NETWORKS`, plus mainnet/Base entries for cross-chain recognition. */
export const BUNDLED_TOKEN_REGISTRY: readonly BundledTokenInfo[] = [
  { symbol: 'ETH', address: 'NATIVE', decimals: 18, chainId: 1 },
  { symbol: 'USDC', address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', decimals: 6, chainId: 1 },
  { symbol: 'USDT', address: '0xdAC17F958D2ee523a2206206994597C13D831ec7', decimals: 6, chainId: 1 },
  { symbol: 'DAI', address: '0x6B175474E89094C44Da98b954EedeAC495271d0F', decimals: 18, chainId: 1 },
  { symbol: 'WBTC', address: '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599', decimals: 8, chainId: 1 },
  { symbol: 'WETH', address: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', decimals: 18, chainId: 1 },
  ...Object.values(SUPPORTED_NETWORKS).flatMap((net) => [
    { symbol: 'ETH', address: 'NATIVE', decimals: 18, chainId: net.chainId },
    ...Object.values(net.registryTokens).map((t) => ({
      symbol: t.symbol,
      address: t.address,
      decimals: t.decimals,
      chainId: net.chainId,
    })),
  ]),
  { symbol: 'ETH', address: 'NATIVE', decimals: 18, chainId: 8453 },
  { symbol: 'USDC', address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', decimals: 6, chainId: 8453 },
];

/** Lower-cased symbol -> decimals map derived from `BUNDLED_TOKEN_REGISTRY`. */
export const TOKEN_DECIMALS: Readonly<Record<string, number>> = Object.fromEntries(
  BUNDLED_TOKEN_REGISTRY.map((t) => [t.symbol.toLowerCase(), t.decimals]),
);

/**
 * Creates a viem PublicClient with fallback failover (§5.14).
 * On Sepolia: routes through [13] Egress Gateway -> Helios, failing over across upstream RPCs.
 * On Anvil: connects directly to local Anvil port.
 */
export function createViemClientForNetwork(network: NetworkConfig): PublicClient {
  const chain = network.isLocal ? localhost : sepolia;

  if (network.isLocal) {
    return createPublicClient({
      chain,
      transport: http(network.rpcUrl, { timeout: 10_000 }),
    });
  }

  const transports: Transport[] = [
    http(network.rpcUrl, { timeout: 10_000 }),
  ];

  if (network.upstreamExecutionRpcUrl) {
    transports.push(http(network.upstreamExecutionRpcUrl, { timeout: 10_000 }));
  }

  if (network.fallbackExecutionRpcUrls) {
    for (const fb of network.fallbackExecutionRpcUrls) {
      transports.push(http(fb, { timeout: 10_000 }));
    }
  }

  return createPublicClient({
    chain,
    transport: fallback(transports, { rank: false, retryCount: 2 }),
  });
}

/**
 * Resolves active network configuration from environment variable `CHAIN_ENV` ('anvil' | 'sepolia')
 * or fallback to Anvil local node.
 */
export function getActiveNetwork(requestedEnv?: string): NetworkConfig {
  const env = (requestedEnv || process.env.CHAIN_ENV || 'anvil').toLowerCase();
  if (env === 'sepolia' || env === '11155111') {
    return SEPOLIA_CONFIG;
  }
  return ANVIL_CONFIG;
}

/**
 * Returns PolicyConfig derived from the chosen network
 */
export function getPolicyConfigForNetwork(network: NetworkConfig, spentToday: bigint = 0n) {
  const allowlisted = Object.values(network.allowlistedSpenders).map((s) => s.address);
  return {
    configuredChainId: network.chainId,
    perTxLimitBaseUnits: network.policyLimits.perTxLimitBaseUnits,
    dailyLimitBaseUnits: network.policyLimits.dailyLimitBaseUnits,
    hardCapBaseUnits: network.policyLimits.hardCapBaseUnits,
    spentTodayBaseUnits: spentToday,
    maxApproveBaseUnits: network.policyLimits.maxApproveBaseUnits,
    allowlistedSpenders: allowlisted,
  };
}
