import type http from 'node:http';
import net from 'node:net';
import { ANVIL_CONFIG } from '@acl/config';
import {
  DecoyPadder,
  fileCohortStore,
  RpcBackendManager,
  roleSplitFromEnv,
  startCheckingRpcListener,
  DEFAULT_ROLE_SPLIT,
  Tier1HeliosConfigSchema,
  Tier2PublicRpcConfigSchema,
  type EgressRecord,
  type RpcInputConfig,
} from '@acl/egress';
import type { UnsignedPayload } from '@acl/interfaces';
import type { Address, TransactionSerializable } from 'viem';

/**
 * Egress gateway port configuration, validation (`ACL_EGRESS_PORT`), and lifecycle.
 *
 * Defaults:
 * - Sepolia: 8545 (so MetaMask can connect to 127.0.0.1:8545)
 * - Anvil:   8546 (so Anvil keeps 127.0.0.1:8545 as the Tier 3 local upstream and the checking gateway listens on 8546)
 */
export const ANVIL_DEFAULT_PORT = 8545;
export const SEPOLIA_DEFAULT_EGRESS_PORT = 8545;
export const ANVIL_DEFAULT_EGRESS_PORT = 8546;

export interface ParseEgressPortOptions {
  isAnvil: boolean;
  anvilPort?: number;
}

/**
 * Parses and validates `ACL_EGRESS_PORT`.
 * - Must be an integer in 1024..65535 when provided.
 * - Defaults to 8546 in Anvil mode and 8545 in Sepolia mode when unset or empty.
 * - Refuses if the chosen egress port equals the Anvil port in Anvil mode.
 */
export function parseEgressPort(raw: string | undefined, opts: ParseEgressPortOptions): number {
  const anvilPort = opts.anvilPort ?? ANVIL_DEFAULT_PORT;
  const trimmed = raw?.trim();
  let port: number;

  if (!trimmed) {
    port = opts.isAnvil ? ANVIL_DEFAULT_EGRESS_PORT : SEPOLIA_DEFAULT_EGRESS_PORT;
  } else {
    if (!/^\d+$/.test(trimmed)) {
      throw new Error(
        `Invalid ACL_EGRESS_PORT="${raw}": must be an integer between 1024 and 65535 (loopback 127.0.0.1 only).`
      );
    }
    port = Number(trimmed);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      throw new Error(
        `Invalid ACL_EGRESS_PORT=${raw}: must be an unprivileged port between 1024 and 65535.`
      );
    }
  }

  if (opts.isAnvil && port === anvilPort) {
    throw new Error(
      `Invalid ACL_EGRESS_PORT=${port}: egress port cannot equal the Anvil port (${anvilPort}) in Anvil mode. Set ACL_EGRESS_PORT to a different port (default ${ANVIL_DEFAULT_EGRESS_PORT}).`
    );
  }

  return port;
}

/**
 * The user's own Sepolia node, from `SEPOLIA_RPC_URL` (or its older name `LOCAL_EXECUTION_RPC_URL`). Read when called,
 * after `.env` is loaded, never at import. Null when neither is set.
 */
export function ownNodeFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.SEPOLIA_RPC_URL?.trim() || env.LOCAL_EXECUTION_RPC_URL?.trim() || null;
}

/** Hosts of the providers this app already uses by default. Naming one of them is not "your own node". */
const BUILTIN_PUBLIC_HOSTS: ReadonlySet<string> = new Set(
  [
    ...Tier2PublicRpcConfigSchema.parse({}).endpoints,
    ...Tier1HeliosConfigSchema.parse({}).executionRpcUrls,
    ...DEFAULT_ROLE_SPLIT.read,
    ...DEFAULT_ROLE_SPLIT.verify,
    ...DEFAULT_ROLE_SPLIT.broadcast,
  ].map((u) => new URL(u).hostname.toLowerCase())
);

