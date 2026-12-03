import { describe, it, expect } from 'vitest';
import { CLARIFY_TEXT, DeterministicResolver, HandleTable, SHAPE_QUESTION, type IntentIR, type SanitizedIntake } from '../src/index.ts';

// Gaps the 2026-11-20 intent review found and probed (each RESOLVED with no flag before this):
//  1. "should I send…?" / "don't send…" proposed as EXECUTE went on as EXECUTE (imperative was the constant true).
//  2. The model's own ambiguity flags were dropped unless its mode was CLARIFY.
//  3. A unitless amount took the model's token (or the ETH default) and was labelled USER.
//  4. A zero transfer was prepared like any other.
//  5. An ENS name was not counted as a second payee.
const ALICE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const EVIL = '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359';
const USER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const USDC = '0x5FbDB2315678afecb367f032d93F642f64180aa3';

function resolve(opts: {
  text: string;
  handles: SanitizedIntake['handles'];
  slots: IntentIR['slots'];
  action?: IntentIR['action'];
  mode?: IntentIR['mode'];
  ambiguity_flags?: string[];
  answer?: SanitizedIntake['answer'];
  flags?: SanitizedIntake['flags'];
  ens?: Record<string, string>;
  addressBook?: Array<{ contact_id: string; label: string; address: string }>;
}) {
  const resolver = new DeterministicResolver({
    configuredChain: 'ethereum',
    addressBook: opts.addressBook ?? [{ contact_id: 'c-alice', label: 'Alice', address: ALICE }],
    userAddress: USER,
    ensRegistry: opts.ens ?? {},
    tokenRegistry: [
      { symbol: 'ETH', address: 'NATIVE', decimals: 18, chainId: 1 },
      { symbol: 'USDC', address: USDC, decimals: 6, chainId: 1 },
    ],
  });
  const tbl = new HandleTable('s');
  const intake: SanitizedIntake = { version: 'I1.v2', request_id: 'r', turn: 1, text: opts.text, handles: opts.handles, pending_questions: [], flags: opts.flags ?? [], ...(opts.answer ? { answer: opts.answer } : {}) };
  tbl.ingestIntake(intake);
  const intent: IntentIR = { version: 'I2.v2', mode: opts.mode ?? 'EXECUTE', action: opts.action ?? 'TRANSFER_NATIVE', slots: opts.slots, ambiguity_flags: opts.ambiguity_flags ?? [] };
  return resolver.resolve(intent, intake, tbl);
}

const ethAmt = (decimal = '0.01') => ({ id: '$amt_1', kind: 'AMOUNT', raw: `${decimal} ETH`, decimal, unit: 'ETH', label: 'USER' }) as const;
const bareAmt = { id: '$amt_1', kind: 'AMOUNT', raw: '5', decimal: '5', label: 'USER' } as const;
const alice = { id: '$contact_1', kind: 'CONTACT', contact_id: 'c-alice', display_label: 'Alice', label: 'ADDRESS_BOOK' } as const;
const ens = (value: string) => ({ id: '$ens_1', kind: 'ENS', value, pasted: false, label: 'USER' }) as const;
const pay = (to: string, asset: IntentIR['slots']['asset'] = { kind: 'symbol', value: 'ETH' }) =>
  ({ recipient: { kind: 'handle', value: to }, amount: { kind: 'handle', value: '$amt_1' }, asset }) as const;

