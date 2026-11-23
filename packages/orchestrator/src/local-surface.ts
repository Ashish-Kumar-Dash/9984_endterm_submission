/**
 * Local surface hardening (architecture §5.15, v2.1 M4). Owner: H2.
 *
 * Any website open in the user's browser can send requests to 127.0.0.1, and DNS rebinding defeats plain same-origin
 * assumptions. So both listeners here bind 127.0.0.1 only and check every request before doing any work:
 *   - the orchestrator API needs the per-launch token in a header, an allowed Host, and the UI's Origin. It sends no CORS
 *     headers, so a cross-site page can neither send the token nor read a response.
 *   - the RPC listener is the only exposed RPC port, in front of Helios/Anvil on internal ports. It checks Host and Origin
 *     and refuses node-control methods (anvil_*, evm_*, debug_*, ...) from browser origins.
 *
 * TODO(decision): the API is POST-only, because browsers omit Origin on same-origin GETs and §5.15 requires it.
 * TODO(decision): a request to the RPC listener with no Origin must carry the launch token (§5.15 says "absent for the
 * orchestrator"; the token is what proves that). If MetaMask's background sends no Origin, its requests will be refused and
 * this needs revisiting (§18.3 spike).
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export const TOKEN_HEADER = 'x-ef-token';
const MAX_BODY_BYTES = 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 30_000;

/** Node-control methods a browser origin may never call. Compared case-insensitively. */
const BROWSER_BLOCKED = /^(anvil|evm|debug|trace|hardhat|miner|admin|personal|txpool)_/i;

/** A random 256-bit token for one launch. */
export const newLaunchToken = (): string => randomBytes(32).toString('hex');

/** The UI reads the token from the fragment, which the browser never sends to any server. */
export const launchUrl = (port: number, token: string): string => `http://127.0.0.1:${port}/#token=${token}`;

const sha256 = (s: string) => createHash('sha256').update(s).digest();
const tokenMatches = (given: unknown, token: string) => typeof given === 'string' && timingSafeEqual(sha256(given), sha256(token));
const hostAllowed = (host: string | undefined, port: number) => host === `127.0.0.1:${port}` || host === `localhost:${port}`;

function reply(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store', ...headers });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

/**
 * A request handler that cannot reject unhandled. These servers run inside the app, and Node ends the process on an
 * unhandled rejection: a page closed mid-upload, or a handler that throws, must end that one request only.
 */
function guarded(handle: (req: IncomingMessage, res: ServerResponse) => Promise<void>) {
  return (req: IncomingMessage, res: ServerResponse): void => {
    handle(req, res).catch(() => {
      if (res.headersSent || req.socket.destroyed) res.destroy();
      else reply(res, 500, { error: 'internal' });
    });
  };
}

/** The request body, or null if it is over the limit (the response is already sent). */
async function readBody(req: IncomingMessage, res: ServerResponse, limit = MAX_BODY_BYTES): Promise<string | null> {
  const tooLarge = () => {
    res.setHeader('connection', 'close');
    reply(res, 413, { error: 'too_large' });
    req.destroy();
    return null;
  };
  // A declared length over the limit is refused before anything is read.
  if (Number(req.headers['content-length']) > limit) return tooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) return tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export interface Listener {
  port: number;
  address: string;
  close(): Promise<void>;
}

async function listen(server: Server, port: number): Promise<Listener> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const { port: boundPort, address } = server.address() as AddressInfo;
  return {
    port: boundPort,
    address,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((e) => (e ? reject(e) : resolve()));
        server.closeAllConnections();
      }),
  };
}

export interface ApiOptions {
  /** 0 picks a free port. */
  port: number;
  token: string;
  /** Defaults to the API's own origin, http://127.0.0.1:<port>. */
  uiOrigin?: string;
  handler: (path: string, body: string) => Promise<{ status: number; body: unknown }>;
  /** Body limit for one path, in bytes; undefined keeps the 1 MiB default. A larger one is for a route that needs it (uploads). */
  maxBodyBytes?: (path: string) => number | undefined;
}