export function isLoopbackHost(host: string): boolean {
  return host === 'localhost' || host === '::1' || host === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/** This machine or the user's own network: plain http there does not cross the internet. */
export function isPrivateHost(host: string): boolean {
  if (isLoopbackHost(host)) return true;
  if (/^(10\.\d+|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d+\.\d+$/.test(host)) return true;
  return /\.(local|lan|internal|home\.arpa)$/.test(host);
}

/**
 * `RPC_ROLE_FALLBACK=cross-role` lets a request whose role's providers all refuse (rate limit, quota) go to a provider
 * of another role. Off by default: it keeps the app answering under rate limits, but one provider can then see both an
 * account's reads and its broadcasts. Any other value, or none, keeps fallbacks inside the role.
 */
export function roleFallbackFromEnv(env: NodeJS.ProcessEnv = process.env): 'ROLE_ONLY' | 'CROSS_ROLE' {
  return env.RPC_ROLE_FALLBACK?.trim().toLowerCase() === 'cross-role' ? 'CROSS_ROLE' : 'ROLE_ONLY';
}

/**
 * Optional weak-subjectivity checkpoint for Helios (`ACL_HELIOS_CHECKPOINT`), eliminating TOFU on the beacon
 * endpoint. Fails closed on a malformed value rather than silently falling back to TOFU.
 */
export function heliosCheckpointFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.ACL_HELIOS_CHECKPOINT?.trim();
  if (!raw) return undefined;
  if (!/^0x[0-9a-fA-F]{64}$/.test(raw)) {
    throw new Error(`Invalid ACL_HELIOS_CHECKPOINT="${raw}": expected a 32-byte 0x-prefixed hex root (0x + 64 hex chars).`);
  }
  return raw;
}

export type OwnNodeChoice = { url: string } | { ignored: string };

/**
 * Checks the node the user named before anything connects to it. Throws on a value that cannot be used safely, so the
 * server stops rather than quietly using the public providers:
 * - only http(s); plain http only to this machine or a private network (anything else would cross the internet in clear);
 * - not the gateway's own address, which would forward every request back to itself.
 * A URL on one of the built-in public providers (the old `.env.example` line) is ignored with a reason, and the
 * cross-checked public pool stays in use: one public node alone would be less checked, not more independent.
 */
export function resolveOwnNode(raw: string, egressPort: number): OwnNodeChoice {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`SEPOLIA_RPC_URL="${raw}" is not a URL. Set it to your node's JSON-RPC address, e.g. http://127.0.0.1:8547.`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`SEPOLIA_RPC_URL must be an http(s) JSON-RPC address, not ${u.protocol}`);
  }
  const host = u.hostname.toLowerCase();
  if (BUILTIN_PUBLIC_HOSTS.has(host)) {
    return { ignored: `SEPOLIA_RPC_URL names ${host}, one of the built-in public providers, so it is ignored and the cross-checked public pool is used. Set it to your own node to use only that node.` };
  }
  const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  if (isLoopbackHost(host) && port === egressPort) {
    throw new Error(`SEPOLIA_RPC_URL=${u.origin} is this app's own gateway port (${egressPort}): the gateway would forward to itself. Run your node on another port (e.g. 8547), or move the gateway with ACL_EGRESS_PORT.`);
  }
  if (u.protocol === 'http:' && !isPrivateHost(host)) {
    throw new Error(`SEPOLIA_RPC_URL=${u.origin} is plain http to a host outside this machine and your network; use https, or a node on this machine or your LAN.`);
  }
  return { url: u.toString() };
}

/** Checks whether `127.0.0.1:<port>` is free to bind. */
export async function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createServer()
      .once('error', () => resolve(false))
      .once('listening', () => s.close(() => resolve(true)))
      .listen(port, '127.0.0.1');
  });
}

