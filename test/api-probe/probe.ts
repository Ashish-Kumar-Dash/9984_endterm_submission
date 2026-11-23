// Probes the local API (local-surface.ts) and the checking RPC gateway the app runs (@acl/egress
// startCheckingRpcListener, as wired in ui/src/ports.ts) with wrong headers, wrong Origins, big bodies and blocked methods.
// Run from the repo root: node test/api-probe/probe.ts   (no model, no chain; an in-process fake upstream)
import { request } from 'node:http';
import { createServer, type Server } from 'node:http';
import { startApiServer, newLaunchToken, TOKEN_HEADER } from '../../packages/orchestrator/src/local-surface.ts';
import { LAUNCH_TOKEN_HEADER, newInternalSecret, startCheckingRpcListener } from '../../packages/egress/src/index.ts';

const token = newLaunchToken();
const seen: string[] = [];
const api = await startApiServer({ port: 0, token, handler: async (p, b) => { seen.push(p); if (p === '/throw') throw new Error('secret detail'); return { status: 200, body: { len: b.length } }; } });
const upstream = createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { seen.push('UP:' + b); res.end('{"jsonrpc":"2.0","id":1,"result":"0x1"}'); }); });
await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
const upPort = (upstream.address() as any).port;
const UI = 'http://127.0.0.1:5173';
const METAMASK = 'chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn';
const LISTED_FIREFOX = 'moz-extension://3f2b6c1e-9a4d-4e8b-b7c2-0d1e2f3a4b5c';
const rpcServer: Server = startCheckingRpcListener({
  listenPort: 0,
  uiOrigin: UI,
  metamaskOrigin: METAMASK,
  walletOrigins: [LISTED_FIREFOX],
  launchToken: token,
  internalSecret: newInternalSecret(),
  secretsToBlock: [],
  onEgressRecord: () => {},
  internalHeliosRpcUrl: `http://127.0.0.1:${upPort}`,
});
await new Promise<void>((r) => (rpcServer.listening ? r() : rpcServer.once('listening', () => r())));
const rpc = { port: (rpcServer.address() as any).port as number, close: () => new Promise<void>((r) => { rpcServer.closeAllConnections(); rpcServer.close(() => r()); }) };
console.warn = () => {}; // the gateway's "add it to ACL_WALLET_ORIGINS" hint; the status codes below are the result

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
const CHAIN_ID = '{"jsonrpc":"2.0","id":1,"method":"eth_chainId"}';
const rpcPost = (headers: Record<string, string>, body: string) => send(R, { path: '/', headers: { host: `127.0.0.1:${R}`, 'content-type': 'application/json', ...headers }, body });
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
  ['rpc ui ok', rpcPost({ origin: UI }, CHAIN_ID), 200],
  ['rpc metamask ok', rpcPost({ origin: METAMASK }, CHAIN_ID), 200],
  ['rpc listed firefox wallet ok', rpcPost({ origin: LISTED_FIREFOX }, CHAIN_ID), 200],
  ['rpc no origin with token', rpcPost({ [LAUNCH_TOKEN_HEADER]: token }, CHAIN_ID), 200],
  ['rpc no origin no token', rpcPost({}, CHAIN_ID), 403],
  ['rpc no origin wrong token', rpcPost({ [LAUNCH_TOKEN_HEADER]: token.toUpperCase() }, CHAIN_ID), 403],
  // Any other extension is refused: it must not use the gateway or pass as the wallet (wallet-route.ts).
  ['rpc unlisted chrome extension', rpcPost({ origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }, CHAIN_ID), 403],
  ['rpc unlisted firefox extension', rpcPost({ origin: 'moz-extension://11111111-2222-3333-4444-555555555555' }, CHAIN_ID), 403],
  ['rpc metamask look-alike', rpcPost({ origin: METAMASK + 'x' }, CHAIN_ID), 403],
  ['rpc OPTIONS unlisted extension', send(R, { method: 'OPTIONS', path: '/', headers: { host: `127.0.0.1:${R}`, origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' } }), 403],
  ['rpc OPTIONS evil', send(R, { method: 'OPTIONS', path: '/', headers: { host: `127.0.0.1:${R}`, origin: 'http://evil.com' } }), 403],
  ['rpc origin null', rpcPost({ origin: 'null' }, CHAIN_ID), 403],
  ['rpc host rebind', send(R, { path: '/', headers: { host: `evil.com:${R}`, origin: UI }, body: CHAIN_ID }), 403],
  ['rpc host trailing dot', send(R, { path: '/', headers: { host: `localhost.:${R}`, origin: UI }, body: CHAIN_ID }), 403],
  ['rpc GET', send(R, { method: 'GET', path: '/', headers: { host: `127.0.0.1:${R}`, origin: UI } }), 405],
  ['rpc 2MiB chunked', send(R, { path: '/', headers: { host: `127.0.0.1:${R}`, origin: UI }, chunks: Array.from({ length: 33 }, () => Buffer.alloc(65536, 120)) }), -1], // 413, then the connection is closed mid-upload
  ['rpc anvil from ui', rpcPost({ origin: UI }, '{"method":"anvil_setBalance"}'), 403],
  ['rpc anvil from metamask', rpcPost({ origin: METAMASK }, '{"method":"anvil_setBalance"}'), 403],
  ['rpc anvil in batch', rpcPost({ origin: UI }, '[{"method":"eth_chainId"},{"method":"ANVIL_mine"}]'), 403],
  ['rpc escaped anvil', rpcPost({ origin: UI }, '{"method":"\u0061nvil_mine"}'), 403], // JSON escape: the gateway checks the parsed name
  ['rpc dup key', rpcPost({ origin: UI }, '{"method":"anvil_mine","method":"eth_chainId"}'), 200], // last key wins here; Anvil refuses duplicate keys
  // Default-deny method allowlist: eth_sendTransaction is Anvil-only for the originless app, eth_sign is not listed.
  ['rpc eth_sendTransaction from ui', rpcPost({ origin: UI }, '{"method":"eth_sendTransaction"}'), 403],
  ['rpc eth_sign from metamask', rpcPost({ origin: METAMASK }, '{"method":"eth_sign"}'), 403],
  ['rpc seed phrase in body', rpcPost({ origin: UI }, JSON.stringify({ method: 'eth_call', params: ['abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'] })), 403],
  ['rpc empty batch', rpcPost({ origin: UI }, '[]'), 403],
];
for (const [name, p, want] of cases) { const r = await p; console.log(`${r.status === want ? 'ok  ' : 'DIFF'} ${name}: got ${r.status} want ${want} ${r.status !== want ? r.body : ''}`); }
console.log('upstream saw:', seen.filter((s) => s.startsWith('UP:')).join(' | '));
await api.close(); await rpc.close(); upstream.close();
