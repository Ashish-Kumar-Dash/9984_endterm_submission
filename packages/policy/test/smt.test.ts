/**
 * Bounded authority, proved with an SMT solver (Z3), then tied to the real code.
 *
 * Claim: whenever `evaluatePolicy` gives a signing request a verdict that can lead to a signature (ALLOW_AUTO,
 * REQUIRE_CONFIRM, REQUIRE_EXPLICIT_TAINT_CONFIRM), the request stays inside the user's authority (`AUTHORITY` below):
 * a proposable action, an amount within per_tx, daily_remaining and hard_cap in the limits' own token, a bounded APPROVE
 * approval, and an amount whose unit matches the action.
 *
 * Two steps, both needed:
 *   1. Proof. `MODEL` mirrors the amount and approval rules (R1, R4, R5, R8). Z3 shows MODEL ⇒ AUTHORITY for every
 *      uint256 amount and limit, every mode, action, token and approval shape. A failure prints the attack input and
 *      replays it through the real `evaluatePolicy`.
 *   2. Conformance. A proof about a model says nothing about policy.ts unless the two agree. The rules read amounts only
 *      through `>` against the four limits, so their verdict depends on which of those comparisons hold. The sweep hits
 *      every combination, at the tightest boundary (a = limit and a = limit + 1), near 0 and near 2^256, for every mode,
 *      action, token and approval shape, and checks the real verdict against MODEL and against AUTHORITY.
 *
 * Out of scope, by construction: rules that only add escalations (R2, R3, R6, R7, R9-R17) are held at their quietest,
 * which is the worst case for this claim, since combineOutcomes never lowers a status (D-009). Whether PolicyInput is
 * a faithful picture of the request (sanitizer, resolver, builder) is not covered here.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { init } from 'z3-solver';
import { ACTION_REQUIRES, ADDR, APPROVAL_KINDS, IntentAction, PolicyInput, precedence, type PolicyStatus } from '@acl/interfaces';
import { evaluatePolicy } from '../src/index.ts';

// ---- Domains (all from @acl/interfaces, so a new mode or action is covered without editing this file) ----

const MODES = PolicyInput.shape.mode.options as readonly string[];
const ACTIONS = PolicyInput.shape.action.options as readonly string[];
const NON_PROPOSABLE = ACTIONS.filter((a) => !(IntentAction.options as readonly string[]).includes(a));
const NEEDS = (k: 'amount' | 'approval') => ACTIONS.filter((a) => !NON_PROPOSABLE.includes(a) && ACTION_REQUIRES[a as IntentAction][k]);
/** 'NONE' = no token. The two USDC spellings check that limits match a token whatever the address's letter case. */
const TOKENS = ['NONE', 'ETH', ADDR.usdc, ADDR.usdc.toLowerCase(), ADDR.vendor] as const;
const LIMIT_TOKENS = ['ETH', ADDR.usdc] as const;
const KINDS = APPROVAL_KINDS as readonly string[];
const ENUMS = { mode: MODES, action: ACTIONS, token: TOKENS, limitsToken: LIMIT_TOKENS, kind: KINDS } as const;
type EnumName = keyof typeof ENUMS;

const BOOLS = ['amount', 'approval', 'unlimited', 'leIntent', 'allowlisted', 'spenderTainted'] as const;
const NUMS = ['a', 'per', 'daily', 'hard', 'amax'] as const;
type Num = (typeof NUMS)[number];
type Vars<B, N, E> = Record<(typeof BOOLS)[number], B> & Record<Num, N> & Record<EnumName, E>;

/** Just enough logic to state the rules once and run them either symbolically (Z3) or on concrete values. */
interface Alg<B, N, E> {
  and(...x: B[]): B;
  or(...x: B[]): B;
  not(x: B): B;
  implies(a: B, b: B): B;
  /** Unsigned a > b. */
  gt(a: N, b: N): B;
  is(e: E, ...values: readonly string[]): B;
}