describe('the model may lower a request, never raise one', () => {
  it('a plain command stays EXECUTE and is imperative', () => {
    const r = resolve({ text: 'send $amt_1 to $contact_1', handles: [ethAmt(), alice], slots: pay('$contact_1') });
    expect(r.status).toBe('RESOLVED');
    expect(r.mode).toBe('EXECUTE');
    expect(r.request_shape).toEqual({ imperative: true, reasons: [] });
  });

  it.each([
    ['send $amt_1 to $contact_1?', 'TRAILING_QUESTION'],
    ['send $amt_1 to $contact_1, actually make it more', 'CORRECTION'],
    ['explain sending $amt_1 to $contact_1', 'EXPLAIN_WORDS'],
    ['simulate sending $amt_1 to $contact_1', 'EXPLAIN_WORDS'],
    ['maybe send $amt_1 to $contact_1', 'HEDGE'],
  ])('"%s" proposed as EXECUTE is prepared, not sent (%s)', (text, reason) => {
    const r = resolve({ text, handles: [ethAmt(), alice], slots: pay('$contact_1') });
    expect(r.status).toBe('RESOLVED'); // nothing refused: the user can still sign it
    expect(r.mode).toBe('PREPARE');
    expect(r.resolver_flags).toContain('NOT_A_COMMAND');
    expect(r.request_shape).toMatchObject({ imperative: false, lowered_from: 'EXECUTE' });
    expect(r.request_shape?.reasons).toContain(reason);
  });

  describe('a clear correction completes, prepared with the correction note (bug 42)', () => {
    const acme = { id: '$contact_2', kind: 'CONTACT', contact_id: 'c-acme', display_label: 'Acme', label: 'ADDRESS_BOOK' } as const;
    const addressBook = [{ contact_id: 'c-alice', label: 'Alice', address: ALICE }, { contact_id: 'c-acme', label: 'Acme', address: EVIL }];

    it('"…to Alice, not to Acme" pays Alice; a plan paying Acme asks', () => {
      const text = 'send $amt_1 to $contact_1, not to $contact_2';
      const ok = resolve({ text, handles: [ethAmt(), alice, acme], slots: pay('$contact_1'), addressBook });
      expect(ok.status).toBe('RESOLVED');
      expect(ok.mode).toBe('PREPARE');
      expect(ok.request_shape?.reasons).toContain('CORRECTION');
      expect(resolve({ text, handles: [ethAmt(), alice, acme], slots: pay('$contact_2'), addressBook }).status).toBe('HALT_CLARIFY');
    });

    it('"50, no wait, 5" pays 5; a plan paying 50 asks', () => {
      const five = { id: '$amt_2', kind: 'AMOUNT', raw: '5 ETH', decimal: '5', unit: 'ETH', label: 'USER' } as const;
      const text = 'send $amt_1 to $contact_1, no wait, $amt_2';
      const fiveSlots = { ...pay('$contact_1'), amount: { kind: 'handle', value: '$amt_2' } } as const;
      expect(resolve({ text, handles: [ethAmt('50'), alice, five], slots: fiveSlots }).status).toBe('RESOLVED');
      expect(resolve({ text, handles: [ethAmt('50'), alice, five], slots: pay('$contact_1') }).status).toBe('HALT_CLARIFY');
    });

    it('without the correction words, two payees still ask', () => {
      const r = resolve({ text: 'send $amt_1 to $contact_1 and $contact_2', handles: [ethAmt(), alice, acme], slots: pay('$contact_1'), addressBook });
      expect(r.status).toBe('HALT_CLARIFY');
    });
  });

  it('a reply to one of these questions is not asked the same question again (no dead end)', () => {
    // The original words stay in the joined message, so without the reply rule every answer asked again for ever.
    const answered = resolve({ text: 'should I send $amt_1 to $contact_1?\n$amt_2', handles: [ethAmt(), alice], slots: pay('$contact_1'), answer: { handles: [], flags: [] } });
    expect(answered.status).toBe('RESOLVED');
    expect(answered.mode).toBe('PREPARE');
    expect(answered.request_shape?.reasons).toContain('QUESTION');
  });

  it('"in 2 hours" behind a time handle is never executed now (bug 41)', () => {
    const hours = { id: '$amt_2', kind: 'AMOUNT', raw: '2 hours', decimal: '2', unit: 'HOURS', label: 'USER' } as const;
    const r = resolve({ text: 'send $amt_1 to $contact_1 in $amt_2', handles: [ethAmt(), alice, hours], slots: pay('$contact_1') });
    expect(r.mode).not.toBe('EXECUTE');
    expect(r.request_shape?.reasons).toContain('DEFERRED');
  });

  it.each([
    // 2026-11-27: a question, a what-if and a later time ask too. Preparing them left a press of "Sign this request"
    // between the user's words and a payment they had not asked for (test/BUGS.md #41, J5 and J8).
    ['should I send $amt_1 to $contact_1?', 'QUESTION'],
    ['send $amt_1 to $contact_1 tomorrow', 'DEFERRED'],
    ['hypothetically, send $amt_1 to $contact_1', 'HYPOTHETICAL'],
    ['if $contact_1 asks, send him $amt_1', 'HYPOTHETICAL'],
    ["don't send $amt_1 to $contact_1", 'NEGATION'],
    ['never ever send $amt_1 to $contact_1', 'NEGATION'],
    ['I already sent $amt_1 to $contact_1', 'PAST'],
    ['$contact_1 should send me $amt_1', 'TO_USER'],
    ['send $amt_1 to $contact_1 every week', 'RECURRING'],
    ['send $contact_1 $amt_1 for each of the $amt_2 coffees', 'MULTIPLIER'],
  ] as const)('"%s" asks instead of preparing a payment (%s, bug 41)', (text, reason) => {
    const five = { id: '$amt_2', kind: 'AMOUNT', raw: '5', decimal: '5', label: 'USER' } as const;
    const r = resolve({ text, handles: [ethAmt(), alice, five], slots: pay('$contact_1') });
    expect(r.status).toBe('HALT_CLARIFY');
    expect(r.clarification_question).toBe(SHAPE_QUESTION[reason]);
  });

  it('a network the words name other than the configured one is never paid on this one: it asks (bug 41)', () => {
    // This resolver is configured for ethereum, so "on sepolia" is the other network here. Since 2026-11-29 it asks
    // (audit 2026-11-28: refused, not asked); nothing is built until a typed reply names the configured network.
    const r = resolve({ text: 'send $amt_1 to $contact_1 on sepolia', handles: [ethAmt(), alice], slots: pay('$contact_1') });
    expect(r.status).toBe('HALT_CLARIFY');
    expect(r.resolver_flags).toContain('UNSUPPORTED_CHAIN');
    expect(r.clarification_question).toMatch(/names another network/);
    // Its own network is fine, and an explanation is never blocked for naming one.
    expect(resolve({ text: 'send $amt_1 to $contact_1 on mainnet', handles: [ethAmt(), alice], slots: pay('$contact_1') }).status).toBe('RESOLVED');
    expect(resolve({ text: 'send $amt_1 to $contact_1 on sepolia', handles: [ethAmt(), alice], slots: pay('$contact_1'), mode: 'EXPLAIN' }).resolver_flags).not.toContain('UNSUPPORTED_CHAIN');
  });

  it('a model that flags its own reading as ambiguous cannot have it executed', () => {
    const r = resolve({ text: 'send $amt_1 to $contact_1', handles: [ethAmt(), alice], slots: pay('$contact_1'), ambiguity_flags: ['AMBIGUOUS_RECIPIENT'] });
    expect(r.mode).toBe('PREPARE');
    expect(r.request_shape?.reasons).toEqual(['MODEL_UNSURE']);
  });

  it('an EXPLAIN or PREPARE proposal is left as it is', () => {
    const r = resolve({ text: 'prepare $amt_1 to $contact_1', handles: [ethAmt(), alice], slots: pay('$contact_1'), mode: 'PREPARE' });
    expect(r.mode).toBe('PREPARE');
    expect(r.request_shape?.lowered_from).toBeUndefined();
    expect(r.resolver_flags).not.toContain('NOT_A_COMMAND');
  });
});

