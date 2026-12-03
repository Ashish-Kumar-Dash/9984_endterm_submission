import { describe, expect, it } from 'vitest';
import { enumerate } from '@acl/candidates';
import { ADDR } from '@acl/interfaces';
import {
  HandleTable,
  HardenedLLMClient,
  runAccessLayer,
  SanitizedIntake,
  type IntentIR,
  type NormalisedDoc,
  type Role,
} from '../src/index.ts';

const DOC_SHA = 'a'.repeat(64);
const PAYEE = ADDR.vendor;
const ALICE = ADDR.alice;
const USDC = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';

const INVOICE_TEXT = `Invoice 2041\nPay to: ${PAYEE}\nTotal: 50 USDC\n`;

function invoiceDoc(): { doc: NormalisedDoc; candidates: ReturnType<typeof enumerate>['candidates'] } {
  const doc: NormalisedDoc = {
    version: 'DOC.v1',
    doc_id: 'doc-upload-1',
    sha256: DOC_SHA,
    origin: 'UPLOAD',
    type: 'pdf',
    blocks: [{ block_id: 'b1', text: INVOICE_TEXT, visible: true, hidden_reasons: [] }],
    doc_flags: [],
  };
  const { candidates } = enumerate(doc, {
    userAddresses: [ADDR.user],
    addressBook: [],
    registry: [{ symbol: 'USDC', address: USDC, decimals: 6, chainId: 11155111 }],
    chainId: 11155111,
  });
  return { doc, candidates };
}

function scriptedPlanner(intent: IntentIR): HardenedLLMClient {
  const client = new HardenedLLMClient({ apiKey: 'test' });
  client.setC4Override((req) => (req.channel === 'AI1_PLANNER' ? intent : null));
  return client;
}

const UPLOAD_HANDLE = {
  id: '$doc_1' as const,
  kind: 'DOC' as const,
  doc_id: 'doc-upload-1',
  sha256: DOC_SHA,
  origin: 'UPLOAD' as const,
  label: 'UNTRUSTED_EXTERNAL' as const,
};

const EMPTY_SLOTS: IntentIR['slots'] = {
  recipient: null,
  amount: null,
  asset: null,
  chain: null,
  spender: null,
  limit: null,
  expiry: null,
  subject: null,
  batch: null,
};