export interface StartEgressGatewayOptions {
  isAnvil: boolean;
  egressPort: number;
  anvilPort?: number;
  uiOrigin: string;
  metamaskOrigin?: string;
  /** Further wallet extension Origins the gateway accepts (`ACL_WALLET_ORIGINS`, `walletOriginsFromEnv`). */
  walletOrigins?: readonly string[];
  launchToken: string;
  internalSecret: string;
  secretsToBlock?: string[];
  /**
   * Where each account's decoy cohort is kept between runs (owner-only JSON). Without it a restart draws new decoys,
   * and two runs' batches intersect to the real address.
   */
  decoyCohortPath?: string;
  /** Addresses whose private keys the egress DLP refuses: the connected account and the session key. */
  dlpKnownAddresses?: () => Iterable<string>;
  onEgressRecord: (rec: EgressRecord) => void;
  /** Sees the wallet extension's own RPC requests (wallet-route.ts). */
  onExtensionRpc?: (method: string, params: unknown) => void;
  /**
   * Sepolia only: the user's own node (`ownNodeFromEnv()`), checked by `resolveOwnNode`. When accepted it is the only
   * upstream: no public provider, role split or Helios. Ignored on Anvil, which is already local.
   */
  ownNodeUrl?: string | null;
  /**
   * Called for every `eth_sendRawTransaction` before it reaches a node (`BroadcastGate` in the app). Refusing here is
   * the last point at which a transaction the user did not approve can be stopped before it is broadcast.
   */
  rawTxValidator?: (tx: TransactionSerializable, from?: Address) => { valid: boolean; reason?: string } | Promise<{ valid: boolean; reason?: string }>;
  /** Start on Tier 2 with account proofs on (the `tier2-proofs` layer). The server passes true on Sepolia unless `ACL_ACCOUNT_PROOFS=0` or the user's own node is set. */
  accountProofs?: boolean;
  /** Optional override for tests (e.g., pointing Tier 2 at a local mock or custom Anvil state). */
  backendConfig?: Partial<RpcInputConfig>;
}

export interface StartedEgressGateway {
  backendManager: RpcBackendManager;
  egressServer: http.Server;
  listenPort: number;
  stop: () => Promise<void>;
}

/**
 * Starts the per-network checking RPC gateway on `127.0.0.1:<egressPort>` and its `RpcBackendManager`.
 * Refuses to start (without touching any remote/upstream node) if `egressPort` is busy or collides with `anvilPort`.
 */
