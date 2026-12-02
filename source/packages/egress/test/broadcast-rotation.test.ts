import { afterEach, describe, expect, it } from 'vitest';
import { RpcBackendManager } from '../src/index.ts';
import { DEFAULT_ROLE_SPLIT } from '../src/types.ts';
import { MAX_REFUSAL_COOLDOWN_MS, REFUSAL_COOLDOWN_MS, RoleSplitManager } from '../src/roleSplitManager.ts';

/**
 * Each role uses two providers of its pool at a time: the first sends, the second is the cross-check witness. On
 * 2026-11-28 the broadcast pool was tatum + 1rpc only; 1rpc hit its free-plan limit after one transaction, and since
 * it was the only witness for receipt lookups, every receipt lookup failed closed ("cannot cross-check chain state")
 * even though tatum answered. Now a provider that refuses is swapped for the next in its pool, in cyclic order.
 */

const pool = ['https://a.example', 'https://b.example', 'https://c.example', 'https://d.example', 'https://e.example'];
const [A, B, C, D, E] = pool as [string, string, string, string, string];

function rotation(now = { t: 1_000_000 }) {
  const mgr = new RoleSplitManager(
    { read: ['https://read.example'], verify: ['https://verify.example'], broadcast: pool },
    { now: () => now.t }
  );
  return { mgr, now };
}

describe('RoleSplitManager rotation', () => {
  it('uses the first two providers of the pool', () => {
    const { mgr } = rotation();
    expect(mgr.getActivePair('broadcast')).toEqual([A, B]);
    expect(mgr.getActiveEndpoint('broadcast')).toBe(A);
  });

  it('swaps a refused provider for the next one in the pool, in cyclic order', () => {
    const { mgr } = rotation();
    expect(mgr.failover('broadcast', A)).toBe(B);
    expect(mgr.getActivePair('broadcast')).toEqual([B, C]);
    mgr.failover('broadcast', C); // the witness refused
    expect(mgr.getActivePair('broadcast')).toEqual([B, D]);
    mgr.failover('broadcast', B);
    expect(mgr.getActivePair('broadcast')).toEqual([D, E]);
  });

  it('brings a refused provider back only after the others, and only once its cooldown is over', () => {
    const { mgr, now } = rotation();
    mgr.failover('broadcast', A); // [B, C]
    mgr.failover('broadcast', B); // [C, D]
    now.t += REFUSAL_COOLDOWN_MS + 1; // A and B are free again
    mgr.failover('broadcast', C); // next after D in the cycle: E
    expect(mgr.getActivePair('broadcast')).toEqual([D, E]);
    mgr.failover('broadcast', D); // the cycle wraps: A, refused longest ago
    expect(mgr.getActivePair('broadcast')).toEqual([E, A]);
  });

  it('passes over a provider still cooling down while another is free', () => {
    const { mgr, now } = rotation();
    mgr.failover('broadcast', A); // [B, C], A cooling
    now.t += REFUSAL_COOLDOWN_MS + 1;
    mgr.failover('broadcast', B); // [C, D], B cooling
    mgr.failover('broadcast', C); // [D, E], C cooling
    mgr.failover('broadcast', D); // A is free (cooled), B and C are not
    expect(mgr.getActivePair('broadcast')).toEqual([E, A]);
  });

  it('when every other provider is cooling down, uses the one whose cooldown ends first', () => {
    const { mgr, now } = rotation();
    for (const url of [A, B, C]) {
      mgr.failover('broadcast', url);
      now.t += 1000;
    }
    // [D, E]; A, B and C are cooling, A's ends first
    mgr.failover('broadcast', D);
    expect(mgr.getActivePair('broadcast')).toEqual([E, A]);
  });

  it('doubles the cooldown for each refusal in a row while in use, up to the cap, and an answer resets it', () => {
    // A pool of two: the refused provider stays in use (as the witness), so each refusal is a new one.
    const now = { t: 1_000_000 };
    const mgr = new RoleSplitManager({ read: [A, B], verify: [C], broadcast: [D] }, { now: () => now.t });
    const cooling = (url: string) => mgr.usageLog('read').find((u) => u.url === url)!.coolingUntil - now.t;
    mgr.failover('read', A);
    expect(cooling(A)).toBe(REFUSAL_COOLDOWN_MS);
    mgr.failover('read', A);
    expect(cooling(A)).toBe(2 * REFUSAL_COOLDOWN_MS);
    for (let i = 0; i < 10; i++) mgr.failover('read', A);
    expect(cooling(A)).toBe(MAX_REFUSAL_COOLDOWN_MS);
    mgr.noteSuccess(A);
    now.t += MAX_REFUSAL_COOLDOWN_MS + 1;
    mgr.failover('read', A);
    expect(cooling(A)).toBe(REFUSAL_COOLDOWN_MS);
  });

  it('refusals seen after a provider was rotated out are counted but do not lengthen its cooldown', () => {
    const { mgr, now } = rotation();
    const a = () => mgr.usageLog('broadcast').find((u) => u.url === A)!;
    mgr.failover('broadcast', A); // three requests in flight saw the same refusal
    mgr.failover('broadcast', A);
    mgr.failover('broadcast', A);
    expect(a()).toMatchObject({ refusals: 3, consecutiveRefusals: 1 });
    expect(a().coolingUntil - now.t).toBe(REFUSAL_COOLDOWN_MS);
    expect(mgr.getActivePair('broadcast')).toEqual([B, C]);
  });

  it('keeps a usage log per provider', () => {
    const { mgr } = rotation();
    mgr.noteSent(A);
    mgr.noteSent(A);
    mgr.noteSent(B);
    mgr.failover('broadcast', A);
    const log = mgr.usageLog('broadcast');
    expect(log.map((u) => u.url)).toEqual(pool);
    expect(log[0]).toMatchObject({ sent: 2, refusals: 1, consecutiveRefusals: 1 });
    expect(log[1]).toMatchObject({ sent: 1, refusals: 0 });
  });

  it('orderedEndpoints lists the providers in use, then the ones rotation brings in next', () => {
    const { mgr } = rotation();
    mgr.failover('broadcast', A);
    expect(mgr.orderedEndpoints('broadcast')).toEqual([B, C, D, E, A]);
  });

  it('a pool of two swaps primary and witness; a pool of one keeps its provider', () => {
    const mgr = new RoleSplitManager({ read: [A, B], verify: [C], broadcast: [D] });
    mgr.failover('read', A);
    expect(mgr.getActivePair('read')).toEqual([B, A]);
    mgr.failover('verify', C);
    expect(mgr.getActivePair('verify')).toEqual([C]);
  });

  it('the default broadcast pool has five providers, none used by another role', () => {
    expect(DEFAULT_ROLE_SPLIT.broadcast).toHaveLength(5);
    const others = new Set([...DEFAULT_ROLE_SPLIT.read, ...DEFAULT_ROLE_SPLIT.verify].map((u) => new URL(u).hostname));
    for (const u of DEFAULT_ROLE_SPLIT.broadcast) expect(others.has(new URL(u).hostname)).toBe(false);
    expect(new RoleSplitManager(DEFAULT_ROLE_SPLIT).getWarnings()).toEqual([]);
  });
});

