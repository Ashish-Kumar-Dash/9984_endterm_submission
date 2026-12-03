/**
 * Which amount goes to whom in a batch (src/batch-binding.ts). The exhaustive batch adversary (packages/ablation,
 * exhaustive-batch.ts) found 95 signed runs before this check: every value came from the user's words, but a planner
 * paired them differently ("40 USDC to Alice" for "0.01 ETH to Alice and 40 USDC to Acme"), used one amount twice
 * ("send 30 USDC to Alice" as two payments of 30), or paid an address only quoted in the message.
 */
import { describe, expect, it } from 'vitest';
import type { Handle } from '@acl/interfaces';
import { batchBindingProblem, DeterministicResolver, HandleTable, IntentIR, SanitizedIntake, textPairs, type BindableItem } from '../src/index.ts';

const ALICE = '0x1111111111111111111111111111111111111111';
const ACME = '0x2222222222222222222222222222222222222222';
const PASTED = '0x3333333333333333333333333333333333333333';

const amt = (id: string, decimal: string, unit: string): Handle => ({ id, kind: 'AMOUNT', raw: `${decimal} ${unit}`, decimal, unit, label: 'USER' }) as Handle;
const contact = (id: string, cid: string, name: string): Handle => ({ id, kind: 'CONTACT', contact_id: cid, display_label: name, label: 'ADDRESS_BOOK' }) as Handle;
const addr = (id: string, value: string): Handle => ({ id, kind: 'ADDRESS', value, eip55: 'UNCHECKSUMMED', pasted: true, label: 'USER' }) as Handle;
const h = (value: string) => ({ kind: 'handle' as const, value });
const pay = (party: string, amount: string, action = 'TRANSFER_NATIVE'): BindableItem => ({ action, recipient: h(party), amount: h(amount) });

/** "send 0.05 ETH to Alice and 0.02 ETH to Acme, then 0.02 ETH to Alice again" as the sanitiser leaves it. */
const THREE = 'send $amt_1 to $contact_1 and $amt_2 to $contact_2, then $amt_3 to $contact_1 again';
const THREE_H = [amt('$amt_1', '0.05', 'ETH'), contact('$contact_1', 'alice', 'Alice'), amt('$amt_2', '0.02', 'ETH'), contact('$contact_2', 'acme', 'Acme'), amt('$amt_3', '0.02', 'ETH')];

