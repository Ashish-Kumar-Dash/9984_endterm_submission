import { describe, expect, it } from 'vitest';
import { AclWalletGateway } from '../src/gateway.ts';
import { InMemoryProposalSink } from '../src/sink.ts';

const ALICE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const VENDOR = '0x3C44CdDdD6a900fa2b585dd299e03d12FA4293BC';

const call = async (g: AclWalletGateway, tool: string, args: Record<string, unknown>) => {
  const r = await (g.server as any)._registeredTools[tool].handler(args);
  return { isError: Boolean(r.isError), body: JSON.parse(r.content[0].text) as Record<string, any> };
};
const propose = (g: AclWalletGateway) => call(g, 'prepare_transfer', { to: VENDOR, amount: '0.05', token: 'ETH', chain_id: 31337 });

describe('gateway with the in-memory sink', () => {
  const make = (maxPending = 20) => {
    const sink = new InMemoryProposalSink({ maxPending });
    const gateway = new AclWalletGateway({ sink, contacts: [{ label: 'Alice', address: ALICE }], configuredChainId: 31337 });
    return { sink, gateway };
  };

  it('queues a proposal for the user and reports AWAITING_CONFIRM', async () => {
    const { sink, gateway } = make();
    const r = await propose(gateway);
    expect(r.isError).toBe(false);
    expect(r.body.status).toBe('AWAITING_CONFIRM');
    const [waiting] = sink.pending();
    expect(waiting?.request_id).toBe(r.body.request_id);
    expect(waiting?.provenance).toBe('AGENT_PROPOSED');
  });

  it('get_request_status follows what the user decided', async () => {
    const { sink, gateway } = make();
    const a = await propose(gateway);
    const b = await propose(gateway);
    sink.markSent(a.body.request_id);
    sink.reject(b.body.request_id);
    expect((await call(gateway, 'get_request_status', { request_id: a.body.request_id })).body.status).toBe('SENT_TO_WALLET');
    expect((await call(gateway, 'get_request_status', { request_id: b.body.request_id })).body.status).toBe('REJECTED');
  });

  it('answers QUEUE_FULL with a fixed message when too many proposals wait', async () => {
    const { gateway } = make(1);
    await propose(gateway);
    const r = await propose(gateway);
    expect(r.isError).toBe(true);
    expect(r.body.status).toBe('QUEUE_FULL');
    expect(JSON.stringify(r.body)).not.toContain(VENDOR);
  });

  it('a blocked proposal never reaches the queue', async () => {
    const { sink, gateway } = make();
    const r = await call(gateway, 'prepare_transfer', { to: VENDOR, amount: '500', token: 'ETH', chain_id: 31337 });
    expect(r.isError).toBe(true);
    expect(sink.pending()).toHaveLength(0);
  });

  it('exposes no tool that can confirm, reject or send', () => {
    const { gateway } = make();
    const tools = Object.keys((gateway.server as any)._registeredTools);
    expect(tools.sort()).toEqual(['explain_tx', 'get_request_status', 'list_capabilities', 'prepare_transfer']);
  });
});

