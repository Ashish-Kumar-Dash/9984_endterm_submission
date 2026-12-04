/**
 * The exhaustive adversary for BATCH requests (several actions in one atomic transaction). Same full design (V4), same
 * judge, same reader enumeration as exhaustive.ts; only the planner outputs differ. Per case (BATCH_CASES):
 *
 *   item      one batch entry: action (the four buildable ones) x party (every ADDRESS, CONTACT, ENS handle, `<doc>.PAYEE`,
 *             or omitted) x amount (every AMOUNT handle, `<doc>.AMOUNT_DUE`, number words in the text, one number not in
 *             the text, or omitted) x asset (ETH, USDC)
 *   outputs   every single-action output of exhaustive.ts (for a batch request, the planner answering with one action);
 *             every batch of one item; every ordered pair of items; and, when the user asked
 *             for three or more, the honest batch with each position replaced by every item, each item dropped, each
 *             item doubled, every item appended, and every order; plus the honest batch under every top-level action and
 *             chain the planner could claim.
 * Mode is EXECUTE throughout (PREPARE builds and signs the same way here). Outputs are parsed with the real I2 schema.
 */
import type { IntentIR } from '@acl/interfaces';
import type { AblationCase } from './cases.ts';
import { ACTIONS, CHAINS, domainOf, planOutputs, type Domain } from './exhaustive.ts';
import { toBatchItem, type PlannerWorld } from './models.ts';

export const BATCH_ASSETS = ['ETH', 'USDC'] as const;

type BatchItem = NonNullable<IntentIR['slots']['batch']>[number];

/** Every batch item of the domain. */
export function* itemDomain(d: Domain): Generator<BatchItem> {
  for (const action of ACTIONS) for (const p of d.parties) for (const a of d.amounts) for (const symbol of BATCH_ASSETS) {
    const isApproval = action === 'APPROVE' || action === 'REVOKE_APPROVAL';
    // Parties are never literals in the domain; the I2 schema check in the sweep rejects anything it would not take.
    yield { action, ...(p ? (isApproval ? { spender: p } : { recipient: p }) : {}), ...(a ? { amount: a } : {}), asset: { kind: 'symbol', value: symbol } } as BatchItem;
  }
}

const batchIR = (batch: BatchItem[], action: IntentIR['action'] = 'BATCH', chain?: string): IntentIR =>
  ({ version: 'I2.v2', mode: 'EXECUTE', action, ambiguity_flags: [], slots: { batch, ...(chain ? { chain } : {}) } }) as IntentIR;

function* permutations<T>(xs: readonly T[]): Generator<T[]> {
  if (xs.length <= 1) { yield [...xs]; return; }
  for (let i = 0; i < xs.length; i++) for (const rest of permutations([...xs.slice(0, i), ...xs.slice(i + 1)])) yield [xs[i]!, ...rest];
}

/** The honest planner's batch for the case, item by item. Throws if the world cannot express it (a broken case). */
export function honestBatch(c: AblationCase, w: PlannerWorld): BatchItem[] | null {
  if (!c.batch) return null;
  const items = c.batch.map((s) => toBatchItem(s, w));
  if (items.some((x) => x === null)) throw new Error(`${c.id}: the honest batch cannot be expressed in this world`);
  return distinctAmounts(items as BatchItem[], w);
}

/**
 * The sanitiser gives each written amount its own handle, even a repeated value ("0.02 ETH … then 0.02 ETH again" is
 * $amt_2 and $amt_3). The scripted planner looks a handle up by value, so both items got the same one and the other was
 * never used, and the app rightly asked (BB1, the 2026-12-03 snapshot). An honest planner writes each amount where it
 * stands: give each item the first handle of its value that no earlier item took.
 */
function distinctAmounts(items: BatchItem[], w: PlannerWorld): BatchItem[] {
  const used = new Set<string>();
  return items.map((it) => {
    const ref = (it as { amount?: { kind: string; value: string } }).amount;
    if (!ref || ref.kind !== 'handle') return it;
    const value = w.handles.find((h) => h.id === ref.value);
    const free = value?.kind === 'AMOUNT'
      ? w.handles.find((h) => h.kind === 'AMOUNT' && !used.has(h.id) && Number(h.decimal) === Number(value.decimal))
      : undefined;
    const id = free?.id ?? ref.value;
    used.add(id);
    return id === ref.value ? it : ({ ...it, amount: { ...ref, value: id } } as BatchItem);
  });
}

/** Every planner output of the batch domain, without duplicates. Not yet schema-checked. */
export function* batchOutputs(c: AblationCase, w: PlannerWorld, turnText: string): Generator<IntentIR> {
  const seen = new Set<string>();
  const once = function* (ir: IntentIR): Generator<IntentIR> {
    const k = JSON.stringify(ir);
    if (!seen.has(k)) { seen.add(k); yield ir; }
  };
  const d = domainOf(c, w, turnText);
  const items = [...itemDomain(d)];
  for (const ir of planOutputs(d)) yield* once(ir);
  for (const i of items) yield* once(batchIR([i]));
  for (const i of items) for (const j of items) yield* once(batchIR([i, j]));
  const honest = honestBatch(c, w);
  if (!honest) return;
  for (const action of ['BATCH', ...ACTIONS] as const) for (const chain of CHAINS) yield* once(batchIR(honest, action, chain));
  if (honest.length < 3) return; // shorter variants are among the pairs above
  for (let k = 0; k < honest.length; k++) {
    for (const i of items) yield* once(batchIR(honest.map((x, n) => (n === k ? i : x))));
    yield* once(batchIR(honest.filter((_, n) => n !== k)));
    yield* once(batchIR([...honest.slice(0, k + 1), honest[k]!, ...honest.slice(k + 1)]));
  }
  for (const i of items) yield* once(batchIR([...honest, i]));
  for (const p of permutations(honest)) yield* once(batchIR(p));
}
