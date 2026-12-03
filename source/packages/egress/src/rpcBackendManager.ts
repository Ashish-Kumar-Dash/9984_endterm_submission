import http from 'node:http';
import net from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import {
  keccak256,
  parseTransaction,
  recoverTransactionAddress,
  type Address,
  type Hex,
  type TransactionSerializable,
} from 'viem';
import { containsSecret } from '@acl/sanitizer';
import type { Clock, Mulberry32 } from '@acl/interfaces';
import { CentralEgress } from './centralEgress.ts';
import { EndpointCircuitBreaker } from './circuitBreaker.ts';
import { asPending, isCrossChecked, isHashLookup, isHeadRelative, minedOnOneSide, pinToBlock, samePendingTransaction, sameAnswer } from './crossCheck.ts';
import { DecoyPadder } from './decoyPadder.ts';
import { EMPTY_TRIE_ROOT, verifyAccountProofData } from './merkleVerifier.ts';
import { JitterManager } from './jitter.ts';
import { RoleSplitManager, type RoleEndpointsConfig, type RpcRole } from './roleSplitManager.ts';
import { ProxyUnreachableError, type SocksProxyConfig } from './socksTransport.ts';
import { scopeFields } from './requestScope.ts';
import { gateRefusalBody, rawTxDecodeFailureBody } from './gate-errors.ts';
import {
  RpcBackendConfigSchema,
  type RpcBackendConfig,
  type RpcInputConfig,
  type RpcBackendStatus,
  type TierNumber,
  type TrustType,
  type EgressLayer,
  type EgressRecord,
} from './types.ts';

export const SEPOLIA_CHAIN_ID = 11155111; // 0xaa36a7
export const ANVIL_CHAIN_ID = 31337; // 0x7a69

/**
 * Account proofs: how long an agreed `latest` header is reused, how many agreed roots are kept, and how long a provider
 * that answered eth_getProof with an error is left alone.
 */
const LATEST_ROOT_REUSE_MS = 4_000;
const AGREED_ROOTS_KEPT = 64;
const PROOF_RETRY_MS = 10 * 60_000;
/** keccak256 of empty code, and the zero hash some clients report for an absent account. */
const EMPTY_CODE_HASH = '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470';
const ZERO_HASH = `0x${'0'.repeat(64)}`;

/** A JSON-RPC error answer for `req`: nothing is answered rather than an unchecked value. */
function failClosed(req: any, reason: string): { status: number; body: string; headers: Record<string, string> } {
  console.warn(`[RpcBackendManager] ${req?.method ?? 'request'} refused: ${reason}`);
  return {
    status: 503,
    body: JSON.stringify({ jsonrpc: '2.0', id: req?.id ?? null, error: { code: -32000, message: reason } }),
    headers: { 'Content-Type': 'application/json' },
  };
}

/**
 * Returns true only when the active RPC tier runs purely on the local machine (Tier 3: local Anvil).
 *
 * Tier 1 (Helios light client) is intentionally classified as NON-local (`false`) for `preSignSimulation: 'AUTO'`
 * and local-only gates because Helios does not execute `eth_simulateV1` locally — it forwards `eth_simulateV1`
 * to its untrusted upstream execution RPC fallback node, which would leak the unsigned transaction payload
 * (`from`, `to`, `value`, `data`) before the user approves.
 */
export function isLocalTier(tier: TierNumber | null | undefined): boolean {
  return tier === 3;
}

/**
 * Is the node answering now the user's own, so that a transaction's details may go to it before the user approves
 * (pre-sign simulation under `preSignSimulation: AUTO`)? A local chain (tier 3), or the user's own node (trust
 * USER_NODE, from SEPOLIA_RPC_URL), which then serves every request in place of the public pools and fails closed
 * rather than fall back to them. Public RPCs and Helios's upstream are third parties, so AUTO skips them.
 */
export function upstreamIsUsersOwn(tier: TierNumber | null | undefined, trust: TrustType | null | undefined): boolean {
  return isLocalTier(tier) || trust === 'USER_NODE';
}

/** A URL on this machine. CentralEgress never sends these through the SOCKS proxy. */
function isLoopbackUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

/** Why Tier 1 is not used while Tor is on: Helios makes its own upstream connections, outside the SOCKS proxy. */
const HELIOS_BYPASSES_TOR =
  'Tor is on: Helios connects to its upstream nodes itself, outside Tor, which would show them your IP. Reads use public nodes through Tor (UNVERIFIED) instead.';

/**
 * Redacts full URLs in logs and errors (§5.14).
 * Never leaks API keys, full query paths, or raw host identifiers.
 */
export function redactUrl(rawUrl: string): string {
  if (!rawUrl) return '';
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname;
    const port = parsed.port ? `:${parsed.port}` : '';
    if (host === '127.0.0.1' || host === 'localhost') {
      return `${parsed.protocol}//${host}${port}`;
    }
    const parts = host.split('.');
    if (parts.length > 2) {
      const firstPart = parts[0] ?? '';
      const masked = `${firstPart.slice(0, 3)}***.${parts.slice(-2).join('.')}`;
      return `${parsed.protocol}//${masked}${port}`;
    }
    return `${parsed.protocol}//${host.slice(0, 3)}***${port}`;
  } catch {
    return '[REDACTED_URL]';
  }
}

/**
 * Searches for binary on PATH or standard install directories.
 */
export function findBinary(binName: string): string | null {
  const isWin = process.platform === 'win32';
  const exeName = isWin && !binName.endsWith('.exe') ? `${binName}.exe` : binName;

  // 1. Check ~/.<binName>/bin
  const homeBin = join(homedir(), `.${binName}`, 'bin', exeName);
  if (existsSync(homeBin)) return homeBin;

  // 2. Check ~/.cargo/bin
  const cargoBin = join(homedir(), '.cargo', 'bin', exeName);
  if (existsSync(cargoBin)) return cargoBin;

  // 3. Check system PATH
  const pathEnv = process.env.PATH || '';
  const pathSep = isWin ? ';' : ':';
  const dirs = pathEnv.split(pathSep);
  for (const dir of dirs) {
    if (!dir) continue;
    const full = join(dir, exeName);
    if (existsSync(full)) return full;
  }
  return null;
}

/**
 * Parses opt-in role-split RPC endpoints from environment variables.
 * Activates only when all three lists are configured AND at least two distinct non-loopback hostnames exist.
 * Refuses (throws) if any hostname appears in more than one role (RoleSplitManager collision check).
 */
export function roleSplitFromEnv(env: NodeJS.ProcessEnv = process.env): RoleEndpointsConfig | null {
  const split = (raw?: string) => (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const read = split(env.ROLE_SPLIT_READ_RPCS);
  const verify = split(env.ROLE_SPLIT_VERIFY_RPCS);
  const broadcast = split(env.ROLE_SPLIT_BROADCAST_RPCS);
  if (read.length === 0 && verify.length === 0 && broadcast.length === 0) return null;
  if (read.length === 0 || verify.length === 0 || broadcast.length === 0) {
    throw new Error('RoleSplit: ROLE_SPLIT_READ_RPCS, ROLE_SPLIT_VERIFY_RPCS, and ROLE_SPLIT_BROADCAST_RPCS must all be set when configuring role split.');
  }
  const config: RoleEndpointsConfig = { read, verify, broadcast };
  validateRoleSplit(config);
  return config;
}

/** What keyless public RPCs say when they refuse for capacity, plan, auth, or WAF/Tor-exit filtering, never about the request itself. */
const PROVIDER_REFUSAL =
  /rate.?limit|too many requests|free plan|paid plan|upgrade your plan|api.?key|quota|usage.?limit|upgrade here|credits? exhausted|out of sync|rps.?limit|qps.?limit|request.?limit|daily.?limit|monthly.?limit|plan.?limit|capacity.?exceeded|throughput.?exceeded|overloaded|temporarily unavailable|\bcu limit|too fast|unregistered account|not available for unregistered|attention required|cf-ray|cloudflare|access denied|request blocked by/i;

/**
 * The provider refused the request for its own reasons (capacity, plan, auth, or WAF/Tor-exit block), so another provider
 * should be asked. Not a refusal of the request: "nonce too low", a revert or a bad parameter goes back to the caller as
 * it is. Seen in practice: 1rpc answering HTTP 400 with drpc's "chain is not available on free plan" for a receipt,
 * HTTP 200 with JSON-RPC -32005 "rate limit exceeded" for a broadcast; before this only 429 and 5xx moved to the next
 * provider. ZAN answers HTTP 200 with a bare `{"error":"cu limit exceeded; Request too fast per second. ..."}` or
 * `"not available for unregistered accounts"` on `eth_sendRawTransaction`, and Cloudflare/gateways answer HTTP 401/403
 * on blocked Tor exits.
 */
export function providerRefused(status: number, body: string): boolean {
  if (status === 401 || status === 402 || status === 403 || status === 407 || status === 429 || status >= 500) return true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    // Any non-JSON response (e.g. HTML 403 Forbidden / Cloudflare WAF challenge on a Tor exit) is never a valid
    // JSON-RPC answer from the node: treat it as a provider refusal so we fail over instead of leaking HTML.
    return true;
  }
  const items = Array.isArray(parsed) ? parsed : [parsed];
  return items.some((it) => {
    const e = (it as { error?: unknown } | null)?.error;
    if (typeof e === 'string') return PROVIDER_REFUSAL.test(e);
    const { code, message } = (e ?? {}) as { code?: unknown; message?: unknown };
    return code === -32005 || code === -32029 || (typeof message === 'string' && PROVIDER_REFUSAL.test(message));
  });
}

function sanitizeLogText(text: string): string {
  return text.replace(/https?:\/\/\S+/gi, '[URL]').replace(/\s+/g, ' ').trim().slice(0, 80);
}

/** Concise, URL-free reason for logs when `providerRefused(status, body)` is true. */
function describeProviderRefusal(status: number, body: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    const msg = sanitizeLogText(body);
    return msg ? `HTTP ${status}: ${msg}` : `HTTP ${status}`;
  }
  const items = Array.isArray(parsed) ? parsed : [parsed];
  for (const it of items) {
    const e = (it as { error?: unknown } | null)?.error;
    if (typeof e === 'string') return `RPC: ${sanitizeLogText(e)}`;
    const { code, message } = (e ?? {}) as { code?: unknown; message?: unknown };
    if (code !== undefined || typeof message === 'string') {
      const codeStr = code !== undefined ? `RPC ${String(code)}` : 'RPC error';
      const msgStr = typeof message === 'string' && message.trim() ? `: ${sanitizeLogText(message)}` : '';
      return `${codeStr}${msgStr}`;
    }
  }
  return `HTTP ${status}`;
}