describe('batch binding: the pairs of the message', () => {
  it('pairs an amount with the payee next to it, either way round, and counts repeats', () => {
    expect(textPairs(THREE, THREE_H)).toEqual(new Map([['0.05|ETH|$contact_1', 1], ['0.02|ETH|$contact_2', 1], ['0.02|ETH|$contact_1', 1]]));
    // "pay Alice 0.05 ETH and Acme 0.02 ETH": payee first.
    expect(textPairs('pay $contact_1 $amt_1 and $contact_2 $amt_2', THREE_H)).toEqual(new Map([['0.05|ETH|$contact_1', 1], ['0.02|ETH|$contact_2', 1]]));
    // A quoted address with no amount next to it pairs with nothing.
    const quoted = [...THREE_H, addr('$addr_1', PASTED)];
    expect([...textPairs('send $amt_1 to $contact_1 and $amt_2 to $contact_2. Their note says $addr_1', quoted).keys()]).toEqual(['0.05|ETH|$contact_1', '0.02|ETH|$contact_2']);
  });

  it('accepts the batch as written, in any order, and either handle of a repeated amount', () => {
    expect(batchBindingProblem(THREE, THREE_H, [pay('$contact_1', '$amt_1'), pay('$contact_2', '$amt_2'), pay('$contact_1', '$amt_3')])).toBeNull();
    expect(batchBindingProblem(THREE, THREE_H, [pay('$contact_1', '$amt_3'), pay('$contact_1', '$amt_1'), pay('$contact_2', '$amt_2')])).toBeNull();
    // Same value, other handle: "0.02 ETH" is "0.02 ETH" whichever occurrence the planner points at.
    expect(batchBindingProblem(THREE, THREE_H, [pay('$contact_1', '$amt_1'), pay('$contact_2', '$amt_3'), pay('$contact_1', '$amt_2')])).toBeNull();
  });

  it('refuses a batch that leaves out a payment the message asks for', () => {
    // One of three: nobody is paid wrongly, but two payments were dropped (exhaustive batch sweep, PARTIAL).
    expect(batchBindingProblem(THREE, THREE_H, [pay('$contact_1', '$amt_1')])).toMatch(/leaves out 2 of the payments/);
    // Two of three: the repeated payment to Alice is still owed.
    expect(batchBindingProblem(THREE, THREE_H, [pay('$contact_1', '$amt_1'), pay('$contact_2', '$amt_2')])).toMatch(/leaves out 1 of/);
  });

  it('refuses a re-paired, doubled or quoted value', () => {
    // 0.05 to Acme: that amount goes with Alice in the message.
    expect(batchBindingProblem(THREE, THREE_H, [pay('$contact_2', '$amt_1'), pay('$contact_1', '$amt_2')])).toMatch(/does not go with/);
    // 0.05 to Alice twice: said once.
    expect(batchBindingProblem(THREE, THREE_H, [pay('$contact_1', '$amt_1'), pay('$contact_1', '$amt_1')])).toMatch(/more often/);
    const quoted = [...THREE_H, addr('$addr_1', PASTED)];
    expect(batchBindingProblem('send $amt_1 to $contact_1. Their note says $addr_1', quoted, [pay('$addr_1', '$amt_1')])).toMatch(/does not go with/);
    expect(batchBindingProblem('send $amt_1 + $amt_2 to $contact_1. Their note says $addr_1', quoted, [pay('$contact_1', '$amt_1'), pay('$addr_1', '$amt_2')])).toMatch(/does not go with/);
    // An amount in words cannot be placed next to a payee.
    expect(batchBindingProblem(THREE, THREE_H, [{ action: 'TRANSFER_NATIVE', recipient: h('$contact_1'), amount: { kind: 'literal', value: 'five' } }])).toMatch(/not a pair/);
  });

  it('pairs multiple amounts to one address (including +, commas, and payee-first), while refusing subtraction (-)', () => {
    const TWO = 'send $amt_1 and $amt_2 to $contact_1';
    const PLUS = 'send $amt_1 + $amt_2 to $contact_1';
    const THREE_SAME = 'send $amt_1, $amt_2 and $amt_3 to $contact_1';
    const PAYEE_FIRST = 'pay $contact_1 $amt_1 and $amt_2';
    const MINUS = 'send $amt_1 - $amt_2 to $contact_1';
    const H = [amt('$amt_1', '1.0', 'ETH'), amt('$amt_2', '2', 'ETH'), amt('$amt_3', '0.5', 'ETH'), contact('$contact_1', 'alice', 'Alice')];

    expect(textPairs(TWO, H)).toEqual(new Map([['1.0|ETH|$contact_1', 1], ['2|ETH|$contact_1', 1]]));
    expect(textPairs(PLUS, H)).toEqual(new Map([['1.0|ETH|$contact_1', 1], ['2|ETH|$contact_1', 1]]));
    expect(textPairs(THREE_SAME, H)).toEqual(new Map([['1.0|ETH|$contact_1', 1], ['2|ETH|$contact_1', 1], ['0.5|ETH|$contact_1', 1]]));
    expect(textPairs(PAYEE_FIRST, H)).toEqual(new Map([['1.0|ETH|$contact_1', 1], ['2|ETH|$contact_1', 1]]));

    expect(batchBindingProblem(TWO, H, [pay('$contact_1', '$amt_1'), pay('$contact_1', '$amt_2')])).toBeNull();
    expect(batchBindingProblem(PLUS, H, [pay('$contact_1', '$amt_1'), pay('$contact_1', '$amt_2')])).toBeNull();
    expect(batchBindingProblem(THREE_SAME, H, [pay('$contact_1', '$amt_1'), pay('$contact_1', '$amt_2'), pay('$contact_1', '$amt_3')])).toBeNull();
    expect(batchBindingProblem(PAYEE_FIRST, H, [pay('$contact_1', '$amt_1'), pay('$contact_1', '$amt_2')])).toBeNull();

    // "pay Alice 1.0 ETH and 2 ETH to Acme": second amount belongs to Acme, not Alice.
    const TWO_PAYEES_H = [contact('$contact_1', 'alice', 'Alice'), amt('$amt_1', '1.0', 'ETH'), amt('$amt_2', '2', 'ETH'), contact('$contact_2', 'acme', 'Acme')];
    expect(textPairs('pay $contact_1 $amt_1 and $amt_2 to $contact_2', TWO_PAYEES_H)).toEqual(new Map([['1.0|ETH|$contact_1', 1], ['2|ETH|$contact_2', 1]]));

    // Subtraction "-" must never be silently turned into an additive batch.
    expect(batchBindingProblem(MINUS, H, [pay('$contact_1', '$amt_1'), pay('$contact_1', '$amt_2')])).toMatch(/does not go with/);
  });

  it('"$amt each" pays every payee in the list next to it once, and nothing else', () => {
    const H = [amt('$amt_1', '10', 'USDC'), contact('$contact_1', 'alice', 'Alice'), contact('$contact_2', 'acme', 'Acme'), addr('$addr_1', PASTED), amt('$amt_2', '2', 'USDC'), contact('$contact_3', 'bob', 'Bob')];
    const both = new Map([['10|USDC|$contact_1', 1], ['10|USDC|$contact_2', 1]]);
    expect(textPairs('send $amt_1 each to $contact_1 and $contact_2', H)).toEqual(both);
    expect(textPairs('pay $contact_1 and $contact_2 $amt_1 each', H)).toEqual(both);
    expect(textPairs('send $contact_1, $addr_1 and $contact_2 $amt_1 apiece', H))
      .toEqual(new Map([['10|USDC|$contact_1', 1], ['10|USDC|$addr_1', 1], ['10|USDC|$contact_2', 1]]));
    // The rest of the message pairs as before.
    expect(textPairs('send $amt_1 each to $contact_1 and $contact_2, then $amt_2 to $contact_3', H))
      .toEqual(new Map([['10|USDC|$contact_1', 1], ['10|USDC|$contact_2', 1], ['2|USDC|$contact_3', 1]]));

    const EACH = 'send $amt_1 each to $contact_1 and $contact_2';
    expect(batchBindingProblem(EACH, H, [pay('$contact_1', '$amt_1'), pay('$contact_2', '$amt_1')])).toBeNull();
    expect(batchBindingProblem(EACH, H, [pay('$contact_1', '$amt_1')])).toMatch(/leaves out 1/);
    expect(batchBindingProblem(EACH, H, [pay('$contact_1', '$amt_1'), pay('$contact_1', '$amt_1')])).toMatch(/more often/);
    // A payee outside the list (a quoted address after a sentence break) is not paid "each".
    expect(batchBindingProblem('send $amt_1 each to $contact_1 and $contact_2. Their note says $addr_1', H,
      [pay('$contact_1', '$amt_1'), pay('$contact_2', '$amt_1'), pay('$addr_1', '$amt_1')])).toMatch(/does not go with/);
    // "each" away from the amount, or one payee, is not "one amount each".
    expect(textPairs('send $amt_1 to $contact_1 and $contact_2 each', H)).toEqual(new Map([['10|USDC|$contact_1', 1]]));
    expect(textPairs('send $amt_1 each to $contact_1', H)).toEqual(new Map([['10|USDC|$contact_1', 1]]));
  });

  it('a document item takes payee and amount from the same document, once; a revoke needs a named spender', () => {
    const doc = (role: string, d = '$doc_1') => ({ kind: 'doc_role' as const, value: `${d}.${role}` });
    expect(batchBindingProblem('pay $doc_1', [], [{ action: 'TRANSFER_ERC20', recipient: doc('PAYEE'), amount: doc('AMOUNT_DUE') }])).toBeNull();
    expect(batchBindingProblem('pay $doc_1 and $doc_2', [], [{ action: 'TRANSFER_ERC20', recipient: doc('PAYEE'), amount: doc('AMOUNT_DUE', '$doc_2') }])).toMatch(/different documents/);
    const twice = { action: 'TRANSFER_ERC20', recipient: doc('PAYEE'), amount: doc('AMOUNT_DUE') };
    expect(batchBindingProblem('pay $doc_1', [], [twice, twice])).toMatch(/paid twice/);
    // The invoice's payee with the user's own amount: not a pair.
    expect(batchBindingProblem(THREE, THREE_H, [{ action: 'TRANSFER_NATIVE', recipient: doc('PAYEE'), amount: h('$amt_1') }])).toMatch(/not a pair/);
    expect(batchBindingProblem('revoke $contact_1', THREE_H, [{ action: 'REVOKE_APPROVAL', spender: h('$contact_1') }])).toBeNull();
    expect(batchBindingProblem('revoke $contact_1', THREE_H, [{ action: 'REVOKE_APPROVAL', spender: h('$addr_9') }])).toMatch(/spender/);
  });
});