// --- Through the manager: the receipt cross-check and the broadcast itself -------------------------------------------

const managers: RpcBackendManager[] = [];
afterEach(async () => {
  for (const m of managers.splice(0)) await m.stop();
});

const HASH = `0x${'ab'.repeat(32)}`;
const RECEIPT = { transactionHash: HASH, blockNumber: '0x10', blockHash: `0x${'cd'.repeat(32)}`, status: '0x1', logs: [], gasUsed: '0x5208' };

type Behaviour = 'ok' | 'limited' | 'zan' | 'down';
type FakeNode = { url: string; calls: string[]; behaviour: Behaviour };
let nextHost = 0;
const node = (behaviour: Behaviour = 'ok'): FakeNode => ({ url: `https://rotation-${++nextHost}.example`, calls: [], behaviour });

function answerFor(n: FakeNode, r: any): { status: number; text: string } {
  n.calls.push(r.method);
  const result = (value: unknown) => ({ status: 200, text: JSON.stringify({ jsonrpc: '2.0', id: r.id, result: value }) });
  if (r.method === 'eth_chainId') return result('0xaa36a7');
  if (r.method === 'eth_blockNumber') return result('0x64');
  if (n.behaviour === 'zan') {
    return { status: 200, text: JSON.stringify({ timestamp: '2026-11-28T00:00:00Z', status: 200, error: 'cu limit exceeded; Request too fast per second. Please visit https://zan.top/ and register to unlock more.', path: '/eth-sepolia' }) };
  }
  if (n.behaviour === 'limited') {
    return { status: 200, text: JSON.stringify({ jsonrpc: '2.0', id: r.id, error: { code: -32001, message: "You've reached the usage limit for your current plan" } }) };
  }
  if (r.method === 'eth_getTransactionReceipt') return result(RECEIPT);
  if (r.method === 'eth_sendRawTransaction') return result(HASH);
  return result('0x0');
}

