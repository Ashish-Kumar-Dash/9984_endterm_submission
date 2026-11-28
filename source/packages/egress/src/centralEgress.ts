/**
 * Central Outbound Egress Dispatcher (§PHASE 2B.4a).
 *
 * Centralizes all outbound HTTP/HTTPS requests for the access layer:
 * - DENIES BY DEFAULT: any host not present in the allowlist is rejected with EgressDeniedError.
 * - Enforces SOCKS5 / Tor fail-closed proxying when configured.
 * - Logs all attempts with URL redaction (API keys, query params, passwords stripped).
 */

import http from 'node:http';
import https from 'node:https';
import { redactUrl } from './rpcBackendManager.ts';
import type { EgressRecord } from './types.ts';
import { scopeFields } from './requestScope.ts';
import type { RpcRole } from './roleSplitManager.ts';
import {
  createSocksAgent,
  type SocksProxyConfig,
  ProxyUnreachableError,
} from './socksTransport.ts';

export class EgressDeniedError extends Error {
  readonly host: string;

  constructor(host: string) {
    super(`EGRESS DENIED: Host '${host}' is not present in the egress allowlist.`);
    this.name = 'EgressDeniedError';
    this.host = host;
  }
}

export interface EgressAttemptLog {
  timestamp: number;
  urlRedacted: string;
  allowed: boolean;
  statusCode?: number;
  error?: string;
}

export interface CentralEgressConfig {
  allowedHosts: string[];
  proxyConfig?: SocksProxyConfig;
  onEgressRecord?: (rec: EgressRecord) => void;
}

export class CentralEgress {
  private allowedHosts: Set<string>;
  private proxyConfig: SocksProxyConfig;
  private attemptLogs: EgressAttemptLog[] = [];
  private onEgressRecord?: (rec: EgressRecord) => void;
  /** SOCKS credentials sent with every proxied request unless a request names its own: Tor isolates circuits by them. */
  private isolation: { username: string; password?: string } | undefined;
  /** Per-role rotation counters so a Tor-exit WAF/rate-limit block can rotate just that role's exit circuit. */
  private roleNonces: Partial<Record<RpcRole, number>> = {};

  constructor(config: CentralEgressConfig) {
    this.allowedHosts = new Set(
      config.allowedHosts.map((h) => h.toLowerCase().trim())
    );
    this.proxyConfig = config.proxyConfig ?? {
      enabled: false,
      proxyUrl: 'socks5h://127.0.0.1:9050',
      fallbackOnUnreachable: false,
    };
    this.onEgressRecord = config.onEgressRecord;
  }

  attachEgressRecorder(record: (rec: EgressRecord) => void): void {
    if (!this.onEgressRecord) this.onEgressRecord = record;
  }

  setCircuitIsolation(credentials: { username: string; password?: string } | undefined): void {
    this.isolation = credentials;
    this.roleNonces = {};
  }

  /**
   * Rotates the SOCKS5 credentials for `role` (or the base session if omitted) so Tor `IsolateSOCKSAuth` opens a
   * fresh exit circuit after a Tor-exit block (e.g. Cloudflare/WAF 403 HTML) without disturbing other roles.
   */
  rotateRoleCircuit(role?: RpcRole): void {
    if (!role) {
      const base = this.isolation ?? { username: 'acl' };
      const stem = base.username.replace(/-\d+$/, '');
      const next = (this.roleNonces.read ?? 0) + 1;
      this.roleNonces.read = next;
      this.isolation = { ...base, username: `${stem}-${next}` };
      return;
    }
    this.roleNonces[role] = (this.roleNonces[role] ?? 0) + 1;
  }

  /**
   * The SOCKS credentials for a request. With the role split, each role (read, verify, broadcast) gets its own: Tor
   * (IsolateSOCKSAuth) then gives it circuits of its own, so the read provider and the broadcast provider see different
   * exits. One credential for all roles put every provider on one exit at about the same time, and a read provider
   * and a broadcast provider that compare logs could join the account's reads to its transactions by that IP. A new
   * circuit session (`setCircuitIsolation`) changes all of them at once. Requests with no role keep the session's.
   */
  credentialsFor(role?: RpcRole): { username: string; password?: string } | undefined {
    if (!role) return this.isolation;
    const base = this.isolation ?? { username: 'acl' };
    const nonce = this.roleNonces[role];
    const suffix = nonce ? `-${role}-${nonce}` : `-${role}`;
    return { username: `${base.username}${suffix}`, ...(base.password !== undefined ? { password: base.password } : {}) };
  }

