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

export class RoleSplitManager {
  private config: RoleEndpointsConfig;
  private currentIndices: Record<RpcRole, number> = {
    read: 0,
    verify: 0,
    broadcast: 0,
  };
  private warnings: RoleSplitWarning[] = [];

  constructor(config: RoleEndpointsConfig) {
    if (!config.read || config.read.length === 0) throw new Error('RoleSplit: "read" endpoints must not be empty');
    if (!config.verify || config.verify.length === 0) throw new Error('RoleSplit: "verify" endpoints must not be empty');
    if (!config.broadcast || config.broadcast.length === 0) throw new Error('RoleSplit: "broadcast" endpoints must not be empty');

    this.config = config;
    this.detectOverlappingHosts();
  }

  getWarnings(): RoleSplitWarning[] {
    return [...this.warnings];
  }

  /** Every endpoint configured for `role`, in failover order. */
  endpoints(role: RpcRole): readonly string[] {
    return [...this.config[role]];
  }

  getActiveEndpoint(role: RpcRole): string {
    const list = this.config[role];
    const idx = this.currentIndices[role] % list.length;
    return list[idx]!;
  }

  /**
   * Returns all configured endpoints for a given role.
   * Used by cross-check witness scoping: witnesses for a read request must come from
   * the read pool, witnesses for a broadcast receipt check from the broadcast pool.
   * This ensures the broadcast provider never receives read cross-checks.
   */
  getEndpointsForRole(role: RpcRole): string[] {
    return [...this.config[role]];
  }

  failover(role: RpcRole, failedUrl: string): string {
    const list = this.config[role];
    const currentIndex = this.currentIndices[role] % list.length;
    if (list[currentIndex] === failedUrl) {
      this.currentIndices[role] = (this.currentIndices[role] + 1) % list.length;
    }
    return this.getActiveEndpoint(role);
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