async function manager(broadcast: FakeNode[]) {
  const read = node();
  const verify = node();
  const all = [read, verify, ...broadcast];
  const m = new RpcBackendManager({
    tierOrder: [2],
    tier2PublicRpc: { endpoints: [read.url, verify.url], timeoutMs: 1000, crossCheck: true },
    roleSplit: { read: [read.url], verify: [verify.url], broadcast: broadcast.map((b) => b.url) },
    jitter: { enabled: false },
    decoy: { enabled: false },
  });
  (m as any).centralEgress.dispatch = async (url: string, o: { body?: string }) => {
    const n = all.find((x) => x.url === url);
    if (!n) throw new Error(`no fake provider at ${url}`);
    if (n.behaviour === 'down') throw new Error('connect ETIMEDOUT');
    const parsed = JSON.parse(o.body ?? '');
    if (Array.isArray(parsed)) {
      const parts = parsed.map((r) => answerFor(n, r).text);
      return { status: 200, body: `[${parts.join(',')}]`, headers: {} };
    }
    const one = answerFor(n, parsed);
    return { status: one.status, body: one.text, headers: {} };
  };
  managers.push(m);
  await m.start();
  for (const n of all) n.calls.length = 0;
  return { m, rsm: (m as any).roleSplitManager as RoleSplitManager };
}

const send = (m: RpcBackendManager, method: string, params: unknown[]) =>
  m.dispatch(JSON.stringify({ jsonrpc: '2.0', id: 9, method, params })).then((r) => ({ status: r.status, body: JSON.parse(r.body) }));

describe('rotation through the manager (a rate-limited witness: provider-refusal.test.ts)', () => {
  it('a witness that times out is rotated out the same way', async () => {
    const [a, b, c] = [node(), node('down'), node()];
    const { m, rsm } = await manager([a, b, c]);

    expect((await send(m, 'eth_getTransactionReceipt', [HASH])).status).toBe(200);
    expect(rsm.getActivePair('broadcast')).toEqual([a.url, c.url]);
  });

  it('a rate-limited sender is swapped out: the broadcast goes to the next provider', async () => {
    const [a, b, c] = [node('limited'), node(), node()];
    const { m, rsm } = await manager([a, b, c]);

    const r = await send(m, 'eth_sendRawTransaction', ['0x02f8']);

    expect(r.body.result).toBe(HASH);
    expect(b.calls).toContain('eth_sendRawTransaction');
    expect(rsm.getActivePair('broadcast')).toEqual([b.url, c.url]);
  });

  it("ZAN's refusal (HTTP 200, a bare string error, no id) moves the broadcast on instead of reaching the wallet", async () => {
    const [a, b, c] = [node('zan'), node(), node()];
    const { m, rsm } = await manager([a, b, c]);

    const r = await send(m, 'eth_sendRawTransaction', ['0x02f8']);

    expect(r.body.result).toBe(HASH);
    expect(rsm.getActivePair('broadcast')).toEqual([b.url, c.url]);
  });

  it('a refused provider is logged once per refusal, not once per place that saw it', async () => {
    const [a, b, c] = [node(), node('limited'), node()];
    const { m, rsm } = await manager([a, b, c]);

    expect((await send(m, 'eth_getTransactionReceipt', [HASH])).status).toBe(200);
    const log = rsm.usageLog('broadcast');
    expect(log.find((u) => u.url === b.url)).toMatchObject({ refusals: 1, consecutiveRefusals: 1 });
    expect(log.find((u) => u.url === a.url)).toMatchObject({ refusals: 0 });
    expect(log.find((u) => u.url === c.url)!.sent).toBeGreaterThan(0);
  });

  it('still fails closed when no provider of the pool can witness', async () => {
    const [a, b] = [node(), node('limited')];
    const { m } = await manager([a, b]);

    const r = await send(m, 'eth_getTransactionReceipt', [HASH]);

    expect(r.status).toBe(503);
    expect(r.body.error.message).toMatch(/cannot cross-check/);
  });
});
