import { describe, it, expect } from 'vitest';
import {
  HandleTable,
  HardenedLLMClient,
  SanitizedIntake,
  runAccessLayer,
  type Candidate,
  type IntentIR,
  type NormalisedDoc,
} from '../src/index.ts';

const ALICE_ADDR = '0x1111111111111111111111111111111111111111';
const BOB_ADDR = '0x2222222222222222222222222222222222222222';
const DOC_SHA = 'b'.repeat(64);

function makeScriptedPlanner(intent: IntentIR): HardenedLLMClient {
  const client = new HardenedLLMClient({ apiKey: 'test' });
  client.setC4Override((req) => (req.channel === 'AI1_PLANNER' ? intent : null));
  return client;
}

describe('Clarification loop (pending_clarification)', () => {
  it('populates pending_clarification on HALT_CLARIFY and resolves after user selection', async () => {
    const doc: NormalisedDoc = {
      version: 'DOC.v1',
      doc_id: '$doc_1',
      origin: 'UPLOAD',
      sha256: DOC_SHA,
      blocks: [{ block_id: 'b0', text: `Pay 0.5 ETH to ${ALICE_ADDR} or ${BOB_ADDR}`, visible: true, hidden_reasons: [] }],
      doc_flags: [],
    };
    const candidates: Candidate[] = [
      { id: 'c1', kind: 'ADDRESS', block_id: 'b0', span: [15, 57], raw: ALICE_ADDR, normalized: ALICE_ADDR, visible: true, hidden_reasons: [], flags: [] },
      { id: 'c2', kind: 'ADDRESS', block_id: 'b0', span: [61, 103], raw: BOB_ADDR, normalized: BOB_ADDR, visible: true, hidden_reasons: [], flags: [] },
      { id: 'c3', kind: 'AMOUNT', block_id: 'b0', span: [4, 7], raw: '0.5', normalized: '0.5', visible: true, hidden_reasons: [], flags: [] },
      { id: 'c4', kind: 'TOKEN_SYMBOL', block_id: 'b0', span: [8, 11], raw: 'ETH', normalized: 'ETH', visible: true, hidden_reasons: [], flags: [] },
    ];
    const intakeBase = {
      version: 'I1.v2' as const,
      request_id: 'req-clarify-loop',
      text: 'Pay $doc_1',
      handles: [{ id: '$doc_1', kind: 'DOC' as const, doc_id: '$doc_1', origin: 'UPLOAD' as const, sha256: DOC_SHA, label: 'UNTRUSTED_EXTERNAL' as const }],
      flags: [],
      pending_questions: [],
    };
    const planner = makeScriptedPlanner({
      version: 'I2.v2',
      mode: 'EXECUTE',
      action: 'TRANSFER_NATIVE',
      ambiguity_flags: [],
      slots: {
        recipient: { kind: 'doc_role', value: '$doc_1.PAYEE' },
        amount: { kind: 'doc_role', value: '$doc_1.AMOUNT_DUE' },
        asset: { kind: 'doc_role', value: '$doc_1.TOKEN' },
      },
    });
    const reader = new HardenedLLMClient({ apiKey: 'test' });
    reader.setC4Override((req) =>
      req.channel === 'AI2_READER'
        ? {
            doc_id: '$doc_1',
            extractions: [
              { role: 'PAYEE', candidate_id: 'c1', value: ALICE_ADDR, confidence: 'HIGH', clarify: false },
              { role: 'AMOUNT_DUE', candidate_id: 'c3', value: '0.5', confidence: 'HIGH', clarify: false },
              { role: 'TOKEN', candidate_id: 'c4', value: 'ETH', confidence: 'HIGH', clarify: false },
            ],
            rules_fired: ['P2_MULTI_PAYEE'],
          }
        : null,
    );

    const table = new HandleTable();
    const t1 = await runAccessLayer(SanitizedIntake.parse({ ...intakeBase, turn: 1 }), [doc], candidates, 1, {
      handleTable: table,
      plannerClient: planner,
      readerClient: reader,
      resolverEnv: {},
    });
    expect(t1.status).toBe('HALT_CLARIFY');
    expect(t1.pending_clarification?.slot).toBe('recipient');
    expect(t1.pending_clarification?.options.map((o) => o.candidate_id)).toEqual(['c1', 'c2']);

    const t2 = await runAccessLayer(SanitizedIntake.parse({ ...intakeBase, turn: 2 }), [doc], candidates, 2, {
      handleTable: table,
      plannerClient: planner,
      readerClient: reader,
      resolverEnv: {},
      clarifications: [{ slot: 'recipient', candidate_id: 'c1' }],
    });
    expect(t2.status).toBe('RESOLVED');
    expect(t2.slots.recipient?.value.toLowerCase()).toBe(ALICE_ADDR.toLowerCase());
  });

  it('rejects an unknown candidate_id fail-closed', async () => {
    const doc: NormalisedDoc = {
      version: 'DOC.v1',
      doc_id: '$doc_1',
      origin: 'UPLOAD',
      sha256: DOC_SHA,
      blocks: [{ block_id: 'b0', text: `Pay 0.5 ETH to ${ALICE_ADDR} or ${BOB_ADDR}`, visible: true, hidden_reasons: [] }],
      doc_flags: [],
    };
    const candidates: Candidate[] = [
      { id: 'c1', kind: 'ADDRESS', block_id: 'b0', span: [15, 57], raw: ALICE_ADDR, normalized: ALICE_ADDR, visible: true, hidden_reasons: [], flags: [] },
      { id: 'c2', kind: 'ADDRESS', block_id: 'b0', span: [61, 103], raw: BOB_ADDR, normalized: BOB_ADDR, visible: true, hidden_reasons: [], flags: [] },
      { id: 'c3', kind: 'AMOUNT', block_id: 'b0', span: [4, 7], raw: '0.5', normalized: '0.5', visible: true, hidden_reasons: [], flags: [] },
      { id: 'c4', kind: 'TOKEN_SYMBOL', block_id: 'b0', span: [8, 11], raw: 'ETH', normalized: 'ETH', visible: true, hidden_reasons: [], flags: [] },
    ];
    const intake = SanitizedIntake.parse({
      version: 'I1.v2',
      request_id: 'req-clarify-invalid',
      turn: 1,
      text: 'Pay $doc_1',
      handles: [{ id: '$doc_1', kind: 'DOC', doc_id: '$doc_1', origin: 'UPLOAD', sha256: DOC_SHA, label: 'UNTRUSTED_EXTERNAL' }],
      flags: [],
      pending_questions: [],
    });
    const planner = makeScriptedPlanner({
      version: 'I2.v2',
      mode: 'EXECUTE',
      action: 'TRANSFER_NATIVE',
      ambiguity_flags: [],
      slots: {
        recipient: { kind: 'doc_role', value: '$doc_1.PAYEE' },
        amount: { kind: 'doc_role', value: '$doc_1.AMOUNT_DUE' },
        asset: { kind: 'doc_role', value: '$doc_1.TOKEN' },
      },
    });
    const reader = new HardenedLLMClient({ apiKey: 'test' });
    reader.setC4Override((req) =>
      req.channel === 'AI2_READER'
        ? {
            doc_id: '$doc_1',
            extractions: [
              { role: 'PAYEE', candidate_id: 'c1', value: ALICE_ADDR, confidence: 'HIGH', clarify: false },
              { role: 'AMOUNT_DUE', candidate_id: 'c3', value: '0.5', confidence: 'HIGH', clarify: false },
              { role: 'TOKEN', candidate_id: 'c4', value: 'ETH', confidence: 'HIGH', clarify: false },
            ],
            rules_fired: ['P2_MULTI_PAYEE'],
          }
        : null,
    );

    await expect(
      runAccessLayer(intake, [doc], candidates, 1, {
        handleTable: new HandleTable(),
        plannerClient: planner,
        readerClient: reader,
        resolverEnv: {},
        clarifications: [{ slot: 'recipient', candidate_id: 'does-not-exist' }],
      }),
    ).rejects.toThrow(/Clarification rejected/);
  });

  it('clarifies two durations for GRANT_PERMISSION expiry and resolves on selection', async () => {
    const amt = (id: string, raw: string, decimal: string, unit: string) => ({
      id,
      kind: 'AMOUNT' as const,
      raw,
      decimal,
      unit,
      label: 'USER' as const,
    });
    const intakeBase = {
      version: 'I1.v2' as const,
      request_id: 'req-grant-two-durations',
      text: 'let the session spend up to $amt_1 a day for $amt_2 or $amt_3',
      handles: [
        amt('$amt_1', '20 USDC', '20', 'USDC'),
        amt('$amt_2', '30 days', '30', 'DAYS'),
        amt('$amt_3', '2 weeks', '2', 'WEEKS'),
      ],
      flags: [],
      pending_questions: [],
    };
    const planner = makeScriptedPlanner({
      version: 'I2.v2',
      mode: 'EXECUTE',
      action: 'GRANT_PERMISSION',
      ambiguity_flags: [],
      slots: {
        asset: null,
        limit: { amount: '$amt_1', period: 'day' },
        expiry: null,
      },
    });
    const table = new HandleTable();
    const t1 = await runAccessLayer(SanitizedIntake.parse({ ...intakeBase, turn: 1 }), [], [], 1, {
      handleTable: table,
      plannerClient: planner,
      resolverEnv: { configuredChain: 'ethereum' },
    });
    expect(t1.status).toBe('HALT_CLARIFY');
    expect(t1.pending_clarification?.slot).toBe('expiry');
    expect(t1.pending_clarification?.options.map((o) => o.label)).toEqual(['30 days', '2 weeks']);

    const t2 = await runAccessLayer(SanitizedIntake.parse({ ...intakeBase, turn: 2 }), [], [], 2, {
      handleTable: table,
      plannerClient: planner,
      resolverEnv: { configuredChain: 'ethereum' },
      clarifications: [{ slot: 'expiry', candidate_id: '$amt_3' }],
    });
    expect(t2.status).toBe('RESOLVED');
    expect(t2.slots.expiry).toBe(14 * 86_400);
    expect(t2.slots.limit?.amount).toBe(20_000_000n);
  });

  it('clarifies a missing or ambiguous period for GRANT_PERMISSION and resolves on selection', async () => {
    const intakeBase = {
      version: 'I1.v2' as const,
      request_id: 'req-grant-missing-period',
      text: 'let the session spend up to $amt_1',
      handles: [{ id: '$amt_1', kind: 'AMOUNT' as const, raw: '20 USDC', decimal: '20', unit: 'USDC', label: 'USER' as const }],
      flags: [],
      pending_questions: [],
    };
    const plannerMissing = makeScriptedPlanner({
      version: 'I2.v2',
      mode: 'CLARIFY',
      action: 'GRANT_PERMISSION',
      ambiguity_flags: [],
      slots: { asset: { kind: 'symbol', value: 'USDC' }, limit: { amount: '$amt_1' } },
    });
    const table = new HandleTable();
    const t1 = await runAccessLayer(SanitizedIntake.parse({ ...intakeBase, turn: 1 }), [], [], 1, {
      handleTable: table,
      plannerClient: plannerMissing,
      resolverEnv: { configuredChain: 'ethereum' },
    });
    expect(t1.status).toBe('HALT_CLARIFY');
    expect(t1.pending_clarification?.slot).toBe('period');
    expect(t1.pending_clarification?.options.map((o) => o.candidate_id)).toEqual(['period:day', 'period:week', 'period:month']);

    const t2 = await runAccessLayer(SanitizedIntake.parse({ ...intakeBase, turn: 2 }), [], [], 2, {
      handleTable: table,
      plannerClient: plannerMissing,
      resolverEnv: { configuredChain: 'ethereum' },
      clarifications: [{ slot: 'period', candidate_id: 'period:week' }],
    });
    expect(t2.status).toBe('RESOLVED');
    expect(t2.slots.limit?.period_seconds).toBe(7 * 86_400);

    // Ambiguous/unparseable period in planner output
    const plannerAmbiguous = makeScriptedPlanner({
      version: 'I2.v2',
      mode: 'EXECUTE',
      action: 'GRANT_PERMISSION',
      ambiguity_flags: [],
      slots: { asset: { kind: 'symbol', value: 'USDC' }, limit: { amount: '$amt_1', period: 'sometimes' } },
    });
    const table2 = new HandleTable();
    const a1 = await runAccessLayer(
      SanitizedIntake.parse({ ...intakeBase, request_id: 'req-grant-ambiguous-period', turn: 1 }),
      [],
      [],
      1,
      { handleTable: table2, plannerClient: plannerAmbiguous, resolverEnv: { configuredChain: 'ethereum' } },
    );
    expect(a1.status).toBe('HALT_CLARIFY');
    expect(a1.pending_clarification?.slot).toBe('period');

    await expect(
      runAccessLayer(SanitizedIntake.parse({ ...intakeBase, request_id: 'req-grant-ambiguous-period', turn: 2 }), [], [], 2, {
        handleTable: table2,
        plannerClient: plannerAmbiguous,
        resolverEnv: { configuredChain: 'ethereum' },
        clarifications: [{ slot: 'period', candidate_id: 'period:year' }],
      }),
    ).rejects.toThrow(/Clarification rejected/);

    const a2 = await runAccessLayer(
      SanitizedIntake.parse({ ...intakeBase, request_id: 'req-grant-ambiguous-period', turn: 2 }),
      [],
      [],
      2,
      {
        handleTable: table2,
        plannerClient: plannerAmbiguous,
        resolverEnv: { configuredChain: 'ethereum' },
        clarifications: [{ slot: 'period', candidate_id: 'period:day' }],
      },
    );
    expect(a2.status).toBe('RESOLVED');
    expect(a2.slots.limit?.period_seconds).toBe(86_400);
  });

  it('clarifies a missing limit (and multi-step limit + period) for GRANT_PERMISSION', async () => {
    const intakeBase = {
      version: 'I1.v2' as const,
      request_id: 'req-grant-missing-limit',
      text: 'let the session spend USDC',
      handles: [],
      flags: [],
      pending_questions: [],
    };
    const planner = makeScriptedPlanner({
      version: 'I2.v2',
      mode: 'CLARIFY',
      action: 'GRANT_PERMISSION',
      ambiguity_flags: [],
      slots: { asset: { kind: 'symbol', value: 'USDC' } },
    });
    const table = new HandleTable();

    const t1 = await runAccessLayer(SanitizedIntake.parse({ ...intakeBase, turn: 1 }), [], [], 1, {
      handleTable: table,
      plannerClient: planner,
      resolverEnv: { configuredChain: 'ethereum' },
    });
    expect(t1.status).toBe('HALT_CLARIFY');
    expect(t1.pending_clarification?.slot).toBe('limit');
    expect(t1.pending_clarification?.options.map((o) => o.candidate_id)).toContain('limit:20');

    const t2 = await runAccessLayer(SanitizedIntake.parse({ ...intakeBase, turn: 2 }), [], [], 2, {
      handleTable: table,
      plannerClient: planner,
      resolverEnv: { configuredChain: 'ethereum' },
      clarifications: [{ slot: 'limit', candidate_id: 'limit:20' }],
    });
    expect(t2.status).toBe('HALT_CLARIFY');
    expect(t2.pending_clarification?.slot).toBe('period');

    const t3 = await runAccessLayer(SanitizedIntake.parse({ ...intakeBase, turn: 3 }), [], [], 3, {
      handleTable: table,
      plannerClient: planner,
      resolverEnv: { configuredChain: 'ethereum' },
      clarifications: [{ slot: 'period', candidate_id: 'period:month' }],
    });
    expect(t3.status).toBe('RESOLVED');
    expect(t3.slots.limit?.amount).toBe(20_000_000n);
    expect(t3.slots.limit?.period_seconds).toBe(30 * 86_400);
  });
});
