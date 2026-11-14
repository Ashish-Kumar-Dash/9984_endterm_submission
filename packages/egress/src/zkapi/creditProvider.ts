import { randomBytes } from 'node:crypto';
import type { Hex, Address } from 'viem';
import { toHex } from 'viem';
import type { ZkApiNote } from './note.ts';
import type { ZkApiNoteStore } from './noteStore.ts';

export type CreditProviderKind = 'NONE' | 'MOCK_ZKAPI' | 'ZKAPI';

export interface CreditSession {
  sessionId: string;
  providerKind: CreditProviderKind;
  authHeader: { name: string; value: string }; // Ephemeral credential in memory only
  endpoint: string;
  budgetWei: bigint;
  spentWei: bigint;
  remainingWei: bigint;
  expiresAt: number;
  closed: boolean;
  associatedNoteCommitment?: Hex;
  associatedNullifier?: Hex;
}

export interface UsageReceipt {
  sessionId: string;
  unitsUsed: bigint;
  totalSpent: bigint;
  remainingBudget: bigint;
  timestamp: number;
  receiptSignature?: string;
}

export class BudgetExceededError extends Error {
  constructor(sessionId: string, requested: bigint, remaining: bigint) {
    super(`Budget exceeded for credit session ${sessionId}: requested ${requested} wei, remaining ${remaining} wei`);
    this.name = 'BudgetExceededError';
  }
}

export class SessionExpiredError extends Error {
  constructor(sessionId: string) {
    super(`Credit session ${sessionId} has expired`);
    this.name = 'SessionExpiredError';
  }
}

export class SessionNotFoundError extends Error {
  constructor(sessionId: string) {
    super(`Credit session ${sessionId} not found`);
    this.name = 'SessionNotFoundError';
  }
}

export class ProviderUnavailableError extends Error {
  constructor(message: string) {
    super(`zkAPI credit provider unavailable: ${message}`);
    this.name = 'ProviderUnavailableError';
  }
}

export interface CreditProvider {
  readonly kind: CreditProviderKind;
  openSession(budgetWei: bigint, endpoint: string): Promise<CreditSession>;
  recordUsage(sessionId: string, unitsUsed: bigint): Promise<{ reconciledRemaining: bigint; receipt: UsageReceipt }>;
  closeSession(sessionId: string): Promise<{ refundWei: bigint; closeReceipt: UsageReceipt }>;
  exit(nullifier: Hex): Promise<{ mode: 'COOPERATIVE' | 'ESCAPE'; txHash?: string }>;
  getActiveSession(sessionId: string): CreditSession | undefined;
  listActiveSessions(): CreditSession[];
}

/**
 * NoneProvider (§5.14, Phase 2):
 * Pass-through implementation when zkAPI is disabled or when running against
 * local models / keyless public RPC tiers. Zero dependencies and zero friction.
 */
export class NoneProvider implements CreditProvider {
  readonly kind: CreditProviderKind = 'NONE';
  private sessions = new Map<string, CreditSession>();

  async openSession(budgetWei: bigint, endpoint: string): Promise<CreditSession> {
    const sessionId = `none_sess_${randomBytes(6).toString('hex')}`;
    const session: CreditSession = {
      sessionId,
      providerKind: 'NONE',
      authHeader: { name: 'Authorization', value: '' },
      endpoint,
      budgetWei,
      spentWei: 0n,
      remainingWei: budgetWei,
      expiresAt: Date.now() + 86400000,
      closed: false,
    };
    this.sessions.set(sessionId, session);
    return { ...session };
  }

  async recordUsage(sessionId: string, unitsUsed: bigint): Promise<{ reconciledRemaining: bigint; receipt: UsageReceipt }> {
    const s = this.sessions.get(sessionId);
    if (!s) throw new SessionNotFoundError(sessionId);
    s.spentWei += unitsUsed;
    s.remainingWei = s.budgetWei > s.spentWei ? s.budgetWei - s.spentWei : 0n;
    return {
      reconciledRemaining: s.remainingWei,
      receipt: {
        sessionId,
        unitsUsed,
        totalSpent: s.spentWei,
        remainingBudget: s.remainingWei,
        timestamp: Date.now(),
      },
    };
  }

