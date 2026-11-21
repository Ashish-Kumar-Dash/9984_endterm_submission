import { afterEach, describe, expect, it } from 'vitest';
import { RpcBackendManager } from '../src/index.ts';

/**
 * When every provider of a role refuses for capacity (rate limit, plan), where may the request go next?
 *
 * b81c523 sent it to any Tier 2 endpoint and returned that answer before the cross-check, so (1) a refused broadcast
 * or receipt lookup reached a read provider, linking the account's reads to its broadcasts, and (2) a read labelled
 * "cross-checked" was one provider's unchecked answer. Now the fallback stays inside the role unless the user sets
 * RPC_ROLE_FALLBACK=cross-role, and a fallback answer is cross-checked like any other.
 */

const managers: RpcBackendManager[] = [];
afterEach(async () => {
  for (const m of managers.splice(0)) await m.stop();
});

type Answer = { status: number; body: (id: unknown) => string };
const ok = (result: string): Answer => ({ status: 200, body: (id) => JSON.stringify({ jsonrpc: '2.0', id, result }) });
const limited: Answer = {
  status: 200,
  body: (id) => JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32005, message: 'rate limit exceeded' } }),
};

/**
 * In-memory providers on distinct hostnames (the role split needs two or more), reached through a stubbed
 * CentralEgress.dispatch: chain id and head answered, every other method by `other`. Each records what it saw.
 */
type FakeNode = { url: string; calls: string[]; other: Answer };
let nextHost = 0;
const node = (other: Answer): FakeNode => ({ url: `https://provider-${++nextHost}.example`, calls: [], other });

function answer(nodes: FakeNode[], url: string, body: string): { status: number; body: string; headers: Record<string, string> } {
  const n = nodes.find((x) => x.url === url);
  if (!n) throw new Error(`no fake provider at ${url}`);
  const parsed = JSON.parse(body);
  const one = (r: any): { status: number; text: string } => {
    n.calls.push(r.method);
    if (r.method === 'eth_chainId' || r.method === 'eth_blockNumber') {
      return { status: 200, text: JSON.stringify({ jsonrpc: '2.0', id: r.id, result: r.method === 'eth_chainId' ? '0xaa36a7' : '0x64' }) };
    }
    return { status: n.other.status, text: n.other.body(r.id) };
  };
  if (Array.isArray(parsed)) {
    const parts = parsed.map(one);
    return { status: 200, body: `[${parts.map((p) => p.text).join(',')}]`, headers: {} };
  }
  const r = one(parsed);
  return { status: r.status, body: r.text, headers: {} };
}

async function manager(opts: {
  read: FakeNode[];
  verify: FakeNode[];
  broadcast: FakeNode[];
  tier2: FakeNode[];
  crossCheck?: boolean;
  roleFallback?: 'ROLE_ONLY' | 'CROSS_ROLE';
}) {
  const all = [...new Set([...opts.read, ...opts.verify, ...opts.broadcast, ...opts.tier2])];
  const urls = (xs: FakeNode[]) => xs.map((x) => x.url);
  const m = new RpcBackendManager({
    tierOrder: [2],
    tier2PublicRpc: { endpoints: urls(opts.tier2), timeoutMs: 1000, crossCheck: opts.crossCheck ?? false },
    roleSplit: { read: urls(opts.read), verify: urls(opts.verify), broadcast: urls(opts.broadcast) },
    ...(opts.roleFallback ? { roleFallback: opts.roleFallback } : {}),
    jitter: { enabled: false },
    decoy: { enabled: false },
  });
  (m as any).centralEgress.dispatch = async (url: string, o: { body?: string }) => answer(all, url, o.body ?? '');
  managers.push(m);
  await m.start();
  for (const n of all) n.calls.length = 0; // only what the request under test caused
  return m;
}

const HASH = `0x${'ab'.repeat(32)}`;
const ACCOUNT = `0x${'11'.repeat(20)}`;
const send = (m: RpcBackendManager, method: string, params: unknown[]) =>
  m.dispatch(JSON.stringify({ jsonrpc: '2.0', id: 9, method, params })).then((r) => ({ status: r.status, body: JSON.parse(r.body) }));

describe('a refused role does not spill into another role (default ROLE_ONLY)', () => {
  it('a rate-limited broadcast never reaches a read or verify provider; the refusal goes back to the caller', async () => {
    const read = node(ok(HASH));
    const verify = node(ok('0x1'));
    const bcast = node(limited);
    const m = await manager({ read: [read], verify: [verify], broadcast: [bcast], tier2: [read, verify, bcast] });

    const r = await send(m, 'eth_sendRawTransaction', ['0x02f8']);

    expect(r.body.error.message).toMatch(/rate limit/);
    expect(read.calls).not.toContain('eth_sendRawTransaction');
    expect(verify.calls).not.toContain('eth_sendRawTransaction');
  });

  it('a Tier 2 endpoint no role uses is a fallback the role may take', async () => {
    const read = node(ok('0x0'));
    const verify = node(ok('0x1'));
    const bcast = node(limited);
    const spare = node(ok(HASH));
    const m = await manager({ read: [read], verify: [verify], broadcast: [bcast], tier2: [read, verify, bcast, spare] });

    const r = await send(m, 'eth_sendRawTransaction', ['0x02f8']);

    expect(r.body.result).toBe(HASH);
    expect(spare.calls).toContain('eth_sendRawTransaction');
    expect(read.calls).not.toContain('eth_sendRawTransaction');
  });
});

describe('RPC_ROLE_FALLBACK=cross-role (the user chose availability over unlinkability)', () => {
  it('a rate-limited broadcast may go to a provider of another role', async () => {
    const read = node(ok(HASH));
    const verify = node(limited);
    const bcast = node(limited);
    const m = await manager({ read: [read], verify: [verify], broadcast: [bcast], tier2: [read, verify, bcast], roleFallback: 'CROSS_ROLE' });

    const r = await send(m, 'eth_sendRawTransaction', ['0x02f8']);

    expect(r.body.result).toBe(HASH);
    expect(read.calls).toContain('eth_sendRawTransaction');
  });

  it('the fallback answer is still cross-checked: a disagreeing witness stops it (was returned unchecked)', async () => {
    const readLimited = node(limited);
    const lyingFallback = node(ok('0x5')); // the verify provider, first in the Tier 2 list
    const bcast = node(limited);
    const witness = node(ok('0x6')); // a Tier 2 endpoint no role uses: the read role's cross-check witness
    const m = await manager({
      read: [readLimited],
      verify: [lyingFallback],
      broadcast: [bcast],
      tier2: [readLimited, lyingFallback, witness],
      crossCheck: true,
      roleFallback: 'CROSS_ROLE',
    });

    const r = await send(m, 'eth_getBalance', [ACCOUNT, '0x10']);

    expect(lyingFallback.calls).toContain('eth_getBalance');
    expect(witness.calls).toContain('eth_getBalance');
    expect(r.status).toBe(503);
    expect(r.body.error.message).toMatch(/disagree/);
  });
});
