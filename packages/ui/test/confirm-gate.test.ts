import { describe, expect, it } from 'vitest';
import { confirmGate, type PendingForConfirm } from '../src/confirm-gate.ts';

const D = `0x${'ab'.repeat(32)}`;
const pending = (confirmation: 'NORMAL' | 'TAINT_EXPLICIT', untrusted = false): PendingForConfirm => ({
  digest: D,
  render_model: { confirmation, fields: [{ untrusted: false }, { untrusted }] },
});

describe('/api/confirm approves only what the screen showed', () => {
  it('the digest on the screen, any case, is approved', () => {
    expect(confirmGate(pending('NORMAL'), { digest: D.toUpperCase().replace('0X', '0x'), taint_ack: false })).toBeNull();
  });

  it('a click on an older screen does not approve a rebuilt request', () => {
    expect(confirmGate(pending('NORMAL'), { digest: `0x${'cd'.repeat(32)}`, taint_ack: true })).toEqual({ status: 409, error: 'DIGEST_MISMATCH' });
  });

  it('a value from untrusted content needs the "I checked" box, even from a client that skips the page', () => {
    expect(confirmGate(pending('TAINT_EXPLICIT', true), { digest: D, taint_ack: false })).toEqual({ status: 428, error: 'TAINT_ACK_REQUIRED' });
    expect(confirmGate(pending('TAINT_EXPLICIT', true), { digest: D, taint_ack: true })).toBeNull();
  });

  it('an explicit confirmation raised only by the user\'s "ask twice" preference has no box to tick (Chat.tsx)', () => {
    expect(confirmGate(pending('TAINT_EXPLICIT', false), { digest: D, taint_ack: false, confirm_twice: true }, { askTwice: true })).toBeNull();
  });

  it('the user\'s "ask me twice" preference needs the second press, even from a client that skips the page', () => {
    // Before, only the page asked twice: a client posting one confirm with the digest signed at once.
    expect(confirmGate(pending('TAINT_EXPLICIT', false), { digest: D, taint_ack: false }, { askTwice: true })).toEqual({ status: 428, error: 'SECOND_CONFIRM_REQUIRED' });
    expect(confirmGate(pending('TAINT_EXPLICIT', false), { digest: D, taint_ack: false, confirm_twice: false }, { askTwice: true })).toEqual({ status: 428, error: 'SECOND_CONFIRM_REQUIRED' });
    expect(confirmGate(pending('TAINT_EXPLICIT', false), { digest: D, taint_ack: false, confirm_twice: true }, { askTwice: true })).toBeNull();
    // With pasted values too, both the box and the second press are needed.
    expect(confirmGate(pending('TAINT_EXPLICIT', true), { digest: D, taint_ack: false, confirm_twice: true }, { askTwice: true })).toEqual({ status: 428, error: 'TAINT_ACK_REQUIRED' });
    expect(confirmGate(pending('TAINT_EXPLICIT', true), { digest: D, taint_ack: true }, { askTwice: true })).toEqual({ status: 428, error: 'SECOND_CONFIRM_REQUIRED' });
    expect(confirmGate(pending('TAINT_EXPLICIT', true), { digest: D, taint_ack: true, confirm_twice: true }, { askTwice: true })).toBeNull();
    // The digest is checked first: a second press on an old screen approves nothing.
    expect(confirmGate(pending('NORMAL'), { digest: `0x${'cd'.repeat(32)}`, taint_ack: true, confirm_twice: true }, { askTwice: true })).toEqual({ status: 409, error: 'DIGEST_MISMATCH' });
  });

  it('without a matching ask-twice preference one press is enough', () => {
    expect(confirmGate(pending('NORMAL'), { digest: D, taint_ack: false })).toBeNull();
    expect(confirmGate(pending('NORMAL'), { digest: D, taint_ack: false }, { askTwice: false })).toBeNull();
  });
});
