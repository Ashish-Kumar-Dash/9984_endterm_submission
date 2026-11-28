import { describe, expect, it } from 'vitest';
import { isAboutPending, shouldContinueClarification } from '../src/clarification.ts';

describe('shouldContinueClarification', () => {
  it('continues on short answers to a clarifying question', () => {
    expect(shouldContinueClarification('0.5 ETH')).toBe(true);
    expect(shouldContinueClarification('Alice')).toBe(true);
    expect(shouldContinueClarification('USDC')).toBe(true);
    expect(shouldContinueClarification('0x1111111111111111111111111111111111111111')).toBe(true);
  });

  it('starts a fresh request when the user types a new command or a long message', () => {
    expect(shouldContinueClarification('send 0.01 ETH to Bob')).toBe(false);
    expect(shouldContinueClarification('Pay 10 USDC to Alice')).toBe(false);
    expect(shouldContinueClarification('revoke the session permission')).toBe(false);
    expect(shouldContinueClarification('let the session spend up to 20 USDC a day')).toBe(false);
    expect(shouldContinueClarification('/save Bob 0x2222222222222222222222222222222222222222')).toBe(false);
    expect(shouldContinueClarification('a'.repeat(121))).toBe(false);
    expect(shouldContinueClarification('   ')).toBe(false);
  });

  it('sends a question about the open question ("why?") to help instead of continuing it', () => {
    for (const t of ['why?', 'Why', ' WHY ARE YOU ASKING? ', 'what does that mean', 'why is it asking me that?', 'R5', 'p2_payee_unlabelled']) {
      expect(isAboutPending(t)).toBe(true);
      expect(shouldContinueClarification(t)).toBe(false);
    }
    expect(isAboutPending('why not Alice')).toBe(false);
  });
});
