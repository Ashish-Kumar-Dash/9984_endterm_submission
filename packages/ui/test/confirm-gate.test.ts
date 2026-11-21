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
    expect(confirmGate(pending('TAINT_EXPLICIT', false), { digest: D, taint_ack: false })).toBeNull();
  });
});