export async function startEgressGateway(opts: StartEgressGatewayOptions): Promise<StartedEgressGateway> {
  const anvilPort = opts.anvilPort ?? ANVIL_DEFAULT_PORT;
  const metamaskOrigin = opts.metamaskOrigin ?? 'chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn';

  if (opts.isAnvil && opts.egressPort === anvilPort) {
    throw new Error(
      `Invalid ACL_EGRESS_PORT=${opts.egressPort}: egress port cannot equal the Anvil port (${anvilPort}) in Anvil mode.`
    );
  }

  const ownChoice = !opts.isAnvil && opts.ownNodeUrl ? resolveOwnNode(opts.ownNodeUrl, opts.egressPort) : null;
  if (ownChoice && 'ignored' in ownChoice) console.warn(`[ui-server] ${ownChoice.ignored}`);
  const ownNode = ownChoice && 'url' in ownChoice ? ownChoice.url : null;

  if (!(await isPortFree(opts.egressPort))) {
    throw new Error(
      `Port ${opts.egressPort} in use; stop the other process or set ACL_EGRESS_PORT to an available port (1024-65535) to run securely.`
    );
  }

  const disableRoleSplit = process.env.ROLE_SPLIT === 'off' || process.env.ROLE_SPLIT_DISABLE === '1';
  // Your own node serves every role: splitting roles across providers only matters when they are someone else's.
  const roleSplit = !opts.isAnvil && !disableRoleSplit && !ownNode ? (roleSplitFromEnv(process.env) ?? DEFAULT_ROLE_SPLIT) : null;

  const strictHelios = process.env.STRICT_HELIOS === '1' || process.env.STRICT_HELIOS === 'true';
  const heliosCheckpoint = !opts.isAnvil && !ownNode ? heliosCheckpointFromEnv(process.env) : undefined;
  const roleFallback = roleFallbackFromEnv(process.env);
  if (ownNode && strictHelios) {
    throw new Error('STRICT_HELIOS needs the Helios light client, and SEPOLIA_RPC_URL (your own node) replaces it; unset one of them.');
  }
  const managerConfig: RpcInputConfig = opts.isAnvil
    ? {
        tierOrder: [3],
        exposedPort: opts.egressPort,
        tier3LocalAnvil: {
          internalPort: anvilPort,
          chainId: ANVIL_CONFIG.chainId,
        },
        uiOrigin: opts.uiOrigin,
        metamaskOrigin,
        ...opts.backendConfig,
      }
    : {
        tierOrder: ownNode ? [2] : strictHelios ? [1] : [2],
        strictHelios,
        exposedPort: opts.egressPort,
        uiOrigin: opts.uiOrigin,
        metamaskOrigin,
        ...(heliosCheckpoint ? { tier1Helios: { weakSubjectivityCheckpoint: heliosCheckpoint } } : {}),
        ...(roleSplit ? { roleSplit, roleFallback } : {}),
        ...opts.backendConfig,
        // Last, so no default list can bring a public provider back next to the user's node.
        ...(ownNode ? { ownNode: { url: ownNode } } : {}),
      };

  const backendManager = new RpcBackendManager(
    managerConfig,
    opts.decoyCohortPath ? { decoyPadder: new DecoyPadder(undefined, { store: fileCohortStore(opts.decoyCohortPath) }) } : {}
  );
  await backendManager.start();

  const endpointCount = opts.backendConfig?.tier2PublicRpc?.endpoints?.length ?? 2;
  const wantAccountProofs =
    opts.accountProofs ??
    (!opts.isAnvil && !ownNode && !strictHelios && opts.backendConfig?.tier2PublicRpc?.crossCheck !== false && endpointCount >= 2);

  if (wantAccountProofs && !ownNode && !strictHelios) {
    const active = backendManager.getStatus().tier;
    if (active !== 2) {
      console.warn(`[ui-server] Account proofs need Tier 2 and the gateway is on tier ${active ?? 'none'}: they stay off.`);
    } else {
      const chosen = await backendManager.selectLayer('tier2-proofs');
      if (chosen.ok) {
        console.log(
          '[ui-server] Account proofs on: balance, nonce, code and account reads are answered from proofs checked against a state root two providers agree on'
        );
      } else {
        console.warn(`[ui-server] Account proofs not enabled: ${chosen.reason ?? 'this layer cannot prove account state'}`);
      }
    }
  }

  const egressServer = startCheckingRpcListener({
    listenPort: opts.egressPort,
    uiOrigin: opts.uiOrigin,
    metamaskOrigin,
    ...(opts.walletOrigins ? { walletOrigins: opts.walletOrigins } : {}),
    launchToken: opts.launchToken,
    internalSecret: opts.internalSecret,
    secretsToBlock: opts.secretsToBlock ?? [],
    ...(opts.dlpKnownAddresses ? { dlpKnownAddresses: opts.dlpKnownAddresses } : {}),
    onEgressRecord: opts.onEgressRecord,
    ...(opts.onExtensionRpc ? { onExtensionRpc: opts.onExtensionRpc } : {}),
    backendManager,
    allowAnvilMethods: opts.isAnvil,
    ...(opts.rawTxValidator ? { rawTxValidator: opts.rawTxValidator } : {}),
  });

  try {
    await new Promise<void>((resolve, reject) => {
      if (egressServer.listening) return resolve();
      egressServer.once('listening', () => resolve());
      egressServer.once('error', reject);
    });
  } catch (err) {
    await backendManager.stop().catch(() => {});
    throw err;
  }

  const stop = async () => {
    egressServer.closeAllConnections?.();
    await new Promise<void>((r) => egressServer.close(() => r()));
    await backendManager.stop();
  };

  return {
    backendManager,
    egressServer,
    listenPort: opts.egressPort,
    stop,
  };
}

export interface BootEgressGatewayOptions extends Omit<StartEgressGatewayOptions, 'egressPort'> {
  rawEgressPort: string | undefined;
  logError?: (msg: string) => void;
  exit?: (code: number) => never | void;
}

/**
 * Validates `ACL_EGRESS_PORT` and starts the checking egress gateway for `server.ts`.
 * On invalid port, port collision with Anvil, or port already in use, logs `[ui-server] ...` and calls `exit(1)`
 * without falling back to a public RPC or connecting to any upstream.
 */
