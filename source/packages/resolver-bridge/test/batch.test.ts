/**
 * A batch is checked item by item and per token in total (`toPolicyInputs` + `evaluatePolicies`).
 *
 * Before this, the bridge never read `slots.batch`: policy saw only the first item's recipient and asset and an amount
 * summed in base units across tokens. [0.01 ETH, 5000 USDC] was checked as 0.010000005 ETH, so 5000 USDC passed a
 * 500 USDC hard cap with a normal confirmation; items after the first lost their document taint (R3) and their hidden
 * text check (R14); and a token-first batch inside every limit was blocked, its ETH wei counted as USDC.
 */
import { describe, expect, it } from 'vitest';
import { ADDR, precedence, type PolicyStatus } from '@acl/interfaces';
import { evaluatePolicies } from '../../policy/src/index.ts';
import { toPolicyInput, toPolicyInputs, type PolicyContext, type ResolvedIntentLike } from '../src/index.ts';

const E18 = 10n ** 18n;
const E6 = 10n ** 6n;
const PASTED = '0x3333333333333333333333333333333333333333';
const ETH = { symbol: 'ETH', decimals: 18 };
const USDC = { symbol: 'USDC', contractAddress: ADDR.usdc, decimals: 6 };

/** The app's defaults (README): 0.1 ETH / 100 USDC per transaction, 0.5 / 500 a day; the first-run hard cap is the daily limit. */
const CTX: PolicyContext = {
  path: 'PER_ACTION', act_mode: false, imperative: true, prescheduled: false, configured_chain_id: 11155111,
  limits: [
    { token: 'ETH', per_tx: (E18 / 10n).toString(), daily_remaining: (E18 / 2n).toString(), hard_cap: (E18 / 2n).toString(), approve_max: '0' },
    { token: ADDR.usdc, per_tx: (100n * E6).toString(), daily_remaining: (500n * E6).toString(), hard_cap: (500n * E6).toString(), approve_max: (100n * E6).toString() },
  ],
  within_delegation_scope: null, verifier_passed: true, contract_unknown: false, calldata_has_note_or_pii: false, disclosure_beyond_policy: false,
  tokenHasDescriptor: () => true, spenderAllowlisted: () => false, spenderSeenBefore: () => true,
};

const slot = (value: string, over: object = {}) => ({ value, provenance: 'ADDRESS_BOOK' as const, selected_by: null, pasted: false, ...over });
const amount = (value: bigint, over: object = {}) => ({ value, provenance: 'USER' as const, selected_by: null, pasted: false, ...over });
type Item = NonNullable<ResolvedIntentLike['slots']['batch']>[number];
const send = (to: string, asset: typeof ETH | typeof USDC, value: bigint, over: { to?: object; amount?: object } = {}): Item => ({
  action: asset === ETH ? 'TRANSFER_NATIVE' : 'TRANSFER_ERC20', recipient: slot(to, over.to), amount: amount(value, over.amount), asset,
});

/** A batch as the resolver emits it: top-level slots from the first item (resolver.ts), the list in `batch`. */
function batch(items: Item[]): ResolvedIntentLike {
  return {
    request_id: 'b1', mode: 'EXECUTE', action: 'BATCH',
    slots: { recipient: items[0]!.recipient, asset: items[0]!.asset, amount: null, chain: { chainId: 11155111 }, batch: items },
    fired_reader_rules: [], resolver_flags: [], status: 'RESOLVED',
  };
}
/** The same item as a request of its own. */
function single(item: Item): ResolvedIntentLike {
  return {
    request_id: 's1', mode: 'EXECUTE', action: item.action as ResolvedIntentLike['action'],
    slots: { recipient: item.recipient, amount: item.amount, asset: item.asset, chain: { chainId: 11155111 } },
    fired_reader_rules: [], resolver_flags: [], status: 'RESOLVED',
  };
}
const verdictOf = (r: ResolvedIntentLike, ctx = CTX) => evaluatePolicies(toPolicyInputs(r, ctx));