  updateProxyConfig(proxyConfig: SocksProxyConfig): void {
    this.proxyConfig = proxyConfig;
  }

  getProxyConfig(): SocksProxyConfig {
    return { ...this.proxyConfig };
  }

  getLogs(): EgressAttemptLog[] {
    return [...this.attemptLogs];
  }

  clearLogs(): void {
    this.attemptLogs = [];
  }

  async dispatch(
    rawUrl: string,
    options: {
      method?: string;
      headers?: Record<string, string>;
      body?: string;
      timeoutMs?: number;
      sessionCredentials?: { username: string; password?: string };
      /** The role-split role this request serves: it picks the role's own Tor circuit (`credentialsFor`). */
      role?: RpcRole;
    } = {}
  ): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
    const timestamp = Date.now();
    const redacted = redactUrl(rawUrl);

    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch (e: any) {
      this.attemptLogs.push({ timestamp, urlRedacted: redacted, allowed: false, error: 'Malformed URL' });
      throw new Error(`Invalid URL: ${rawUrl}`);
    }

    const host = parsed.hostname.toLowerCase();
    const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';

    // 1. Check Allowlist (Deny by default; loopback is exempt)
    if (!this.allowedHosts.has(host) && !isLoopback) {
      this.attemptLogs.push({ timestamp, urlRedacted: redacted, allowed: false, error: 'Host not in allowlist' });
      this.onEgressRecord?.({
        dest: redacted,
        bytes: 0,
        purpose: 'EGRESS_DENIED',
        blocked: 'HOST',
        ...scopeFields(),
      });
      throw new EgressDeniedError(host);
    }

    const isHttps = parsed.protocol === 'https:';
    const clientModule = isHttps ? https : http;

    // 2. Dispatch helper with optional SOCKS5 or direct Agent
    const executeRequest = (useProxy: boolean): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> => {
      const agent = useProxy && this.proxyConfig?.enabled
        ? createSocksAgent(this.proxyConfig, options.sessionCredentials ?? this.credentialsFor(options.role), isHttps)
        : undefined;

      return new Promise((resolve, reject) => {
        const req = clientModule.request(
          {
            protocol: parsed.protocol,
            hostname: parsed.hostname,
            port: parsed.port || (isHttps ? 443 : 80),
            path: parsed.pathname + parsed.search,
            method: options.method || 'GET',
            headers: {
              ...(!options.headers || !Object.keys(options.headers).some((k) => k.toLowerCase() === 'user-agent')
                ? { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36' }
                : {}),
              ...options.headers,
              ...(options.body ? { 'content-length': Buffer.byteLength(options.body) } : {}),
            },
            agent,
            timeout: options.timeoutMs || 8000,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
              const body = Buffer.concat(chunks).toString('utf-8');
              this.attemptLogs.push({
                timestamp,
                urlRedacted: redacted,
                allowed: true,
                statusCode: res.statusCode,
              });
              resolve({
                status: res.statusCode || 200,
                body,
                headers: res.headers,
              });
            });
          }
        );

        req.on('error', (err) => {
          this.attemptLogs.push({
            timestamp,
            urlRedacted: redacted,
            allowed: true,
            error: err.message,
          });
          if (useProxy && this.proxyConfig?.enabled) {
            reject(new ProxyUnreachableError(err.message, this.proxyConfig.proxyUrl));
          } else {
            reject(err);
          }
        });

        req.on('timeout', () => {
          req.destroy();
          this.attemptLogs.push({
            timestamp,
            urlRedacted: redacted,
            allowed: true,
            error: 'Timeout',
          });
          reject(new Error(`Egress request to ${redacted} timed out`));
        });

        if (options.body) {
          req.write(options.body);
        }
        req.end();
      });
    };

    if (this.proxyConfig?.enabled && !isLoopback) {
      try {
        return await executeRequest(true);
      } catch (err: any) {
        if (this.proxyConfig.fallbackOnUnreachable) {
          console.warn(
            `[CentralEgress Warning] SOCKS5 proxy at ${redactUrl(this.proxyConfig.proxyUrl)} unreachable (${err.message}). ` +
            `Falling back to direct connection.`
          );
          return await executeRequest(false);
        }
        throw err;
      }
    }

    return await executeRequest(false);
  }
}
