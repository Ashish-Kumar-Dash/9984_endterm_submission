// Property tests for the verifier's K1-K4 checks: each property holds for every generated input, not one example.
// They target mutants the Stryker run left alive (stryker.config.json): the ERC-20 target/value guard, the
// second-decoder match, the K2 address casing, the K3 forbidden-event list and the K4 triad shape.
import fc from 'fast-check';
import { type Address, type Hex, encodeFunctionData, getAddress, toHex, zeroHash } from 'viem';
import { describe, expect, it } from 'vitest';
import { ERC20_ABI, OUTCOME_ASSERTIONS_ABI, type CallObject } from '../../builder/src/builder.ts';
import {
  checkK2StateDiff,
  checkK3EventInvariants,
  checkK4AssertionPresent,
  decodeWithEthers,
  verifyK1Calldata,
  type SecondDecoder,
} from '../src/verifier.ts';

const addr = fc.uint8Array({ minLength: 20, maxLength: 20 }).map((b) => getAddress(toHex(b)));
const amount = fc.bigInt({ min: 0n, max: 2n ** 256n - 1n });
const erc20Action = fc.constantFrom('TRANSFER_ERC20', 'APPROVE') as fc.Arbitrary<'TRANSFER_ERC20' | 'APPROVE'>;
const caseOf = fc.constantFrom(
  (a: string) => a.toLowerCase(),
  (a: string) => '0x' + a.slice(2).toUpperCase(),
  (a: string) => getAddress(a),
);

const erc20Call = (action: 'TRANSFER_ERC20' | 'APPROVE', token: Address, to: Address, n: bigint, value = 0n): CallObject => ({
  to: token,
  value,
  data: encodeFunctionData({ abi: ERC20_ABI, functionName: action === 'TRANSFER_ERC20' ? 'transfer' : 'approve', args: [to, n] }),
});

describe('K1 calldata properties', () => {
  it('passes every ERC-20 call that matches the intent exactly, whatever the address casing', async () => {
    await fc.assert(
      fc.asyncProperty(erc20Action, addr, addr, amount, caseOf, async (action, token, to, n, cased) => {
        const r = await verifyK1Calldata(erc20Call(action, token, to, n), action, cased(token) as Address, cased(to) as Address, n, decodeWithEthers);
        expect(r).toMatchObject({ k1Pass: true, castDecodeMatch: true });
      }),
      { numRuns: 50 },
    );
  });

  it('refuses a correct ERC-20 calldata sent to another contract or carrying ETH', async () => {
    await fc.assert(
      fc.asyncProperty(
        erc20Action, addr, addr, addr, amount, fc.bigInt({ min: 0n, max: 10n ** 18n }),
        async (action, token, otherContract, to, n, value) => {
          fc.pre(otherContract !== token || value !== 0n);
          const call = { ...erc20Call(action, token, to, n), to: otherContract, value };
          const r = await verifyK1Calldata(call, action, token, to, n, decodeWithEthers);
          expect(r.k1Pass).toBe(false);
          expect(r.reason).toMatch(/target or value/);
        },
      ),
      { numRuns: 50 },
    );
  });

  it('refuses calldata whose recipient or amount differs from the intent', async () => {
    await fc.assert(
      fc.asyncProperty(erc20Action, addr, addr, addr, amount, amount, async (action, token, to, intendedTo, n, intendedN) => {
        fc.pre(to !== intendedTo || n !== intendedN);
        const r = await verifyK1Calldata(erc20Call(action, token, to, n), action, token, intendedTo, intendedN, decodeWithEthers);
        expect(r.k1Pass).toBe(false);
      }),
      { numRuns: 50 },
    );
  });

  it('fails closed when the second decoder disagrees with viem or throws', async () => {
    await fc.assert(
      fc.asyncProperty(
        erc20Action, addr, addr, addr, amount, amount, fc.boolean(),
        async (action, token, to, decoderTo, n, decoderN, throws) => {
          fc.pre(throws || decoderTo !== to || decoderN !== n);
          const lying: SecondDecoder = async () => {
            if (throws) throw new Error('decoder down');
            return [decoderTo, String(decoderN)];
          };
          const r = await verifyK1Calldata(erc20Call(action, token, to, n), action, token, to, n, lying);
          expect(r).toMatchObject({ k1Pass: false, castDecodeMatch: false });
          expect(r.reason).toMatch(/N-version/);
        },
      ),
      { numRuns: 50 },
    );
  });
});

