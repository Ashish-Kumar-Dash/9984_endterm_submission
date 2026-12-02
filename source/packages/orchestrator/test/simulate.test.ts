/**
 * Pre-sign simulation (simulate.ts): what a node's `eth_simulateV1` answer becomes for K2 and K3. One test runs on a
 * real Anvil, so the parsing is checked against a node's actual output, not only against canned answers.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { describe, expect, it } from 'vitest';
import { ADDR, type UnsignedPayload } from '@acl/interfaces';
import { createPublicClient, getAddress, http, padHex, parseEther, toEventSelector, type Address } from 'viem';
import { simulatePayload } from '../src/simulate.ts';

const USER = ADDR.user as Address;
const ALICE = ADDR.alice as Address;
const TOKEN = getAddress('0x00000000000000000000000000000000000000c0');
const TRANSFER = toEventSelector('Transfer(address,address,uint256)');
const topic = (a: Address) => padHex(a, { size: 32 });
const word = (n: bigint) => padHex(`0x${n.toString(16)}`, { size: 32 });
const send = (value: string): UnsignedPayload => ({ kind: 'TX', chain_id: 31337, from: USER, calls: [{ to: ALICE, value, data: '0x' }] });

/** A node that answers eth_simulateV1 with `logs` (or a revert) and every balance read with 1000. */
const node = (answer: { status: string; logs?: Array<{ address: string; topics: string[]; data: string }> } | Error) => async ({ method }: { method: string }) => {
  if (method === 'eth_simulateV1') {
    if (answer instanceof Error) throw answer;
    return [{ calls: [answer] }];
  }
  return word(1000n);
};

describe('simulatePayload', () => {
  it('reads an ETH transfer from the node\'s marker log (geth after EIP-7708) as a balance change', async () => {
    const sim = await simulatePayload(node({ status: '0x1', logs: [{ address: '0xfffffffffffffffffffffffffffffffffffffffe', topics: [TRANSFER, topic(USER), topic(ALICE)], data: word(100n) }] }), send('100'));
    expect(sim).toEqual({
      reverted: false,
      events: [],
      state_diff: [
        { account: USER, asset: 'ETH', before: '1000', after: '900', delta: '-100' },
        { account: ALICE, asset: 'ETH', before: '1000', after: '1100', delta: '100' },
      ],
    });
  });

  it('reads an ERC-20 transfer as a token balance change and a Transfer event, and names other events', async () => {
    const sim = await simulatePayload(node({ status: '0x1', logs: [
      { address: TOKEN, topics: [TRANSFER, topic(USER), topic(ALICE)], data: word(5n) },
      { address: TOKEN, topics: [toEventSelector('ApprovalForAll(address,address,bool)'), topic(USER), topic(ALICE)], data: word(1n) },
    ] }), send('0'));
    expect(sim?.state_diff).toContainEqual({ account: USER, asset: TOKEN, before: '1000', after: '995', delta: '-5' });
    expect(sim?.events.map((e) => e.name)).toEqual(['Transfer', 'ApprovalForAll']);
  });

  it('reports a revert as a result', async () => {
    expect(await simulatePayload(node({ status: '0x0' }), send('100'))).toEqual({ reverted: true, state_diff: [], events: [] });
  });

  it('returns null when the node does not offer eth_simulateV1, so verification goes on without it (K2 SKIPPED)', async () => {
    expect(await simulatePayload(node(new Error('the method eth_simulateV1 does not exist')), send('100'))).toBeNull();
    expect(await simulatePayload(node(Object.assign(new Error('rpc error'), { code: -32601 })), send('100'))).toBeNull();
    expect(await simulatePayload(node({ status: '0x1' }), { kind: 'TYPED_DATA', chain_id: 31337, from: USER, typed_data: { types: {}, domain: {}, primaryType: 'X', message: {} } } as unknown as UnsignedPayload)).toBeNull();
  });

  // Audit 2026-11-28: a simulation that was tried and failed returned null, so the request verified as if none had
  // been asked for. Now it fails K2 and K3 like a revert.
  it('a simulation that was tried and failed fails closed, with the reason kept', async () => {
    const timedOut = await simulatePayload(node(new Error('request timed out')), send('100'));
    expect(timedOut).toMatchObject({ reverted: true, state_diff: [], events: [] });
    expect(timedOut?.failed).toMatch(/timed out/);
    const noStatus = await simulatePayload(async ({ method }) => (method === 'eth_simulateV1' ? [{ calls: [{}] }] : word(1000n)), send('100'));
    expect(noStatus).toMatchObject({ reverted: true, failed: expect.stringMatching(/status/) });
    // Balances that cannot be right (the user would end below zero): the answer is wrong, not a pass.
    const negative = await simulatePayload(async ({ method }) => (method === 'eth_simulateV1'
      ? [{ calls: [{ status: '0x1', logs: [{ address: '0xfffffffffffffffffffffffffffffffffffffffe', topics: [TRANSFER, topic(USER), topic(ALICE)], data: word(5000n) }] }] }]
      : word(1000n)), send('5000'));
    expect(negative).toMatchObject({ reverted: true, failed: expect.stringMatching(/do not add up/) });
    // A balance read that throws after the simulation ran.
    const readFails = await simulatePayload(async ({ method }) => {
      if (method === 'eth_simulateV1') return [{ calls: [{ status: '0x1', logs: [{ address: '0xfffffffffffffffffffffffffffffffffffffffe', topics: [TRANSFER, topic(USER), topic(ALICE)], data: word(100n) }] }] }];
      throw new Error('upstream 502');
    }, send('100'));
    expect(readFails).toMatchObject({ reverted: true, failed: expect.stringMatching(/502/) });
  });
});

const hasAnvil = spawnSync('anvil', ['--version']).status === 0;
describe.skipIf(!hasAnvil)('simulatePayload on a real Anvil', () => {
  it('an ETH transfer: the user loses exactly the amount, Alice gains it, nothing else moves', async () => {
    const port = await new Promise<number>((resolve) => {
      const s = createServer().listen(0, '127.0.0.1', () => {
        const { port } = s.address() as { port: number };
        s.close(() => resolve(port));
      });
    });
    const child = spawn('anvil', ['--port', String(port), '--silent', '--hardfork', 'prague'], { stdio: 'ignore' });
    try {
      const client = createPublicClient({ transport: http(`http://127.0.0.1:${port}`) });
      await expect.poll(() => client.getChainId().catch(() => 0), { timeout: 30_000, interval: 200 }).toBe(31337);
      const before = await client.getBalance({ address: USER });
      const sim = await simulatePayload((a) => client.request(a as never), send(parseEther('0.05').toString()));
      expect(sim?.reverted).toBe(false);
      expect(sim?.state_diff).toEqual([
        { account: USER, asset: 'ETH', before: before.toString(), after: (before - parseEther('0.05')).toString(), delta: (-parseEther('0.05')).toString() },
        { account: ALICE, asset: 'ETH', before: expect.any(String), after: expect.any(String), delta: parseEther('0.05').toString() },
      ]);
      // Nothing was sent: the chain is unchanged.
      expect(await client.getBalance({ address: USER })).toBe(before);
    } finally {
      child.kill();
    }
  });
});

