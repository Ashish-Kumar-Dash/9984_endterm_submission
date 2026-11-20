/**
 * Decoys and witnesses after the privacy audit of 2026-11-19, which found that a read node could defeat k=8 decoys:
 * - every decoy came from ACTIVE_SEPOLIA_DECOYS, a list published in this repo (the block refresh never received full
 *   transactions), so dropping the 32 known addresses left the real one;
 * - token balances went out as plain eth_call balanceOf(owner), next to the padded eth_getBalance;
 * - a new cohort per session let batches be intersected;
 * - a receipt lookup's cross-check witness was a read provider, which tied reads to broadcasts.
 */
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ACTIVE_SEPOLIA_DECOYS, ActiveDecoyPool, DecoyPadder, RpcBackendManager, fileCohortStore } from '../src/index.ts';

const PORT = 19661;
const USER = '0x95222290dd7878c71b886995f9b5be3266dd4239';
const TOKEN = '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238';
const SEEDS = new Set(ACTIVE_SEPOLIA_DECOYS.map((a) => a.toLowerCase()));
const addr = (n: number, prefix = 'ab') => `0x${prefix}${n.toString(16).padStart(38, '0')}`;
const RECIPIENT = addr(1, 'cc');

/** A Sepolia-like node that answers batches; each fetched block has 20 txs from fresh senders `sendersFrom + i`. */
class MockNode {
  bodies: any[] = [];
  sendersFrom = 0;
  private server: Server | null = null;
  answer(r: any): unknown {
    switch (r.method) {
      case 'eth_chainId': return '0xaa36a7';
      case 'eth_blockNumber': return '0x100';
      case 'eth_getBlockByNumber':
        return { number: '0x100', transactions: Array.from({ length: 20 }, (_, i) => (r.params?.[1] ? { from: addr(this.sendersFrom + i), to: RECIPIENT } : `0x${'11'.repeat(32)}`)) };
      case 'eth_getBalance': return '0x1';
      case 'eth_call': return `0x${'0'.repeat(63)}5`;
      default: return null;
    }
  }
  async start() {
    this.server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      this.bodies.push(body);
      const one = (r: any) => ({ jsonrpc: '2.0', id: r.id, result: this.answer(r) });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(Array.isArray(body) ? body.map(one) : one(body)));
    });
    await new Promise<void>((r) => this.server!.listen(PORT, '127.0.0.1', () => r()));
  }
  async stop() {
    await new Promise<void>((r) => this.server!.close(() => r()));
  }
  batches(method: string) {
    return this.bodies.filter((b) => Array.isArray(b) && b[0]?.method === method);
  }
}

const node = new MockNode();
const dirs: string[] = [];
beforeAll(() => node.start());
afterAll(async () => {
  await node.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  node.bodies = [];
  node.sendersFrom = 0;
});

const tmpStore = () => {
  const d = mkdtempSync(join(tmpdir(), 'cohorts-'));
  dirs.push(d);
  return join(d, 'cohorts.json');
};
async function manager(store?: string) {
  const m = new RpcBackendManager(
    { tierOrder: [2], tier2PublicRpc: { endpoints: [`http://127.0.0.1:${PORT}`], timeoutMs: 2000, crossCheck: false } },
    store ? { decoyPadder: new DecoyPadder(undefined, { store: fileCohortStore(store) }) } : {}
  );
  await m.start();
  return m;
}
const rpc = (method: string, params: unknown[], id = 7) => JSON.stringify({ jsonrpc: '2.0', id, method, params });
const balanceOf = (owner: string) => `0x70a08231${'0'.repeat(24)}${owner.slice(2)}`;
const named = (batch: any[]) => batch.map((r) => (r.method === 'eth_call' ? `0x${r.params[0].data.slice(34, 74)}` : r.params[0]).toLowerCase());

describe('decoys come from live senders, never the published seed list', () => {
  it('the first padded read fetches a block with full transactions and draws decoys from its senders', async () => {
    const m = await manager();
    try {
      const res = await m.dispatch(rpc('eth_getBalance', [USER, 'latest']));
      expect(JSON.parse(res.body)).toMatchObject({ id: 7, result: '0x1' });
      expect(node.bodies.some((b) => !Array.isArray(b) && b.method === 'eth_getBlockByNumber' && b.params[1] === true)).toBe(true);
      const [batch] = node.batches('eth_getBalance');
      expect(batch).toHaveLength(8);
      const decoys = named(batch).filter((a) => a !== USER);
      expect(decoys).toHaveLength(7);
      for (const d of decoys) {
        expect(SEEDS.has(d), d).toBe(false);
        expect(d).not.toBe(RECIPIENT);
        expect(d.startsWith('0xab')).toBe(true);
      }
    } finally {
      await m.stop();
    }
  });

  it('token balanceOf(owner) is padded with the same cohort, and the answer is the real one', async () => {
    const m = await manager();
    try {
      await m.dispatch(rpc('eth_getBalance', [USER, 'latest']));
      const res = await m.dispatch(rpc('eth_call', [{ to: TOKEN, data: balanceOf(USER) }, 'latest'], 9));
      expect(JSON.parse(res.body)).toMatchObject({ id: 9 });
      const [calls] = node.batches('eth_call');
      expect(calls).toHaveLength(8);
      expect(calls.every((c: any) => c.params[0].to === TOKEN)).toBe(true);
      expect(new Set(named(calls))).toEqual(new Set(named(node.batches('eth_getBalance')[0])));
    } finally {
      await m.stop();
    }
  });
});

