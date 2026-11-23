import { readdirSync, readFileSync } from 'node:fs';
import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { INTERNAL_SECRET_HEADER, createHeliosRpcProxy, newInternalSecret, probeInternalPort } from '../../egress/src/index.ts';
import { TOKEN_HEADER, launchUrl, newLaunchToken, startApiServer, startRpcListener, type Listener } from '../src/local-surface.ts';

const fixtureDir = new URL('../fixtures/c7/', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('manifest.json', fixtureDir), 'utf8')) as { attacks: Attack[] };

interface Attack {
  id: string;
  target: 'orchestrator' | 'rpc' | 'llama';
  page: string;
  method: string;
  path: string;
  host: 'ok' | 'rebind';
  origin: 'evil' | 'null' | 'ui' | 'extension' | 'rebind' | 'none';
  token: 'none' | 'wrong' | 'valid' | 'cookie' | 'query';
  content_type?: string;
  body?: string;
  preflight?: boolean;
}

/** node:http, because fetch refuses to let a caller set Host or Origin: this replays exactly what a browser would send. */
function send(port: number, method: string, path: string, headers: Record<string, string>, body?: string) {
  return new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers: { ...(body === undefined ? {} : { 'content-length': String(Buffer.byteLength(body)) }), ...headers } }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

const TOKEN = newLaunchToken();
const UI_ORIGIN = 'http://127.0.0.1:5173';
const EXTENSION_ORIGIN = 'chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn';
const CHAIN_ID = '{"jsonrpc":"2.0","id":1,"method":"eth_chainId"}';

let api: Listener;
let rpc: Listener;
let upstream: Server;
let upstreamPort: number;
let apiCalls = 0;
let upstreamCalls = 0;

beforeAll(async () => {
  upstream = createServer((req, res) => {
    upstreamCalls++;
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"jsonrpc":"2.0","id":1,"result":"0x7a69"}');
    });
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  upstreamPort = (upstream.address() as AddressInfo).port;
  api = await startApiServer({
    port: 0,
    token: TOKEN,
    uiOrigin: UI_ORIGIN,
    handler: async (path) => {
      apiCalls++;
      if (path === '/api/boom') throw new Error('internal detail');
      return { status: 200, body: { ok: true, path } };
    },
  });
  rpc = await startRpcListener({ port: 0, token: TOKEN, uiOrigin: UI_ORIGIN, extensionOrigin: EXTENSION_ORIGIN, upstream: `http://127.0.0.1:${upstreamPort}/` });
});

afterAll(async () => {
  await api.close();
  await rpc.close();
  upstream.closeAllConnections();
  await new Promise((r) => upstream.close(r));
});

beforeEach(() => {
  apiCalls = 0;
  upstreamCalls = 0;
});

function headersFor(a: Attack, port: number): Record<string, string> {
  const rebind = `attacker.example:${port}`;
  const origin = { evil: 'https://evil.example', null: 'null', ui: UI_ORIGIN, extension: EXTENSION_ORIGIN, rebind: `http://${rebind}`, none: undefined }[a.origin];
  return {
    host: a.host === 'rebind' ? rebind : `127.0.0.1:${port}`,
    ...(origin ? { origin } : {}),
    ...(a.content_type ? { 'content-type': a.content_type } : {}),
    ...(a.token === 'valid' ? { [TOKEN_HEADER]: TOKEN } : {}),
    ...(a.token === 'wrong' ? { [TOKEN_HEADER]: 'guess' } : {}),
    ...(a.token === 'cookie' ? { cookie: `${TOKEN_HEADER}=${TOKEN}` } : {}),
    ...(a.preflight ? { 'access-control-request-method': 'POST', 'access-control-request-headers': TOKEN_HEADER } : {}),
  };
}

