/**
 * Sepolia Layer Chain Configuration
 *
 * Scope & Safety Rules (AGENTS.md):
 * - Chain allowlist: 31337 (Anvil) and 11155111 (Sepolia) only.
 * - No mainnet (Chain ID 1) is accepted under any circumstances.
 * - No other file may hardcode a chainId.
 * - RPC URLs come from environment variable NAMES only (no hardcoded URLs).
 * - Supports offline stand-in mode where local Anvil (--chain-id 11155111) represents Sepolia for tests.
 */

export const CHAIN_ID_ANVIL = 31337 as const;
export const CHAIN_ID_SEPOLIA = 11155111 as const;
export const ANVIL_CHAIN_ID = CHAIN_ID_ANVIL;
export const SEPOLIA_CHAIN_ID = CHAIN_ID_SEPOLIA;
export const FORBIDDEN_MAINNET_CHAIN_ID = 1 as const;

export type SupportedChainId = typeof CHAIN_ID_ANVIL | typeof CHAIN_ID_SEPOLIA;

export const ALLOWED_CHAIN_IDS: readonly SupportedChainId[] = [
  CHAIN_ID_ANVIL,
  CHAIN_ID_SEPOLIA,
] as const;

/**
 * Environment variable names for RPC URLs (names only, no values).
 */
export const RPC_ENV_VARS = {
  ANVIL: 'ANVIL_RPC_URL',
  SEPOLIA: 'SEPOLIA_RPC_URL',
  SEPOLIA_STANDIN: 'SEPOLIA_STANDIN_RPC_URL',
} as const;

export interface ChainConfig {
  readonly chainId: SupportedChainId;
  readonly name: string;
  readonly networkKey: 'anvil' | 'sepolia';
  readonly isLocal: boolean;
  readonly isStandIn: boolean;
  readonly rpcEnvVar: string;
  readonly fallbackRpcEnvVar?: string;
  readonly explorerUrl?: string;
}

export interface ChainLookupOptions {
  /**
   * If true, enables stand-in mode where a local Anvil instance running with
   * `--chain-id 11155111` represents Sepolia for offline tests.
   */
  standIn?: boolean;
  /**
   * Optional custom environment map to read env var values from (defaults to process.env).
   */
  env?: Record<string, string | undefined>;
}

/**
 * 1. Anvil Local Configuration
 * Chain ID: 31337
 */
export const ANVIL_CHAIN_CONFIG: ChainConfig = {
  chainId: CHAIN_ID_ANVIL,
  name: 'Anvil Local Node',
  networkKey: 'anvil',
  isLocal: true,
  isStandIn: false,
  rpcEnvVar: RPC_ENV_VARS.ANVIL,
};

/**
 * 2. Sepolia Testnet Configuration (Public Testnet)
 * Chain ID: 11155111
 */
export const SEPOLIA_CHAIN_CONFIG: ChainConfig = {
  chainId: CHAIN_ID_SEPOLIA,
  name: 'Ethereum Sepolia Testnet',
  networkKey: 'sepolia',
  isLocal: false,
  isStandIn: false,
  rpcEnvVar: RPC_ENV_VARS.SEPOLIA,
  explorerUrl: 'https://sepolia.etherscan.io',
};

/**
 * 3. Sepolia Stand-in Mode Configuration (Local Anvil running --chain-id 11155111)
 * Used for offline property, fuzz, and unit tests without hitting public testnet.
 */
export const SEPOLIA_STANDIN_CHAIN_CONFIG: ChainConfig = {
  chainId: CHAIN_ID_SEPOLIA,
  name: 'Sepolia Local Anvil Stand-in',
  networkKey: 'sepolia',
  isLocal: true,
  isStandIn: true,
  rpcEnvVar: RPC_ENV_VARS.SEPOLIA_STANDIN,
  fallbackRpcEnvVar: RPC_ENV_VARS.ANVIL,
};

/**
 * Type guard for supported chain IDs.
 */
export function isSupportedChainId(chainId: number): chainId is SupportedChainId {
  return chainId === CHAIN_ID_ANVIL || chainId === CHAIN_ID_SEPOLIA;
}

/**
 * Determines whether stand-in mode is active based on options or environment variables.
 */
export function isStandInActive(
  options?: ChainLookupOptions,
  env: Record<string, string | undefined> = options?.env ?? process.env
): boolean {
  if (typeof options?.standIn === 'boolean') {
    return options.standIn;
  }
  const flag = env.SEPOLIA_STANDIN;
  return flag === 'true' || flag === '1';
}

/**
 * Retrieves the chain configuration for an allowed chain ID.
 *
 * @throws {Error} if chainId is 1 (Mainnet is strictly forbidden).
 * @throws {Error} if chainId is not in the allowlist (31337 or 11155111).
 */
export function getChainConfig(chainId: number, options?: ChainLookupOptions): ChainConfig {
  if (chainId === FORBIDDEN_MAINNET_CHAIN_ID) {
    throw new Error(
      'Chain ID 1 (Ethereum Mainnet) is strictly forbidden. Only testnets (11155111) and local chains (31337) are allowed.'
    );
  }

  if (!isSupportedChainId(chainId)) {
    throw new Error(
      `Unsupported chain ID: ${chainId}. Allowed chain IDs are 31337 (Anvil) and 11155111 (Sepolia).`
    );
  }

  if (chainId === CHAIN_ID_SEPOLIA) {
    if (isStandInActive(options)) {
      return SEPOLIA_STANDIN_CHAIN_CONFIG;
    }
    return SEPOLIA_CHAIN_CONFIG;
  }

  return ANVIL_CHAIN_CONFIG;
}

/**
 * Resolves the RPC URL for a chain ID by looking up the environment variable NAME specified in the configuration.
 * Never hardcodes or returns a static fallback URL.
 *
 * @throws {Error} if the required environment variable is not defined or is empty.
 */
export function getRpcUrl(chainId: number, options?: ChainLookupOptions): string {
  const config = getChainConfig(chainId, options);
  const env = options?.env ?? process.env;

  const primaryValue = env[config.rpcEnvVar];
  if (primaryValue !== undefined && primaryValue.trim() !== '') {
    return primaryValue.trim();
  }

  if (config.fallbackRpcEnvVar) {
    const fallbackValue = env[config.fallbackRpcEnvVar];
    if (fallbackValue !== undefined && fallbackValue.trim() !== '') {
      return fallbackValue.trim();
    }
  }

  throw new Error(
    `RPC URL environment variable "${config.rpcEnvVar}" is not set or empty for chain ${chainId} (${config.name}).`
  );
}