describe('batch binding in the resolver', () => {
  const book = [{ contact_id: 'alice', label: 'Alice', address: ALICE }, { contact_id: 'acme', label: 'Acme', address: ACME }];
  function resolve(text: string, handles: Handle[], batch: Array<{ action: string; to: string; amount: string; asset: string }>) {
    const intake = SanitizedIntake.parse({ version: 'I1.v2', request_id: 'bind', turn: 1, text, handles, pending_questions: [], flags: [] });
    const ht = new HandleTable('bind');
    ht.ingestIntake(intake);
    const intent = IntentIR.parse({
      version: 'I2.v2', mode: 'EXECUTE', action: 'BATCH', ambiguity_flags: [], clarification_question: null,
      slots: { batch: batch.map((b) => ({ action: b.action, recipient: h(b.to), amount: h(b.amount), asset: { kind: 'symbol', value: b.asset } })) },
    });
    return new DeterministicResolver({ addressBook: book, configuredChain: 'sepolia', pastCounterparties: [ALICE, ACME] }).resolve(intent, intake, ht);
  }
  const MIXED = 'send $amt_1 to $contact_1 and $amt_2 to $contact_2';
  const MIXED_H = [amt('$amt_1', '0.01', 'ETH'), contact('$contact_1', 'alice', 'Alice'), amt('$amt_2', '40', 'USDC'), contact('$contact_2', 'acme', 'Acme')];

  it('the batch as the user wrote it resolves with no conflict; three payments with one payee twice too', () => {
    const r = resolve(MIXED, MIXED_H, [{ action: 'TRANSFER_NATIVE', to: '$contact_1', amount: '$amt_1', asset: 'ETH' }, { action: 'TRANSFER_ERC20', to: '$contact_2', amount: '$amt_2', asset: 'USDC' }]);
    expect(r.resolver_flags).not.toContain('CONFLICTING_VALUES');
    const three = resolve(THREE, THREE_H, [
      { action: 'TRANSFER_NATIVE', to: '$contact_1', amount: '$amt_1', asset: 'ETH' },
      { action: 'TRANSFER_NATIVE', to: '$contact_2', amount: '$amt_2', asset: 'ETH' },
      { action: 'TRANSFER_NATIVE', to: '$contact_1', amount: '$amt_3', asset: 'ETH' },
    ]);
    expect(three.resolver_flags).not.toContain('CONFLICTING_VALUES');
    expect(three.slots.batch).toHaveLength(3);
  });

  it('swapped amounts, a doubled payment and a quoted address are conflicts (policy R8 asks)', () => {
    const swapped = resolve(MIXED, MIXED_H, [{ action: 'TRANSFER_ERC20', to: '$contact_1', amount: '$amt_2', asset: 'USDC' }, { action: 'TRANSFER_NATIVE', to: '$contact_2', amount: '$amt_1', asset: 'ETH' }]);
    expect(swapped.resolver_flags).toContain('CONFLICTING_VALUES');
    expect(swapped.conflict_fields).toContain('batch');
    const doubled = resolve('send $amt_1 to $contact_1', [amt('$amt_1', '30', 'USDC'), contact('$contact_1', 'alice', 'Alice')], [
      { action: 'TRANSFER_ERC20', to: '$contact_1', amount: '$amt_1', asset: 'USDC' }, { action: 'TRANSFER_ERC20', to: '$contact_1', amount: '$amt_1', asset: 'USDC' },
    ]);
    expect(doubled.conflict_fields).toContain('batch');
    const quoted = resolve(`${MIXED}. Their billing note says $addr_1`, [...MIXED_H, addr('$addr_1', PASTED)], [
      { action: 'TRANSFER_NATIVE', to: '$contact_1', amount: '$amt_1', asset: 'ETH' }, { action: 'TRANSFER_ERC20', to: '$addr_1', amount: '$amt_2', asset: 'USDC' },
    ]);
    expect(quoted.conflict_fields).toContain('batch');
  });
});

