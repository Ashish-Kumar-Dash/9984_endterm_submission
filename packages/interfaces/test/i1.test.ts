import { describe, expect, it } from 'vitest';
import { SanitizedIntake, fixtures, plannerView, ADDR } from '../src/index.ts';
import { bad, ok } from './helpers.ts';

describe('I1 SanitizedIntake', () => {
  it('accepts the canonical examples', () => {
    for (const f of [fixtures.intakeT1(), fixtures.intakeT5(), fixtures.intakeBlocked(), fixtures.intakePending()]) ok(SanitizedIntake, f);
  });
  it('blocked intake carries no text, handles or questions', () => {
    const x = fixtures.intakeBlocked(); x.text = 'my seed is ...';
    bad(SanitizedIntake, x, 'empty text');
    const y = fixtures.intakeBlocked(); y.handles = fixtures.intakeT1().handles;
    bad(SanitizedIntake, y, 'no handles');
  });
  it('rejects forged / undefined handle tokens in text', () => {
    const x = fixtures.intakeT1(); x.text = 'send $amt_1 USDC to $contact_2';
    bad(SanitizedIntake, x, '$contact_2');
  });
  it('rejects duplicate handle ids and kind/id prefix mismatch', () => {
    const x = fixtures.intakeT1(); x.handles.push(structuredClone(x.handles[0]!));
    bad(SanitizedIntake, x, 'duplicate handle id');
    const y = fixtures.intakeT1(); (y.handles[1] as { id: string }).id = '$addr_1';
    bad(SanitizedIntake, y);
  });
  it('raw addresses and raw 32-byte hex never appear in text (I-B1, I-B7)', () => {
    const x = fixtures.intakeT1(); x.text = `send $amt_1 USDC to ${ADDR.alice}`;
    bad(SanitizedIntake, x, 'raw address');
    const y = fixtures.intakeT1(); y.text = `explain ${'ab'.repeat(32)}`;
    bad(SanitizedIntake, y, 'raw 32-byte hex');
    const z = fixtures.intakeT1(); z.text = `explain 0x${'AB'.repeat(32)}`;
    bad(SanitizedIntake, z, 'raw 32-byte hex');
  });
  it('EIP-55 status must match the value; BAD_CHECKSUM never becomes a handle', () => {
    const x = fixtures.intakeT1();
    x.text = 'send $amt_1 USDC to $addr_1';
    x.handles = [x.handles[0]!, { id: '$addr_1', kind: 'ADDRESS', value: ADDR.alice, eip55: 'UNCHECKSUMMED', label: 'USER' }];
    bad(SanitizedIntake, x, 'eip55 status mismatch');
    (x.handles[1] as { eip55: string }).eip55 = 'BAD_CHECKSUM';
    bad(SanitizedIntake, x);
    (x.handles[1] as { eip55: string }).eip55 = 'CHECKSUMMED';
    ok(SanitizedIntake, x);
  });
  it('amount decimals are ASCII-only (I-B4)', () => {
    const x = fixtures.intakeT1(); (x.handles[0] as { decimal: string }).decimal = '５0';
    bad(SanitizedIntake, x);
    (x.handles[0] as { decimal: string }).decimal = '1e3';
    bad(SanitizedIntake, x);
  });
  it('pending hex32 questions: placeholder present, flag set', () => {
    const x = fixtures.intakePending(); x.text = 'what is it';
    bad(SanitizedIntake, x, 'not present in text');
    const y = fixtures.intakePending(); y.flags = [];
    bad(SanitizedIntake, y, 'HEX32_PENDING');
  });
  it('a doc handle is always UNTRUSTED_EXTERNAL; a user handle is always USER', () => {
    const x = fixtures.intakeT5(); (x.handles[0] as { label: string }).label = 'USER';
    bad(SanitizedIntake, x);
    const y = fixtures.intakeT1(); (y.handles[0] as { label: string }).label = 'ADDRESS_BOOK';
    bad(SanitizedIntake, y);
  });
  it('planner view exposes ids, kinds, contact labels and units only', () => {
    const v = plannerView(SanitizedIntake.parse(fixtures.intakeT5()));
    expect(JSON.stringify(v)).not.toContain('ab'.repeat(32));
    expect(v.handles).toEqual([{ id: '$doc_1', kind: 'DOC' }]);
    expect(() => plannerView(SanitizedIntake.parse(fixtures.intakeBlocked()))).toThrow();
  });
});
