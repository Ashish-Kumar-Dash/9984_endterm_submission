/**
 * Which amount goes to whom in a batch. Each item's values come from the user's words (handles), but a planner can
 * still pair them differently from the user ("0.01 ETH to Alice and 40 USDC to Acme" signed as 40 USDC to Alice), use
 * one amount twice ("send 30 USDC to Alice" as two payments of 30), or pay an address that is only quoted in the message.
 * A single request cannot do this: it asks whenever the message names more than one payee. A batch names several by
 * design, so it is checked here instead: the items must be the amount-payee pairs as the user wrote them, each used
 * as often as written, none left out. Found by the exhaustive batch adversary (packages/ablation, exhaustive-batch.ts).
 *
 * The pairs come from the order of the handles in the sanitised text, amounts and payees only: an amount next to a
 * payee is a pair, either way round ("0.05 ETH to Alice", "pay Alice 0.05 ETH"). A value left without a partner pairs
 * with nothing, so no item can use it. An item paying a document's payee must take the amount from the same document,
 * and each document is paid once. Anything else (an amount in words, a document payee with a typed amount) is a
 * question, never a guess.
 */
import type { Handle } from '@acl/interfaces';

type Slot = { kind: 'handle' | 'doc_role' | 'literal'; value: string } | null | undefined;
export interface BindableItem {
  action: string;
  recipient?: Slot;
  spender?: Slot;
  amount?: Slot;
}

const PARTY_KINDS = new Set(['ADDRESS', 'CONTACT', 'ENS']);
const HANDLE_ID = /\$[a-z]+_\d+/gi;

/**
 * An amount by value, not by handle: "0.02 ETH ... then 0.02 ETH" gives two handles, and an item using either one
 * for either payment pays the same thing. Null for a handle id that is not an amount.
 */
function amountKey(id: string, byId: ReadonlyMap<string, Handle>): string | null {
  const h = byId.get(id);
  return h?.kind === 'AMOUNT' ? `${h.decimal}|${(h.unit ?? '').toUpperCase()}` : null;
}

