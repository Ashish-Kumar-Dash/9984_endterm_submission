/**
 * [1a]'s "is this a transaction hash?" question and its answer, through the real sanitiser and the orchestrator, as
 * src/server.ts runs them: /api/answer-hash re-submits the same message with the refs [1a] minted in
 * `confirmed_tx_hash_refs`. The planner [3] is a scripted stand-in that records what it was shown.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ANVIL_CONFIG } from '@acl/config';
import { ADDR, type IntentIR } from '@acl/interfaces';
import { AuditLog, Orchestrator, createReal, createRegistry, createStubs, limitsFromNetwork, tokenRegistryFromNetwork, type Settings } from '@acl/orchestrator';
import { Sanitizer, hex32Ref } from '@acl/sanitizer';
import { HardenedLLMClient, type LLMCompletionRequest } from '@acl/wallet-access-layer';

// A real Sepolia transaction hash shape. Not a key of any account in this test.
const TX = '0x2b0982050db742f199986994acdf4e0cc524160eaf4e1aa767bac9ddc743e83b';
// Anvil's public test key 0, the key of ADDR.user: a key of the user's own account must never become a $hash.
const OWN_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function rig(transcripts: 'OFF' | 'ON' = 'OFF') {
  const dir = mkdtempSync(join(tmpdir(), 'hash-question-'));
  dirs.push(dir);
  const seen: string[] = [];
  const planner = new HardenedLLMClient({ apiKey: 'test' });
  planner.setC4Override((req: LLMCompletionRequest<unknown>) => {
    if (req.channel !== 'AI1_PLANNER') return null;
    seen.push(req.messages.map((m) => m.content).join('\n'));
    const hash = /\$hash_\d+/.exec(req.messages.at(-1)?.content ?? '')?.[0];
    return {
      version: 'I2.v2',
      mode: hash ? 'EXPLAIN' : 'CLARIFY',
      action: hash ? 'EXPLAIN_TX' : 'NONE',
      slots: hash ? { subject: { kind: 'handle', value: hash } } : {},
      ambiguity_flags: hash ? [] : ['NO_ACTIONABLE_REQUEST'],
      clarification_question: hash ? null : 'What should I do?',
    } as IntentIR;
  });
  const from = ADDR.user;
  const settings: Settings = {
    from,
    chain_id: 31337,
    limits: limitsFromNetwork(ANVIL_CONFIG),
    path: 'PER_ACTION',
    act_mode: false,
    within_delegation_scope: null,
    registry_tokens: Object.values(ANVIL_CONFIG.registryTokens).map((t) => t.address),
    privacy: { transcripts, broadcast: 'DIRECT' },
  };
  const stubs = createStubs({ chain_id: 31337, addressBook: [], pastCounterparties: [] });
  const real = createReal({
    sanitizer: new Sanitizer({ knownAddresses: [from] }),
    resolverEnv: { addressBook: [], userAddresses: [from], userAddress: from, pastCounterparties: [], tokenRegistry: tokenRegistryFromNetwork(ANVIL_CONFIG) },
    configuredChain: ANVIL_CONFIG.networkId,
    knownContracts: [],
    getTransaction: async () => null,
    plannerClient: planner,
  });
  const config = { sanitizer: 'real', understand: 'real', assertions: 'stub', builder: 'real', verifier: 'stub', postVerify: 'stub' };
  const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'cd'.repeat(32), keepRawText: transcripts === 'ON' });
  const orchestrator = new Orchestrator({ registry: createRegistry(config, stubs, real), log, settings });
  let turn = 0;
  const ask = (text: string, confirmed: string[] = []) =>
    orchestrator.submit({ request_id: crypto.randomUUID(), turn: ++turn, text, segments: [{ text, pasted: false }], ...(confirmed.length ? { confirmed_tx_hash_refs: confirmed } : {}) });
  /** Everything the audit log stored for a request, as the page's trace receives it. */
  const stored = (request_id: string) => JSON.stringify(log.eventsAfter(request_id, 0, 1000));
  return { ask, seen, stored, close: () => log.close() };
}

describe('the transaction-hash question', () => {
  it('asks without the model, then keeps the value as a $hash once the user says yes', async () => {
    const { ask, seen, close } = rig();
    try {
      const text = `explain this transaction ${TX}`;
      const asked = await ask(text);
      expect(asked.state).toBe('CLARIFYING');
      const refs = asked.intake.pending_questions.map((q) => q.ref);
      expect(refs).toEqual([hex32Ref(TX.slice(2))]);
      // The value is redacted to a placeholder, and the question is code's: the model was not called.
      expect(asked.intake.text).not.toContain(TX.slice(2));
      expect(seen).toHaveLength(0);

      // "Yes": the same message again, with the ref [1a] minted.
      const answered = await ask(text, refs);
      expect(answered.intake.pending_questions).toEqual([]);
      expect(answered.intake.handles).toContainEqual(expect.objectContaining({ kind: 'TX_HASH', value: TX }));
      expect(seen).toHaveLength(1);
      expect(seen[0]).toContain('$hash_');
      expect(answered.intent?.action).toBe('EXPLAIN_TX');
      // Explaining is not built: the request stops here, with nothing built or signed.
      expect(answered.state).toBe('EXPLAINED');
      expect(answered.pending).toBeUndefined();
    } finally {
      close();
    }
  });

  it('keeps the value it asked about out of the model, the result and the audit log, even with transcripts on', async () => {
    // What "No" leaves: the server only drops its copy of the message (/api/answer-hash), so whatever this first,
    // unanswered request stored is all that remains. A key unknown to the app takes this same path.
    const { ask, seen, stored, close } = rig('ON');
    try {
      const hex = TX.slice(2);
      const asked = await ask(`what is ${TX}`);
      expect(asked.state).toBe('CLARIFYING');
      expect(seen).toHaveLength(0);
      const { flow: _flow, ...result } = asked;
      expect(JSON.stringify(result).toLowerCase()).not.toContain(hex);
      expect(stored(asked.request_id).toLowerCase()).not.toContain(hex);
      expect(stored(asked.request_id)).toContain('text_hash');

      // Control: with transcripts on, a message [1a] took nothing out of is kept, so the check above is not vacuous.
      const clean = await ask('send 1 USDC please');
      expect(stored(clean.request_id)).toContain('send 1 USDC please');
    } finally {
      close();
    }
  });

  it('still blocks the key of the user\'s own account, even if its ref is passed as confirmed', async () => {
    const { ask, seen, close } = rig();
    try {
      const s = await ask(`explain this transaction ${OWN_KEY}`, [hex32Ref(OWN_KEY.slice(2))]);
      expect(s.state).toBe('BLOCKED_SECRET');
      expect(s.intake.handles).toEqual([]);
      expect(seen).toHaveLength(0);
    } finally {
      close();
    }
  });
});
