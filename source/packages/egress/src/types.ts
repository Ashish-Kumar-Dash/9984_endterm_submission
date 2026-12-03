import { z } from 'zod';

export type TierNumber = 1 | 2 | 3;
/** USER_NODE: the one node the user configured (`ownNode`) serves every request in place of the public pools. */
export type ModeType = 'HELIOS' | 'PUBLIC_RPC' | 'USER_NODE' | 'LOCAL_MODE' | 'NONE';
/**
 * CROSS_CHECKED: Tier 2 answers agreed between two independent providers (crossCheck.ts); not a proof.
 * USER_NODE: answers come from the user's own node and are trusted as that node is (not cross-checked, not a proof).
 */
export type TrustType = 'VERIFIED' | 'CROSS_CHECKED' | 'UNVERIFIED' | 'USER_NODE' | 'LOCAL' | 'NONE';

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
    'https://gateway.tenderly.co/public/sepolia',
    'https://rpc.sepolia.ethpandaops.io',
    'https://1rpc.io/sepolia',
  ]),
  // Helios 0.12 moves its head only from /light_client/finality_update and answers "out of sync" once the head is
  // 60 s old. Nimbus refreshes that update every slot; Lodestar only once per epoch (head up to ~6.4 min stale), so it
  // is the fallback (test/helios-lag/RESULTS.md, 2026-12-02). Nimbus is plain http: it can delay updates but not forge
  // them (Helios checks their signatures), and the --checkpoint root is fetched over https only (spawnHelios).
  // publicnode's beacon API answers 404 to the light-client bootstrap and beaconcha.in has no beacon API, so neither is listed.
  consensusRpcUrl: z.string().url().default('http://unstable.sepolia.beacon-api.nimbus.team'),
  consensusRpcUrls: z.array(z.string().url()).min(1).default([
    'http://unstable.sepolia.beacon-api.nimbus.team',
    'https://lodestar-sepolia.chainsafe.io',
  ]),
  weakSubjectivityCheckpoint: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(),
  checkpointTimestamp: z.number().optional(), // Unix seconds or ms
});
export type Tier1HeliosConfig = z.infer<typeof Tier1HeliosConfigSchema>;

export const Tier2PublicRpcConfigSchema = z.object({
  endpoints: z.array(z.string().url()).min(1).default([
    'https://ethereum-sepolia-rpc.publicnode.com',
    'https://gateway.tenderly.co/public/sepolia',
    'https://rpc.sepolia.ethpandaops.io',
    'https://1rpc.io/sepolia',
  ]),
  timeoutMs: z.number().int().positive().default(4000),
  maxStaleBlocks: z.number().int().nonnegative().default(5),
  /** Ask a second provider every state read and receipt, fail closed on disagreement (crossCheck.ts). */
  crossCheck: z.boolean().default(true),
  /**
   * Account proofs (opt-in): balance and nonce reads at `latest` or a block number are answered from an `eth_getProof`
   * checked against the state root of a block header that two providers agree on. The proof request goes to one
   * provider only, so the second provider sees a block number, not the account. Same trust as cross-checking (two
   * independent operators must tell the same lie), not a consensus proof: only Helios (Tier 1) is VERIFIED.
   */
  accountProofs: z.boolean().default(false),
  // `.default({})`, not `.prefault({})`: this package is on zod v3 (`^3.23.8`), where `.default()` already parses the
  // default through the inner schema - which is what we want, and what v4 renamed to `.prefault()`. `.prefault` does
  // not exist in v3, and using it degrades the inferred config type to `unknown`. Revisit only on a zod v4 upgrade.
  circuitBreaker: CircuitBreakerConfigSchema.default({}),
});
export type Tier2PublicRpcConfig = z.infer<typeof Tier2PublicRpcConfigSchema>;