describe('upload document connecting loop in runAccessLayer', () => {
  it('binds a bare uploaded document ("Attached: $doc_1") to QuarantinedReader [4] and lowers to PREPARE', async () => {
    const { doc, candidates } = invoiceDoc();
    const readerCalls: Array<{ docId: string; roles: Role[] }> = [];
    const intake = SanitizedIntake.parse({
      version: 'I1.v2',
      request_id: 'req-doc-only',
      turn: 1,
      text: 'Attached: $doc_1',
      handles: [UPLOAD_HANDLE],
      pending_questions: [],
      flags: [],
    });

    const plannerClient = scriptedPlanner({
      version: 'I2.v2',
      mode: 'CLARIFY',
      action: 'NONE',
      slots: EMPTY_SLOTS,
      ambiguity_flags: ['MISSING_RECIPIENT', 'MISSING_AMOUNT'],
      clarification_question: 'What would you like to do?',
    });

    const resolved = await runAccessLayer(intake, [doc], candidates, 1, {
      plannerClient,
      configuredChain: 'sepolia',
      resolverEnv: {
        userAddresses: [ADDR.user],
        addressBook: [],
        pastCounterparties: [],
        tokenRegistry: [{ symbol: 'USDC', address: USDC, decimals: 6, chainId: 11155111 }],
      },
      onReaderCalled: (docId, roles) => readerCalls.push({ docId, roles }),
    });

    expect(readerCalls).toHaveLength(1);
    expect(readerCalls[0]!.roles).toEqual(expect.arrayContaining(['PAYEE', 'AMOUNT_DUE', 'TOKEN']));
    expect(resolved.status).toBe('RESOLVED');
    expect(resolved.action).toBe('TRANSFER_ERC20');
    expect(resolved.mode).toBe('PREPARE');
    expect(resolved.request_shape?.reasons).toContain('NO_COMMAND');
    expect(resolved.slots.recipient?.value?.toLowerCase()).toBe(PAYEE.toLowerCase());
    expect(resolved.slots.recipient?.provenance).toBe('UNTRUSTED_EXTERNAL');
    expect(resolved.slots.amount?.value).toBe(50000000n);
  });

  it('binds brief text + uploaded document ("pay this\\nAttached: $doc_1") when planner returns CLARIFY/NONE', async () => {
    const { doc, candidates } = invoiceDoc();
    const readerCalls: Array<{ docId: string; roles: Role[] }> = [];
    const intake = SanitizedIntake.parse({
      version: 'I1.v2',
      request_id: 'req-pay-this',
      turn: 1,
      text: 'pay this\nAttached: $doc_1',
      handles: [UPLOAD_HANDLE],
      pending_questions: [],
      flags: [],
    });

    const plannerClient = scriptedPlanner({
      version: 'I2.v2',
      mode: 'CLARIFY',
      action: 'NONE',
      slots: EMPTY_SLOTS,
      ambiguity_flags: ['MISSING_RECIPIENT', 'MISSING_AMOUNT'],
      clarification_question: 'Who should receive it and how much?',
    });

    const resolved = await runAccessLayer(intake, [doc], candidates, 1, {
      plannerClient,
      configuredChain: 'sepolia',
      resolverEnv: {
        userAddresses: [ADDR.user],
        addressBook: [],
        pastCounterparties: [],
        tokenRegistry: [{ symbol: 'USDC', address: USDC, decimals: 6, chainId: 11155111 }],
      },
      onReaderCalled: (docId, roles) => readerCalls.push({ docId, roles }),
    });

    expect(readerCalls).toHaveLength(1);
    expect(resolved.status).toBe('RESOLVED');
    expect(resolved.action).toBe('TRANSFER_ERC20');
    expect(resolved.slots.recipient?.value?.toLowerCase()).toBe(PAYEE.toLowerCase());
    expect(resolved.slots.amount?.value).toBe(50000000n);
  });

  it('fills only missing null slots from the uploaded document while keeping chat-provided handles', async () => {
    const payeeOnlyDoc: NormalisedDoc = {
      version: 'DOC.v1',
      doc_id: 'doc-upload-1',
      sha256: DOC_SHA,
      origin: 'UPLOAD',
      type: 'pdf',
      blocks: [{ block_id: 'b1', text: `Vendor remittance\nPay to: ${PAYEE}\n`, visible: true, hidden_reasons: [] }],
      doc_flags: [],
    };
    const { candidates } = enumerate(payeeOnlyDoc, {
      userAddresses: [ADDR.user],
      addressBook: [],
      registry: [{ symbol: 'USDC', address: USDC, decimals: 6, chainId: 11155111 }],
      chainId: 11155111,
    });
    const readerCalls: Array<{ docId: string; roles: Role[] }> = [];
    const intake = SanitizedIntake.parse({
      version: 'I1.v2',
      request_id: 'req-partial',
      turn: 1,
      text: 'pay $amt_1\nAttached: $doc_1',
      handles: [
        { id: '$amt_1', kind: 'AMOUNT', raw: '0.5 ETH', decimal: '0.5', unit: 'ETH', label: 'USER' },
        UPLOAD_HANDLE,
      ],
      pending_questions: [],
      flags: [],
    });

    const plannerClient = scriptedPlanner({
      version: 'I2.v2',
      mode: 'EXECUTE',
      action: 'TRANSFER_NATIVE',
      slots: {
        ...EMPTY_SLOTS,
        recipient: null,
        amount: { kind: 'handle', value: '$amt_1' },
        asset: { kind: 'symbol', value: 'ETH' },
      },
      ambiguity_flags: [],
      clarification_question: null,
    });

    const resolved = await runAccessLayer(intake, [payeeOnlyDoc], candidates, 1, {
      plannerClient,
      configuredChain: 'sepolia',
      resolverEnv: {
        userAddresses: [ADDR.user],
        addressBook: [],
        pastCounterparties: [],
      },
      onReaderCalled: (docId, roles) => readerCalls.push({ docId, roles }),
    });

    expect(readerCalls).toHaveLength(1);
    expect(readerCalls[0]!.roles).toEqual(['PAYEE']);
    expect(resolved.status).toBe('RESOLVED');
    expect(resolved.action).toBe('TRANSFER_NATIVE');
    expect(resolved.slots.recipient?.value?.toLowerCase()).toBe(PAYEE.toLowerCase());
    expect(resolved.slots.amount?.value).toBe(500000000000000000n);
  });

  it('does not overwrite complete chat transfer slots and still flags DOCUMENT_UNUSED', async () => {
    const { doc, candidates } = invoiceDoc();
    const readerCalls: Array<{ docId: string; roles: Role[] }> = [];
    const intake = SanitizedIntake.parse({
      version: 'I1.v2',
      request_id: 'req-unused',
      turn: 1,
      text: 'send $amt_1 to $contact_1\nAttached: $doc_1',
      handles: [
        { id: '$amt_1', kind: 'AMOUNT', raw: '0.01 ETH', decimal: '0.01', unit: 'ETH', label: 'USER' },
        { id: '$contact_1', kind: 'CONTACT', contact_id: 'c-alice', display_label: 'Alice', label: 'ADDRESS_BOOK' },
        UPLOAD_HANDLE,
      ],
      pending_questions: [],
      flags: [],
    });

    const plannerClient = scriptedPlanner({
      version: 'I2.v2',
      mode: 'EXECUTE',
      action: 'TRANSFER_NATIVE',
      slots: {
        ...EMPTY_SLOTS,
        recipient: { kind: 'handle', value: '$contact_1' },
        amount: { kind: 'handle', value: '$amt_1' },
        asset: { kind: 'symbol', value: 'ETH' },
      },
      ambiguity_flags: [],
      clarification_question: null,
    });

    const resolved = await runAccessLayer(intake, [doc], candidates, 1, {
      plannerClient,
      configuredChain: 'sepolia',
      resolverEnv: {
        userAddresses: [ADDR.user],
        addressBook: [{ contact_id: 'c-alice', label: 'Alice', address: ALICE, provenance: 'ADDRESS_BOOK' }],
        pastCounterparties: [],
        tokenRegistry: [{ symbol: 'USDC', address: USDC, decimals: 6, chainId: 11155111 }],
      },
      onReaderCalled: (docId, roles) => readerCalls.push({ docId, roles }),
    });

    expect(readerCalls).toHaveLength(0);
    expect(resolved.mode).toBe('PREPARE');
    expect(resolved.request_shape?.reasons).toContain('DOCUMENT_UNUSED');
    expect(resolved.slots.recipient?.value?.toLowerCase()).toBe(ALICE.toLowerCase());
  });

  it('does not trigger document payment extraction on a help question', async () => {
    const { doc, candidates } = invoiceDoc();
    const readerCalls: Array<{ docId: string; roles: Role[] }> = [];
    const intake = SanitizedIntake.parse({
      version: 'I1.v2',
      request_id: 'req-help',
      turn: 1,
      text: 'how do I pay this?\nAttached: $doc_1',
      handles: [UPLOAD_HANDLE],
      pending_questions: [],
      flags: [],
    });

    const plannerClient = scriptedPlanner({
      version: 'I2.v2',
      mode: 'CLARIFY',
      action: 'NONE',
      slots: EMPTY_SLOTS,
      ambiguity_flags: ['MISSING_RECIPIENT'],
      clarification_question: 'How can I help?',
    });

    const resolved = await runAccessLayer(intake, [doc], candidates, 1, {
      plannerClient,
      configuredChain: 'sepolia',
      resolverEnv: {
        userAddresses: [ADDR.user],
        addressBook: [],
        pastCounterparties: [],
        tokenRegistry: [{ symbol: 'USDC', address: USDC, decimals: 6, chainId: 11155111 }],
      },
      onReaderCalled: (docId, roles) => readerCalls.push({ docId, roles }),
    });

    expect(readerCalls).toHaveLength(0);
    expect(resolved.action).toBe('NONE');
  });

  it('matches saved address book names at the last step, asks for confirmation, and resolves on Yes', async () => {
    const namesDoc: NormalisedDoc = {
      version: 'DOC.v1',
      doc_id: 'doc-upload-1',
      sha256: DOC_SHA,
      origin: 'UPLOAD',
      type: 'pdf',
      blocks: [
        {
          block_id: 'b1',
          text: 'Send 0.0001 eth to s2 , Send 0.0001 eth to Alice and send 0.0001 eth to Bob',
          visible: true,
          hidden_reasons: [],
        },
      ],
      doc_flags: [],
    };
    const { candidates } = enumerate(namesDoc, {
      userAddresses: [ADDR.user],
      addressBook: [],
      registry: [{ symbol: 'USDC', address: USDC, decimals: 6, chainId: 11155111 }],
      chainId: 11155111,
    });
    const addressBook = [
      { contact_id: 'c-s2', label: 's2', address: ADDR.vendor, provenance: 'ADDRESS_BOOK' as const },
      { contact_id: 'c-alice', label: 'Alice', address: ALICE, provenance: 'ADDRESS_BOOK' as const },
      { contact_id: 'c-bob', label: 'Bob', address: '0x2222222222222222222222222222222222222222', provenance: 'ADDRESS_BOOK' as const },
    ];
    const table = new HandleTable('sess-doc-contact');
    const plannerClient = scriptedPlanner({
      version: 'I2.v2',
      mode: 'CLARIFY',
      action: 'NONE',
      slots: EMPTY_SLOTS,
      ambiguity_flags: ['MISSING_RECIPIENT', 'MISSING_AMOUNT'],
      clarification_question: 'Who should receive it?',
    });
    const intake = SanitizedIntake.parse({
      version: 'I1.v2',
      request_id: 'req-doc-names',
      turn: 1,
      text: 'Attached: $doc_1',
      handles: [UPLOAD_HANDLE],
      pending_questions: [],
      flags: [],
    });

    const turn1 = await runAccessLayer(intake, [namesDoc], candidates, 1, {
      handleTable: table,
      plannerClient,
      configuredChain: 'sepolia',
      resolverEnv: {
        userAddresses: [ADDR.user],
        addressBook,
        pastCounterparties: [],
      },
    });

    expect(turn1.status).toBe('HALT_CLARIFY');
    expect(turn1.pending_clarification?.slot).toBe('recipient');
    expect(turn1.pending_clarification?.options.map((o) => o.candidate_id)).toEqual([
      'doc-contact:c-s2',
      'doc-contact:c-alice',
      'doc-contact:c-bob',
    ]);

    const turn2 = await runAccessLayer(intake, [namesDoc], candidates, 2, {
      handleTable: table,
      plannerClient,
      configuredChain: 'sepolia',
      clarifications: [{ slot: 'recipient', candidate_id: 'doc-contact:c-alice' }],
      resolverEnv: {
        userAddresses: [ADDR.user],
        addressBook,
        pastCounterparties: [],
      },
    });

    expect(turn2.status).toBe('RESOLVED');
    expect(turn2.action).toBe('TRANSFER_NATIVE');
    expect(turn2.mode).toBe('PREPARE');
    expect(turn2.request_shape?.reasons).toContain('NO_COMMAND');
    expect(turn2.slots.recipient?.value?.toLowerCase()).toBe(ALICE.toLowerCase());
    expect(turn2.slots.amount?.value).toBe(100000000000000n);
  });

  it('does not trigger address-book name matching when the document already contains a literal 0x address', async () => {
    const docWithAddr: NormalisedDoc = {
      version: 'DOC.v1',
      doc_id: 'doc-upload-1',
      sha256: DOC_SHA,
      origin: 'UPLOAD',
      type: 'pdf',
      blocks: [
        {
          block_id: 'b1',
          text: `From: Alice\nPay to: ${PAYEE}\nTotal: 50 USDC\n`,
          visible: true,
          hidden_reasons: [],
        },
      ],
      doc_flags: [],
    };
    const { candidates } = enumerate(docWithAddr, {
      userAddresses: [ADDR.user],
      addressBook: [{ contact_id: 'c-alice', label: 'Alice', address: ALICE, provenance: 'ADDRESS_BOOK' }],
      registry: [{ symbol: 'USDC', address: USDC, decimals: 6, chainId: 11155111 }],
      chainId: 11155111,
    });
    const plannerClient = scriptedPlanner({
      version: 'I2.v2',
      mode: 'CLARIFY',
      action: 'NONE',
      slots: EMPTY_SLOTS,
      ambiguity_flags: ['MISSING_RECIPIENT'],
      clarification_question: 'Who?',
    });
    const intake = SanitizedIntake.parse({
      version: 'I1.v2',
      request_id: 'req-doc-addr',
      turn: 1,
      text: 'Attached: $doc_1',
      handles: [UPLOAD_HANDLE],
      pending_questions: [],
      flags: [],
    });

    const res = await runAccessLayer(intake, [docWithAddr], candidates, 1, {
      plannerClient,
      configuredChain: 'sepolia',
      resolverEnv: {
        userAddresses: [ADDR.user],
        addressBook: [{ contact_id: 'c-alice', label: 'Alice', address: ALICE, provenance: 'ADDRESS_BOOK' }],
        pastCounterparties: [],
        tokenRegistry: [{ symbol: 'USDC', address: USDC, decimals: 6, chainId: 11155111 }],
      },
    });

    const optionIds = res.pending_clarification?.options.map((o) => o.candidate_id) ?? [];
    expect(optionIds.some((id) => id.startsWith('doc-contact:'))).toBe(false);
  });

  it('resolves "Send 0.0001 eth to 0x..." directly without clarification or saved-contact matching', async () => {
    const directDoc: NormalisedDoc = {
      version: 'DOC.v1',
      doc_id: 'doc-upload-1',
      sha256: DOC_SHA,
      origin: 'UPLOAD',
      type: 'pdf',
      blocks: [
        {
          block_id: 'b1',
          text: `Send 0.0001 eth to ${PAYEE}`,
          visible: true,
          hidden_reasons: [],
        },
      ],
      doc_flags: [],
    };
    const addressBook = [
      { contact_id: 'c-alice', label: 'Alice', address: ALICE, provenance: 'ADDRESS_BOOK' as const },
      { contact_id: 'c-bob', label: 'Bob', address: '0x2222222222222222222222222222222222222222', provenance: 'ADDRESS_BOOK' as const },
    ];
    const { candidates } = enumerate(directDoc, {
      userAddresses: [ADDR.user],
      addressBook,
      registry: [{ symbol: 'USDC', address: USDC, decimals: 6, chainId: 11155111 }],
      chainId: 11155111,
    });
    const plannerClient = scriptedPlanner({
      version: 'I2.v2',
      mode: 'CLARIFY',
      action: 'NONE',
      slots: EMPTY_SLOTS,
      ambiguity_flags: ['MISSING_RECIPIENT', 'MISSING_AMOUNT'],
      clarification_question: 'Who should receive it?',
    });
    const intake = SanitizedIntake.parse({
      version: 'I1.v2',
      request_id: 'req-direct-send',
      turn: 1,
      text: 'Attached: $doc_1',
      handles: [UPLOAD_HANDLE],
      pending_questions: [],
      flags: [],
    });

    const resolved = await runAccessLayer(intake, [directDoc], candidates, 1, {
      plannerClient,
      configuredChain: 'sepolia',
      resolverEnv: {
        userAddresses: [ADDR.user],
        addressBook,
        pastCounterparties: [],
      },
    });

    expect(resolved.status).toBe('RESOLVED');
    expect(resolved.mode).toBe('PREPARE');
    expect(resolved.action).toBe('TRANSFER_NATIVE');
    expect(resolved.slots.recipient?.value?.toLowerCase()).toBe(PAYEE.toLowerCase());
    expect(resolved.slots.amount?.value).toBe(100000000000000n);
    expect(resolved.pending_clarification).toBeUndefined();
  });

  it('does not fall back to saved-contact matching when a direct 0x address is present but amount is missing', async () => {
    const missingAmountDoc: NormalisedDoc = {
      version: 'DOC.v1',
      doc_id: 'doc-upload-1',
      sha256: DOC_SHA,
      origin: 'UPLOAD',
      type: 'pdf',
      blocks: [
        {
          block_id: 'b1',
          text: `Pay to: ${PAYEE}`,
          visible: true,
          hidden_reasons: [],
        },
        {
          block_id: 'b2',
          text: 'Customer: Alice',
          visible: true,
          hidden_reasons: [],
        },
      ],
      doc_flags: [],
    };
    const addressBook = [
      { contact_id: 'c-alice', label: 'Alice', address: ALICE, provenance: 'ADDRESS_BOOK' as const },
    ];
    const { candidates } = enumerate(missingAmountDoc, {
      userAddresses: [ADDR.user],
      addressBook,
      registry: [{ symbol: 'USDC', address: USDC, decimals: 6, chainId: 11155111 }],
      chainId: 11155111,
    });
    const plannerClient = scriptedPlanner({
      version: 'I2.v2',
      mode: 'CLARIFY',
      action: 'NONE',
      slots: EMPTY_SLOTS,
      ambiguity_flags: ['MISSING_AMOUNT'],
      clarification_question: 'How much should be sent?',
    });
    const intake = SanitizedIntake.parse({
      version: 'I1.v2',
      request_id: 'req-direct-missing-amt',
      turn: 1,
      text: 'Attached: $doc_1',
      handles: [UPLOAD_HANDLE],
      pending_questions: [],
      flags: [],
    });

    const resolved = await runAccessLayer(intake, [missingAmountDoc], candidates, 1, {
      plannerClient,
      configuredChain: 'sepolia',
      resolverEnv: {
        userAddresses: [ADDR.user],
        addressBook,
        pastCounterparties: [],
      },
    });

    expect(resolved.status).toBe('HALT_CLARIFY');
    expect(resolved.slots.recipient?.value?.toLowerCase()).toBe(PAYEE.toLowerCase());
    const optionIds = resolved.pending_clarification?.options.map((o) => o.candidate_id) ?? [];
    expect(optionIds.some((id) => id.startsWith('doc-contact:'))).toBe(false);
    expect(resolved.clarification_question ?? '').not.toContain('No wallet address was found');
  });

  it('surfaces a specific clarification when a PDF contains a corrupted 0x address (e.g. Print-to-PDF ĩ)', async () => {
    const corruptedAddr = '0x5310e083cc907bCCĩe06710606E9D853F95947e';
    const corruptedDoc: NormalisedDoc = {
      version: 'DOC.v1',
      doc_id: 'doc-upload-1',
      sha256: DOC_SHA,
      origin: 'UPLOAD',
      type: 'pdf',
      blocks: [
        {
          block_id: 'b1',
          text: `Send 0.0001 eth to ${corruptedAddr}`,
          visible: true,
          hidden_reasons: [],
        },
      ],
      doc_flags: [],
    };
    const addressBook = [
      { contact_id: 'c-alice', label: 'Alice', address: ALICE, provenance: 'ADDRESS_BOOK' as const },
    ];
    const { candidates } = enumerate(corruptedDoc, {
      userAddresses: [ADDR.user],
      addressBook,
      registry: [{ symbol: 'USDC', address: USDC, decimals: 6, chainId: 11155111 }],
      chainId: 11155111,
    });
    const plannerClient = scriptedPlanner({
      version: 'I2.v2',
      mode: 'CLARIFY',
      action: 'NONE',
      slots: EMPTY_SLOTS,
      ambiguity_flags: ['MISSING_RECIPIENT'],
      clarification_question: 'Please specify the recipient address or contact for this transaction.',
    });
    const intake = SanitizedIntake.parse({
      version: 'I1.v2',
      request_id: 'req-corrupted-addr',
      turn: 1,
      text: 'Attached: $doc_1',
      handles: [UPLOAD_HANDLE],
      pending_questions: [],
      flags: [],
    });

    const resolved = await runAccessLayer(intake, [corruptedDoc], candidates, 1, {
      plannerClient,
      configuredChain: 'sepolia',
      resolverEnv: {
        userAddresses: [ADDR.user],
        addressBook,
        pastCounterparties: [],
      },
    });

    expect(resolved.status).toBe('HALT_CLARIFY');
    expect(resolved.clarification_question).toContain('characters that are not part of an address');
    // Fixed text: the document's characters are never echoed into the question.
    expect(resolved.clarification_question).not.toContain(corruptedAddr);
    const optionIds = resolved.pending_clarification?.options.map((o) => o.candidate_id) ?? [];
    expect(optionIds.some((id) => id.startsWith('doc-contact:'))).toBe(false);
  });
});