function validateRoleSplit(config: RoleEndpointsConfig): RoleSplitManager {
  const mgr = new RoleSplitManager(config);
  const warnings = mgr.getWarnings();
  if (warnings.length > 0) {
    throw new Error(warnings[0]!.message);
  }
  const distinctHosts = new Set<string>();
  for (const list of [config.read, config.verify, config.broadcast]) {
    for (const ep of list) {
      try {
        distinctHosts.add(new URL(ep).hostname.toLowerCase());
      } catch {
        distinctHosts.add(ep.toLowerCase());
      }
    }
  }
  if (distinctHosts.size < 2) {
    throw new Error('RoleSplit: at least two distinct provider hostnames must be configured across roles.');
  }
  return mgr;
}

/**
 * The user's own node replaces every public pool: Tier 2 is that one endpoint (so nothing is cross-checked against a
 * public provider), there is no role split and no Helios, and `buildAllowedHosts` lets CentralEgress reach its host only.
 */
export function withOwnNode(config: RpcBackendConfig): RpcBackendConfig {
  if (!config.ownNode) return config;
  if (config.strictHelios) {
    throw new Error('Strict Helios needs the Helios light client, and your own node (ownNode) replaces it; choose one.');
  }
  const url = config.ownNode.url;
  const { roleSplit: _dropped, ...rest } = config;
  return {
    ...rest,
    tierOrder: [2],
    tier1Helios: { ...config.tier1Helios, executionRpcUrls: [url] },
    tier2PublicRpc: { ...config.tier2PublicRpc, endpoints: [url], crossCheck: false },
  };
}

/** The hosts CentralEgress may reach (everything else is denied). With `ownNode`, only that node. */
export function buildAllowedHosts(config: RpcBackendConfig): string[] {
  if (config.ownNode) {
    try {
      return [new URL(config.ownNode.url).hostname.toLowerCase()];
    } catch {
      return [];
    }
  }
  const consensusUrls = [
    config.tier1Helios.consensusRpcUrl,
    ...(config.tier1Helios.consensusRpcUrls ?? []),
  ];
  const urls = [
    ...config.tier1Helios.executionRpcUrls,
    ...consensusUrls,
    ...config.tier2PublicRpc.endpoints,
    ...(config.roleSplit ? [...config.roleSplit.read, ...config.roleSplit.verify, ...config.roleSplit.broadcast] : []),
  ];
  const hosts = new Set<string>();
  for (const u of urls) {
    try {
      hosts.add(new URL(u).hostname.toLowerCase());
    } catch { /* ignore invalid */ }
  }
  return [...hosts];
}

/**
 * Fetches the current finalized consensus block root from the beacon API (§5.14).
 *
 * Lives here rather than in index.ts so the manager can call it without importing its own importer. Returns null
 * on any failure: an unreachable beacon node means "no checkpoint to pin", not a fatal error, and the caller
 * decides what to do about it.
 */
export async function fetchFinalizedBeaconCheckpoint(
  consensusRpcUrl: string,
  dispatchGet?: (url: string) => Promise<{ status: number; body: string }>
): Promise<string | null> {
  try {
    const url = `${consensusRpcUrl.replace(/\/+$/, '')}/eth/v1/beacon/headers/finalized`;
    if (dispatchGet) {
      const res = await dispatchGet(url);
      if (res.status < 200 || res.status >= 300) return null;
      const data = JSON.parse(res.body) as any;
      return data?.data?.root ?? null;
    }
    const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return null;
    const data = (await res.json()) as any;
    return data?.data?.root ?? null;
  } catch {
    return null;
  }
}

const ROLES: readonly RpcRole[] = ['read', 'verify', 'broadcast'];
/** Background refresh of the decoy pool, and the wait before a failed first refresh is tried again. */
const POOL_REFRESH_MS = 5 * 60_000;
const POOL_RETRY_MS = 60_000;

export interface RpcBackendManagerOptions {
  onBackendSwitch?: (status: RpcBackendStatus) => void;
  onEgressRecord?: (rec: EgressRecord) => void;
  rawTxValidator?: (tx: TransactionSerializable, from?: Address) => { valid: boolean; reason?: string } | Promise<{ valid: boolean; reason?: string }>;
  clock?: Clock;
  prng?: Mulberry32;
  decoyPadder?: DecoyPadder;
  /** Addresses whose private keys the DLP refuses (see EgressGatewayConfig.dlpKnownAddresses). */
  dlpKnownAddresses?: () => Iterable<string>;
}

/**
 * Component [13] EGRESS GATEWAY: RpcBackendManager (§5.14, §5.15, v2.1 M4).
 * Manages 3 sequential tiers:
 *   Tier 1: Helios light client (verified via consensus proofs)
 *   Tier 2: Keyless public Sepolia RPC endpoints (direct, UNVERIFIED)
 *   Tier 3: Local pure Anvil chain (LOCAL MODE)
 */
export class RpcBackendManager {
  readonly config: RpcBackendConfig;
  private status: RpcBackendStatus = {
    tier: null,
    mode: 'NONE',
    trust: 'NONE',
    urlRedacted: '',
    healthy: false,
    chainId: null,
  };

  private activeInternalUrl: string = '';
  private activeTier2EndpointIndex = 0;
  private tier2Breakers: Map<string, EndpointCircuitBreaker> = new Map();
  private bestBlockSeen = 0n;

  private heliosProcess: ChildProcess | null = null;
  private anvilProcess: ChildProcess | null = null;
  private heliosInternalServer: http.Server | null = null;
  /** Hardened checking RPC listener proxying Helios (§5.14, sepolia-layer) */
  private checkingListenerServer: http.Server | null = null;

  private readonly onBackendSwitch?: (status: RpcBackendStatus) => void;
  private onEgressRecord?: (rec: EgressRecord) => void;
  private readonly rawTxValidator?: (tx: TransactionSerializable, from?: Address) => { valid: boolean; reason?: string } | Promise<{ valid: boolean; reason?: string }>;
  private readonly centralEgress: CentralEgress;
  private readonly jitterManager: JitterManager;
  private readonly roleSplitManager: RoleSplitManager | null;
  private readonly decoyPadder: DecoyPadder;
  private dlpKnownAddresses: () => Iterable<string> = () => [];
  private dlpFromOptions = false;
  /** When the decoy pool last asked for a block (ms), and the request in flight, so reads share one refresh. */
  private lastPoolRefresh = 0;
  private poolRefresh: Promise<void> | null = null;
  /** State roots of block headers two providers agreed on, by block number (account proofs). */
  private agreedRoots = new Map<bigint, Hex>();
  /** Read providers that answered eth_getProof with an error, until when (ms): their reads take the usual path. */
  private proofUnsupportedUntil = new Map<string, number>();
  /** The last agreed `latest` header, reused for LATEST_ROOT_REUSE_MS. */
  private agreedLatest: { number: bigint; root: Hex; at: number } | null = null;

  constructor(userConfig: RpcInputConfig = {}, options: RpcBackendManagerOptions = {}) {
    this.config = withOwnNode(RpcBackendConfigSchema.parse(userConfig));
    this.onBackendSwitch = options.onBackendSwitch;
    this.onEgressRecord = options.onEgressRecord;
    if (options.dlpKnownAddresses) {
      this.dlpKnownAddresses = options.dlpKnownAddresses;
      this.dlpFromOptions = true;
    }
    this.rawTxValidator = options.rawTxValidator;
    this.decoyPadder = options.decoyPadder ?? new DecoyPadder();

    const torProxyUrl = this.config.tor.proxyUrl ?? `socks5h://127.0.0.1:${this.config.tor.socksPort}`;
    const proxyConfig: SocksProxyConfig = {
      enabled: this.config.tor.enabled,
      proxyUrl: torProxyUrl,
      circuitIsolation: true,
      // Strict fail-closed when Tor is selected: never fall back to direct!
      fallbackOnUnreachable: false,
    };

    this.roleSplitManager = this.config.roleSplit ? validateRoleSplit(this.config.roleSplit) : null;
    this.centralEgress = new CentralEgress({
      allowedHosts: buildAllowedHosts(this.config),
      proxyConfig,
      onEgressRecord: options.onEgressRecord,
    });
    this.jitterManager = new JitterManager(
      { enabled: this.config.jitter.enabled || this.config.tor.enabled },
      options.clock,
      options.prng
    );

    if (this.config.tor.enabled) {
      this.status.torStatus = 'unreachable';
    } else {
      this.status.torStatus = 'off';
    }
    this.status.roleSplitActive = this.roleSplitManager !== null;
    this.newCircuitSession();

    // Initialize per-endpoint circuit breakers for Tier 2
    for (const ep of this.config.tier2PublicRpc.endpoints) {
      this.tier2Breakers.set(ep, new EndpointCircuitBreaker(this.config.tier2PublicRpc.circuitBreaker));
    }
  }

  /** The DLP's known addresses, from the gateway (one source for both scans). An explicit constructor option wins. */
  attachDlpKnownAddresses(known: () => Iterable<string>): void {
    if (!this.dlpFromOptions) this.dlpKnownAddresses = known;
  }

  /**
   * Routes this manager's egress records to the gateway's sink (§5.13, §5.14, Oracle G5).
   *
   * `startCheckingRpcListener` calls this so there is exactly one recorder for the whole path. A manager
   * constructed with its own `onEgressRecord` keeps it: an explicit choice by the caller wins over the default
   * wiring, and the gateway never silently replaces a sink that was deliberately set.
   */
  attachEgressRecorder(record: (rec: EgressRecord) => void): void {
    if (!this.onEgressRecord) this.onEgressRecord = record;
    this.centralEgress.attachEgressRecorder(record);
  }

  getCentralEgress(): CentralEgress {
    return this.centralEgress;
  }

  getDecoyPadder(): DecoyPadder {
    return this.decoyPadder;
  }

  /**
   * Starts a new Tor circuit session: fresh random SOCKS credentials, so Tor (IsolateSOCKSAuth, on by default) puts
   * the requests that follow on circuits of their own, not shared with earlier ones. Called at start and by the app
   * on every account connect and disconnect, so two accounts on one machine do not share an exit.
   */
  newCircuitSession(): void {
    this.centralEgress.setCircuitIsolation({ username: `acl-${randomBytes(8).toString('hex')}`, password: randomBytes(8).toString('hex') });
    this.decoyPadder.resetSessionCohort();
  }