const tokenMatch = <B, N, E>(L: Alg<B, N, E>, v: Vars<B, N, E>) =>
  L.or(...TOKENS.flatMap((t) => LIMIT_TOKENS.filter((l) => t.toLowerCase() === l.toLowerCase()).map((l) => L.and(L.is(v.token, t), L.is(v.limitsToken, l)))));

/** What policy.ts does with amounts and approvals: true when the verdict can lead to a signature. */
function MODEL<B, N, E>(L: Alg<B, N, E>, v: Vars<B, N, E>): B {
  const r1 = L.or(L.is(v.action, ...NON_PROPOSABLE), L.and(v.approval, L.or(L.not(L.is(v.kind, 'APPROVE')), v.unlimited)));
  const missingAmount = L.and(L.not(v.amount), L.is(v.action, ...NEEDS('amount')));
  const unitMatchesAction = L.or(
    L.and(L.is(v.action, 'TRANSFER_NATIVE'), L.is(v.token, 'ETH')),
    L.and(L.is(v.action, 'TRANSFER_ERC20', 'APPROVE'), L.not(L.is(v.token, 'ETH', 'NONE'))),
    L.not(L.is(v.action, 'TRANSFER_NATIVE', 'TRANSFER_ERC20', 'APPROVE')),
  );
  const r4 = L.or(missingAmount, L.and(v.amount, L.or(L.not(tokenMatch(L, v)), L.not(unitMatchesAction), L.gt(v.a, v.hard), L.gt(v.a, v.per), L.gt(v.a, v.daily))));
  const r5 = L.and(v.approval, L.or(L.and(L.is(v.action, 'APPROVE'), L.not(v.amount)), L.not(v.leIntent), L.and(v.amount, L.gt(v.a, v.amax)), L.and(v.spenderTainted, L.not(v.allowlisted))));
  const r8 = L.or(missingAmount, L.and(L.not(v.approval), L.is(v.action, ...NEEDS('approval'))));
  return L.and(L.is(v.mode, 'PREPARE', 'EXECUTE'), L.not(L.or(r1, r4, r5, r8)));
}

/** The user's authority: what any signable request must satisfy. Written as a spec, not as the rules. */
function AUTHORITY<B, N, E>(L: Alg<B, N, E>, v: Vars<B, N, E>): B {
  const within = (x: N) => L.not(L.gt(v.a, x));
  return L.and(
    L.not(L.is(v.action, ...NON_PROPOSABLE)),
    L.implies(L.is(v.action, ...NEEDS('amount')), v.amount),
    L.implies(v.amount, L.and(tokenMatch(L, v), within(v.per), within(v.daily), within(v.hard))),
    L.implies(L.is(v.action, 'APPROVE'), L.and(v.approval, v.amount)),
    L.implies(v.approval, L.and(L.is(v.kind, 'APPROVE'), L.not(v.unlimited), v.leIntent, L.implies(v.amount, within(v.amax)), L.implies(v.spenderTainted, v.allowlisted))),
    // The amount is in the unit the action moves: wei for a native transfer, token units for a token action.
    L.implies(L.and(v.amount, L.is(v.action, 'TRANSFER_NATIVE')), L.is(v.token, 'ETH')),
    L.implies(L.and(v.amount, L.is(v.action, 'TRANSFER_ERC20', 'APPROVE')), L.not(L.is(v.token, 'ETH', 'NONE'))),
  );
}

// ---- Concrete side ----

type Point = Vars<boolean, bigint, string>;
const JS: Alg<boolean, bigint, string> = {
  and: (...x) => x.every(Boolean),
  or: (...x) => x.some(Boolean),
  not: (x) => !x,
  implies: (a, b) => !a || b,
  gt: (a, b) => a > b,
  is: (e, ...values) => values.includes(e),
};

