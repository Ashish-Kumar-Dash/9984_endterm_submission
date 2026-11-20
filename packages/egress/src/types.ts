import { z } from 'zod';

export type TierNumber = 1 | 2 | 3;
export type ModeType = 'HELIOS' | 'PUBLIC_RPC' | 'LOCAL_MODE' | 'NONE';
/** CROSS_CHECKED: Tier 2 answers agreed between two independent providers (crossCheck.ts); not a proof. */
export type TrustType = 'VERIFIED' | 'CROSS_CHECKED' | 'UNVERIFIED' | 'LOCAL' | 'NONE';

export const CircuitBreakerConfigSchema = z.object({
  failureThreshold: z.number().int().positive().default(3),
  cooldownMs: z.number().int().positive().default(30000),
  baseBackoffMs: z.number().int().positive().default(500),
  maxBackoffMs: z.number().int().positive().default(5000),
});
export type CircuitBreakerConfig = z.infer<typeof CircuitBreakerConfigSchema>;

export const Tier1HeliosConfigSchema = z.object({
  internalPort: z.number().int().positive().default(8546),
  binaryPath: z.string().optional(),
  executionRpcUrls: z.array(z.string().url()).min(1).default([
    'https://ethereum-sepolia.publicnode.com',
    'https://ethereum-sepolia-rpc.publicnode.com',
    'https://gateway.tenderly.co/public/sepolia',
    'https://eth-sepolia.api.onfinality.io/public',
    'https://ethereum-sepolia-rpc.blockreq.com/v1/rpc/public',
  ]),
  // Helios bootstraps from /eth/v1/beacon/light_client/bootstrap.
  // Only endpoints that actually serve this path are listed.
  // Verified 2026-11-20:
  //   - lodestar-sepolia.chainsafe.io: serves /eth/v1/beacon/light_client/bootstrap (Lodestar beacon node) ✓
  //   - sepolia.beaconcha.in: block-explorer only, does NOT serve beacon REST API — REMOVED
  //   - ethereum-sepolia-beacon-api.publicnode.com: returns 404 for light_client/bootstrap — REMOVED
  //   - beacon.sepolia.0xrpc.io: 0xrpc beacon REST endpoint, serves light_client/bootstrap ✓
  consensusRpcUrl: z.string().url().default('https://lodestar-sepolia.chainsafe.io'),
  consensusRpcUrls: z.array(z.string().url()).min(1).default([
    'https://lodestar-sepolia.chainsafe.io',
    'https://beacon.sepolia.0xrpc.io',
  ]),
  weakSubjectivityCheckpoint: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(),
  checkpointTimestamp: z.number().optional(), // Unix seconds or ms
});
export type Tier1HeliosConfig = z.infer<typeof Tier1HeliosConfigSchema>;

export const Tier2PublicRpcConfigSchema = z.object({
  endpoints: z.array(z.string().url()).min(1).default([
    'https://ethereum-sepolia.publicnode.com',
    'https://ethereum-sepolia-rpc.publicnode.com',
    'https://gateway.tenderly.co/public/sepolia',
    'https://eth-sepolia.api.onfinality.io/public',
    'https://ethereum-sepolia-rpc.blockreq.com/v1/rpc/public',
    'https://api.blockvectra.com/v1/eth_sepolia/public',
    'https://api.zan.top/eth-sepolia',
    'https://sepolia.rpc.sentio.xyz',
  ]),
  timeoutMs: z.number().int().positive().default(4000),
  maxStaleBlocks: z.number().int().nonnegative().default(5),
  /** Ask a second provider every state read and receipt, fail closed on disagreement (crossCheck.ts). */
  crossCheck: z.boolean().default(true),
  // `.default({})`, not `.prefault({})`: this package is on zod v3 (`^3.23.8`), where `.default()` already parses the
  // default through the inner schema - which is what we want, and what v4 renamed to `.prefault()`. `.prefault` does
  // not exist in v3, and using it degrades the inferred config type to `unknown`. Revisit only on a zod v4 upgrade.
  circuitBreaker: CircuitBreakerConfigSchema.default({}),
});
export type Tier2PublicRpcConfig = z.infer<typeof Tier2PublicRpcConfigSchema>;