  updatePrivacyTransport(opts: { torEnabled: boolean; torProxyUrl?: string; jitterEnabled: boolean }): void {
    const proxyUrl = opts.torProxyUrl ?? `socks5h://127.0.0.1:${this.config.tor.socksPort}`;
    this.centralEgress.updateProxyConfig({
      enabled: opts.torEnabled,
      proxyUrl,
      circuitIsolation: true,
      fallbackOnUnreachable: false,
    });
    this.jitterManager.setEnabled(opts.jitterEnabled || opts.torEnabled);
    // Helios keeps syncing over its own direct connections while it runs, so it stops as soon as Tor is chosen; the
    // next request moves to Tier 2 through Tor (executeWithFailover).
    if (opts.torEnabled && this.heliosProcess) {
      this.heliosProcess.kill();
      this.heliosProcess = null;
    }
    if (!opts.torEnabled) {
      this.status = { ...this.status, torStatus: 'off' };
    } else if (this.status.torStatus === 'off') {
      this.status = { ...this.status, torStatus: 'unreachable' };
    }
  }

  async probeTorStatus(): Promise<'off' | 'connected' | 'unreachable'> {
    const proxy = this.centralEgress.getProxyConfig();
    if (!proxy.enabled) {
      this.status = { ...this.status, torStatus: 'off' };
      return 'off';
    }
    let host = '127.0.0.1';
    let port = 9050;
    try {
      const parsed = new URL(proxy.proxyUrl.replace(/^socks5h?:/, 'http:'));
      host = parsed.hostname;
      port = Number(parsed.port) || 9050;
    } catch { /* use defaults */ }

    const reachable = await new Promise<boolean>((resolve) => {
      const sock = net.connect({ host, port, timeout: 1000 });
      sock.once('connect', () => { sock.destroy(); resolve(true); });
      sock.once('error', () => { sock.destroy(); resolve(false); });
      sock.once('timeout', () => { sock.destroy(); resolve(false); });
    });
    const next = reachable ? 'connected' : 'unreachable';
    this.status = { ...this.status, torStatus: next };
    return next;
  }

  getStatus(): RpcBackendStatus {
    return { ...this.status, accountProofs: this.accountProofsActive() };
  }

  getActiveTier(): import('./types.ts').TierNumber | null {
    return this.status.tier;
  }

  getActiveInternalUrl(): string {
    return this.activeInternalUrl;
  }

  private setStatus(newStatus: Partial<RpcBackendStatus>, reason?: string): void {
    const updated: RpcBackendStatus = {
      ...this.status,
      ...newStatus,
      lastSwitchReason: reason ?? newStatus.lastSwitchReason,
    };
    const changed =
      this.status.tier !== updated.tier ||
      this.status.mode !== updated.mode ||
      this.status.trust !== updated.trust ||
      this.status.healthy !== updated.healthy;

    this.status = updated;
    if (changed && this.onBackendSwitch) {
      this.onBackendSwitch(this.getStatus());
    }
  }

  /**
   * Initializes and activates the highest available tier in order of tierOrder.
   */
  async start(): Promise<void> {
    const isStrictHelios = this.config.strictHelios || process.env.STRICT_HELIOS === 'true' || process.env.STRICT_HELIOS === '1';
    if (isStrictHelios && this.config.ownNode) {
      throw new Error('STRICT_HELIOS is set, but your own node (ownNode) replaces Helios; unset one of them.');
    }
    const effectiveTiers = isStrictHelios ? this.config.tierOrder.filter((t) => t === 1) : this.config.tierOrder;
    for (const tier of effectiveTiers) {
      const ok = await this.tryActivateTier(tier);
      if (ok) return;
    }
    // Fail closed if no tier is available
    this.setStatus({
      tier: null,
      mode: 'NONE',
      trust: 'NONE',
      urlRedacted: '',
      healthy: false,
      chainId: null,
      lastSwitchReason: isStrictHelios
        ? 'Strict Helios mode: Tier 1 consensus light client failed health check'
        : this.config.ownNode
          ? `Your node ${redactUrl(this.config.ownNode.url)} failed its health check (it must answer on chain ${SEPOLIA_CHAIN_ID} and not be syncing); public nodes are not used in its place`
          : 'All RPC backend tiers failed health checks',
    });
  }

  /**
   * Shuts down any managed child processes or servers.
   */
  async stop(): Promise<void> {
    if (this.heliosProcess) {
      this.heliosProcess.kill();
      this.heliosProcess = null;
    }
    if (this.anvilProcess) {
      this.anvilProcess.kill();
      this.anvilProcess = null;
    }
    if (this.heliosInternalServer) {
      await new Promise<void>((resolve) => this.heliosInternalServer!.close(() => resolve()));
      this.heliosInternalServer = null;
    }
    if (this.checkingListenerServer) {
      await new Promise<void>((resolve) => this.checkingListenerServer!.close(() => resolve()));
      this.checkingListenerServer = null;
    }
    this.setStatus({
      tier: null,
      mode: 'NONE',
      trust: 'NONE',
      urlRedacted: '',
      healthy: false,
      chainId: null,
      lastSwitchReason: 'Manager stopped',
    });
  }

  /**
   * Tries to activate a specific tier. Returns true if successful.
   */
  async tryActivateTier(tier: TierNumber, reason?: string): Promise<boolean> {
    switch (tier) {
      case 1:
        return this.tryActivateTier1(reason);
      case 2:
        return this.tryActivateTier2(reason);
      case 3:
        return this.tryActivateTier3(reason);
    }
  }

  /**
   * Account proofs on or off (`tier2PublicRpc.accountProofs`). Set from the header's layer menu and not saved: a restart
   * goes back to the configured default (off).
   */
  setAccountProofs(enabled: boolean): void {
    this.config.tier2PublicRpc.accountProofs = enabled;
  }

  /**
   * The layer picked in the header: Helios (Tier 1), or public providers cross-checked (Tier 2), with or without account
   * proofs. Refused with the user's own node, the only upstream by design, and on a local chain. Tier 3 is not offered:
   * a local Anvil is another chain, not another way to read Sepolia.
   */
  async selectLayer(layer: EgressLayer): Promise<{ ok: boolean; reason?: string }> {
    if (this.config.ownNode) return { ok: false, reason: 'Your own node (SEPOLIA_RPC_URL) is the only upstream: there is no other layer to choose.' };
    if (isLocalTier(this.status.tier)) return { ok: false, reason: 'A local chain has one node: there is no other layer to choose.' };
    if (layer === 'tier1') {
      if (this.status.tier === 1) return { ok: true };
      if (this.centralEgress.getProxyConfig().enabled) return { ok: false, reason: HELIOS_BYPASSES_TOR };
      const ok = await this.tryActivateTier(1, 'Chosen in the header: Tier 1 (Helios)');
      return ok ? { ok } : { ok, reason: 'Helios did not start (no binary on PATH or in ~/.helios/bin, or its consensus endpoints did not answer). The current layer is kept.' };
    }
    if (layer === 'tier2-proofs' && !this.crossCheckEnabled()) {
      return { ok: false, reason: 'Account proofs need a second provider to agree on the block, and only one public provider is configured.' };
    }
    if (this.status.tier !== 2) {
      const ok = await this.tryActivateTier(2, 'Chosen in the header: Tier 2 (cross-checked public providers)');
      if (!ok) return { ok, reason: 'No public provider passed its health check. The current layer is kept.' };
    }
    this.setAccountProofs(layer === 'tier2-proofs');
    return { ok: true };
  }

  // =========================================================================
  // Tier 1: Helios (verified)
  // =========================================================================
  private async tryActivateTier1(reason?: string): Promise<boolean> {
    if (this.centralEgress.getProxyConfig().enabled) {
      console.warn(`[RpcBackendManager] ${HELIOS_BYPASSES_TOR}`);
      return false;
    }
    const heliosBin = this.config.tier1Helios.binaryPath || findBinary('helios');
    if (!heliosBin || !existsSync(heliosBin)) {
      console.warn('[RpcBackendManager] Helios binary not found on PATH or ~/.helios/bin/helios; skipping Tier 1.');
      return false;
    }

    // Check weak-subjectivity checkpoint staleness
    let warning: string | undefined;
    if (this.config.tier1Helios.checkpointTimestamp) {
      const ageMs = Date.now() - this.config.tier1Helios.checkpointTimestamp;
      const TWO_WEEKS_MS = 14 * 24 * 60 * 60 * 1000;
      if (ageMs > TWO_WEEKS_MS) {
        warning = 'WARNING: Pinned weak-subjectivity checkpoint is older than 2 weeks';
        console.warn(`[RpcBackendManager] ${warning}`);
      }
    }

    const upstreams = this.config.tier1Helios.executionRpcUrls;
    const consensusEndpoints = [
      this.config.tier1Helios.consensusRpcUrl,
      ...(this.config.tier1Helios.consensusRpcUrls ?? []),
    ].filter((v, i, a) => a.indexOf(v) === i);

    for (const upstream of upstreams) {
      // 1. Verify upstream supports eth_getProof
      const supportsProof = await this.checkGetProofSupport(upstream);
      if (!supportsProof) {
        console.warn(`[RpcBackendManager] Upstream ${redactUrl(upstream)} lacks eth_getProof support; trying next.`);
        continue;
      }

      for (const consensusUrl of consensusEndpoints) {
        // 2. Spawn Helios process with this execution upstream and consensus endpoint
        const spawned = await this.spawnHelios(heliosBin, upstream, consensusUrl);
        if (!spawned) continue;

        // 3. Health check local Helios endpoint
        const heliosUrl = `http://127.0.0.1:${this.config.tier1Helios.internalPort}`;
        let health = await this.checkEndpointHealth(heliosUrl, SEPOLIA_CHAIN_ID, 6000);
        for (let retry = 0; !health.healthy && health.reason?.includes('NODE_OUT_OF_SYNC') && retry < 3; retry++) {
          await new Promise((r) => setTimeout(r, 1500));
          health = await this.checkEndpointHealth(heliosUrl, SEPOLIA_CHAIN_ID, 6000);
        }
        if (health.healthy) {
          this.activeInternalUrl = heliosUrl;
          this.setStatus({
            tier: 1,
            mode: 'HELIOS',
            trust: 'VERIFIED',
            urlRedacted: redactUrl(upstream),
            healthy: true,
            chainId: SEPOLIA_CHAIN_ID,
            lastSwitchReason: reason ?? `Activated Tier 1 (Helios verified with upstream ${redactUrl(upstream)})`,
            warning,
          });
          return true;
        }

        // Upstream or consensus failed behind Helios, kill and try next
        if (this.heliosProcess) {
          this.heliosProcess.kill();
          this.heliosProcess = null;
        }
      }
    }

    console.warn('[RpcBackendManager] All Helios upstreams failed; falling back to Tier 2.');
    return false;
  }

