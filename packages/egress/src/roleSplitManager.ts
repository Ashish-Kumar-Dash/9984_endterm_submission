/**
 * Role-Split RPC Endpoints & Failover Manager (§PHASE 2B.2).
 *
 * Enforces architectural separation between read, verification, and broadcast endpoints:
 * - Emits a startup warning if the same provider hostname appears in more than one role.
 * - Manages sequential failover within each role independently.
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

interface RolePoolState {
  all: string[];
  active: string[];
  standby: string[];
}

export class RoleSplitManager {
  private config: RoleEndpointsConfig;
  private pools: Record<RpcRole, RolePoolState>;
  private warnings: RoleSplitWarning[] = [];

  constructor(config: RoleEndpointsConfig) {
    if (!config.read || config.read.length === 0) throw new Error('RoleSplit: "read" endpoints must not be empty');
    if (!config.verify || config.verify.length === 0) throw new Error('RoleSplit: "verify" endpoints must not be empty');
    if (!config.broadcast || config.broadcast.length === 0) throw new Error('RoleSplit: "broadcast" endpoints must not be empty');

    this.config = config;
    const initPool = (urls: string[]): RolePoolState => {
      const all: string[] = [];
      for (const u of urls) {
        if (!all.includes(u)) all.push(u);
      }
      return {
        all,
        active: all.slice(0, 2),
        standby: all.slice(2),
      };
    };
    this.pools = {
      read: initPool(config.read),
      verify: initPool(config.verify),
      broadcast: initPool(config.broadcast),
    };
    this.detectOverlappingHosts();
  }

  getWarnings(): RoleSplitWarning[] {
    return [...this.warnings];
  }

  /** Every endpoint configured for `role`, in configured order. */
  endpoints(role: RpcRole): readonly string[] {
    return [...this.pools[role].all];
  }

  /** The 1 or 2 currently active endpoints for `role`. */
  getActivePair(role: RpcRole): readonly string[] {
    return [...this.pools[role].active];
  }

  /** Active pair first, followed by standby endpoints in longest-rested cyclic order. */
  orderedEndpoints(role: RpcRole): readonly string[] {
    const state = this.pools[role];
    return [...state.active, ...state.standby];
  }

  getActiveEndpoint(role: RpcRole): string {
    return this.pools[role].active[0]!;
  }

  failover(role: RpcRole, failedUrl: string, reason?: string): string {
    const state = this.pools[role];
    if (state.all.length <= 1) {
      return state.active[0]!;
    }
    if (state.standby.length === 0) {
      if (state.active[0] === failedUrl) {
        state.active = [state.active[1]!, state.active[0]!];
        console.warn(
          `[RoleSplit] Switched ${role} primary ${redactUrl(failedUrl)} -> ${redactUrl(state.active[0]!)}${reason ? ` (${reason})` : ''}`
        );
      }
      return state.active[0]!;
    }

    const idx = state.active.indexOf(failedUrl);
    if (idx === -1) {
      return state.active[0]!;
    }
    const replacement = state.standby.shift()!;
    state.standby.push(failedUrl);
    if (idx === 0) {
      state.active = [state.active[1]!, replacement];
    } else {
      state.active = [state.active[0]!, replacement];
    }
    console.warn(
      `[RoleSplit] Rotated ${role} ${idx === 0 ? 'primary' : 'witness'} ${redactUrl(failedUrl)} -> ${redactUrl(replacement)}${reason ? ` (${reason})` : ''}; active pair: [${state.active.map(redactUrl).join(', ')}]`
    );
    return state.active[0]!;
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

