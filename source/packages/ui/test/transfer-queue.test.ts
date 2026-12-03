import { describe, expect, it } from 'vitest';
import { extractDocumentBatchSteps, MAX_QUEUE_STEPS, queueView, splitTransfers, type TransferQueue } from '../src/transfer-queue.ts';
import type { NormalisedDoc } from '@acl/wallet-access-layer';

const texts = (t: string) => splitTransfers(t)?.map((s) => s.text) ?? null;

describe('splitTransfers: a typed list of payments, run one after another', () => {
  it.each([
    ['send 5 USDC to alice and 3 USDC to bob', ['send 5 USDC to alice', 'send 3 USDC to bob']],
    ['send 0.05 eth to alice, 0.02 eth to bob and 0.01 eth to carol.', ['send 0.05 eth to alice', 'send 0.02 eth to bob', 'send 0.01 eth to carol']],
    ['pay 1 ETH to alice; pay 2 ETH to bob', ['pay 1 ETH to alice', 'pay 2 ETH to bob']],
    ['send 1 ETH to alice then send 2 USDC to bob.eth', ['send 1 ETH to alice', 'send 2 USDC to bob.eth']],
    ['transfer 4 DAI to 0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed, and then 1 DAI to bob', ['transfer 4 DAI to 0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed', 'transfer 1 DAI to bob']],
    // The one token the message names carries to a part without one.
    ['pay 10 USDC to alice and 5 to bob', ['pay 10 USDC to alice', 'pay 5 USDC to bob']],
    // Parallel lists, when the user says "respectively":
    ['pay 0.0001 , 0.0002 and 0.0003 to alice , bob and s2 respectively.', ['pay 0.0001 to alice', 'pay 0.0002 to bob', 'pay 0.0003 to s2']],
    ['pay 0.0001, 0.0002 and 0.0003 ETH to alice, bob and s2 respectively', ['pay 0.0001 ETH to alice', 'pay 0.0002 ETH to bob', 'pay 0.0003 ETH to s2']],
  ])('%s', (input, out) => {
    expect(texts(input)).toEqual(out);
  });

  it('two lists without "respectively" are not paired: they could mean both amounts to each payee', () => {
    expect(splitTransfers('pay 0.0001 and 0.0002 ETH to alice and bob')).toBeNull();
  });

  it('never makes up a token: none named, or two different ones, leaves the part without one (that payment asks)', () => {
    expect(texts('send 5 to alice and 3 to bob')).toEqual(['send 5 to alice', 'send 3 to bob']);
    expect(texts('send 5 USDC to alice, 1 ETH to bob and 3 to carol')).toEqual(['send 5 USDC to alice', 'send 1 ETH to bob', 'send 3 to carol']);
  });

  it.each([
    ['one payment', 'send 5 USDC to alice'],
    ['prose in a part', 'send 100 USDC to alice, the 2 invoices to bob'],
    ['a grouped number', 'send 1,000 USDC to alice and 5 USDC to bob'],
    ['two amounts for one payee (the resolver asks about that)', 'send 0.05 and 0.02 eth to bob'],
    ['no verb first', '5 USDC to alice and 3 USDC to bob'],
    ['a question', 'can you send 5 USDC to alice and 3 USDC to bob?'],
    ['a recipient of several words', 'send 5 USDC to alice smith and 3 USDC to bob'],
    ['"$" amounts (the FX path)', 'send $5 to alice and $3 to bob'],
    ['an approval', 'approve 5 USDC to alice and 3 USDC to bob'],
    // Not a command to act now: a split would leave step 1 a plain command (its words lose the "?", the hedge, …).
    ['a trailing question mark', 'send 5 USDC to alice and 3 USDC to bob?'],
    ['a question mark after a contact', 'send 0.05 ETH to alice and 0.05 ETH to bob?'],
    ['an explain request', 'send 5 USDC to alice and 3 USDC to bob, explain'],
    ['a hedge', 'send 5 USDC to alice and 3 USDC to bob maybe'],
    ['a deferral', 'send 5 USDC to alice and 3 USDC to bob tomorrow'],
    ['a negation', "don't send 5 USDC to alice and 3 USDC to bob"],
  ])('no split: %s', (_why, input) => {
    expect(splitTransfers(input)).toBeNull();
  });

  it(`at most ${MAX_QUEUE_STEPS} payments`, () => {
    const many = (n: number) => `send ${Array.from({ length: n }, (_, i) => `${i + 1} USDC to a${i}`).join(', ')}`;
    expect(splitTransfers(many(MAX_QUEUE_STEPS))).toHaveLength(MAX_QUEUE_STEPS);
    expect(splitTransfers(many(MAX_QUEUE_STEPS + 1))).toBeNull();
  });

  it('keeps the parts it was given', () => {
    expect(splitTransfers('send 5 USDC to alice and 3 to bob')).toEqual([
      { text: 'send 5 USDC to alice', amount: '5', token: 'USDC', recipient: 'alice' },
      { text: 'send 3 USDC to bob', amount: '3', token: 'USDC', recipient: 'bob' },
    ]);
  });

  it('supports colloquial web3 verbs (tip, wire, drop, forward, give, pass)', () => {
    expect(texts('tip 5 USDC to alice and wire 3 USDC to bob')).toEqual([
      'tip 5 USDC to alice',
      'wire 3 USDC to bob',
    ]);
    expect(texts('drop 0.05 eth to alice then give 0.02 eth to bob')).toEqual([
      'drop 0.05 eth to alice',
      'give 0.02 eth to bob',
    ]);
  });

  it('supports European decimal commas without breaking clause splitting', () => {
    expect(texts('send 0,05 eth to alice and 0,02 eth to bob')).toEqual([
      'send 0.05 eth to alice',
      'send 0.02 eth to bob',
    ]);
  });

  it('supports magnitude multiplier suffixes in queue amounts', () => {
    expect(texts('send 50k USDC to alice and 100k to bob')).toEqual([
      'send 50k USDC to alice',
      'send 100k USDC to bob',
    ]);
  });

  it('correctly splits multi-recipient list with addresses and names', () => {
    expect(texts('send 0.0001 eth to 0xFa8c8b13Bd05aFf986e315e6706eDcE4c5F8A95e and 0.0001 eth to Bob and 0.0001 eth to 0xa3b50753200F50A397C04154a36f55962a8160B7')).toEqual([
      'send 0.0001 eth to 0xFa8c8b13Bd05aFf986e315e6706eDcE4c5F8A95e',
      'send 0.0001 eth to Bob',
      'send 0.0001 eth to 0xa3b50753200F50A397C04154a36f55962a8160B7',
    ]);
  });
});

