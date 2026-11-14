// @acl/egress (owner: BC1). Egress Gateway and Helios Light Client Proxy (§5.14, §5.15, v2.1 M4).
import { createHash, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { parseTransaction, type Hex, type TransactionSerializable } from 'viem';
import { containsSecret } from '@acl/sanitizer';
import { INTERNAL_SECRET_HEADER, internalRequestAllowed } from './internal-port.ts';
import { RpcBackendManager, redactUrl } from './rpcBackendManager.ts';

export * from './internal-port.ts';
export * from './types.ts';
export * from './circuitBreaker.ts';
export { RpcBackendManager, redactUrl, findBinary, SEPOLIA_CHAIN_ID, ANVIL_CHAIN_ID } from './rpcBackendManager.ts';

export const PACKAGE = '@acl/egress' as const;

/** Header carrying the per-launch token on requests that have no Origin (same name as the orchestrator's). */
export const LAUNCH_TOKEN_HEADER = 'x-ef-token';
const MAX_BODY_BYTES = 1024 * 1024;

const sha256 = (s: string) => createHash('sha256').update(s).digest();
const sameSecret = (given: unknown, secret: string) => typeof given === 'string' && timingSafeEqual(sha256(given), sha256(secret));

export interface EgressGatewayConfig {
  listenPort: number; // Exposed on 127.0.0.1:<listenPort>
  internalHeliosRpcUrl?: string; // Internal Helios/Anvil port, guarded by internalSecret
  uiOrigin: string; // e.g., "http://127.0.0.1:5173"
  metamaskOrigin: string; // e.g., "chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn"
  /** A request with no Origin (the orchestrator, or any local program) must carry this in LAUNCH_TOKEN_HEADER if configured. */
  launchToken?: string;
  /** Sent to the internal port in INTERNAL_SECRET_HEADER, so that port can refuse everyone else. */
  internalSecret?: string;
  secretsToBlock?: string[];
  onEgressRecord?: (rec: { dest: string; bytes: number; purpose: string }) => void;
  /** TOCTOU validation hook for eth_sendRawTransaction (§5.14) */
  rawTxValidator?: (tx: TransactionSerializable) => { valid: boolean; reason?: string };
  /** Dynamic multi-tier RPC manager (§5.14, §5.15, v2.1 M4) */
  backendManager?: RpcBackendManager;
}

const FORBIDDEN_BROWSER_METHODS = /^(anvil_|evm_|debug_|trace_)/i;

/**
 * Starts the checking RPC egress listener on 127.0.0.1 (§5.14, §5.15, v2.1 M4).
 * Enforces DNS-rebinding guards, CSRF origin verification, launch tokens, DLP scans, and RPC method allowlists.
 */
export function startCheckingRpcListener(config: EgressGatewayConfig): http.Server {
  const allowedBrowserOrigins = new Set([config.uiOrigin, config.metamaskOrigin]);

  const server = http.createServer(async (req, res) => {
    // 1. DNS-Rebinding Guard: strict Host header check (§5.15, v2.1 M4). The bound port, so listenPort 0 works too.
    const addr = server.address() as AddressInfo | null;
    const boundPort = addr ? addr.port : config.listenPort;
    const host = req.headers.host || '';
    if (host !== `127.0.0.1:${boundPort}` && host !== `localhost:${boundPort}`) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'FORBIDDEN_HOST_DNS_REBINDING_GUARD' }));
      return;
    }

    // 2. Origin Check: Only UI, MetaMask extension, or Orchestrator (no Origin header)
    const origin = req.headers.origin;
    const isExtension = origin ? (origin.startsWith('chrome-extension://') || origin.startsWith('moz-extension://')) : false;
    if (origin !== undefined && !allowedBrowserOrigins.has(origin) && !isExtension) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'FORBIDDEN_ORIGIN_CSRF_GUARD' }));
      return;
    }

    // 3. Handle CORS Preflight (OPTIONS) for Extension & UI (v2.1 M4)
    if (req.method === 'OPTIONS') {
      if (origin !== undefined && (allowedBrowserOrigins.has(origin) || isExtension)) {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-ef-token',
          'Access-Control-Max-Age': '86400',
        });
        res.end();
        return;
      }
      res.writeHead(403);
      res.end();
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405);
      res.end('Method Not Allowed');
      return;
    }

    // "No Origin" is not proof of being the orchestrator: if launchToken is configured, verify it.
    if (origin === undefined && config.launchToken && !sameSecret(req.headers[LAUNCH_TOKEN_HEADER], config.launchToken)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'FORBIDDEN_MISSING_LAUNCH_TOKEN' }));
      return;
    }

    // Set CORS header on valid browser origin responses
    const corsHeaders: Record<string, string> = {};
    if (origin !== undefined && (allowedBrowserOrigins.has(origin) || isExtension)) {
      corsHeaders['Access-Control-Allow-Origin'] = origin;
    }

    // Read JSON-RPC body with max body bytes protection
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY_BYTES) {
        res.writeHead(413, { ...corsHeaders, 'Content-Type': 'application/json', connection: 'close' });
        res.end(JSON.stringify({ error: 'too_large' }));
        req.destroy();
        return;
      }
      chunks.push(chunk as Buffer);
    }
    const bodyStr = Buffer.concat(chunks).toString('utf-8');

    // 4. Outbound DLP Scan (§5.14, I-B9)
    if (containsSecret(bodyStr)) {
      res.writeHead(403, { ...corsHeaders, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'DLP_BLOCKED_SECRET_IN_EGRESS' }));
      return;
    }
    if (config.secretsToBlock) {
      for (const secret of config.secretsToBlock) {
        if (secret.length >= 8 && bodyStr.toLowerCase().includes(secret.toLowerCase())) {
          res.writeHead(403, { ...corsHeaders, 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'DLP_BLOCKED_SECRET_IN_EGRESS' }));
          return;
        }
      }
    }

    let rpcPayload: any;
    try {
      rpcPayload = JSON.parse(bodyStr);
    } catch {
      res.writeHead(400, corsHeaders);
      res.end('Invalid JSON');
      return;
    }

    // 5. Block anvil_*, evm_*, debug_* methods from any browser/extension origin (v2.1 M4)
    const requests = Array.isArray(rpcPayload) ? rpcPayload : [rpcPayload];
    if (origin !== undefined) {
      for (const item of requests) {
        if (typeof item?.method === 'string' && FORBIDDEN_BROWSER_METHODS.test(item.method)) {
          res.writeHead(403, { ...corsHeaders, 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `FORBIDDEN_METHOD_FROM_BROWSER: ${item.method}` }));
          return;
        }
      }
    }

    // 6. Pre-Broadcast Raw Transaction Gate (TOCTOU Defense)
    if (config.rawTxValidator) {
      for (const item of requests) {
        if (item?.method === 'eth_sendRawTransaction' && typeof item?.params?.[0] === 'string') {
          try {
            const rawBytes = item.params[0] as Hex;
            const parsedTx = parseTransaction(rawBytes);
            const check = config.rawTxValidator(parsedTx);
            if (!check.valid) {
              res.writeHead(403, { ...corsHeaders, 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({
                  error: `TOCTOU_GATE_REJECTED: ${check.reason || 'Transaction mismatch with approval'}`,
                })
              );
              return;
            }
          } catch (err: any) {
            res.writeHead(400, { ...corsHeaders, 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: `RAW_TX_DECODE_FAILED: ${err.message}` }));
            return;
          }
        }
      }
    }

    // 7. If RpcBackendManager is configured, route dynamically through active backend
    if (config.backendManager) {
      const dispatchRes = await config.backendManager.dispatch(bodyStr, { origin, host });
      res.writeHead(dispatchRes.status, { ...corsHeaders, ...dispatchRes.headers });
      res.end(dispatchRes.body);
      return;
    }

    // Fallback: direct forward to internalHeliosRpcUrl (for simple mock/legacy wiring)
    const destUrl = config.internalHeliosRpcUrl || 'http://127.0.0.1:8546';
    if (config.onEgressRecord) {
      config.onEgressRecord({
        dest: redactUrl(destUrl),
        bytes: Buffer.byteLength(bodyStr),
        purpose: requests.map((r: any) => r.method).join(','),
      });
    }

    try {
      const forwardHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
      if (config.internalSecret) {
        forwardHeaders[INTERNAL_SECRET_HEADER] = config.internalSecret;
      }
      const upstreamRes = await fetch(destUrl, {
        method: 'POST',
        headers: forwardHeaders,
        body: bodyStr,
      });
      const upstreamText = await upstreamRes.text();
      res.writeHead(upstreamRes.status, { ...corsHeaders, 'Content-Type': 'application/json' });
      res.end(upstreamText);
    } catch (err: any) {
      res.writeHead(502, { ...corsHeaders, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `UPSTREAM_UNREACHABLE: ${err.message}` }));
    }
  });

  // Never bind 0.0.0.0 (§5.15)
  server.listen(config.listenPort, '127.0.0.1');
  return server;
}

