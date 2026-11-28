/**
 * Local Checking RPC Listener (Egress Gateway Proxy)
 *
 * Implements Architecture §5.14 and §5.15 (v2.1 M4 Local Surface Hardening):
 * - Proxies JSON-RPC to internal port (Helios light client or Anvil).
 * - Enforces DNS-rebinding guard: Host strictly in { 127.0.0.1:<port>, localhost:<port> }.
 * - Enforces CSRF Origin protection: Origin in { UI origin, MetaMask extension origins, absent }.
 * - Extension origins come from config because Chrome and Firefox differ.
 * - Rejects anvil_*, evm_*, debug_* methods from browser/extension origins, but allows them for orchestrator (no Origin).
 * - Strictly omits CORS headers on all denials / rejections.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

function constantTimeTokenEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a, 'utf8').digest();
  const hb = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(ha, hb);
}

export interface ExtensionOriginsConfig {
  readonly chrome?: string;
  readonly firefox?: string;
  readonly additional?: readonly string[];
}

export const DEFAULT_EXTENSION_ORIGINS: ExtensionOriginsConfig = {
  chrome: 'chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn', // Official MetaMask Chrome ID
  firefox: 'moz-extension://d639b7a4-843b-4c07-b2e1-4bb27b4e9f90', // Example Firefox UUID
};

export interface CheckingListenerConfig {
  /** Port where the public checking listener binds (127.0.0.1 only) */
  readonly listenPort: number;
  /** Internal port of the backend service (Helios or Anvil) */
  readonly internalPort: number;
  /** Authorized UI web application origin (e.g. http://127.0.0.1:5173) */
  readonly uiOrigin: string;
  /** Browser extension origins configuration (Chrome and Firefox differ) */
  readonly extensionOrigins?: ExtensionOriginsConfig;
  /** Optional per-launch secret token required for requests without Origin (§5.15) */
  readonly launchToken?: string;
}

const FORBIDDEN_BROWSER_METHODS = /^(anvil_|evm_|debug_|trace_)/i;
const MAX_BODY_BYTES = 1024 * 1024; // 1 MB limit

export function resolveAllowedOrigins(config: CheckingListenerConfig): Set<string> {
  const origins = new Set<string>();
  if (config.uiOrigin) {
    origins.add(config.uiOrigin);
  }

  const ext = config.extensionOrigins ?? DEFAULT_EXTENSION_ORIGINS;
  if (ext.chrome) {
    origins.add(ext.chrome);
  }
  if (ext.firefox) {
    origins.add(ext.firefox);
  }
  if (ext.additional) {
    for (const add of ext.additional) {
      origins.add(add);
    }
  }

  return origins;
}

/**
 * Starts the checking RPC listener on 127.0.0.1.
 */
export function startCheckingListener(config: CheckingListenerConfig): Promise<http.Server> {
  const allowedOrigins = resolveAllowedOrigins(config);

  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      const addr = server.address() as AddressInfo | null;
      const boundPort = addr ? addr.port : config.listenPort;

      // 1. DNS-Rebinding Guard: Strict Host header check
      const host = req.headers.host || '';
      const validHosts = [`127.0.0.1:${boundPort}`, `localhost:${boundPort}`];
      if (!validHosts.includes(host)) {
        // Denial: MUST NOT include CORS headers
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'FORBIDDEN_HOST_DNS_REBINDING' }));
        return;
      }

      // 2. CSRF Origin Check
      const origin = req.headers.origin;
      if (origin !== undefined && !allowedOrigins.has(origin)) {
        // Denial: MUST NOT include CORS headers
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'FORBIDDEN_ORIGIN_CSRF' }));
        return;
      }

      // 3. CORS Preflight (OPTIONS)
      if (req.method === 'OPTIONS') {
        if (origin !== undefined && allowedOrigins.has(origin)) {
          res.writeHead(204, {
            'Access-Control-Allow-Origin': origin,
            'Access-Control-Allow-Methods': 'POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-ef-token',
            'Access-Control-Max-Age': '86400',
          });
          res.end();
          return;
        }
        // Denied preflight: NO CORS headers
        res.writeHead(403);
        res.end();
        return;
      }

      // 4. Method check
      if (req.method !== 'POST') {
        res.writeHead(405);
        res.end('Method Not Allowed');
        return;
      }

      // 5. Launch Token Check for Orchestrator (requests with no Origin)
      if (origin === undefined && config.launchToken) {
        const givenToken = req.headers['x-ef-token'];
        if (typeof givenToken !== 'string' || !constantTimeTokenEqual(givenToken, config.launchToken)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'FORBIDDEN_MISSING_LAUNCH_TOKEN' }));
          return;
        }
      }

      // 6. Read and buffer JSON-RPC body
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > MAX_BODY_BYTES) {
          res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' });
          res.end(JSON.stringify({ error: 'PAYLOAD_TOO_LARGE' }));
          req.destroy();
          return;
        }
        chunks.push(chunk as Buffer);
      }
      const bodyStr = Buffer.concat(chunks).toString('utf-8');

      let rpcPayload: unknown;
      try {
        rpcPayload = JSON.parse(bodyStr);
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'INVALID_JSON_RPC_PAYLOAD' }));
        return;
      }

      // 7. Method Filter: Rejects anvil_*, evm_*, debug_* from browser origins
      const requests = Array.isArray(rpcPayload) ? rpcPayload : [rpcPayload];
      const hasBlockedMethod = requests.some(
        (r) => typeof r === 'object' && r !== null && 'method' in r && typeof r.method === 'string' && FORBIDDEN_BROWSER_METHODS.test(r.method)
      );

      if (origin !== undefined && hasBlockedMethod) {
        // Blocked method from browser: MUST NOT include CORS headers
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'FORBIDDEN_METHOD_FROM_BROWSER' }));
        return;
      }

      // 8. Proxy request to internal service
      const proxyReq = http.request(
        {
          hostname: '127.0.0.1',
          port: config.internalPort,
          path: '/',
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(bodyStr),
          },
        },
        (proxyRes) => {
          const responseHeaders: Record<string, string> = {
            'Content-Type': proxyRes.headers['content-type'] || 'application/json',
          };

          // Attach CORS header ONLY for valid browser origins on permitted requests
          if (origin !== undefined && allowedOrigins.has(origin)) {
            responseHeaders['Access-Control-Allow-Origin'] = origin;
          }

          res.writeHead(proxyRes.statusCode || 200, responseHeaders);
          proxyRes.pipe(res);
        }
      );

      proxyReq.on('error', (err) => {
        const errorHeaders: Record<string, string> = {
          'Content-Type': 'application/json',
        };
        if (origin !== undefined && allowedOrigins.has(origin)) {
          errorHeaders['Access-Control-Allow-Origin'] = origin;
        }
        res.writeHead(502, errorHeaders);
        res.end(
          JSON.stringify({
            error: 'BAD_GATEWAY_INTERNAL_SERVICE_UNREACHABLE',
            details: err.message,
          })
        );
      });

      proxyReq.write(bodyStr);
      proxyReq.end();
    });

    server.listen(config.listenPort, '127.0.0.1', () => {
      resolve(server);
    });

    server.on('error', (err) => {
      reject(err);
    });
  });
}
