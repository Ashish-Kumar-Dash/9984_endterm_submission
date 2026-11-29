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

  // BUGS #41, seen live 2026-11-30: "dry run: send 0.00001 eth to kk" after an open question on "maybe send 0.001 ETH to
  // kk" was joined to it as an answer; the joined request had two amounts and asked about the one the plan left unused.
  it('a new request that opens with a label, a hedge or a dry-run word is not an answer', () => {
    for (const t of ['dry run: send 0.00001 eth to kk', 'Dry-run - send 1 ETH to Bob', 'test: pay Alice 5 USDC', 'maybe send 0.001 ETH to kk', 'perhaps pay kk 0.001 ETH', 'please send 0.1 ETH to Bob', 'simulate sending 1 ETH to Bob', 'ok so maybe send 2 USDC to Alice']) {
      expect(shouldContinueClarification(t)).toBe(false);
    }
  });

  it('short answers that start with those words still continue', () => {
    for (const t of ['maybe 0.5 ETH', 'actually 5', 'no, Bob', 'please Alice', 'just USDC', 'actually send it to Bob']) {
      expect(shouldContinueClarification(t)).toBe(true);
    }
  });

  it('sends a question about the open question ("why?") to help instead of continuing it', () => {
    for (const t of ['why?', 'Why', ' WHY ARE YOU ASKING? ', 'what does that mean', 'why is it asking me that?', 'R5', 'p2_payee_unlabelled']) {
      expect(isAboutPending(t)).toBe(true);
      expect(shouldContinueClarification(t)).toBe(false);
    }
    expect(isAboutPending('why not Alice')).toBe(false);
  });
});
