/** "Public on chain" on the confirmation screen depends on the action built (src/public-disclosure.ts). */
import { describe, expect, it } from 'vitest';
import { ADDR, type UnsignedPayload } from '@acl/interfaces';
import { publicDisclosureFor } from '../src/public-disclosure.ts';

const call = { to: ADDR.usdc, value: '0', data: '0x' };
const TX = { kind: 'TX', chain_id: 11155111, from: ADDR.user, calls: [call] } as unknown as UnsignedPayload;
const ATOMIC = { kind: 'BATCH', chain_id: 11155111, from: ADDR.user, calls: [call, call, call], atomic_required: true } as unknown as UnsignedPayload;

describe('publicDisclosureFor', () => {
  it('an approval says the allowance stays visible until revoked, and names the spender, not a recipient', () => {
    const d = publicDisclosureFor('APPROVE', TX);
    expect(d).toContain('the spender');
    expect(d.join(' ')).toMatch(/until you revoke it/);
    expect(d).not.toContain('the recipient');
  });

  it('a revoke says it shows the spender you had approved', () => {
    expect(publicDisclosureFor('REVOKE_APPROVAL', TX)).toContain('the spender you had approved');
  });

  it('a token transfer names the token; an ETH transfer does not', () => {
    expect(publicDisclosureFor('TRANSFER_ERC20', TX)).toContain('the token');
    expect(publicDisclosureFor('TRANSFER_NATIVE', TX)).not.toContain('the token');
  });

  it('an atomic bundle adds the smart account and the OutcomeAssertions calls that link it to this app', () => {
    const plain = publicDisclosureFor('TRANSFER_NATIVE', TX);
    const atomic = publicDisclosureFor('TRANSFER_NATIVE', ATOMIC);
    expect(plain.join(' ')).not.toMatch(/OutcomeAssertions|smart account/);
    expect(atomic.join(' ')).toMatch(/smart account/);
    expect(atomic.join(' ')).toMatch(/OutcomeAssertions/);
  });

  it('every list starts with your address and ends with the time and fee', () => {
    for (const a of ['TRANSFER_NATIVE', 'TRANSFER_ERC20', 'APPROVE', 'REVOKE_APPROVAL', 'BATCH', 'SOMETHING_ELSE']) {
      const d = publicDisclosureFor(a, a === 'BATCH' ? ATOMIC : TX);
      expect(d[0]).toBe('your address');
      expect(d.slice(-2)).toEqual(['when it was sent', 'the fee you paid']);
    }
  });
});