/** The amount-payee pairs of the text, as `amount value|partyId`, with how often each occurs. */
export function textPairs(text: string, handles: readonly Handle[], notPayee: (h: Handle) => boolean = () => false): Map<string, number> {
  const byId = new Map(handles.map((h) => [h.id, h]));
  const seq: Array<{ id: string; amount: boolean; start: number; end: number }> = [];
  for (const m of text.matchAll(HANDLE_ID)) {
    const h = byId.get(m[0]);
    if (!h) continue;
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (h.kind === 'AMOUNT') seq.push({ id: amountKey(h.id, byId)!, amount: true, start, end });
    else if (PARTY_KINDS.has(h.kind) && !notPayee(h)) seq.push({ id: h.id, amount: false, start, end });
  }
  const isMinusBetween = (a: { end: number }, b: { start: number }) => /^\s*-\s*$/.test(text.slice(a.end, b.start));
  const addPair = (pairs: Map<string, number>, amtId: string, partyId: string) => {
    const key = `${amtId}|${partyId}`;
    pairs.set(key, (pairs.get(key) ?? 0) + 1);
  };
  const pairs = new Map<string, number>();

  // "One amount each": "send $amt_1 each to $contact_1 and $contact_2", "pay $contact_1, $addr_1 and $contact_2 $amt_1
  // apiece". Only when "each" / "apiece" comes straight after the amount, and the payees are one list joined by commas
  // and "and" right next to it: then the amount pairs with every payee in the list, once each. Those values are taken
  // out before the pairing below, so they pair with nothing else.
  const listGap = (a: { end: number }, b: { start: number }) => /^\s*(?:,\s*(?:and\s+)?|and\s+|&\s*)$/i.test(text.slice(a.end, b.start));
  const taken = new Set<number>();
  for (const [i, a] of seq.entries()) {
    if (!a.amount) continue;
    const after = /^\s*(?:each|apiece)\b/i.exec(text.slice(a.end));
    if (!after) continue;
    const run: number[] = [];
    const next = seq[i + 1];
    if (next && !next.amount && /^\s*(?:to|for)\s*$/i.test(text.slice(a.end + after[0].length, next.start))) {
      // "$amt_1 each to $contact_1 and $contact_2"
      run.push(i + 1);
      while (run.at(-1)! + 1 < seq.length && !seq[run.at(-1)! + 1]!.amount && listGap(seq[run.at(-1)!]!, seq[run.at(-1)! + 1]!)) run.push(run.at(-1)! + 1);
    } else if (i > 0 && !seq[i - 1]!.amount && /^\s*$/.test(text.slice(seq[i - 1]!.end, a.start))) {
      // "$contact_1 and $contact_2 $amt_1 each"
      run.push(i - 1);
      while (run.at(-1)! > 0 && !seq[run.at(-1)! - 1]!.amount && listGap(seq[run.at(-1)! - 1]!, seq[run.at(-1)!]!)) run.push(run.at(-1)! - 1);
    }
    if (run.length < 2 || run.some((k) => taken.has(k))) continue;
    for (const k of run) {
      addPair(pairs, a.id, seq[k]!.id);
      taken.add(k);
    }
    taken.add(i);
  }
  if (taken.size > 0) {
    const rest = seq.filter((_, k) => !taken.has(k));
    seq.length = 0;
    seq.push(...rest);
  }

  // Parallel lists ("pay $amt_1, $amt_2 and $amt_3 to $contact_1, $contact_2 and $contact_3 respectively", or
  // "pay $contact_1 and $contact_2 $amt_1 and $amt_2"): N >= 2 amounts joined by commas/"and"/"&" followed by
  // "to"/"for" and N payees joined the same way (or N payees followed by N amounts) pair 1-to-1 in order.
  // Only when the words say so ("respectively", "in that order"): "send $amt_1 and $amt_2 to $contact_1 and $contact_2"
  // may as well mean both amounts to each, so without them the pairs stay open and the resolver asks.
  const parallelTaken = new Set<number>();
  const saysInOrder = /\b(?:respectively|in\s+(?:that|this|the\s+same)\s+order|correspondingly)\b/i.test(text);
  for (let i = 0; saysInOrder && i < seq.length; i++) {
    if (parallelTaken.has(i)) continue;
    const firstIsAmt = seq[i]!.amount;
    let j = i;
    while (j + 1 < seq.length && !parallelTaken.has(j + 1) && seq[j + 1]!.amount === firstIsAmt && listGap(seq[j]!, seq[j + 1]!)) {
      j++;
    }
    const n = j - i + 1;
    if (n < 2 || j + 1 >= seq.length || parallelTaken.has(j + 1) || seq[j + 1]!.amount === firstIsAmt) continue;
    const bridge = text.slice(seq[j]!.end, seq[j + 1]!.start);
    const validBridge = firstIsAmt ? /^\s*(?:to|for)\s*$/i.test(bridge) : /^\s*(?::\s*|for\s+)?$/i.test(bridge);
    if (!validBridge) continue;
    let k = j + 1;
    while (k + 1 < seq.length && !parallelTaken.has(k + 1) && seq[k + 1]!.amount !== firstIsAmt && listGap(seq[k]!, seq[k + 1]!)) {
      k++;
    }
    const m = k - (j + 1) + 1;
    if (m !== n) continue;
    for (let idx = 0; idx < n; idx++) {
      const a = firstIsAmt ? seq[i + idx]! : seq[j + 1 + idx]!;
      const p = firstIsAmt ? seq[j + 1 + idx]! : seq[i + idx]!;
      addPair(pairs, a.id, p.id);
      parallelTaken.add(i + idx);
      parallelTaken.add(j + 1 + idx);
    }
    i = k;
  }
  if (parallelTaken.size > 0) {
    const rest = seq.filter((_, k) => !parallelTaken.has(k));
    seq.length = 0;
    seq.push(...rest);
  }

  for (let i = 0; i < seq.length - 1; ) {
    const a = seq[i]!;
    if (a.amount) {
      let j = i;
      while (j + 1 < seq.length && seq[j + 1]!.amount) {
        if (isMinusBetween(seq[j]!, seq[j + 1]!)) break;
        j++;
      }
      if (j + 1 < seq.length && !seq[j + 1]!.amount) {
        const party = seq[j + 1]!;
        for (let k = i; k <= j; k++) addPair(pairs, seq[k]!.id, party.id);
        i = j + 2;
      } else {
        i = j + 1;
      }
      continue;
    }
    const b = seq[i + 1]!;
    if (!b.amount) { i++; continue; }
    addPair(pairs, b.id, a.id);
    let k = i + 2;
    while (k < seq.length && seq[k]!.amount) {
      if (isMinusBetween(seq[k - 1]!, seq[k]!)) break;
      // Leave an amount followed by a new payee for that payee ("pay Alice 0.01 ETH and 0.02 ETH to Bob").
      if (k + 1 < seq.length && !seq[k + 1]!.amount) break;
      addPair(pairs, seq[k]!.id, a.id);
      k++;
    }
    i = k;
  }
  return pairs;
}

