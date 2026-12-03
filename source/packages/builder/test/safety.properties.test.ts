// Property tests for builder checks the Stryker run showed no test depends on (docs/testing.md): removing one left
// every test green. Each property states what the check guarantees, for every generated input.
//   permission.ts  assertValidScope refuses each bad field with its code; scopeFromDelegation round-trips a valid
//                  delegation and refuses any caveat changed in one way, with the right code; scopeWithin checks the token
//   builder.ts     the action call is exactly the intent, for all four actions; approve/revoke watch no allowances
import fc from 'fast-check';
import { concatHex, decodeFunctionData, getAddress, pad, toHex, type Address, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { ERC20_ABI, compileAndBuildAction, watchedAllowancesFor, type BuilderInput } from '../src/builder.ts';
import {
  DELEGATION_FRAMEWORK, PermissionScopeError, ROOT_AUTHORITY, assertValidScope, caveatsFor, decodePermissionContext, encodePermissionContext, scopeFromDelegation, scopeWithin,
  type Caveat, type Delegation, type PermissionScope,
} from '../src/permission.ts';

const E = DELEGATION_FRAMEWORK.contracts;
const ZERO: Address = '0x0000000000000000000000000000000000000000';
const RUNS = { numRuns: 60 };
const addr = fc.uint8Array({ minLength: 20, maxLength: 20 }).map((b) => getAddress(toHex(b))).filter((a) => a !== ZERO);
const MAX = Number.MAX_SAFE_INTEGER;

/** A valid scope: distinct non-zero parties, an expiry after the start, an optional third-party recipient. */
const scopeArb: fc.Arbitrary<PermissionScope> = fc.record({
  chain_id: fc.integer({ min: 1, max: 2 ** 40 }),
  parties: fc.uniqueArray(addr, { minLength: 4, maxLength: 4, selector: (a) => a.toLowerCase() }),
  eth: fc.boolean(),
  amount: fc.bigInt({ min: 1n, max: 2n ** 256n - 1n }),
  period: fc.integer({ min: 1, max: 10 ** 9 }),
  start: fc.integer({ min: 1, max: 2 ** 40 }),
  life: fc.integer({ min: 1, max: 2 ** 32 }),
  withRecipient: fc.boolean(),
}).map(({ chain_id, parties: [delegator, delegate, token, recipient], eth, amount, period, start, life, withRecipient }) => ({
  chain_id, delegator: delegator!, delegate: delegate!, token: eth ? 'ETH' : token!, period_amount: amount, period_seconds: period,
  start, expiry: start + life, recipient: withRecipient ? recipient! : null,
}));

const codeOf = (f: () => unknown): string | null => {
  try { f(); return null; } catch (e) { return e instanceof PermissionScopeError ? e.code : `not a PermissionScopeError: ${String(e)}`; }
};

describe('assertValidScope', () => {
  it('accepts every valid scope', () => {
    fc.assert(fc.property(scopeArb, (s) => { expect(codeOf(() => assertValidScope(s))).toBeNull(); }), RUNS);
  });

  type Twist = [code: string, f: (s: PermissionScope, x: number) => PermissionScope];
  const twists: Record<string, Twist> = {
    'chain id zero or negative': ['BAD_CHAIN', (s, x) => ({ ...s, chain_id: -(x % 1000) })],
    'chain id not a whole number': ['BAD_CHAIN', (s, x) => ({ ...s, chain_id: (x % 1000) + 0.5 })],
    'zero delegate': ['BAD_DELEGATE', (s) => ({ ...s, delegate: ZERO })],
    'zero delegator': ['BAD_DELEGATE', (s) => ({ ...s, delegator: ZERO })],
    'start zero or negative': ['BAD_START', (s, x) => ({ ...s, start: -(x % 1000) })],
    'start not a whole number': ['BAD_START', (s) => ({ ...s, start: s.start + 0.5 })],
    'expiry at or before the start': ['BAD_EXPIRY', (s, x) => ({ ...s, expiry: s.start - (x % s.start) })],
    'expiry not a whole number': ['BAD_EXPIRY', (s) => ({ ...s, expiry: s.expiry + 0.5 })],
    'expiry past a safe integer': ['BAD_EXPIRY', (s) => ({ ...s, expiry: MAX + 2 })],
  };
  it('refuses a scope with one bad field, with that field\'s code', () => {
    fc.assert(fc.property(scopeArb, fc.constantFrom(...Object.keys(twists)), fc.nat(), (s, name, x) => {
      const [code, twist] = twists[name]!;
      expect(codeOf(() => assertValidScope(twist(s, x))), name).toBe(code);
    }), { numRuns: 150 });
  });
});

const delegationOf = (s: PermissionScope, caveats: Caveat[] = caveatsFor(s)): Delegation =>
  ({ delegate: s.delegate, delegator: s.delegator, authority: ROOT_AUTHORITY, caveats, salt: 1n, signature: '0x' });
const cav = (enforcer: Address, terms: Hex): Caveat => ({ enforcer, terms, args: '0x' });
const word = (n: bigint | number): Hex => pad(toHex(n), { size: 32 });
const isEnforcer = (c: Caveat, e: Address) => c.enforcer.toLowerCase() === e.toLowerCase();
const replace = (cs: Caveat[], e: Address, terms: Hex) => cs.map((c) => (isEnforcer(c, e) ? { ...c, terms } : c));
const termsOf = (cs: Caveat[], e: Address) => cs.find((c) => isEnforcer(c, e))!.terms;

describe('scopeFromDelegation', () => {
  it('decodes every valid delegation back to exactly its scope', () => {
    fc.assert(fc.property(scopeArb, (s) => {
      const { extra_restrictions, ...got } = scopeFromDelegation(delegationOf(s), s.chain_id);
      expect(extra_restrictions).toEqual([]);
      expect(got).toEqual(s);
    }), RUNS);
  });

  // [applies to, expected code, twist of the valid caveats]
  type Twist = ['ETH' | 'ERC20' | 'any', string, (cs: Caveat[], s: PermissionScope, x: number, other: Address) => Caveat[]];
  const ts = (after: bigint, expiry: bigint) => concatHex([pad(toHex(after), { size: 16 }), pad(toHex(expiry), { size: 16 })]);
  const twists: Record<string, Twist> = {
    'timestamp terms not 32 bytes': ['any', 'BAD_TERMS', (cs, _s, x) => replace(cs, E.TimestampEnforcer, `${termsOf(cs, E.TimestampEnforcer)}${'00'.repeat(1 + (x % 8))}`)],
    'timestamp that never expires': ['any', 'NO_EXPIRY', (cs) => replace(cs, E.TimestampEnforcer, ts(0n, 0n))],
    'timestamp valid only after it expires': ['any', 'NO_EXPIRY', (cs, s, x) => replace(cs, E.TimestampEnforcer, ts(BigInt(s.expiry + (x % 1000)), BigInt(s.expiry)))],
    'ERC-20 terms with bytes appended': ['ERC20', 'BAD_TERMS', (cs, _s, x) => replace(cs, E.ERC20PeriodTransferEnforcer, `${termsOf(cs, E.ERC20PeriodTransferEnforcer)}${'ab'.repeat(1 + (x % 8))}`)],
    'ERC-20 limit that also allows exact calldata': ['ERC20', 'UNEXPECTED_CAVEAT', (cs) => [...cs, cav(E.ExactCalldataEnforcer, '0x')]],
    'ERC-20 limit with a target other than the token': ['ERC20', 'UNEXPECTED_CAVEAT', (cs, _s, _x, other) => [...cs, cav(E.AllowedTargetsEnforcer, other.toLowerCase() as Hex)]],
    'ERC-20 limit allowing the token and one more target': ['ERC20', 'UNEXPECTED_CAVEAT', (cs, s, _x, other) => [...cs, cav(E.AllowedTargetsEnforcer, concatHex([s.token as Hex, other]))]],
    'recipient binding at another offset': ['ERC20', 'BAD_TERMS', (cs, s, x, other) => [...cs.filter((c) => !isEnforcer(c, E.AllowedCalldataEnforcer)), cav(E.AllowedCalldataEnforcer, concatHex([word(5 + (x % 100)), pad(s.recipient ?? other, { size: 32 })]))]],
    'recipient binding that is not a padded address': ['ERC20', 'BAD_TERMS', (cs, s, x, other) => [...cs.filter((c) => !isEnforcer(c, E.AllowedCalldataEnforcer)), cav(E.AllowedCalldataEnforcer, concatHex([word(4), toHex(1 + (x % 255), { size: 12 }), s.recipient ?? other]))]],
    'native terms with bytes appended': ['ETH', 'BAD_TERMS', (cs, _s, x) => replace(cs, E.NativeTokenPeriodTransferEnforcer, `${termsOf(cs, E.NativeTokenPeriodTransferEnforcer)}${'cd'.repeat(1 + (x % 8))}`)],
    'ETH limit that lets the session send calldata': ['ETH', 'CALLDATA_UNBOUND', (cs) => cs.filter((c) => !isEnforcer(c, E.ExactCalldataEnforcer))],
    'ETH limit whose exact calldata is not empty': ['ETH', 'CALLDATA_UNBOUND', (cs, _s, x) => replace(cs, E.ExactCalldataEnforcer, toHex(x % 256, { size: 4 }))],
    'ETH limit with a calldata binding': ['ETH', 'UNEXPECTED_CAVEAT', (cs, _s, _x, other) => [...cs, cav(E.AllowedCalldataEnforcer, concatHex([word(4), pad(other, { size: 32 })]))]],
    'ETH limit with several allowed targets': ['ETH', 'BAD_TERMS', (cs, _s, _x, other) => [...cs.filter((c) => !isEnforcer(c, E.AllowedTargetsEnforcer)), cav(E.AllowedTargetsEnforcer, concatHex([other, other]))]],
    'a period past a safe integer': ['any', 'BAD_TERMS', (cs, s, x) => {
      const big = BigInt(MAX) + 1n + BigInt(x);
      return s.token === 'ETH'
        ? replace(cs, E.NativeTokenPeriodTransferEnforcer, concatHex([word(s.period_amount), word(big), word(s.start)]))
        : replace(cs, E.ERC20PeriodTransferEnforcer, concatHex([s.token.toLowerCase() as Hex, word(s.period_amount), word(big), word(s.start)]));
    }],
  };

  it('refuses a delegation whose caveats differ from a valid one in one way, with the right code', () => {
    fc.assert(fc.property(scopeArb, fc.constantFrom(...Object.keys(twists)), fc.nat(), addr, (s, name, x, other) => {
      const [kind, code, twist] = twists[name]!;
      fc.pre(kind === 'any' || (kind === 'ETH') === (s.token === 'ETH'));
      fc.pre(s.token === 'ETH' || other.toLowerCase() !== s.token.toLowerCase());
      expect(codeOf(() => scopeFromDelegation(delegationOf(s, twist(caveatsFor(s), s, x, other)), s.chain_id)), name).toBe(code);
    }), { numRuns: 300 });
  });

  it('accepts an ERC-20 limit narrowed to its own token as the only target, and says so', () => {
    fc.assert(fc.property(scopeArb, (s) => {
      fc.pre(s.token !== 'ETH');
      const d = delegationOf(s, [...caveatsFor(s), cav(E.AllowedTargetsEnforcer, (s.token as Address).toLowerCase() as Hex)]);
      expect(scopeFromDelegation(d, s.chain_id).extra_restrictions).toEqual(['AllowedTargetsEnforcer']);
    }), RUNS);
  });

  it('refuses a delegation the scope checks refuse (to itself, or from the zero address), however the caveats read', () => {
    fc.assert(fc.property(scopeArb, fc.boolean(), (s, self) => {
      const d = { ...delegationOf(s), ...(self ? { delegate: s.delegator } : { delegator: ZERO }) };
      expect(codeOf(() => scopeFromDelegation(d, s.chain_id))).toBe('BAD_DELEGATE');
    }), RUNS);
  });
});

describe('scopeWithin: the token is the approved one', () => {
  it('refuses any other token (ETH for a token, a token for ETH, another token) and accepts the same one in any casing', () => {
    fc.assert(fc.property(scopeArb, fc.oneof(fc.constant<'ETH'>('ETH'), addr), fc.boolean(), (s, other, lowerCase) => {
      const same = s.token === 'ETH' ? 'ETH' : lowerCase ? (s.token.toLowerCase() as Address) : s.token;
      expect(scopeWithin({ ...s, token: same }, s)).toMatchObject({ ok: true });
      fc.pre(other === 'ETH' ? s.token !== 'ETH' : s.token === 'ETH' || other.toLowerCase() !== s.token.toLowerCase());
      expect(scopeWithin({ ...s, token: other }, s)).toEqual({ ok: false, reason: 'token' });
    }), RUNS);
  });
});

describe('compileAndBuildAction: the action call is exactly the intent', () => {
  const action = fc.constantFrom<BuilderInput['action']>('TRANSFER_NATIVE', 'TRANSFER_ERC20', 'APPROVE', 'REVOKE_APPROVAL');
  const input = fc.record({
    action, user: addr, tokenAddress: addr, recipientOrSpender: addr, amountBaseUnits: fc.bigInt({ min: 0n, max: 2n ** 256n - 1n }),
    ethGasBudgetWei: fc.bigInt({ min: 0n, max: 10n ** 18n }), assertionContractAddress: addr, atomicSupported: fc.boolean(),
    registryTokens: fc.array(addr, { maxLength: 3 }), knownSpenders: fc.array(addr, { minLength: 1, maxLength: 3 }),
  }).map((i) => ({ ...i, expectedUserCodeHash: `0x${'00'.repeat(32)}` as Hex }));

  it('builds the one call the action means: ETH to the recipient, transfer or approve on the token, revoke as approve 0', () => {
    fc.assert(fc.property(input, (i) => {
      const { calls } = compileAndBuildAction(i);
      const call = i.atomicSupported ? calls[1]! : calls[0]!;
      expect(calls.length).toBe(i.atomicSupported ? 3 : 1);
      if (i.action === 'TRANSFER_NATIVE') {
        expect(call).toEqual({ to: i.recipientOrSpender, value: i.amountBaseUnits, data: '0x' });
        return;
      }
      expect(call.to).toBe(i.tokenAddress);
      expect(call.value).toBe(0n);
      const { functionName, args } = decodeFunctionData({ abi: ERC20_ABI, data: call.data });
      expect(functionName).toBe(i.action === 'TRANSFER_ERC20' ? 'transfer' : 'approve');
      expect(args).toEqual([i.recipientOrSpender, i.action === 'REVOKE_APPROVAL' ? 0n : i.amountBaseUnits]);
    }), { numRuns: 150 });
  });

  it('an approve or revoke watches no allowances; a transfer watches its token (ERC-20) or every registry token (ETH)', () => {
    fc.assert(fc.property(input, (i) => {
      const got = watchedAllowancesFor(i.action, i.tokenAddress, i.registryTokens, i.knownSpenders);
      const tokens = i.action === 'TRANSFER_ERC20' ? [i.tokenAddress] : i.action === 'TRANSFER_NATIVE' ? i.registryTokens : [];
      expect(got).toEqual(tokens.flatMap((token) => i.knownSpenders.map((spender) => ({ token, spender }))));
    }), RUNS);
  });
});

describe('decodePermissionContext', () => {
  it('reads back what encodePermissionContext wrote, and refuses anything cut short or garbled with BAD_CONTEXT', () => {
    fc.assert(fc.property(scopeArb, fc.nat(), fc.uint8Array({ minLength: 0, maxLength: 80 }), (s, cut, junk) => {
      const ctx = encodePermissionContext([delegationOf(s)]);
      expect(scopeFromDelegation(decodePermissionContext(ctx)[0]!, s.chain_id).token).toEqual(s.token);
      const short = ctx.slice(0, 2 + 2 * (1 + (cut % ((ctx.length - 2) / 2 - 1)))) as Hex;
      expect(codeOf(() => decodePermissionContext(short))).toBe('BAD_CONTEXT');
      expect(codeOf(() => decodePermissionContext(toHex(junk)))).toBe('BAD_CONTEXT');
    }), { numRuns: 60 });
  });
});