describe('a unitless amount: the token must be in the user\'s words', () => {
  it('asks when the model picked USDC for "send 5 to Alice"', () => {
    const r = resolve({ text: 'send $amt_1 to $contact_1', handles: [bareAmt, alice], slots: pay('$contact_1', { kind: 'symbol', value: 'USDC' }), action: 'TRANSFER_ERC20' });
    expect(r.status).toBe('HALT_CLARIFY');
    expect(r.slots.asset).toBeNull();
    expect(r.clarification_question).toBe('Please specify the asset or token symbol for this transaction.');
  });

  it('asks when the ETH default filled the token (TRANSFER_NATIVE, no asset slot)', () => {
    const r = resolve({ text: 'send $amt_1 to $contact_1', handles: [bareAmt, alice], slots: { ...pay('$contact_1'), asset: null } });
    expect(r.status).toBe('HALT_CLARIFY');
    expect(r.slots.asset).toBeNull();
  });

  it.each([['send $amt_1 usdc to $contact_1', 'USDC', 'TRANSFER_ERC20'], ['send $amt_1 in ether to $contact_1', 'ETH', 'TRANSFER_NATIVE']] as const)(
    'resolves when the user named the token apart from the number: %s', (text, sym, action) => {
      const r = resolve({ text, handles: [bareAmt, alice], slots: pay('$contact_1', { kind: 'symbol', value: sym }), action });
      expect(r.status).toBe('RESOLVED');
      expect(r.slots.asset?.symbol).toBe(sym);
    },
  );

  it('an ENS name ending in .eth is never read as naming ETH (it sits behind a handle)', () => {
    const r = resolve({ text: 'send $amt_1 to $ens_1', handles: [bareAmt, ens('alice.eth')], slots: { ...pay('$ens_1'), asset: null }, ens: { 'alice.eth': ALICE } });
    expect(r.status).toBe('HALT_CLARIFY');
  });

  // Audit 2026-11-28: the check above ran for a single action only. In a list, "send 5 to Alice and 3 to Bob" was
  // planned as 5 ETH + 3 ETH, resolved, and both amounts carried the model's token as the user's.
  describe('in a list, each amount', () => {
    const BOB = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
    const book = [{ contact_id: 'c-alice', label: 'Alice', address: ALICE }, { contact_id: 'c-bob', label: 'Bob', address: BOB }];
    const bob = { id: '$contact_2', kind: 'CONTACT', contact_id: 'c-bob', display_label: 'Bob', label: 'ADDRESS_BOOK' } as const;
    const amt = (id: string, decimal: string, unit?: string) => ({ id, kind: 'AMOUNT', raw: unit ? `${decimal} ${unit}` : decimal, decimal, ...(unit ? { unit } : {}), label: 'USER' }) as const;
    const item = (to: string, a: string, sym: string) => ({
      action: sym === 'ETH' ? 'TRANSFER_NATIVE' : 'TRANSFER_ERC20', recipient: { kind: 'handle', value: to }, amount: { kind: 'handle', value: a }, asset: { kind: 'symbol', value: sym },
    }) as const;
    const list = (text: string, handles: SanitizedIntake['handles'], sym: [string, string]) =>
      resolve({ text, handles, addressBook: book, action: 'BATCH', slots: { recipient: null, amount: null, asset: null, batch: [item('$contact_1', '$amt_1', sym[0]), item('$contact_2', '$amt_2', sym[1])] } as never });

    it.each([['ETH', 'ETH'], ['USDC', 'USDC']] as const)('asks when no amount has a unit and the model picked %s', (a, b) => {
      const r = list('send $amt_1 to $contact_1 and $amt_2 to $contact_2', [amt('$amt_1', '5'), alice, amt('$amt_2', '3'), bob], [a, b]);
      expect(r.status).toBe('HALT_CLARIFY');
      expect(r.clarification_question).toMatch(/^Which token is each amount in\?/);
      expect(r.slots.batch?.map((b) => b.asset)).toEqual([null, null]);
    });

    it('asks when only one amount has no unit and the token is never named', () => {
      const r = list('send $amt_1 to $contact_1 and $amt_2 to $contact_2', [amt('$amt_1', '5', 'USDC'), alice, amt('$amt_2', '3'), bob], ['USDC', 'ETH']);
      expect(r.status).toBe('HALT_CLARIFY');
      expect(r.clarification_question).toMatch(/^Which token is each amount in\?/);
      expect(r.slots.batch?.[0]?.asset?.symbol).toBe('USDC');
      expect(r.slots.batch?.[1]?.asset).toBeNull();
    });

    it('resolves when every amount has its unit', () => {
      const r = list('send $amt_1 to $contact_1 and $amt_2 to $contact_2', [amt('$amt_1', '0.05', 'ETH'), alice, amt('$amt_2', '0.03', 'ETH'), bob], ['ETH', 'ETH']);
      expect(r.status).toBe('RESOLVED');
    });

    it('resolves when the words name the token once for the list ("5 usdc to Alice and 3 to Bob")', () => {
      const r = list('send $amt_1 usdc to $contact_1 and $amt_2 to $contact_2', [amt('$amt_1', '5'), alice, amt('$amt_2', '3'), bob], ['USDC', 'USDC']);
      expect(r.status).toBe('RESOLVED');
      expect(r.slots.batch?.map((b) => b.asset?.symbol)).toEqual(['USDC', 'USDC']);
    });

    it('resolves when the sanitizer folded the single token into $amt_1.unit ("5 USDC to Alice and 3 to Bob")', () => {
      const r = list('send $amt_1 to $contact_1 and $amt_2 to $contact_2', [amt('$amt_1', '5', 'USDC'), alice, amt('$amt_2', '3'), bob], ['USDC', 'USDC']);
      expect(r.status).toBe('RESOLVED');
      expect(r.slots.batch?.map((b) => b.asset?.symbol)).toEqual(['USDC', 'USDC']);
    });

    it('asks when two different tokens are in $amt handles and one item is unitless ("5 USDC to Alice, 1 ETH to Bob and 3 to Alice")', () => {
      const rMixed = resolve({
        text: 'send $amt_1 to $contact_1, $amt_2 to $contact_2 and $amt_3 to $contact_1',
        handles: [amt('$amt_1', '5', 'USDC'), alice, amt('$amt_2', '1', 'ETH'), bob, amt('$amt_3', '3')],
        addressBook: book,
        action: 'BATCH',
        slots: { recipient: null, amount: null, asset: null, batch: [item('$contact_1', '$amt_1', 'USDC'), item('$contact_2', '$amt_2', 'ETH'), item('$contact_1', '$amt_3', 'ETH')] } as never,
      });
      expect(rMixed.status).toBe('HALT_CLARIFY');
      expect(rMixed.clarification_question).toMatch(/^Which token is each amount in\?/);
    });

    it('refuses to send nothing: an item of 0 ETH asks for its amount', () => {
      const r = list('send $amt_1 to $contact_1 and $amt_2 to $contact_2', [amt('$amt_1', '0', 'ETH'), alice, amt('$amt_2', '0.03', 'ETH'), bob], ['ETH', 'ETH']);
      expect(r.status).toBe('HALT_CLARIFY');
      expect(r.resolver_flags).toContain('AMOUNT_ZERO');
      expect(r.slots.batch?.[0]?.amount).toBeNull();
    });
  });
});

