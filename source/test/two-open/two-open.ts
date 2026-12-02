// Two open requests, end to end (bug 12, #66): the real server with `--stub` (no model), on its own Anvil and ports.
// The daily limit is 1 ETH. Prepares two "send 0.6 ETH to Alice", confirms both, and reads Alice's balance on chain.
// Run from the repo root: node test/two-open/two-open.ts [path to server.ts]
// Default server is this checkout's. Ports TWO_OPEN_PORT..+2 (default 18645-18647); ACL_ANVIL picks the anvil binary.
// Exit code 1 if more than the daily limit was sent.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = process.argv[2] ?? fileURLToPath(new URL('../../packages/ui/src/server.ts', import.meta.url));
const ANVIL = Number(process.env.TWO_OPEN_PORT ?? 18645), API = ANVIL + 1, ORIGIN = `http://127.0.0.1:${ANVIL + 2}`;
const ALICE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const E18 = 10n ** 18n;
const dir = mkdtempSync(join(tmpdir(), 'two-open-'));

const rpc = async (method: string, params: unknown[] = []) => {
  const r = await fetch(`http://127.0.0.1:${ANVIL}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  return ((await r.json()) as { result: any }).result;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const anvil = spawn(process.env.ACL_ANVIL ?? 'anvil', ['--hardfork', 'prague', '--port', String(ANVIL), '--silent'], { stdio: 'ignore' });
let up = false;
for (let i = 0; i < 50 && !up; i++) { try { await rpc('eth_chainId'); up = true; } catch { await sleep(200); } }
if (!up) { anvil.kill(); throw new Error(`anvil did not answer on port ${ANVIL}`); }

writeFileSync(join(dir, 'contacts.json'), JSON.stringify({ version: 'CB.v1', chains: { '31337': [{ contact_id: 'alice', label: 'Alice', address: ALICE, provenance: 'ADDRESS_BOOK', added_at: new Date().toISOString() }] } }));
writeFileSync(join(dir, 'settings.json'), JSON.stringify({
  version: 'US.v1', permission: 'CONFIRM_ALL',
  limits: [{ token: 'ETH', symbol: 'ETH', decimals: 18, per_tx: String(E18), daily: String(E18), hard_cap: String(E18), approve_max: String(E18) }],
  privacy: { model: 'LOCAL_ONLY', broadcast: 'DIRECT', transcripts: 'OFF' },
}));
const env = {
  ...process.env, ANVIL_RPC_URL: `http://127.0.0.1:${ANVIL}`,
  ACL_EGRESS_PORT: String(ANVIL), // already taken by our Anvil, so the server starts no gateway
  ACL_API_PORT: String(API), ACL_UI_ORIGIN: ORIGIN,
  ACL_VAULT: join(dir, 'vault.db'), ACL_AUDIT_DB: join(dir, 'audit.db'), ACL_SETTINGS: join(dir, 'settings.json'), ACL_CONTACTS: join(dir, 'contacts.json'),
};
const server = spawn(process.execPath, ['--conditions=acl-test-build', SERVER, 'anvil', '--stub'], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
let out = '';
server.stdout!.on('data', (d) => (out += d));
server.stderr!.on('data', (d) => (out += d));

let bypassed = false;
try {
  let token = '';
  for (let i = 0; i < 300 && !token; i++) { token = /#token=([0-9a-f]{64})/.exec(out)?.[1] ?? ''; await sleep(200); }
  if (!token) throw new Error(`server did not print its token:\n${out}`);

  const api = async (path: string, body: unknown) => {
    const r = await fetch(`http://127.0.0.1:${API}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-ef-token': token }, body: JSON.stringify(body) });
    return { status: r.status, body: (await r.json().catch(() => null)) as any };
  };
  const settle = async (id: string) => {
    for (;;) { const r = await api('/api/poll', { request_id: id, after: 0 }); if (!r.body.running) return r.body.view; await sleep(200); }
  };

  const before = BigInt(await rpc('eth_getBalance', [ALICE, 'latest']));
  const ids: string[] = [];
  const digests = new Map<string, string>();
  for (let i = 0; i < 2; i++) {
    const r = await api('/api/submit', { segments: [{ text: 'send 0.6 ETH to Alice', pasted: false }] });
    if (r.status !== 200) throw new Error(`submit answered ${r.status} ${JSON.stringify(r.body)}`);
    ids.push(r.body.request_id);
    const v = await settle(r.body.request_id);
    if (v?.pending?.digest) digests.set(r.body.request_id, v.pending.digest);
    console.log(`prepared ${i + 1}: ${v?.state} ${v?.verdict?.status}`);
  }
  for (const [i, id] of ids.entries()) {
    const r = await api('/api/confirm', { request_id: id, digest: digests.get(id) });
    const v = r.status === 200 ? await settle(id) : null;
    console.log(`confirm ${i + 1}: http ${r.status} -> ${v?.state ?? JSON.stringify(r.body)}`);
  }
  const sent = BigInt(await rpc('eth_getBalance', [ALICE, 'latest'])) - before;
  bypassed = sent > E18;
  console.log(`Alice received ${Number(sent) / 1e18} ETH (daily limit 1 ETH) -> ${bypassed ? 'LIMIT BYPASSED' : 'within limit'}`);
} finally {
  server.kill();
  anvil.kill();
  await sleep(500);
  rmSync(dir, { recursive: true, force: true });
}
process.exit(bypassed ? 1 : 0);