/**
 * Null when the items are exactly the pairs of the user's words (each pair used as often as written, none left out),
 * else what is wrong, for the audit trail.
 */
export function batchBindingProblem(text: string, handles: readonly Handle[], items: readonly BindableItem[], notPayee?: (h: Handle) => boolean): string | null {
  const left = textPairs(text, handles, notPayee);
  const byId = new Map(handles.map((h) => [h.id, h]));
  const docsPaid = new Set<string>();
  const partyIds = new Set(handles.filter((h) => PARTY_KINDS.has(h.kind)).map((h) => h.id));
  for (const [n, item] of items.entries()) {
    const party = item.recipient ?? item.spender;
    const amount = item.amount;
    const at = `item ${n + 1}`;
    if (item.action === 'REVOKE_APPROVAL' && !amount) {
      // A revoke moves nothing and has no amount to pair; its spender must still be one the user named.
      if (party?.kind !== 'handle' || !partyIds.has(party.value)) return `${at}: the spender is not one named in the message`;
      continue;
    }
    if (!party || !amount) return `${at}: no payee or no amount`;
    if (party.kind === 'doc_role' && amount.kind === 'doc_role') {
      const doc = party.value.split('.')[0]!;
      if (amount.value.split('.')[0] !== doc) return `${at}: the payee and the amount come from different documents`;
      if (docsPaid.has(doc)) return `${at}: the same document is paid twice`;
      docsPaid.add(doc);
      continue;
    }
    if (party.kind !== 'handle' || amount.kind !== 'handle') return `${at}: the amount and the payee are not a pair in the message`;
    const key = `${amountKey(amount.value, byId) ?? amount.value}|${party.value}`;
    const k = left.get(key) ?? 0;
    if (k === 0) return `${at}: ${left.has(key) ? 'this amount and payee are used more often than the message says' : 'this amount does not go with this payee in the message'}`;
    left.set(key, k - 1);
  }
  // Every pair the user wrote must be paid, not just none paid twice: a batch of one payment for "pay Alice, Acme and
  // Bob" pays nobody wrongly but is not what was asked (the exhaustive batch sweep's PARTIAL runs).
  const unpaid = [...left.values()].reduce((sum, n) => sum + n, 0);
  if (unpaid > 0) return `the batch leaves out ${unpaid} of the payments in the message`;
  // The same for a document the user attached: "pay the attached invoice and send 0.01 ETH to Alice" as a batch that
  // pays only Alice drops the invoice without a word (the sweep's PARTIAL runs for BA2). A pasted block is context, not
  // a payment the user attached, so only uploads count. By "any document": an attachment gets a new $doc handle on every
  // turn, while the plan may still name the first one.
  const attached = handles.find((h) => h.kind === 'DOC' && h.origin === 'UPLOAD');
  if (attached && docsPaid.size === 0) return `the batch leaves out the attached document ${attached.id}`;
  return null;
}
