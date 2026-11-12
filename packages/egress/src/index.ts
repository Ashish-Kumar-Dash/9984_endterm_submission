// @acl/egress (owner: BC1). Egress Gateway and Helios Light Client Proxy (§5.14, §5.15).
import { createHash, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { INTERNAL_SECRET_HEADER, internalRequestAllowed } from './internal-port.ts';

export * from './internal-port.ts';

export const PACKAGE = '@acl/egress' as const;

/** Header carrying the per-launch token on requests that have no Origin (same name as the orchestrator's). */
export const LAUNCH_TOKEN_HEADER = 'x-ef-token';
const MAX_BODY_BYTES = 1024 * 1024;

const sha256 = (s: string) => createHash('sha256').update(s).digest();
const sameSecret = (given: unknown, secret: string) => typeof given === 'string' && timingSafeEqual(sha256(given), sha256(secret));

export interface EgressGatewayConfig {
  listenPort: number; // Exposed on 127.0.0.1:<listenPort>
  internalHeliosRpcUrl: string; // Internal Helios/Anvil port, guarded by internalSecret
  uiOrigin: string; // e.g., "http://127.0.0.1:5173"
  metamaskOrigin: string; // e.g., "chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn"
  /** A request with no Origin (the orchestrator, or any local program) must carry this in LAUNCH_TOKEN_HEADER. */
  launchToken: string;
  /** Sent to the internal port in INTERNAL_SECRET_HEADER, so that port can refuse everyone else. */
  internalSecret: string;
  secretsToBlock: string[];
  onEgressRecord: (rec: { dest: string; bytes: number; purpose: string }) => void;
}

const FORBIDDEN_BROWSER_METHODS = /^(anvil_|evm_|debug_|trace_)/i;

/**
 * Starts the checking RPC egress listener on 127.0.0.1 (§5.14, §5.15).
 * Enforces DNS-rebinding guards, CSRF origin verification, DLP scans, and RPC method allowlists.
 */
export function startCheckingRpcListener(config: EgressGatewayConfig): http.Server {
  const allowedBrowserOrigins = new Set([config.uiOrigin, config.metamaskOrigin]);

  const server = http.createServer(async (req, res) => {
    // 1. DNS-Rebinding Guard: strict Host header check (§5.15, v2.1 M4). The bound port, so listenPort 0 works too.
    const { port } = server.address() as AddressInfo;
    const host = req.headers.host || '';
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'FORBIDDEN_HOST_DNS_REBINDING_GUARD' }));
      return;
    }

    // 2. Origin Check: Only UI, MetaMask extension, or Orchestrator (no Origin header)
    const origin = req.headers.origin;
    if (origin !== undefined && !allowedBrowserOrigins.has(origin)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'FORBIDDEN_ORIGIN_CSRF_GUARD' }));
      return;
    }

    // 3. Handle CORS Preflight (OPTIONS) for Extension & UI (v2.1 M4)
    if (req.method === 'OPTIONS') {
      if (origin !== undefined && allowedBrowserOrigins.has(origin)) {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization',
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

    // "No Origin" is not proof of being the orchestrator: any local program can omit it. It must hold the launch token.
    if (origin === undefined && !sameSecret(req.headers[LAUNCH_TOKEN_HEADER], config.launchToken)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'FORBIDDEN_MISSING_LAUNCH_TOKEN' }));
      return;
    }

    // Set CORS header on valid browser origin responses
    const corsHeaders: Record<string, string> = {};
    if (origin !== undefined && allowedBrowserOrigins.has(origin)) {
      corsHeaders['Access-Control-Allow-Origin'] = origin;
    }

    // Read JSON-RPC body
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const bodyStr = Buffer.concat(chunks).toString('utf-8');

    // 4. Outbound DLP Scan (§5.14, I-B9)
    for (const secret of config.secretsToBlock) {
      if (secret.length >= 8 && bodyStr.toLowerCase().includes(secret.toLowerCase())) {
        res.writeHead(403, { ...corsHeaders, 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'DLP_BLOCKED_SECRET_IN_EGRESS' }));
        return;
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

    // 6. Log egress telemetry for Privacy Table & Oracle G5 (§5.13, §5.14)
    config.onEgressRecord({
      dest: config.internalHeliosRpcUrl,
      bytes: Buffer.byteLength(bodyStr),
      purpose: requests.map((r: any) => r.method).join(','),
    });

    // Forward verified request to internal Helios / Anvil endpoint
    try {
      const upstreamRes = await fetch(config.internalHeliosRpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [INTERNAL_SECRET_HEADER]: config.internalSecret },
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
  checkpoint: `0x${string}`;
  executionRpcUrl: string;
}

/**
 * Helios Light Client RPC Proxy (§5.14, §18.3 spike).
 * Binds strictly to 127.0.0.1. It is an internal port: it serves only requests that carry `internalSecret` and pass
 * `internalRequestAllowed`, so the checking listener cannot be bypassed through it.
 * TODO(decision): this still forwards to executionRpcUrl without light-client verification; real Helios is not wired in.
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
