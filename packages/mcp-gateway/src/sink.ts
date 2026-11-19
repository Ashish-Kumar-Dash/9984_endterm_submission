import * as crypto from 'node:crypto';
import type { PendingProposal, ProposalSink } from './gateway.ts';

export class QueueFullError extends Error {
  constructor() {
    super('QUEUE_FULL');
  }
}

export interface InMemorySinkOptions {
  /** Most proposals waiting for the user at once. A runaway agent cannot bury the confirmation screen. */
  maxPending?: number;
  /** A proposal nobody confirmed within this time expires and can no longer be confirmed. */
  ttlMs?: number;
  now?: () => number;
}

/**
 * @internal Test-only in-memory sink (runtime `server.ts` uses `OrchestratorProposalSink`).
 * Holds agent proposals until the user decides. The agent side only sees `ProposalSink` (submit, status).
 * `pending`, `markSent` and `reject` are for the user's confirmation surface and are never exposed as MCP tools.
 */
export class InMemoryProposalSink implements ProposalSink {
  private readonly items = new Map<string, PendingProposal>();
  private readonly maxPending: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(opts: InMemorySinkOptions = {}) {
    this.maxPending = opts.maxPending ?? 20;
    this.ttlMs = opts.ttlMs ?? 10 * 60_000;
    this.now = opts.now ?? Date.now;
  }

  private expire(): void {
    const t = this.now();
    for (const p of this.items.values()) if (p.status === 'AWAITING_CONFIRM' && t - p.created_at > this.ttlMs) p.status = 'EXPIRED';
  }

  async submit(proposal: PendingProposal): Promise<{ request_id: string; status: 'AWAITING_CONFIRM' }> {
    this.expire();
    if (this.pending().length >= this.maxPending) throw new QueueFullError();
    // The id is ours, never the caller's, so one proposal cannot overwrite another.
    const request_id = crypto.randomUUID();
    this.items.set(request_id, { ...proposal, request_id, status: 'AWAITING_CONFIRM', created_at: this.now() });
    return { request_id, status: 'AWAITING_CONFIRM' };
  }

  async status(requestId: string): Promise<PendingProposal | null> {
    this.expire();
    const p = this.items.get(requestId);
    return p ? { ...p } : null;
  }

  /** What the user's confirmation screen lists. */
  pending(): PendingProposal[] {
    this.expire();
    return [...this.items.values()].filter((p) => p.status === 'AWAITING_CONFIRM').map((p) => ({ ...p }));
  }

  /** The user approved and the proposal went on to the wallet. Only a waiting proposal can move. */
  markSent(requestId: string): boolean {
    return this.move(requestId, 'SENT_TO_WALLET');
  }

  /** The user declined. */
  reject(requestId: string): boolean {
    return this.move(requestId, 'REJECTED');
  }

  private move(requestId: string, to: PendingProposal['status']): boolean {
    this.expire();
    const p = this.items.get(requestId);
    if (!p || p.status !== 'AWAITING_CONFIRM') return false;
    p.status = to;
    return true;
  }
}