/** The orchestrator API. Every failure is the same 403, so a probing page learns nothing about which check failed. */
export async function startApiServer(opts: ApiOptions): Promise<Listener> {
  let bound = 0;
  const server = createServer(guarded(async (req, res) => {
    const uiOrigin = opts.uiOrigin ?? `http://127.0.0.1:${bound}`;
    if (req.method !== 'POST') return reply(res, 405, { error: 'method_not_allowed' });
    if (!hostAllowed(req.headers.host, bound) || req.headers.origin !== uiOrigin || !tokenMatches(req.headers[TOKEN_HEADER], opts.token)) return reply(res, 403, { error: 'forbidden' });
    const path = new URL(req.url ?? '/', uiOrigin).pathname;
    const body = await readBody(req, res, opts.maxBodyBytes?.(path) ?? MAX_BODY_BYTES);
    if (body === null) return;
    try {
      const out = await opts.handler(path, body);
      reply(res, out.status, out.body);
    } catch {
      // Details belong in the server's own log, never in a response.
      reply(res, 500, { error: 'internal' });
    }
  }));
  const listener = await listen(server, opts.port);
  bound = listener.port;
  return listener;
}

export interface RpcListenerOptions {
  /** 0 picks a free port. */
  port: number;
  token: string;
  uiOrigin: string;
  /** e.g. chrome-extension://<id>; configurable because the id differs between installs. */
  extensionOrigin?: string;
  /** Internal Helios or Anvil URL. */
  upstream: string;
  /**
   * Extra headers on every forwarded request. An internal port we own (the Helios proxy) refuses requests without
   * `{ [INTERNAL_SECRET_HEADER]: secret }` from @acl/egress, so this listener stays the only way in.
   */
  upstreamHeaders?: Record<string, string>;
}

/** JSON-RPC requests in a body (a single call or a batch), or null if the body is not valid JSON-RPC. */
function rpcMethods(body: string): string[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  const calls = Array.isArray(parsed) ? parsed : [parsed];
  if (calls.length === 0) return null;
  const methods = calls.map((c) => (c && typeof c === 'object' ? (c as { method?: unknown }).method : undefined));
  return methods.every((m) => typeof m === 'string') ? (methods as string[]) : null;
}

/** The checking RPC listener (v2.1 M4). MetaMask's network RPC points here. */
export async function startRpcListener(opts: RpcListenerOptions): Promise<Listener> {
  let bound = 0;
  const allowed = new Set([opts.uiOrigin, ...(opts.extensionOrigin ? [opts.extensionOrigin] : [])]);
  const server = createServer(guarded(async (req, res) => {
    const origin = req.headers.origin;
    const originOk = origin !== undefined && allowed.has(origin);
    const cors: Record<string, string> = originOk ? { 'access-control-allow-origin': origin, vary: 'Origin' } : {};
    if (!hostAllowed(req.headers.host, bound)) return reply(res, 403, { error: 'forbidden' });
    if (origin !== undefined && !originOk) return reply(res, 403, { error: 'forbidden' });
    if (req.method === 'OPTIONS' && originOk) return reply(res, 204, '', { ...cors, 'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'content-type' });
    if (req.method !== 'POST') return reply(res, 405, { error: 'method_not_allowed' });
    if (origin === undefined && !tokenMatches(req.headers[TOKEN_HEADER], opts.token)) return reply(res, 403, { error: 'forbidden' });

    const body = await readBody(req, res);
    if (body === null) return;
    const methods = rpcMethods(body);
    if (!methods) return reply(res, 400, { error: 'invalid_request' }, cors);
    if (origin !== undefined && methods.some((m) => BROWSER_BLOCKED.test(m))) return reply(res, 403, { error: 'forbidden' }, cors);

    try {
      const upstream = await fetch(opts.upstream, { method: 'POST', headers: { ...opts.upstreamHeaders, 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
      reply(res, upstream.status, await upstream.text(), cors);
    } catch {
      reply(res, 502, { error: 'upstream_unavailable' }, cors);
    }
  }));
  const listener = await listen(server, opts.port);
  bound = listener.port;
  return listener;
}