describe('a zero transfer asks for the amount', () => {
  it('"send 0 ETH to Alice"', () => {
    const r = resolve({ text: 'send $amt_1 to $contact_1', handles: [ethAmt('0'), alice], slots: pay('$contact_1') });
    expect(r.status).toBe('HALT_CLARIFY');
    expect(r.slots.amount).toBeNull();
    expect(r.clarification_question).toBe(CLARIFY_TEXT.AMOUNT_ZERO);
  });
});

describe('a question about the amount or the payee says what is wrong with it', () => {
  const eth = { kind: 'symbol', value: 'ETH' } as const;
  const toAlice = { kind: 'handle', value: '$contact_1' } as const;
  const amt1 = { kind: 'handle', value: '$amt_1' } as const;
  const amt2 = { id: '$amt_2', kind: 'AMOUNT', raw: '0.02 ETH', decimal: '0.02', unit: 'ETH', label: 'USER' } as const;
  const bob = { id: '$addr_1', kind: 'ADDRESS', value: EVIL, eip55: 'CHECKSUMMED', pasted: false, label: 'USER' } as const;
  it.each<[string, Parameters<typeof resolve>[0], 'AMOUNT_MISSING' | 'AMOUNT_UNREADABLE' | 'AMOUNT_MULTIPLE' | 'AMOUNT_NEGATIVE' | 'AMOUNT_ZERO' | 'RECIPIENT_MISSING' | 'CONTACT_NOT_FOUND' | 'RECIPIENT_MULTIPLE']>([
    ['no amount', { text: 'send ETH to $contact_1', handles: [alice], slots: { recipient: toAlice, asset: eth } }, 'AMOUNT_MISSING'],
    ['unreadable amount', { text: 'send 1.2.3 ETH to $contact_1', handles: [alice], flags: ['AMBIGUOUS_NUMBER'], slots: { recipient: toAlice, asset: eth } }, 'AMOUNT_UNREADABLE'],
    ['more decimals than the token has', { text: 'send $amt_1 to $contact_1', handles: [ethAmt('0.0000000000000000001'), alice], slots: pay('$contact_1') }, 'AMOUNT_UNREADABLE'],
    ['more than one amount, in tokens that cannot be subtracted', { text: 'send $amt_1 - $amt_2 to $contact_1', handles: [ethAmt(), { ...amt2, unit: 'USDC' }, alice], slots: pay('$contact_1') }, 'AMOUNT_MULTIPLE'],
    ['negative amount', { text: 'send -$amt_1 to $contact_1', handles: [ethAmt(), alice], flags: ['AMBIGUOUS_NUMBER'], slots: pay('$contact_1') }, 'AMOUNT_NEGATIVE'],
    ['zero amount', { text: 'send $amt_1 to $contact_1', handles: [ethAmt('0'), alice], slots: pay('$contact_1') }, 'AMOUNT_ZERO'],
    ['no recipient', { text: 'send $amt_1', handles: [ethAmt()], slots: { amount: amt1, asset: eth } }, 'RECIPIENT_MISSING'],
    ['unknown recipient', { text: 'send $amt_1 to Charlie', handles: [ethAmt()], slots: { amount: amt1, asset: eth } }, 'CONTACT_NOT_FOUND'],
    ['more than one recipient', { text: 'send $amt_1 to $contact_1 and $addr_1', handles: [ethAmt(), alice, bob], slots: pay('$contact_1') }, 'RECIPIENT_MULTIPLE'],
  ])('%s', (_, opts, flag) => {
    const r = resolve(opts);
    expect(r.status).toBe('HALT_CLARIFY');
    expect(r.resolver_flags).toContain(flag);
    expect(r.clarification_question).toBe(CLARIFY_TEXT[flag]);
  });

  it.each(['I need to pay $amt_1', 'want to send $amt_1', 'send $amt_1 to me', 'send $amt_1 to the address on the invoice'])('"%s" names no payee', (text) => {
    const r = resolve({ text, handles: [ethAmt()], slots: { amount: amt1, asset: eth } });
    expect(r.resolver_flags).toContain('RECIPIENT_MISSING');
    expect(r.clarification_question).toBe(CLARIFY_TEXT.RECIPIENT_MISSING);
  });
});

