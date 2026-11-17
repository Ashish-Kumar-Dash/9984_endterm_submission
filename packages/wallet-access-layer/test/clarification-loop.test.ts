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
});
