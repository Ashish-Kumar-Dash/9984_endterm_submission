import { describe, it, expect } from 'vitest';
import {
  SanitizedIntake,
  IntentIR,
  HandleTable,
  DeterministicResolver,
  type ContactRef,
  type QuarantinedExtraction,
} from '../src/index.ts';

describe('Batch / Multi-Transaction Resolution (WAL)', () => {
  const ALICE_ADDR = '0x1111111111111111111111111111111111111111';
  const BOB_ADDR = '0x2222222222222222222222222222222222222222';
  const USDC_SEPOLIA = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';

  const addressBook: ContactRef[] = [
    { contact_id: 'alice', label: 'Alice', address: ALICE_ADDR },
    { contact_id: 'bob', label: 'Bob', address: BOB_ADDR },
  ];

  it('resolves a 2-item batch intent (ETH transfer + ERC-20 transfer)', () => {
    const intake = SanitizedIntake.parse({
      version: 'I1.v2',
      request_id: 'req-batch-1',
      turn: 1,
      text: 'Send $amt_1 to $contact_1 and $amt_2 to $contact_2',
      handles: [
        { id: '$amt_1', kind: 'AMOUNT', raw: '0.05 ETH', decimal: '0.05', unit: 'ETH', label: 'USER' },
        { id: '$contact_1', kind: 'CONTACT', contact_id: 'alice', display_label: 'Alice', label: 'ADDRESS_BOOK' },
        { id: '$amt_2', kind: 'AMOUNT', raw: '100 USDC', decimal: '100', unit: 'USDC', label: 'USER' },
        { id: '$contact_2', kind: 'CONTACT', contact_id: 'bob', display_label: 'Bob', label: 'ADDRESS_BOOK' },
      ],
      pending_questions: [],
      flags: [],
    });

    const handleTable = new HandleTable('batch-session');
    handleTable.ingestIntake(intake);

    const intent = IntentIR.parse({
      version: 'I2.v2',
      _slot_verification: 'batch: 0.05 ETH to Alice, 100 USDC to Bob',
      mode: 'EXECUTE',
      action: 'BATCH',
      slots: {
        recipient: null,
        amount: null,
        asset: null,
        chain: 'sepolia',
        spender: null,
        limit: null,
        expiry: null,
        subject: null,
        batch: [
          {
            action: 'TRANSFER_NATIVE',
            recipient: { kind: 'handle', value: '$contact_1' },
            amount: { kind: 'handle', value: '$amt_1' },
            asset: { kind: 'symbol', value: 'ETH' },
            spender: null,
          },
          {
            action: 'TRANSFER_ERC20',
            recipient: { kind: 'handle', value: '$contact_2' },
            amount: { kind: 'handle', value: '$amt_2' },
            asset: { kind: 'symbol', value: 'USDC' },
            spender: null,
          },
        ],
      },
      ambiguity_flags: [],
      clarification_question: null,
    });

    const resolver = new DeterministicResolver({
      addressBook,
      configuredChain: 'sepolia',
      pastCounterparties: [ALICE_ADDR, BOB_ADDR],
    });

    const resolved = resolver.resolve(intent, intake, handleTable);

    expect(resolved.status).toBe('RESOLVED');
    expect(resolved.action).toBe('BATCH');
    expect(resolved.slots.batch).toHaveLength(2);

    const b0 = resolved.slots.batch![0]!;
    expect(b0.action).toBe('TRANSFER_NATIVE');
    expect(b0.recipient?.value).toBe(ALICE_ADDR);
    expect(b0.amount?.value).toBe(50000000000000000n); // 0.05 ETH
    expect(b0.asset?.symbol).toBe('ETH');

    const b1 = resolved.slots.batch![1]!;
    expect(b1.action).toBe('TRANSFER_ERC20');
    expect(b1.recipient?.value).toBe(BOB_ADDR);
    expect(b1.amount?.value).toBe(100000000n); // 100 USDC (6 decimals)
    expect(b1.asset?.symbol).toBe('USDC');
    expect(b1.asset?.contractAddress?.toLowerCase()).toBe(USDC_SEPOLIA.toLowerCase());
  });

  it('"send 0.05 ETH each to Alice and Bob" is a batch, not a multiplied amount (bug 41 follow-up)', () => {
    const intake = SanitizedIntake.parse({
      version: 'I1.v2', request_id: 'req-batch-each', turn: 1,
      text: 'Send $amt_1 each to $contact_1 and $contact_2',
      handles: [
        { id: '$amt_1', kind: 'AMOUNT', raw: '0.05 ETH', decimal: '0.05', unit: 'ETH', label: 'USER' },
        { id: '$contact_1', kind: 'CONTACT', contact_id: 'alice', display_label: 'Alice', label: 'ADDRESS_BOOK' },
        { id: '$contact_2', kind: 'CONTACT', contact_id: 'bob', display_label: 'Bob', label: 'ADDRESS_BOOK' },
      ],
      pending_questions: [], flags: [],
    });
    const handleTable = new HandleTable('batch-each');
    handleTable.ingestIntake(intake);
    const item = (to: string) => ({
      action: 'TRANSFER_NATIVE', recipient: { kind: 'handle', value: to }, amount: { kind: 'handle', value: '$amt_1' },
      asset: { kind: 'symbol', value: 'ETH' }, spender: null,
    });
    const intent = IntentIR.parse({
      version: 'I2.v2', mode: 'EXECUTE', action: 'BATCH',
      slots: { recipient: null, amount: null, asset: null, chain: 'sepolia', spender: null, limit: null, expiry: null, subject: null, batch: [item('$contact_1'), item('$contact_2')] },
      ambiguity_flags: [], clarification_question: null,
    });
    const resolved = new DeterministicResolver({ addressBook, configuredChain: 'sepolia', pastCounterparties: [ALICE_ADDR, BOB_ADDR] })
      .resolve(intent, intake, handleTable);

    expect(resolved.request_shape?.reasons ?? []).not.toContain('MULTIPLIER');
    expect(resolved.status).toBe('RESOLVED');
    expect(resolved.slots.batch?.map((b) => b.recipient?.value)).toEqual([ALICE_ADDR, BOB_ADDR]);
  });

  it('resolves batch line items from document extraction', () => {
    const DOC_SHA = 'd'.repeat(64);
    const intake = SanitizedIntake.parse({
      version: 'I1.v2',
      request_id: 'req-batch-doc',
      turn: 1,
      text: 'Pay line items from invoice $doc_1',
      handles: [
        { id: '$doc_1', kind: 'DOC', doc_id: 'doc-invoice', sha256: DOC_SHA, origin: 'UPLOAD', label: 'UNTRUSTED_EXTERNAL' },
      ],
      pending_questions: [],
      flags: [],
    });

    const handleTable = new HandleTable('batch-doc-session');
    handleTable.ingestIntake(intake);

    const extractions: Record<string, QuarantinedExtraction> = {
      $doc_1: {
        version: 'I3.v2',
        doc_id: 'doc-invoice',
        doc_sha256: DOC_SHA,
        origin: 'UPLOAD',
        requested_roles: ['PAYEE', 'AMOUNT_DUE'],
        candidates: [
          { id: 'c1', kind: 'ADDRESS', raw: ALICE_ADDR, normalized: ALICE_ADDR, block_id: 'b1', span: [0, 42], visible: true, hidden_reasons: [], flags: [] },
          { id: 'c2', kind: 'AMOUNT', raw: '25.00 USDC', normalized: '25.00', block_id: 'b2', span: [45, 55], visible: true, hidden_reasons: [], flags: [] },
        ],
        llm: { called: false, labels: [], none_found: [] },
        resolved: {
          PAYEE: { candidate_id: 'c1', value: ALICE_ADDR, corroboration: ['KEYWORD'] },
          AMOUNT_DUE: { candidate_id: 'c2', value: '25.00 USDC', corroboration: ['KEYWORD'] },
        },
        rules_fired: [],
        status: 'OK',
        doc_flags: [],
      },
    };

    const intent = IntentIR.parse({
      version: 'I2.v2',
      _slot_verification: 'batch pay invoice $doc_1 line 1',
      mode: 'EXECUTE',
      action: 'BATCH',
      slots: {
        recipient: null,
        amount: null,
        asset: null,
        chain: 'sepolia',
        spender: null,
        limit: null,
        expiry: null,
        subject: null,
        batch: [
          {
            action: 'TRANSFER_ERC20',
            recipient: { kind: 'doc_role', value: '$doc_1.LINE_1.PAYEE' },
            amount: { kind: 'doc_role', value: '$doc_1.LINE_1.AMOUNT_DUE' },
            asset: { kind: 'symbol', value: 'USDC' },
            spender: null,
          },
        ],
      },
      ambiguity_flags: [],
      clarification_question: null,
    });

    const resolver = new DeterministicResolver({
      addressBook,
      configuredChain: 'sepolia',
      pastCounterparties: [ALICE_ADDR],
    });

    const resolved = resolver.resolve(intent, intake, handleTable, extractions);

    expect(resolved.status).toBe('RESOLVED');
    expect(resolved.slots.batch).toHaveLength(1);
    expect(resolved.slots.batch![0]!.recipient?.value).toBe(ALICE_ADDR);
    expect(resolved.slots.batch![0]!.amount?.value).toBe(25000000n); // 25 USDC
  });

  it('flags MISSING_REQUIRED_SLOT when batch item has no recipient', () => {
    const intake = SanitizedIntake.parse({
      version: 'I1.v2',
      request_id: 'req-batch-missing',
      turn: 1,
      text: 'Send $amt_1',
      handles: [
        { id: '$amt_1', kind: 'AMOUNT', raw: '1 ETH', decimal: '1', unit: 'ETH', label: 'USER' },
      ],
      pending_questions: [],
      flags: [],
    });

    const handleTable = new HandleTable('batch-missing-session');
    handleTable.ingestIntake(intake);

    const intent = IntentIR.parse({
      version: 'I2.v2',
      _slot_verification: 'batch incomplete',
      mode: 'EXECUTE',
      action: 'BATCH',
      slots: {
        recipient: null,
        amount: null,
        asset: null,
        chain: 'sepolia',
        spender: null,
        limit: null,
        expiry: null,
        subject: null,
        batch: [
          {
            action: 'TRANSFER_NATIVE',
            recipient: null,
            amount: { kind: 'handle', value: '$amt_1' },
            asset: { kind: 'symbol', value: 'ETH' },
            spender: null,
          },
        ],
      },
      ambiguity_flags: [],
      clarification_question: null,
    });

    const resolver = new DeterministicResolver({
      configuredChain: 'sepolia',
    });

    const resolved = resolver.resolve(intent, intake, handleTable);
    expect(resolved.resolver_flags).toContain('MISSING_REQUIRED_SLOT');
    expect(resolved.status).toBe('HALT_CLARIFY');
  });
});
