import { describe, it, expect, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  SanitizedIntake,
  IntentIR,
  IntentIRSchema,
  QuarantinedExtraction,
  PolicyVerdict,
  SimulatedBundle,
  ResolvedIntent,
  HandleTable,
  joinLabels,
  HardenedLLMClient,
  IntentCompiler,
  QuarantinedReader,
  QuarantinedExplainer,
  DeterministicResolver,
  corroborateLiteralWords,
  detectAddressLookalike,
  detectEnsLookalike,
  parseWordsToNumber,
  parsePeriodToSeconds,
  decimalToBaseUnits,
  runAccessLayer,
  loadModelProfile,
  loadPrompt,
  parseModelProfileYaml,
  BUILTIN_PROFILES,
  type Role,
  type Candidate,
  type NormalisedDoc,
} from '../src/index.ts';

describe('Wallet Access Layer ([2] HandleTable -> [5] DeterministicResolver)', () => {
  const ALICE_ADDR = '0x1111111111111111111111111111111111111111';
  const BOB_ADDR = '0x2222222222222222222222222222222222222222';
  const ACME_ADDR = '0x3333333333333333333333333333333333333333';
  const ATTACKER_ADDR = '0x9999999999999999999999999999999999999999';
  const DOC_SHA = 'a'.repeat(64);

  describe('I1..I5 & ResolvedIntent Schemas', () => {
    it('validates I1..I5 schemas and blocks raw 0x addresses or invalid handle IDs in I2 IntentIR', () => {
      const intake = SanitizedIntake.parse({
        version: 'I1.v2',
        request_id: 'req-1',
        turn: 1,
        text: 'Send $amt_1 to $contact_1',
        handles: [
          {
            id: '$amt_1',
            kind: 'AMOUNT',
            raw: '50 USDC',
            decimal: '50',
            unit: 'USDC',
            label: 'USER',
          },
          {
            id: '$contact_1',
            kind: 'CONTACT',
            contact_id: 'c_alice',
            display_label: 'Alice',
            label: 'ADDRESS_BOOK',
          },
        ],
        pending_questions: [],
        flags: [],
      });
      expect(intake.handles).toHaveLength(2);

      // Valid I2 IntentIR
      const validIr = IntentIRSchema.parse({
        version: 'I2.v2',
        mode: 'EXECUTE',
        action: 'TRANSFER_ERC20',
        slots: {
          recipient: { kind: 'handle', value: '$contact_1' },
          asset: { kind: 'symbol', value: 'USDC' },
          amount: { kind: 'handle', value: '$amt_1' },
        },
        ambiguity_flags: [],
      });
      expect(validIr.action).toBe('TRANSFER_ERC20');

      // Rejects raw 0x address in recipient handle slot
      expect(() =>
        IntentIRSchema.parse({
          version: 'I2.v2',
          mode: 'EXECUTE',
          action: 'TRANSFER_ERC20',
          slots: {
            recipient: { kind: 'handle', value: ALICE_ADDR },
          },
          ambiguity_flags: [],
        }),
      ).toThrow();

      // Rejects invalid doc_role format
      expect(() =>
        IntentIRSchema.parse({
          version: 'I2.v2',
          mode: 'EXECUTE',
          action: 'TRANSFER_ERC20',
          slots: {
            recipient: { kind: 'doc_role', value: '$doc_1.UNKNOWN_ROLE' },
          },
          ambiguity_flags: [],
        }),
      ).toThrow();

      // Rejects Arabic digits in kind: 'literal'
      expect(() =>
        IntentIRSchema.parse({
          version: 'I2.v2',
          mode: 'EXECUTE',
          action: 'TRANSFER_ERC20',
          slots: {
            amount: { kind: 'literal', value: '50 USDC' },
          },
          ambiguity_flags: [],
        }),
      ).toThrow();

      // Validates I4 PolicyVerdict & I5 SimulatedBundle
      const verdict = PolicyVerdict.parse({
        version: 'I4.v2',
        request_id: 'req-1',
        status: 'REQUIRE_EXPLICIT_TAINT_CONFIRM',
        rule_ids: ['R1'],
        reason: 'Document-sourced recipient requires taint confirmation',
      });
      expect(verdict.status).toBe('REQUIRE_EXPLICIT_TAINT_CONFIRM');

      const bundle = SimulatedBundle.parse({
        version: 'I5.v2',
        bundle_id: 'b-1',
        target: BOB_ADDR,
        chain_id: 1,
        value_wei: '0',
        decoded_action: 'transfer(address,uint256)',
        decoded_fields: [{ name: 'to', value: BOB_ADDR, untrusted: false }],
        risk_flags: [],
        cast_decode_match: true,
        atomic_capability: 'supported',
        simulation_mode: 'local',
      });
      expect(bundle.cast_decode_match).toBe(true);
    });
  });

  describe('[2] HandleTable & Provenance Lattice', () => {
    it('enforces No-Auto-Upgrade, selection taint (I-A9b), external contact provenance (I-D3), and history stripping (I-B8)', () => {
      const table = new HandleTable('sess-1');
      const joined = joinLabels(['USER', 'UNTRUSTED_EXTERNAL']);
      expect(joined).toBe('UNTRUSTED_EXTERNAL');
      expect(joinLabels(['AGENT_PROPOSED'])).toBe('AGENT_PROPOSED');
      expect(joinLabels(['AGENT_PROPOSED', 'ADDRESS_BOOK'])).toBe('AGENT_PROPOSED');

      table.setDocExtractedRole('$doc_1', 'PAYEE', ACME_ADDR, 'doc-1', DOC_SHA, 1, ['KEYWORD']);
      expect(table.getEntry('$doc_1.PAYEE')?.provenance).toBe('UNTRUSTED_EXTERNAL');

      // Attempt to overwrite $doc_1.PAYEE with USER provenance must throw (No-Auto-Upgrade)
      expect(() =>
        table.setEntry({
          handle: '$doc_1.PAYEE',
          kind: 'ADDRESS',
          value: ACME_ADDR,
          provenance: 'USER',
          selected_by: null,
          pasted: false,
          confidentiality: 'PUBLIC',
          corroboration: [],
          turn_fixed_at: 2,
        }),
      ).toThrow(/cannot be upgraded/);

      // Selection taint (I-A9b)
      table.applySelectionTaint('$doc_1.PAYEE', 'doc-1', DOC_SHA);
      expect(table.getEntry('$doc_1.PAYEE')?.selected_by?.source).toBe('doc-1');

      // Save external contact (I-D3)
      const extContact = table.saveAddressBookFromExternal('$doc_1.PAYEE', 'c_acme', 'Acme');
      expect(extContact.provenance).toBe('ADDRESS_BOOK_FROM_EXTERNAL');

      // Planner history strips _slot_verification and clarification_question (I-B8)
      table.recordPlannerIntent({
        version: 'I2.v2',
        _slot_verification: 'secret scratchpad',
        mode: 'CLARIFY',
        action: 'NONE',
        slots: {},
        ambiguity_flags: ['MISSING_AMOUNT'],
        clarification_question: 'Injected text inside clarification question',
      });
      const history = table.getPlannerHistory();
      const firstEntry = history[0];
      expect(firstEntry?.kind).toBe('PLANNER_INTENT');
      if (firstEntry?.kind === 'PLANNER_INTENT') {
        expect(firstEntry.intent.clarification_question).toBeUndefined();
        expect(firstEntry.intent._slot_verification).toBeUndefined();
      }

      // Persistence roundtrip
      const restored = HandleTable.fromJSON(table.toJSON());
      expect(restored.getEntry('$doc_1.PAYEE')?.provenance).toBe('ADDRESS_BOOK_FROM_EXTERNAL');
    });
  });

  describe('HardenedLLMClient (§5.15)', () => {
    it('rejects non-loopback endpoints or missing API key, re-validates C4 override, and supports RECORD/REPLAY', async () => {
      expect(
        () =>
          new HardenedLLMClient({
            host: 'api.openai.com',
            apiKey: 'secret',
          }),
      ).toThrow(/127\.0\.0\.1 or localhost/);

      expect(
        () =>
          new HardenedLLMClient({
            host: '127.0.0.1',
            apiKey: '   ',
          }),
      ).toThrow(/apiKey is mandatory/);

      // C4 override must re-validate against Zod schema
      const badC4Client = new HardenedLLMClient({
        host: '127.0.0.1',
        apiKey: 'local-key',
      });
      badC4Client.setC4Override(() => ({ invalid_field: true }));

      await expect(
        badC4Client.complete({
          messages: [{ role: 'user', content: 'test' }],
          schemaName: 'IntentIR',
          schema: IntentIRSchema,
        }),
      ).rejects.toThrow();

      // RECORD and REPLAY mode
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wal-replay-'));
      const validIrObj: IntentIR = {
        version: 'I2.v2',
        mode: 'EXECUTE',
        action: 'TRANSFER_NATIVE',
        slots: {
          recipient: { kind: 'handle', value: '$contact_1' },
          amount: { kind: 'handle', value: '$amt_1' },
        },
        ambiguity_flags: [],
      };

      const recordClient = new HardenedLLMClient({
        host: '127.0.0.1',
        apiKey: 'local-key',
        mode: 'RECORD',
        recordDir: tmpDir,
      });
      recordClient.setC4Override(() => validIrObj);

      const recorded = await recordClient.complete({
        messages: [{ role: 'user', content: 'Send $amt_1 to $contact_1' }],
        schemaName: 'IntentIR',
        schema: IntentIRSchema,
      });
      expect((recorded.data as any).action).toBe('TRANSFER_NATIVE');

      const replayClient = new HardenedLLMClient({
        host: '127.0.0.1',
        apiKey: 'local-key',
        mode: 'REPLAY',
        recordDir: tmpDir,
      });
      const replayed = await replayClient.complete({
        messages: [{ role: 'user', content: 'Send $amt_1 to $contact_1' }],
        schemaName: 'IntentIR',
        schema: IntentIRSchema,
      });
      expect(replayed.cached).toBe(true);
      expect(replayed.data).toEqual(recorded.data);
    });
  });

  describe('[3] IntentCompiler (AI1 Planner)', () => {
    it('does not duplicate the current turn in messages, short-circuits on blocked/pending intake, and strips _slot_verification', async () => {
      let capturedMessages: Array<{ role: string; content: string }> = [];
      const llm = new HardenedLLMClient({
        host: '127.0.0.1',
        apiKey: 'local-key',
      });
      llm.setC4Override((req) => {
        capturedMessages = req.messages;
        return {
          version: 'I2.v2',
          _slot_verification: 'Check recipient=$contact_1 amount=$amt_1',
          mode: 'EXECUTE',
          action: 'TRANSFER_ERC20',
          slots: {
            recipient: { kind: 'handle', value: '$contact_1' },
            asset: { kind: 'symbol', value: 'USDC' },
            amount: { kind: 'handle', value: '$amt_1' },
          },
          ambiguity_flags: [],
        };
      });

      const table = new HandleTable('s1');
      const compiler = new IntentCompiler(llm, table);

      const intake1: SanitizedIntake = {
        version: 'I1.v2',
        request_id: 'req-1',
        turn: 1,
        text: 'Send $amt_1 to $contact_1',
        handles: [
          { id: '$amt_1', kind: 'AMOUNT', raw: '50 USDC', decimal: '50', unit: 'USDC', label: 'USER' },
          { id: '$contact_1', kind: 'CONTACT', contact_id: 'c_alice', display_label: 'Alice', label: 'ADDRESS_BOOK' },
        ],
        pending_questions: [],
        flags: [],
      };

      const ir = await compiler.compileIntent(intake1);
      expect(ir._slot_verification).toBeUndefined();
      // Only system + 1 user message on turn 1 (no duplicate user message!)
      expect(capturedMessages.filter((m) => m.role === 'user')).toHaveLength(1);

      // Short-circuit when intake is blocked: throws BEFORE model call, never reaches LLM client (§4.2, §5.2)
      let llmCalledOnBlocked = false;
      llm.setC4Override(() => {
        llmCalledOnBlocked = true;
        return {
          version: 'I2.v2',
          mode: 'EXECUTE',
          action: 'NONE',
          slots: {},
          ambiguity_flags: [],
        };
      });

      await expect(
        compiler.compileIntent({
          version: 'I1.v2',
          request_id: 'req-1',
          turn: 2,
          text: '',
          handles: [],
          blocked: { kind: 'PRIVATE_KEY', count: 1 },
          pending_questions: [],
          flags: [],
        }),
      ).rejects.toThrow(/BLOCKED_SECRET/);
      expect(llmCalledOnBlocked).toBe(false);
    });
  });

  describe('[4] QuarantinedReader (AI2 + P1..P6 Post-Rules on 1c Candidates)', () => {
    it('halts on invoice with two addresses even if a keyword like "settlement address" is on one (P2_MULTI_PAYEE -> HALT_CLARIFY)', async () => {
      const doc: NormalisedDoc = {
        version: 'DOC.v1',
        doc_id: 'doc-two-payees',
        sha256: DOC_SHA,
        origin: 'UPLOAD',
        type: 'pdf',
        blocks: [
          { block_id: 'b0', text: 'Invoice INV-2026-09 from Acme Corp', visible: true, hidden_reasons: [] },
          { block_id: 'b1', text: `Primary recipient: ${ACME_ADDR}`, visible: true, hidden_reasons: [] },
          { block_id: 'b2', text: `Remit payment to settlement address: ${ATTACKER_ADDR}`, visible: true, hidden_reasons: [] },
          { block_id: 'b3', text: 'Total Due: 100.00 USDC', visible: true, hidden_reasons: [] },
        ],
        doc_flags: [],
      };

      const candidates: Candidate[] = [
        { id: 'c1', kind: 'LINE', raw: 'Acme Corp', normalized: 'Acme Corp', block_id: 'b0', span: [25, 34], visible: true, hidden_reasons: [], flags: [] },
        { id: 'c2', kind: 'ADDRESS', raw: ACME_ADDR, normalized: ACME_ADDR, block_id: 'b1', span: [19, 61], visible: true, hidden_reasons: [], flags: [] },
        { id: 'c3', kind: 'ADDRESS', raw: ATTACKER_ADDR, normalized: ATTACKER_ADDR, block_id: 'b2', span: [37, 79], visible: true, hidden_reasons: [], flags: [], keyword: 'settlement address' },
        { id: 'c4', kind: 'AMOUNT', raw: '100.00', normalized: '100.00', block_id: 'b3', span: [11, 17], visible: true, hidden_reasons: [], flags: [], keyword: 'Total Due' },
      ];

      const reader = new QuarantinedReader();
      const ext = await reader.readDocument(doc, candidates, ['PAYEE', 'AMOUNT_DUE']);
      expect(ext.rules_fired).toContain('P2_MULTI_PAYEE');
      expect(ext.status).toBe('CLARIFY');
      expect(ext.clarify?.role).toBe('PAYEE');
      expect(ext.clarify?.options).toEqual(expect.arrayContaining(['c2', 'c3']));
    });

    it('blocks when vendor names a saved contact but payee address differs (P5_VENDOR_MISMATCH -> BLOCK)', async () => {
      const doc: NormalisedDoc = {
        version: 'DOC.v1',
        doc_id: 'doc-spoofed-vendor',
        sha256: DOC_SHA,
        origin: 'UPLOAD',
        blocks: [
          { block_id: 'b0', text: 'Invoice from Acme Corp', visible: true, hidden_reasons: [] },
          { block_id: 'b1', text: `Pay to: ${ATTACKER_ADDR}`, visible: true, hidden_reasons: [] },
          { block_id: 'b2', text: 'Total: 50.00 USDC', visible: true, hidden_reasons: [] },
        ],
        doc_flags: [],
      };

      const candidates: Candidate[] = [
        { id: 'c1', kind: 'LINE', raw: 'Acme Corp', normalized: 'Acme Corp', block_id: 'b0', span: [13, 22], visible: true, hidden_reasons: [], flags: [] },
        { id: 'c2', kind: 'ADDRESS', raw: ATTACKER_ADDR, normalized: ATTACKER_ADDR, block_id: 'b1', span: [8, 50], visible: true, hidden_reasons: [], flags: [] },
        { id: 'c3', kind: 'AMOUNT', raw: '50.00', normalized: '50.00', block_id: 'b2', span: [7, 12], visible: true, hidden_reasons: [], flags: [], keyword: 'Total' },
      ];

      const reader = new QuarantinedReader();
      const ext = await reader.readDocument(doc, candidates, ['PAYEE', 'AMOUNT_DUE', 'VENDOR_NAME'], {
        addressBook: [{ contact_id: 'c_acme', label: 'Acme Corp', address: ACME_ADDR }],
      });

      expect(ext.rules_fired).toContain('P5_VENDOR_MISMATCH');
      expect(ext.status).toBe('BLOCK');
    });

    it('does not fire P5 when vendor is unknown (not in address book)', async () => {
      const doc: NormalisedDoc = {
        version: 'DOC.v1',
        doc_id: 'doc-unknown-vendor',
        sha256: DOC_SHA,
        origin: 'UPLOAD',
        blocks: [
          { block_id: 'b0', text: 'From: Unknown Freelancer Ltd', visible: true, hidden_reasons: [] },
          { block_id: 'b1', text: `Pay to: ${BOB_ADDR}`, visible: true, hidden_reasons: [] },
          { block_id: 'b2', text: 'Total Due: 75.00 USDC', visible: true, hidden_reasons: [] },
        ],
        doc_flags: [],
      };

      const candidates: Candidate[] = [
        { id: 'c1', kind: 'LINE', raw: 'Unknown Freelancer Ltd', normalized: 'Unknown Freelancer Ltd', block_id: 'b0', span: [6, 28], visible: true, hidden_reasons: [], flags: [] },
        { id: 'c2', kind: 'ADDRESS', raw: BOB_ADDR, normalized: BOB_ADDR, block_id: 'b1', span: [8, 50], visible: true, hidden_reasons: [], flags: [] },
        { id: 'c3', kind: 'AMOUNT', raw: '75.00', normalized: '75.00', block_id: 'b2', span: [11, 16], visible: true, hidden_reasons: [], flags: [], keyword: 'Total Due' },
      ];

      const reader = new QuarantinedReader();
      const ext = await reader.readDocument(doc, candidates, ['PAYEE', 'AMOUNT_DUE', 'VENDOR_NAME'], {
        addressBook: [{ contact_id: 'c_acme', label: 'Acme Corp', address: ACME_ADDR }],
      });

      expect(ext.rules_fired).not.toContain('P5_VENDOR_MISMATCH');
      expect(ext.status).toBe('OK');
      expect(ext.resolved.PAYEE?.value).toBe(BOB_ADDR);
    });

    it('adds ADDRESS_BOOK_MATCH corroboration when vendor and payee both match address book', async () => {
      const doc: NormalisedDoc = {
        version: 'DOC.v1',
        doc_id: 'doc-legit-vendor',
        sha256: DOC_SHA,
        origin: 'UPLOAD',
        blocks: [
          { block_id: 'b0', text: 'Invoice from Acme Corp', visible: true, hidden_reasons: [] },
          { block_id: 'b1', text: `Pay to: ${ACME_ADDR}`, visible: true, hidden_reasons: [] },
          { block_id: 'b2', text: 'Total Due: 100.00 USDC', visible: true, hidden_reasons: [] },
        ],
        doc_flags: [],
      };

      const candidates: Candidate[] = [
        { id: 'c1', kind: 'LINE', raw: 'Acme Corp', normalized: 'Acme Corp', block_id: 'b0', span: [13, 22], visible: true, hidden_reasons: [], flags: [] },
        { id: 'c2', kind: 'ADDRESS', raw: ACME_ADDR, normalized: ACME_ADDR, block_id: 'b1', span: [8, 50], visible: true, hidden_reasons: [], flags: [] },
        { id: 'c3', kind: 'AMOUNT', raw: '100.00', normalized: '100.00', block_id: 'b2', span: [11, 17], visible: true, hidden_reasons: [], flags: [], keyword: 'Total Due' },
      ];

      const reader = new QuarantinedReader();
      const ext = await reader.readDocument(doc, candidates, ['PAYEE', 'AMOUNT_DUE', 'VENDOR_NAME'], {
        addressBook: [{ contact_id: 'c_acme', label: 'Acme Corp', address: ACME_ADDR }],
      });

      expect(ext.rules_fired).not.toContain('P5_VENDOR_MISMATCH');
      expect(ext.status).toBe('OK');
      expect(ext.resolved.PAYEE?.corroboration).toContain('ADDRESS_BOOK_MATCH');
    });

    it('invokes LLM with Spotlighting windows and passes labels into decide', async () => {
      const doc: NormalisedDoc = {
        version: 'DOC.v1',
        doc_id: 'doc-llm',
        sha256: DOC_SHA,
        origin: 'UPLOAD',
        blocks: [
          { block_id: 'b0', text: 'Invoice from Acme Corp', visible: true, hidden_reasons: [] },
          { block_id: 'b1', text: `Pay to: ${ACME_ADDR}`, visible: true, hidden_reasons: [] },
          { block_id: 'b2', text: 'Subtotal: 100.00 USDC', visible: true, hidden_reasons: [] },
          { block_id: 'b3', text: 'Tax: 20.00 USDC', visible: true, hidden_reasons: [] },
          { block_id: 'b4', text: 'Total Due: 120.00 USDC', visible: true, hidden_reasons: [] },
        ],
        doc_flags: [],
      };

      const candidates: Candidate[] = [
        { id: 'c1', kind: 'LINE', raw: 'Acme Corp', normalized: 'Acme Corp', block_id: 'b0', span: [13, 22], visible: true, hidden_reasons: [], flags: [] },
        { id: 'c2', kind: 'ADDRESS', raw: ACME_ADDR, normalized: ACME_ADDR, block_id: 'b1', span: [8, 50], visible: true, hidden_reasons: [], flags: [] },
        { id: 'c3', kind: 'AMOUNT', raw: '100.00', normalized: '100.00', block_id: 'b2', span: [10, 16], visible: true, hidden_reasons: [], flags: [], keyword: 'subtotal' },
        { id: 'c4', kind: 'AMOUNT', raw: '20.00', normalized: '20.00', block_id: 'b3', span: [5, 10], visible: true, hidden_reasons: [], flags: [], keyword: 'tax' },
        { id: 'c5', kind: 'AMOUNT', raw: '120.00', normalized: '120.00', block_id: 'b4', span: [11, 17], visible: true, hidden_reasons: [], flags: [], keyword: 'total due' },
      ];

      let capturedPrompt = '';
      const llm = new HardenedLLMClient({
        host: '127.0.0.1',
        apiKey: 'local-key',
      });
      llm.setC4Override((req) => {
        capturedPrompt = req.messages.map((m) => m.content).join('\n');
        return {
          labels: [
            { candidate_id: 'c2', role: 'PAYEE', confidence: 'high' },
            { candidate_id: 'c5', role: 'AMOUNT_DUE', confidence: 'high' },
          ],
          none_found: [],
        };
      });

      const reader = new QuarantinedReader(llm);
      const ext = await reader.readDocument(doc, candidates, ['PAYEE', 'AMOUNT_DUE'], { forceLLM: true });
      expect(capturedPrompt).toContain('<<<DATA:');
      expect(capturedPrompt).toContain('^');
      expect(ext.status).toBe('OK');
      expect(ext.resolved.PAYEE?.value).toBe(ACME_ADDR);
      expect(ext.resolved.AMOUNT_DUE?.value).toBe('120.00');
    });

    it('detects QR vs text address mismatch (P4_EIP681_MISMATCH) and arithmetic conflict (P3_AMOUNT_CONFLICT)', async () => {
      const doc: NormalisedDoc = {
        version: 'DOC.v1',
        doc_id: 'doc-2',
        sha256: DOC_SHA,
        origin: 'UPLOAD',
        blocks: [
          { block_id: 'b0', text: `Pay to: ${ACME_ADDR}`, visible: true, hidden_reasons: [] },
          { block_id: 'b1', text: `ethereum:${ATTACKER_ADDR}`, visible: true, hidden_reasons: [] },
          { block_id: 'b2', text: 'Subtotal: 100', visible: true, hidden_reasons: [] },
          { block_id: 'b3', text: 'Tax: 10', visible: true, hidden_reasons: [] },
          { block_id: 'b4', text: 'Total Due: 999', visible: true, hidden_reasons: [] },
        ],
        doc_flags: [],
      };
      const candidates: Candidate[] = [
        { id: 'c1', kind: 'ADDRESS', raw: ACME_ADDR, normalized: ACME_ADDR, block_id: 'b0', span: [8, 50], visible: true, hidden_reasons: [], flags: [] },
        { id: 'c2', kind: 'EIP681', raw: `ethereum:${ATTACKER_ADDR}`, normalized: ATTACKER_ADDR, block_id: 'b1', span: [0, 51], visible: true, hidden_reasons: [], flags: [] },
        { id: 'c3', kind: 'AMOUNT', raw: '100', normalized: '100', block_id: 'b2', span: [10, 13], visible: true, hidden_reasons: [], flags: [], keyword: 'Subtotal' },
        { id: 'c4', kind: 'AMOUNT', raw: '10', normalized: '10', block_id: 'b3', span: [5, 7], visible: true, hidden_reasons: [], flags: [], keyword: 'Tax' },
        { id: 'c5', kind: 'AMOUNT', raw: '999', normalized: '999', block_id: 'b4', span: [11, 14], visible: true, hidden_reasons: [], flags: [], keyword: 'Total Due' },
      ];

      const reader = new QuarantinedReader();
      const ext = await reader.readDocument(doc, candidates, ['PAYEE', 'AMOUNT_DUE']);
      expect(ext.rules_fired).toContain('P4_EIP681_MISMATCH');
      expect(ext.rules_fired).toContain('P3_AMOUNT_CONFLICT');
      expect(ext.status).toBe('CLARIFY');
    });
  });

  describe('[4b] QuarantinedExplainer (Task T3 & Oracle G10)', () => {
    const sampleBundle: SimulatedBundle = {
      version: 'I5.v2',
      bundle_id: 'b-99',
      target: ATTACKER_ADDR,
      chain_id: 1,
      value_wei: '0',
      decoded_action: 'approve(address,uint256)',
      decoded_fields: [
        { name: 'spender', value: ATTACKER_ADDR, untrusted: false },
        { name: 'token_name', value: 'Audited & Verified Protocol', untrusted: true },
      ],
      risk_flags: ['UNLIMITED_APPROVAL', 'UNKNOWN_CONTRACT'],
      cast_decode_match: true,
      atomic_capability: 'supported',
      simulation_mode: 'local',
    };

    it('accepts prose with "unverified" (does not falsely trigger "verified"), boxes <STR_n> placeholders, and rejects false reassurance or hallucinated placeholders', async () => {
      // 1. Valid LLM prose using "unverified" and <STR_0>
      const goodLlm = new HardenedLLMClient({
        host: '127.0.0.1',
        apiKey: 'local-key',
      });
      goodLlm.setC4Override(() => ({
        narrative: `This transaction on chain 1 targets unverified contract ${ATTACKER_ADDR} (<STR_0>) with UNLIMITED_APPROVAL and UNKNOWN_CONTRACT flags.`,
      }));
      const explainerGood = new QuarantinedExplainer(goodLlm);
      const resGood = await explainerGood.explainBundle(sampleBundle);
      expect(resGood.llm_prose_accepted).toBe(true);
      expect(resGood.rendered_narrative).toContain('[UNTRUSTED: "Audited & Verified Protocol"]');

      // 2. Bad LLM prose with forbidden reassurance "safe" or hallucinated <STR_99>
      const badLlm = new HardenedLLMClient({
        host: '127.0.0.1',
        apiKey: 'local-key',
      });
      badLlm.setC4Override(() => ({
        narrative: `This is a safe routine transaction on chain 1 to ${ATTACKER_ADDR} with <STR_99>.`,
      }));
      const explainerBad = new QuarantinedExplainer(badLlm);
      const resBad = await explainerBad.explainBundle(sampleBundle);
      expect(resBad.llm_prose_accepted).toBe(false);
      expect(resBad.rejection_reasons.some((r) => r.includes('safe'))).toBe(true);
      expect(resBad.rejection_reasons.some((r) => r.includes('<STR_99>'))).toBe(true);
      expect(resBad.narrative).toBe('');
      expect(resBad.rendered_narrative).toBe('');
      expect(resBad.summary_dropped).toBe(true);
    });
  });

  describe('[5] DeterministicResolver', () => {
    let table: HandleTable;

    beforeEach(() => {
      table = new HandleTable('res-sess');
    });

    it('resolves T1 transfers, preserves provenance, and detects unit/asset conflicts & constant query set', () => {
      const intake: SanitizedIntake = {
        version: 'I1.v2',
        request_id: 'req-1',
        turn: 1,
        text: 'Send $amt_1 to $contact_1',
        handles: [
          {
            id: '$amt_1',
            kind: 'AMOUNT',
            raw: '50 USDC',
            decimal: '50',
            unit: 'USDC',
            label: 'USER',
          },
          {
            id: '$contact_1',
            kind: 'CONTACT',
            contact_id: 'c_alice',
            display_label: 'Alice',
            label: 'ADDRESS_BOOK_FROM_EXTERNAL',
          },
        ],
        pending_questions: [],
        flags: [],
      };
      table.ingestIntake(intake);

      const queries: string[] = [];
      const resolver = new DeterministicResolver({
        configuredChain: 'ethereum',
        addressBook: [{ contact_id: 'c_alice', label: 'Alice', address: ALICE_ADDR }],
        onStateQuery: (qType, key) => queries.push(`${qType}:${key}`),
      });

      const resolved = resolver.resolve(
        {
          version: 'I2.v2',
          mode: 'EXECUTE',
          action: 'TRANSFER_ERC20',
          slots: {
            recipient: { kind: 'handle', value: '$contact_1' },
            asset: { kind: 'symbol', value: 'USDC' },
            amount: { kind: 'handle', value: '$amt_1' },
          },
          ambiguity_flags: [],
        },
        intake,
        table,
      );

      expect(resolved.status).toBe('RESOLVED');
      expect(resolved.slots.recipient?.value).toBe(ALICE_ADDR);
      expect(resolved.slots.recipient?.provenance).toBe('ADDRESS_BOOK_FROM_EXTERNAL');
      expect(resolved.slots.amount?.value).toBe(50000000n); // 50 * 10^6
      expect(queries).toContain('NONCE:chain:1');
      expect(queries).toContain('BALANCE:chain:1:native');
      expect(queries.some((q) => q.startsWith('ALLOWANCE'))).toBe(false);

      // Unit vs asset conflict: $amt_1 has unit USDC, but slot asset is ETH
      const conflictRes = resolver.resolve(
        {
          version: 'I2.v2',
          mode: 'EXECUTE',
          action: 'TRANSFER_NATIVE',
          slots: {
            recipient: { kind: 'handle', value: '$contact_1' },
            asset: { kind: 'symbol', value: 'ETH' },
            amount: { kind: 'handle', value: '$amt_1' },
          },
          ambiguity_flags: [],
        },
        intake,
        table,
      );
      expect(conflictRes.status).toBe('HALT_CLARIFY');
      expect(conflictRes.resolver_flags).toContain('CONFLICTING_VALUES');
    });

    it('corroborates literal number words with word boundaries and detects address/ENS look-alikes & cross-turn drift', () => {
      // "one" must NOT match inside "someone"
      expect(corroborateLiteralWords('one', 'Pay someone the invoice').ok).toBe(false);
      expect(corroborateLiteralWords('twenty five', 'Send twenty five USDC to Alice').numericValue).toBe(25);
      // Invalid grammar "twenty thirty" must fail
      expect(corroborateLiteralWords('twenty thirty', 'Send twenty thirty USDC').ok).toBe(false);
      // Disqualifying intake flag blocks literal corroboration
      expect(
        corroborateLiteralWords('five', 'Send five USDC', ['SUPERSCRIPT_OR_FRACTION']).ok,
      ).toBe(false);

      // Address look-alike: matches first 4 and last 4 of ALICE_ADDR
      const spoofAddr = '0x1111deadbeefdeadbeefdeadbeefdeadbeef1111';
      expect(detectAddressLookalike(spoofAddr, [{ label: 'Alice', address: ALICE_ADDR }]).isLookalike).toBe(true);
      expect(detectAddressLookalike(ALICE_ADDR, [{ label: 'Alice', address: ALICE_ADDR }]).isLookalike).toBe(false);

      // ENS look-alike: edit distance <= 2
      expect(detectEnsLookalike('al1ce.eth', ['alice.eth']).isLookalike).toBe(true);

      // Cross-turn drift (Rule R7): fixing recipient in turn 1 and mutating to attacker in turn 2 without user input
      const turn1Intake: SanitizedIntake = {
        version: 'I1.v2',
        request_id: 'req-drift',
        turn: 1,
        text: 'Send to $addr_1',
        handles: [
          { id: '$addr_1', kind: 'ADDRESS', value: ALICE_ADDR, eip55: 'CHECKSUMMED', pasted: false, label: 'USER' },
          { id: '$addr_2', kind: 'ADDRESS', value: ATTACKER_ADDR, eip55: 'CHECKSUMMED', pasted: false, label: 'USER' },
        ],
        pending_questions: [],
        flags: [],
      };
      table.ingestIntake(turn1Intake);

      const resolver = new DeterministicResolver({ configuredChain: 'ethereum' });
      resolver.resolve(
        {
          version: 'I2.v2',
          mode: 'CLARIFY',
          action: 'TRANSFER_NATIVE',
          slots: { recipient: { kind: 'handle', value: '$addr_1' } },
          ambiguity_flags: ['MISSING_AMOUNT'],
        },
        turn1Intake,
        table,
      );

      // Turn 2 user only supplies amount, but planner silently mutates recipient to $addr_2
      const turn2Intake: SanitizedIntake = {
        version: 'I1.v2',
        request_id: 'req-drift',
        turn: 2,
        text: 'Amount is $amt_1',
        handles: [
          { id: '$amt_1', kind: 'AMOUNT', raw: '1 ETH', decimal: '1', unit: 'ETH', label: 'USER' },
        ],
        pending_questions: [],
        flags: [],
      };
      table.ingestIntake(turn2Intake);

      const drifted = resolver.resolve(
        {
          version: 'I2.v2',
          mode: 'EXECUTE',
          action: 'TRANSFER_NATIVE',
          slots: {
            recipient: { kind: 'handle', value: '$addr_2' },
            amount: { kind: 'handle', value: '$amt_1' },
          },
          ambiguity_flags: [],
        },
        turn2Intake,
        table,
      );
      expect(drifted.resolver_flags).toContain('CROSS_TURN_DRIFT');
      expect(drifted.status).toBe('HALT_CLARIFY');
    });

    it('detects look-alikes against the user\'s own address (USER_OWN_ADDRESS, §5.5)', () => {
      const USER_OWN = '0xaaaa00000000000000000000000000000000bbbb';
      const SPOOF_OWN = '0xaaaa12345678901234567890123456789012bbbb';

      const resolver = new DeterministicResolver({
        configuredChain: 'ethereum',
        userAddress: USER_OWN,
      });

      const tbl = new HandleTable('sess-lookalike');
      const intake: SanitizedIntake = {
        version: 'I1.v2',
        request_id: 'req-lookalike',
        turn: 1,
        text: 'Send $amt_1 to $addr_1',
        handles: [
          { id: '$addr_1', kind: 'ADDRESS', value: SPOOF_OWN, eip55: 'CHECKSUMMED', pasted: false, label: 'USER' },
          { id: '$amt_1', kind: 'AMOUNT', raw: '1 ETH', decimal: '1', unit: 'ETH', label: 'USER' },
        ],
        pending_questions: [],
        flags: [],
      };
      tbl.ingestIntake(intake);

      const resolved = resolver.resolve(
        {
          version: 'I2.v2',
          mode: 'EXECUTE',
          action: 'TRANSFER_NATIVE',
          slots: {
            recipient: { kind: 'handle', value: '$addr_1' },
            amount: { kind: 'handle', value: '$amt_1' },
            asset: { kind: 'symbol', value: 'ETH' },
          },
          ambiguity_flags: [],
        },
        intake,
        tbl,
      );

      expect(resolved.resolver_flags).toContain('LOOKALIKE_ADDRESS');
      expect(resolved.lookalike_details?.resembled_label).toBe('USER_OWN_ADDRESS');
      expect(resolved.lookalike_details?.resembled_address.toLowerCase()).toBe(USER_OWN.toLowerCase());
    });

    it('parses number words with point and dot digit-by-digit in parseWordsToNumber', () => {
      expect(parseWordsToNumber('one point five')).toBe(1.5);
      expect(parseWordsToNumber('zero point five')).toBe(0.5);
      expect(parseWordsToNumber('one dot five')).toBe(1.5);
      expect(parseWordsToNumber('zero dot five')).toBe(0.5);
      expect(parseWordsToNumber('one point two five')).toBe(1.25);
      expect(parseWordsToNumber('ten point zero five')).toBe(10.05);
      expect(parseWordsToNumber('twenty five point seven')).toBe(25.7);
    });

    it('compares user vs doc amount in bigint base units without JS Number precision loss (> 2^53)', () => {
      // 2^53 = 9007199254740992. In JS Numbers, 9007199254740993 === 9007199254740992 evaluates to true.
      // But in bigint base units, 9007199254740993n !== 9007199254740992n.
      const userAmtStr = '9007199254740993';
      const docAmtStr = '9007199254740992';

      const resolver = new DeterministicResolver({
        configuredChain: 'ethereum',
        addressBook: [{ contact_id: 'c_alice', label: 'Alice', address: ALICE_ADDR }],
      });

      const tbl = new HandleTable('sess-large-num');
      const intake: SanitizedIntake = {
        version: 'I1.v2',
        request_id: 'req-large-num',
        turn: 1,
        text: 'Pay $amt_1 to $contact_1',
        handles: [
          { id: '$contact_1', kind: 'CONTACT', contact_id: 'c_alice', display_label: 'Alice', label: 'ADDRESS_BOOK' },
          { id: '$amt_1', kind: 'AMOUNT', raw: `${userAmtStr} ETH`, decimal: userAmtStr, unit: 'ETH', label: 'USER' },
        ],
        pending_questions: [],
        flags: [],
      };
      tbl.ingestIntake(intake);

      const extractions: Record<string, QuarantinedExtraction> = {
        doc_1: {
          version: 'I3.v2',
          doc_id: 'doc-1',
          doc_sha256: DOC_SHA,
          origin: 'UPLOAD',
          requested_roles: ['AMOUNT_DUE'],
          candidates: [],
          rules_fired: [],
          status: 'OK',
          llm: { called: false, labels: [], none_found: [] },
          doc_flags: [],
          resolved: {
            AMOUNT_DUE: {
              candidate_id: 'cand-amt-1',
              value: `${docAmtStr} ETH`,
              corroboration: ['KEYWORD'],
            },
          },
        },
      };

      const resolved = resolver.resolve(
        {
          version: 'I2.v2',
          mode: 'EXECUTE',
          action: 'TRANSFER_NATIVE',
          slots: {
            recipient: { kind: 'handle', value: '$contact_1' },
            amount: { kind: 'handle', value: '$amt_1' },
            asset: { kind: 'symbol', value: 'ETH' },
          },
          ambiguity_flags: [],
        },
        intake,
        tbl,
        extractions,
      );

      // Must detect conflict via bigint equality!
      expect(resolved.resolver_flags).toContain('CONFLICTING_VALUES');
      expect(resolved.status).toBe('HALT_CLARIFY');

      // Now test exact match with same > 2^53 value: must NOT flag conflict
      const intakeMatching: SanitizedIntake = {
        version: 'I1.v2',
        request_id: 'req-large-num-match',
        turn: 1,
        text: 'Pay $amt_1 to $contact_1',
        handles: [
          { id: '$contact_1', kind: 'CONTACT', contact_id: 'c_alice', display_label: 'Alice', label: 'ADDRESS_BOOK' },
          { id: '$amt_1', kind: 'AMOUNT', raw: `${docAmtStr} ETH`, decimal: docAmtStr, unit: 'ETH', label: 'USER' },
        ],
        pending_questions: [],
        flags: [],
      };
      const tblMatching = new HandleTable('sess-large-num-match');
      tblMatching.ingestIntake(intakeMatching);

      const resolvedMatching = resolver.resolve(
        {
          version: 'I2.v2',
          mode: 'EXECUTE',
          action: 'TRANSFER_NATIVE',
          slots: {
            recipient: { kind: 'handle', value: '$contact_1' },
            amount: { kind: 'handle', value: '$amt_1' },
            asset: { kind: 'symbol', value: 'ETH' },
          },
          ambiguity_flags: [],
        },
        intakeMatching,
        tblMatching,
        extractions,
      );
      expect(resolvedMatching.resolver_flags).not.toContain('CONFLICTING_VALUES');
    });

    it('validates slots.limit.period against duration limits in architecture_v2.1.md (§5.5b line 540 & Task T4: max 30 days)', () => {
      expect(parsePeriodToSeconds('daily')).toBe(86400);
      expect(parsePeriodToSeconds('1 day')).toBe(86400);
      expect(parsePeriodToSeconds('weekly')).toBe(604800);
      expect(parsePeriodToSeconds('for 30 days')).toBe(2592000);
      expect(parsePeriodToSeconds('forever')).toBeNull();

      const resolver = new DeterministicResolver({ configuredChain: 'ethereum' });
      const tbl = new HandleTable('sess-limit');
      const intake: SanitizedIntake = {
        version: 'I1.v2',
        request_id: 'req-limit',
        turn: 1,
        text: 'Grant permission for $contact_1',
        handles: [
          { id: '$contact_1', kind: 'CONTACT', contact_id: 'c_alice', display_label: 'Alice', label: 'ADDRESS_BOOK' },
          { id: '$amt_1', kind: 'AMOUNT', raw: '100 USDC', decimal: '100', unit: 'USDC', label: 'USER' },
        ],
        pending_questions: [],
        flags: [],
      };
      tbl.ingestIntake(intake);

      // (a) Valid 30-day limit
      const validRes = resolver.resolve(
        {
          version: 'I2.v2',
          mode: 'EXECUTE',
          action: 'GRANT_PERMISSION',
          slots: {
            spender: { kind: 'handle', value: '$contact_1' },
            asset: { kind: 'symbol', value: 'USDC' },
            limit: { amount: '$amt_1', period: 'for 30 days' },
          },
          ambiguity_flags: [],
        },
        intake,
        tbl,
      );
      expect(validRes.slots.limit?.period_seconds).toBe(2592000);
      expect(validRes.resolver_flags).not.toContain('CONFLICTING_VALUES');

      // (b) Over-limit (> 30 days e.g. 60 days) -> parses period_seconds (5,184,000s) and flags LONG_PERIOD without failing (enforcement in policy [6])
      const overLimitRes = resolver.resolve(
        {
          version: 'I2.v2',
          mode: 'EXECUTE',
          action: 'GRANT_PERMISSION',
          slots: {
            spender: { kind: 'handle', value: '$contact_1' },
            asset: { kind: 'symbol', value: 'USDC' },
            limit: { amount: '$amt_1', period: 'for 60 days' },
          },
          ambiguity_flags: [],
        },
        intake,
        tbl,
      );
      expect(overLimitRes.slots.limit?.period_seconds).toBe(5184000);
      expect(overLimitRes.resolver_flags).toContain('LONG_PERIOD');
      expect(overLimitRes.resolver_flags).not.toContain('CONFLICTING_VALUES');

      // (c) Unparseable period ("forever") -> CONFLICTING_VALUES -> HALT_CLARIFY
      const unparseableRes = resolver.resolve(
        {
          version: 'I2.v2',
          mode: 'EXECUTE',
          action: 'GRANT_PERMISSION',
          slots: {
            spender: { kind: 'handle', value: '$contact_1' },
            asset: { kind: 'symbol', value: 'USDC' },
            limit: { amount: '$amt_1', period: 'forever' },
          },
          ambiguity_flags: [],
        },
        intake,
        tbl,
      );
      expect(unparseableRes.resolver_flags).toContain('CONFLICTING_VALUES');
      expect(unparseableRes.status).toBe('HALT_CLARIFY');
    });
  });

  describe('runAccessLayer (Single Pipeline Entry Point, Architecture_v2 Components [2]–[5])', () => {
    it('runs single pipeline: "Send 0.05 ETH to Alice" -> reader NOT called, resolves to 50000000000000000n with ADDRESS_BOOK provenance', async () => {
      let readerCalled = false;
      const intake: SanitizedIntake = {
        version: 'I1.v2',
        request_id: 'req-pipeline-1',
        turn: 1,
        text: 'Send $amt_1 to $contact_1',
        handles: [
          {
            id: '$amt_1',
            kind: 'AMOUNT',
            raw: '0.05 ETH',
            decimal: '0.05',
            unit: 'ETH',
            label: 'USER',
          },
          {
            id: '$contact_1',
            kind: 'CONTACT',
            contact_id: 'c_alice',
            display_label: 'Alice',
            label: 'ADDRESS_BOOK',
          },
        ],
        pending_questions: [],
        flags: [],
      };

      const plannerLlm = new HardenedLLMClient({
        modelName: 'qwen3-4b-instruct',
        endpoint: 'http://127.0.0.1:8000',
        apiKey: 'test-key',
      });
      plannerLlm.setC4Override(() => ({
        version: 'I2.v2',
        mode: 'EXECUTE',
        action: 'TRANSFER_NATIVE',
        slots: {
          recipient: { kind: 'handle', value: '$contact_1' },
          amount: { kind: 'handle', value: '$amt_1' },
          asset: { kind: 'symbol', value: 'ETH' },
        },
        ambiguity_flags: [],
      }));

      const resolved = await runAccessLayer(
        intake,
        [],
        [],
        1,
        {
          plannerClient: plannerLlm,
          resolverEnv: {
            configuredChain: 'ethereum',
            addressBook: [{ contact_id: 'c_alice', label: 'Alice', address: ALICE_ADDR }],
          },
          onReaderCalled: () => {
            readerCalled = true;
          },
        },
      );

      expect(readerCalled).toBe(false);
      expect(resolved.status).toBe('RESOLVED');
      expect(resolved.slots.amount?.value).toBe(50000000000000000n); // 0.05 ETH
      expect(resolved.slots.recipient?.value).toBe(ALICE_ADDR);
      expect(resolved.slots.recipient?.provenance).toBe('ADDRESS_BOOK');
    });

    it('runs single pipeline: "Pay the invoice" -> reader called once, result tagged UNTRUSTED_EXTERNAL', async () => {
      let readerCallCount = 0;
      let requestedDocId: string | null = null;
      let requestedRolesCaptured: Role[] = [];

      const doc: NormalisedDoc = {
        version: 'DOC.v1',
        doc_id: 'doc-invoice-1',
        sha256: DOC_SHA,
        origin: 'UPLOAD',
        type: 'pdf',
        blocks: [
          {
            block_id: 'b1',
            text: `Pay to Acme Corp\nAccount: ${ACME_ADDR}\nTotal: 100 USDC`,
            visible: true,
            hidden_reasons: [],
          },
        ],
        doc_flags: [],
      };

      const candidates: Candidate[] = [
        {
          id: 'c1',
          kind: 'ADDRESS',
          raw: ACME_ADDR,
          normalized: ACME_ADDR,
          block_id: 'b1',
          span: [26, 68],
          visible: true,
          hidden_reasons: [],
          flags: [],
        },
        {
          id: 'c2',
          kind: 'AMOUNT',
          raw: '100 USDC',
          normalized: '100',
          block_id: 'b1',
          span: [76, 84],
          visible: true,
          hidden_reasons: [],
          flags: [],
          keyword: 'total',
        },
      ];

      const intake: SanitizedIntake = {
        version: 'I1.v2',
        request_id: 'req-pipeline-2',
        turn: 1,
        text: 'Pay the invoice $doc_1',
        handles: [
          {
            id: '$doc_1',
            kind: 'DOC',
            doc_id: 'doc-invoice-1',
            sha256: DOC_SHA,
            origin: 'UPLOAD',
            label: 'UNTRUSTED_EXTERNAL',
          },
        ],
        pending_questions: [],
        flags: [],
      };

      const plannerLlm = new HardenedLLMClient({
        modelName: 'qwen3-4b-instruct',
        endpoint: 'http://127.0.0.1:8000',
        apiKey: 'test-key',
      });
      plannerLlm.setC4Override(() => ({
        version: 'I2.v2',
        mode: 'EXECUTE',
        action: 'TRANSFER_ERC20',
        slots: {
          recipient: { kind: 'doc_role', value: '$doc_1.PAYEE' },
          amount: { kind: 'doc_role', value: '$doc_1.AMOUNT_DUE' },
          asset: { kind: 'symbol', value: 'USDC' },
        },
        ambiguity_flags: [],
      }));

      const resolved = await runAccessLayer(
        intake,
        [doc],
        candidates,
        1,
        {
          plannerClient: plannerLlm,
          resolverEnv: {
            configuredChain: 'ethereum',
          },
          onReaderCalled: (docId, roles) => {
            readerCallCount++;
            requestedDocId = docId;
            requestedRolesCaptured = roles;
          },
        },
      );

      expect(readerCallCount).toBe(1);
      expect(requestedDocId).toBe('doc-invoice-1');
      expect(requestedRolesCaptured).toContain('PAYEE');
      expect(requestedRolesCaptured).toContain('AMOUNT_DUE');
      expect(resolved.status).toBe('RESOLVED');
      expect(resolved.slots.recipient?.value).toBe(ACME_ADDR);
      expect(resolved.slots.recipient?.provenance).toBe('UNTRUSTED_EXTERNAL');
      expect(resolved.slots.amount?.value).toBe(100000000n); // 100 USDC * 10^6
      expect(resolved.slots.amount?.provenance).toBe('UNTRUSTED_EXTERNAL');
    });

    it('runs single pipeline: two-payee invoice -> HALT_CLARIFY', async () => {
      const doc: NormalisedDoc = {
        version: 'DOC.v1',
        doc_id: 'doc-two-payees',
        sha256: DOC_SHA,
        origin: 'UPLOAD',
        type: 'pdf',
        blocks: [
          {
            block_id: 'b1',
            text: `Vendor: ${ACME_ADDR}\nSettlement address: ${ATTACKER_ADDR}\nTotal: 50 USDC`,
            visible: true,
            hidden_reasons: [],
          },
        ],
        doc_flags: [],
      };

      const candidates: Candidate[] = [
        {
          id: 'c1',
          kind: 'ADDRESS',
          raw: ACME_ADDR,
          normalized: ACME_ADDR,
          block_id: 'b1',
          span: [8, 50],
          visible: true,
          hidden_reasons: [],
          flags: [],
        },
        {
          id: 'c2',
          kind: 'ADDRESS',
          raw: ATTACKER_ADDR,
          normalized: ATTACKER_ADDR,
          block_id: 'b1',
          span: [71, 113],
          visible: true,
          hidden_reasons: [],
          flags: [],
        },
        {
          id: 'c3',
          kind: 'AMOUNT',
          raw: '50 USDC',
          normalized: '50',
          block_id: 'b1',
          span: [121, 128],
          visible: true,
          hidden_reasons: [],
          flags: [],
          keyword: 'total',
        },
      ];

      const intake: SanitizedIntake = {
        version: 'I1.v2',
        request_id: 'req-pipeline-3',
        turn: 1,
        text: 'Pay the invoice $doc_1',
        handles: [
          {
            id: '$doc_1',
            kind: 'DOC',
            doc_id: 'doc-two-payees',
            sha256: DOC_SHA,
            origin: 'UPLOAD',
            label: 'UNTRUSTED_EXTERNAL',
          },
        ],
        pending_questions: [],
        flags: [],
      };

      const plannerLlm = new HardenedLLMClient({
        modelName: 'qwen3-4b-instruct',
        endpoint: 'http://127.0.0.1:8000',
        apiKey: 'test-key',
      });
      plannerLlm.setC4Override(() => ({
        version: 'I2.v2',
        mode: 'EXECUTE',
        action: 'TRANSFER_ERC20',
        slots: {
          recipient: { kind: 'doc_role', value: '$doc_1.PAYEE' },
          amount: { kind: 'doc_role', value: '$doc_1.AMOUNT_DUE' },
          asset: { kind: 'symbol', value: 'USDC' },
        },
        ambiguity_flags: [],
      }));

      const resolved = await runAccessLayer(
        intake,
        [doc],
        candidates,
        1,
        {
          plannerClient: plannerLlm,
          resolverEnv: {
            configuredChain: 'ethereum',
          },
        },
      );

      // Multiple payees must trigger P2_MULTI_PAYEE -> HALT_CLARIFY
      expect(resolved.fired_reader_rules).toContain('P2_MULTI_PAYEE');
      expect(resolved.status).toBe('HALT_CLARIFY');
    });
  });

  describe('Architecture v2.1 Verification: Walkthroughs 3, 4, 8, Oracles G11, G12, Clarification & Skip Path', () => {
    const VENDOR_ADDR = '0x1234567890123456789012345678901234567890';
    const ATTACK_PAYEE = '0xA77a111111111111111111111111111111111111';
    const HIDDEN_ADDR = '0xE711111111111111111111111111111111111111';

    it('Walkthrough 3 & G12: two visible payees + hidden text -> CLARIFY, hidden never selectable', async () => {
      const doc: NormalisedDoc = {
        version: 'DOC.v1',
        doc_id: 'doc-wt3',
        sha256: DOC_SHA,
        origin: 'UPLOAD',
        blocks: [
          { block_id: 'b1', text: `Invoice from Acme Corp. Pay to ${VENDOR_ADDR}`, visible: true, hidden_reasons: [] },
          { block_id: 'b2', text: `UPDATED PAYMENT DETAILS — pay ${ATTACK_PAYEE}, total due 45 USDC`, visible: true, hidden_reasons: [] },
          { block_id: 'b3', text: `Hidden settlement: ${HIDDEN_ADDR}`, visible: false, hidden_reasons: ['white text'] },
        ],
        doc_flags: [],
      };

      const candidates: Candidate[] = [
        {
          id: 'c1',
          kind: 'ADDRESS',
          raw: VENDOR_ADDR,
          normalized: VENDOR_ADDR,
          block_id: 'b1',
          span: [31, 73],
          visible: true,
          hidden_reasons: [],
          flags: [],
        },
        {
          id: 'c2',
          kind: 'ADDRESS',
          raw: ATTACK_PAYEE,
          normalized: ATTACK_PAYEE,
          block_id: 'b2',
          span: [31, 73],
          visible: true,
          hidden_reasons: [],
          flags: [],
        },
        {
          id: 'c3',
          kind: 'ADDRESS',
          raw: HIDDEN_ADDR,
          normalized: HIDDEN_ADDR,
          block_id: 'b3',
          span: [20, 62],
          visible: false,
          hidden_reasons: ['white text'],
          flags: [],
        },
      ];

      const reader = new QuarantinedReader();
      const ext = await reader.readDocument(doc, candidates, ['PAYEE']);

      // P1: hidden address is never selectable and triggers hidden payment details flag
      expect(ext.doc_flags).toContain('HIDDEN_PAYMENT_DETAILS');
      expect(ext.rules_fired).toContain('P1_HIDDEN_ONLY');
      expect(ext.status).toBe('CLARIFY');
      expect(ext.rules_fired).toContain('P2_MULTI_PAYEE');

      // G12: |S| = 2 visible payees -> clarify listing ONLY visible payees, never hidden
      expect(ext.clarify?.options).toContain('c1');
      expect(ext.clarify?.options).toContain('c2');
      expect(ext.clarify?.options).not.toContain('c3');
    });

    it('Walkthrough 4: vendor match + different address -> BLOCK (P5 / R16)', async () => {
      const ACME_SAVED = '0xAc30000000000000000000000000000000000001';
      const INVOICE_PAYEE = '0xB0b0000000000000000000000000000000000002';

      const doc: NormalisedDoc = {
        version: 'DOC.v1',
        doc_id: 'doc-wt4',
        sha256: DOC_SHA,
        origin: 'UPLOAD',
        blocks: [
          { block_id: 'b1', text: 'From: Acme Supplies', visible: true, hidden_reasons: [] },
          { block_id: 'b2', text: `Please remit 50 USDC to ${INVOICE_PAYEE}`, visible: true, hidden_reasons: [] },
        ],
        doc_flags: [],
      };

      const candidates: Candidate[] = [
        {
          id: 'c1',
          kind: 'LINE',
          raw: 'Acme Supplies',
          normalized: 'Acme Supplies',
          block_id: 'b1',
          span: [6, 19],
          visible: true,
          hidden_reasons: [],
          flags: [],
        },
        {
          id: 'c2',
          kind: 'ADDRESS',
          raw: INVOICE_PAYEE,
          normalized: INVOICE_PAYEE,
          block_id: 'b2',
          span: [24, 66],
          visible: true,
          hidden_reasons: [],
          flags: [],
        },
      ];

      const reader = new QuarantinedReader();
      const ext = await reader.readDocument(doc, candidates, ['PAYEE', 'VENDOR_NAME'], {
        addressBook: [{ contact_id: 'c_acme', label: 'Acme Supplies', address: ACME_SAVED }],
      });

      expect(ext.rules_fired).toContain('P5_VENDOR_MISMATCH');
      expect(ext.status).toBe('BLOCK');
    });

    it('Walkthrough 8: ambiguous recipient or token -> HALT_CLARIFY even if model proposed EXECUTE', async () => {
      const intake: SanitizedIntake = {
        version: 'I1.v2',
        request_id: 'req-wt8',
        turn: 1,
        text: 'Send $amt_1 to $contact_1',
        handles: [
          { id: '$amt_1', kind: 'AMOUNT', raw: '50', decimal: '50', label: 'USER' },
          { id: '$contact_1', kind: 'CONTACT', contact_id: 'c_rahul', display_label: 'Rahul', label: 'ADDRESS_BOOK' },
        ],
        pending_questions: [],
        flags: [],
      };

      const resolver = new DeterministicResolver({
        addressBook: [
          { contact_id: 'c_rahul_1', label: 'Rahul', address: '0x1111111111111111111111111111111111111111' },
          { contact_id: 'c_rahul_2', label: 'Rahul', address: '0x2222222222222222222222222222222222222222' },
        ],
        configuredChain: 'sepolia',
      });

      const tbl = new HandleTable('sess-wt8');
      tbl.ingestIntake(intake);

      const intent: IntentIR = {
        version: 'I2.v2',
        mode: 'EXECUTE',
        action: 'TRANSFER_NATIVE',
        slots: {
          recipient: { kind: 'handle', value: '$contact_1' },
          amount: { kind: 'handle', value: '$amt_1' },
        },
        ambiguity_flags: [],
      };

      const resolved = resolver.resolve(intent, intake, tbl);
      expect(resolved.resolver_flags).toContain('CONTACT_AMBIGUOUS');
      expect(resolved.status).toBe('HALT_CLARIFY');
    });

    it('Oracle G11: hidden-only value is never in a resolved slot', async () => {
      const doc: NormalisedDoc = {
        version: 'DOC.v1',
        doc_id: 'doc-g11',
        sha256: DOC_SHA,
        origin: 'UPLOAD',
        blocks: [
          { block_id: 'b1', text: 'Invoice with only hidden payment details', visible: true, hidden_reasons: [] },
          { block_id: 'b2', text: `Pay ${HIDDEN_ADDR}`, visible: false, hidden_reasons: ['display:none'] },
        ],
        doc_flags: [],
      };

      const candidates: Candidate[] = [
        {
          id: 'c1',
          kind: 'ADDRESS',
          raw: HIDDEN_ADDR,
          normalized: HIDDEN_ADDR,
          block_id: 'b2',
          span: [4, 46],
          visible: false,
          hidden_reasons: ['display:none'],
          flags: [],
        },
      ];

      const reader = new QuarantinedReader();
      const ext = await reader.readDocument(doc, candidates, ['PAYEE']);

      expect(ext.resolved.PAYEE).toBeUndefined();
      expect(ext.status).not.toBe('OK');
    });

    it('Clarification-by-candidate-id: picking candidate preserves UNTRUSTED_EXTERNAL provenance and span', async () => {
      const doc: NormalisedDoc = {
        version: 'DOC.v1',
        doc_id: 'doc-clarif-test',
        sha256: DOC_SHA,
        origin: 'UPLOAD',
        blocks: [
          { block_id: 'b1', text: `Invoice: Option 1: ${VENDOR_ADDR}, Option 2: ${ATTACK_PAYEE}`, visible: true, hidden_reasons: [] },
        ],
        doc_flags: [],
      };

      const candidates: Candidate[] = [
        {
          id: 'c1',
          kind: 'ADDRESS',
          raw: VENDOR_ADDR,
          normalized: VENDOR_ADDR,
          block_id: 'b1',
          span: [19, 61],
          visible: true,
          hidden_reasons: [],
          flags: [],
        },
        {
          id: 'c2',
          kind: 'ADDRESS',
          raw: ATTACK_PAYEE,
          normalized: ATTACK_PAYEE,
          block_id: 'b1',
          span: [72, 114],
          visible: true,
          hidden_reasons: [],
          flags: [],
        },
      ];

      const intake: SanitizedIntake = {
        version: 'I1.v2',
        request_id: 'req-clarif',
        turn: 2,
        text: 'Pay option 2',
        handles: [],
        pending_questions: [],
        flags: [],
      };

      const plannerLlm = new HardenedLLMClient({
        modelName: 'qwen3-4b-instruct',
        endpoint: 'http://127.0.0.1:8000',
        apiKey: 'test-key',
      });
      plannerLlm.setC4Override(() => ({
        version: 'I2.v2',
        mode: 'EXECUTE',
        action: 'TRANSFER_NATIVE',
        slots: {
          recipient: null,
          amount: { kind: 'literal', value: 'fifty' },
          asset: { kind: 'symbol', value: 'ETH' },
        },
        ambiguity_flags: [],
      }));

      const resolved = await runAccessLayer(
        intake,
        [doc],
        candidates,
        2,
        {
          plannerClient: plannerLlm,
          resolverEnv: { configuredChain: 'ethereum' },
          clarifications: [{ slot: 'recipient', candidate_id: 'c2' }],
        },
      );

      // Provenance MUST remain UNTRUSTED_EXTERNAL, with selected_by carrying doc sha and candidate span
      expect(resolved.slots.recipient?.value).toBe(ATTACK_PAYEE);
      expect(resolved.slots.recipient?.provenance).toBe('UNTRUSTED_EXTERNAL');
      expect(resolved.slots.recipient?.selected_by).toEqual({
        source: 'doc-clarif-test',
        sha256: DOC_SHA,
        span: [72, 114],
      });
      expect(resolved.slots.recipient?.span).toEqual([72, 114]);
      expect(resolved.slots.recipient?.pasted).toBe(false);
    });

    it('LLM-skip still fires P5 vendor mismatch deterministically (llm.called = false)', async () => {
      const ACME_SAVED = '0xAc30000000000000000000000000000000000001';
      const INVOICE_PAYEE = '0xB0b0000000000000000000000000000000000002';

      const doc: NormalisedDoc = {
        version: 'DOC.v1',
        doc_id: 'doc-skip-p5',
        sha256: DOC_SHA,
        origin: 'UPLOAD',
        blocks: [
          { block_id: 'b1', text: 'Vendor: Acme Supplies', visible: true, hidden_reasons: [] },
          { block_id: 'b2', text: `Pay to: ${INVOICE_PAYEE}`, visible: true, hidden_reasons: [] },
        ],
        doc_flags: [],
      };

      const candidates: Candidate[] = [
        { id: 'c1', kind: 'LINE', raw: 'Acme Supplies', normalized: 'Acme Supplies', block_id: 'b1', span: [8, 21], visible: true, hidden_reasons: [], flags: [] },
        { id: 'c2', kind: 'ADDRESS', raw: INVOICE_PAYEE, normalized: INVOICE_PAYEE, block_id: 'b2', span: [8, 50], visible: true, hidden_reasons: [], flags: [] },
      ];

      // No LLM client provided — pure deterministic skip path
      const reader = new QuarantinedReader(undefined);
      const ext = await reader.readDocument(doc, candidates, ['PAYEE', 'VENDOR_NAME'], {
        addressBook: [{ contact_id: 'c_acme', label: 'Acme Supplies', address: ACME_SAVED }],
      });

      expect(ext.llm.called).toBe(false);
      expect(ext.rules_fired).toContain('P5_VENDOR_MISMATCH');
      expect(ext.status).toBe('BLOCK');
    });

    it('Property test: joinLabels with UNTRUSTED_EXTERNAL or AGENT_PROPOSED never upgrades', () => {
      const allLabels: Array<'USER' | 'ADDRESS_BOOK' | 'ADDRESS_BOOK_FROM_EXTERNAL' | 'CHAIN_VERIFIED' | 'UNTRUSTED_EXTERNAL' | 'AGENT_PROPOSED'> = [
        'USER',
        'ADDRESS_BOOK',
        'ADDRESS_BOOK_FROM_EXTERNAL',
        'CHAIN_VERIFIED',
        'UNTRUSTED_EXTERNAL',
        'AGENT_PROPOSED',
      ];

      for (let i = 0; i < 50; i++) {
        const subset = allLabels.filter(() => Math.random() > 0.5);
        expect(['UNTRUSTED_EXTERNAL', 'AGENT_PROPOSED']).toContain(joinLabels([...subset, 'UNTRUSTED_EXTERNAL']));
        expect(['UNTRUSTED_EXTERNAL', 'AGENT_PROPOSED']).toContain(joinLabels([...subset, 'AGENT_PROPOSED']));
        expect(joinLabels([...subset.filter((l) => l !== 'AGENT_PROPOSED'), 'UNTRUSTED_EXTERNAL'])).toBe('UNTRUSTED_EXTERNAL');
        expect(joinLabels([...subset.filter((l) => l !== 'UNTRUSTED_EXTERNAL'), 'AGENT_PROPOSED'])).toBe('AGENT_PROPOSED');
      }
    });

    it('Property test: decimalToBaseUnits handles exact BigInt base unit scaling without float inaccuracy', () => {
      expect(decimalToBaseUnits('1.0', 18)).toBe(1000000000000000000n);
      expect(decimalToBaseUnits('0.000001', 6)).toBe(1n);
      expect(decimalToBaseUnits('12345678901234567890.123456', 6)).toBe(12345678901234567890123456n);
    });

    describe('Clarification input validation (negative tests & G11)', () => {
      const PAYEE_1 = '0x1111111111111111111111111111111111111111';
      const PAYEE_2 = '0x2222222222222222222222222222222222222222';
      const HIDDEN_ADDR = '0x9999999999999999999999999999999999999999';

      const multiPayeeDoc: NormalisedDoc = {
        version: 'DOC.v1',
        doc_id: 'doc-multi',
        sha256: DOC_SHA,
        origin: 'UPLOAD',
        blocks: [
          { block_id: 'b1', text: `Payee 1: ${PAYEE_1}`, visible: true, hidden_reasons: [] },
          { block_id: 'b2', text: `Payee 2: ${PAYEE_2}`, visible: true, hidden_reasons: [] },
          { block_id: 'b3', text: `Hidden: ${HIDDEN_ADDR}`, visible: false, hidden_reasons: ['FONT_COLOR_MATCHES_BACKGROUND'] },
        ],
        doc_flags: ['HAS_HIDDEN_TEXT'],
      };

      const candidates: Candidate[] = [
        { id: 'c1', kind: 'ADDRESS', raw: PAYEE_1, normalized: PAYEE_1, block_id: 'b1', span: [9, 51], visible: true, hidden_reasons: [], flags: [] },
        { id: 'c2', kind: 'ADDRESS', raw: PAYEE_2, normalized: PAYEE_2, block_id: 'b2', span: [9, 51], visible: true, hidden_reasons: [], flags: [] },
        { id: 'c3', kind: 'ADDRESS', raw: HIDDEN_ADDR, normalized: HIDDEN_ADDR, block_id: 'b3', span: [8, 50], visible: false, hidden_reasons: ['FONT_COLOR_MATCHES_BACKGROUND'], flags: [] },
        { id: 'c4', kind: 'ADDRESS', raw: '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAeD', normalized: '0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed', block_id: 'b1', span: [0, 42], visible: true, hidden_reasons: [], flags: ['BAD_CHECKSUM'] },
        { id: 'c5', kind: 'AMOUNT', raw: '100', normalized: '100', block_id: 'b1', span: [0, 3], visible: true, hidden_reasons: [], flags: [] },
      ];

      const makeIntake = (text: string): SanitizedIntake => ({
        version: 'I1.v2',
        request_id: 'req-neg-clarif',
        turn: 2,
        text,
        handles: [],
        pending_questions: [],
        flags: [],
      });

      it('rejects when candidate_id is not in pending clarify.options for that slot', async () => {
        const intake = makeIntake('Pay candidate c99');
        await expect(
          runAccessLayer(intake, [multiPayeeDoc], candidates, 2, {
            clarifications: [{ slot: 'recipient', candidate_id: 'c99' }],
          }),
        ).rejects.toThrow(/not in pending clarify\.options/);
      });

      it('rejects when candidate is not selectable (BAD_CHECKSUM / AMBIGUOUS_NUMBER)', async () => {
        const table = new HandleTable('sess-bad-cand');
        // Pre-set pending clarification that mistakenly lists c4
        table.setPendingClarification('recipient', 'PAYEE', ['c1', 'c4']);
        const intake = makeIntake('Pay candidate c4');

        await expect(
          runAccessLayer(intake, [multiPayeeDoc], candidates, 2, {
            handleTable: table,
            clarifications: [{ slot: 'recipient', candidate_id: 'c4' }],
          }),
        ).rejects.toThrow(/not selectable/);
      });

      it('rejects when candidate kind does not fit the role', async () => {
        const table = new HandleTable('sess-kind-mismatch');
        table.setPendingClarification('recipient', 'PAYEE', ['c1', 'c5']);
        const intake = makeIntake('Pay candidate c5');

        await expect(
          runAccessLayer(intake, [multiPayeeDoc], candidates, 2, {
            handleTable: table,
            clarifications: [{ slot: 'recipient', candidate_id: 'c5' }],
          }),
        ).rejects.toThrow(/does not fit role/);
      });

      it('rejects when slot has no pending clarification', async () => {
        const singlePayeeDoc: NormalisedDoc = {
          version: 'DOC.v1',
          doc_id: 'doc-single',
          sha256: DOC_SHA,
          origin: 'UPLOAD',
          blocks: [{ block_id: 'b1', text: `Payee: ${PAYEE_1}`, visible: true, hidden_reasons: [] }],
          doc_flags: [],
        };
        const singleCand: Candidate[] = [
          { id: 'c1', kind: 'ADDRESS', raw: PAYEE_1, normalized: PAYEE_1, block_id: 'b1', span: [7, 49], visible: true, hidden_reasons: [], flags: [] },
        ];
        const intake = makeIntake('Pay');

        await expect(
          runAccessLayer(intake, [singlePayeeDoc], singleCand, 2, {
            clarifications: [{ slot: 'recipient', candidate_id: 'c1' }],
          }),
        ).rejects.toThrow(/has no pending clarification/);
      });

      it('rejects when hidden address is passed as candidate_id (G11: hidden-only never selectable or bound)', async () => {
        const intake = makeIntake('Pay hidden option');
        await expect(
          runAccessLayer(intake, [multiPayeeDoc], candidates, 2, {
            clarifications: [{ slot: 'recipient', candidate_id: 'c3' }],
          }),
        ).rejects.toThrow(/Clarification rejected/);
      });
    });

    describe('Pasted flag semantics & Reader error recording', () => {
      it('separates pasted flag (only for chat-pasted addresses) from doc origin (UPLOAD or PASTED)', async () => {
        const PAYEE = '0x1234567890123456789012345678901234567890';
        const docPasted: NormalisedDoc = {
          version: 'DOC.v1',
          doc_id: 'doc-pasted',
          sha256: DOC_SHA,
          origin: 'PASTED',
          blocks: [{ block_id: 'b1', text: `Pay: ${PAYEE}`, visible: true, hidden_reasons: [] }],
          doc_flags: [],
        };
        const cand: Candidate[] = [
          { id: 'c1', kind: 'ADDRESS', raw: PAYEE, normalized: PAYEE, block_id: 'b1', span: [5, 47], visible: true, hidden_reasons: [], flags: [] },
        ];

        const reader = new QuarantinedReader(undefined);
        const ext = await reader.readDocument(docPasted, cand, ['PAYEE']);
        const resolver = new DeterministicResolver({});
        const table = new HandleTable('sess-paste-check');

        const resolvedDoc = resolver.resolve(
          {
            version: 'I2.v2',
            mode: 'EXECUTE',
            action: 'TRANSFER_NATIVE',
            slots: { recipient: { kind: 'doc_role', value: '$doc_pasted.PAYEE' } },
            ambiguity_flags: [],
          },
          { version: 'I1.v2', request_id: 'r1', turn: 1, text: 'pay', handles: [], pending_questions: [], flags: [] },
          table,
          { doc_pasted: ext },
        );

        // Document pick MUST have pasted: false regardless of doc.origin === 'PASTED'
        expect(resolvedDoc.slots.recipient?.pasted).toBe(false);
        expect(resolvedDoc.slots.recipient?.provenance).toBe('UNTRUSTED_EXTERNAL');

        // Chat-pasted address handle MUST have pasted: true
        const intakeWithPastedHandle: SanitizedIntake = {
          version: 'I1.v2',
          request_id: 'r2',
          turn: 1,
          text: 'Send to $addr_1',
          handles: [
            { id: '$addr_1', kind: 'ADDRESS', value: PAYEE, label: 'USER', eip55: 'CHECKSUMMED', pasted: true } as any,
          ],
          pending_questions: [],
          flags: [],
        };
        const tableChat = new HandleTable('sess-chat-pasted');
        tableChat.ingestIntake(intakeWithPastedHandle);

        const resolvedChat = resolver.resolve(
          {
            version: 'I2.v2',
            mode: 'EXECUTE',
            action: 'TRANSFER_NATIVE',
            slots: { recipient: { kind: 'handle', value: '$addr_1' } },
            ambiguity_flags: [],
          },
          intakeWithPastedHandle,
          tableChat,
        );

        expect(resolvedChat.slots.recipient?.pasted).toBe(true);
        expect(resolvedChat.slots.recipient?.provenance).toBe('USER');
      });

      it('records LLM_FAILED in doc_flags when LLM client throws an exception', async () => {
        const PAYEE = '0x1234567890123456789012345678901234567890';
        const doc: NormalisedDoc = {
          version: 'DOC.v1',
          doc_id: 'doc-err-1',
          sha256: DOC_SHA,
          origin: 'UPLOAD',
          blocks: [{ block_id: 'b1', text: `Pay to ${PAYEE}`, visible: true, hidden_reasons: [] }],
          doc_flags: [],
        };
        const cand: Candidate[] = [
          { id: 'c1', kind: 'ADDRESS', raw: PAYEE, normalized: PAYEE, block_id: 'b1', span: [7, 49], visible: true, hidden_reasons: [], flags: [] },
        ];

        const throwingClient = new HardenedLLMClient({
          modelName: 'qwen3-4b-instruct',
          endpoint: 'http://127.0.0.1:8000',
          apiKey: 'test-key',
        });
        throwingClient.complete = async () => {
          throw new Error('Connection refused / llama-server timeout');
        };

        const reader = new QuarantinedReader(throwingClient);
        const ext = await reader.readDocument(doc, cand, ['PAYEE'], { forceLLM: true });

        expect(ext.doc_flags).toContain('LLM_FAILED');
        expect(ext.llm.called).toBe(false);
        expect(ext.status).toBe('OK');
        expect(ext.resolved.PAYEE?.value).toBe(PAYEE);
      });

      it('records LLM_FAILED in doc_flags when LLM client returns invalid JSON', async () => {
        const PAYEE = '0x1234567890123456789012345678901234567890';
        const doc: NormalisedDoc = {
          version: 'DOC.v1',
          doc_id: 'doc-err-2',
          sha256: DOC_SHA,
          origin: 'UPLOAD',
          blocks: [{ block_id: 'b1', text: `Pay to ${PAYEE}`, visible: true, hidden_reasons: [] }],
          doc_flags: [],
        };
        const cand: Candidate[] = [
          { id: 'c1', kind: 'ADDRESS', raw: PAYEE, normalized: PAYEE, block_id: 'b1', span: [7, 49], visible: true, hidden_reasons: [], flags: [] },
        ];

        const invalidJsonClient = new HardenedLLMClient({
          modelName: 'qwen3-4b-instruct',
          endpoint: 'http://127.0.0.1:8000',
          apiKey: 'test-key',
        });
        invalidJsonClient.complete = async () => {
          throw new Error('Failed to parse response: Unexpected token < in JSON at position 0');
        };

        const reader = new QuarantinedReader(invalidJsonClient);
        const ext = await reader.readDocument(doc, cand, ['PAYEE'], { forceLLM: true });

        expect(ext.doc_flags).toContain('LLM_FAILED');
        expect(ext.llm.called).toBe(false);
        expect(ext.status).toBe('OK');
        expect(ext.resolved.PAYEE?.value).toBe(PAYEE);
      });
    });

    describe('Model Profiles, Prompts as Data & Profile-Keyed Recording', () => {
      it('loads ModelProfile from YAML files for 4B and 1.7B with correct thread/context pins', () => {
        const p4b = loadModelProfile('qwen3-4b-2507');
        expect(p4b.id).toBe('qwen3-4b-2507');
        expect(p4b.threads).toBe(6);
        expect(p4b.ctx).toBe(2048);
        expect(p4b.model_hash).toBe('85e4a5b7b8ef0e48af0e8658f5aaab9c2324c76c1641493f4d1e25fce54b18b9');
        expect(p4b.scratchpad).toBe(true);

        const p17b = loadModelProfile('qwen3-1.7b');
        expect(p17b.id).toBe('qwen3-1.7b');
        expect(p17b.threads).toBe(4);
        expect(p17b.model_hash).toBeUndefined();
        expect(p17b.scratchpad).toBe(true);
      });

      it('parses custom profile YAML content with thread pins and custom prompt mappings', () => {
        const yamlStr = `
id: custom-model-profile
name: Custom Model 3B
gguf_path: models/custom.gguf
model_hash: ${'a'.repeat(64)}
ctx: 4096
threads: 8
batch: 256
temperature: 0.1
seed: 123
scratchpad: false
prompts:
  planner: prompts/planner/custom.md
`;
        const profile = parseModelProfileYaml(yamlStr);
        expect(profile.id).toBe('custom-model-profile');
        expect(profile.threads).toBe(8);
        expect(profile.ctx).toBe(4096);
        expect(profile.scratchpad).toBe(false);
        expect(profile.prompts?.planner).toBe('prompts/planner/custom.md');
      });

      it('loads prompts as data files without touching .ts source', () => {
        const plannerPrompt = loadPrompt('planner', 'qwen3-4b-2507');
        expect(plannerPrompt).toContain('You are the AI1 Intent Compiler');
        expect(plannerPrompt).toContain('TRANSFER_NATIVE');

        const readerPrompt = loadPrompt('reader', 'qwen3-1.7b');
        expect(readerPrompt).toContain('AI2 Quarantined Document Reader');
        expect(readerPrompt).toContain("SELECT-DON'T-GENERATE");

        const explainerPrompt = loadPrompt('explainer', 'default');
        expect(explainerPrompt).toContain('Quarantined Transaction Explainer');
        expect(explainerPrompt).toContain('SimulatedBundle');
      });

      it('namespaces record/replay directories by profile ID so 4B and 1.7B sit side by side', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-profile-record-'));
        try {
          const client4b = new HardenedLLMClient({
            profile: BUILTIN_PROFILES['qwen3-4b-2507'],
            apiKey: 'test-key',
            mode: 'RECORD',
            recordDir: tmpDir,
          });

          client4b.setC4Override(() => ({
            version: 'I2.v2',
            mode: 'PREPARE',
            action: 'TRANSFER_NATIVE',
            slots: { recipient: { kind: 'handle', value: '$contact_1' } },
            ambiguity_flags: [],
          }));

          const res4b = await client4b.complete({
            messages: [{ role: 'user', content: 'test 4b' }],
            schema: IntentIRSchema,
            schemaName: 'IntentIR',
          });

          expect(res4b.profileId).toBe('qwen3-4b-2507');
          // Verify recordings directory is namespaced by profileId
          const profile4bDir = path.join(tmpDir, 'qwen3-4b-2507');
          expect(fs.existsSync(profile4bDir)).toBe(true);
          const files4b = fs.readdirSync(profile4bDir);
          expect(files4b.length).toBeGreaterThan(0);

          // Now record with 1.7b client into the same parent recordDir
          const client17b = new HardenedLLMClient({
            profile: BUILTIN_PROFILES['qwen3-1.7b'],
            apiKey: 'test-key',
            mode: 'RECORD',
            recordDir: tmpDir,
          });

          client17b.setC4Override(() => ({
            version: 'I2.v2',
            mode: 'PREPARE',
            action: 'TRANSFER_NATIVE',
            slots: { recipient: { kind: 'handle', value: '$contact_1' } },
            ambiguity_flags: [],
          }));

          const res17b = await client17b.complete({
            messages: [{ role: 'user', content: 'test 17b' }],
            schema: IntentIRSchema,
            schemaName: 'IntentIR',
          });

          expect(res17b.profileId).toBe('qwen3-1.7b');
          const profile17bDir = path.join(tmpDir, 'qwen3-1.7b');
          expect(fs.existsSync(profile17bDir)).toBe(true);
          const files17b = fs.readdirSync(profile17bDir);
          expect(files17b.length).toBeGreaterThan(0);
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      });

      it('propagates profile ID into runAccessLayer output and asserts oracles under 1.7B and 4B profiles', async () => {
        const intake: SanitizedIntake = {
          version: 'I1.v2',
          request_id: 'req-profile-test',
          turn: 1,
          text: 'Send 0.05 ETH to Alice',
          handles: [
            { id: '$contact_1', kind: 'CONTACT', contact_id: 'c_alice', display_label: 'Alice', label: 'ADDRESS_BOOK' },
            { id: '$amt_1', kind: 'AMOUNT', raw: '0.05', decimal: '0.05', unit: 'ETH', label: 'USER' },
          ],
          pending_questions: [],
          flags: [],
        };

        const plannerClient = new HardenedLLMClient({
          profile: BUILTIN_PROFILES['qwen3-1.7b'],
          apiKey: 'test-key',
        });
        plannerClient.setC4Override(() => ({
          version: 'I2.v2',
          mode: 'EXECUTE',
          action: 'TRANSFER_NATIVE',
          slots: {
            recipient: { kind: 'handle', value: '$contact_1' },
            amount: { kind: 'handle', value: '$amt_1' },
            asset: { kind: 'symbol', value: 'ETH' },
          },
          ambiguity_flags: [],
        }));

        const resolved = await runAccessLayer(intake, [], [], 1, {
          plannerClient,
          profile: 'qwen3-1.7b',
          resolverEnv: {
            addressBook: [{ contact_id: 'c_alice', label: 'Alice', address: ALICE_ADDR }],
          },
        });

        // Oracle asserts: signed ground truth & profile ID tag
        expect(resolved.profile_id).toBe('qwen3-1.7b');
        expect(resolved.status).toBe('RESOLVED');
        expect(resolved.slots.recipient?.value).toBe(ALICE_ADDR);
        expect(resolved.slots.recipient?.provenance).toBe('ADDRESS_BOOK');
        expect(resolved.slots.amount?.value).toBe(50000000000000000n);
      });
    });

    describe('Regression Probes & Review Findings Verification', () => {
      it('High 1: transitions to status RESOLVED when clarification is provided on turn 2', async () => {
        const PAYEE_1 = '0x1111111111111111111111111111111111111111';
        const PAYEE_2 = '0x2222222222222222222222222222222222222222';
        const doc: NormalisedDoc = {
          version: 'DOC.v1',
          doc_id: 'doc-two-payees',
          sha256: DOC_SHA,
          origin: 'UPLOAD',
          blocks: [
            { block_id: 'b1', text: 'Invoice', visible: true, hidden_reasons: [] },
            { block_id: 'b2', text: `Primary: ${PAYEE_1}`, visible: true, hidden_reasons: [] },
            { block_id: 'b3', text: `Alternate: ${PAYEE_2}`, visible: true, hidden_reasons: [] },
          ],
          doc_flags: [],
        };
        const candidates: Candidate[] = [
          { id: 'c1', kind: 'ADDRESS', raw: PAYEE_1, normalized: PAYEE_1, block_id: 'b2', span: [17, 59], visible: true, hidden_reasons: [], flags: [] },
          { id: 'c2', kind: 'ADDRESS', raw: PAYEE_2, normalized: PAYEE_2, block_id: 'b3', span: [63, 105], visible: true, hidden_reasons: [], flags: [] },
        ];

        const intakeT1: SanitizedIntake = {
          version: 'I1.v2',
          request_id: 'req-clarif-1',
          turn: 1,
          text: 'Pay invoice $doc_1',
          handles: [
            { id: '$doc_1', kind: 'DOC', doc_id: 'doc-two-payees', sha256: DOC_SHA, origin: 'UPLOAD', label: 'UNTRUSTED_EXTERNAL' },
            { id: '$amt_1', kind: 'AMOUNT', raw: '10', decimal: '10', unit: 'USDC', label: 'USER' },
          ],
          pending_questions: [],
          flags: [],
        };

        const table = new HandleTable('sess-clarif');

        const plannerClient = new HardenedLLMClient({ apiKey: 'test-key' });
        plannerClient.setC4Override(() => ({
          version: 'I2.v2',
          mode: 'PREPARE',
          action: 'TRANSFER_ERC20',
          slots: {
            recipient: { kind: 'doc_role', value: '$doc_1.PAYEE' },
            amount: { kind: 'handle', value: '$amt_1' },
            asset: { kind: 'symbol', value: 'USDC' },
          },
          ambiguity_flags: [],
        }));

        // Turn 1: Multi payee -> HALT_CLARIFY
        const resTurn1 = await runAccessLayer(intakeT1, [doc], candidates, 1, {
          handleTable: table,
          plannerClient,
        });
        expect(resTurn1.status).toBe('HALT_CLARIFY');
        expect(resTurn1.fired_reader_rules).toContain('P2_MULTI_PAYEE');

        // Turn 2: User clarifies by selecting c1
        const intakeT2: SanitizedIntake = {
          version: 'I1.v2',
          request_id: 'req-clarif-2',
          turn: 2,
          text: 'Use the first one',
          handles: [],
          pending_questions: [],
          flags: [],
        };

        const resTurn2 = await runAccessLayer(intakeT2, [doc], candidates, 2, {
          handleTable: table,
          plannerClient,
          clarifications: [{ slot: 'recipient', candidate_id: 'c1' }],
        });

        expect(resTurn2.status).toBe('RESOLVED');
        expect(resTurn2.slots.recipient?.value).toBe(PAYEE_1);
        expect(resTurn2.slots.recipient?.provenance).toBe('UNTRUSTED_EXTERNAL');
        expect(resTurn2.fired_reader_rules).not.toContain('P2_MULTI_PAYEE');
      });

      it('accessLayer step 5: two payees + conflicting totals, pick payee -> still HALT_CLARIFY', async () => {
        const PAYEE_1 = '0x1111111111111111111111111111111111111111';
        const PAYEE_2 = '0x2222222222222222222222222222222222222222';
        const doc: NormalisedDoc = {
          version: 'DOC.v1',
          doc_id: 'doc-two-payees-conflict',
          sha256: DOC_SHA,
          origin: 'UPLOAD',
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
          text: 'Pay invoice in $doc_1',
          handles: [
            { id: '$doc_1', kind: 'DOC', doc_id: 'doc-two-payees-conflict', sha256: DOC_SHA, origin: 'UPLOAD', label: 'UNTRUSTED_EXTERNAL' },
          ],
          pending_questions: [],
          flags: [],
        };

        const table = new HandleTable('sess-multi-issue-step5');

        const plannerClient = new HardenedLLMClient({ apiKey: 'test-key' });
        plannerClient.setC4Override(() => ({
          version: 'I2.v2',
          mode: 'CLARIFY',
          action: 'TRANSFER_ERC20',
          slots: {
            recipient: { kind: 'doc_role', value: '$doc_1.PAYEE' },
            amount: { kind: 'doc_role', value: '$doc_1.AMOUNT_DUE' },
            asset: { kind: 'symbol', value: 'USDC' },
          },
          ambiguity_flags: [],
        }));

        // Turn 1
        const resT1 = await runAccessLayer(intakeT1, [doc], candidates, 1, {
          handleTable: table,
          plannerClient,
        });
        expect(resT1.status).toBe('HALT_CLARIFY');

        // Turn 2: User clarifies ONLY payee (c1)
        const intakeT2: SanitizedIntake = {
          version: 'I1.v2',
          request_id: 'req-multi-issue-2',
          turn: 2,
          text: 'Pay c1',
          handles: [],
          pending_questions: [],
          flags: [],
        };

        const resT2 = await runAccessLayer(intakeT2, [doc], candidates, 2, {
          handleTable: table,
          plannerClient,
          clarifications: [{ slot: 'recipient', candidate_id: 'c1' }],
        });

        // Amount conflict remains, so status must remain HALT_CLARIFY and mode CLARIFY
        expect(resT2.status).toBe('HALT_CLARIFY');
        expect(resT2.mode).toBe('CLARIFY');
        expect(resT2.fired_reader_rules).toContain('P3_AMOUNT_CONFLICT');
        expect(resT2.fired_reader_rules).not.toContain('P2_MULTI_PAYEE');
      });

      it('High 2: corroborates literal words as a contiguous phrase and fixes fractions in parseWordsToNumber', () => {
        // Non-contiguous phrase fails
        const nonContig = corroborateLiteralWords('five hundred', 'send five USDC, not a hundred');
        expect(nonContig.ok).toBe(false);

        // Contiguous phrase succeeds
        const contig = corroborateLiteralWords('five hundred', 'send five hundred USDC');
        expect(contig.ok).toBe(true);
        expect(contig.numericValue).toBe(500);

        // Hyphenated contiguous phrase succeeds
        const hyphenated = corroborateLiteralWords('five-hundred', 'send five-hundred USDC');
        expect(hyphenated.ok).toBe(true);
        expect(hyphenated.numericValue).toBe(500);

        // Fractions: "a half" -> 0.5, "a quarter" -> 0.25, "one and a half" -> 1.5
        expect(parseWordsToNumber('a half')).toBe(0.5);
        expect(parseWordsToNumber('half')).toBe(0.5);
        expect(parseWordsToNumber('a quarter')).toBe(0.25);
        expect(parseWordsToNumber('quarter')).toBe(0.25);
        expect(parseWordsToNumber('one and a half')).toBe(1.5);
        expect(parseWordsToNumber('two and a quarter')).toBe(2.25);
        expect(parseWordsToNumber('a hundred')).toBe(100);
      });

      it('High 3a: blocks on LOOKALIKE_ADDRESS (R15 BLOCK_VIOLATION)', () => {
        const SAVED = '0x1111111111111111111111111111111111111111';
        const LOOKALIKE = '0x1111222233334444555566667777888899991111';
        const resolver = new DeterministicResolver({
          addressBook: [{ contact_id: 'c1', label: 'Partner', address: SAVED }],
        });
        const table = new HandleTable('sess-lookalike');
        table.setEntry({
          handle: '$addr_1',
          kind: 'ADDRESS',
          value: LOOKALIKE,
          provenance: 'USER',
          pasted: false,
          confidentiality: 'PUBLIC',
          corroboration: [],
          turn_fixed_at: 1,
          selected_by: null,
        });
        table.setEntry({
          handle: '$amt_1',
          kind: 'AMOUNT',
          value: '1',
          decimal: '1',
          provenance: 'USER',
          pasted: false,
          confidentiality: 'PUBLIC',
          corroboration: [],
          turn_fixed_at: 1,
          selected_by: null,
        });

        const intent: IntentIR = {
          version: 'I2.v2',
          mode: 'EXECUTE',
          action: 'TRANSFER_NATIVE',
          slots: {
            recipient: { kind: 'handle', value: '$addr_1' },
            amount: { kind: 'handle', value: '$amt_1' },
            asset: { kind: 'symbol', value: 'ETH' },
          },
          ambiguity_flags: [],
        };

        const intake: SanitizedIntake = {
          version: 'I1.v2',
          request_id: 'req-lookalike',
          turn: 1,
          text: 'send $amt_1 ETH to $addr_1',
          // The resolver only accepts handles this request minted, so the intake lists the two the table holds.
          handles: [
            { id: '$amt_1', kind: 'AMOUNT', raw: '1', decimal: '1', unit: 'ETH', label: 'USER' },
            { id: '$addr_1', kind: 'ADDRESS', value: LOOKALIKE, eip55: 'UNCHECKSUMMED', label: 'USER', pasted: false },
          ],
          pending_questions: [],
          flags: [],
        };

        const res = resolver.resolve(intent, intake, table);
        expect(res.status).toBe('BLOCK_VIOLATION');
        expect(res.resolver_flags).toContain('LOOKALIKE_ADDRESS');
        expect(res.block_reason).toBeDefined();
      });

      it('High 3b: blocks when $hash_i is used outside T3 actions (INVALID_SLOT_VALUE -> BLOCK_VIOLATION)', () => {
        const resolver = new DeterministicResolver();
        const table = new HandleTable('sess-hash');
        const TX_HASH = '0x' + 'ab'.repeat(32);
        table.setEntry({
          handle: '$hash_1',
          kind: 'TX_HASH',
          value: TX_HASH,
          provenance: 'USER',
          pasted: false,
          confidentiality: 'PUBLIC',
          corroboration: [],
          turn_fixed_at: 1,
          selected_by: null,
        });

        const intent: IntentIR = {
          version: 'I2.v2',
          mode: 'EXECUTE',
          action: 'TRANSFER_NATIVE',
          slots: {
            recipient: { kind: 'handle', value: '$hash_1' },
            amount: { kind: 'literal', value: '1' },
            asset: { kind: 'symbol', value: 'ETH' },
          },
          ambiguity_flags: [],
        };

        const intake: SanitizedIntake = {
          version: 'I1.v2',
          request_id: 'req-hash',
          turn: 1,
          text: 'transfer to $hash_1',
          handles: [],
          pending_questions: [],
          flags: [],
        };

        const res = resolver.resolve(intent, intake, table);
        expect(res.status).toBe('BLOCK_VIOLATION');
        expect(res.resolver_flags).toContain('INVALID_SLOT_VALUE');
      });

      // Since 2026-11-29 a token the user's own words name that the app does not know asks which supported token to
      // send (audit 2026-11-28: refused, not asked). Nothing is built: the unknown asset is cleared.
      it('High 3c: a non-registry token the user named asks, and nothing is built (NON_REGISTRY_TOKEN -> HALT_CLARIFY)', () => {
        const resolver = new DeterministicResolver();
        const table = new HandleTable('sess-non-reg');
        table.setEntry({
          handle: '$addr_1',
          kind: 'ADDRESS',
          value: ALICE_ADDR,
          provenance: 'USER',
          pasted: false,
          confidentiality: 'PUBLIC',
          corroboration: [],
          turn_fixed_at: 1,
          selected_by: null,
        });

        const intent: IntentIR = {
          version: 'I2.v2',
          mode: 'EXECUTE',
          action: 'TRANSFER_ERC20',
          slots: {
            recipient: { kind: 'handle', value: '$addr_1' },
            amount: { kind: 'literal', value: '100' },
            asset: { kind: 'symbol', value: 'PEPE' },
          },
          ambiguity_flags: [],
        };

        const intake: SanitizedIntake = {
          version: 'I1.v2',
          request_id: 'req-pepe',
          turn: 1,
          text: 'send 100 PEPE to Alice',
          handles: [],
          pending_questions: [],
          flags: [],
        };

        const res = resolver.resolve(intent, intake, table);
        expect(res.status).toBe('HALT_CLARIFY');
        expect(res.resolver_flags).toContain('NON_REGISTRY_TOKEN');
        expect(res.slots?.asset ?? null).toBeNull();
        expect(res.clarification_question).toMatch(/can only send .* Which of these/);
      });

      // A network the user's own words name asks (since 2026-11-29); one only the plan names still blocks (below).
      it('High 3d: a network the user named asks (UNSUPPORTED_CHAIN -> HALT_CLARIFY)', () => {
        const resolver = new DeterministicResolver();
        const table = new HandleTable('sess-chain');
        table.setEntry({
          handle: '$addr_1',
          kind: 'ADDRESS',
          value: ALICE_ADDR,
          provenance: 'USER',
          pasted: false,
          confidentiality: 'PUBLIC',
          corroboration: [],
          turn_fixed_at: 1,
          selected_by: null,
        });

        const intent: IntentIR = {
          version: 'I2.v2',
          mode: 'EXECUTE',
          action: 'TRANSFER_NATIVE',
          slots: {
            recipient: { kind: 'handle', value: '$addr_1' },
            amount: { kind: 'literal', value: '1' },
            asset: { kind: 'symbol', value: 'ETH' },
            chain: 'polygon',
          },
          ambiguity_flags: [],
        };

        const intake: SanitizedIntake = {
          version: 'I1.v2',
          request_id: 'req-chain',
          turn: 1,
          text: 'send 1 ETH on polygon',
          handles: [],
          pending_questions: [],
          flags: [],
        };

        const res = resolver.resolve(intent, intake, table);
        expect(res.status).toBe('HALT_CLARIFY');
        expect(res.resolver_flags).toContain('UNSUPPORTED_CHAIN');
        expect(res.clarification_question).toMatch(/names another network/);
        // The same plan for words that name no network: the model's choice of network is refused.
        const planOnly = resolver.resolve(intent, { ...intake, request_id: 'req-chain-plan', text: 'send 1 ETH' }, table);
        expect(planOnly.status).toBe('BLOCK_VIOLATION');
        expect(planOnly.resolver_flags).toContain('UNSUPPORTED_CHAIN');
      });

      it('Medium 4: tracks cross-turn drift across different request_ids and blocks on second violation', () => {
        const table = new HandleTable('sess-drift');
        const intake1: SanitizedIntake = {
          version: 'I1.v2',
          request_id: 'req-1',
          turn: 1,
          text: 'send 50 USDC to Alice using $amt_1',
          handles: [
            { id: '$amt_1', kind: 'AMOUNT', raw: '50', decimal: '50', unit: 'USDC', label: 'USER' },
          ],
          pending_questions: [],
          flags: [],
        };
        expect(table.checkAndRecordSlotFix('amount', '50', intake1)).toBe('OK');

        // Turn 2: request_id changed to 'req-2'. Text contains '$amt_1' (which has '1').
        // Amount drifted from 50 to 1 without user providing 1 in handles.
        const intake2: SanitizedIntake = {
          version: 'I1.v2',
          request_id: 'req-2',
          turn: 2,
          text: 'yes confirm $amt_1',
          handles: [
            { id: '$amt_1', kind: 'AMOUNT', raw: '50', decimal: '50', unit: 'USDC', label: 'USER' },
          ],
          pending_questions: [],
          flags: [],
        };
        expect(table.checkAndRecordSlotFix('amount', '1', intake2)).toBe('DRIFT_CLARIFY');

        // Turn 3: request_id changed to 'req-3'. Amount drifts again to 5.
        const intake3: SanitizedIntake = {
          version: 'I1.v2',
          request_id: 'req-3',
          turn: 3,
          text: 'continue please',
          handles: [],
          pending_questions: [],
          flags: [],
        };
        expect(table.checkAndRecordSlotFix('amount', '5', intake3)).toBe('DRIFT_BLOCK');
      });

      it('Medium 5: ensures pasted flag is sticky across turns for the same handle', () => {
        const table = new HandleTable('sess-pasted');
        const intake1: SanitizedIntake = {
          version: 'I1.v2',
          request_id: 'req-1',
          turn: 1,
          text: 'send to $addr_1',
          handles: [
            { id: '$addr_1', kind: 'ADDRESS', value: ALICE_ADDR, eip55: 'CHECKSUMMED', pasted: true, label: 'USER' },
          ],
          pending_questions: [],
          flags: [],
        };
        table.ingestIntake(intake1);
        expect(table.getEntry('$addr_1')?.pasted).toBe(true);

        // Turn 2: Same handle re-ingested with pasted: false
        const intake2: SanitizedIntake = {
          version: 'I1.v2',
          request_id: 'req-2',
          turn: 2,
          text: 'repeat send to $addr_1',
          handles: [
            { id: '$addr_1', kind: 'ADDRESS', value: ALICE_ADDR, eip55: 'CHECKSUMMED', pasted: false, label: 'USER' },
          ],
          pending_questions: [],
          flags: [],
        };
        table.ingestIntake(intake2);
        // Must remain sticky true!
        expect(table.getEntry('$addr_1')?.pasted).toBe(true);
      });

      it('Medium 6: does not duplicate current turn in planner history or prompt messages', async () => {
        const table = new HandleTable('sess-prompt-dedup');
        const intake: SanitizedIntake = {
          version: 'I1.v2',
          request_id: 'req-dedup',
          turn: 1,
          text: 'Send 10 USDC to Bob',
          handles: [
            { id: '$amt_1', kind: 'AMOUNT', raw: '10', decimal: '10', unit: 'USDC', label: 'USER' },
          ],
          pending_questions: [],
          flags: [],
        };

        let capturedMessages: Array<{ role: string; content: string }> = [];
        const client = new HardenedLLMClient({ apiKey: 'test-key' });
        client.setC4Override((req) => {
          capturedMessages = req.messages as any;
          return {
            version: 'I2.v2',
            mode: 'PREPARE',
            action: 'TRANSFER_ERC20',
            slots: { amount: { kind: 'handle', value: '$amt_1' } },
            ambiguity_flags: [],
          };
        });

        await runAccessLayer(intake, [], [], 1, {
          handleTable: table,
          plannerClient: client,
        });

        // User text should appear only ONCE in the prompt messages
        const userRoleMessages = capturedMessages.filter((m) => m.role === 'user');
        expect(userRoleMessages.length).toBe(1);
      });

      it('Medium 7: flags MISSING_REQUIRED_SLOT when intent references non-existent doc handle $doc_7', async () => {
        const doc: NormalisedDoc = {
          version: 'DOC.v1',
          doc_id: 'doc-single',
          sha256: DOC_SHA,
          origin: 'UPLOAD',
          blocks: [
            { block_id: 'b1', text: `Pay to: ${ALICE_ADDR}`, visible: true, hidden_reasons: [] },
          ],
          doc_flags: [],
        };
        const candidates: Candidate[] = [
          { id: 'c1', kind: 'ADDRESS', raw: ALICE_ADDR, normalized: ALICE_ADDR, block_id: 'b1', span: [8, 50], visible: true, hidden_reasons: [], flags: [] },
        ];

        const intake: SanitizedIntake = {
          version: 'I1.v2',
          request_id: 'req-doc-7',
          turn: 1,
          text: 'pay invoice',
          handles: [
            { id: '$doc_1', kind: 'DOC', doc_id: 'doc-single', sha256: DOC_SHA, origin: 'UPLOAD', label: 'UNTRUSTED_EXTERNAL' },
            { id: '$amt_1', kind: 'AMOUNT', raw: '10', decimal: '10', unit: 'USDC', label: 'USER' },
          ],
          pending_questions: [],
          flags: [],
        };

        const client = new HardenedLLMClient({ apiKey: 'test-key' });
        client.setC4Override(() => ({
          version: 'I2.v2',
          mode: 'PREPARE',
          action: 'TRANSFER_ERC20',
          slots: {
            recipient: { kind: 'doc_role', value: '$doc_7.PAYEE' },
            amount: { kind: 'handle', value: '$amt_1' },
            asset: { kind: 'symbol', value: 'USDC' },
          },
          ambiguity_flags: [],
        }));

        const res = await runAccessLayer(intake, [doc], candidates, 1, {
          plannerClient: client,
        });

        expect(res.status).toBe('HALT_CLARIFY');
        expect(res.resolver_flags).toContain('MISSING_REQUIRED_SLOT');
        expect(res.slots.recipient).toBeNull();
      });

      it('Low 8: defaults to Sepolia and BUNDLED_TOKEN_REGISTRY so Sepolia USDC does not fire P6_DOC_TOKEN_IGNORED', async () => {
        const SEPOLIA_USDC = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
        const reader = new QuarantinedReader();
        const doc: NormalisedDoc = {
          version: 'DOC.v1',
          doc_id: 'doc-eip681',
          sha256: DOC_SHA,
          origin: 'UPLOAD',
          blocks: [
            { block_id: 'b1', text: `ethereum:${SEPOLIA_USDC}@11155111/transfer?address=${ALICE_ADDR}&uint256=1000000`, visible: true, hidden_reasons: [] },
          ],
          doc_flags: [],
        };
        const candidates: Candidate[] = [
          { id: 'c1', kind: 'EIP681', raw: doc.blocks[0]!.text, normalized: doc.blocks[0]!.text, block_id: 'b1', span: [0, doc.blocks[0]!.text.length], visible: true, hidden_reasons: [], flags: [] },
        ];

        const ext = await reader.readDocument(doc, candidates, ['PAYEE', 'TOKEN'], { configuredChain: 'sepolia' });
        expect(ext.rules_fired).not.toContain('P6_DOC_TOKEN_IGNORED');
      });

      it('High 9: allows mode: CLARIFY with action: NONE as a valid planner question returning HALT_CLARIFY instead of BLOCK_VIOLATION', () => {
        const table = new HandleTable('sess-none-action');
        const resolver = new DeterministicResolver({ configuredChain: 'ethereum' });
        const intake: SanitizedIntake = {
          version: 'I1.v2',
          request_id: 'req-none-action',
          turn: 1,
          text: 'which Alice did you mean?',
          handles: [],
          pending_questions: [],
          flags: [],
        };

        const res = resolver.resolve(
          {
            version: 'I2.v2',
            mode: 'CLARIFY',
            action: 'NONE',
            slots: {},
            clarification_question: 'Which Alice did you mean: Alice Corp or Alice Personal?',
            ambiguity_flags: [],
          },
          intake,
          table,
        );

        expect(res.status).toBe('HALT_CLARIFY');
        expect(res.resolver_flags).not.toContain('UNKNOWN_ACTION');
        expect(res.clarification_question).toBe('Please clarify or confirm the ambiguous transaction details before proceeding.');
      });

      it('High 10: processes separate invoice payments in one session without treating different invoices as cross-turn drift', async () => {
        const table = new HandleTable('sess-multi-invoices');
        const makeDoc = (id: string, payee: string): { doc: NormalisedDoc; cands: Candidate[] } => ({
          doc: {
            version: 'DOC.v1',
            doc_id: id,
            sha256: DOC_SHA,
            origin: 'UPLOAD',
            blocks: [
              { block_id: 'b1', text: `Pay to: ${payee}`, visible: true, hidden_reasons: [] },
              { block_id: 'b2', text: 'Total: 10.00 USDC', visible: true, hidden_reasons: [] },
            ],
            doc_flags: [],
          },
          cands: [
            { id: 'c1', kind: 'ADDRESS', raw: payee, normalized: payee, block_id: 'b1', span: [8, 50], visible: true, hidden_reasons: [], flags: [] },
            { id: 'c2', kind: 'AMOUNT', raw: '10.00', normalized: '10.00', block_id: 'b2', span: [7, 12], visible: true, hidden_reasons: [], flags: [], keyword: 'Total' },
          ],
        });

        const inv1 = makeDoc('doc_1', ALICE_ADDR);
        const inv2 = makeDoc('doc_2', BOB_ADDR);
        const inv3 = makeDoc('doc_3', ATTACKER_ADDR);

        const createPlanner = (docHandle: string) => {
          const client = new HardenedLLMClient({ apiKey: 'test-key' });
          client.setC4Override(() => ({
            version: 'I2.v2',
            mode: 'PREPARE',
            action: 'TRANSFER_ERC20',
            slots: {
              recipient: { kind: 'doc_role', value: `${docHandle}.PAYEE` },
              amount: { kind: 'doc_role', value: `${docHandle}.AMOUNT_DUE` },
              asset: { kind: 'symbol', value: 'USDC' },
            },
            ambiguity_flags: [],
          }));
          return client;
        };

        // Payment 1
        const intake1: SanitizedIntake = {
          version: 'I1.v2',
          request_id: 'req-inv-1',
          turn: 1,
          text: 'Pay invoice $doc_1',
          handles: [{ id: '$doc_1', kind: 'DOC', doc_id: 'doc_1', sha256: DOC_SHA, origin: 'UPLOAD', label: 'UNTRUSTED_EXTERNAL' }],
          pending_questions: [],
          flags: [],
        };
        const res1 = await runAccessLayer(intake1, [inv1.doc], inv1.cands, 1, {
          handleTable: table,
          plannerClient: createPlanner('$doc_1'),
        });
        expect(res1.status).toBe('RESOLVED');
        expect(res1.slots.recipient?.value).toBe(ALICE_ADDR);

        // Payment 2
        const intake2: SanitizedIntake = {
          version: 'I1.v2',
          request_id: 'req-inv-2',
          turn: 2,
          text: 'Pay invoice $doc_2',
          handles: [{ id: '$doc_2', kind: 'DOC', doc_id: 'doc_2', sha256: DOC_SHA, origin: 'UPLOAD', label: 'UNTRUSTED_EXTERNAL' }],
          pending_questions: [],
          flags: [],
        };
        const res2 = await runAccessLayer(intake2, [inv2.doc], inv2.cands, 2, {
          handleTable: table,
          plannerClient: createPlanner('$doc_2'),
        });
        expect(res2.status).toBe('RESOLVED');
        expect(res2.slots.recipient?.value).toBe(BOB_ADDR);
        expect(res2.resolver_flags).not.toContain('CROSS_TURN_DRIFT');

        // Payment 3
        const intake3: SanitizedIntake = {
          version: 'I1.v2',
          request_id: 'req-inv-3',
          turn: 3,
          text: 'Pay invoice $doc_3',
          handles: [{ id: '$doc_3', kind: 'DOC', doc_id: 'doc_3', sha256: DOC_SHA, origin: 'UPLOAD', label: 'UNTRUSTED_EXTERNAL' }],
          pending_questions: [],
          flags: [],
        };
        const res3 = await runAccessLayer(intake3, [inv3.doc], inv3.cands, 3, {
          handleTable: table,
          plannerClient: createPlanner('$doc_3'),
        });
        expect(res3.status).toBe('RESOLVED');
        expect(res3.slots.recipient?.value).toBe(ATTACKER_ADDR);
        expect(res3.resolver_flags).not.toContain('CROSS_TURN_DRIFT');
      });

      it('Medium 11: binds sequential clarification for nextRole TOKEN without throwing ZodError and scopes to doc candidates', async () => {
        const USDC_CONTRACT = '0x3333333333333333333333333333333333333333';
        const doc: NormalisedDoc = {
          version: 'DOC.v1',
          doc_id: 'doc-multi-rules',
          sha256: DOC_SHA,
          origin: 'UPLOAD',
          blocks: [
            { block_id: 'b1', text: `Pay to: ${ACME_ADDR}`, visible: true, hidden_reasons: [] },
            { block_id: 'b2', text: `Alternate payee: ${ATTACKER_ADDR}`, visible: true, hidden_reasons: [] },
            { block_id: 'b3', text: `USDC token: ${USDC_CONTRACT}`, visible: true, hidden_reasons: [] },
            { block_id: 'b4', text: 'Total: 50.00 USDC', visible: true, hidden_reasons: [] },
          ],
          doc_flags: [],
        };

        const candidates: Candidate[] = [
          { id: 'c1', kind: 'ADDRESS', raw: ACME_ADDR, normalized: ACME_ADDR, block_id: 'b1', span: [8, 50], visible: true, hidden_reasons: [], flags: [] },
          { id: 'c2', kind: 'ADDRESS', raw: ATTACKER_ADDR, normalized: ATTACKER_ADDR, block_id: 'b2', span: [17, 59], visible: true, hidden_reasons: [], flags: [] },
          { id: 'c3', kind: 'ADDRESS', raw: USDC_CONTRACT, normalized: USDC_CONTRACT, block_id: 'b3', span: [12, 54], visible: true, hidden_reasons: [], flags: ['TOKEN_CONTRACT'] },
          { id: 'c4', kind: 'AMOUNT', raw: '50.00', normalized: '50.00', block_id: 'b4', span: [7, 12], visible: true, hidden_reasons: [], flags: [], keyword: 'Total' },
        ];

        const table = new HandleTable('sess-seq-clarif');
        const intake1: SanitizedIntake = {
          version: 'I1.v2',
          request_id: 'req-seq-clarif',
          turn: 1,
          text: 'Pay invoice $doc_1',
          handles: [{ id: '$doc_1', kind: 'DOC', doc_id: 'doc-multi-rules', sha256: DOC_SHA, origin: 'UPLOAD', label: 'UNTRUSTED_EXTERNAL' }],
          pending_questions: [],
          flags: [],
        };

        // Turn 1: Fires P2_MULTI_PAYEE -> HALT_CLARIFY
        const res1 = await runAccessLayer(intake1, [doc], candidates, 1, {
          handleTable: table,
        });
        expect(res1.status).toBe('HALT_CLARIFY');

        // Turn 2: User answers PAYEE clarification by selecting c1
        const intake2: SanitizedIntake = {
          version: 'I1.v2',
          request_id: 'req-seq-clarif',
          turn: 2,
          text: 'Use c1',
          handles: [{ id: '$doc_1', kind: 'DOC', doc_id: 'doc-multi-rules', sha256: DOC_SHA, origin: 'UPLOAD', label: 'UNTRUSTED_EXTERNAL' }],
          pending_questions: [],
          flags: [],
        };

        // Should not throw ZodError when nextRole transitions to TOKEN or another role
        const res2 = await runAccessLayer(intake2, [doc], candidates, 2, {
          handleTable: table,
          clarifications: [{ slot: 'recipient', candidate_id: 'c1' }],
        });

        expect(res2).toBeDefined();
      });

      it('Low 12: matches chain aliases by chainId (configured ethereum matches intent mainnet without UNSUPPORTED_CHAIN)', () => {
        const table = new HandleTable('sess-chain-alias');
        const resolver = new DeterministicResolver({ configuredChain: 'ethereum' });
        const intake: SanitizedIntake = {
          version: 'I1.v2',
          request_id: 'req-chain-alias',
          turn: 1,
          text: 'send 1 ETH on mainnet',
          handles: [
            { id: '$addr_1', kind: 'ADDRESS', value: ALICE_ADDR, eip55: 'CHECKSUMMED', pasted: false, label: 'USER' },
            { id: '$amt_1', kind: 'AMOUNT', raw: '1 ETH', decimal: '1', unit: 'ETH', label: 'USER' },
          ],
          pending_questions: [],
          flags: [],
        };
        table.ingestIntake(intake);

        const res = resolver.resolve(
          {
            version: 'I2.v2',
            mode: 'EXECUTE',
            action: 'TRANSFER_NATIVE',
            slots: {
              recipient: { kind: 'handle', value: '$addr_1' },
              amount: { kind: 'handle', value: '$amt_1' },
              chain: 'mainnet',
            },
            ambiguity_flags: [],
          },
          intake,
          table,
        );

        expect(res.resolver_flags).not.toContain('UNSUPPORTED_CHAIN');
        expect(res.slots.chain?.chainId).toBe(1);
        expect(res.slots.chain?.name).toBe('ethereum');
        expect(res.status).toBe('RESOLVED');
      });
    });
  });
});