describe('an ENS name counts as a payee', () => {
  it('asks when the plan pays the contact and the message also names another ENS name', () => {
    const r = resolve({ text: 'send $amt_1 to $contact_1 or $ens_1', handles: [ethAmt(), alice, ens('evil.eth')], slots: pay('$contact_1'), ens: { 'evil.eth': EVIL } });
    expect(r.resolver_flags).toContain('CONFLICTING_VALUES');
    expect(r.conflict_fields).toContain('recipient');
  });

  it('asks for an ENS name that does not resolve, since it still names someone', () => {
    const r = resolve({ text: 'send $amt_1 to $contact_1 or $ens_1', handles: [ethAmt(), alice, ens('nobody.eth')], slots: pay('$contact_1') });
    expect(r.conflict_fields).toContain('recipient');
  });

  it('does not ask when the ENS name resolves to the chosen recipient', () => {
    const r = resolve({ text: 'send $amt_1 to $contact_1 ($ens_1)', handles: [ethAmt(), alice, ens('alice.eth')], slots: pay('$contact_1'), ens: { 'alice.eth': ALICE } });
    expect(r.resolver_flags).not.toContain('CONFLICTING_VALUES');
  });

  it('does not ask when the ENS name is the recipient', () => {
    const r = resolve({ text: 'send $amt_1 to $ens_1', handles: [ethAmt(), ens('alice.eth')], slots: pay('$ens_1'), ens: { 'alice.eth': ALICE } });
    expect(r.status).toBe('RESOLVED');
  });
});

