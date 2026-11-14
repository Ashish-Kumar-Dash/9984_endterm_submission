import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import { parseEther, type Hex } from 'viem';
import {
  createNote,
  bindNoteLeafIndex,
  ZkApiNoteStore,
  NoneProvider,
  MockZkApiProvider,
  ZkApiProvider,
  BudgetExceededError,
  SessionExpiredError,
  ProviderUnavailableError,
} from '../src/index.ts';
import { HardenedLLMClient } from '../../wallet-access-layer/src/llm.ts';
import { z } from '../../wallet-access-layer/node_modules/zod/index.js';

describe('zkAPI Phase 2: CreditProvider & Egress Wiring', () => {
  let noteStore: ZkApiNoteStore;

  beforeEach(() => {
    noteStore = new ZkApiNoteStore();
  });

  describe('1. NoneProvider (Keyless / Local Default)', () => {
    it('opens session, records usage, and closes with zero dependencies', async () => {
      const provider = new NoneProvider();
      expect(provider.kind).toBe('NONE');

      const session = await provider.openSession(parseEther('1.0'), 'http://127.0.0.1:8000');
      expect(session.providerKind).toBe('NONE');
      expect(session.budgetWei).toBe(parseEther('1.0'));
      expect(session.closed).toBe(false);

      const usage = await provider.recordUsage(session.sessionId, parseEther('0.1'));
      expect(usage.reconciledRemaining).toBe(parseEther('0.9'));
      expect(usage.receipt.totalSpent).toBe(parseEther('0.1'));

      const closed = await provider.closeSession(session.sessionId);
      expect(closed.refundWei).toBe(parseEther('0.9'));

      expect(provider.getActiveSession(session.sessionId)).toBeUndefined();
    });
  });

  describe('2. MockZkApiProvider (Deterministic In-Memory Lease Manager)', () => {
    it('refuses to open session when no funded unspent notes exist', async () => {
      const provider = new MockZkApiProvider({ noteStore });
      await expect(
        provider.openSession(parseEther('0.1'), 'https://api.openai.com/v1')
      ).rejects.toThrow('Insufficient unspent note balance');
    });

    it('opens session with ephemeral in-memory lease key when funded note is available', async () => {
      // Deposit 0.5 ETH note into store
      const note = bindNoteLeafIndex(createNote(parseEther('0.5')), 0);
      noteStore.addNote(note);

      const provider = new MockZkApiProvider({ noteStore });
      const budget = parseEther('0.1');

      const session = await provider.openSession(budget, 'https://api.openai.com/v1');
      expect(session.providerKind).toBe('MOCK_ZKAPI');
      expect(session.budgetWei).toBe(budget);
      expect(session.remainingWei).toBe(budget);
      expect(session.spentWei).toBe(0n);
      expect(session.authHeader.name).toBe('Authorization');
      expect(session.authHeader.value).toMatch(/^Bearer zkapi_mock_lease_[0-9a-fA-F]{32}$/);
      expect(session.associatedNullifier).toBe(note.nullifier);

      // Verify session is tracked in active sessions
      expect(provider.getActiveSession(session.sessionId)).toBeDefined();
      expect(provider.listActiveSessions()).toHaveLength(1);
    });

    it('records usage, deducts balance, and rejects spend exceeding budget', async () => {
      const note = bindNoteLeafIndex(createNote(parseEther('0.5')), 0);
      noteStore.addNote(note);

      const provider = new MockZkApiProvider({ noteStore });
      const session = await provider.openSession(parseEther('0.1'), 'https://api.openai.com/v1');

      // Valid usage
      const u1 = await provider.recordUsage(session.sessionId, parseEther('0.04'));
      expect(u1.reconciledRemaining).toBe(parseEther('0.06'));
      expect(u1.receipt.totalSpent).toBe(parseEther('0.04'));
      expect(u1.receipt.receiptSignature).toBeDefined();

      const u2 = await provider.recordUsage(session.sessionId, parseEther('0.05'));
      expect(u2.reconciledRemaining).toBe(parseEther('0.01'));

      // Usage that overruns the remaining 0.01 ETH budget must fail
      await expect(
        provider.recordUsage(session.sessionId, parseEther('0.02'))
      ).rejects.toThrow(BudgetExceededError);
    });

    it('closes session, zeroes ephemeral key in memory, and refunds remaining balance', async () => {
      const note = bindNoteLeafIndex(createNote(parseEther('0.5')), 0);
      noteStore.addNote(note);

      const provider = new MockZkApiProvider({ noteStore });
      const session = await provider.openSession(parseEther('0.1'), 'https://api.openai.com/v1');

      await provider.recordUsage(session.sessionId, parseEther('0.03'));

      const closeRes = await provider.closeSession(session.sessionId);
      expect(closeRes.refundWei).toBe(parseEther('0.07'));

      // Ephemeral key zeroed
      expect(provider.getActiveSession(session.sessionId)).toBeUndefined();
      expect(noteStore.getUnspentNotes()).toHaveLength(0); // Note marked spent
    });

    it('handles simulated server outage: fails open/record and falls back to on-chain escape exit', async () => {
      const note = bindNoteLeafIndex(createNote(parseEther('0.5')), 0);
      noteStore.addNote(note);

      const provider = new MockZkApiProvider({ noteStore });
      const session = await provider.openSession(parseEther('0.1'), 'https://api.openai.com/v1');

      // Server crashes / goes offline
      provider.setOffline(true);

      await expect(
        provider.openSession(parseEther('0.1'), 'https://api.openai.com/v1')
      ).rejects.toThrow(ProviderUnavailableError);

      await expect(
        provider.recordUsage(session.sessionId, parseEther('0.01'))
      ).rejects.toThrow(ProviderUnavailableError);

      // Exit falls back to ESCAPE mode
      const exitResult = await provider.exit(note.nullifier!);
      expect(exitResult.mode).toBe('ESCAPE');
    });

    it('refuses usage on expired session', async () => {
      const note = bindNoteLeafIndex(createNote(parseEther('0.5')), 0);
      noteStore.addNote(note);

      // Session TTL of 10ms
      const provider = new MockZkApiProvider({ noteStore, sessionTtlMs: 10 });
      const session = await provider.openSession(parseEther('0.1'), 'https://api.openai.com/v1');

      await new Promise((r) => setTimeout(r, 25));

      await expect(
        provider.recordUsage(session.sessionId, parseEther('0.01'))
      ).rejects.toThrow(SessionExpiredError);
    });
  });

  describe('3. ZkApiProvider (Daemon Bridge)', () => {
    it('throws ProviderUnavailableError when daemon is not reachable', async () => {
      const provider = new ZkApiProvider({
        daemonUrl: 'http://127.0.0.1:19999', // Port with no server
        noteStore,
        timeoutMs: 500,
      });

      await expect(
        provider.openSession(parseEther('0.1'), 'https://api.openai.com/v1')
      ).rejects.toThrow(ProviderUnavailableError);
    });
  });

  describe('4. LLM Runtime Egress Wiring', () => {
    let mockLlmServer: http.Server;
    let mockPort: number;
    let receivedAuthHeader: string | undefined;

    beforeEach(async () => {
      receivedAuthHeader = undefined;
      mockLlmServer = http.createServer((req, res) => {
        receivedAuthHeader = req.headers['authorization'];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ result: 'ok', tokens: 42 }) } }],
          })
        );
      });

      await new Promise<void>((resolve) => {
        mockLlmServer.listen(0, '127.0.0.1', () => {
          mockPort = (mockLlmServer.address() as any).port;
          resolve();
        });
      });
    });

    afterEach(async () => {
      await new Promise<void>((resolve) => mockLlmServer.close(() => resolve()));
    });

    it('injects ephemeral lease key into remote LLM prompt and records usage', async () => {
      const note = bindNoteLeafIndex(createNote(parseEther('0.5')), 0);
      noteStore.addNote(note);

      const creditProvider = new MockZkApiProvider({ noteStore });
      const session = await creditProvider.openSession(parseEther('0.1'), `http://127.0.0.1:${mockPort}`);

      let recordedSessionId: string | undefined;
      let recordedUnits: bigint | undefined;

      const llmClient = new HardenedLLMClient({
        provider: {
          kind: 'remote',
          baseUrl: `http://127.0.0.1:${mockPort}`,
          model: 'test-model',
        },
        approveEgress: () => true,
        creditSession: {
          sessionId: session.sessionId,
          authHeader: session.authHeader,
        },
        onCreditUsage: async (sid, units) => {
          recordedSessionId = sid;
          recordedUnits = units;
          await creditProvider.recordUsage(sid, units);
        },
      });

      const response = await llmClient.complete({
        messages: [{ role: 'user', content: 'hello model' }],
        schema: z.object({ result: z.string(), tokens: z.number() }),
      });

      expect(response.data.result).toBe('ok');
      expect(receivedAuthHeader).toBe(session.authHeader.value);
      expect(recordedSessionId).toBe(session.sessionId);
      expect(recordedUnits).toBeGreaterThan(0n);

      // Verify usage deducted in session
      const active = creditProvider.getActiveSession(session.sessionId);
      expect(active?.spentWei).toBe(recordedUnits);
      expect(active?.remainingWei).toBe(session.budgetWei - recordedUnits!);
    });
  });
});