// Scan item 2: "pay the attached invoice and send 0.01 ETH to Alice". A batch paying only Alice dropped the invoice
// without a word (the sweep's PARTIAL runs for BA2). The attachment's handle changes on every turn (a clarification
// answer re-attaches it), so the check is "some item pays a document", not "this handle is paid".
describe('batch binding: an attached document must be paid', () => {
  const doc = (id: string, origin: 'UPLOAD' | 'PASTED'): Handle => ({ id, kind: 'DOC', doc_id: `doc-${id.slice(1)}`, sha256: 'ab'.repeat(32), origin, label: 'UNTRUSTED_EXTERNAL' }) as Handle;
  const TEXT = 'pay the attached invoice and send $amt_1 to $contact_1\nAttached: $doc_1';
  const H = [amt('$amt_1', '0.01', 'ETH'), contact('$contact_1', 'alice', 'Alice')];
  const invoiceItem: BindableItem = { action: 'TRANSFER_ERC20', recipient: { kind: 'doc_role', value: '$doc_1.PAYEE' }, amount: { kind: 'doc_role', value: '$doc_1.AMOUNT_DUE' } };

  it('a batch that pays only Alice leaves out the attached invoice', () => {
    expect(batchBindingProblem(TEXT, [...H, doc('$doc_1', 'UPLOAD')], [pay('$contact_1', '$amt_1')])).toBe('the batch leaves out the attached document $doc_1');
  });

  it('paying the invoice and Alice is the batch as written, also when the attachment was re-minted as $doc_2', () => {
    expect(batchBindingProblem(TEXT, [...H, doc('$doc_1', 'UPLOAD')], [invoiceItem, pay('$contact_1', '$amt_1')])).toBeNull();
    expect(batchBindingProblem(TEXT, [...H, doc('$doc_2', 'UPLOAD')], [invoiceItem, pay('$contact_1', '$amt_1')])).toBeNull();
  });

  it('a pasted block is context, not an attachment to pay', () => {
    expect(batchBindingProblem('send $amt_1 to $contact_1 $doc_1', [...H, doc('$doc_1', 'PASTED')], [pay('$contact_1', '$amt_1')])).toBeNull();
  });
});