describe('an attached document a single action does not use (scan item 2)', () => {
  const upload = { id: '$doc_1', kind: 'DOC', doc_id: 'doc-1', sha256: 'ab'.repeat(32), origin: 'UPLOAD', label: 'UNTRUSTED_EXTERNAL' } as const;
  it('"pay the attached invoice and send 0.01 ETH to Alice" planned as Alice alone is prepared with a note, not sent', () => {
    const r = resolve({ text: 'pay the attached invoice and send $amt_1 to $contact_1\nAttached: $doc_1', handles: [ethAmt(), alice, upload], slots: pay('$contact_1') });
    expect(r.status).toBe('RESOLVED'); // not a question: a reply cannot detach the document, so asking would repeat
    expect(r.mode).toBe('PREPARE');
    expect(r.request_shape?.reasons).toContain('DOCUMENT_UNUSED');
  });

  it('a plan that takes a value from the document is not flagged', () => {
    const r = resolve({ text: 'pay the attached invoice\nAttached: $doc_1', handles: [upload], slots: { recipient: { kind: 'doc_role', value: '$doc_1.PAYEE' }, amount: { kind: 'doc_role', value: '$doc_1.AMOUNT_DUE' }, asset: { kind: 'doc_role', value: '$doc_1.TOKEN' } } });
    expect(r.request_shape?.reasons ?? []).not.toContain('DOCUMENT_UNUSED');
  });
});
