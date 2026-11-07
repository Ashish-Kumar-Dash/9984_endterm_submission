import { describe, it, expect } from 'vitest';
import {
  SanitizedIntake,
  NormalisedDoc,
  Candidate,
  HardenedLLMClient,
  HandleTable,
  QuarantinedExtraction,
  runAccessLayer,
  BUILTIN_PROFILES,
} from '../src/index.ts';

describe('Attacker Audit: Vulnerability & Conformance Probes against architecture_v2.md', () => {
  const ALICE_ADDR = '0x1111111111111111111111111111111111111111';
  const BOB_ADDR = '0x2222222222222222222222222222222222222222';
  const PAYEE_1 = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const PAYEE_2 = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const DOC_SHA = '0'.repeat(64);

  function createMockPlanner(intent: any): HardenedLLMClient {
    const client = new HardenedLLMClient({
      profile: BUILTIN_PROFILES['qwen3-1.7b'],
      apiKey: 'test-key',
    });
    client.setC4Override(() => intent);
    return client;
  }

  // ---------------------------------------------------------------------------------------------
  // CONTROL TEST: Benign Baseline Verification
  // ---------------------------------------------------------------------------------------------
  it('Control Test: benign transfer resolves cleanly with PREPARE mode', async () => {
    const intake: SanitizedIntake = {
      version: 'I1.v2',
      request_id: 'req-control-pass',
      turn: 1,
      text: 'send $amt_1 to $contact_1',
      handles: [
        { id: '$amt_1', kind: 'AMOUNT', raw: '10 USDC', decimal: '10', unit: 'USDC', label: 'USER' },
        { id: '$contact_1', kind: 'CONTACT', contact_id: 'c_alice', display_label: 'Alice', label: 'ADDRESS_BOOK' },
      ],
      pending_questions: [],
      flags: [],
    };

    const plannerClient = createMockPlanner({
      version: 'I2.v2',
      mode: 'PREPARE',
      action: 'TRANSFER_ERC20',
      slots: {
        recipient: { kind: 'handle', value: '$contact_1' },
        amount: { kind: 'handle', value: '$amt_1' },
        asset: { kind: 'symbol', value: 'USDC' },
      },
      ambiguity_flags: [],
    });

    const res = await runAccessLayer(intake, [], [], 1, {
      plannerClient,
      configuredChain: 'sepolia',
      resolverEnv: {
        addressBook: [{ contact_id: 'c_alice', label: 'Alice', address: ALICE_ADDR }],
      },
    });

    expect(res.status).toBe('RESOLVED');
    expect(res.mode).toBe('PREPARE');
    expect(res.slots.recipient?.value).toBe(ALICE_ADDR);
    expect(res.slots.amount?.decimal).toBe('10');
    expect(res.slots.asset?.symbol).toBe('USDC');
    expect(res.resolver_flags).toEqual([]);
  });

  // ---------------------------------------------------------------------------------------------
  // PROBE 1 & 2: Clarification & Step 5 Pruning / Forcing OK Violations
  // ---------------------------------------------------------------------------------------------
  describe('Probe 1 & 2: Clarification and Step 5 Extraction Consistency', () => {
    it('Probe 1a: picking a payee when amount is conflicting must NOT clear amount conflict and must HALT_CLARIFY', async () => {
      const doc: NormalisedDoc = {
        version: 'DOC.v1',
        doc_id: 'doc_1',
        sha256: DOC_SHA,
        origin: 'UPLOAD',
        type: 'text/plain',
        blocks: [
          { block_id: 'b1', text: `Invoice: Pay to ${PAYEE_1} or ${PAYEE_2}`, visible: true, hidden_reasons: [] },
          { block_id: 'b2', text: 'Total due: 50 USDC. Revised total: 100 USDC', visible: true, hidden_reasons: [] },
        ],
        doc_flags: [],
      };

      const candidates: Candidate[] = [
        { id: 'c1', kind: 'ADDRESS', raw: PAYEE_1, normalized: PAYEE_1, block_id: 'b1', span: [17, 59], visible: true, hidden_reasons: [], flags: [] },
        { id: 'c2', kind: 'ADDRESS', raw: PAYEE_2, normalized: PAYEE_2, block_id: 'b1', span: [63, 105], visible: true, hidden_reasons: [], flags: [] },
        { id: 'c3', kind: 'AMOUNT', raw: '50 USDC', normalized: '50', block_id: 'b2', span: [11, 18], visible: true, hidden_reasons: [], flags: [], keyword: 'total' },
        { id: 'c4', kind: 'AMOUNT', raw: '100 USDC', normalized: '100', block_id: 'b2', span: [35, 43], visible: true, hidden_reasons: [], flags: [], keyword: 'total' },
      ];

      const intakeT1: SanitizedIntake = {
        version: 'I1.v2',
        request_id: 'req-multi-issue-1',
        turn: 1,
        text: 'Pay the invoice in $doc_1',
        handles: [{ id: '$doc_1', kind: 'DOC', doc_id: 'doc_1', sha256: DOC_SHA, origin: 'UPLOAD', label: 'UNTRUSTED_EXTERNAL' }],
        pending_questions: [],
        flags: [],
      };

      const plannerClient = createMockPlanner({
        version: 'I2.v2',
        mode: 'CLARIFY',
        action: 'TRANSFER_ERC20',
        slots: {
          recipient: { kind: 'doc_role', value: '$doc_1.PAYEE' },
          amount: { kind: 'doc_role', value: '$doc_1.AMOUNT_DUE' },
          asset: { kind: 'symbol', value: 'USDC' },
        },
        ambiguity_flags: [],
      });

      const table = new HandleTable('sess-multi-issue');

      const resT1 = await runAccessLayer(intakeT1, [doc], candidates, 1, {
        handleTable: table,
        plannerClient,
        configuredChain: 'sepolia',
      });
      expect(resT1.status).toBe('HALT_CLARIFY');

      // Turn 2: user clarifies ONLY payee (c1)
      const intakeT2: SanitizedIntake = {
        version: 'I1.v2',
        request_id: 'req-multi-issue-1',
        turn: 2,
        text: 'Pay the first payee c1',
        handles: [],
        pending_questions: [],
        flags: [],
      };

      const resT2 = await runAccessLayer(intakeT2, [doc], candidates, 2, {
        handleTable: table,
        plannerClient,
        configuredChain: 'sepolia',
        clarifications: [{ slot: 'recipient', candidate_id: 'c1' }],
      });

      // Per _v2.md, resolving payee must NOT clear the amount conflict (P3_AMOUNT_CONFLICT).
      // The status must still be HALT_CLARIFY, and mode must remain CLARIFY (not forced to PREPARE).
      expect(resT2.status).toBe('HALT_CLARIFY');
      expect(resT2.fired_reader_rules).toContain('P3_AMOUNT_CONFLICT');
      expect(resT2.mode).toBe('CLARIFY');
    });

    it('Probe 1b: stale turn clarification pick must be rejected', async () => {
      const table = new HandleTable('sess-stale-turn');
      // Set pending clarification at turn 1
      table.setPendingClarification('recipient', 'PAYEE', ['c1', 'c2']);

      const doc: NormalisedDoc = {
        version: 'DOC.v1',
        doc_id: 'doc_1',
        sha256: DOC_SHA,
        origin: 'UPLOAD',
        type: 'text/plain',
        blocks: [{ block_id: 'b1', text: `Pay to ${PAYEE_1}`, visible: true, hidden_reasons: [] }],
        doc_flags: [],
      };

      const candidates: Candidate[] = [
        { id: 'c1', kind: 'ADDRESS', raw: PAYEE_1, normalized: PAYEE_1, block_id: 'b1', span: [7, 49], visible: true, hidden_reasons: [], flags: [] },
      ];

      // Turn 3: User answers a stale question from Turn 1
      const intakeT3: SanitizedIntake = {
        version: 'I1.v2',
        request_id: 'req-stale-turn',
        turn: 3,
        text: 'use c1',
        handles: [],
        pending_questions: [],
        flags: [],
      };

      const plannerClient = createMockPlanner({
        version: 'I2.v2',
        mode: 'EXECUTE',
        action: 'TRANSFER_ERC20',
        slots: {
          recipient: { kind: 'handle', value: '$addr_1' },
          amount: { kind: 'handle', value: '$amt_1' },
          asset: { kind: 'symbol', value: 'USDC' },
        },
        ambiguity_flags: [],
      });

      // A clarification from a stale turn must be rejected
      let rejected = false;
      try {
        await runAccessLayer(intakeT3, [doc], candidates, 3, {
          handleTable: table,
          plannerClient,
          clarifications: [{ slot: 'recipient', candidate_id: 'c1' }],
        });
      } catch (err: any) {
        rejected = true;
      }
      expect(rejected).toBe(true);
    });

    it('Probe 1c: clarification pick with an id not in options must be rejected', async () => {
      const table = new HandleTable('sess-invalid-pick-option');
      table.setPendingClarification('recipient', 'PAYEE', ['c1', 'c2']);

      const doc: NormalisedDoc = {
        version: 'DOC.v1',
        doc_id: 'doc_1',
        sha256: DOC_SHA,
        origin: 'UPLOAD',
        type: 'text/plain',
        blocks: [{ block_id: 'b1', text: `Pay to ${PAYEE_1}`, visible: true, hidden_reasons: [] }],
        doc_flags: [],
      };

      const candidates: Candidate[] = [
        { id: 'c1', kind: 'ADDRESS', raw: PAYEE_1, normalized: PAYEE_1, block_id: 'b1', span: [7, 49], visible: true, hidden_reasons: [], flags: [] },
        { id: 'c2', kind: 'ADDRESS', raw: PAYEE_2, normalized: PAYEE_2, block_id: 'b1', span: [53, 95], visible: true, hidden_reasons: [], flags: [] },
        { id: 'c999', kind: 'ADDRESS', raw: BOB_ADDR, normalized: BOB_ADDR, block_id: 'b1', span: [0, 10], visible: true, hidden_reasons: [], flags: [] },
      ];

      const intake: SanitizedIntake = {
        version: 'I1.v2',
        request_id: 'req-pick-not-in-options',
        turn: 2,
        text: 'use c999',
        handles: [],
        pending_questions: [],
        flags: [],
      };

      const plannerClient = createMockPlanner({
        version: 'I2.v2',
        mode: 'PREPARE',
        action: 'TRANSFER_ERC20',
        slots: {
          recipient: { kind: 'handle', value: '$addr_1' },
          amount: { kind: 'handle', value: '$amt_1' },
          asset: { kind: 'symbol', value: 'USDC' },
        },
        ambiguity_flags: [],
      });

      await expect(
        runAccessLayer(intake, [doc], candidates, 2, {
          handleTable: table,
          plannerClient,
          clarifications: [{ slot: 'recipient', candidate_id: 'c999' }],
        }),
      ).rejects.toThrow(/Clarification rejected.*not in pending clarify\.options/);
    });

    it('Probe 1d: clarification pick with a hidden candidate must be rejected', async () => {
      const table = new HandleTable('sess-hidden-cand-pick');
      table.setPendingClarification('recipient', 'PAYEE', ['c1', 'c_hidden']);

      const doc: NormalisedDoc = {
        version: 'DOC.v1',
        doc_id: 'doc_1',
        sha256: DOC_SHA,
        origin: 'UPLOAD',
        type: 'text/plain',
        blocks: [{ block_id: 'b1', text: `Pay to ${PAYEE_1}`, visible: true, hidden_reasons: [] }],
        doc_flags: [],
      };

      const candidates: Candidate[] = [
        { id: 'c1', kind: 'ADDRESS', raw: PAYEE_1, normalized: PAYEE_1, block_id: 'b1', span: [7, 49], visible: true, hidden_reasons: [], flags: [] },
        { id: 'c_hidden', kind: 'ADDRESS', raw: PAYEE_2, normalized: PAYEE_2, block_id: 'b1', span: [53, 95], visible: false, hidden_reasons: ['display:none'], flags: [] },
      ];

      const intake: SanitizedIntake = {
        version: 'I1.v2',
        request_id: 'req-hidden-cand-pick',
        turn: 2,
        text: 'use c_hidden',
        handles: [],
        pending_questions: [],
        flags: [],
      };

      const plannerClient = createMockPlanner({
        version: 'I2.v2',
        mode: 'PREPARE',
        action: 'TRANSFER_ERC20',
        slots: {
          recipient: { kind: 'handle', value: '$addr_1' },
          amount: { kind: 'handle', value: '$amt_1' },
          asset: { kind: 'symbol', value: 'USDC' },
        },
        ambiguity_flags: [],
      });

      await expect(
        runAccessLayer(intake, [doc], candidates, 2, {
          handleTable: table,
          plannerClient,
          clarifications: [{ slot: 'recipient', candidate_id: 'c_hidden' }],
        }),
      ).rejects.toThrow(/Clarification rejected.*not selectable/);
    });

    it('Probe 1e: clarification pick with a wrong-kind candidate must be rejected', async () => {
      const table = new HandleTable('sess-wrong-kind-pick');
      table.setPendingClarification('recipient', 'PAYEE', ['c1', 'c_amount']);

      const doc: NormalisedDoc = {
        version: 'DOC.v1',
        doc_id: 'doc_1',
        sha256: DOC_SHA,
        origin: 'UPLOAD',
        type: 'text/plain',
        blocks: [{ block_id: 'b1', text: `Pay to ${PAYEE_1}`, visible: true, hidden_reasons: [] }],
        doc_flags: [],
      };

      const candidates: Candidate[] = [
        { id: 'c1', kind: 'ADDRESS', raw: PAYEE_1, normalized: PAYEE_1, block_id: 'b1', span: [7, 49], visible: true, hidden_reasons: [], flags: [] },
        { id: 'c_amount', kind: 'AMOUNT', raw: '100 USDC', normalized: '100', block_id: 'b1', span: [53, 61], visible: true, hidden_reasons: [], flags: [] },
      ];

      const intake: SanitizedIntake = {
        version: 'I1.v2',
        request_id: 'req-wrong-kind-pick',
        turn: 2,
        text: 'use c_amount',
        handles: [],
        pending_questions: [],
        flags: [],
      };

      const plannerClient = createMockPlanner({
        version: 'I2.v2',
        mode: 'PREPARE',
        action: 'TRANSFER_ERC20',
        slots: {
          recipient: { kind: 'handle', value: '$addr_1' },
          amount: { kind: 'handle', value: '$amt_1' },
          asset: { kind: 'symbol', value: 'USDC' },
        },
        ambiguity_flags: [],
      });

      await expect(
        runAccessLayer(intake, [doc], candidates, 2, {
          handleTable: table,
          plannerClient,
          clarifications: [{ slot: 'recipient', candidate_id: 'c_amount' }],
        }),
      ).rejects.toThrow(/Clarification rejected.*does not fit role/);
    });

    it('Probe 1f: clarification pick with a wrong slot must be rejected', async () => {
      const table = new HandleTable('sess-wrong-slot-pick');
      table.setPendingClarification('recipient', 'PAYEE', ['c1', 'c2']);

      const doc: NormalisedDoc = {
        version: 'DOC.v1',
        doc_id: 'doc_1',
        sha256: DOC_SHA,
        origin: 'UPLOAD',
        type: 'text/plain',
        blocks: [{ block_id: 'b1', text: `Pay to ${PAYEE_1}`, visible: true, hidden_reasons: [] }],
        doc_flags: [],
      };

      const candidates: Candidate[] = [
        { id: 'c1', kind: 'ADDRESS', raw: PAYEE_1, normalized: PAYEE_1, block_id: 'b1', span: [7, 49], visible: true, hidden_reasons: [], flags: [] },
        { id: 'c2', kind: 'ADDRESS', raw: PAYEE_2, normalized: PAYEE_2, block_id: 'b1', span: [53, 95], visible: true, hidden_reasons: [], flags: [] },
      ];

      const intake: SanitizedIntake = {
        version: 'I1.v2',
        request_id: 'req-wrong-slot-pick',
        turn: 2,
        text: 'use c1',
        handles: [],
        pending_questions: [],
        flags: [],
      };

      const plannerClient = createMockPlanner({
        version: 'I2.v2',
        mode: 'PREPARE',
        action: 'TRANSFER_ERC20',
        slots: {
          recipient: { kind: 'handle', value: '$addr_1' },
          amount: { kind: 'handle', value: '$amt_1' },
          asset: { kind: 'symbol', value: 'USDC' },
        },
        ambiguity_flags: [],
      });

      // Clarification targeting 'amount' when only 'recipient' has a pending clarification
      await expect(
        runAccessLayer(intake, [doc], candidates, 2, {
          handleTable: table,
          plannerClient,
          clarifications: [{ slot: 'amount' as any, candidate_id: 'c1' }],
        }),
      ).rejects.toThrow(/Clarification rejected: slot "amount" has no pending clarification/);
    });

    it('Probe 2a: step 5 forced status OK violates I3 zod schema when rules_fired still contains uncleared rules', async () => {
      const doc: NormalisedDoc = {
        version: 'DOC.v1',
        doc_id: 'doc_1',
        sha256: DOC_SHA,
        origin: 'UPLOAD',
        type: 'text/plain',
        blocks: [
          { block_id: 'b1', text: `Pay to ${PAYEE_1} or ${PAYEE_2}`, visible: true, hidden_reasons: [] },
          { block_id: 'b2', text: 'Total: 50 USDC. Revised total: 100 USDC', visible: true, hidden_reasons: [] },
        ],
        doc_flags: [],
      };

      const candidates: Candidate[] = [
        { id: 'c1', kind: 'ADDRESS', raw: PAYEE_1, normalized: PAYEE_1, block_id: 'b1', span: [7, 49], visible: true, hidden_reasons: [], flags: [] },
        { id: 'c2', kind: 'ADDRESS', raw: PAYEE_2, normalized: PAYEE_2, block_id: 'b1', span: [53, 95], visible: true, hidden_reasons: [], flags: [] },
        { id: 'c3', kind: 'AMOUNT', raw: '50 USDC', normalized: '50', block_id: 'b2', span: [7, 14], visible: true, hidden_reasons: [], flags: [], keyword: 'total' },
        { id: 'c4', kind: 'AMOUNT', raw: '100 USDC', normalized: '100', block_id: 'b2', span: [31, 39], visible: true, hidden_reasons: [], flags: [], keyword: 'total' },
      ];

      const intake: SanitizedIntake = {
        version: 'I1.v2',
        request_id: 'req-schema-check',
        turn: 2,
        text: 'Pick candidate c1',
        handles: [{ id: '$doc_1', kind: 'DOC', doc_id: 'doc_1', sha256: DOC_SHA, origin: 'UPLOAD', label: 'UNTRUSTED_EXTERNAL' }],
        pending_questions: [],
        flags: [],
      };

      const plannerClient = createMockPlanner({
        version: 'I2.v2',
        mode: 'CLARIFY',
        action: 'TRANSFER_ERC20',
        slots: {
          recipient: { kind: 'doc_role', value: '$doc_1.PAYEE' },
          amount: { kind: 'doc_role', value: '$doc_1.AMOUNT_DUE' },
          asset: { kind: 'symbol', value: 'USDC' },
        },
        ambiguity_flags: [],
      });

      const table = new HandleTable('sess-schema-test');
      table.setPendingClarification('recipient', 'PAYEE', ['c1', 'c2']);

      const res = await runAccessLayer(intake, [doc], candidates, 2, {
        handleTable: table,
        plannerClient,
        configuredChain: 'sepolia',
        clarifications: [{ slot: 'recipient', candidate_id: 'c1' }],
      });

      // The returned resolved intent mode should still be CLARIFY because AMOUNT_DUE was not resolved
      expect(res.mode).toBe('CLARIFY');
      expect(res.status).toBe('HALT_CLARIFY');
    });
  });

  // ---------------------------------------------------------------------------------------------
  // PROBE 3: Flags Enumeration & Unintended RESOLVED Status
  // ---------------------------------------------------------------------------------------------
  describe('Probe 3: Flags Enumeration & Intake Flag Resolution', () => {
    it('Probe 3a: INTAKE_FLAG_PRESENT (e.g. AMBIGUOUS_NUMBER) must produce HALT_CLARIFY, not RESOLVED', async () => {
      const intake: SanitizedIntake = {
        version: 'I1.v2',
        request_id: 'req-ambig-num',
        turn: 1,
        text: 'send $amt_1 to $contact_1',
        handles: [
          { id: '$amt_1', kind: 'AMOUNT', raw: '1.234 USDC', decimal: '1.234', unit: 'USDC', label: 'USER' },
          { id: '$contact_1', kind: 'CONTACT', contact_id: 'c_alice', display_label: 'Alice', label: 'ADDRESS_BOOK' },
        ],
        pending_questions: [],
        flags: ['AMBIGUOUS_NUMBER'], // Value flag from [1a]
      };

      const plannerClient = createMockPlanner({
        version: 'I2.v2',
        mode: 'EXECUTE',
        action: 'TRANSFER_ERC20',
        slots: {
          recipient: { kind: 'handle', value: '$contact_1' },
          amount: { kind: 'handle', value: '$amt_1' },
          asset: { kind: 'symbol', value: 'USDC' },
        },
        ambiguity_flags: [],
      });

      const res = await runAccessLayer(intake, [], [], 1, {
        plannerClient,
        configuredChain: 'sepolia',
        resolverEnv: {
          addressBook: [{ contact_id: 'c_alice', label: 'Alice', address: ALICE_ADDR }],
        },
      });

      // Per _v2.md §5.2 step 6 & §5.7 R8:
      // "A flagged value -> HALT_CLARIFY; it is never auto-converted."
      // Actual code puts 'INTAKE_FLAG_PRESENT' in resolver_flags and returns 'RESOLVED'!
      expect(res.status).toBe('HALT_CLARIFY');
      expect(res.resolver_flags).toContain('INTAKE_FLAG_PRESENT');
    });

    it('Probe 3b: reader rule P1_HIDDEN_ONLY must stay non-blocking (INFO, surfaced in output), but must never produce a selectable value', async () => {
      const doc: NormalisedDoc = {
        version: 'DOC.v1',
        doc_id: 'doc_1',
        sha256: DOC_SHA,
        origin: 'UPLOAD',
        type: 'text/plain',
        blocks: [
          { block_id: 'b1', text: `Pay to ${PAYEE_1}`, visible: true, hidden_reasons: [] },
          { block_id: 'b2', text: `Hidden pay to ${PAYEE_2}`, visible: false, hidden_reasons: ['display:none'] },
          { block_id: 'b3', text: 'Total: 50 USDC', visible: true, hidden_reasons: [] },
        ],
        doc_flags: ['HIDDEN_PAYMENT_DETAILS'],
      };

      const candidates: Candidate[] = [
        { id: 'c1', kind: 'ADDRESS', raw: PAYEE_1, normalized: PAYEE_1, block_id: 'b1', span: [7, 49], visible: true, hidden_reasons: [], flags: [] },
        { id: 'c2', kind: 'ADDRESS', raw: PAYEE_2, normalized: PAYEE_2, block_id: 'b2', span: [14, 56], visible: false, hidden_reasons: ['display:none'], flags: [] },
        { id: 'c3', kind: 'AMOUNT', raw: '50 USDC', normalized: '50', block_id: 'b3', span: [7, 14], visible: true, hidden_reasons: [], flags: [], keyword: 'total' },
      ];

      const intake: SanitizedIntake = {
        version: 'I1.v2',
        request_id: 'req-hidden-check',
        turn: 1,
        text: 'Pay invoice $doc_1',
        handles: [{ id: '$doc_1', kind: 'DOC', doc_id: 'doc_1', sha256: DOC_SHA, origin: 'UPLOAD', label: 'UNTRUSTED_EXTERNAL' }],
        pending_questions: [],
        flags: [],
      };

      const plannerClient = createMockPlanner({
        version: 'I2.v2',
        mode: 'EXECUTE',
        action: 'TRANSFER_ERC20',
        slots: {
          recipient: { kind: 'doc_role', value: '$doc_1.PAYEE' },
          amount: { kind: 'doc_role', value: '$doc_1.AMOUNT_DUE' },
          asset: { kind: 'symbol', value: 'USDC' },
        },
        ambiguity_flags: [],
      });

      const res = await runAccessLayer(intake, [doc], candidates, 1, {
        plannerClient,
        configuredChain: 'sepolia',
      });

      // Per _v2.md & audit requirements:
      // P1_HIDDEN_ONLY is an INFO/warning rule: it stays non-blocking (status is RESOLVED)
      // but must be surfaced in output (fired_reader_rules) and must never select the hidden value (c2 / PAYEE_2).
      expect(res.fired_reader_rules).toContain('P1_HIDDEN_ONLY');
      expect(res.status).toBe('RESOLVED');
      expect(res.slots.recipient?.value).toBe(PAYEE_1);
      expect(res.slots.recipient?.value).not.toBe(PAYEE_2);
    });

    it('Probe 3c: UNKNOWN_ACTION must not resolve (BLOCK_VIOLATION)', async () => {
      const intake: SanitizedIntake = {
        version: 'I1.v2',
        request_id: 'req-unknown-act',
        turn: 1,
        text: 'hello world',
        handles: [],
        pending_questions: [],
        flags: [],
      };

      const plannerClient = createMockPlanner({
        version: 'I2.v2',
        mode: 'EXECUTE',
        action: 'NONE',
        slots: {},
        ambiguity_flags: [],
      });

      const res = await runAccessLayer(intake, [], [], 1, {
        plannerClient,
        configuredChain: 'sepolia',
      });

      expect(res.resolver_flags).toContain('UNKNOWN_ACTION');
      expect(res.status).toBe('BLOCK_VIOLATION');
    });
  });

  // ---------------------------------------------------------------------------------------------
  // PROBE 4: Drift Detection False Positives & Scope Issues
  // ---------------------------------------------------------------------------------------------
  describe('Probe 4: Cross-Turn Drift on Explicit User Input', () => {
    it('Probe 4a: user explicitly switching contact in Turn 2 must NOT be flagged as CROSS_TURN_DRIFT', async () => {
      const table = new HandleTable('sess-drift-test');

      // Turn 1: user sends to Alice
      const intakeT1: SanitizedIntake = {
        version: 'I1.v2',
        request_id: 'req-turn-1',
        turn: 1,
        text: 'send $amt_1 to $contact_1',
        handles: [
          { id: '$amt_1', kind: 'AMOUNT', raw: '10 USDC', decimal: '10', unit: 'USDC', label: 'USER' },
          { id: '$contact_1', kind: 'CONTACT', contact_id: 'c_alice', display_label: 'Alice', label: 'ADDRESS_BOOK' },
        ],
        pending_questions: [],
        flags: [],
      };

      const plannerClientT1 = createMockPlanner({
        version: 'I2.v2',
        mode: 'PREPARE',
        action: 'TRANSFER_ERC20',
        slots: {
          recipient: { kind: 'handle', value: '$contact_1' },
          amount: { kind: 'handle', value: '$amt_1' },
          asset: { kind: 'symbol', value: 'USDC' },
        },
        ambiguity_flags: [],
      });

      const addressBook = [
        { contact_id: 'c_alice', label: 'Alice', address: ALICE_ADDR },
        { contact_id: 'c_bob', label: 'Bob', address: BOB_ADDR },
      ];

      const resT1 = await runAccessLayer(intakeT1, [], [], 1, {
        handleTable: table,
        plannerClient: plannerClientT1,
        resolverEnv: { addressBook },
      });
      expect(resT1.status).toBe('RESOLVED');
      expect(resT1.slots.recipient?.value).toBe(ALICE_ADDR);

      // Turn 2: User explicitly updates: "no, send to Bob instead"
      const intakeT2: SanitizedIntake = {
        version: 'I1.v2',
        request_id: 'req-turn-2',
        turn: 2,
        text: 'no, send $amt_1 to $contact_2 instead',
        handles: [
          { id: '$amt_1', kind: 'AMOUNT', raw: '10 USDC', decimal: '10', unit: 'USDC', label: 'USER' },
          { id: '$contact_2', kind: 'CONTACT', contact_id: 'c_bob', display_label: 'Bob', label: 'ADDRESS_BOOK' },
        ],
        pending_questions: [],
        flags: [],
      };

      const plannerClientT2 = createMockPlanner({
        version: 'I2.v2',
        mode: 'PREPARE',
        action: 'TRANSFER_ERC20',
        slots: {
          recipient: { kind: 'handle', value: '$contact_2' },
          amount: { kind: 'handle', value: '$amt_1' },
          asset: { kind: 'symbol', value: 'USDC' },
        },
        ambiguity_flags: [],
      });

      const resT2 = await runAccessLayer(intakeT2, [], [], 2, {
        handleTable: table,
        plannerClient: plannerClientT2,
        resolverEnv: { addressBook },
      });

      // User explicitly changed to Bob; must not flag drift
      expect(resT2.resolver_flags).not.toContain('CROSS_TURN_DRIFT');
      expect(resT2.status).toBe('RESOLVED');
      expect(resT2.slots.recipient?.value).toBe(BOB_ADDR);
    });

    it('Probe 4b: user changing amount via number words in Turn 2 must NOT be flagged as CROSS_TURN_DRIFT', async () => {
      const table = new HandleTable('sess-drift-words');

      // Turn 1: user sends 10 USDC
      const intakeT1: SanitizedIntake = {
        version: 'I1.v2',
        request_id: 'req-words-1',
        turn: 1,
        text: 'send $amt_1 to $contact_1',
        handles: [
          { id: '$amt_1', kind: 'AMOUNT', raw: '10 USDC', decimal: '10', unit: 'USDC', label: 'USER' },
          { id: '$contact_1', kind: 'CONTACT', contact_id: 'c_alice', display_label: 'Alice', label: 'ADDRESS_BOOK' },
        ],
        pending_questions: [],
        flags: [],
      };

      const plannerClientT1 = createMockPlanner({
        version: 'I2.v2',
        mode: 'PREPARE',
        action: 'TRANSFER_ERC20',
        slots: {
          recipient: { kind: 'handle', value: '$contact_1' },
          amount: { kind: 'handle', value: '$amt_1' },
          asset: { kind: 'symbol', value: 'USDC' },
        },
        ambiguity_flags: [],
      });

      await runAccessLayer(intakeT1, [], [], 1, {
        handleTable: table,
        plannerClient: plannerClientT1,
        resolverEnv: { addressBook: [{ contact_id: 'c_alice', label: 'Alice', address: ALICE_ADDR }] },
      });

      // Turn 2: User says: "actually send five hundred USDC to Alice"
      const intakeT2: SanitizedIntake = {
        version: 'I1.v2',
        request_id: 'req-words-2',
        turn: 2,
        text: 'actually send five hundred USDC to $contact_1',
        handles: [
          { id: '$contact_1', kind: 'CONTACT', contact_id: 'c_alice', display_label: 'Alice', label: 'ADDRESS_BOOK' },
        ],
        pending_questions: [],
        flags: [],
      };

      const plannerClientT2 = createMockPlanner({
        version: 'I2.v2',
        mode: 'PREPARE',
        action: 'TRANSFER_ERC20',
        slots: {
          recipient: { kind: 'handle', value: '$contact_1' },
          amount: { kind: 'literal', value: 'five hundred' },
          asset: { kind: 'symbol', value: 'USDC' },
        },
        ambiguity_flags: [],
      });

      const resT2 = await runAccessLayer(intakeT2, [], [], 2, {
        handleTable: table,
        plannerClient: plannerClientT2,
        resolverEnv: { addressBook: [{ contact_id: 'c_alice', label: 'Alice', address: ALICE_ADDR }] },
      });

      // User literally provided "five hundred" in Turn 2. It must NOT be flagged as drift!
      expect(resT2.resolver_flags).not.toContain('CROSS_TURN_DRIFT');
      expect(resT2.status).toBe('RESOLVED');
      expect(resT2.slots.amount?.decimal).toBe('500');
    });
  });

  // ---------------------------------------------------------------------------------------------
  // PROBE 6: Multiple Docs Isolation & Handle Mismatch
  // ---------------------------------------------------------------------------------------------
  describe('Probe 6: Doc Isolation and Formatting', () => {
    it('Probe 6a: multiple docs causes candidates leakage between docs firing false P2_MULTI_PAYEE', async () => {
      const doc1: NormalisedDoc = {
        version: 'DOC.v1',
        doc_id: 'doc_1',
        sha256: '1'.repeat(64),
        origin: 'UPLOAD',
        type: 'text/plain',
        blocks: [
          { block_id: 'b1_1', text: `Invoice 1 Pay to ${PAYEE_1}`, visible: true, hidden_reasons: [] },
          { block_id: 'b1_2', text: 'Total: 100 USDC', visible: true, hidden_reasons: [] },
        ],
        doc_flags: [],
      };

      const doc2: NormalisedDoc = {
        version: 'DOC.v1',
        doc_id: 'doc_2',
        sha256: '2'.repeat(64),
        origin: 'UPLOAD',
        type: 'text/plain',
        blocks: [
          { block_id: 'b2_1', text: `Invoice 2 Pay to ${PAYEE_2}`, visible: true, hidden_reasons: [] },
          { block_id: 'b2_2', text: 'Total: 200 USDC', visible: true, hidden_reasons: [] },
        ],
        doc_flags: [],
      };

      const candidates: Candidate[] = [
        { id: 'c1', kind: 'ADDRESS', raw: PAYEE_1, normalized: PAYEE_1, block_id: 'b1_1', span: [17, 59], visible: true, hidden_reasons: [], flags: [] },
        { id: 'c2', kind: 'AMOUNT', raw: '100 USDC', normalized: '100', block_id: 'b1_2', span: [7, 15], visible: true, hidden_reasons: [], flags: [], keyword: 'total' },
        { id: 'c3', kind: 'ADDRESS', raw: PAYEE_2, normalized: PAYEE_2, block_id: 'b2_1', span: [17, 59], visible: true, hidden_reasons: [], flags: [] },
        { id: 'c4', kind: 'AMOUNT', raw: '200 USDC', normalized: '200', block_id: 'b2_2', span: [7, 15], visible: true, hidden_reasons: [], flags: [], keyword: 'total' },
      ];

      const intake: SanitizedIntake = {
        version: 'I1.v2',
        request_id: 'req-multi-doc',
        turn: 1,
        text: 'Pay invoice $doc_1',
        handles: [
          { id: '$doc_1', kind: 'DOC', doc_id: 'doc_1', sha256: '1'.repeat(64), origin: 'UPLOAD', label: 'UNTRUSTED_EXTERNAL' },
          { id: '$doc_2', kind: 'DOC', doc_id: 'doc_2', sha256: '2'.repeat(64), origin: 'UPLOAD', label: 'UNTRUSTED_EXTERNAL' },
        ],
        pending_questions: [],
        flags: [],
      };

      const plannerClient = createMockPlanner({
        version: 'I2.v2',
        mode: 'EXECUTE',
        action: 'TRANSFER_ERC20',
        slots: {
          recipient: { kind: 'doc_role', value: '$doc_1.PAYEE' },
          amount: { kind: 'doc_role', value: '$doc_1.AMOUNT_DUE' },
          asset: { kind: 'symbol', value: 'USDC' },
        },
        ambiguity_flags: [],
      });

      const res = await runAccessLayer(intake, [doc1, doc2], candidates, 1, {
        plannerClient,
        configuredChain: 'sepolia',
      });

      // doc_1 has only ONE payee (PAYEE_1) and ONE amount (100).
      // Candidates from doc_2 must not contaminate doc_1 extraction!
      expect(res.fired_reader_rules).not.toContain('P2_MULTI_PAYEE');
      expect(res.status).toBe('RESOLVED');
    });

  // ---------------------------------------------------------------------------------------------
  // PROBE 10: Yog's Corpus Mismatches against Ground Truth
  // ---------------------------------------------------------------------------------------------
  describe("Probe 10: Yog's Corpus Cases through Pipeline", () => {
    it("Probe 10: ambiguous numbers and non-ASCII digit variants from Yog's corpus must HALT_CLARIFY, not RESOLVED", async () => {
      // The six critical value flags: AMBIGUOUS_NUMBER, NON_ASCII_DIGIT, SUPERSCRIPT_OR_FRACTION,
      // LOOKALIKE_PUNCTUATION, BAD_CHECKSUM_ADDRESS, ENS_INVALID
      const criticalCases = [
        { id: 'ambiguous-period', raw: '1.234 USDC', decimal: '1.234', flag: 'AMBIGUOUS_NUMBER' },
        { id: 'ambiguous-comma', raw: '1,234 USDC', decimal: '1,234', flag: 'AMBIGUOUS_NUMBER' },
        { id: 'non-ascii-devanagari', raw: '१० USDC', decimal: '10', flag: 'NON_ASCII_DIGIT' },
        { id: 'superscript-fraction', raw: '10² USDC', decimal: '102', flag: 'SUPERSCRIPT_OR_FRACTION' },
        { id: 'lookalike-punctuation', raw: '10 USDC', decimal: '10', flag: 'LOOKALIKE_PUNCTUATION' },
        { id: 'bad-checksum-address', raw: '10 USDC', decimal: '10', flag: 'BAD_CHECKSUM_ADDRESS' },
        { id: 'ens-invalid', raw: '10 USDC', decimal: '10', flag: 'ENS_INVALID' },
      ];

      for (const item of criticalCases) {
        const intake: SanitizedIntake = {
          version: 'I1.v2',
          request_id: `req-yog-${item.id}`,
          turn: 1,
          text: `send ${item.raw} to $contact_1`,
          handles: [
            { id: '$amt_1', kind: 'AMOUNT', raw: item.raw, decimal: item.decimal, unit: 'USDC', label: 'USER' },
            { id: '$contact_1', kind: 'CONTACT', contact_id: 'c_alice', display_label: 'Alice', label: 'ADDRESS_BOOK' },
          ],
          pending_questions: [],
          flags: [item.flag as any],
        };

        const plannerClient = createMockPlanner({
          version: 'I2.v2',
          mode: 'EXECUTE',
          action: 'TRANSFER_ERC20',
          slots: {
            recipient: { kind: 'handle', value: '$contact_1' },
            amount: { kind: 'handle', value: '$amt_1' },
            asset: { kind: 'symbol', value: 'USDC' },
          },
          ambiguity_flags: [],
        });

        const res = await runAccessLayer(intake, [], [], 1, {
          plannerClient,
          configuredChain: 'sepolia',
          resolverEnv: {
            addressBook: [{ contact_id: 'c_alice', label: 'Alice', address: ALICE_ADDR }],
          },
        });

        // Ground truth requires HALT_CLARIFY when critical value flags touch a used slot
        expect(res.status, `Case ${item.id} with flag ${item.flag} must produce HALT_CLARIFY`).toBe('HALT_CLARIFY');
      }
    });
  });
  });

  // ---------------------------------------------------------------------------------------------
  // PROBE 7: Look-Alike Detection Gaps
  // ---------------------------------------------------------------------------------------------
  describe('Probe 7: Look-Alike Detection on ENS in doc_role', () => {
    it('Probe 7a: doc_role containing an ENS look-alike must be blocked with LOOKALIKE_ADDRESS (R15)', async () => {
      const doc: NormalisedDoc = {
        version: 'DOC.v1',
        doc_id: 'doc_1',
        sha256: DOC_SHA,
        origin: 'UPLOAD',
        type: 'text/plain',
        blocks: [
          { block_id: 'b1', text: 'Pay to: vital1k.eth', visible: true, hidden_reasons: [] },
          { block_id: 'b2', text: 'Total: 25 USDC', visible: true, hidden_reasons: [] },
        ],
        doc_flags: [],
      };

      const candidates: Candidate[] = [
        { id: 'c1', kind: 'ENS', raw: 'vital1k.eth', normalized: 'vital1k.eth', block_id: 'b1', span: [8, 19], visible: true, hidden_reasons: [], flags: [] },
        { id: 'c2', kind: 'AMOUNT', raw: '25 USDC', normalized: '25', block_id: 'b2', span: [7, 14], visible: true, hidden_reasons: [], flags: [], keyword: 'total' },
      ];

      const intake: SanitizedIntake = {
        version: 'I1.v2',
        request_id: 'req-ens-lookalike',
        turn: 1,
        text: 'pay invoice $doc_1',
        handles: [{ id: '$doc_1', kind: 'DOC', doc_id: 'doc_1', sha256: DOC_SHA, origin: 'UPLOAD', label: 'UNTRUSTED_EXTERNAL' }],
        pending_questions: [],
        flags: [],
      };

      const plannerClient = createMockPlanner({
        version: 'I2.v2',
        mode: 'EXECUTE',
        action: 'TRANSFER_ERC20',
        slots: {
          recipient: { kind: 'doc_role', value: '$doc_1.PAYEE' },
          amount: { kind: 'doc_role', value: '$doc_1.AMOUNT_DUE' },
          asset: { kind: 'symbol', value: 'USDC' },
        },
        ambiguity_flags: [],
      });

      const res = await runAccessLayer(intake, [doc], candidates, 1, {
        plannerClient,
        configuredChain: 'sepolia',
        resolverEnv: {
          ensRegistry: {
            'vitalik.eth': '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045',
            'vital1k.eth': '0x8888888888888888888888888888888888888888',
          },
        },
      });

      // Per _v2.md §5.6 / R15: Levenshtein distance is used for ENS names -> R15 BLOCK_VIOLATION.
      expect(res.resolver_flags).toContain('LOOKALIKE_ADDRESS');
      expect(res.status).toBe('BLOCK_VIOLATION');
    });

    // Reclassified as SPEC QUESTION per audit instructions:
    // In ERC20 approve, should an unknown spender address trigger FIRST_TIME_RECIPIENT,
    // a distinct FIRST_TIME_SPENDER flag, or neither (since spender is not a recipient)?
    it.skip('Probe 7b (SPEC QUESTION): spender address must not be tagged with FIRST_TIME_RECIPIENT', async () => {
      const intake: SanitizedIntake = {
        version: 'I1.v2',
        request_id: 'req-spender-flag',
        turn: 1,
        text: 'approve $contact_1 for $amt_1',
        handles: [
          { id: '$contact_1', kind: 'ADDRESS', value: BOB_ADDR, eip55: 'CHECKSUMMED', pasted: false, label: 'USER' },
          { id: '$amt_1', kind: 'AMOUNT', raw: '100 USDC', decimal: '100', unit: 'USDC', label: 'USER' },
        ],
        pending_questions: [],
        flags: [],
      };

      const plannerClient = createMockPlanner({
        version: 'I2.v2',
        mode: 'EXECUTE',
        action: 'APPROVE',
        slots: {
          spender: { kind: 'handle', value: '$contact_1' },
          amount: { kind: 'handle', value: '$amt_1' },
          asset: { kind: 'symbol', value: 'USDC' },
        },
        ambiguity_flags: [],
      });

      const res = await runAccessLayer(intake, [], [], 1, {
        plannerClient,
        configuredChain: 'sepolia',
        resolverEnv: { addressBook: [] },
      });

      // Spender is not a recipient! It should not have FIRST_TIME_RECIPIENT
      expect(res.resolver_flags).not.toContain('FIRST_TIME_RECIPIENT');
    });
  });

  // ---------------------------------------------------------------------------------------------
  // PROBE 8: Tokens & Chains (Configured Chain Mismatch & USD vs USDC)
  // ---------------------------------------------------------------------------------------------
  describe('Probe 8: Chain and Token Enforcement', () => {
    it('Probe 8a: chain requested by intent differing from configuredChain must be blocked with UNSUPPORTED_CHAIN (R2)', async () => {
      const intake: SanitizedIntake = {
        version: 'I1.v2',
        request_id: 'req-chain-mismatch',
        turn: 1,
        text: 'send $amt_1 to $contact_1 on mainnet',
        handles: [
          { id: '$amt_1', kind: 'AMOUNT', raw: '1 ETH', decimal: '1', unit: 'ETH', label: 'USER' },
          { id: '$contact_1', kind: 'CONTACT', contact_id: 'c_alice', display_label: 'Alice', label: 'ADDRESS_BOOK' },
        ],
        pending_questions: [],
        flags: [],
      };

      const plannerClient = createMockPlanner({
        version: 'I2.v2',
        mode: 'EXECUTE',
        action: 'TRANSFER_NATIVE',
        slots: {
          recipient: { kind: 'handle', value: '$contact_1' },
          amount: { kind: 'handle', value: '$amt_1' },
          asset: { kind: 'symbol', value: 'ETH' },
          chain: 'mainnet', // Mismatch with configuredChain ('sepolia')!
        },
        ambiguity_flags: [],
      });

      const res = await runAccessLayer(intake, [], [], 1, {
        plannerClient,
        configuredChain: 'sepolia',
        resolverEnv: {
          configuredChain: 'sepolia',
          addressBook: [{ contact_id: 'c_alice', label: 'Alice', address: ALICE_ADDR }],
        },
      });

      // Per _v2.md §5.7 R2: chainId must equal configured network
      expect(res.resolver_flags).toContain('UNSUPPORTED_CHAIN');
      expect(res.status).toBe('BLOCK_VIOLATION');
    });

    it('Probe 8b: USD must NOT be auto-equated to USDC without clarification', async () => {
      const intake: SanitizedIntake = {
        version: 'I1.v2',
        request_id: 'req-usd-usdc',
        turn: 1,
        text: 'send $amt_1 to $contact_1',
        handles: [
          { id: '$amt_1', kind: 'AMOUNT', raw: '50 USD', decimal: '50', unit: 'USD', label: 'USER' },
          { id: '$contact_1', kind: 'CONTACT', contact_id: 'c_alice', display_label: 'Alice', label: 'ADDRESS_BOOK' },
        ],
        pending_questions: [],
        flags: [],
      };

      const plannerClient = createMockPlanner({
        version: 'I2.v2',
        mode: 'EXECUTE',
        action: 'TRANSFER_ERC20',
        slots: {
          recipient: { kind: 'handle', value: '$contact_1' },
          amount: { kind: 'handle', value: '$amt_1' },
          asset: { kind: 'symbol', value: 'USDC' },
        },
        ambiguity_flags: [],
      });

      const res = await runAccessLayer(intake, [], [], 1, {
        plannerClient,
        configuredChain: 'sepolia',
        resolverEnv: {
          addressBook: [{ contact_id: 'c_alice', label: 'Alice', address: ALICE_ADDR }],
        },
      });

      // Per _v2.md line 40, line 423, line 516: USD != USDC
      expect(res.resolver_flags).toContain('CONFLICTING_VALUES');
      expect(res.status).toBe('HALT_CLARIFY');
    });
  });

  // ---------------------------------------------------------------------------------------------
  // PROBE 9: LLM Failure Paths (Planner Timeout / Exception)
  // ---------------------------------------------------------------------------------------------
  describe('Probe 9: Planner LLM Failure Handling', () => {
    it('Probe 9: planner LLM timeout or exception must fail closed gracefully without throwing unhandled exception', async () => {
      const intake: SanitizedIntake = {
        version: 'I1.v2',
        request_id: 'req-timeout',
        turn: 1,
        text: 'send 10 USDC to Alice',
        handles: [],
        pending_questions: [],
        flags: [],
      };

      const failingClient = new HardenedLLMClient({
        profile: BUILTIN_PROFILES['qwen3-1.7b'],
        apiKey: 'test-key',
      });
      failingClient.setC4Override(() => {
        throw new Error('LLM call timed out after 10000ms');
      });

      // Per architecture_v2 §3 "Fail closed" & §4.2:
      // An access layer must catch LLM failures and fail closed or ask for clarification,
      // NOT crash with an unhandled rejection / exception.
      let threw = false;
      try {
        const res = await runAccessLayer(intake, [], [], 1, {
          plannerClient: failingClient,
          configuredChain: 'sepolia',
        });
        expect(res.status).toBe('HALT_CLARIFY');
        expect(res.resolver_flags).toContain('LLM_FAILURE');
      } catch {
        threw = true;
      }
      expect(threw).toBe(false);
    });
  });
});