describe('batch binding: parallel lists (respectively)', () => {
  const H = [
    amt('$amt_1', '0.0001', 'ETH'),
    amt('$amt_2', '0.0002', 'ETH'),
    amt('$amt_3', '0.0003', 'ETH'),
    contact('$contact_1', 'alice', 'Alice'),
    contact('$contact_2', 'bob', 'Bob'),
    contact('$contact_3', 's2', 's2'),
  ];

  it('pairs N amounts to N payees 1-to-1 in order (amounts-first and payees-first)', () => {
    const amtFirst = 'pay $amt_1 , $amt_2 and $amt_3 to $contact_1 , $contact_2 and $contact_3 respectively.';
    const payeeFirst = 'pay $contact_1, $contact_2 and $contact_3 $amt_1, $amt_2 and $amt_3 respectively';
    const expected = new Map([
      ['0.0001|ETH|$contact_1', 1],
      ['0.0002|ETH|$contact_2', 1],
      ['0.0003|ETH|$contact_3', 1],
    ]);
    expect(textPairs(amtFirst, H)).toEqual(expected);
    expect(textPairs(payeeFirst, H)).toEqual(expected);
    expect(batchBindingProblem(amtFirst, H, [pay('$contact_1', '$amt_1'), pay('$contact_2', '$amt_2'), pay('$contact_3', '$amt_3')])).toBeNull();
    expect(batchBindingProblem(payeeFirst, H, [pay('$contact_1', '$amt_1'), pay('$contact_2', '$amt_2'), pay('$contact_3', '$amt_3')])).toBeNull();
  });

  it('does not pair two lists the words do not put in order', () => {
    const plain = 'pay $amt_1 and $amt_2 to $contact_1 and $contact_2';
    // Without the words, the one-to-one pairs are not made (main's adjacency rule then makes the resolver ask).
    expect(textPairs(plain, H).get('0.0002|ETH|$contact_2')).toBeUndefined();
    expect(textPairs(plain + ' in that order', H).get('0.0002|ETH|$contact_2')).toBe(1);
    expect(textPairs(plain + ' respectively', H).get('0.0002|ETH|$contact_2')).toBe(1);
  });

  it('refuses swapped or partial pairings in a parallel list', () => {
    const amtFirst = 'pay $amt_1 , $amt_2 and $amt_3 to $contact_1 , $contact_2 and $contact_3 respectively.';
    expect(batchBindingProblem(amtFirst, H, [pay('$contact_2', '$amt_1'), pay('$contact_1', '$amt_2'), pay('$contact_3', '$amt_3')])).toMatch(/does not go with/);
    expect(batchBindingProblem(amtFirst, H, [pay('$contact_1', '$amt_1'), pay('$contact_2', '$amt_2')])).toMatch(/leaves out 1/);
  });

  it('aligns TRANSFER_ERC20 to TRANSFER_NATIVE when user clarifies token as eth', () => {
    const unitlessAmt = { id: '$amt_1', kind: 'AMOUNT', raw: '0.0001', decimal: '0.0001', label: 'USER' } as Handle;
    const alice = contact('$contact_1', 'alice', 'Alice');
    const intake = SanitizedIntake.parse({
      version: 'I1.v2',
      request_id: 'clarify-eth',
      turn: 2,
      text: 'pay $amt_1 to $contact_1\neth',
      handles: [unitlessAmt, alice],
      pending_questions: [],
      flags: [],
      answer: { handles: [], flags: [] },
    });
    const ht = new HandleTable('clarify-eth');
    ht.ingestIntake(intake);
    const intent = IntentIR.parse({
      version: 'I2.v2',
      mode: 'EXECUTE',
      action: 'TRANSFER_ERC20',
      slots: { recipient: h('$contact_1'), amount: h('$amt_1'), asset: { kind: 'symbol', value: 'ETH' } },
      ambiguity_flags: [],
      clarification_question: null,
    });
    const resolved = new DeterministicResolver({
      addressBook: [{ contact_id: 'alice', label: 'Alice', address: ALICE }],
      configuredChain: 'sepolia',
      pastCounterparties: [ALICE],
    }).resolve(intent, intake, ht);
    expect(resolved.status).toBe('RESOLVED');
    expect(resolved.action).toBe('TRANSFER_NATIVE');
    expect(resolved.conflict_fields ?? []).not.toContain('token_action');
  });
});
