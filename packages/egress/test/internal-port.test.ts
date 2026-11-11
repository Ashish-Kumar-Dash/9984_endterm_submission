import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  INTERNAL_SECRET_HEADER,
  LAUNCH_TOKEN_HEADER,
  createHeliosRpcProxy,
  newInternalSecret,
  probeInternalPort,
  startCheckingRpcListener,
} from '../src/index.ts';

/** node:http, because fetch refuses to let a caller set Host or Origin. */
function send(port: number, method: string, headers: Record<string, string>, body?: string) {
  return new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path: '/', headers: { ...(body === undefined ? {} : { 'content-length': String(Buffer.byteLength(body)) }), ...headers } }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

const listening = (s: Server) => new Promise<number>((r) => (s.listening ? r((s.address() as AddressInfo).port) : s.once('listening', () => r((s.address() as AddressInfo).port))));
const closeServer = (s: Server) => new Promise((r) => { s.closeAllConnections(); s.close(r); });

const SECRET = newInternalSecret();
const TOKEN = 'a'.repeat(64);
const UI_ORIGIN = 'http://127.0.0.1:5173';
const EXTENSION_ORIGIN = 'chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn';
const CHAIN_ID = '{"jsonrpc":"2.0","id":1,"method":"eth_chainId"}';

let chain: Server; // stands in for the execution RPC behind the proxy
let chainPort: number;
let chainCalls = 0;
let proxy: Server;
let proxyPort: number;

beforeAll(async () => {
  chain = createServer((req, res) => {
    chainCalls++;
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"jsonrpc":"2.0","id":1,"result":"0xaa36a7"}');
    });
  }).listen(0, '127.0.0.1');
  chainPort = await listening(chain);
  proxy = createHeliosRpcProxy({ consensusRpcUrl: '', checkpoint: '0x00', executionRpcUrl: `http://127.0.0.1:${chainPort}/`, listenPort: 0, internalSecret: SECRET });
  proxyPort = await listening(proxy);
});

afterAll(async () => {
  await closeServer(proxy);
  await closeServer(chain);
});

beforeEach(() => {
  chainCalls = 0;
});

describe('internal port (Helios proxy)', () => {
  const good = () => ({ host: `127.0.0.1:${proxyPort}`, 'content-type': 'application/json', [INTERNAL_SECRET_HEADER]: SECRET });

  it('serves the listener: right secret, exact host, no Origin', async () => {
    const res = await send(proxyPort, 'POST', good(), CHAIN_ID);
    expect(res.status).toBe(200);
    expect(res.body).toContain('0xaa36a7');
    expect(chainCalls).toBe(1);
  });

  it.each<[string, (h: Record<string, string>) => Record<string, string>, string?]>([
    ['a local program with no secret', ({ [INTERNAL_SECRET_HEADER]: _, ...h }) => h],
    ['a wrong secret', (h) => ({ ...h, [INTERNAL_SECRET_HEADER]: 'guess' })],
    ['a web page on another site', (h) => ({ ...h, origin: 'https://evil.example' })],
    ['an allowed browser origin (browsers must go through the listener)', (h) => ({ ...h, origin: UI_ORIGIN })],
    ['a browser fetch marker', (h) => ({ ...h, 'sec-fetch-site': 'cross-site' })],
    ['DNS rebinding (attacker host name)', (h) => ({ ...h, host: `attacker.example:${proxyPort}` })],
    ['localhost instead of 127.0.0.1', (h) => ({ ...h, host: `localhost:${proxyPort}` })],
    ['a text/plain simple request (no preflight)', (h) => ({ ...h, 'content-type': 'text/plain' })],
  ])('refuses %s before forwarding', async (_, change) => {
    const res = await send(proxyPort, 'POST', change(good()), CHAIN_ID);
    expect(res.status).toBe(403);
    expect(res.body).toBe('{"error":"forbidden"}');
    expect(chainCalls).toBe(0);
  });

  it('refuses GET even with the secret', async () => {
    expect((await send(proxyPort, 'GET', good())).status).toBe(403);
    expect(chainCalls).toBe(0);
  });

  it('refuses a body over the limit', async () => {
    const big = await send(proxyPort, 'POST', good(), 'x'.repeat(1024 * 1024 + 1)).catch(() => ({ status: 413 }));
    expect(big.status).toBe(413);
    expect(chainCalls).toBe(0);
  });

  it('cannot be started without a secret', () => {
    expect(() => createHeliosRpcProxy({ consensusRpcUrl: '', checkpoint: '0x00', executionRpcUrl: 'http://127.0.0.1:1/', listenPort: 0, internalSecret: '' })).toThrow(/internalSecret/);
  });

  it('makes fresh 256-bit secrets', () => {
    expect(newInternalSecret()).toMatch(/^[0-9a-f]{64}$/);
    expect(newInternalSecret()).not.toBe(newInternalSecret());
  });
});

describe('probeInternalPort', () => {
  it('reports the guarded proxy as closed', async () => {
    expect(await probeInternalPort(`http://127.0.0.1:${proxyPort}/`)).toBe('closed');
  });

  it('reports an unauthenticated node (like Anvil) as open', async () => {
    expect(await probeInternalPort(`http://127.0.0.1:${chainPort}/`)).toBe('open');
  });

  it('reports a port with nothing on it as unreachable', async () => {
    expect(await probeInternalPort('http://127.0.0.1:1/', 500)).toBe('unreachable');
  });
});

describe('egress checking listener', () => {
  let listener: Server;
  let port: number;

  beforeAll(async () => {
    listener = startCheckingRpcListener({
      listenPort: 0,
      internalHeliosRpcUrl: `http://127.0.0.1:${proxyPort}/`,
      uiOrigin: UI_ORIGIN,
      metamaskOrigin: EXTENSION_ORIGIN,
      launchToken: TOKEN,
      internalSecret: SECRET,
      secretsToBlock: [],
      onEgressRecord: () => {},
    });
    port = await listening(listener);
  });

  afterAll(async () => {
    await closeServer(listener);
  });

  const host = () => `127.0.0.1:${port}`;

  it('forwards a UI read through the guarded internal port', async () => {
    const res = await send(port, 'POST', { host: host(), origin: UI_ORIGIN, 'content-type': 'application/json' }, CHAIN_ID);
    expect(res.status).toBe(200);
    expect(res.body).toContain('0xaa36a7');
    expect(chainCalls).toBe(1);
  });

  it('refuses a caller with no Origin and no launch token', async () => {
    const res = await send(port, 'POST', { host: host(), 'content-type': 'application/json' }, '{"jsonrpc":"2.0","id":1,"method":"anvil_setBalance"}');
    expect(res.status).toBe(403);
    expect(chainCalls).toBe(0);
  });

  it('lets the orchestrator (no Origin, launch token) through', async () => {
    const res = await send(port, 'POST', { host: host(), 'content-type': 'application/json', [LAUNCH_TOKEN_HEADER]: TOKEN }, CHAIN_ID);
    expect(res.status).toBe(200);
    expect(chainCalls).toBe(1);
  });
});
