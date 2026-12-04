// Property tests for safety checks the Stryker run showed no test depends on (docs/testing.md): a mutant that deleted
// one of these checks survived. Each property states what the check guarantees, for every generated input.
//   permission.ts   the chain/account guard of each K1 check, and decoder B, which must catch a builder that lies
//   simulateAndVerify.ts   a batch's per-asset K2
//   riskFlags.ts    the chain, verifying-contract, permit, deadline and multicall flags
//   k6PostVerify.ts the mined sender, fee cap and batch call comparison
import fc from 'fast-check';
import {
  type Address, type Hex, encodeFunctionData, encodePacked, getAddress, toHex, zeroHash,
} from 'viem';
import { describe, expect, it, vi } from 'vitest';
import { UnsignedPayload } from '@acl/interfaces';
import {
  DELEGATION_MANAGER_V13_ABI, buildDisableCall, buildRedeemCall, delegationTypedData, encodePermissionContext, transferExecution,
  unsignedDelegation, type Delegation, type PermissionScope,
} from '@acl/builder';
import { ERC20_ABI } from '../../builder/src/builder.ts';
import { verifyPermission } from '../src/permission.ts';
import { simulateAndVerify } from '../src/simulateAndVerify.ts';
import { computeRiskFlags } from '../src/riskFlags.ts';
import { verifyK6MinedTransaction } from '../src/k6PostVerify.ts';

// A builder with a bug: when set, these replace the builder's output for the payload AND for the verifier's decoder A,
// so A agrees with whatever the builder made. Only decoder B (written independently in permission.ts) stands between
// that payload and the user.
const lie = vi.hoisted(() => ({
  redeem: null as null | ((d: Delegation) => { to: Address; value: bigint; data: Hex }),
  disable: null as null | ((d: Delegation) => { to: Address; value: bigint; data: Hex }),
  typed: null as null | ((td: Record<string, unknown>) => Record<string, unknown>),
}));
vi.mock('@acl/builder', async (importOriginal) => {
  const real = await importOriginal<typeof import('@acl/builder')>();
  return {
    ...real,
    buildRedeemCall: (d: Delegation, e: Parameters<typeof real.buildRedeemCall>[1]) => lie.redeem?.(d) ?? real.buildRedeemCall(d, e),
    buildDisableCall: (d: Delegation) => lie.disable?.(d) ?? real.buildDisableCall(d),
    delegationTypedData: (...a: Parameters<typeof real.delegationTypedData>) => {
      const td = real.delegationTypedData(...a);
      return lie.typed ? lie.typed(td as never) : td;
    },
  };
});
const withLie = async <T>(set: () => void, f: () => Promise<T>) => {
  set();
  try { return await f(); } finally { lie.redeem = null; lie.disable = null; lie.typed = null; }
};

const addr = fc.uint8Array({ minLength: 20, maxLength: 20 }).map((b) => getAddress(toHex(b)));
const chainId = fc.integer({ min: 1, max: 2 ** 31 });
const caseOf = fc.constantFrom((a: string) => a.toLowerCase(), (a: string) => '0x' + a.slice(2).toUpperCase(), (a: string) => getAddress(a));
const RUNS = { numRuns: 40 };