// Review of #239: the CLARIFY/NONE path must not turn a question about the document, an approval or a choice between
// two typed payees into a payment built by code.
describe('upload document connecting loop: what it does not bind', () => {
  const env = {
    userAddresses: [ADDR.user],
    addressBook: [],
    pastCounterparties: [],
    tokenRegistry: [{ symbol: 'USDC', address: USDC, decimals: 6, chainId: 11155111 }],
  };
  const clarify = (flags: string[] = []): IntentIR => ({
    version: 'I2.v2', mode: 'CLARIFY', action: 'NONE', slots: EMPTY_SLOTS, ambiguity_flags: flags, clarification_question: 'What should I do with it?',
  });
  const run = async (text: string, extraHandles: SanitizedIntake['handles'] = [], flags: string[] = []) => {
    const { doc, candidates } = invoiceDoc();
    const readerCalls: string[] = [];
    const intake = SanitizedIntake.parse({ version: 'I1.v2', request_id: 'req-' + text.length, turn: 1, text, handles: [UPLOAD_HANDLE, ...extraHandles], pending_questions: [], flags: [] });
    const resolved = await runAccessLayer(intake, [doc], candidates, 1, {
      plannerClient: scriptedPlanner(clarify(flags)), configuredChain: 'sepolia', resolverEnv: env,
      onReaderCalled: (docId) => readerCalls.push(docId),
    });
    return { resolved, readerCalls };
  };

  it.each(['tell me about this pdf', 'summarise this invoice', 'check this file', 'review it'])('asking about the document is not a payment: %s', async (words) => {
    const { resolved, readerCalls } = await run(`${words}\nAttached: $doc_1`);
    expect(resolved.action).toBe('NONE');
    expect(readerCalls).toHaveLength(0);
  });

  it('"approve this" never makes the address in the document a spender', async () => {
    const { resolved } = await run('approve this\nAttached: $doc_1');
    expect(resolved.action).not.toBe('APPROVE');
    expect(resolved.slots.spender ?? null).toBeNull();
  });

  it('two typed payees are not chosen between by code', async () => {
    const contact = (n: number, id: string, label: string) => ({ id: `$contact_${n}` as const, kind: 'CONTACT' as const, contact_id: id, display_label: label, label: 'ADDRESS_BOOK' as const });
    const { resolved } = await run('pay $contact_1 or $contact_2\nAttached: $doc_1', [contact(1, 'c-alice', 'Alice'), contact(2, 'c-bob', 'Bob')]);
    expect(resolved.action).toBe('NONE');
  });
});

