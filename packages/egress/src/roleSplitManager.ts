/**
 * Role-Split RPC Endpoints & Failover Manager (§PHASE 2B.2).
 *
 * Enforces architectural separation between read, verification, and broadcast endpoints:
 * - Emits a startup warning if the same provider hostname appears in more than one role.
 * - Rotates each role's providers independently: two in use at a time, a refused one swapped for the next in its pool.
 * - Routes JSON-RPC methods strictly according to operational role.
 */

import { redactUrl } from './rpcBackendManager.ts';

export type RpcRole = 'read' | 'verify' | 'broadcast';

export interface RoleEndpointsConfig {
  read: string[];
  verify: string[];
  broadcast: string[];
}

export interface RoleSplitWarning {
  host: string;
  roles: RpcRole[];
  message: string;
}

/** What the manager has seen of one provider: the log rotation decides by. */
export interface ProviderUsage {
  url: string;
  /** Requests sent to it (primary, cross-check witness and fallback alike). */
  sent: number;
  /** Times it refused (rate limit, plan) or failed (timeout, network error). */
  refusals: number;
  /** Refusals since its last good answer: each one doubles its cooldown. */
  consecutiveRefusals: number;
  lastRefusedAt: number | null;
  /** Until when rotation passes it over (epoch ms); 0 when it is not cooling down. */
  coolingUntil: number;
}

/** Providers in use at once per role: the primary and its cross-check witness. */
export const ACTIVE_PER_ROLE = 2;
/** First cooldown after a refusal, doubled for each consecutive refusal up to the cap. */
export const REFUSAL_COOLDOWN_MS = 60_000;
export const MAX_REFUSAL_COOLDOWN_MS = 30 * 60_000;

/**
 * Each role keeps a pool of providers and uses `ACTIVE_PER_ROLE` of them at a time: the first is asked, the second is
 * the cross-check witness. A provider that refuses or fails is swapped out for the next one in the pool, in cyclic
 * order, so the one that hit its limit is the last to come back: with five providers and two in use, three others serve
 * before it is asked again. A provider that refused recently (its cooldown, doubled for each refusal in a row) is
 * passed over while any other is free; when every one is cooling down, the one whose cooldown ends first is used.
 */
export class RoleSplitManager {
  private config: RoleEndpointsConfig;
  private active: Record<RpcRole, string[]>;
  /** Index in the pool where the search for the next replacement starts. */
  private cursor: Record<RpcRole, number>;
  private usage = new Map<string, ProviderUsage>();
  /** Order of each provider's latest refusal: breaks ties between refusals within the same millisecond. */
  private refusalSeq = new Map<string, number>();
  private nextSeq = 0;
  private warnings: RoleSplitWarning[] = [];
  private readonly now: () => number;

  constructor(config: RoleEndpointsConfig, opts: { now?: () => number } = {}) {
    if (!config.read || config.read.length === 0) throw new Error('RoleSplit: "read" endpoints must not be empty');
    if (!config.verify || config.verify.length === 0) throw new Error('RoleSplit: "verify" endpoints must not be empty');
    if (!config.broadcast || config.broadcast.length === 0) throw new Error('RoleSplit: "broadcast" endpoints must not be empty');

    this.config = { read: [...new Set(config.read)], verify: [...new Set(config.verify)], broadcast: [...new Set(config.broadcast)] };
    this.now = opts.now ?? Date.now;
    const take = (role: RpcRole) => this.config[role].slice(0, ACTIVE_PER_ROLE);
    this.active = { read: take('read'), verify: take('verify'), broadcast: take('broadcast') };
    const start = (role: RpcRole) => this.active[role].length % this.config[role].length;
    this.cursor = { read: start('read'), verify: start('verify'), broadcast: start('broadcast') };
    this.detectOverlappingHosts();
  }

  getWarnings(): RoleSplitWarning[] {
    return [...this.warnings];
  }

  /** Every endpoint configured for `role` (the whole pool, in rotation order). */
  endpoints(role: RpcRole): readonly string[] {
    return [...this.config[role]];
  }

  /** The providers of `role` in use now: the primary first, then its witness. */
  getActivePair(role: RpcRole): readonly string[] {
    return [...this.active[role]];
  }

  getActiveEndpoint(role: RpcRole): string {
    return this.active[role][0]!;
  }

  /**
   * The order to ask `role`'s providers in: those in use, then the ones rotation would bring in next (free ones in
   * cyclic order, then cooling ones by when their cooldown ends). A cross-check walks this list, and replacing a
   * refused witness brings in the next entry of it.
   */
  orderedEndpoints(role: RpcRole): string[] {
    return [...this.active[role], ...this.candidates(role, this.active[role])];
  }