export const Tier3LocalAnvilConfigSchema = z.object({
  internalPort: z.number().int().positive().default(8547),
  chainId: z.number().int().positive().default(31337),
  snapshotPath: z.string().default('packages/harness/fixtures/anvil-prague-state.json'),
});
export type Tier3LocalAnvilConfig = z.infer<typeof Tier3LocalAnvilConfigSchema>;

export const TorConfigSchema = z.object({
  enabled: z.boolean().default(false),
  proxyUrl: z.string().optional(),
  socksPort: z.number().int().positive().default(9050),
  controlPort: z.number().int().positive().default(9051),
  strictFailClosed: z.boolean().default(true),
});
export type TorConfig = z.infer<typeof TorConfigSchema>;

export const DEFAULT_ROLE_SPLIT: { read: string[]; verify: string[]; broadcast: string[] } = {
  read: [
    'https://ethereum-sepolia.publicnode.com',
    'https://gateway.tenderly.co/public/sepolia',
  ],
  verify: [
    'https://eth-sepolia.api.onfinality.io/public',
    'https://ethereum-sepolia-rpc.blockreq.com/v1/rpc/public',
  ],
  broadcast: [
    'https://api.blockvectra.com/v1/eth_sepolia/public',
    'https://api.zan.top/eth-sepolia',
  ],
};

export const RoleSplitConfigSchema = z.object({
  read: z.array(z.string().url()).min(1).default([...DEFAULT_ROLE_SPLIT.read]),
  verify: z.array(z.string().url()).min(1).default([...DEFAULT_ROLE_SPLIT.verify]),
  broadcast: z.array(z.string().url()).min(1).default([...DEFAULT_ROLE_SPLIT.broadcast]),
});
export type RoleSplitConfig = z.infer<typeof RoleSplitConfigSchema>;

export const JitterConfigSchema = z.object({
  enabled: z.boolean().default(false),
});

export const DecoyConfigSchema = z.object({
  enabled: z.boolean().default(true),
  k: z.number().int().min(1).max(16).default(8),
});
export type DecoyConfig = z.infer<typeof DecoyConfigSchema>;

export const RpcBackendConfigSchema = z.object({
  tierOrder: z.array(z.union([z.literal(1), z.literal(2), z.literal(3)])).default([1, 2, 3]),
  strictHelios: z.boolean().default(false),
  exposedPort: z.number().int().positive().default(8545),
  uiOrigin: z.string().default('http://127.0.0.1:5173'),
  metamaskOrigin: z.string().default('chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn'),
  // See the note on `circuitBreaker` above: `.default()` is the zod v3 spelling of "parse the default".
  tier1Helios: Tier1HeliosConfigSchema.default({}),
  tier2PublicRpc: Tier2PublicRpcConfigSchema.default({}),
  tier3LocalAnvil: Tier3LocalAnvilConfigSchema.default({}),
  tor: TorConfigSchema.default({}),
  roleSplit: RoleSplitConfigSchema.optional(),
  decoy: DecoyConfigSchema.default({}),
  jitter: JitterConfigSchema.default({}),
  secretsToBlock: z.array(z.string()).default([]),
});
export type RpcBackendConfig = z.infer<typeof RpcBackendConfigSchema>;
export type RpcInputConfig = z.input<typeof RpcBackendConfigSchema>;

export interface RpcBackendStatus {
  tier: TierNumber | null;
  mode: ModeType;
  trust: TrustType;
  urlRedacted: string;
  healthy: boolean;
  chainId: number | null;
  lastSwitchReason?: string;
  warning?: string;
  torStatus?: 'off' | 'connected' | 'unreachable';
  roleSplitActive?: boolean;
}

export interface EgressRecord {
  dest: string;
  bytes: number;
  purpose: string;
}