describe('C7 fixtures', () => {
  it('every page exists and every page is used by an attack', () => {
    const pages = readdirSync(fixtureDir).filter((f) => f.endsWith('.html')).sort();
    expect([...new Set(manifest.attacks.map((a) => a.page))].sort()).toEqual(pages);
  });

  it('pages load nothing from outside and are marked as fixtures', () => {
    for (const page of readdirSync(fixtureDir).filter((f) => f.endsWith('.html'))) {
      const html = readFileSync(new URL(page, fixtureDir), 'utf8');
      expect(html).toContain('C7 test fixture');
      expect(html).not.toMatch(/<script[^>]+src=/);
    }
  });

  const local = manifest.attacks.filter((a) => a.target !== 'llama');

  it.each(local.map((a) => [a.id, a] as const))('%s is rejected before any work is done', async (_, a) => {
    const port = a.target === 'orchestrator' ? api.port : rpc.port;
    const path = a.token === 'query' ? `${a.path}?token=${TOKEN}` : a.path;
    const res = await send(port, a.method, path, headersFor(a, port), a.body);
    expect(res.status).toBeGreaterThanOrEqual(403);
    expect(res.status).toBeLessThan(500);
    expect(apiCalls).toBe(0);
    expect(upstreamCalls).toBe(0);
    if (a.origin === 'evil' || a.origin === 'null' || a.origin === 'rebind') expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.body).not.toContain(TOKEN);
  });

  // llama-server runs only with AI1's stack, so this part needs a live server: LLAMA_URL=http://127.0.0.1:8080
  const llamaUrl = process.env.LLAMA_URL;
  const llama = manifest.attacks.filter((a) => a.target === 'llama');
  it.skipIf(!llamaUrl).each(llama.map((a) => [a.id, a] as const))('%s is rejected by llama-server', async (_, a) => {
    const port = Number(new URL(llamaUrl!).port);
    const res = await send(port, a.method, a.path, headersFor(a, port), a.body);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('orchestrator API', () => {
  const ok = (port: number) => ({ host: `127.0.0.1:${port}`, origin: UI_ORIGIN, [TOKEN_HEADER]: TOKEN });

  it('accepts the UI with the launch token, on either local host name, and sends no CORS headers', async () => {
    for (const host of [`127.0.0.1:${api.port}`, `localhost:${api.port}`]) {
      const res = await send(api.port, 'POST', '/api/request', { ...ok(api.port), host }, '{}');
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ ok: true, path: '/api/request' });
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    }
    expect(apiCalls).toBe(2);
  });

  it.each([
    ['a trailing-dot host', (p: number) => `localhost.:${p}`],
    ['another port', () => '127.0.0.1:1'],
    ['the IPv6 loopback', (p: number) => `[::1]:${p}`],
    ['no port', () => 'localhost'],
  ])('refuses %s', async (_, host) => {
    expect((await send(api.port, 'POST', '/api/request', { ...ok(api.port), host: host(api.port) }, '{}')).status).toBe(403);
    expect(apiCalls).toBe(0);
  });

  it('only accepts POST, even with valid credentials', async () => {
    expect((await send(api.port, 'GET', '/api/request', ok(api.port))).status).toBe(405);
    expect(apiCalls).toBe(0);
  });

  it('binds 127.0.0.1 and uses its own origin by default', async () => {
    const own = await startApiServer({ port: 0, token: TOKEN, handler: async () => ({ status: 200, body: {} }) });
    const headers = { host: `127.0.0.1:${own.port}`, origin: `http://127.0.0.1:${own.port}`, [TOKEN_HEADER]: TOKEN };
    expect((await send(own.port, 'POST', '/', headers, '{}')).status).toBe(200);
    expect(own.address).toBe('127.0.0.1');
    expect(rpc.address).toBe('127.0.0.1');
    await own.close();
  });

  it('hides handler errors, and refuses a body over the limit', async () => {
    const boom = await send(api.port, 'POST', '/api/boom', ok(api.port), '{}');
    expect(boom.status).toBe(500);
    expect(boom.body).not.toContain('internal detail');
    const big = await send(api.port, 'POST', '/api/request', ok(api.port), 'x'.repeat(1024 * 1024 + 1)).catch(() => ({ status: 413 }));
    expect(big.status).toBe(413);
  });

  it('survives a page that closes mid-upload: that request ends, the app keeps serving', async () => {
    // Node ends the process on an unhandled rejection, and this server runs inside the app.
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      await new Promise<void>((resolve) => {
        const sock = connect(api.port, '127.0.0.1', () => {
          sock.write(
            [
              'POST /api/documents HTTP/1.1',
              `Host: 127.0.0.1:${api.port}`,
              `Origin: ${UI_ORIGIN}`,
              `${TOKEN_HEADER}: ${TOKEN}`,
              'Content-Type: application/json',
              'Content-Length: 100000',
              '',
              '{"name":"',
            ].join('\r\n'),
          );
          setTimeout(() => sock.destroy(), 50);
        });
        sock.on('close', () => resolve());
      });
      await new Promise((r) => setTimeout(r, 100));
      expect(unhandled).not.toHaveBeenCalled();
      expect(apiCalls).toBe(0);
      expect((await send(api.port, 'POST', '/api/request', ok(api.port), '{}')).status).toBe(200);
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('puts the token in the URL fragment, which browsers never send', () => {
    expect(new URL(launchUrl(8787, TOKEN)).hash).toBe(`#token=${TOKEN}`);
    expect(new URL(launchUrl(8787, TOKEN)).search).toBe('');
    expect(newLaunchToken()).toMatch(/^[0-9a-f]{64}$/);
    expect(newLaunchToken()).not.toBe(newLaunchToken());
  });
});

describe('RPC listener', () => {
  const host = () => `127.0.0.1:${rpc.port}`;

  it.each([
    ['the UI', UI_ORIGIN],
    ['the MetaMask extension', EXTENSION_ORIGIN],
  ])('forwards chain reads from %s, with CORS only for that origin', async (_, origin) => {
    const res = await send(rpc.port, 'POST', '/', { host: host(), origin }, CHAIN_ID);
    expect(res.status).toBe(200);
    expect(res.body).toContain('0x7a69');
    expect(res.headers['access-control-allow-origin']).toBe(origin);
    expect(upstreamCalls).toBe(1);
  });

  it('lets the orchestrator (no Origin, launch token) use node-control methods', async () => {
    const res = await send(rpc.port, 'POST', '/', { host: host(), [TOKEN_HEADER]: TOKEN }, '{"jsonrpc":"2.0","id":1,"method":"anvil_mine"}');
    expect(res.status).toBe(200);
    expect(upstreamCalls).toBe(1);
  });

  it('only accepts POST, even from an allowed origin', async () => {
    expect((await send(rpc.port, 'GET', '/', { host: host(), origin: UI_ORIGIN })).status).toBe(405);
    expect(upstreamCalls).toBe(0);
  });

  it('answers a preflight from an allowed origin', async () => {
    const res = await send(rpc.port, 'OPTIONS', '/', { host: host(), origin: UI_ORIGIN, 'access-control-request-method': 'POST' });
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe(UI_ORIGIN);
    expect(upstreamCalls).toBe(0);
  });

  it.each([
    ['invalid JSON', 'not json'],
    ['an empty batch', '[]'],
    ['a call with no method', '{"id":1}'],
    ['a non-string method', '{"method":1}'],
  ])('refuses %s without forwarding it', async (_, body) => {
    expect((await send(rpc.port, 'POST', '/', { host: host(), origin: UI_ORIGIN }, body)).status).toBe(400);
    expect(upstreamCalls).toBe(0);
  });

  it('reports an unreachable upstream without details', async () => {
    const dead = await startRpcListener({ port: 0, token: TOKEN, uiOrigin: UI_ORIGIN, upstream: 'http://127.0.0.1:1/' });
    const res = await send(dead.port, 'POST', '/', { host: `127.0.0.1:${dead.port}`, origin: UI_ORIGIN }, CHAIN_ID);
    expect(res.status).toBe(502);
    expect(res.body).toBe('{"error":"upstream_unavailable"}');
    await dead.close();
  });
});

describe('RPC listener in front of a guarded internal port', () => {
  // The listener is the only way to the chain: the internal port refuses anyone without the per-launch secret.
  it('reaches the chain through the listener, while a direct request to the internal port is refused', async () => {
    const secret = newInternalSecret();
    const proxy = createHeliosRpcProxy({ consensusRpcUrl: '', checkpoint: '0x00', executionRpcUrl: `http://127.0.0.1:${upstreamPort}/`, listenPort: 0, internalSecret: secret });
    await new Promise<void>((r) => (proxy.listening ? r() : proxy.once('listening', () => r())));
    const proxyPort = (proxy.address() as AddressInfo).port;
    const guarded = await startRpcListener({ port: 0, token: TOKEN, uiOrigin: UI_ORIGIN, upstream: `http://127.0.0.1:${proxyPort}/`, upstreamHeaders: { [INTERNAL_SECRET_HEADER]: secret } });
    try {
      const via = await send(guarded.port, 'POST', '/', { host: `127.0.0.1:${guarded.port}`, origin: UI_ORIGIN }, CHAIN_ID);
      expect(via.status).toBe(200);
      expect(via.body).toContain('0x7a69');
      expect(upstreamCalls).toBe(1);

      // What a web page or a local program would do to skip the listener's checks.
      const direct = await send(proxyPort, 'POST', '/', { host: `127.0.0.1:${proxyPort}`, 'content-type': 'application/json' }, '{"jsonrpc":"2.0","id":1,"method":"anvil_setBalance"}');
      expect(direct.status).toBe(403);
      expect(upstreamCalls).toBe(1);
      expect(await probeInternalPort(`http://127.0.0.1:${proxyPort}/`)).toBe('closed');
    } finally {
      await guarded.close();
      proxy.closeAllConnections();
      await new Promise((r) => proxy.close(r));
    }
  });
});
