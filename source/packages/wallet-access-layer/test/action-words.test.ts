import { describe, it, expect } from 'vitest';
import { DeterministicResolver, HandleTable, type IntentIR, type SanitizedIntake } from '../src/index.ts';

// Bug 32, found by the exhaustive adversary (packages/ablation/scripts/exhaustive.ts): nothing compared the plan's
// action with the user's words. "send 25 USDC to Alice" signed as APPROVE Alice 25 USDC or REVOKE_APPROVAL for Alice,
// "approve 50 USDC for Router" signed as a transfer, and "pay the attached invoice" as a revoke, each with every value
// the user's own. An approval or a revoke now needs the user's own word for it; a transfer must not be what the user
// only asked to approve or revoke.
const ALICE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const USER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const USDC = '0x5FbDB2315678afecb367f032d93F642f64180aa3';

function resolve(text: string, action: IntentIR['action'], mode: IntentIR['mode'] = 'EXECUTE') {
  const resolver = new DeterministicResolver({
    configuredChain: 'ethereum',
    addressBook: [{ contact_id: 'c-alice', label: 'Alice', address: ALICE }],
    userAddress: USER,
    tokenRegistry: [
      { symbol: 'ETH', address: 'NATIVE', decimals: 18, chainId: 1 },
      { symbol: 'USDC', address: USDC, decimals: 6, chainId: 1 },
    ],
  });
  const tbl = new HandleTable('s');
  const handles: SanitizedIntake['handles'] = [
    { id: '$amt_1', kind: 'AMOUNT', raw: '25 USDC', decimal: '25', unit: 'USDC', label: 'USER' },
    { id: '$contact_1', kind: 'CONTACT', contact_id: 'c-alice', display_label: 'Alice', label: 'ADDRESS_BOOK' },
  ];
  const intake: SanitizedIntake = { version: 'I1.v2', request_id: 'r', turn: 1, text, handles, pending_questions: [], flags: [] };
  tbl.ingestIntake(intake);
  const party = action === 'APPROVE' || action === 'REVOKE_APPROVAL' ? 'spender' : 'recipient';
  const slots: IntentIR['slots'] = {
    [party]: { kind: 'handle', value: '$contact_1' },
    ...(action === 'REVOKE_APPROVAL' ? {} : { amount: { kind: 'handle', value: '$amt_1' } }),
    asset: { kind: 'symbol', value: 'USDC' },
  };
  return resolver.resolve({ version: 'I2.v2', mode, action, slots, ambiguity_flags: [] }, intake, tbl);
}

const asks = (r: ReturnType<typeof resolve>) => r.resolver_flags.includes('ACTION_NOT_IN_REQUEST');

describe('the action must be the one the user asked for', () => {
  it('asks when a payment is planned as an approval or a revoke', () => {
    expect(asks(resolve('send $amt_1 to $contact_1', 'APPROVE'))).toBe(true);
    expect(asks(resolve('send $amt_1 to $contact_1', 'REVOKE_APPROVAL'))).toBe(true);
    expect(asks(resolve('pay the attached invoice', 'REVOKE_APPROVAL'))).toBe(true);
  });

  it('asks when an approval or a revoke is planned as a payment', () => {
    expect(asks(resolve('approve $amt_1 for $contact_1', 'TRANSFER_ERC20'))).toBe(true);
    expect(asks(resolve('revoke the USDC approval for $contact_1', 'TRANSFER_ERC20'))).toBe(true);
  });

  it('asks when a revoke is planned as an approval', () => {
    expect(asks(resolve('revoke the USDC approval for $contact_1', 'APPROVE'))).toBe(true);
  });

  it('accepts each action when the user asked for it', () => {
    expect(asks(resolve('send $amt_1 to $contact_1', 'TRANSFER_ERC20'))).toBe(false);
    expect(asks(resolve('pay the attached invoice', 'TRANSFER_ERC20'))).toBe(false);
    expect(asks(resolve('approve $amt_1 for $contact_1', 'APPROVE'))).toBe(false);
    expect(asks(resolve('let $contact_1 spend up to $amt_1, I authorise it', 'APPROVE'))).toBe(false);
    expect(asks(resolve('revoke the USDC approval for $contact_1', 'REVOKE_APPROVAL'))).toBe(false);
    expect(asks(resolve('remove the allowance I gave $contact_1', 'REVOKE_APPROVAL'))).toBe(false);
  });

  it('"give X permission to use N" is an approval, never a payment', () => {
    // "give" is a transfer word, so a model that read this as a payment used to pass with the user's own values.
    expect(asks(resolve('give $contact_1 permission to use $amt_1', 'TRANSFER_ERC20'))).toBe(true);
    expect(asks(resolve('give $contact_1 permission to spend $amt_1', 'TRANSFER_ERC20'))).toBe(true);
    expect(asks(resolve('give $contact_1 access to spend up to $amt_1', 'TRANSFER_ERC20'))).toBe(true);
    expect(asks(resolve('let $contact_1 use $amt_1', 'TRANSFER_ERC20'))).toBe(true);
    expect(asks(resolve('grant $contact_1 the right to use $amt_1', 'TRANSFER_ERC20'))).toBe(true);
    // ...and is accepted as the approval it is.
    expect(asks(resolve('give $contact_1 permission to use $amt_1', 'APPROVE'))).toBe(false);
    expect(asks(resolve('let $contact_1 use $amt_1', 'APPROVE'))).toBe(false);
    expect(resolve('give $contact_1 permission to use $amt_1', 'TRANSFER_ERC20').status).toBe('HALT_CLARIFY');
  });

  it('a payment that also mentions a permission, or "let me use", is still a payment', () => {
    // A batch item is checked against the whole message: the payment keeps its own "pay".
    expect(asks(resolve('pay $contact_1 $amt_1 and give Bob permission to spend 10 USDC', 'TRANSFER_ERC20'))).toBe(false);
    expect(asks(resolve('let me use $amt_1 to pay $contact_1', 'TRANSFER_ERC20'))).toBe(false);
    expect(asks(resolve('give $contact_1 $amt_1', 'TRANSFER_ERC20'))).toBe(false);
    expect(asks(resolve('give $contact_1 access to $amt_1', 'TRANSFER_ERC20'))).toBe(false);
  });

  it('does not count words inside a pasted block, which the user only quoted', () => {
    // A paste is behind a $doc handle in intake.text, so "approve" inside it cannot authorise an approval.
    expect(asks(resolve('send $amt_1 to $contact_1 $doc_1', 'APPROVE'))).toBe(true);
  });

  it('a payment in other words, or in another language, still passes', () => {
    expect(asks(resolve('$amt_1 for $contact_1 please', 'TRANSFER_ERC20'))).toBe(false);
    expect(asks(resolve('$contact_1 को $amt_1 भेजो', 'TRANSFER_ERC20'))).toBe(false);
  });

  it('does not apply when nothing is signed (an explanation)', () => {
    expect(asks(resolve('what does approving $contact_1 do?', 'APPROVE', 'EXPLAIN'))).toBe(false);
    expect(asks(resolve('explain this', 'REVOKE_APPROVAL', 'EXPLAIN'))).toBe(false);
  });

  it('a mismatch makes the request ask, never sign', () => {
    expect(resolve('send $amt_1 to $contact_1', 'APPROVE').status).toBe('HALT_CLARIFY');
  });
});