  async closeSession(sessionId: string): Promise<{ refundWei: bigint; closeReceipt: UsageReceipt }> {
    const s = this.sessions.get(sessionId);
    if (!s) throw new SessionNotFoundError(sessionId);
    s.closed = true;
    const refund = s.remainingWei;
    s.remainingWei = 0n;
    return {
      refundWei: refund,
      closeReceipt: {
        sessionId,
        unitsUsed: 0n,
        totalSpent: s.spentWei,
        remainingBudget: 0n,
        timestamp: Date.now(),
      },
    };
  }

  async exit(_nullifier: Hex): Promise<{ mode: 'COOPERATIVE' | 'ESCAPE'; txHash?: string }> {
    return { mode: 'COOPERATIVE' };
  }

  getActiveSession(sessionId: string): CreditSession | undefined {
    const s = this.sessions.get(sessionId);
    return s && !s.closed ? { ...s } : undefined;
  }

  listActiveSessions(): CreditSession[] {
    return Array.from(this.sessions.values()).filter((s) => !s.closed).map((s) => ({ ...s }));
  }
}

export interface MockZkApiProviderOptions {
  noteStore: ZkApiNoteStore;
  sessionTtlMs?: number;
  simulateOffline?: boolean;
}

/**
 * MockZkApiProvider (§5.14, Phase 2):
 * In-memory local mock for deterministic tests, CI, and judges' reproduction.
 * Manages spend-capped bearer lease keys in memory only, deducts actual usage,
 * tracks nullifiers to prevent double-spending, and handles server crashes.
 */
export class MockZkApiProvider implements CreditProvider {
  readonly kind: CreditProviderKind = 'MOCK_ZKAPI';
  private readonly noteStore: ZkApiNoteStore;
  private readonly sessionTtlMs: number;
  private isOffline = false;
  private sessions = new Map<string, CreditSession>();
  // Memory-only mapping of ephemeral keys to session IDs (never written to disk or logged)
  private ephemeralKeys = new Map<string, string>();

  constructor(opts: MockZkApiProviderOptions) {
    this.noteStore = opts.noteStore;
    this.sessionTtlMs = opts.sessionTtlMs ?? 3600000; // 1 hour default
    this.isOffline = opts.simulateOffline ?? false;
  }

  setOffline(offline: boolean): void {
    this.isOffline = offline;
  }

  async openSession(budgetWei: bigint, endpoint: string): Promise<CreditSession> {
    if (this.isOffline) {
      throw new ProviderUnavailableError('Mock zkAPI server is offline / unreachable');
    }

    if (budgetWei <= 0n) {
      throw new Error('Requested budget must be strictly greater than 0');
    }

    // 1. Find a funded, unspent note with sufficient balance
    const unspentNotes = this.noteStore.getUnspentNotes();
    const candidateNote = unspentNotes.find((n) => n.amountWei >= budgetWei);
    if (!candidateNote) {
      throw new Error(`Insufficient unspent note balance: requested ${budgetWei} wei, available notes cannot cover`);
    }

    // 2. Generate short-lived ephemeral lease key (held in memory only)
    const ephemeralKey = `zkapi_mock_lease_${randomBytes(16).toString('hex')}`;
    const sessionId = `zkapi_sess_${randomBytes(8).toString('hex')}`;
    const expiresAt = Date.now() + this.sessionTtlMs;

    const session: CreditSession = {
      sessionId,
      providerKind: 'MOCK_ZKAPI',
      authHeader: { name: 'Authorization', value: `Bearer ${ephemeralKey}` },
      endpoint,
      budgetWei,
      spentWei: 0n,
      remainingWei: budgetWei,
      expiresAt,
      closed: false,
      associatedNoteCommitment: candidateNote.commitment,
      associatedNullifier: candidateNote.nullifier ?? undefined,
    };

    this.sessions.set(sessionId, session);
    this.ephemeralKeys.set(sessionId, ephemeralKey);

    return { ...session };
  }