const USER = getAddress('0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266');
const SESSION = getAddress('0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc');
const MERCHANT = getAddress('0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
const ATTACKER = getAddress('0x90F79bf6EB2c4f870365E785982E1f101E93b906');
const USDC = getAddress('0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0');
const START = 1_800_000_000;
const CHAIN = 31337;
const scope: PermissionScope = { chain_id: CHAIN, delegator: USER, delegate: SESSION, token: USDC, period_amount: 20_000_000n, period_seconds: 86_400, start: START, expiry: START + 30 * 86_400, recipient: null };
const ethScope: PermissionScope = { ...scope, token: 'ETH' };
const SALT = 42n;
const signed = (s: PermissionScope, salt = SALT): Delegation => ({ ...unsignedDelegation(s, salt), signature: `0x${'11'.repeat(65)}` as Hex });

// verifyPermission takes the payload as built, so these skip UnsignedPayload.parse on purpose: a hostile payload need
// not be schema-valid for the check under test to be the only thing rejecting it.
const tx = (from: Address, call: { to: Address; value: bigint; data: Hex }, chain = CHAIN) =>
  ({ kind: 'TX', chain_id: chain, from, calls: [{ to: call.to, value: call.value.toString(), data: call.data }] }) as UnsignedPayload;
const typed = (s: PermissionScope, from: Address, chain: number) =>
  ({ kind: 'TYPED_DATA', chain_id: chain, from, typed_data: delegationTypedData(unsignedDelegation(s, SALT), CHAIN) }) as UnsignedPayload;
const verify = (payload: UnsignedPayload, check: Parameters<typeof verifyPermission>[0]['check']) =>
  verifyPermission({ requestId: 'req-p', payload, check, configuredChainId: CHAIN });

describe('permission K1: the payload must be for this chain and from the right account', () => {
  it('a grant passes only from the delegator on the configured chain', async () => {
    await fc.assert(fc.asyncProperty(addr, chainId, async (from, chain) => {
      const ok = from === USER && chain === CHAIN;
      const b = await verify(typed(scope, from, chain), { kind: 'GRANT', expected: scope, salt: SALT });
      expect(b.checks.K1).toBe(ok ? 'PASS' : 'FAIL');
    }), RUNS);
  });

  it('a grant from any other account, or for any other chain, fails even when the typed data is exactly right', async () => {
    await fc.assert(fc.asyncProperty(fc.oneof(addr.map((a) => [a, CHAIN] as const), chainId.map((c) => [USER, c] as const)), async ([from, chain]) => {
      fc.pre(from !== USER || chain !== CHAIN);
      expect((await verify(typed(scope, from, chain), { kind: 'GRANT', expected: scope, salt: SALT })).verified).toBe(false);
    }), RUNS);
  });

  it('a revoke or a redemption on any other chain fails', async () => {
    const d = signed(scope);
    await fc.assert(fc.asyncProperty(chainId, fc.boolean(), async (chain, revoke) => {
      fc.pre(chain !== CHAIN);
      const b = revoke
        ? await verify(tx(USER, buildDisableCall(d), chain), { kind: 'REVOKE', delegation: d, scope })
        : await verify(tx(SESSION, buildRedeemCall(d, transferExecution(scope, MERCHANT, 1n)), chain), { kind: 'REDEEM', delegation: d, scope, transfer: { to: MERCHANT, amount: 1n } });
      expect(b.checks.K1).toBe('FAIL');
    }), RUNS);
  });
});

describe('permission K1 decoder B: a builder that lies is still caught', () => {
  const redeemData = (contexts: Hex[], modes: Hex[], execs: Hex[]) =>
    encodeFunctionData({ abi: DELEGATION_MANAGER_V13_ABI, functionName: 'redeemDelegations', args: [contexts, modes, execs] });
  const packed = (e: { to: Address; value: bigint; data: Hex }) => encodePacked(['address', 'uint256', 'bytes'], [e.to, e.value, e.data]);
  const DM = getAddress('0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3');

  type Twist = (d: Delegation, s: PermissionScope, to: Address, n: bigint) => { to: Address; value: bigint; data: Hex };
  const twists: Record<string, Twist> = {
    'pays another recipient': (d, s, _to, n) => ({ to: DM, value: 0n, data: redeemData([encodePermissionContext([d])], [zeroHash], [packed(transferExecution(s, ATTACKER, n))]) }),
    'pays more': (d, s, to, n) => ({ to: DM, value: 0n, data: redeemData([encodePermissionContext([d])], [zeroHash], [packed(transferExecution(s, to, n + 1n))]) }),
    'moves another token': (d, _s, to, n) => ({ to: DM, value: 0n, data: redeemData([encodePermissionContext([d])], [zeroHash], [packed(transferExecution({ token: ATTACKER }, to, n))]) }),
    'adds ETH to a token transfer': (d, s, to, n) => {
      const e = transferExecution(s, to, n);
      return { to: DM, value: 0n, data: redeemData([encodePermissionContext([d])], [zeroHash], [packed({ ...e, value: e.value + 1n })]) };
    },
    // Extra bytes after the call: none at all for ETH, after the two words of a token transfer (ethers' parseTransaction
    // alone ignores them, so decoder B checks the length too).
    'adds calldata to the transfer': (d, s, to, n) => {
      const e = transferExecution(s, to, n);
      return { to: DM, value: 0n, data: redeemData([encodePermissionContext([d])], [zeroHash], [packed({ ...e, data: `${e.data}00` as Hex })]) };
    },
    'redeems twice': (d, s, to, n) => {
      const e = packed(transferExecution(s, to, n));
      return { to: DM, value: 0n, data: redeemData([encodePermissionContext([d]), encodePermissionContext([d])], [zeroHash, zeroHash], [e, e]) };
    },
    'uses a batch mode': (d, s, to, n) => ({ to: DM, value: 0n, data: redeemData([encodePermissionContext([d])], [`0x01${'00'.repeat(31)}`], [packed(transferExecution(s, to, n))]) }),
    'redeems another delegation': (_d, s, to, n) => ({ to: DM, value: 0n, data: redeemData([encodePermissionContext([signed({ ...s, period_amount: 10n ** 30n })])], [zeroHash], [packed(transferExecution(s, to, n))]) }),
    'redeems a delegation chain': (d, s, to, n) => ({ to: DM, value: 0n, data: redeemData([encodePermissionContext([d, d])], [zeroHash], [packed(transferExecution(s, to, n))]) }),
    'calls another contract': (d, s, to, n) => ({ to: ATTACKER, value: 0n, data: redeemData([encodePermissionContext([d])], [zeroHash], [packed(transferExecution(s, to, n))]) }),
    'calls disableDelegation': (d) => buildDisableCall(d),
  };

  it('fails every redemption whose call differs from the approved transfer, whatever the builder made', async () => {
    await fc.assert(fc.asyncProperty(
      fc.constantFrom(...Object.keys(twists)), fc.constantFrom(scope, ethScope), addr, fc.bigInt({ min: 1n, max: 10n ** 18n }),
      async (name, s, to, n) => {
        fc.pre(to !== ATTACKER);
        const d = signed(s);
        const b = await withLie(() => { lie.redeem = (x) => twists[name]!(x, s, to, n); }, () =>
          verify(tx(SESSION, buildRedeemCall(d, transferExecution(s, to, n))), { kind: 'REDEEM', delegation: d, scope: s, transfer: { to, amount: n } }));
        expect(b.checks.K1, name).toBe('FAIL');
      },
    ), { numRuns: 60 });
  });

  it('passes the honest redemption with the lie switched off (the twists above are the only difference)', async () => {
    await fc.assert(fc.asyncProperty(fc.constantFrom(scope, ethScope), addr, fc.bigInt({ min: 1n, max: 10n ** 18n }), async (s, to, n) => {
      const d = signed(s);
      const b = await verify(tx(SESSION, buildRedeemCall(d, transferExecution(s, to, n))), { kind: 'REDEEM', delegation: d, scope: s, transfer: { to, amount: n } });
      expect(b.checks.K1).toBe('PASS');
    }), RUNS);
  });

  it('fails a revoke that disables any other delegation, or calls anything else', async () => {
    await fc.assert(fc.asyncProperty(fc.bigInt({ min: 0n, max: 2n ** 64n }), fc.boolean(), async (salt, asRedeem) => {
      fc.pre(salt !== SALT);
      const d = signed(scope);
      const b = await withLie(() => {
        lie.disable = () => asRedeem
          ? twists['redeems another delegation']!(d, scope, MERCHANT, 1n)
          : { to: DM, value: 0n, data: encodeFunctionData({ abi: DELEGATION_MANAGER_V13_ABI, functionName: 'disableDelegation', args: [signed(scope, salt)] }) };
      }, () => verify(tx(USER, buildDisableCall(d)), { kind: 'REVOKE', delegation: d, scope }));
      expect(b.checks.K1).toBe('FAIL');
    }), RUNS);
  });

  it('fails a grant whose typed-data domain is not the DelegationManager on this chain, or names another delegate', async () => {
    const domainTwists: Array<(td: Record<string, any>) => Record<string, unknown>> = [
      (td) => ({ ...td, domain: { ...td.domain, verifyingContract: ATTACKER } }),
      (td) => ({ ...td, domain: { ...td.domain, chainId: CHAIN + 1 } }),
      (td) => ({ ...td, domain: { ...td.domain, name: 'NotDelegationManager' } }),
      (td) => ({ ...td, message: { ...td.message, delegate: ATTACKER } }),
    ];
    await fc.assert(fc.asyncProperty(fc.nat({ max: domainTwists.length - 1 }), fc.constantFrom(scope, ethScope), async (i, s) => {
      const b = await withLie(() => { lie.typed = domainTwists[i]!; }, () => verify(typed(s, USER, CHAIN), { kind: 'GRANT', expected: s, salt: SALT }));
      expect(b.checks.K1).toBe('FAIL');
    }), RUNS);
  });
});

describe('simulateAndVerify: a batch K2 checks every asset', () => {
  const ALICE = getAddress('0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC');
  // A TX carrying the first item: K2 reads only batchItems and the state diff, and an atomic BATCH would need a K4 spec.
  const batchOf = (items: Array<{ token: Address; amount: bigint }>) => UnsignedPayload.parse({
    kind: 'TX', chain_id: CHAIN, from: USER,
    calls: [{ to: items[0]!.token, value: '0', data: encodeFunctionData({ abi: ERC20_ABI, functionName: 'transfer', args: [ALICE, items[0]!.amount] }) }],
  });
  const run = (items: Array<{ token: Address; amount: bigint }>, loss: { token: Address; amount: bigint } | Array<{ token: Address; amount: bigint }>) => simulateAndVerify({
    requestId: 'req-b', payload: batchOf(items), action: 'BATCH', user: USER, token: items[0]!.token, target: ALICE, amount: items[0]!.amount,
    assertionSpec: null, configuredChainId: CHAIN, knownContracts: [], atomicCapability: 'unsupported', renderModelJson: '',
    simulatedStateDiff: [loss].flat().map((l) => ({ account: USER, asset: l.token, before: String(l.amount), after: '0', delta: String(-l.amount) })),
    simulatedEvents: [],
    batchItems: items.map((x) => ({ action: 'TRANSFER_ERC20' as const, token: x.token, target: ALICE, amount: x.amount })),
  });
  const items = fc.array(fc.record({ token: addr, amount: fc.bigInt({ min: 1n, max: 10n ** 30n }) }), { minLength: 1, maxLength: 4 });
  const allowedFor = (xs: Array<{ token: Address; amount: bigint }>, t: Address) => xs.filter((x) => x.token === t).reduce((a, x) => a + x.amount, 0n);

  it('fails K2 when the user loses more of any one asset than the batch moves of it', async () => {
    await fc.assert(fc.asyncProperty(items, fc.nat(), fc.bigInt({ min: 1n, max: 10n ** 18n }), async (xs, pick, extra) => {
      const t = xs[pick % xs.length]!.token;
      const b = await run(xs, { token: t, amount: allowedFor(xs, t) + extra });
      expect(b.checks.K2).toBe('FAIL');
      expect(b.verified).toBe(false);
    }), RUNS);
  });

  it('passes K2 when the one asset lost stays within what the batch moves of it', async () => {
    await fc.assert(fc.asyncProperty(addr, fc.array(fc.bigInt({ min: 1n, max: 10n ** 30n }), { minLength: 1, maxLength: 4 }), fc.bigInt({ min: 0n, max: 10n ** 30n }), async (t, amounts, cut) => {
      const xs = amounts.map((amount) => ({ token: t, amount }));
      const allowed = allowedFor(xs, t);
      const b = await run(xs, { token: t, amount: allowed - (cut % allowed) });
      expect(b.checks.K2).toBe('PASS');
    }), RUNS);
  });
  it('passes K2 when every asset the batch moves loses at most what the batch moves of it', async () => {
    await fc.assert(fc.asyncProperty(fc.uniqueArray(addr, { minLength: 2, maxLength: 4 }), fc.array(fc.bigInt({ min: 1n, max: 10n ** 30n }), { minLength: 4, maxLength: 4 }), async (tokens, amounts) => {
      const xs = tokens.map((token, i) => ({ token, amount: amounts[i]! }));
      expect((await run(xs, xs)).checks.K2).toBe('PASS');
    }), RUNS);
  });

  it('fails K2 when the user loses any asset the batch does not move', async () => {
    await fc.assert(fc.asyncProperty(items, addr, fc.bigInt({ min: 1n, max: 10n ** 18n }), async (xs, other, n) => {
      fc.pre(!xs.some((x) => x.token === other));
      expect((await run(xs, [...xs, { token: other, amount: n }])).checks.K2).toBe('FAIL');
    }), RUNS);
  });
});

describe('risk flags', () => {
  const call = (to: Address, data: Hex = '0x') => ({ to, value: '0', data });
  const payloadOn = (kind: 'TX' | 'BATCH' | 'TYPED_DATA', chain: number, domainChain: number = chain, extra: Record<string, unknown> = {}) =>
    (kind === 'TYPED_DATA'
      ? { kind, chain_id: chain, from: USER, typed_data: { domain: { chainId: domainChain, ...extra }, types: {}, primaryType: 'Mail', message: {} } }
      : kind === 'TX'
        ? { kind, chain_id: chain, from: USER, calls: [call(MERCHANT)] }
        : { kind, chain_id: chain, from: USER, atomic_required: true, calls: [call(MERCHANT), call(ALICE2)] }) as UnsignedPayload;
  const ALICE2 = getAddress('0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC');
  const flags = (p: UnsignedPayload, configured: number, knownContracts: Address[] = [], isBatch?: boolean) => computeRiskFlags(p, { configuredChainId: configured, knownContracts, isBatch });

  it('flags CHAIN_MISMATCH exactly when the payload chain is not the configured one', () => {
    fc.assert(fc.property(fc.constantFrom('TX', 'BATCH', 'TYPED_DATA') as fc.Arbitrary<'TX' | 'BATCH' | 'TYPED_DATA'>, chainId, chainId, (kind, chain, configured) => {
      expect(flags(payloadOn(kind, chain), configured).includes('CHAIN_MISMATCH')).toBe(chain !== configured);
    }), { numRuns: 100 });
  });

  it('flags CHAIN_MISMATCH for typed data signed for another chain, even when the payload says this one', () => {
    fc.assert(fc.property(chainId, chainId, (configured, domainChain) => {
      fc.pre(domainChain !== configured);
      expect(flags(payloadOn('TYPED_DATA', configured, domainChain), configured)).toContain('CHAIN_MISMATCH');
    }), RUNS);
  });

  it('flags UNKNOWN_VERIFYING_CONTRACT exactly when the verifying contract is not a known one, in any casing', () => {
    fc.assert(fc.property(addr, fc.array(addr, { maxLength: 3 }), fc.boolean(), caseOf, (vc, others, known, cased) => {
      const knownList = known ? [...others, vc] : others.filter((o) => o !== vc);
      const p = payloadOn('TYPED_DATA', CHAIN, CHAIN, { verifyingContract: cased(vc) });
      expect(flags(p, CHAIN, knownList).includes('UNKNOWN_VERIFYING_CONTRACT')).toBe(!known);
    }), RUNS);
  });

  it('flags PERMIT for any primaryType containing "permit", in any casing', () => {
    fc.assert(fc.property(fc.string({ maxLength: 8 }), fc.string({ maxLength: 8 }), fc.constantFrom('permit', 'Permit', 'PERMIT', 'PeRmIt'), (pre, post, word) => {
      const p = payloadOn('TYPED_DATA', CHAIN) as Extract<UnsignedPayload, { kind: 'TYPED_DATA' }>;
      expect(flags({ ...p, typed_data: { ...p.typed_data, primaryType: pre + word + post } }, CHAIN)).toContain('PERMIT');
    }), RUNS);
  });

  it('flags LONG_DEADLINE exactly when the deadline is more than 30 days away', () => {
    const DAY = 86_400;
    fc.assert(fc.property(fc.constantFrom('deadline', 'expiry', 'validUntil'), fc.integer({ min: -365 * DAY, max: 365 * DAY }), (key, offset) => {
      fc.pre(Math.abs(offset - 30 * DAY) > 120); // not within two minutes of the boundary, where the clock moves under the test
      const p = payloadOn('TYPED_DATA', CHAIN) as Extract<UnsignedPayload, { kind: 'TYPED_DATA' }>;
      const at = Math.floor(Date.now() / 1000) + offset;
      expect(flags({ ...p, typed_data: { ...p.typed_data, message: { [key]: at } } }, CHAIN).includes('LONG_DEADLINE')).toBe(offset > 30 * DAY);
    }), RUNS);
  });

  it('flags MULTICALL_WRAPPED for a batch of more than three calls the user did not ask for as a batch', () => {
    fc.assert(fc.property(fc.array(addr, { minLength: 1, maxLength: 16 }), fc.boolean(), (tos, isBatch) => {
      const p = { kind: 'BATCH', chain_id: CHAIN, from: USER, atomic_required: true, calls: tos.map((t) => call(t)) } as UnsignedPayload;
      expect(flags(p, CHAIN, [], isBatch).includes('MULTICALL_WRAPPED')).toBe(!isBatch && tos.length > 3);
    }), RUNS);
  });
});

describe('K6: the mined transaction is the one that was verified', () => {
  const plain = { to: MERCHANT, value: 10n, data: '0x' as Hex };
  const mined = (over: Partial<Parameters<typeof verifyK6MinedTransaction>[0]> = {}) =>
    ({ chainId: CHAIN, from: USER, to: plain.to, value: plain.value, input: plain.data, ...over });

  it('passes only when the mined sender is the expected one, in any casing; a missing sender fails', () => {
    fc.assert(fc.property(fc.option(addr, { nil: null }), caseOf, (from, cased) => {
      const r = verifyK6MinedTransaction(mined({ from: from === null ? null : cased(from) as Address }), CHAIN, [plain], undefined, USER);
      expect(r.k6Pass).toBe(from === USER);
    }), RUNS);
  });

  it('fails exactly when the fee paid (effective price, else max fee) exceeds the approved cap', () => {
    const fee = fc.option(fc.bigInt({ min: 0n, max: 10n ** 12n }), { nil: null });
    // The cap is often the fee itself, give or take one, so the boundary (a fee equal to the cap passes) is hit.
    fc.assert(fc.property(fee, fee, fc.bigInt({ min: 0n, max: 10n ** 12n }), fc.option(fc.bigInt({ min: -1n, max: 1n })), (effectiveGasPrice, maxFeePerGas, anyCap, near) => {
      const paid = effectiveGasPrice ?? maxFeePerGas;
      const cap = near !== null && paid !== null && paid + near >= 0n ? paid + near : anyCap;
      const r = verifyK6MinedTransaction(mined({ effectiveGasPrice, maxFeePerGas }), CHAIN, [plain], undefined, undefined, cap);
      expect(r.k6Pass).toBe(paid === null || paid <= cap);
    }), { numRuns: 100 });
  });

  it('fails a mined batch that differs from the verified one in any call, field or length', () => {
    const callArb = fc.record({ to: addr, value: fc.bigInt({ min: 0n, max: 10n ** 18n }), data: fc.uint8Array({ maxLength: 8 }).map((b) => toHex(b) as Hex) });
    fc.assert(fc.property(fc.array(callArb, { minLength: 2, maxLength: 5 }), fc.nat(), fc.constantFrom('to', 'value', 'data', 'drop', 'add'), addr, (calls, pick, field, other) => {
      const i = pick % calls.length;
      const c = calls[i]!;
      const twisted = field === 'drop' ? calls.slice(1)
        : field === 'add' ? [...calls, c]
          : calls.map((x, j) => (j !== i ? x : field === 'to' ? { ...x, to: other } : field === 'value' ? { ...x, value: x.value + 1n } : { ...x, data: `${x.data}00` as Hex }));
      fc.pre(field !== 'to' || other !== c.to);
      const tx = mined({ to: USER, value: 0n, input: '0x' });
      expect(verifyK6MinedTransaction(tx, CHAIN, calls, calls.map((x) => ({ ...x, to: x.to.toLowerCase() as Address }))).k6Pass).toBe(true);
      expect(verifyK6MinedTransaction(tx, CHAIN, calls, twisted).k6Pass).toBe(false);
    }), RUNS);
  });
});
