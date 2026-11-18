import http from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import {
  parseTransaction,
  type Hex,
  type TransactionSerializable,
} from 'viem';
import { containsSecret } from '@acl/sanitizer';
import { EndpointCircuitBreaker } from './circuitBreaker.ts';
import {
  RpcBackendConfigSchema,
  type RpcBackendConfig,
  type RpcInputConfig,
  type RpcBackendStatus,
  type TierNumber,
  type EgressRecord,
} from './types.ts';

export const SEPOLIA_CHAIN_ID = 11155111; // 0xaa36a7
export const SEPOLIA_HEX_CHAIN_ID = '0xaa36a7';
export const ANVIL_CHAIN_ID = 31337; // 0x7a69
export const ANVIL_HEX_CHAIN_ID = '0x7a69';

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
 * Fetches the current finalized consensus block root from the beacon API (§5.14).
 *
 * Lives here rather than in index.ts so the manager can call it without importing its own importer. Returns null
 * on any failure: an unreachable beacon node means "no checkpoint to pin", not a fatal error, and the caller
 * decides what to do about it.
 */
export async function fetchFinalizedBeaconCheckpoint(consensusRpcUrl: string): Promise<string | null> {
  try {
    const url = `${consensusRpcUrl.replace(/\/+$/, '')}/eth/v1/beacon/headers/finalized`;
    const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return null;
    const data = (await res.json()) as any;
    return data?.data?.root ?? null;
  } catch {
    return null;
  }
}

export interface RpcBackendManagerOptions {
  onBackendSwitch?: (status: RpcBackendStatus) => void;
  onEgressRecord?: (rec: EgressRecord) => void;
  rawTxValidator?: (tx: TransactionSerializable) => { valid: boolean; reason?: string };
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
  private readonly rawTxValidator?: (tx: TransactionSerializable) => { valid: boolean; reason?: string };

  constructor(userConfig: RpcInputConfig = {}, options: RpcBackendManagerOptions = {}) {
    this.config = RpcBackendConfigSchema.parse(userConfig);
    this.onBackendSwitch = options.onBackendSwitch;
    this.onEgressRecord = options.onEgressRecord;
    this.rawTxValidator = options.rawTxValidator;

    // Initialize per-endpoint circuit breakers for Tier 2
    for (const ep of this.config.tier2PublicRpc.endpoints) {
      this.tier2Breakers.set(ep, new EndpointCircuitBreaker(this.config.tier2PublicRpc.circuitBreaker));
    }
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
  }

