import { describe, expect, it } from 'vitest';
import { Sanitizer } from '@acl/sanitizer';
import { requestShape } from '../src/index.ts';

// test/BUGS.md #87. PR #212 kept calendar dates and clock times as plain text (no stray $amt handles), and only a date
// after "on" or a time after "at" counted as a later time. "send 5 USDC to Alice 12 dec" then read as a command to send
// now (imperative, so R9 could sign it under a session permission); before, the "12" was an unused number and it was
// prepared. Any date or time the sanitizer keeps, and a bare weekday, is DEFERRED now.
const book = [{ contact_id: 'c-alice', label: 'Alice', address: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8', provenance: 'ADDRESS_BOOK' as const }];
const shapeOf = (text: string) => {
  const { intake } = new Sanitizer({ addressBook: book }).sanitize({ request_id: 'r', turn: 1, text });
  return requestShape(intake.text, 'TRANSFER_ERC20');
};

describe('#87 a date or time in the words is never a command to send now', () => {
  it.each([
    'send 5 USDC to Alice 12 dec',
    'send 5 USDC to Alice dec 12',
    'send 5 USDC to Alice 2026-12-01',
    'send 5 USDC to Alice 10:30 pm',
    'send 5 USDC to Alice 9pm',
    'send 5 USDC to Alice friday',
    'send 5 USDC to Alice on May 5',
    'send 5 USDC to Alice at 17:30',
    'pay Alice 5 USDC for the may 5 dinner',
  ])('%s', (text) => {
    const s = shapeOf(text);
    expect(s.reasons).toContain('DEFERRED');
    expect(s.imperative).toBe(false);
  });

  it.each([
    'send 5 USDC to Alice',
    'send 10.30 ETH to Alice',
    'send 5 USDC to Alice for march rent',
    'send 5 USDC to Alice at the cafe',
  ])('%s stays a plain command', (text) => {
    const s = shapeOf(text);
    expect(s.reasons).toEqual([]);
    expect(s.imperative).toBe(true);
  });

  it("a document's date field is not the user's timing", () => {
    const s = requestShape('pay this invoice\nINVOICE #1042\nDate: 2026-11-01\nAmount due: $amt_1', 'TRANSFER_ERC20');
    expect(s.reasons).not.toContain('DEFERRED');
  });

  it('a repeating day is RECURRING, not also DEFERRED', () => {
    expect(requestShape('send $amt_1 to $contact_1 every friday', 'TRANSFER_ERC20').reasons).toEqual(['RECURRING']);
  });
});