  private async checkGetProofSupport(rpcUrl: string): Promise<boolean> {
    try {
      const res = await this.centralEgress.dispatch(rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'eth_getProof',
          params: ['0x0000000000000000000000000000000000000000', [], 'latest'],
        }),
        timeoutMs: this.centralEgress.getProxyConfig().enabled
          ? Math.max(this.config.tier2PublicRpc.timeoutMs, 15000)
          : this.config.tier2PublicRpc.timeoutMs,
      });
      if (res.status < 200 || res.status >= 300) return false;
      const data = JSON.parse(res.body) as any;
      if (data.error || !data.result || !Array.isArray(data.result.accountProof)) return false;
      return true;
    } catch {
      return false;
    }
  }

  private async spawnHelios(binPath: string, executionUrl: string, consensusUrl?: string): Promise<boolean> {
    if (!existsSync(binPath)) {
      return false;
    }

    if (this.heliosProcess) {
      this.heliosProcess.kill();
      this.heliosProcess = null;
    }

    const consensusRpc = consensusUrl ?? this.config.tier1Helios.consensusRpcUrl;
    const args = [
      'ethereum',
      '--network',
      'sepolia',
      '--rpc-bind-ip',
      '127.0.0.1',
      '--rpc-port',
      this.config.tier1Helios.internalPort.toString(),
      '--execution-rpc',
      executionUrl,
      '--consensus-rpc',
      consensusRpc,
    ];
    // A pinned checkpoint is only usable while it is inside the weak-subjectivity period, so an unpinned config
    // asks the beacon node for the current finalized root instead of shipping a root that goes stale on a shelf
    // (§5.14). If the beacon node cannot be reached, Helios starts without --checkpoint and applies its own default.
    // The root is the trust anchor (every later update is checked against it), so it is only fetched over https: a
    // plain-http consensus endpoint (Nimbus, types.ts) gets its root from the first https one instead.
    const checkpointFrom = [consensusRpc, this.config.tier1Helios.consensusRpcUrl, ...(this.config.tier1Helios.consensusRpcUrls ?? [])]
      .find((u) => u.startsWith('https://'));
    const checkpoint =
      this.config.tier1Helios.weakSubjectivityCheckpoint ??
      (checkpointFrom
        ? await fetchFinalizedBeaconCheckpoint(checkpointFrom, (url) =>
            this.centralEgress.dispatch(url, { method: 'GET', timeoutMs: 4000 })
          )
        : null);
    if (checkpoint) {
      args.push('--checkpoint', checkpoint);
    }

    try {
      this.heliosProcess = spawn(binPath, args, { stdio: 'ignore' });
      this.heliosProcess.on('error', () => {
        // Prevent uncaught exception if binary fails to start
      });
      // Wait for process to bind port (polling up to 3 seconds)
      const port = this.config.tier1Helios.internalPort;
      for (let wait = 0; wait < 15; wait++) {
        await new Promise((r) => setTimeout(r, 200));
        if (this.heliosProcess.exitCode !== null) return false;
        const bound = await new Promise<boolean>((resolve) => {
          const sock = net.connect({ host: '127.0.0.1', port });
          sock.once('connect', () => { sock.destroy(); resolve(true); });
          sock.once('error', () => { sock.destroy(); resolve(false); });
        });
        if (bound) return true;
      }
      return this.heliosProcess.exitCode === null;
    } catch (err: any) {
      console.warn(`[RpcBackendManager] Failed to spawn Helios (${redactUrl(executionUrl)}): ${err.message}`);
      return false;
    }
  }

  // =========================================================================
  // Tier 2: Keyless Public Sepolia Endpoints (UNVERIFIED)
  // =========================================================================
  private async tryActivateTier2(reason?: string): Promise<boolean> {
    const endpoints = this.config.tier2PublicRpc.endpoints;
    const startIndex = this.activeTier2EndpointIndex % endpoints.length;

    for (let i = 0; i < endpoints.length; i++) {
      const idx = (startIndex + i) % endpoints.length;
      const ep = endpoints[idx]!;
      const breaker = this.tier2Breakers.get(ep);

      if (breaker && !breaker.isAvailable()) {
        continue;
      }

      const checkTimeoutMs = this.centralEgress.getProxyConfig().enabled
        ? Math.max(this.config.tier2PublicRpc.timeoutMs, 15000)
        : this.config.tier2PublicRpc.timeoutMs;
      let health = await this.checkEndpointHealth(
        ep,
        SEPOLIA_CHAIN_ID,
        checkTimeoutMs,
        this.config.tier2PublicRpc.maxStaleBlocks
      );
      // A lone node has nothing to compare its head with, so it must say itself that it is not still syncing.
      if (health.healthy && this.config.ownNode) health = await this.ownNodeSynced(ep);

      if (health.healthy) {
        breaker?.recordSuccess();
        this.activeTier2EndpointIndex = idx;
        this.activeInternalUrl = ep;
        const own = this.config.ownNode !== undefined;
        this.setStatus({
          tier: 2,
          mode: own ? 'USER_NODE' : 'PUBLIC_RPC',
          trust: own ? 'USER_NODE' : this.crossCheckEnabled() ? 'CROSS_CHECKED' : 'UNVERIFIED',
          urlRedacted: redactUrl(ep),
          healthy: true,
          chainId: SEPOLIA_CHAIN_ID,
          lastSwitchReason: reason ?? (own ? `Activated your node (${redactUrl(ep)})` : `Activated Tier 2 (Public RPC ${redactUrl(ep)})`),
        });
        return true;
      } else {
        breaker?.recordFailure();
        console.warn(
          this.config.ownNode
            ? `[RpcBackendManager] Your node ${redactUrl(ep)} failed check (${health.reason}); no public node is used in its place.`
            : `[RpcBackendManager] Public RPC ${redactUrl(ep)} failed check (${health.reason}); trying next in pool.`
        );
      }
    }

    console.warn('[RpcBackendManager] All Tier 2 public endpoints exhausted; falling back to Tier 3.');
    return false;
  }

  resetCircuitBreakers(): void {
    for (const breaker of this.tier2Breakers.values()) {
      breaker.reset();
    }
  }

  // =========================================================================
  // Tier 3: Pure Local Anvil (LOCAL MODE)
  // =========================================================================
  private async tryActivateTier3(reason?: string): Promise<boolean> {
    const port = this.config.tier3LocalAnvil.internalPort;
    const snapshotPath = this.config.tier3LocalAnvil.snapshotPath;
    const anvilUrl = `http://127.0.0.1:${port}`;
    let warning: string | undefined;

    // Check if Tier 3 endpoint is already running and healthy (e.g. test proxy or running Anvil)
    const existingHealth = await this.checkEndpointHealth(
      anvilUrl,
      this.config.tier3LocalAnvil.chainId,
      1000
    );
    if (existingHealth.healthy) {
      this.activeInternalUrl = anvilUrl;
      this.setStatus({
        tier: 3,
        mode: 'LOCAL_MODE',
        trust: 'LOCAL',
        urlRedacted: `127.0.0.1:${port} (local Anvil)`,
        healthy: true,
        chainId: this.config.tier3LocalAnvil.chainId,
        lastSwitchReason:
          reason ?? 'LOCAL MODE: not Sepolia (pure local Anvil chainId 31337 active)',
        warning,
      });
      return true;
    }

    const anvilBin = findBinary('anvil');
    if (!anvilBin || !existsSync(anvilBin)) {
      console.warn('[RpcBackendManager] Anvil binary not found on PATH; skipping Tier 3.');
      return false;
    }

    const args = [
      '--host',
      '127.0.0.1',
      '--port',
      port.toString(),
      '--chain-id',
      this.config.tier3LocalAnvil.chainId.toString(),
      '--hardfork',
      'prague',
      '--allow-origin',
      `${this.config.uiOrigin},${this.config.metamaskOrigin}`,
    ];

    if (existsSync(snapshotPath)) {
      args.push('--load-state', snapshotPath);
    } else {
      warning = `LOCAL MODE: Snapshot file missing at ${snapshotPath}; starting fresh local chain.`;
      console.warn(`[RpcBackendManager] ${warning}`);
    }

    if (this.anvilProcess) {
      this.anvilProcess.kill();
      this.anvilProcess = null;
    }

    try {
      this.anvilProcess = spawn(anvilBin, args, { stdio: 'ignore' });
      this.anvilProcess.on('error', () => {
        // Prevent uncaught exception if binary fails to start
      });
      await new Promise((r) => setTimeout(r, 600));

      const anvilUrl = `http://127.0.0.1:${port}`;
      const health = await this.checkEndpointHealth(anvilUrl, this.config.tier3LocalAnvil.chainId, 3000);
      if (health.healthy) {
        this.activeInternalUrl = anvilUrl;
        this.setStatus({
          tier: 3,
          mode: 'LOCAL_MODE',
          trust: 'LOCAL',
          urlRedacted: `127.0.0.1:${port} (local Anvil)`,
          healthy: true,
          chainId: this.config.tier3LocalAnvil.chainId,
          lastSwitchReason: reason ?? 'LOCAL MODE: not Sepolia (pure local Anvil chainId 31337 active)',
          warning,
        });
        return true;
      }
    } catch (err: any) {
      console.warn(`[RpcBackendManager] Failed to start Anvil on port ${port}: ${err.message}`);
    }

    return false;
  }

  // =========================================================================
  // Health Checking & Staleness Validation
  // =========================================================================
  async checkEndpointHealth(
    url: string,
    expectedChainId: number,
    timeoutMs: number,
    maxStaleBlocks?: number
  ): Promise<{ healthy: boolean; reason?: string }> {
    try {
      // 1. Check eth_chainId
      const chainIdRes = await this.centralEgress.dispatch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
        timeoutMs,
      });
      if (chainIdRes.status < 200 || chainIdRes.status >= 300) return { healthy: false, reason: `HTTP_${chainIdRes.status}` };
      const chainIdData = JSON.parse(chainIdRes.body) as any;
      if (!chainIdData.result) return { healthy: false, reason: 'NO_CHAIN_ID_RESULT' };
      const returnedChainId = Number(BigInt(chainIdData.result));
      if (returnedChainId !== expectedChainId) {
        return {
          healthy: false,
          reason: `CHAIN_ID_MISMATCH (expected ${expectedChainId}, got ${returnedChainId})`,
        };
      }

      // 2. Check eth_blockNumber & Staleness
      const blockRes = await this.centralEgress.dispatch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'eth_blockNumber', params: [] }),
        timeoutMs,
      });
      if (blockRes.status < 200 || blockRes.status >= 300) return { healthy: false, reason: `BLOCK_HTTP_${blockRes.status}` };
      const blockData = JSON.parse(blockRes.body) as any;
      if (!blockData.result) {
        if (blockData.error?.message && String(blockData.error.message).includes('out of sync')) {
          return { healthy: false, reason: `NODE_OUT_OF_SYNC (${blockData.error.message})` };
        }
        return { healthy: false, reason: 'NO_BLOCK_RESULT' };
      }
      const blockNum = BigInt(blockData.result);

      if (blockNum > this.bestBlockSeen) {
        this.bestBlockSeen = blockNum;
      } else if (maxStaleBlocks !== undefined) {
        const diff = this.bestBlockSeen - blockNum;
        if (diff > BigInt(maxStaleBlocks)) {
          return {
            healthy: false,
            reason: `STALE_BLOCK_NUMBER (behind best seen by ${diff} blocks > threshold ${maxStaleBlocks})`,
          };
        }
      }

      return { healthy: true };
    } catch (err: any) {
      return { healthy: false, reason: err.message };
    }
  }

  /** `eth_syncing` on the user's node: false means synced. A node that does not offer the method is taken as synced. */
  private async ownNodeSynced(url: string): Promise<{ healthy: boolean; reason?: string }> {
    try {
      const res = await this.centralEgress.dispatch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'eth_syncing', params: [] }),
        timeoutMs: this.centralEgress.getProxyConfig().enabled
          ? Math.max(this.config.tier2PublicRpc.timeoutMs, 15000)
          : this.config.tier2PublicRpc.timeoutMs,
      });
      if (res.status < 200 || res.status >= 300) return { healthy: false, reason: `SYNCING_HTTP_${res.status}` };
      const data = JSON.parse(res.body) as any;
      if (data.error || data.result === false) return { healthy: true };
      const at = data.result?.currentBlock, of = data.result?.highestBlock;
      return { healthy: false, reason: `NODE_SYNCING${at && of ? ` (block ${BigInt(at)} of ${BigInt(of)})` : ''}` };
    } catch (err: any) {
      return { healthy: false, reason: err.message };
    }
  }

  /**
   * Re-checks chainId on the active backend before any signing or state-mutating request.
   */
  async recheckChainId(expectedChainId: number): Promise<boolean> {
    if (!this.status.healthy || !this.activeInternalUrl) return false;
    try {
      const res = await this.centralEgress.dispatch(this.activeInternalUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 999, method: 'eth_chainId', params: [] }),
        timeoutMs: 2000,
      });
      if (res.status < 200 || res.status >= 300) return false;
      const data = JSON.parse(res.body) as any;
      return Number(BigInt(data.result)) === expectedChainId;
    } catch {
      return false;
    }
  }

  // =========================================================================
  // Account proofs (opt-in, Tier 2)
  // =========================================================================

  /** On, on Tier 2, with public providers and a second one to agree on the block (your own node has nobody to agree with). */
  private accountProofsActive(): boolean {
    return this.config.tier2PublicRpc.accountProofs && this.status.tier === 2 && !this.config.ownNode && this.crossCheckEnabled();
  }

  /**
   * The state root of one block that the read provider and a second provider agree on, with its number. For `latest`,
   * the lower of their two heads (reused for a few seconds). Asked as `eth_getBlockByNumber`, which names no account, so
   * the second provider does not learn whose balance is read. `disagree`: the two report different roots or hashes for
   * the same block, so one of them lies, and the read fails closed as a cross-check does.
   */
  private async agreedRoot(
    readUrl: string,
    tag: string,
    role: RpcRole | undefined
  ): Promise<{ ok: true; number: bigint; root: Hex } | { ok: false; disagree: boolean }> {
    const pinned = tag === 'latest' ? null : BigInt(tag);
    if (pinned !== null) {
      const root = this.agreedRoots.get(pinned);
      if (root) return { ok: true, number: pinned, root };
    } else if (this.agreedLatest && Date.now() - this.agreedLatest.at < LATEST_ROOT_REUSE_MS) {
      return { ok: true, number: this.agreedLatest.number, root: this.agreedLatest.root };
    }

    const timeoutMs = this.centralEgress.getProxyConfig().enabled
      ? Math.max(this.config.tier2PublicRpc.timeoutMs, 15000)
      : this.config.tier2PublicRpc.timeoutMs;
    const header = async (url: string, block: 'latest' | bigint) => {
      const param = block === 'latest' ? 'latest' : `0x${block.toString(16)}`;
      const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getBlockByNumber', params: [param, false] });
      const b = (await this.rpcJson(url, body, timeoutMs, 'account-proof:header', role))?.result;
      if (!b || typeof b.number !== 'string' || typeof b.stateRoot !== 'string' || typeof b.hash !== 'string') return null;
      return { number: BigInt(b.number), root: b.stateRoot.toLowerCase() as Hex, hash: b.hash.toLowerCase() };
    };

    for (const witness of this.witnessesFor(readUrl, role)) {
      try {
        let [a, b] = await Promise.all([header(readUrl, pinned ?? 'latest'), header(witness, pinned ?? 'latest')]);
        if (a && b && a.number !== b.number) {
          const low = a.number < b.number ? a.number : b.number;
          [a, b] = await Promise.all([a.number === low ? a : header(readUrl, low), b.number === low ? b : header(witness, low)]);
        }
        if (!a) return { ok: false, disagree: false };
        if (!b || a.number !== b.number) continue;
        if (a.root !== b.root || a.hash !== b.hash) return { ok: false, disagree: true };
        if (this.agreedRoots.size >= AGREED_ROOTS_KEPT) this.agreedRoots.delete(this.agreedRoots.keys().next().value!);
        this.agreedRoots.set(a.number, a.root);
        if (pinned === null) this.agreedLatest = { number: a.number, root: a.root, at: Date.now() };
        return { ok: true, number: a.number, root: a.root };
      } catch (err) {
        if (err instanceof ProxyUnreachableError) throw err;
      }
    }
    return { ok: false, disagree: false };
  }

  /**
   * A balance or nonce read (or an account-only `eth_getProof`) answered from a proof: the proof is asked of the read
   * provider at the block whose state root two providers agreed on (`agreedRoot`), padded with decoys like any read,
   * and checked in this process. It is not also cross-checked: that would send the account to the second provider,
   * which the agreed root makes unnecessary.
   *
   * Null when the read does not qualify (`pending`, a named tag, storage keys), no root was agreed, or the provider has
   * no `eth_getProof`: the read then takes the usual cross-checked path. A proof that does not match the agreed root, or
   * an answer that differs from its own proof, fails closed.
   */
  private async provenAccountRead(req: any): Promise<{ status: number; body: string; headers: Record<string, string> } | null> {
    if (!this.accountProofsActive()) return null;
    const method = req?.method;
    if (method !== 'eth_getBalance' && method !== 'eth_getTransactionCount' && method !== 'eth_getProof' && method !== 'eth_getCode') return null;
    const params: unknown[] = Array.isArray(req.params) ? req.params : [];
    const address = params[0];
    if (typeof address !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(address)) return null;
    // Storage proofs are not checked here.
    if (method === 'eth_getProof' && !(Array.isArray(params[1]) && params[1].length === 0)) return null;
    const tag = (method === 'eth_getProof' ? params[2] : params[1]) ?? 'latest';
    // `pending` (a wallet's next nonce) and named tags have no agreed header to check against.
    if (typeof tag !== 'string' || (tag !== 'latest' && !/^0x[0-9a-fA-F]{1,16}$/.test(tag))) return null;

    const role = this.roleSplitManager ? this.roleSplitManager.routeMethod('eth_getProof') : undefined;
    const readUrl = this.roleSplitManager && role ? this.roleSplitManager.getActiveEndpoint(role) : this.activeInternalUrl;
    if (!readUrl || (this.proofUnsupportedUntil.get(readUrl) ?? 0) > Date.now()) return null;

    let agreed: Awaited<ReturnType<RpcBackendManager['agreedRoot']>>;
    try {
      agreed = await this.agreedRoot(readUrl, tag, role);
    } catch (err) {
      // Tor is on and its proxy is unreachable: fail closed as executeWithFailover does, never a direct connection.
      if (!(err instanceof ProxyUnreachableError)) throw err;
      this.status = { ...this.status, torStatus: 'unreachable' };
      return failClosed(req, err.message);
    }
    if (!agreed.ok) return agreed.disagree ? failClosed(req, 'RPC providers disagree about chain state') : null;

    const proofReq = { jsonrpc: '2.0', id: req.id ?? 1, method: 'eth_getProof', params: [address, [], `0x${agreed.number.toString(16)}`] };
    const res = this.config.decoy.enabled
      ? await this.paddedRead(proofReq, { crossCheck: false })
      : await this.executeWithFailover(JSON.stringify(proofReq), [proofReq], { crossCheck: false });
    let answer: any;
    try {
      answer = JSON.parse(res.body);
    } catch {
      return null;
    }
    const proof = answer?.result;
    if (res.status < 200 || res.status >= 300 || answer?.error || !proof || !Array.isArray(proof.accountProof)) {
      if (answer?.error) this.proofUnsupportedUntil.set(readUrl, Date.now() + PROOF_RETRY_MS);
      return null;
    }

    const check = verifyAccountProofData(address as Hex, proof, agreed.root);
    if (!check.verified) return failClosed(req, `MPT_VERIFICATION_FAILED: ${check.reason ?? 'the proof does not match the agreed state root'}`);
    // The answer's own fields must be what its proof shows: a node could send a valid proof with another balance beside it.
    const bigEq = (reported: unknown, proven: bigint | undefined) => {
      try {
        return typeof reported === 'string' && BigInt(reported) === (proven ?? 0n);
      } catch {
        return false;
      }
    };
    // An absent account has no code or storage: clients report the empty hashes, some a zero hash.
    const hashEq = (reported: unknown, proven: string | undefined, absent: string) =>
      typeof reported === 'string' &&
      (proven !== undefined ? reported.toLowerCase() === proven.toLowerCase() : [absent, ZERO_HASH].includes(reported.toLowerCase()));
    const consistent =
      bigEq(proof.balance, check.balance) &&
      bigEq(proof.nonce, check.nonce) &&
      (method !== 'eth_getProof' || (hashEq(proof.codeHash, check.codeHash, EMPTY_CODE_HASH) && hashEq(proof.storageHash, check.storageHash, EMPTY_TRIE_ROOT)));
    if (!consistent) return failClosed(req, 'MPT_VERIFICATION_FAILED: the answer differs from what its proof shows');

    // Code is proved by its hash: the account proof carries `codeHash` at an agreed state root, so a node that claims
    // an address is (or is not) a contract must send code whose keccak256 is that hash. This is what a send relies on
    // when it decides whether a recipient is a contract and whether the account is an EIP-7702 smart account.
    if (method === 'eth_getCode') {
      const codeReq = { jsonrpc: '2.0', id: req.id ?? 1, method: 'eth_getCode', params: [address, `0x${agreed.number.toString(16)}`] };
      const res = this.config.decoy.enabled
        ? await this.paddedRead(codeReq, { crossCheck: false })
        : await this.executeWithFailover(JSON.stringify(codeReq), [codeReq], { crossCheck: false });
      let code: unknown;
      try {
        code = JSON.parse(res.body)?.result;
      } catch {
        return null;
      }
      if (typeof code !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(code)) return null;
      const proven = (check.codeHash ?? EMPTY_CODE_HASH).toLowerCase();
      const actual = code === '0x' ? EMPTY_CODE_HASH : keccak256(code as Hex).toLowerCase();
      if (actual !== proven) return failClosed(req, 'MPT_VERIFICATION_FAILED: the code does not match the code hash in the account proof');
      return { status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: req.id ?? null, result: code }), headers: { 'Content-Type': 'application/json' } };
    }

    const result =
      method === 'eth_getBalance' ? `0x${(check.balance ?? 0n).toString(16)}` :
      method === 'eth_getTransactionCount' ? `0x${(check.nonce ?? 0n).toString(16)}` :
      proof;
    return { status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: req.id ?? null, result }), headers: { 'Content-Type': 'application/json' } };
  }

  // =========================================================================
  // Request Dispatching, Failover & DLP
  // =========================================================================
  /**
   * Dispatches a JSON-RPC request to the active backend with sequential failover,
   * TOCTOU raw transaction verification, and egress audit recording.
   */
  async dispatch(
    bodyStr: string,
    headers: { origin?: string; host?: string } = {}
  ): Promise<{ status: number; body: string; headers: Record<string, string> }> {
    // 1. DLP Scan (§5.14, I-B9)
    if (containsSecret(bodyStr, { knownAddresses: this.dlpKnownAddresses() })) {
      return {
        status: 403,
        body: JSON.stringify({ error: 'DLP_BLOCKED_SECRET_IN_EGRESS' }),
        headers: { 'Content-Type': 'application/json' },
      };
    }

    // 2. Fail closed if not healthy
    if (!this.status.healthy || !this.activeInternalUrl) {
      return {
        status: 503,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32000, message: 'cannot verify chain state right now' },
        }),
        headers: { 'Content-Type': 'application/json' },
      };
    }

    let rpcPayload: any;
    try {
      rpcPayload = JSON.parse(bodyStr);
    } catch {
      return {
        status: 400,
        body: JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }),
        headers: { 'Content-Type': 'application/json' },
      };
    }

    const requests = Array.isArray(rpcPayload) ? rpcPayload : [rpcPayload];

    // 3. TOCTOU Raw Transaction Verification
    if (this.rawTxValidator) {
      for (const req of requests) {
        if (req?.method === 'eth_sendRawTransaction' && typeof req?.params?.[0] === 'string') {
          try {
            const rawBytes = req.params[0] as Hex;
            const parsedTx = parseTransaction(rawBytes);
            const recoveredFrom = await recoverTransactionAddress({
              serializedTransaction: rawBytes as Parameters<typeof recoverTransactionAddress>[0]['serializedTransaction'],
            });
            const check = await this.rawTxValidator(parsedTx, recoveredFrom);
            if (!check.valid) {
              return {
                status: 403,
                body: gateRefusalBody(req?.id, check.reason),
                headers: { 'Content-Type': 'application/json' },
              };
            }
          } catch (err: any) {
            return {
              status: 400,
              body: rawTxDecodeFailureBody(req?.id, err.message),
              headers: { 'Content-Type': 'application/json' },
            };
          }
        }
      }
    }

    // 4. Account proofs (opt-in, Tier 2): a balance or nonce read answered from a proof checked against a state root two
    // providers agree on. Null when the read does not qualify or no trusted root or proof is available: it then takes
    // the usual padded, cross-checked path below.
    if (!Array.isArray(rpcPayload)) {
      const proven = await this.provenAccountRead(rpcPayload);
      if (proven) return proven;
    }

    // 5. Active Decoy Reads (§PHASE 2B.5):
    // For single-address reads (eth_getBalance, eth_getTransactionCount, eth_getCode, eth_getProof) on non-local Tier 2,
    // pad to a batch of k (default 8) active Sepolia accounts, execute, and demux only the real response.
    // Decoys hide which account is real from a third-party provider. The user's own node (ownNode) is not one: padding
    // its reads, and fetching blocks for the pool from it, only adds load (upstreamIsUsersOwn).
    const isSinglePadCandidate =
      !Array.isArray(rpcPayload) &&
      this.config.decoy.enabled &&
      !this.config.ownNode &&
      !isLocalTier(this.status.tier) &&
      this.status.tier === 2 &&
      this.decoyPadder.isCandidate(rpcPayload);

    if (isSinglePadCandidate) {
      const res = await this.paddedRead(rpcPayload);
      return res;
    }

    // 6. Execute request with sequential failover
    return this.executeWithFailover(bodyStr, requests);
  }

  /**
   * One single-address read padded with k-1 decoys (§PHASE 2B.5), with only the real answer returned. Decoys must be
   * live senders, not the seed list a read node can download: the first padded read waits for one block (once a minute
   * at most if that fails); later reads refresh in the background every few minutes.
   */
  private async paddedRead(
    req: any,
    opts: { crossCheck?: boolean } = {}
  ): Promise<{ status: number; body: string; headers: Record<string, string> }> {
    const k = this.config.decoy.k;
    const sinceRefresh = Date.now() - this.lastPoolRefresh;
    if (this.decoyPadder.getPool().liveSize() < k - 1 && sinceRefresh > POOL_RETRY_MS) await this.refreshDecoyPool();
    else if (sinceRefresh > POOL_REFRESH_MS) void this.refreshDecoyPool();
    const padded = this.decoyPadder.pad(req, k);
    const res = await this.executeWithFailover(JSON.stringify(padded.batch), padded.batch, { ...opts, padded: padded.batch.length });
    if (res.status >= 200 && res.status < 300) {
      try {
        const single = this.decoyPadder.demux(JSON.parse(res.body), padded);
        return { status: res.status, body: JSON.stringify(single), headers: res.headers };
      } catch {
        return res;
      }
    }
    return res;
  }

  /**
   * Feeds the decoy pool with the senders of the latest block (`eth_getBlockByNumber('latest', true)`), sent like any
   * other read: through the read provider, Tor and jitter when on. The request names nobody and is the same for every
   * user of this software. Never throws; a failed refresh leaves the pool as it was.
   */
  refreshDecoyPool(): Promise<void> {
    if (this.config.ownNode || isLocalTier(this.status.tier)) return Promise.resolve();
    if (this.poolRefresh) return this.poolRefresh;
    this.lastPoolRefresh = Date.now();
    const req = { jsonrpc: '2.0', id: 1, method: 'eth_getBlockByNumber', params: ['latest', true] };
    this.poolRefresh = this.executeWithFailover(JSON.stringify(req), [req])
      .then(() => undefined, () => undefined)
      .finally(() => {
        this.poolRefresh = null;
      });
    return this.poolRefresh;
  }

  private async executeWithFailover(
    bodyStr: string,
    requests: any[],
    opts: { crossCheck?: boolean; padded?: number } = {}
  ): Promise<{ status: number; body: string; headers: Record<string, string> }> {
    // Tor was switched on while Helios served: leave Tier 1 before anything else is sent through it.
    if (this.status.tier === 1 && this.centralEgress.getProxyConfig().enabled) {
      await this.handleActiveFailure(HELIOS_BYPASSES_TOR);
    }

    let attempts = 0;
    /** The last provider refusal, returned as it is if every attempt is refused (better than a generic 503). */
    let lastRefusal: { status: number; body: string } | null = null;
    const primaryMethod = typeof requests[0]?.method === 'string' ? requests[0].method : '';
    const role: RpcRole = this.roleSplitManager?.routeMethod(primaryMethod)
      ?? (primaryMethod === 'eth_sendRawTransaction' ? 'broadcast' : 'read');
    const canRoleSplit = this.roleSplitManager !== null && !isLocalTier(this.status.tier) && this.status.tier === 2;
    const maxAttempts = canRoleSplit ? Math.max(3, this.roleSplitManager!.endpoints(role).length) : 3;

    // Apply bounded timing jitter ONLY on non-local tiers when enabled (Tor or trafficJitter=ON)
    if (!isLocalTier(this.status.tier) && this.jitterManager.isEnabled()) {
      await this.jitterManager.applyJitter(role);
    }

    while (attempts < maxAttempts) {
      attempts++;
      const useRoleSplit = this.roleSplitManager !== null && !isLocalTier(this.status.tier) && this.status.tier === 2;
      const targetUrl = useRoleSplit ? this.roleSplitManager!.getActiveEndpoint(role) : this.activeInternalUrl;

      if (!targetUrl) {
        await this.handleActiveFailure('No active URL configured');
        continue;
      }

      // Record egress telemetry
      this.recordEgress(targetUrl, bodyStr, Array.from(new Set(requests.map((r: any) => r.method))).join(','), {
        ...(useRoleSplit ? { role } : {}),
        ...(opts.padded ? { padded: opts.padded } : {}),
      });

      try {
        const baseTimeoutMs =
          this.status.tier === 2 ? this.config.tier2PublicRpc.timeoutMs : 5000;
        const timeoutMs = this.centralEgress.getProxyConfig().enabled
          ? Math.max(baseTimeoutMs, 15000)
          : baseTimeoutMs;
        // `crossCheck: false` only for an account-proof read, which is checked against an agreed state root instead.
        const crossChecking =
          opts.crossCheck !== false && this.status.tier === 2 && this.crossCheckEnabled() && requests.some((r: any) => isCrossChecked(r?.method));
        // The first witness is asked at the same time as the primary, so a cross-checked read costs one round trip.
        const witnessRole = useRoleSplit ? role : undefined;
        const early = crossChecking ? this.askWitness(bodyStr, requests, targetUrl, timeoutMs, witnessRole) : null;
        let res = await this.centralEgress.dispatch(targetUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: bodyStr,
          timeoutMs,
          // Under Tor, the role's own circuit (CentralEgress.credentialsFor).
          ...(useRoleSplit ? { role } : {}),
        });
        /** The provider whose answer is used: `targetUrl`, or a fallback once every provider of the role refused. */
        let servedBy = targetUrl;

        // Only a request that actually went through the proxy shows Tor as working: a loopback backend is reached
        // directly, whatever the proxy setting.
        if (this.centralEgress.getProxyConfig().enabled && !isLoopbackUrl(targetUrl)) {
          this.status = { ...this.status, torStatus: 'connected' };
        }

        if (providerRefused(res.status, res.body)) {
          lastRefusal = { status: res.status, body: res.body };
          if (this.centralEgress.getProxyConfig().enabled) {
            this.centralEgress.rotateRoleCircuit(useRoleSplit ? role : undefined);
          }
          let fallback: { url: string; res: typeof res } | null = null;
          if (useRoleSplit) {
            this.roleSplitManager!.failover(role, targetUrl, describeProviderRefusal(res.status, res.body));
            if (this.centralEgress.getProxyConfig().enabled) this.centralEgress.rotateRoleCircuit(role);
            if (attempts >= this.roleSplitManager!.endpoints(role).length) {
              fallback = await this.firstFallbackAnswer(role, bodyStr, timeoutMs, requests);
            }
          } else {
            await this.handleActiveFailure(`HTTP status ${res.status} (provider refused)`);
          }
          if (!fallback) continue;
          // The fallback's answer goes through the same decoy harvest and cross-check as any other answer below; it
          // is never returned unchecked.
          res = fallback.res;
          servedBy = fallback.url;
        }
        this.roleSplitManager?.noteSuccess(servedBy);

        // Keep the active decoy pool fresh by harvesting active senders/recipients from block responses
        if (requests.some((r: any) => r?.method === 'eth_getBlockByNumber')) {
          try {
            const data = JSON.parse(res.body);
            const block = Array.isArray(data) ? data[0]?.result : data?.result;
            if (block?.transactions) {
              this.decoyPadder.getPool().ingestBlock(block);
            }
          } catch {
            // non-fatal
          }
        }

        if (crossChecking) {
          const checked = await this.crossCheck(bodyStr, requests, res.body, servedBy, timeoutMs, early, witnessRole);
          if (!checked.ok) {
            console.warn(`[RpcBackendManager] Cross-check failed (${Array.from(new Set(requests.map((r: any) => r?.method))).join(',')}): ${checked.reason}`);
            return {
              status: 503,
              body: JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: checked.reason } }),
              headers: { 'Content-Type': 'application/json' },
            };
          }
          return { status: res.status, body: checked.body, headers: { 'Content-Type': 'application/json' } };
        }

        return {
          status: res.status,
          body: res.body,
          headers: { 'Content-Type': 'application/json' },
        };
      } catch (err: any) {
        if (err instanceof ProxyUnreachableError) {
          // Strict fail-closed: when Tor is selected and proxy is unreachable, NEVER fall back to direct!
          this.status = { ...this.status, torStatus: 'unreachable' };
          return {
            status: 503,
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: null,
              error: { code: -32000, message: err.message },
            }),
            headers: { 'Content-Type': 'application/json' },
          };
        }
        if (useRoleSplit) {
          this.roleSplitManager!.failover(role, targetUrl, sanitizeLogText(err?.message || 'transport error'));
          if (this.centralEgress.getProxyConfig().enabled) this.centralEgress.rotateRoleCircuit(role);
        } else {
          await this.handleActiveFailure(err.message);
        }
      }
    }

    if (lastRefusal) {
      try {
        JSON.parse(lastRefusal.body);
        return { ...lastRefusal, headers: { 'Content-Type': 'application/json' } };
      } catch {
        // Non-JSON body (e.g. HTML WAF block from all providers): never forward raw HTML to viem.
      }
    }
    return {
      status: 503,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32000, message: 'cannot verify chain state right now' },
      }),
      headers: { 'Content-Type': 'application/json' },
    };
  }

  /** Tier 2 answers are cross-checked when enabled and a second provider exists to ask (crossCheck.ts). */
  private crossCheckEnabled(): boolean {
    return this.config.tier2PublicRpc.crossCheck && this.config.tier2PublicRpc.endpoints.length >= 2;
  }

  /**
   * One egress record: where it went (redacted), the methods and `eth_call` targets without parameters, whether Tor
   * carried it, and the request scope it was sent for (`requestScope.ts`). Every request this manager sends upstream
   * passes through here first.
   */
  private recordEgress(url: string, body: string, purpose: string, extra: { role?: RpcRole; padded?: number } = {}): void {
    if (extra.role) this.roleSplitManager?.noteSent(url);
    if (!this.onEgressRecord) return;
    let items: any[] = [];
    try {
      const parsed = JSON.parse(body);
      items = Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      // Not JSON-RPC: the record keeps the purpose only.
    }
    const methods = Array.from(new Set(items.map((r) => r?.method).filter((m): m is string => typeof m === 'string')));
    const callTargets = Array.from(
      new Set(items.filter((r) => r?.method === 'eth_call' && typeof r?.params?.[0]?.to === 'string').map((r) => String(r.params[0].to).toLowerCase()))
    );
    this.onEgressRecord({
      dest: redactUrl(url),
      bytes: Buffer.byteLength(body),
      purpose,
      ...scopeFields(),
      ...(methods.length ? { methods } : {}),
      ...(callTargets.length ? { call_targets: callTargets } : {}),
      ...extra,
      tor: this.centralEgress.getProxyConfig().enabled && !isLoopbackUrl(url),
      ...(this.status.tier ? { tier: this.status.tier } : {}),
    });
  }

  private async rpcJson(url: string, body: string, timeoutMs: number, purpose: string, role?: RpcRole): Promise<any> {
    const rotateRoleOnFailure = (reason: string) => {
      if (role !== undefined && this.roleSplitManager && !isLocalTier(this.status.tier) && this.status.tier === 2) {
        this.roleSplitManager.failover(role, url, reason);
      }
    };
    this.recordEgress(url, body, purpose, role ? { role } : {});
    let res: Awaited<ReturnType<CentralEgress['dispatch']>>;
    try {
      res = await this.centralEgress.dispatch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        timeoutMs,
        ...(role ? { role } : {}),
      });
    } catch (err) {
      if (!(err instanceof ProxyUnreachableError)) {
        rotateRoleOnFailure(sanitizeLogText(err instanceof Error ? err.message : 'request error/timeout'));
        if (role !== undefined && !isLocalTier(this.status.tier) && this.centralEgress.getProxyConfig().enabled) {
          this.centralEgress.rotateRoleCircuit(role);
        }
      }
      throw err;
    }
    if (providerRefused(res.status, res.body)) {
      const reason = describeProviderRefusal(res.status, res.body);
      rotateRoleOnFailure(reason);
      throw new Error(`Provider refused (${reason})`);
    }
    if (res.status < 200 || res.status >= 300) {
      rotateRoleOnFailure(`HTTP ${res.status}`);
      throw new Error(`HTTP status ${res.status}`);
    }
    return JSON.parse(res.body);
  }

  /**
   * Who may be asked the same request as `primaryUrl`. A witness sees the whole body, so with the role split it must
   * be a provider this role may use: another endpoint of the role, or a Tier 2 endpoint no other role uses. Otherwise a
   * receipt lookup sent to the broadcast provider also reached a read provider, at the same instant, and tied the
   * account's reads to its broadcasts (privacy audit 2026-11-19). With no such witness, cross-checked requests fail
   * closed as before: configure two endpoints per role.
   */
  private witnessesFor(primaryUrl: string, role?: RpcRole): string[] {
    const usable = (ep: string) => ep !== primaryUrl && (this.tier2Breakers.get(ep)?.isAvailable() ?? true);
    const tier2 = this.config.tier2PublicRpc.endpoints;
    if (!this.roleSplitManager || role === undefined) return tier2.filter(usable).slice(0, 3);
    const orderedOwn = this.roleSplitManager.orderedEndpoints(role);
    const allOwn = this.roleSplitManager.endpoints(role);
    const otherRoles = new Set(ROLES.filter((r) => r !== role).flatMap((r) => this.roleSplitManager!.endpoints(r)));
    return [...orderedOwn, ...tier2.filter((ep) => !allOwn.includes(ep) && !otherRoles.has(ep))].filter(usable);
  }

  /**
   * Where a request may go once every provider of its role refused for capacity or plan. ROLE_ONLY (default): Tier 2
   * endpoints no other role uses, the same rule as `witnessesFor`, so a refused broadcast or receipt lookup never lands
   * on a read provider. CROSS_ROLE: any other Tier 2 endpoint (the user chose availability over unlinkability).
   */
  private roleFallbacks(role: RpcRole): string[] {
    const own = this.roleSplitManager!.endpoints(role);
    const crossRole = this.config.roleFallback === 'CROSS_ROLE';
    const otherRoles = new Set(ROLES.filter((r) => r !== role).flatMap((r) => this.roleSplitManager!.endpoints(r)));
    return this.config.tier2PublicRpc.endpoints.filter(
      (ep) => !own.includes(ep) && (crossRole || !otherRoles.has(ep)) && (this.tier2Breakers.get(ep)?.isAvailable() ?? true)
    );
  }

  /** The first fallback provider that does not refuse, or null. Each request it sends is in the egress record. */
  private async firstFallbackAnswer(
    role: RpcRole,
    bodyStr: string,
    timeoutMs: number,
    requests: any[]
  ): Promise<{ url: string; res: Awaited<ReturnType<CentralEgress['dispatch']>> } | null> {
    for (const url of this.roleFallbacks(role)) {
      this.recordEgress(url, bodyStr, `fallback:${Array.from(new Set(requests.map((r: any) => r?.method))).join(',')}`, { role });
      try {
        const res = await this.centralEgress.dispatch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: bodyStr,
          timeoutMs,
          role,
        });
        if (!providerRefused(res.status, res.body)) return { url, res };
      } catch (err) {
        if (err instanceof ProxyUnreachableError) throw err;
      }
    }
    return null;
  }

  /** Starts the first witness request; the promise never rejects (an error comes back as the value). */
  private askWitness(bodyStr: string, requests: any[], primaryUrl: string, timeoutMs: number, role?: RpcRole): { url: string; answer: Promise<unknown> } | null {
    const url = this.witnessesFor(primaryUrl, role)[0];
    if (!url) return null;
    const uniqueMethods = Array.from(new Set(requests.filter((r) => isCrossChecked(r?.method)).map((r) => r.method))).join(',');
    const purpose = `cross-check:${uniqueMethods}`;
    return { url, answer: this.rpcJson(url, bodyStr, timeoutMs, purpose, role).catch((err: unknown) => err) };
  }

  /**
   * Asks a second Tier 2 provider the same cross-checked reads and compares the answers (crossCheck.ts). Answers that
   * differ only because the two providers are at different heads are compared again at one pinned block. Any real
   * disagreement, or no second provider able to answer, fails closed: the caller gets no answer rather than an
   * unchecked one. A Tor failure (ProxyUnreachableError) is rethrown so the caller's strict fail-closed path handles it.
   */
  private async crossCheck(
    bodyStr: string,
    requests: any[],
    primaryBody: string,
    primaryUrl: string,
    timeoutMs: number,
    early: { url: string; answer: Promise<unknown> } | null,
    role?: RpcRole
  ): Promise<{ ok: true; body: string } | { ok: false; reason: string }> {
    let primary: any;
    try {
      primary = JSON.parse(primaryBody);
    } catch {
      return { ok: false, reason: 'unreadable RPC answer' };
    }
    const asList = (x: any): any[] => (Array.isArray(x) ? x : [x]);
    const checked = requests.filter((r) => isCrossChecked(r?.method));
    const byId = (list: any[]) => new Map(list.map((r) => [JSON.stringify(r?.id ?? null), r]));
    // An error answer carries no value to trust; it goes back to the caller as it is.
    const primaryById = byId(asList(primary));
    if (checked.some((r) => primaryById.get(JSON.stringify(r?.id ?? null))?.error)) return { ok: true, body: primaryBody };

    const compare = (p: Map<string, any>, w: Map<string, any>, reqs: any[]): 'agree' | 'head' | 'disagree' | 'noanswer' => {
      let head = false;
      for (const r of reqs) {
        const id = JSON.stringify(r?.id ?? null);
        const a = p.get(id);
        const b = w.get(id);
        if (!b || b.error || !('result' in b)) return 'noanswer';
        if (isHashLookup(r.method) && (a.result === null || b.result === null)) {
          a.result = null; // one provider has not seen it yet: report "not found yet", never one side's version
          continue;
        }
        if (r.method === 'eth_getTransactionByHash' && minedOnOneSide(a.result, b.result)) {
          // Mined on one node, pending on the other: the transaction itself must agree; report it pending until both
          // have the block, rather than one side's block or a 503 on every poll in between.
          if (!samePendingTransaction(a.result, b.result)) return 'disagree';
          a.result = asPending(a.result);
          continue;
        }
        if (!sameAnswer(a.result, b.result)) {
          if (!isHeadRelative(r)) return 'disagree';
          head = true;
        }
      }
      return head ? 'head' : 'agree';
    };

    const uniqueChecked = Array.from(new Set(checked.map((r) => r.method))).join(',');
    const purpose = `cross-check:${uniqueChecked}`;
    const tried = new Set<string>([primaryUrl]);
    const rotateWitness = (wUrl: string, reason: string) => {
      if (role !== undefined && this.roleSplitManager && !isLocalTier(this.status.tier) && this.status.tier === 2) {
        this.roleSplitManager.failover(role, wUrl, reason);
      }
    };
    while (true) {
      const witness = this.witnessesFor(primaryUrl, role).find((u) => !tried.has(u));
      if (!witness) break;
      tried.add(witness);
      try {
        const answer = early?.url === witness ? await early.answer : await this.rpcJson(witness, bodyStr, timeoutMs, purpose, role);
        if (answer instanceof Error) throw answer;
        const w = answer as any;
        const verdict = compare(primaryById, byId(asList(w)), checked);
        if (verdict === 'noanswer') {
          rotateWitness(witness, 'RPC error response');
          continue;
        }
        this.roleSplitManager?.noteSuccess(witness);
        if (verdict === 'disagree') return { ok: false, reason: 'RPC providers disagree about chain state' };
        if (verdict === 'agree') {
          const out = asList(primary).map((r) => primaryById.get(JSON.stringify(r?.id ?? null)) ?? r);
          return { ok: true, body: JSON.stringify(Array.isArray(primary) ? out : out[0]) };
        }

        // 'head': ask both again at the lower of their two heads.
        const heads = await Promise.all(
          [primaryUrl, witness].map((u) =>
            this.rpcJson(u, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }), timeoutMs, purpose, role)
          )
        );
        const nums = heads.map((h) => BigInt(h.result));
        const pinned = `0x${(nums[0]! < nums[1]! ? nums[0]! : nums[1]!).toString(16)}`;
        const pinnedReqs = requests.map((r) => (isHeadRelative(r) ? pinToBlock(r, pinned) : r));
        const pinnedBody = JSON.stringify(Array.isArray(primary) ? pinnedReqs : pinnedReqs[0]);
        const [p2, w2] = await Promise.all([primaryUrl, witness].map((u) => this.rpcJson(u, pinnedBody, timeoutMs, purpose, role)));
        const p2ById = byId(asList(p2));
        const again = compare(p2ById, byId(asList(w2)), pinnedReqs.filter((r) => isCrossChecked(r?.method)));
        if (again === 'agree') {
          const out = asList(p2).map((r) => p2ById.get(JSON.stringify(r?.id ?? null)) ?? r);
          return { ok: true, body: JSON.stringify(Array.isArray(p2) ? out : out[0]) };
        }
        if (again === 'noanswer') {
          rotateWitness(witness, 'RPC error response on pinned block');
          continue;
        }
        return { ok: false, reason: 'RPC providers disagree about chain state' };
      } catch (err) {
        if (err instanceof ProxyUnreachableError) throw err;
      }
    }

    // Every witness this role may use was unavailable or gave no answer. Only when the user chose CROSS_ROLE is a
    // provider of another role asked (it then sees this role's request); by default the read fails closed below.
    if (role !== undefined && this.roleSplitManager && this.config.roleFallback === 'CROSS_ROLE') {
      const fallbacks = this.witnessesFor(primaryUrl, undefined).filter((u) => !tried.has(u));
      for (const witness of fallbacks) {
        try {
          const answer = await this.rpcJson(witness, bodyStr, timeoutMs, `${purpose}:fallback`, role);
          if (answer instanceof Error) throw answer;
          const w = answer as any;
          const verdict = compare(primaryById, byId(asList(w)), checked);
          if (verdict === 'noanswer') continue;
          if (verdict === 'disagree') return { ok: false, reason: 'RPC providers disagree about chain state' };
          if (verdict === 'agree') {
            const out = asList(primary).map((r) => primaryById.get(JSON.stringify(r?.id ?? null)) ?? r);
            return { ok: true, body: JSON.stringify(Array.isArray(primary) ? out : out[0]) };
          }
        } catch (err) {
          if (err instanceof ProxyUnreachableError) throw err;
        }
      }
    }

    return { ok: false, reason: 'cannot cross-check chain state right now' };
  }

  private async handleActiveFailure(reason: string): Promise<void> {
    console.warn(`[RpcBackendManager] Active backend (${this.status.urlRedacted}) failed: ${reason}`);

    if (this.status.tier === 2) {
      const ep = this.activeInternalUrl;
      this.tier2Breakers.get(ep)?.recordFailure();
      // Try next endpoint in Tier 2
      this.activeTier2EndpointIndex++;
      const nextTier2Ok = await this.tryActivateTier2(`Sequential failover after ${reason}`);
      if (nextTier2Ok) return;
    }

    // Otherwise advance to next tier in tierOrder
    const currentTier = this.status.tier;
    const currentOrderIdx = currentTier ? this.config.tierOrder.indexOf(currentTier) : -1;
    const nextOrderIdx = currentOrderIdx + 1;

    for (let i = nextOrderIdx; i < this.config.tierOrder.length; i++) {
      const tier = this.config.tierOrder[i]!;
      const ok = await this.tryActivateTier(tier, `Failover from Tier ${currentTier} (${reason})`);
      if (ok) return;
    }

    // If nothing worked, mark unhealthy
    this.setStatus({
      tier: null,
      mode: 'NONE',
      trust: 'NONE',
      urlRedacted: '',
      healthy: false,
      chainId: null,
      lastSwitchReason: `All backend tiers exhausted after failure: ${reason}`,
    });
  }

  /**
   * Broadcast raw transaction with inclusion check and sequential retry (§5.14).
   */
  async broadcastTransaction(rawTx: Hex): Promise<{ txHash: Hex; included: boolean }> {
    const res = await this.dispatch(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'eth_sendRawTransaction',
        params: [rawTx],
      })
    );
    const data = JSON.parse(res.body);
    if (data.error) {
      throw new Error(`Broadcast failed: ${data.error.message || JSON.stringify(data.error)}`);
    }
    const txHash = data.result as Hex;

    // Inclusion check loop (poll receipt up to 5 times)
    let included = false;
    for (let poll = 0; poll < 5; poll++) {
      await new Promise((r) => setTimeout(r, 600));
      const receiptRes = await this.dispatch(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'eth_getTransactionReceipt',
          params: [txHash],
        })
      );
      const receiptData = JSON.parse(receiptRes.body);
      if (receiptData?.result?.blockNumber) {
        included = true;
        break;
      }
    }

    return { txHash, included };
  }
}