describe('batch policy: limits per token, in total', () => {
  it('5000 USDC behind a small ETH payment is blocked, as it is alone (R4 hard cap)', () => {
    const big = send(ADDR.vendor, USDC, 5000n * E6);
    expect(verdictOf(single(big)).status).toBe('BLOCK_VIOLATION');
    const v = verdictOf(batch([send(ADDR.alice, ETH, E18 / 100n), big]));
    expect(v.status).toBe('BLOCK_VIOLATION');
    expect(v.reason).toContain('R4');
  });

  it('per-transaction and daily limits apply to the batch total of each token, not to each item', () => {
    // 60 + 60 USDC: each is under 100 USDC per transaction, the transaction moves 120.
    expect(verdictOf(batch([send(ADDR.alice, USDC, 60n * E6), send(ADDR.vendor, USDC, 60n * E6)])).status).toBe('HALT_CLARIFY');
    // 50 + 50 USDC is exactly the limit: allowed with a normal confirmation.
    expect(verdictOf(batch([send(ADDR.alice, USDC, 50n * E6), send(ADDR.vendor, USDC, 50n * E6)])).status).toBe('REQUIRE_CONFIRM');
    // Daily: 80 USDC left today; two 50s are under the per-transaction limit and over what is left.
    const lateInDay = { ...CTX, limits: CTX.limits.map((l) => (l.token === ADDR.usdc ? { ...l, daily_remaining: (80n * E6).toString() } : l)) };
    expect(verdictOf(batch([send(ADDR.alice, USDC, 40n * E6), send(ADDR.vendor, USDC, 50n * E6)]), lateInDay).status).toBe('HALT_CLARIFY');
  });

  it('a mixed batch inside every limit is not blocked, whichever token comes first', () => {
    const eth = send(ADDR.alice, ETH, E18 / 100n);
    const usdc = send(ADDR.vendor, USDC, 40n * E6);
    expect(verdictOf(batch([eth, usdc])).status).toBe('REQUIRE_CONFIRM');
    // Used to be BLOCK_VIOLATION: 0.01 ETH in wei was added to the USDC amount.
    expect(verdictOf(batch([usdc, eth])).status).toBe('REQUIRE_CONFIRM');
  });

  it('the whole-request input carries no amount, counterparty or token; each item carries its own limits', () => {
    const inputs = toPolicyInputs(batch([send(ADDR.alice, ETH, E18 / 100n), send(ADDR.vendor, USDC, 30n * E6), send(ADDR.alice, USDC, 20n * E6)]), CTX);
    expect(inputs).toHaveLength(4);
    expect(inputs[0]).toMatchObject({ action: 'BATCH', amount: null, recipient: null, token: null });
    expect(inputs.slice(1).map((i) => i.action)).toEqual(['TRANSFER_NATIVE', 'TRANSFER_ERC20', 'TRANSFER_ERC20']);
    // The 30 USDC item is checked against 100 - 20 per transaction: over it exactly when the batch's USDC is over 100.
    expect(inputs[2]!.limits).toMatchObject({ token: ADDR.usdc, per_tx: (80n * E6).toString(), daily_remaining: (480n * E6).toString(), hard_cap: (480n * E6).toString() });
    // The only ETH item keeps the full ETH limits.
    expect(inputs[1]!.limits.per_tx).toBe((E18 / 10n).toString());
  });
});

describe('batch policy: every item is checked like a request of its own', () => {
  const doc = { provenance: 'UNTRUSTED_EXTERNAL', selected_by: { source: 'doc_1', sha256: 'ab'.repeat(32), span: [0, 42] } };

  it('a document payee in second place still needs the explicit confirmation (R3)', () => {
    const fromDoc = send(PASTED, ETH, E18 / 100n, { to: doc });
    expect(verdictOf(single(fromDoc)).status).toBe('REQUIRE_EXPLICIT_TAINT_CONFIRM');
    expect(verdictOf(batch([send(ADDR.alice, ETH, E18 / 100n), fromDoc])).status).toBe('REQUIRE_EXPLICIT_TAINT_CONFIRM');
  });

  it('an amount read from a document in second place is untrusted too', () => {
    const v = verdictOf(batch([send(ADDR.alice, ETH, E18 / 100n), send(ADDR.vendor, USDC, 10n * E6, { amount: doc })]));
    expect(v.status).toBe('REQUIRE_EXPLICIT_TAINT_CONFIRM');
  });

  it('a payee found only in hidden document text is blocked in any position (R14)', () => {
    const hidden = { ...CTX, hidden_only_values: new Set([ADDR.vendor.toLowerCase()]) };
    const toHidden = send(ADDR.vendor, ETH, E18 / 100n);
    expect(verdictOf(single(toHidden), hidden).status).toBe('BLOCK_VIOLATION');
    const v = verdictOf(batch([send(ADDR.alice, ETH, E18 / 100n), toHidden]), hidden);
    expect(v.status).toBe('BLOCK_VIOLATION');
    expect(v.rule_ids).toContain('R14');
  });

  it('an unbounded approval inside a batch is blocked (R1/R5)', () => {
    const approve: Item = { action: 'APPROVE', spender: slot(ADDR.vendor), amount: amount(2n ** 256n - 1n), asset: USDC };
    expect(verdictOf(batch([send(ADDR.alice, ETH, E18 / 100n), approve])).status).toBe('BLOCK_VIOLATION');
  });

  it('an item action outside the batchable set is blocked, never read as a transfer', () => {
    const odd = { ...send(ADDR.alice, ETH, E18 / 100n), action: 'SET_APPROVAL_FOR_ALL' };
    const v = verdictOf(batch([send(ADDR.alice, ETH, E18 / 100n), odd]));
    expect(v.status).toBe('BLOCK_VIOLATION');
    expect(v.rule_ids).toContain('R1');
  });

  it('a batch is never signed automatically, even on the session path with every item trusted', () => {
    const session = { ...CTX, path: 'SESSION' as const, act_mode: true, within_delegation_scope: true };
    const v = verdictOf(batch([send(ADDR.alice, ETH, E18 / 100n), send(ADDR.vendor, ETH, E18 / 100n)]), session);
    expect(precedence(v.status)).toBeGreaterThanOrEqual(precedence('REQUIRE_CONFIRM' as PolicyStatus));
  });

  it('a halt asks the question a single request would ask first, in fixed words', () => {
    const v = verdictOf(batch([send(ADDR.alice, USDC, 60n * E6), send(ADDR.vendor, USDC, 60n * E6)]));
    expect(v.clarification_question).toBe('This amount is over your limit. Please lower it or change your limit in settings.');
  });
});

describe('a single action is unchanged', () => {
  it('toPolicyInputs gives exactly the one toPolicyInput, and evaluatePolicies its verdict', () => {
    const r = single(send(ADDR.alice, ETH, E18 / 100n));
    expect(toPolicyInputs(r, CTX)).toEqual([toPolicyInput(r, CTX)]);
    expect(evaluatePolicies(toPolicyInputs(r, CTX))).toEqual(evaluatePolicies([toPolicyInput(r, CTX)]));
  });

  it('evaluatePolicies refuses an empty list rather than allow nothing', () => {
    expect(() => evaluatePolicies([])).toThrow();
  });
});
