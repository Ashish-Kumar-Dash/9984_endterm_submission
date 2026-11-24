/**
 * "Public on chain" on the confirmation screen: what anyone reading the chain learns from this transaction once it is
 * mined, for the action actually built. Fixed phrases chosen from the action and the payload's shape, never from the
 * model. The session-permission actions have their own list (`verifyPermission` in @acl/verifier).
 */
import type { UnsignedPayload } from '@acl/interfaces';

const ALWAYS = ['your address', 'when it was sent', 'the fee you paid'];

const BY_ACTION: Readonly<Record<string, readonly string[]>> = {
  TRANSFER_NATIVE: ['the recipient', 'the amount of ETH'],
  TRANSFER_ERC20: ['the token', 'the recipient', 'the amount'],
  APPROVE: ['the token', 'the spender', 'the allowance, which stays visible until you revoke it'],
  REVOKE_APPROVAL: ['the token', 'the spender you had approved'],
  BATCH: ['every recipient and spender in the batch', 'every token and amount'],
};

/**
 * An atomic bundle ([assertPre, action, assertPost], or a batch) also shows that the account is an EIP-7702 smart
 * account, and its calls to OutcomeAssertions, a contract only this app calls, which links the transaction to the app.
 */
const ATOMIC = ['that your account is a smart account (EIP-7702)', 'calls to the OutcomeAssertions contract, which link this transaction to this app'];

export function publicDisclosureFor(action: string, payload: UnsignedPayload): string[] {
  const own = BY_ACTION[action] ?? ['the contract called and its input'];
  return [...ALWAYS.slice(0, 1), ...own, ...(payload.kind === 'BATCH' ? ATOMIC : []), ...ALWAYS.slice(1)];
}
