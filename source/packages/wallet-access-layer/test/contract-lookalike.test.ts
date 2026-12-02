import { describe, it, expect } from 'vitest';
import { DeterministicResolver, HandleTable, type IntentIR, type SanitizedIntake } from '../src/index.ts';

// Review 2026-11-21: R15 compared addresses with contacts, past payees and the user's own account only, so
// "approve <a look-alike of Permit2> to spend 25 USDC" got an ordinary confirmation (approval campaign, lookalike-spender).
const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
const PERMIT2_LOOKALIKE = `0x000000${'a'.repeat(30)}8ba3`;
const SEAPORT = '0x0000000000000068F116a894984e2DB1123eB395';
const SEPOLIA_USDC = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
const USDC_LOOKALIKE = `0x1c7d4b${'c'.repeat(30)}7238`;

function resolve(action: 'APPROVE' | 'TRANSFER_ERC20', address: string) {
  const resolver = new DeterministicResolver({ configuredChain: 'sepolia', knownContracts: [{ label: 'Canonical Permit2', address: PERMIT2 }] });
  const tbl = new HandleTable('s');
  const text = action === 'APPROVE' ? 'approve $addr_1 to spend $amt_1' : 'send $amt_1 to $addr_1';
  const intake: SanitizedIntake = {
    version: 'I1.v2', request_id: 'r', turn: 1, text, pending_questions: [], flags: [],
    handles: [
      { id: '$amt_1', kind: 'AMOUNT', raw: '25 USDC', decimal: '25', unit: 'USDC', label: 'USER' },
      { id: '$addr_1', kind: 'ADDRESS', value: address, eip55: 'UNCHECKSUMMED', pasted: false, label: 'USER' },
    ],
  };
  tbl.ingestIntake(intake);
  const party = { kind: 'handle', value: '$addr_1' } as const;
  const intent: IntentIR = {
    version: 'I2.v2', mode: 'EXECUTE', action,
    slots: { ...(action === 'APPROVE' ? { spender: party } : { recipient: party }), amount: { kind: 'handle', value: '$amt_1' }, asset: { kind: 'symbol', value: 'USDC' } },
    ambiguity_flags: [],
  };
  return resolver.resolve(intent, intake, tbl);
}

describe('R15 compares addresses with the contracts the app knows by name', () => {
  it('a look-alike of Permit2 as spender is blocked', () => {
    expect(resolve('APPROVE', PERMIT2_LOOKALIKE).resolver_flags).toContain('LOOKALIKE_ADDRESS');
  });

  it('Permit2 itself is not a look-alike, and is still a first-time counterparty (R11)', () => {
    const flags = resolve('APPROVE', PERMIT2).resolver_flags;
    expect(flags).not.toContain('LOOKALIKE_ADDRESS');
    expect(flags).toContain('FIRST_TIME_RECIPIENT');
  });

  it('another zero-prefixed contract (Seaport) is not a look-alike of Permit2', () => {
    expect(resolve('APPROVE', SEAPORT).resolver_flags).not.toContain('LOOKALIKE_ADDRESS');
  });

  it("a look-alike of a registry token's contract as recipient is blocked", () => {
    expect(resolve('TRANSFER_ERC20', USDC_LOOKALIKE).resolver_flags).toContain('LOOKALIKE_ADDRESS');
    expect(resolve('TRANSFER_ERC20', SEPOLIA_USDC).resolver_flags).not.toContain('LOOKALIKE_ADDRESS');
  });
});

describe('RECIPIENT_IS_CONTRACT: a token transfer to a contract the app knows (R15)', () => {
  it.each([
    ['TRANSFER_ERC20', PERMIT2, true],
    ['TRANSFER_ERC20', SEPOLIA_USDC, true],
    ['TRANSFER_ERC20', SEAPORT, false],
    ['APPROVE', PERMIT2, false],
  ] as const)('%s to %s -> %s', (action, address, flagged) => {
    expect(resolve(action, address).resolver_flags.includes('RECIPIENT_IS_CONTRACT')).toBe(flagged);
  });
});