export async function bootEgressGateway(
  opts: BootEgressGatewayOptions
): Promise<(StartedEgressGateway & { egressPort: number }) | null> {
  const logError = opts.logError ?? ((msg: string) => console.error(msg));
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  let egressPort: number;
  try {
    egressPort = parseEgressPort(opts.rawEgressPort, { isAnvil: opts.isAnvil, anvilPort: opts.anvilPort });
  } catch (err) {
    logError(`[ui-server] ${err instanceof Error ? err.message : String(err)}`);
    exit(1);
    return null;
  }

  try {
    const gw = await startEgressGateway({ ...opts, egressPort });
    return { ...gw, egressPort };
  } catch (err: any) {
    logError(`[ui-server] ${err?.message ?? String(err)}. Exiting.`);
    exit(1);
    return null;
  }
}

/**
 * Static gas-unit upper bounds per action kind for non-local RPC tiers before user confirmation (Phase 4a).
 * Used only for display ("up to ...") so rejected requests never send from/to/value/data to eth_estimateGas.
 * After the user confirms, the wallet/signer still runs real eth_estimateGas before signing.
 *
 * Sources:
 * - TRANSFER_NATIVE: 21,000 EVM intrinsic gas + safety margin = 25,000 (builder.ts:74-79, data: '0x')
 * - TRANSFER_ERC20: ~50k-65k standard ERC-20 transfer + proxy/storage safety margin = 100,000 (builder.ts:80-89)
 * - APPROVE: ~45k-55k ERC-20 approve + margin = 80,000 (builder.ts:91-100)
 * - REVOKE_APPROVAL: ERC-20 approve(spender, 0) SSTORE zeroing + margin = 65,000 (builder.ts:91-100)
 * - REVOKE_PERMISSION: DelegationManager.disableDelegation + margin = 100,000
 * - BATCH (EIP-7702 + OutcomeAssertions [assertPre, action, assertPost]): +180,000 assertion/execute overhead (builder.ts:114-138)
 */
export const STATIC_GAS_UPPER_BOUNDS = {
  TRANSFER_NATIVE: 25_000n,
  TRANSFER_ERC20: 100_000n,
  APPROVE: 80_000n,
  REVOKE_APPROVAL: 65_000n,
  REVOKE_PERMISSION: 100_000n,
  BATCH_OVERHEAD: 180_000n,
  DEFAULT_PER_CALL: 100_000n,
} as const;

export function staticGasUpperBound(payload: UnsignedPayload, action?: string): bigint {
  if (!('calls' in payload)) return 0n;
  let base: bigint;
  switch (action) {
    case 'TRANSFER_NATIVE':
      base = STATIC_GAS_UPPER_BOUNDS.TRANSFER_NATIVE;
      break;
    case 'TRANSFER_ERC20':
      base = STATIC_GAS_UPPER_BOUNDS.TRANSFER_ERC20;
      break;
    case 'APPROVE':
      base = STATIC_GAS_UPPER_BOUNDS.APPROVE;
      break;
    case 'REVOKE_APPROVAL':
      base = STATIC_GAS_UPPER_BOUNDS.REVOKE_APPROVAL;
      break;
    case 'REVOKE_PERMISSION':
      base = STATIC_GAS_UPPER_BOUNDS.REVOKE_PERMISSION;
      break;
    default: {
      base = payload.calls.reduce((sum, c) => {
        if (!c.data || c.data === '0x') return sum + STATIC_GAS_UPPER_BOUNDS.TRANSFER_NATIVE;
        if (c.data.toLowerCase().startsWith('0x095ea7b3')) {
          return sum + (BigInt(`0x${c.data.slice(-64)}`) === 0n ? STATIC_GAS_UPPER_BOUNDS.REVOKE_APPROVAL : STATIC_GAS_UPPER_BOUNDS.APPROVE);
        }
        return sum + STATIC_GAS_UPPER_BOUNDS.DEFAULT_PER_CALL;
      }, 0n);
      break;
    }
  }
  return payload.kind === 'BATCH' ? base + STATIC_GAS_UPPER_BOUNDS.BATCH_OVERHEAD : base;
}