  async recordUsage(sessionId: string, unitsUsed: bigint): Promise<{ reconciledRemaining: bigint; receipt: UsageReceipt }> {
    if (this.isOffline) {
      throw new ProviderUnavailableError('Mock zkAPI server is offline / unreachable');
    }

    const session = this.sessions.get(sessionId);
    if (!session || session.closed) {
      throw new SessionNotFoundError(sessionId);
    }

    if (Date.now() > session.expiresAt) {
      throw new SessionExpiredError(sessionId);
    }

    if (session.spentWei + unitsUsed > session.budgetWei) {
      throw new BudgetExceededError(sessionId, unitsUsed, session.remainingWei);
    }

    session.spentWei += unitsUsed;
    session.remainingWei = session.budgetWei - session.spentWei;

    const receipt: UsageReceipt = {
      sessionId,
      unitsUsed,
      totalSpent: session.spentWei,
      remainingBudget: session.remainingWei,
      timestamp: Date.now(),
      receiptSignature: `mock_receipt_sig_${randomBytes(12).toString('hex')}`,
    };

    return {
      reconciledRemaining: session.remainingWei,
      receipt,
    };
  }

  async closeSession(sessionId: string): Promise<{ refundWei: bigint; closeReceipt: UsageReceipt }> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new SessionNotFoundError(sessionId);
    }

    if (session.closed) {
      return {
        refundWei: 0n,
        closeReceipt: {
          sessionId,
          unitsUsed: 0n,
          totalSpent: session.spentWei,
          remainingBudget: 0n,
          timestamp: Date.now(),
        },
      };
    }

    const refund = session.remainingWei;
    session.closed = true;
    session.remainingWei = 0n;

    // Zero out ephemeral lease key in memory
    this.ephemeralKeys.delete(sessionId);
    session.authHeader.value = '[REVOKED]';

    // If associated with a note in noteStore, mark note status or update balance
    if (session.associatedNullifier) {
      this.noteStore.markNoteSpent(session.associatedNullifier);
    }

    const closeReceipt: UsageReceipt = {
      sessionId,
      unitsUsed: 0n,
      totalSpent: session.spentWei,
      remainingBudget: 0n,
      timestamp: Date.now(),
      receiptSignature: `mock_close_settle_${randomBytes(12).toString('hex')}`,
    };

    return {
      refundWei: refund,
      closeReceipt,
    };
  }

  async exit(nullifier: Hex): Promise<{ mode: 'COOPERATIVE' | 'ESCAPE'; txHash?: string }> {
    if (this.isOffline) {
      // Server is dead / unreachable: fallback to on-chain escape withdrawal
      return { mode: 'ESCAPE' };
    }
    // Server is reachable: cooperative mutual close
    return { mode: 'COOPERATIVE', txHash: `0x${randomBytes(32).toString('hex')}` };
  }

  getActiveSession(sessionId: string): CreditSession | undefined {
    const s = this.sessions.get(sessionId);
    if (!s || s.closed || Date.now() > s.expiresAt) return undefined;
    return { ...s };
  }

  listActiveSessions(): CreditSession[] {
    const now = Date.now();
    return Array.from(this.sessions.values())
      .filter((s) => !s.closed && now <= s.expiresAt)
      .map((s) => ({ ...s }));
  }
}

export interface ZkApiProviderConfig {
  daemonUrl: string; // e.g. "http://127.0.0.1:8080"
  noteStore: ZkApiNoteStore;
  timeoutMs?: number;
}

/**
 * ZkApiProvider (§5.14, Phase 2):
 * Production adapter bridging to local client daemon (zkapi-clientd) or remote gateway.
 */
export class ZkApiProvider implements CreditProvider {
  readonly kind: CreditProviderKind = 'ZKAPI';
  private readonly config: ZkApiProviderConfig;
  private sessions = new Map<string, CreditSession>();

  constructor(config: ZkApiProviderConfig) {
    this.config = {
      timeoutMs: 5000,
      ...config,
    };
  }