  getStatus(): RpcBackendStatus {
    return { ...this.status };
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
    for (const tier of this.config.tierOrder) {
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
      lastSwitchReason: 'All RPC backend tiers failed health checks',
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

  // =========================================================================
  // Tier 1: Helios (verified)
  // =========================================================================
  private async tryActivateTier1(reason?: string): Promise<boolean> {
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
    for (const upstream of upstreams) {
      // 1. Verify upstream supports eth_getProof
      const supportsProof = await this.checkGetProofSupport(upstream);
      if (!supportsProof) {
        console.warn(`[RpcBackendManager] Upstream ${redactUrl(upstream)} lacks eth_getProof support; trying next.`);
        continue;
      }

      // 2. Spawn Helios process
      const spawned = await this.spawnHelios(heliosBin, upstream);
      if (!spawned) continue;

      // 3. Health check local Helios endpoint
      const heliosUrl = `http://127.0.0.1:${this.config.tier1Helios.internalPort}`;
      const health = await this.checkEndpointHealth(heliosUrl, SEPOLIA_CHAIN_ID, 6000);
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

      // Upstream failed behind Helios, kill and try next
      if (this.heliosProcess) {
        this.heliosProcess.kill();
        this.heliosProcess = null;
      }
    }

    console.warn('[RpcBackendManager] All Helios upstreams failed; falling back to Tier 2.');
    return false;
  }

  private async checkGetProofSupport(rpcUrl: string): Promise<boolean> {
    try {
      const res = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'eth_getProof',
          params: ['0x0000000000000000000000000000000000000000', [], 'latest'],
        }),
        signal: AbortSignal.timeout(this.config.tier2PublicRpc.timeoutMs),
      });
      if (!res.ok) return false;
      const data = (await res.json()) as any;
      if (data.error) return false;
      return true;
    } catch {
      return false;
    }
  }

  private async spawnHelios(binPath: string, executionUrl: string): Promise<boolean> {
    if (!existsSync(binPath)) {
      return false;
    }

    if (this.heliosProcess) {
      this.heliosProcess.kill();
      this.heliosProcess = null;
    }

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
      this.config.tier1Helios.consensusRpcUrl,
    ];
    // A pinned checkpoint is only usable while it is inside the weak-subjectivity period, so an unpinned config
    // asks the beacon node for the current finalized root instead of shipping a root that goes stale on a shelf
    // (§5.14). If the beacon node cannot be reached, Helios starts without --checkpoint and applies its own default.
    const checkpoint =
      this.config.tier1Helios.weakSubjectivityCheckpoint ??
      (await fetchFinalizedBeaconCheckpoint(this.config.tier1Helios.consensusRpcUrl));
    if (checkpoint) {
      args.push('--checkpoint', checkpoint);
    }

    try {
      this.heliosProcess = spawn(binPath, args, { stdio: 'ignore' });
      this.heliosProcess.on('error', () => {
        // Prevent uncaught exception if binary fails to start
      });
      // Wait briefly for process to bind port
      await new Promise((r) => setTimeout(r, 600));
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

      const health = await this.checkEndpointHealth(
        ep,
        SEPOLIA_CHAIN_ID,
        this.config.tier2PublicRpc.timeoutMs,
        this.config.tier2PublicRpc.maxStaleBlocks
      );

      if (health.healthy) {
        breaker?.recordSuccess();
        this.activeTier2EndpointIndex = idx;
        this.activeInternalUrl = ep;
        this.setStatus({
          tier: 2,
          mode: 'PUBLIC_RPC',
          trust: 'UNVERIFIED',
          urlRedacted: redactUrl(ep),
          healthy: true,
          chainId: SEPOLIA_CHAIN_ID,
          lastSwitchReason: reason ?? `Activated Tier 2 (Public RPC ${redactUrl(ep)})`,
        });
        return true;
      } else {
        breaker?.recordFailure();
        console.warn(
          `[RpcBackendManager] Public RPC ${redactUrl(ep)} failed check (${health.reason}); trying next in pool.`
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
      const chainIdRes = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!chainIdRes.ok) return { healthy: false, reason: `HTTP_${chainIdRes.status}` };
      const chainIdData = (await chainIdRes.json()) as any;
      if (!chainIdData.result) return { healthy: false, reason: 'NO_CHAIN_ID_RESULT' };
      const returnedChainId = Number(BigInt(chainIdData.result));
      if (returnedChainId !== expectedChainId) {
        return {
          healthy: false,
          reason: `CHAIN_ID_MISMATCH (expected ${expectedChainId}, got ${returnedChainId})`,
        };
      }

      // 2. Check eth_blockNumber & Staleness
      const blockRes = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'eth_blockNumber', params: [] }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!blockRes.ok) return { healthy: false, reason: `BLOCK_HTTP_${blockRes.status}` };
      const blockData = (await blockRes.json()) as any;
      if (!blockData.result) return { healthy: false, reason: 'NO_BLOCK_RESULT' };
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

  /**
   * Re-checks chainId on the active backend before any signing or state-mutating request.
   */
  async recheckChainId(expectedChainId: number): Promise<boolean> {
    if (!this.status.healthy || !this.activeInternalUrl) return false;
    try {
      const res = await fetch(this.activeInternalUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 999, method: 'eth_chainId', params: [] }),
        signal: AbortSignal.timeout(2000),
      });
      const data = (await res.json()) as any;
      return Number(BigInt(data.result)) === expectedChainId;
    } catch {
      return false;
    }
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
    if (containsSecret(bodyStr)) {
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
            const check = this.rawTxValidator(parsedTx);
            if (!check.valid) {
              return {
                status: 403,
                body: JSON.stringify({
                  jsonrpc: '2.0',
                  id: req?.id ?? null,
                  error: `TOCTOU_GATE_REJECTED: ${check.reason || 'Transaction mismatch with approval'}`,
                  message: `TOCTOU_GATE_REJECTED: ${check.reason || 'Transaction mismatch with approval'}`,
                }),
                headers: { 'Content-Type': 'application/json' },
              };
            }
          } catch (err: any) {
            return {
              status: 400,
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: req?.id ?? null,
                error: `RAW_TX_DECODE_FAILED: ${err.message}`,
                message: `RAW_TX_DECODE_FAILED: ${err.message}`,
              }),
              headers: { 'Content-Type': 'application/json' },
            };
          }
        }
      }
    }

    // 4. Execute request with sequential failover
    return this.executeWithFailover(bodyStr, requests);
  }

  private async executeWithFailover(
    bodyStr: string,
    requests: any[]
  ): Promise<{ status: number; body: string; headers: Record<string, string> }> {
    let attempts = 0;
    const maxAttempts = 3;

    while (attempts < maxAttempts) {
      attempts++;
      if (!this.activeInternalUrl) {
        await this.handleActiveFailure('No active URL configured');
        continue;
      }

      // Record egress telemetry
      if (this.onEgressRecord) {
        this.onEgressRecord({
          dest: redactUrl(this.activeInternalUrl),
          bytes: Buffer.byteLength(bodyStr),
          purpose: requests.map((r: any) => r.method).join(','),
        });
      }

      try {
        const timeout =
          this.status.tier === 2 ? this.config.tier2PublicRpc.timeoutMs : 5000;
        const res = await fetch(this.activeInternalUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: bodyStr,
          signal: AbortSignal.timeout(timeout),
        });

        if (res.status === 429 || res.status >= 500) {
          await this.handleActiveFailure(`HTTP status ${res.status}`);
          continue;
        }

        const text = await res.text();
        return {
          status: res.status,
          body: text,
          headers: { 'Content-Type': 'application/json' },
        };
      } catch (err: any) {
        await this.handleActiveFailure(err.message);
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
