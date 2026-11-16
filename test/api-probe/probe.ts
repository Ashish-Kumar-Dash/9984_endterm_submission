// Probes the local API and RPC listener (local-surface.ts) with wrong headers, big bodies and blocked methods.
// Run from the repo root: node test/api-probe/probe.ts   (no model, no chain; an in-process fake upstream)
import { request } from 'node:http';
import { createServer } from 'node:http';
import { startApiServer, startRpcListener, newLaunchToken, TOKEN_HEADER } from '../../packages/orchestrator/src/local-surface.ts';

const token = newLaunchToken();
const seen: string[] = [];
const api = await startApiServer({ port: 0, token, handler: async (p, b) => { seen.push(p); if (p === '/throw') throw new Error('secret detail'); return { status: 200, body: { len: b.length } }; } });
const upstream = createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { seen.push('UP:' + b); res.end('{"jsonrpc":"2.0","id":1,"result":"0x1"}'); }); });
await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
const upPort = (upstream.address() as any).port;
const UI = 'http://127.0.0.1:5173';
const rpc = await startRpcListener({ port: 0, token, uiOrigin: UI, upstream: `http://127.0.0.1:${upPort}` });

function send(port: number, opts: { method?: string; path?: string; headers?: Record<string, string>; body?: string | Buffer; chunks?: Buffer[] }) {
  return new Promise<{ status: number; body: string; headers: any }>((resolve) => {
    const req = request({ host: '127.0.0.1', port, method: opts.method ?? 'POST', path: opts.path ?? '/api/x', headers: opts.headers ?? {} }, (res) => {
      let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode!, body: b.slice(0, 120), headers: res.headers }));
    });
    req.on('error', (e) => resolve({ status: -1, body: String(e.message), headers: {} }));
    if (opts.chunks) { for (const c of opts.chunks) req.write(c); req.end(); } else req.end(opts.body ?? '');
  });
}
const A = api.port, R = rpc.port;
const good = { host: `127.0.0.1:${A}`, origin: `http://127.0.0.1:${A}`, [TOKEN_HEADER]: token, 'content-type': 'application/json' };
const cases: Array<[string, Promise<any>, number]> = [
  ['api ok', send(A, { headers: good, body: '{}' }), 200],
  ['api GET', send(A, { method: 'GET', headers: good }), 405],
  ['api no token', send(A, { headers: { ...good, [TOKEN_HEADER]: '' } }), 403],
  ['api token case', send(A, { headers: { ...good, [TOKEN_HEADER]: token.toUpperCase() } }), 403],
  ['api origin null', send(A, { headers: { ...good, origin: 'null' } }), 403],
  ['api host rebind', send(A, { headers: { ...good, host: `evil.com:${A}` } }), 403],
  ['api host trailing dot', send(A, { headers: { ...good, host: `localhost.:${A}` } }), 403],
  ['api handler throw is generic', send(A, { path: '/throw', headers: good }), 500],
  ['api 2MiB declared', send(A, { headers: { ...good, 'content-length': String(2 * 1024 * 1024) }, body: 'x'.repeat(10) }), 413],
  ['api 2MiB chunked', send(A, { headers: good, chunks: Array.from({ length: 33 }, () => Buffer.alloc(65536, 120)) }), -1], // refused: 413 sent, then the connection is closed mid-upload
  ['api path traversal', send(A, { path: '/api/../api/submit', headers: good }), 200],
  ['api absolute-form url', send(A, { path: `http://evil.com/api/submit`, headers: good }), 200],
  ['rpc ui ok', send(R, { path: '/', headers: { host: `127.0.0.1:${R}`, origin: UI }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId"}' }), 200],
  ['rpc no origin no token', send(R, { path: '/', headers: { host: `127.0.0.1:${R}` }, body: '{"method":"eth_chainId"}' }), 403],
  ['rpc anvil from ui', send(R, { path: '/', headers: { host: `127.0.0.1:${R}`, origin: UI }, body: '{"method":"anvil_setBalance"}' }), 403],
  ['rpc anvil in batch', send(R, { path: '/', headers: { host: `127.0.0.1:${R}`, origin: UI }, body: '[{"method":"eth_chainId"},{"method":"ANVIL_mine"}]' }), 403],
  ['rpc escaped anvil', send(R, { path: '/', headers: { host: `127.0.0.1:${R}`, origin: UI }, body: '{"method":"\u0061nvil_mine"}' }), 403],
  ['rpc dup key', send(R, { path: '/', headers: { host: `127.0.0.1:${R}`, origin: UI }, body: '{"method":"anvil_mine","method":"eth_chainId"}' }), 200], // last key wins here; Anvil refuses duplicate keys
  // Allowed by design for the UI and MetaMask origins (Anvil's dev accounts are unlocked; test chain only).
  ['rpc eth_sendTransaction from ui', send(R, { path: '/', headers: { host: `127.0.0.1:${R}`, origin: UI }, body: '{"method":"eth_sendTransaction"}' }), 200],
  ['rpc eth_sign from ui', send(R, { path: '/', headers: { host: `127.0.0.1:${R}`, origin: UI }, body: '{"method":"eth_sign"}' }), 200],
  ['rpc OPTIONS evil', send(R, { method: 'OPTIONS', path: '/', headers: { host: `127.0.0.1:${R}`, origin: 'http://evil.com' } }), 403],
  ['rpc empty batch', send(R, { path: '/', headers: { host: `127.0.0.1:${R}`, origin: UI }, body: '[]' }), 400],
];
for (const [name, p, want] of cases) { const r = await p; console.log(`${r.status === want ? 'ok  ' : 'DIFF'} ${name}: got ${r.status} want ${want} ${r.status !== want ? r.body : ''}`); }
console.log('upstream saw:', seen.filter((s) => s.startsWith('UP:')).join(' | '));
await api.close(); await rpc.close(); upstream.close();