  async openSession(budgetWei: bigint, endpoint: string): Promise<CreditSession> {
    try {
      const res = await fetch(`${this.config.daemonUrl}/session/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          budgetWei: budgetWei.toString(),
          targetEndpoint: endpoint,
        }),
        signal: AbortSignal.timeout(this.config.timeoutMs!),
      });

      if (!res.ok) {
        throw new Error(`zkapi-clientd returned HTTP ${res.status}: ${await res.text()}`);
      }

      const data = (await res.json()) as any;
      const session: CreditSession = {
        sessionId: data.sessionId,
        providerKind: 'ZKAPI',
        authHeader: {
          name: data.headerName || 'Authorization',
          value: data.headerValue,
        },
        endpoint,
        budgetWei,
        spentWei: 0n,
        remainingWei: budgetWei,
        expiresAt: data.expiresAt || Date.now() + 3600000,
        closed: false,
        associatedNoteCommitment: data.commitment,
        associatedNullifier: data.nullifier,
      };

      this.sessions.set(session.sessionId, session);
      return { ...session };
    } catch (err: any) {
      throw new ProviderUnavailableError(err.message);
    }
  }

  async recordUsage(sessionId: string, unitsUsed: bigint): Promise<{ reconciledRemaining: bigint; receipt: UsageReceipt }> {
    const session = this.sessions.get(sessionId);
    if (!session || session.closed) {
      throw new SessionNotFoundError(sessionId);
    }

    try {
      const res = await fetch(`${this.config.daemonUrl}/session/usage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId,
          unitsUsed: unitsUsed.toString(),
        }),
        signal: AbortSignal.timeout(this.config.timeoutMs!),
      });

      if (!res.ok) {
        throw new Error(`Usage record rejected: ${await res.text()}`);
      }

      const data = (await res.json()) as any;
      session.spentWei += unitsUsed;
      session.remainingWei = BigInt(data.remainingBudget ?? (session.budgetWei - session.spentWei));

      return {
        reconciledRemaining: session.remainingWei,
        receipt: {
          sessionId,
          unitsUsed,
          totalSpent: session.spentWei,
          remainingBudget: session.remainingWei,
          timestamp: Date.now(),
          receiptSignature: data.signature,
        },
      };
    } catch (err: any) {
      throw new ProviderUnavailableError(err.message);
    }
  }

  async closeSession(sessionId: string): Promise<{ refundWei: bigint; closeReceipt: UsageReceipt }> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new SessionNotFoundError(sessionId);

    try {
      const res = await fetch(`${this.config.daemonUrl}/session/close`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId }),
        signal: AbortSignal.timeout(this.config.timeoutMs!),
      });

      session.closed = true;
      const data = res.ok ? ((await res.json()) as any) : {};
      const refund = BigInt(data.refundWei ?? session.remainingWei);
      session.remainingWei = 0n;

      return {
        refundWei: refund,
        closeReceipt: {
          sessionId,
          unitsUsed: 0n,
          totalSpent: session.spentWei,
          remainingBudget: 0n,
          timestamp: Date.now(),
        },
      };
    } catch (err: any) {
      session.closed = true;
      return {
        refundWei: session.remainingWei,
        closeReceipt: {
          sessionId,
          unitsUsed: 0n,
          totalSpent: session.spentWei,
          remainingBudget: 0n,
          timestamp: Date.now(),
        },
      };
    }
  }

  async exit(nullifier: Hex): Promise<{ mode: 'COOPERATIVE' | 'ESCAPE'; txHash?: string }> {
    try {
      const res = await fetch(`${this.config.daemonUrl}/exit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nullifier }),
        signal: AbortSignal.timeout(this.config.timeoutMs!),
      });

      if (res.ok) {
        const data = (await res.json()) as any;
        return { mode: 'COOPERATIVE', txHash: data.txHash };
      }
    } catch {
      // Fallback
    }
    return { mode: 'ESCAPE' };
  }

  getActiveSession(sessionId: string): CreditSession | undefined {
    const s = this.sessions.get(sessionId);
    return s && !s.closed ? { ...s } : undefined;
  }

  listActiveSessions(): CreditSession[] {
    return Array.from(this.sessions.values()).filter((s) => !s.closed).map((s) => ({ ...s }));
  }
}