export const Tier3LocalAnvilConfigSchema = z.object({
  internalPort: z.number().int().positive().default(8547),
  chainId: z.number().int().positive().default(31337),
  // Optional: not committed (create with packages/harness/src/bootstrapAnvilState.ts). When missing, the local tier
  // starts an empty chain and reports "Snapshot file missing" in its status.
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
    'https://ethereum-sepolia-rpc.publicnode.com',
    'https://gateway.tenderly.co/public/sepolia',
    'https://ethereum-sepolia-rpc.blockreq.com/v1/rpc/public',
    'https://api.blockvectra.com/v1/eth_sepolia/public',
  ],
  verify: [
    'https://rpc.sepolia.ethpandaops.io',
  ],
  broadcast: [
    // Five keyless endpoints used two at a time (RoleSplitManager): the first sends, the second is the cross-check
    // witness for receipts. One that refuses (rate or usage limit) or fails is replaced by the next in this list, in
    // cyclic order, and passed over while its cooldown runs. Broadcasts and receipt lookups are single JSON-RPC
    // requests (tatum's keyless plan refuses batches).
    //
    // Order (checked 2026-11-28): every pair mixes a provider at the chain head (tatum, zan) with one that trails it by
    // a block or two (nodies, 0xrpc); a receipt counts as found only once both have it. 1rpc is last: its free plan is
    // a small per-IP daily quota, already used up on a home IP that day, and a Tor exit's is shared with everyone on it.
    'https://ethereum-sepolia.gateway.tatum.io',
    'https://ethereum-sepolia-public.nodies.app',
    // Refuses more than a request or two a second without a key ("cu limit exceeded"), then rotates out.
    'https://api.zan.top/eth-sepolia',
    // Dropped from the read pool for staleness (D-039); for receipts a block or two behind only delays "mined".
    'https://0xrpc.io/sep',
    'https://1rpc.io/sepolia',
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
  /**
   * When every provider of a role refuses for capacity or plan (rate limit, quota), where the request may go next.
   * ROLE_ONLY (default): only to Tier 2 endpoints no other role uses, so a read provider never also sees a broadcast or
   * a receipt lookup; with none left the provider's refusal is returned. CROSS_ROLE (`RPC_ROLE_FALLBACK=cross-role`):
   * to any Tier 2 endpoint, which keeps requests answered under rate limits but lets one provider link the account's
   * reads to its broadcasts. Either way a fallback answer is cross-checked like any other.
   */
  roleFallback: z.enum(['ROLE_ONLY', 'CROSS_ROLE']).default('ROLE_ONLY'),
  /**
   * The user's own Sepolia node (`SEPOLIA_RPC_URL`). When set it is the only upstream: it replaces the Helios and Tier 2
   * pools and the role split, Tier 2 has no second provider to cross-check against, and CentralEgress allows its host
   * and no other. Not combinable with `strictHelios`.
   */
  ownNode: z.object({ url: z.string().url() }).optional(),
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
  /** Tier 2 balance and nonce reads are answered from proofs (`tier2PublicRpc.accountProofs`). */
  accountProofs?: boolean;
}

export interface EgressRecord {
  /** The upstream URL, redacted (`redactUrl`): the provider's domain, never a path or key. */
  dest: string;
  bytes: number;
  purpose: string;
  /** The user request this call was made for (`requestScope.ts`); absent for start-up checks and background timers. */
  request_id?: string;
  /** Who asked the gateway: this app, a wallet extension, or the app's page. */
  caller?: 'app' | 'wallet' | 'page';
  /** JSON-RPC methods in the body, without their parameters. */
  methods?: string[];
  /** `to` of each `eth_call`: public contract addresses (feeds, resolvers, tokens), so the app can say what was read. */
  call_targets?: string[];
  /** The role-split provider role, when the role split routed it. */
  role?: 'read' | 'verify' | 'broadcast';
  /** A decoy-padded read: how many addresses the batch named (1 real + the decoys). */
  padded?: number;
  /** Sent through the Tor SOCKS proxy (loopback upstreams never are). */
  tor?: boolean;
  /** The backend tier in use: 1 Helios, 2 public or own node, 3 local Anvil. */
  tier?: number;
  /** Refused before leaving: `DLP` (a secret in the body) or `HOST` (not on the allowlist). */
  blocked?: 'DLP' | 'HOST';
}

/** What the header's layer menu can pick (`RpcBackendManager.selectLayer`). */
export type EgressLayer = 'tier1' | 'tier2' | 'tier2-proofs';
