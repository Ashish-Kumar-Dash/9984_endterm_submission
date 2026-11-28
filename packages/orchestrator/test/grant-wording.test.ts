import { describe, expect, it } from 'vitest';
import { grantJustification } from '../src/permissions.ts';

// Audit 2026-11-28 (test/BUGS.md #81): an open grant's wallet text left the payee out, so "up to 5 USDC per day"
// read like a permission for the payee the user had in mind. It now says "to anyone".
const scope = (recipient: `0x${string}` | null) => ({
  chain_id: 11155111,
  delegator: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
  delegate: '0x00000000000000000000000000000000000000aa',
  token: '0x5FbDB2315678afecb367f032d93F642f64180aa3',
  period_amount: 5_000_000n,
  period_seconds: 86_400,
  start: 0,
  expiry: 1_800_000_000,
  recipient,
}) as const;

describe('grantJustification', () => {
  it('says "to anyone" for a permission with no recipient', () => {
    expect(grantJustification(scope(null), { symbol: 'USDC', decimals: 6 })).toMatch(/^Automatic payments of up to 5 USDC per day to anyone, until /);
  });

  it('names the recipient when there is one', () => {
    const alice = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
    expect(grantJustification(scope(alice), { symbol: 'USDC', decimals: 6 })).toContain(`to ${alice},`);
  });
});