  /**
   * `failedUrl` refused or failed: log it, take it out of the providers in use, and bring in the next one in rotation.
   * Returns the role's primary afterwards. A URL not in use (already rotated out) is only logged.
   */
  failover(role: RpcRole, failedUrl: string, reason = 'failed'): string {
    const active = this.active[role];
    const at = active.indexOf(failedUrl);
    // Requests in flight together (a wallet and the app both polling a receipt) all see one refusal. Only the first
    // one, while the provider is still in use, extends its cooldown; later ones, after it was rotated out, are counted.
    const cooling = (this.usage.get(failedUrl)?.coolingUntil ?? 0) > this.now();
    this.noteRefusal(failedUrl, at !== -1 || !cooling);
    if (at === -1) return this.getActiveEndpoint(role);
    const rest = active.filter((u) => u !== failedUrl);
    // The refused provider is a candidate too (last, cooling): with a pool no larger than the active set it is the
    // only one there is, and it moves to the back so the other one becomes the primary.
    const next = this.candidates(role, rest)[0];
    this.active[role] = next ? [...rest, next] : rest.length ? rest : [failedUrl];
    const slot = at === 0 ? 'primary' : 'witness';
    if (next && next !== failedUrl) {
      const pool = this.config[role];
      this.cursor[role] = (pool.indexOf(next) + 1) % pool.length;
      console.warn(
        `[RoleSplit] Rotated ${role} ${slot} ${redactUrl(failedUrl)} -> ${redactUrl(next)} (${reason}); active pair: [${this.active[role].map(redactUrl).join(', ')}]`
      );
    } else if (at === 0 && this.active[role][0] !== failedUrl) {
      console.warn(`[RoleSplit] Switched ${role} primary ${redactUrl(failedUrl)} -> ${redactUrl(this.active[role][0]!)} (${reason})`);
    }
    return this.getActiveEndpoint(role);
  }

  /** A request is going to `url`. */
  noteSent(url: string): void {
    this.entry(url).sent++;
  }

  /** `url` answered: its cooldown no longer doubles. */
  noteSuccess(url: string): void {
    const u = this.usage.get(url);
    if (u) u.consecutiveRefusals = 0;
  }

  /** The usage log of every provider of `role`, in pool order. */
  usageLog(role: RpcRole): ProviderUsage[] {
    return this.config[role].map((url) => ({ ...this.entry(url) }));
  }

  private noteRefusal(url: string, extendCooldown: boolean): void {
    const u = this.entry(url);
    const now = this.now();
    u.refusals++;
    if (!extendCooldown) return;
    u.consecutiveRefusals++;
    u.lastRefusedAt = now;
    u.coolingUntil = now + Math.min(MAX_REFUSAL_COOLDOWN_MS, REFUSAL_COOLDOWN_MS * 2 ** (u.consecutiveRefusals - 1));
    this.refusalSeq.set(url, this.nextSeq++);
  }

  /**
   * Providers of `role` not in `inUse`: free ones in cyclic order from the cursor, then cooling ones, soonest free
   * first (on a tie, the one refused longest ago).
   */
  private candidates(role: RpcRole, inUse: readonly string[]): string[] {
    const pool = this.config[role];
    const now = this.now();
    const free: string[] = [];
    const cooling: string[] = [];
    for (let k = 0; k < pool.length; k++) {
      const url = pool[(this.cursor[role] + k) % pool.length]!;
      if (inUse.includes(url)) continue;
      ((this.usage.get(url)?.coolingUntil ?? 0) > now ? cooling : free).push(url);
    }
    cooling.sort(
      (a, b) =>
        this.usage.get(a)!.coolingUntil - this.usage.get(b)!.coolingUntil ||
        (this.refusalSeq.get(a) ?? 0) - (this.refusalSeq.get(b) ?? 0)
    );
    return [...free, ...cooling];
  }

  private entry(url: string): ProviderUsage {
    let u = this.usage.get(url);
    if (!u) {
      u = { url, sent: 0, refusals: 0, consecutiveRefusals: 0, lastRefusedAt: null, coolingUntil: 0 };
      this.usage.set(url, u);
    }
    return u;
  }

  routeMethod(method: string): RpcRole {
    switch (method) {
      case 'eth_sendRawTransaction':
      case 'eth_getTransactionReceipt':
      case 'eth_getTransactionByHash':
        return 'broadcast';
      case 'eth_estimateGas':
      case 'eth_gasPrice':
      case 'eth_maxPriorityFeePerGas':
      case 'eth_feeHistory':
        return 'verify';
      default:
        // eth_getBalance, eth_getTransactionCount, eth_getCode, eth_call, eth_blockNumber, etc.
        return 'read';
    }
  }

  private detectOverlappingHosts(): void {
    const hostRoles = new Map<string, Set<RpcRole>>();

    const extractHost = (urlStr: string): string => {
      try {
        const u = new URL(urlStr);
        return u.hostname.toLowerCase();
      } catch {
        return urlStr.toLowerCase();
      }
    };

    const roles: RpcRole[] = ['read', 'verify', 'broadcast'];
    for (const role of roles) {
      for (const endpoint of this.config[role]) {
        const host = extractHost(endpoint);
        // Exclude local loopback from warnings
        if (host === '127.0.0.1' || host === 'localhost') continue;

        if (!hostRoles.has(host)) hostRoles.set(host, new Set());
        hostRoles.get(host)!.add(role);
      }
    }

    for (const [host, roleSet] of hostRoles.entries()) {
      if (roleSet.size > 1) {
        const roleList = Array.from(roleSet);
        const warning: RoleSplitWarning = {
          host,
          roles: roleList,
          message: `PRIVACY WARNING: Provider host '${host}' appears in multiple roles [${roleList.join(', ')}]. An adversary can link read queries to transaction broadcast!`,
        };
        this.warnings.push(warning);
        console.warn(`[RoleSplit] ${warning.message}`);
      }
    }
  }
}

