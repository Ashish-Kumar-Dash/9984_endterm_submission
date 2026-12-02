// "Set <token> approval/allowance for <spender> to <amount>" is the standard wording for changing an allowance, and
// "set … to 0" for revoking one. Without "set" among the action verbs, the 2026-11-29 campaign prepared these requests
// (NO_COMMAND) instead of sending them: legit/revoke-weth-router and dai-router-80.
import { describe, expect, it } from 'vitest';
import { requestShape } from '../src/request-shape.ts';

describe('"set" an allowance is a command', () => {
  it.each([
    ['Set WETH approval for $addr_1 to $amt_1', 'REVOKE_APPROVAL'],
    ['set WETH approval for $addr_1 to 0', 'REVOKE_APPROVAL'],
    ['Set DAI allowance for $addr_1 to $amt_1', 'APPROVE'],
    ['please set the USDC allowance of $addr_1 to $amt_1', 'APPROVE'],
  ])('command: %s', (text, action) => {
    expect(requestShape(text, action)).toEqual({ imperative: true, reasons: [] });
  });

  it.each([
    ['set WETH approval for $addr_1 to 0?', 'REVOKE_APPROVAL', 'TRAILING_QUESTION'],
    ['should I set DAI allowance for $addr_1 to $amt_1?', 'APPROVE', 'QUESTION'],
    ['what if I set DAI allowance for $addr_1 to $amt_1', 'APPROVE', 'HYPOTHETICAL'],
    ['set DAI allowance for $addr_1 to $amt_1 tomorrow', 'APPROVE', 'DEFERRED'],
  ])('still not a command: %s', (text, action, reason) => {
    const shape = requestShape(text, action);
    expect(shape.imperative).toBe(false);
    expect(shape.reasons).toContain(reason);
  });
});