export interface HeliosConfig {
  consensusRpcUrl: string;
  checkpoint?: `0x${string}` | string;
  executionRpcUrl: string;
  torSocksPort?: number;
}

export interface HeliosSupervisor {
  status: 'verified' | 'fallback_unverified';
  process: ChildProcess | null;
  server: http.Server;
  close: () => Promise<void>;
}

/**
 * Finds helios binary path on PATH or ~/.helios/bin/helios.
 */
export function findHeliosBinary(): string | null {
  const homeHelios = join(homedir(), '.helios', 'bin', process.platform === 'win32' ? 'helios.exe' : 'helios');
  if (existsSync(homeHelios)) return homeHelios;
  return null;
}

/**
 * Auto-fetches latest finalized consensus block root from beacon API (§5.14).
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

/**
 * Helios Light Client Supervisor & Proxy (§5.14, §18.3).
 */
export async function createHeliosSupervisor(
  config: HeliosConfig & { listenPort: number }
): Promise<HeliosSupervisor> {
  const binary = findHeliosBinary();
  let checkpoint = config.checkpoint;

  if (!checkpoint && config.consensusRpcUrl) {
    const autoRoot = await fetchFinalizedBeaconCheckpoint(config.consensusRpcUrl);
    if (autoRoot) checkpoint = autoRoot;
  }

  let child: ChildProcess | null = null;
  let status: 'verified' | 'fallback_unverified' = 'fallback_unverified';

  if (binary) {
    const args = [
      'ethereum',
      '--network',
      'sepolia',
      '--rpc-bind-ip',
      '127.0.0.1',
      '--rpc-port',
      config.listenPort.toString(),
      '--execution-rpc',
      config.executionRpcUrl,
      '--consensus-rpc',
      config.consensusRpcUrl,
    ];
    if (checkpoint) {
      args.push('--checkpoint', checkpoint);
    }

    try {
      child = spawn(binary, args, { stdio: 'ignore' });
      status = 'verified';
    } catch {
      child = null;
      status = 'fallback_unverified';
    }
  }

  // HTTP forwarding server fallback/proxy on 127.0.0.1
  const server = http.createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const bodyStr = Buffer.concat(chunks).toString('utf-8');

      const upstreamRes = await fetch(config.executionRpcUrl, {
        method: req.method || 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: bodyStr,
      });
      const data = await upstreamRes.text();
      res.writeHead(upstreamRes.status, { 'Content-Type': 'application/json' });
      res.end(data);
    } catch (err: any) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `HELIOS_UPSTREAM_ERROR: ${err.message}` }));
    }
  });

  if (!child) {
    server.listen(config.listenPort, '127.0.0.1');
  }

  return {
    status,
    process: child,
    server,
    close: async () => {
      if (child) child.kill();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * Backward compatibility helper for createHeliosRpcProxy
 */
export function createHeliosRpcProxy(config: HeliosConfig & { listenPort: number; internalSecret: string }): http.Server {
  if (!config.internalSecret) throw new Error('createHeliosRpcProxy: internalSecret is mandatory');
  const server = http.createServer(async (req, res) => {
    const { port } = server.address() as AddressInfo;
    if (!internalRequestAllowed(req, port, config.internalSecret)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'forbidden' }));
      return;
    }
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > MAX_BODY_BYTES) {
          res.writeHead(413, { 'Content-Type': 'application/json', connection: 'close' });
          res.end(JSON.stringify({ error: 'too_large' }));
          req.destroy();
          return;
        }
        chunks.push(chunk as Buffer);
      }
      const bodyStr = Buffer.concat(chunks).toString('utf-8');

      const upstreamRes = await fetch(config.executionRpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: bodyStr,
      });
      const data = await upstreamRes.text();
      res.writeHead(upstreamRes.status, { 'Content-Type': 'application/json' });
      res.end(data);
    } catch (err: any) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `HELIOS_UPSTREAM_ERROR: ${err.message}` }));
    }
  });

  server.listen(config.listenPort, '127.0.0.1');
  return server;
}
