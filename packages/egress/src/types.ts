import { z } from 'zod';

export type TierNumber = 1 | 2 | 3;
export type ModeType = 'HELIOS' | 'PUBLIC_RPC' | 'LOCAL_MODE' | 'NONE';
export type TrustType = 'VERIFIED' | 'UNVERIFIED' | 'LOCAL' | 'NONE';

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
    'https://ethereum-sepolia-rpc.publicnode.com',
    'https://sepolia.gateway.tenderly.co',
    'https://sepolia.drpc.org',
    'https://public.1rpc.io/sepolia',
    'https://ethereum-sepolia.blockpi.network/v1/rpc/public',
  ]),
  consensusRpcUrl: z.string().url().default('https://ethereum-sepolia-beacon-api.publicnode.com'),
  weakSubjectivityCheckpoint: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(),
  checkpointTimestamp: z.number().optional(), // Unix seconds or ms
});
export type Tier1HeliosConfig = z.infer<typeof Tier1HeliosConfigSchema>;

export const Tier2PublicRpcConfigSchema = z.object({
  endpoints: z.array(z.string().url()).min(1).default([
    'https://ethereum-sepolia-rpc.publicnode.com',
    'https://sepolia.gateway.tenderly.co',
    'https://sepolia.drpc.org',
    'https://public.1rpc.io/sepolia',
    'https://ethereum-sepolia.blockpi.network/v1/rpc/public',
  ]),
  timeoutMs: z.number().int().positive().default(4000),
  maxStaleBlocks: z.number().int().nonnegative().default(5),
  circuitBreaker: CircuitBreakerConfigSchema.prefault({}),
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
  socksPort: z.number().int().positive().default(9050),
  controlPort: z.number().int().positive().default(9051),
});
export type TorConfig = z.infer<typeof TorConfigSchema>;

export const RpcBackendConfigSchema = z.object({
  tierOrder: z.array(z.union([z.literal(1), z.literal(2), z.literal(3)])).default([1, 2, 3]),
  exposedPort: z.number().int().positive().default(8545),
  uiOrigin: z.string().default('http://127.0.0.1:5173'),
  metamaskOrigin: z.string().default('chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn'),
  tier1Helios: Tier1HeliosConfigSchema.prefault({}),
  tier2PublicRpc: Tier2PublicRpcConfigSchema.prefault({}),
  tier3LocalAnvil: Tier3LocalAnvilConfigSchema.prefault({}),
  tor: TorConfigSchema.prefault({}),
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
}

export interface EgressRecord {
  dest: string;
  bytes: number;
  purpose: string;
}
