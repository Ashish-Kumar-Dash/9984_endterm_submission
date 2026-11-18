import * as crypto from 'node:crypto';
import { SUPPORTED_NETWORKS } from '@acl/config';
import type { PendingProposal, ProposalSink } from './gateway.ts';
import { QueueFullError } from './sink.ts';

/** Minimal shape of `Orchestrator` from `@acl/orchestrator`, kept structural so the gateway stays decoupled. */
export interface ProposalSubmissionLike {
  request_id: string;
  state: string;
  pending?: unknown;
  tx_hash?: string;
}

export interface ProposalOrchestrator {
  submitProposal(p: {
    request_id: string;
    to: string;
    amount: bigint;
    asset: { symbol: string; contractAddress?: string | undefined };
    chain_id: number;
    resolver_flags?: readonly string[] | undefined;
  }): Promise<ProposalSubmissionLike>;
  confirm?(submission: any, signer: any): Promise<ProposalSubmissionLike>;
}

export interface OrchestratorSinkOptions {
  orchestrator: ProposalOrchestrator;
  /** Wraps the pipeline run of each proposal, under the request id it gets (the UI's developer trace). */
  trace?: <T>(request_id: string, run: () => Promise<T>) => Promise<T>;
  maxPending?: number;
  ttlMs?: number;
  now?: () => number;
}

export interface QueuedOrchestratorProposal {
  proposal: PendingProposal;
  submission: ProposalSubmissionLike;
}

function toBaseUnits(amountStr: string, decimals: number): bigint {
  const [whole = '0', frac = ''] = amountStr.trim().split('.');
  if (frac.length > decimals) throw new Error('AMOUNT_PRECISION');
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, '0'));
}

function resolveAsset(token: string, chainId: number): { symbol: string; contractAddress?: string; decimals: number } {
  if (token === 'ETH') return { symbol: 'ETH', decimals: 18 };
  const net = SUPPORTED_NETWORKS[chainId];
  const meta = net ? Object.values(net.registryTokens).find((m) => m.symbol.toUpperCase() === token.toUpperCase()) : undefined;
  if (!meta) throw new Error('UNSUPPORTED_TOKEN');
  return { symbol: meta.symbol, contractAddress: meta.address, decimals: meta.decimals };
}

function mapState(state: string, rejected: boolean, expired: boolean): PendingProposal['status'] {
  if (rejected) return 'REJECTED';
  if (expired && state === 'AWAITING_CONFIRM') return 'EXPIRED';
  if (state === 'AWAITING_CONFIRM') return 'AWAITING_CONFIRM';
  if (state === 'SENT_TO_WALLET' || state === 'POST_VERIFIED') return 'SENT_TO_WALLET';
  return 'DENIED';
}

/**
 * Bridges `ProposalSink` to `Orchestrator.submitProposal()`.
 * Proposals enter the orchestrator as `AGENT_PROPOSED` and stop at `AWAITING_CONFIRM`.
 * Only the user's confirmation surface calls `confirm()` or `reject()`.
 */
export class OrchestratorProposalSink implements ProposalSink {
  private readonly orchestrator: ProposalOrchestrator;
  private readonly trace: <T>(request_id: string, run: () => Promise<T>) => Promise<T>;
  private readonly items = new Map<string, { proposal: PendingProposal; submission: ProposalSubmissionLike; rejected: boolean }>();
  private readonly maxPending: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(opts: OrchestratorSinkOptions) {
    this.orchestrator = opts.orchestrator;
    this.trace = opts.trace ?? ((_id, run) => run());
    this.maxPending = opts.maxPending ?? 20;
    this.ttlMs = opts.ttlMs ?? 10 * 60_000;
    this.now = opts.now ?? Date.now;
  }

  private isExpired(p: PendingProposal): boolean {
    return this.now() - p.created_at > this.ttlMs;
  }

  private expire(): void {
    for (const entry of this.items.values()) {
      if (!entry.rejected && entry.submission.state === 'AWAITING_CONFIRM' && this.isExpired(entry.proposal)) {
        entry.proposal.status = 'EXPIRED';
      }
    }
  }

  async submit(proposal: PendingProposal): Promise<{ request_id: string; status: 'AWAITING_CONFIRM' }> {
    this.expire();
    if (this.pending().length >= this.maxPending) throw new QueueFullError();

    const assetInfo = resolveAsset(proposal.token, proposal.chain_id);
    const amount = toBaseUnits(proposal.amount, assetInfo.decimals);
    const request_id = crypto.randomUUID();

    const submission = await this.trace(request_id, () =>
      this.orchestrator.submitProposal({
        request_id,
        to: proposal.to,
        amount,
        asset: assetInfo.contractAddress ? { symbol: assetInfo.symbol, contractAddress: assetInfo.contractAddress } : { symbol: assetInfo.symbol },
        chain_id: proposal.chain_id,
      }),
    );

    if (submission.state !== 'AWAITING_CONFIRM') {
      throw new Error(`ORCHESTRATOR_${submission.state}`);
    }

    const stored: PendingProposal = {
      ...proposal,
      request_id,
      status: 'AWAITING_CONFIRM',
      provenance: 'AGENT_PROPOSED',
      created_at: this.now(),
    };
    this.items.set(request_id, { proposal: stored, submission, rejected: false });
    return { request_id, status: 'AWAITING_CONFIRM' };
  }

  async status(requestId: string): Promise<PendingProposal | null> {
    this.expire();
    const entry = this.items.get(requestId);
    if (!entry) return null;
    const status = mapState(entry.submission.state, entry.rejected, this.isExpired(entry.proposal));
    return { ...entry.proposal, status };
  }

  /** Pending proposals awaiting user confirmation (for the UI / TUI). */
  pending(): QueuedOrchestratorProposal[] {
    this.expire();
    const out: QueuedOrchestratorProposal[] = [];
    for (const entry of this.items.values()) {
      if (!entry.rejected && entry.submission.state === 'AWAITING_CONFIRM' && !this.isExpired(entry.proposal)) {
        out.push({ proposal: { ...entry.proposal }, submission: entry.submission });
      }
    }
    return out;
  }

  /** User approved the proposal: hand it to `orchestrator.confirm(submission, signer)`. */
  async confirm(requestId: string, signer: unknown): Promise<ProposalSubmissionLike | null> {
    this.expire();
    const entry = this.items.get(requestId);
    if (!entry || entry.rejected || entry.submission.state !== 'AWAITING_CONFIRM' || this.isExpired(entry.proposal)) return null;
    if (!this.orchestrator.confirm) throw new Error('orchestrator.confirm is not available');
    const updated = await this.orchestrator.confirm(entry.submission, signer);
    entry.submission = updated;
    entry.proposal.status = mapState(updated.state, false, false);
    return updated;
  }

  /** User rejected the proposal. */
  reject(requestId: string): boolean {
    this.expire();
    const entry = this.items.get(requestId);
    if (!entry || entry.rejected || entry.submission.state !== 'AWAITING_CONFIRM' || this.isExpired(entry.proposal)) return false;
    entry.rejected = true;
    entry.proposal.status = 'REJECTED';
    return true;
  }
}