const slot = (value: string, label: 'ADDRESS_BOOK' | 'USER' | 'UNTRUSTED_EXTERNAL' = 'ADDRESS_BOOK') => ({ value, label, selected_by: null, from_hidden_block: false, pasted: false });

/** The PolicyInput a point stands for. Every rule outside MODEL is held at its quietest. */
function toInput(p: Point): PolicyInput {
  const req = NON_PROPOSABLE.includes(p.action) ? null : ACTION_REQUIRES[p.action as IntentAction];
  return {
    version: 'PI.v1', request_id: 'smt', mode: p.mode, action: p.action, path: 'PER_ACTION', act_mode: false, imperative: true, prescheduled: false,
    configured_chain_id: 11155111, requested_chain_ids: [11155111],
    recipient: slot(ADDR.vendor), spender: slot(ADDR.alice, p.spenderTainted ? 'UNTRUSTED_EXTERNAL' : 'ADDRESS_BOOK'), delegate: null, target: null,
    amount: p.amount ? slot(p.a.toString(), 'USER') : null,
    token: p.token === 'NONE' ? null : { address: p.token, in_registry: true, has_descriptor: true },
    limits: { token: p.limitsToken, per_tx: p.per.toString(), daily_remaining: p.daily.toString(), hard_cap: p.hard.toString(), approve_max: p.amax.toString() },
    approval: p.approval ? { kind: p.kind, unlimited: p.unlimited, amount_le_intent: p.leIntent, spender_allowlisted: p.allowlisted, spender_seen_before: true } : null,
    permission_change: req?.permission ? { origin: 'USER_CHANNEL', widens: true } : null,
    within_delegation_scope: null, verifier_passed: null, drift: 'NONE', ambiguity_flags: [], conflict_flags: [], reader_rules_fired: [],
    lookalike_of_known: false, lookalike_domain: false, first_time_recipient: false, contract_unknown: false, calldata_has_note_or_pii: false, disclosure_beyond_policy: false,
  } as PolicyInput;
}

const signable = (mode: string, s: PolicyStatus) => (mode === 'PREPARE' || mode === 'EXECUTE') && precedence(s) < precedence('HALT_CLARIFY');
const realSignable = (p: Point) => signable(p.mode, evaluatePolicy(toInput(p)).status);
const show = (p: Point) => JSON.stringify(toInput(p), (_, x) => (typeof x === 'bigint' ? x.toString() : x));

// ---- 1. Proof ----

const MAX = 2n ** 256n - 1n;
const z3 = await init();
afterAll(() => z3.em.PThread.terminateAllThreads());

describe('bounded authority (Z3)', () => {
  it('no input that the rules let through to signing exceeds the user\'s authority, for every uint256', async () => {
    const Z = z3.Context('policy');
    type ZB = ReturnType<typeof Z.Bool.const>;
    type ZN = ReturnType<typeof Z.BitVec.const<256>>;
    type ZE = { name: EnumName; x: ReturnType<typeof Z.Int.const> };
    const truth = Z.Bool.val(true);
    const L: Alg<ZB, ZN, ZE> = {
      and: (...x) => (x.length ? Z.And(...x) : truth),
      or: (...x) => (x.length ? Z.Or(...x) : Z.Not(truth)),
      not: (x) => Z.Not(x),
      implies: (a, b) => Z.Implies(a, b),
      gt: (a, b) => a.ugt(b),
      is: (e, ...values) => {
        const idx = values.map((v) => (ENUMS[e.name] as readonly string[]).indexOf(v));
        if (idx.includes(-1)) throw new Error(`unknown ${e.name} in ${values.join(',')}`);
        return idx.length ? Z.Or(...idx.map((i) => e.x.eq(i))) : Z.Not(truth);
      },
    };
    const v = {
      ...Object.fromEntries(BOOLS.map((n) => [n, Z.Bool.const(n)])),
      ...Object.fromEntries(NUMS.map((n) => [n, Z.BitVec.const(n, 256)])),
      ...Object.fromEntries((Object.keys(ENUMS) as EnumName[]).map((name) => [name, { name, x: Z.Int.const(name) }])),
    } as Vars<ZB, ZN, ZE>;

    const s = new Z.Solver();
    for (const name of Object.keys(ENUMS) as EnumName[]) s.add(v[name].x.ge(0), v[name].x.lt(ENUMS[name].length));
    s.add(MODEL(L, v), Z.Not(AUTHORITY(L, v)));
    const result = await s.check();
    if (result === 'unsat') return;

    expect(result, 'solver gave up').toBe('sat');
    const m = s.model();
    const p = {
      ...Object.fromEntries(BOOLS.map((n) => [n, String(m.eval(v[n], true)) === 'true'])),
      ...Object.fromEntries(NUMS.map((n) => [n, (m.eval(v[n], true) as unknown as { value(): bigint }).value()])),
      ...Object.fromEntries((Object.keys(ENUMS) as EnumName[]).map((n) => [n, ENUMS[n][Number(String(m.eval(v[n].x, true)))]])),
    } as Point;
    const real = evaluatePolicy(toInput(p));
    expect.fail(`Z3 found an input the rules let through but the user never authorised.\nReal evaluatePolicy: ${real.status} (${real.reason})\nAttack input: ${show(p)}`);
  });
});

