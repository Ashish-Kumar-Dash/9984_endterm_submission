import { describe, expect, it } from 'vitest';
import type { PendingProposal } from '../src/gateway.ts';
import { InMemoryProposalSink, QueueFullError } from '../src/sink.ts';

const proposal = (over: Partial<PendingProposal> = {}): PendingProposal => ({
  request_id: 'agent-chosen',
  status: 'AWAITING_CONFIRM',
  to: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
  amount: '0.01',
  token: 'ETH',
  chain_id: 31337,
  provenance: 'AGENT_PROPOSED',
  created_at: 0,
  ...over,
});

describe('InMemoryProposalSink', () => {
  it('assigns its own request id and starts as AWAITING_CONFIRM', async () => {
    const sink = new InMemoryProposalSink();
    const a = await sink.submit(proposal());
    const b = await sink.submit(proposal());
    expect(a.request_id).not.toBe('agent-chosen');
    expect(a.request_id).not.toBe(b.request_id);
    expect((await sink.status(a.request_id))?.status).toBe('AWAITING_CONFIRM');
  });

  it('ignores a status the caller tries to set', async () => {
    const sink = new InMemoryProposalSink();
    const { request_id } = await sink.submit(proposal({ status: 'SENT_TO_WALLET' }));
    expect((await sink.status(request_id))?.status).toBe('AWAITING_CONFIRM');
  });

  it('returns null for an unknown id', async () => {
    expect(await new InMemoryProposalSink().status('nope')).toBeNull();
  });

  it('rejects submissions past maxPending, and frees room once one is decided', async () => {
    const sink = new InMemoryProposalSink({ maxPending: 2 });
    const first = await sink.submit(proposal());
    await sink.submit(proposal());
    await expect(sink.submit(proposal())).rejects.toBeInstanceOf(QueueFullError);
    sink.reject(first.request_id);
    await expect(sink.submit(proposal())).resolves.toBeDefined();
  });

  it('expires a proposal after the ttl and cannot be confirmed afterwards', async () => {
    let t = 1000;
    const sink = new InMemoryProposalSink({ ttlMs: 100, now: () => t });
    const { request_id } = await sink.submit(proposal());
    t += 101;
    expect((await sink.status(request_id))?.status).toBe('EXPIRED');
    expect(sink.markSent(request_id)).toBe(false);
    expect(sink.pending()).toHaveLength(0);
  });

  it('only a waiting proposal can be sent or rejected, and only once', async () => {
    const sink = new InMemoryProposalSink();
    const { request_id } = await sink.submit(proposal());
    expect(sink.pending().map((p) => p.request_id)).toEqual([request_id]);
    expect(sink.markSent(request_id)).toBe(true);
    expect(sink.reject(request_id)).toBe(false);
    expect(sink.markSent(request_id)).toBe(false);
    expect((await sink.status(request_id))?.status).toBe('SENT_TO_WALLET');
  });

  it('hands out copies, so a caller cannot edit stored state', async () => {
    const sink = new InMemoryProposalSink();
    const { request_id } = await sink.submit(proposal());
    const seen = await sink.status(request_id);
    seen!.status = 'SENT_TO_WALLET';
    sink.pending()[0]!.status = 'SENT_TO_WALLET';
    expect((await sink.status(request_id))?.status).toBe('AWAITING_CONFIRM');
  });
});