describe('one cohort per account, kept', () => {
  it('the same 8 addresses on every read and across account connects (newCircuitSession)', async () => {
    const m = await manager();
    try {
      await m.dispatch(rpc('eth_getBalance', [USER, 'latest']));
      node.sendersFrom = 100; // later blocks bring other senders
      await m.refreshDecoyPool();
      m.newCircuitSession();
      await m.dispatch(rpc('eth_getTransactionCount', [USER, 'pending']));
      const a = new Set(named(node.batches('eth_getBalance')[0]));
      const b = new Set(named(node.batches('eth_getTransactionCount')[0]));
      expect(b).toEqual(a);
    } finally {
      await m.stop();
    }
  });

  it('is stored, and the next run reuses it even though the chain now shows other senders', async () => {
    const store = tmpStore();
    const first = await manager(store);
    await first.dispatch(rpc('eth_getBalance', [USER, 'latest']));
    await first.stop();
    const cohort = new Set(named(node.batches('eth_getBalance')[0]));
    expect(Object.keys(JSON.parse(readFileSync(store, 'utf8')))).toEqual([USER]);

    node.bodies = [];
    node.sendersFrom = 500;
    const second = await manager(store);
    try {
      await second.dispatch(rpc('eth_getBalance', [USER, 'latest']));
      expect(new Set(named(node.batches('eth_getBalance')[0]))).toEqual(cohort);
    } finally {
      await second.stop();
    }
  });
});

describe('DecoyPadder without a block yet', () => {
  it('falls back to seeds but keeps one cohort, does not store it, and replaces it once live senders exist', () => {
    const store = tmpStore();
    const padder = new DecoyPadder(new ActiveDecoyPool(), { store: fileCohortStore(store) });
    const first = padder.getCohort(USER, 8);
    expect(first.every((a) => SEEDS.has(a))).toBe(true);
    expect(padder.getCohort(USER, 8)).toEqual(first); // not re-drawn per read
    expect(() => readFileSync(store, 'utf8')).toThrow(); // a seed cohort is never stored

    padder.getPool().ingestBlock({ transactions: Array.from({ length: 10 }, (_, i) => ({ from: addr(i) })) });
    const live = padder.getCohort(USER, 8);
    expect(live.some((a) => SEEDS.has(a))).toBe(false);
    expect(JSON.parse(readFileSync(store, 'utf8'))[USER]).toEqual(live);
  });

  it('allowance(owner, spender) pads the owner only, and a from that names the owner follows it', () => {
    const padder = new DecoyPadder(new ActiveDecoyPool([]));
    padder.getPool().ingestBlock({ transactions: Array.from({ length: 10 }, (_, i) => ({ from: addr(i) })) });
    const spender = `${'0'.repeat(24)}${'de'.repeat(20)}`;
    const req = { jsonrpc: '2.0', id: 3, method: 'eth_call', params: [{ to: TOKEN, from: USER, data: `0xdd62ed3e${'0'.repeat(24)}${USER.slice(2)}${spender}` }, 'latest'] };
    const { batch } = padder.pad(req, 8);
    for (const r of batch) {
      expect(r.params[0].data.slice(74)).toBe(spender);
      expect(r.params[0].from).toBe(`0x${r.params[0].data.slice(34, 74)}`);
    }
  });
});

describe('cross-check witnesses respect the role split', () => {
  const ROLE = {
    read: ['https://read-a.example', 'https://read-b.example'],
    verify: ['https://verify-a.example'],
    broadcast: ['https://bcast-a.example', 'https://bcast-b.example'],
  };
  const m = new RpcBackendManager({
    tierOrder: [2],
    tier2PublicRpc: { endpoints: [...ROLE.read, ...ROLE.broadcast, 'https://neutral.example'] },
    roleSplit: ROLE,
  });
  const witnesses = (primary: string, role?: string): string[] => (m as any).witnessesFor(primary, role);

  it('a receipt lookup on the broadcast provider is never also sent to a read provider', () => {
    expect(witnesses('https://bcast-a.example', 'broadcast')).toEqual(['https://bcast-b.example', 'https://neutral.example']);
  });
  it('a read is checked by the other read provider, or a provider no role uses', () => {
    expect(witnesses('https://read-a.example', 'read')).toEqual(['https://read-b.example', 'https://neutral.example']);
  });
  it('without the role split nothing changes', () => {
    expect(witnesses('https://read-a.example')).toHaveLength(3);
  });
});