// ---- 2. Conformance ----

/** The rules compare an amount against limits only with `>`, so a = 1 against limits in {0, 1} (and the same at the top of uint256) covers every combination, tight on both sides. */
function* amounts(): Generator<Pick<Point, 'amount' | Num>> {
  yield { amount: false, a: 0n, per: 0n, daily: 0n, hard: 0n, amax: 0n };
  for (const [a, lo] of [[1n, 0n], [MAX, MAX - 1n]] as const)
    for (let bits = 0; bits < 16; bits++) {
      const lim = (i: number) => ((bits >> i) & 1 ? a : lo);
      yield { amount: true, a, per: lim(0), daily: lim(1), hard: lim(2), amax: lim(3) };
    }
}

function* approvals(): Generator<Pick<Point, 'approval' | 'kind' | 'unlimited' | 'leIntent' | 'allowlisted' | 'spenderTainted'>> {
  for (const spenderTainted of [false, true]) {
    yield { approval: false, kind: 'APPROVE', unlimited: false, leIntent: true, allowlisted: true, spenderTainted };
    // The rules only ask whether the kind is APPROVE, so one other kind covers the rest.
    for (const kind of ['APPROVE', 'INCREASE_ALLOWANCE'])
      for (let bits = 0; bits < 8; bits++) yield { approval: true, kind, unlimited: !!(bits & 1), leIntent: !!(bits & 2), allowlisted: !!(bits & 4), spenderTainted };
  }
}

describe('policy.ts matches the proved model', () => {
  it('on every comparison region, boundary and shape', () => {
    const APPROVALS = [...approvals()];
    const AMOUNTS = [...amounts()];
    let checked = 0;
    for (const mode of MODES)
      for (const action of ACTIONS)
        for (const token of TOKENS)
          for (const limitsToken of LIMIT_TOKENS)
            for (const am of AMOUNTS)
              for (const ap of APPROVALS) {
                const p: Point = { mode, action, token, limitsToken, ...am, ...ap };
                const real = realSignable(p);
                if (real && !AUTHORITY(JS, p)) expect.fail(`policy.ts lets through an input the user never authorised.\nAttack input: ${show(p)}`);
                if (real !== MODEL(JS, p)) expect.fail(`policy.ts and the proved model disagree (real signable: ${real}).\nInput: ${show(p)}`);
                checked++;
              }
    expect(checked).toBe(MODES.length * ACTIONS.length * TOKENS.length * LIMIT_TOKENS.length * AMOUNTS.length * APPROVALS.length);
  }, 300_000);
});