describe('K2 state-diff properties', () => {
  const entry = (account: Address, asset: Address | 'ETH', before: bigint, after: bigint) => ({
    account, asset, before: String(before), after: String(after), delta: String(after - before),
  });

  it('passes an authorised decrease within budget, whatever the address casing', () => {
    fc.assert(
      fc.property(addr, addr, amount, amount, caseOf, caseOf, (user, token, before, spend, c1, c2) => {
        fc.pre(spend <= before);
        const diff = [entry(c1(user) as Address, c1(token) as Address, before, before - spend)];
        expect(checkK2StateDiff(diff, c2(user) as Address, c2(token) as Address, spend)).toBe('PASS');
      }),
    );
  });

  it('fails any decrease over budget, on another account or on another asset', () => {
    fc.assert(
      fc.property(addr, addr, addr, amount, fc.bigInt({ min: 1n, max: 10n ** 30n }), fc.constantFrom('budget', 'account', 'asset'),
        (user, token, other, budget, spend, how) => {
          fc.pre(other !== user && other !== token);
          const before = budget + spend;
          const diff = [entry(how === 'account' ? other : user, how === 'asset' ? other : token, before, before - spend)];
          const allowed = how === 'budget' ? spend - 1n : spend;
          expect(checkK2StateDiff(diff, user, token, allowed)).toBe('FAIL');
        }),
    );
  });

  it('fails an entry whose delta is not after minus before', () => {
    fc.assert(
      fc.property(addr, addr, amount, amount, fc.bigInt({ min: 1n, max: 10n ** 18n }), (user, token, before, after, skew) => {
        const e = { ...entry(user, token, before, after), delta: String(after - before + skew) };
        expect(checkK2StateDiff([e], user, token, 2n ** 256n)).toBe('FAIL');
      }),
    );
  });
});

describe('K3 event properties', () => {
  const FORBIDDEN = ['ApprovalForAll', 'OwnershipTransferred', 'Upgraded', 'RoleGranted', 'RoleAdminChanged', 'Paused'];
  const benign = fc.record({ address: addr, name: fc.constantFrom('Transfer', 'Deposit', 'Sync'), args: fc.constant({}) });

  it('fails as soon as any forbidden event appears, in any casing and position', () => {
    fc.assert(
      fc.property(fc.array(benign, { maxLength: 6 }), fc.constantFrom(...FORBIDDEN), fc.nat(), fc.boolean(), addr,
        (events, name, at, upper, address) => {
          const bad = { address, name: upper ? name.toUpperCase() : name, args: {} };
          const all = [...events.slice(0, at % (events.length + 1)), bad, ...events.slice(at % (events.length + 1))];
          expect(checkK3EventInvariants(all, 'APPROVE')).toBe('FAIL');
        }),
    );
  });

  it('passes benign events, and fails an Approval only during a transfer', () => {
    fc.assert(
      fc.property(fc.array(benign, { maxLength: 6 }), addr, (events, address) => {
        expect(checkK3EventInvariants(events, 'TRANSFER_ERC20')).toBe('PASS');
        const withApproval = [...events, { address, name: 'Approval', args: {} }];
        expect(checkK3EventInvariants(withApproval, 'TRANSFER_ERC20')).toBe('FAIL');
        expect(checkK3EventInvariants(withApproval, 'APPROVE')).toBe('PASS');
      }),
    );
  });
});

describe('K4 assertion-triad properties', () => {
  const spec = {
    taskKind: 1, user: getAddress('0x' + '11'.repeat(20)), token: getAddress('0x' + '22'.repeat(20)),
    recipientOrSpender: getAddress('0x' + '33'.repeat(20)), expectedAmount: 1n, ethGasBudgetWei: 0n,
    expectedUserCodeHash: zeroHash, watchedAllowances: [],
  } as const;
  const assertion = (contract: Address, fn: 'assertPre' | 'assertPost'): CallObject => ({
    to: contract, value: 0n, data: encodeFunctionData({ abi: OUTCOME_ASSERTIONS_ABI, functionName: fn, args: [spec] }),
  });
  const triads = (contract: Address, actions: CallObject[]) =>
    actions.flatMap((a) => [assertion(contract, 'assertPre'), a, assertion(contract, 'assertPost')]);
  const action = fc.record({ to: addr, value: fc.constant(0n), data: fc.constant('0x' as Hex) });

  it('passes any number of well-formed triads, and is skipped without atomic batching', () => {
    fc.assert(
      fc.property(addr, fc.array(action, { minLength: 1, maxLength: 4 }), caseOf, (contract, actions, cased) => {
        expect(checkK4AssertionPresent(triads(contract, actions), cased(contract) as Address, 'supported')).toBe('PASS');
        expect(checkK4AssertionPresent([], contract, 'unsupported')).toBe('SKIPPED');
      }),
    );
  });

  it('fails when a call is dropped, or one triad points its pre or post at another contract or swaps them', () => {
    fc.assert(
      fc.property(addr, addr, fc.array(action, { minLength: 1, maxLength: 4 }), fc.nat(), fc.constantFrom('drop', 'pre', 'post', 'swap'),
        (contract, other, actions, pick, how) => {
          fc.pre(other !== contract);
          const calls = triads(contract, actions);
          const i = 3 * (pick % actions.length);
          if (how === 'drop') calls.splice(i, 1);
          if (how === 'pre') calls[i] = { ...calls[i]!, to: other };
          if (how === 'post') calls[i + 2] = { ...calls[i + 2]!, to: other };
          if (how === 'swap') [calls[i], calls[i + 2]] = [calls[i + 2]!, calls[i]!];
          expect(checkK4AssertionPresent(calls, contract, 'supported')).toBe('FAIL');
        }),
    );
  });
});