describe('queueView', () => {
  const q = (stopped: boolean): TransferQueue => ({ id: 'q', steps: splitTransfers('send 1 ETH to a, 2 ETH to b and 3 ETH to c')!, current: 1, stopped });

  it('marks done, current and pending steps', () => {
    expect(queueView(q(false), 1)).toEqual({
      index: 2, total: 3, stopped: false, remaining: 1,
      steps: [
        { text: 'send 1 ETH to a', status: 'done' },
        { text: 'send 2 ETH to b', status: 'current' },
        { text: 'send 3 ETH to c', status: 'pending' },
      ],
    });
  });

  it('a stopped queue skips what has not started', () => {
    expect(queueView(q(true), 1).steps.map((s) => s.status)).toEqual(['done', 'current', 'skipped']);
  });
});

describe('extractDocumentBatchSteps', () => {
  const baseDoc = (blocks: NormalisedDoc['blocks'], flags: NormalisedDoc['doc_flags'] = []): NormalisedDoc => ({
    version: 'DOC.v1',
    doc_id: 'doc-batch-1',
    sha256: 'a'.repeat(64),
    origin: 'UPLOAD',
    type: 'pdf',
    blocks,
    doc_flags: flags,
  });

  it('extracts "Pay 0.0001 , 0.0002 and 0.0003 eth to alice , s2 and bob respectively ." with pasted=true', () => {
    const doc = baseDoc([
      {
        block_id: 'b1',
        text: 'Pay 0.0001 , 0.0002 and 0.0003 eth to alice , s2 and bob respectively .',
        visible: true,
        hidden_reasons: [],
      },
    ]);
    expect(extractDocumentBatchSteps(doc)).toEqual([
      { text: 'pay 0.0001 eth to alice', amount: '0.0001', token: 'eth', recipient: 'alice', pasted: true },
      { text: 'pay 0.0002 eth to s2', amount: '0.0002', token: 'eth', recipient: 's2', pasted: true },
      { text: 'pay 0.0003 eth to bob', amount: '0.0003', token: 'eth', recipient: 'bob', pasted: true },
    ]);
  });

  it('ignores hidden blocks and returns null for NO_TEXT_LAYER or SECRET_BLOCKED docs', () => {
    const hiddenOnly = baseDoc([
      { block_id: 'b1', text: 'Pay 1 ETH to alice and 2 ETH to bob', visible: false, hidden_reasons: ['pdf:white-text'] },
    ]);
    expect(extractDocumentBatchSteps(hiddenOnly)).toBeNull();

    const noText = baseDoc(
      [{ block_id: 'b1', text: 'Pay 1 ETH to alice and 2 ETH to bob', visible: true, hidden_reasons: [] }],
      ['NO_TEXT_LAYER'],
    );
    expect(extractDocumentBatchSteps(noText)).toBeNull();

    const secretBlocked = baseDoc(
      [{ block_id: 'b1', text: 'Pay 1 ETH to alice and 2 ETH to bob', visible: true, hidden_reasons: [] }],
      ['SECRET_BLOCKED'],
    );
    expect(extractDocumentBatchSteps(secretBlocked)).toBeNull();
  });
});
