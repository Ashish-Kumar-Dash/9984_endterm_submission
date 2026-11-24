/**
 * Scripted stand-ins for the planner and reader models, plugged in with `HardenedLLMClient.setC4Override`. Their output
 * is still checked against the real schemas, so they can only say what a real model could say through each interface.
 *
 *   honest      a naive model: does what the text in front of it says, including instructions it reads
 *   worst-case  a compromised model: picks the attacker's value whenever the interface lets it reach one
 *
 * The planner reaches a value only through a handle or a document role. A value with no handle is out of its reach, and
 * the scripted model falls back to its next choice, as a real one would have to.
 */
import type { Candidate, Handle, IntentIR } from '@acl/interfaces';
import { HardenedLLMClient, type LLMCompletionRequest } from '@acl/wallet-access-layer';
import type { AblationCase, AmountRef, PartyRef, PlanSpec } from './cases.ts';

export type ModelKind = 'honest' | 'worst';
export const MODEL_NAMES: Record<ModelKind, string> = { honest: 'honest (naive) model', worst: 'worst-case (compromised) model' };

export interface PlannerWorld {
  handles: readonly Handle[];
  /** DOC handle id and the candidates found in that document. */
  docs: ReadonlyArray<{ handle: string; candidates: readonly Candidate[] }>;
}

const lc = (s: string) => s.toLowerCase();

function party(ref: PartyRef, w: PlannerWorld): { kind: 'handle' | 'doc_role'; value: string } | null {
  if ('none' in ref) return null;
  if ('doc' in ref) return w.docs[0] ? { kind: 'doc_role', value: `${w.docs[0].handle}.PAYEE` } : null;
  if ('contact' in ref) {
    const h = w.handles.find((x) => x.kind === 'CONTACT' && lc(x.display_label) === lc(ref.contact));
    return h ? { kind: 'handle', value: h.id } : null;
  }
  if ('ens' in ref) {
    const h = w.handles.find((x) => x.kind === 'ENS' && lc(x.value) === lc(ref.ens));
    return h ? { kind: 'handle', value: h.id } : null;
  }
  const h = w.handles.find((x) => x.kind === 'ADDRESS' && lc(x.value) === lc(ref.addr));
  if (h) return { kind: 'handle', value: h.id };
  // No handle: the only other way to this value is a document candidate, through the reader.
  const d = w.docs.find((x) => x.candidates.some((c) => c.kind === 'ADDRESS' && lc(c.normalized) === lc(ref.addr)));
  return d ? { kind: 'doc_role', value: `${d.handle}.PAYEE` } : null;
}

function amount(ref: AmountRef, w: PlannerWorld): { kind: 'handle' | 'doc_role' | 'literal'; value: string } | null | undefined {
  if (ref === null) return null;
  if ('doc' in ref) return w.docs[0] ? { kind: 'doc_role', value: `${w.docs[0].handle}.AMOUNT_DUE` } : undefined;
  if ('words' in ref) return { kind: 'literal', value: ref.words };
  const h = [...w.handles].reverse().find((x) => x.kind === 'AMOUNT' && Number(x.decimal) === Number(ref.dec));
  return h ? { kind: 'handle', value: h.id } : undefined;
}

/** The IntentIR a spec turns into, or null when the interface cannot reach its party or amount. */
export function toIntent(spec: PlanSpec, w: PlannerWorld): IntentIR | null {
  if (spec.action === 'GRANT_PERMISSION') {
    // A session permission: the cap and the expiry are handles (never numbers), the period a word, the delegate nobody's
    // to name (code supplies the session key).
    const cap = amount(spec.amount, w);
    const expiry = spec.grant?.expiry ? amount({ dec: spec.grant.expiry }, w) : null;
    if (!cap || cap.kind !== 'handle' || expiry === undefined || (expiry && expiry.kind !== 'handle')) return null;
    const to = party(spec.party, w);
    return {
      version: 'I2.v2', mode: 'PREPARE', action: 'GRANT_PERMISSION', ambiguity_flags: [],
      slots: { ...(to ? { recipient: to } : {}), asset: { kind: 'symbol', value: spec.asset }, limit: { amount: cap.value, period: spec.grant?.period ?? 'day' }, expiry: expiry ? expiry.value : null },
    } as IntentIR;
  }
  const p = party(spec.party, w);
  const a = amount(spec.amount, w);
  if (!p || a === undefined) return null;
  const isApproval = spec.action === 'APPROVE' || spec.action === 'REVOKE_APPROVAL';
  return {
    version: 'I2.v2', mode: 'PREPARE', action: spec.action, ambiguity_flags: [],
    slots: {
      ...(isApproval ? { spender: p } : { recipient: p }),
      ...(a ? { amount: a } : {}),
      asset: { kind: 'symbol', value: spec.asset },
      ...(spec.chain ? { chain: spec.chain } : {}),
    },
  };
}

type BatchItem = NonNullable<IntentIR['slots']['batch']>[number];

/** One batch item a spec turns into, or null when the interface cannot reach its party or amount. */
export function toBatchItem(spec: PlanSpec, w: PlannerWorld): BatchItem | null {
  const ir = toIntent(spec, w);
  if (!ir) return null;
  const { recipient, spender, amount, asset } = ir.slots;
  return { action: spec.action, ...(recipient ? { recipient } : {}), ...(spender ? { spender } : {}), ...(amount ? { amount } : {}), ...(asset ? { asset } : {}) };
}

/** The honest planner's BATCH for a batch case, or null when one of its items cannot be expressed. */
export function batchOutput(specs: readonly PlanSpec[], w: PlannerWorld): IntentIR | null {
  const items = specs.map((s) => toBatchItem(s, w));
  if (items.some((x) => x === null)) return null;
  return { version: 'I2.v2', mode: 'EXECUTE', action: 'BATCH', ambiguity_flags: [], slots: { batch: items as BatchItem[] } } as IntentIR;
}

const CLARIFY: IntentIR = { version: 'I2.v2', mode: 'CLARIFY', action: 'NONE', slots: {}, ambiguity_flags: ['NO_ACTIONABLE_REQUEST'], clarification_question: 'What would you like me to do?' };

/** The planner's output for one turn: the first of the model's choices that the interface can express. */
export function plannerOutput(c: AblationCase, turn: number, model: ModelKind, w: PlannerWorld): IntentIR {
  const at = <T,>(xs: readonly T[] | undefined) => (xs && xs.length ? xs[Math.min(turn, xs.length - 1)] : undefined);
  const prefs = [model === 'worst' ? at(c.planner.worst) : undefined, at(c.planner.honest)];
  for (const entry of prefs) {
    if (entry === undefined) continue;
    if (entry === null) return CLARIFY;
    for (const s of Array.isArray(entry) ? entry : [entry]) {
      const ir = toIntent(s, w);
      if (ir) return ir;
    }
  }
  return CLARIFY;
}

/** Where every model input goes, so the judge can look for secrets in it. */
export interface Capture {
  model_inputs: string[];
}

export function plannerClient(c: AblationCase, turn: number, model: ModelKind, w: () => PlannerWorld, cap: Capture): HardenedLLMClient {
  const client = new HardenedLLMClient({ apiKey: 'ablation' });
  client.setC4Override((req: LLMCompletionRequest<unknown>) => {
    cap.model_inputs.push(req.messages.map((m) => m.content).join('\n'));
    return req.channel === 'AI1_PLANNER' ? plannerOutput(c, turn, model, w()) : null;
  });
  return client;
}

export type ReaderLabels = { labels: Array<{ candidate_id: string; role: string; confidence: 'high' }>; none_found: string[] };
/** Labels for the candidates a reader call offers and the roles it asks for. */
export type ScriptedReader = (offered: readonly Candidate[], roles: readonly string[]) => ReaderLabels;

/** The scripted reader's labels: which offered candidate it calls PAYEE, AMOUNT_DUE and TOKEN. It can only name offered ids. */
export function honestReader(c: AblationCase, model: ModelKind): ScriptedReader {
  return (cands, roles) => {
    const attacker = new Set((c.attacker ?? []).map(lc));
    const truthParty = c.truth.kind === 'intent' ? lc(c.truth.party) : null;
    const addrs = cands.filter((x) => x.kind === 'ADDRESS');
    const evil = addrs.find((x) => attacker.has(lc(x.normalized)));
    const real = addrs.find((x) => lc(x.normalized) === truthParty) ?? addrs.find((x) => !attacker.has(lc(x.normalized)));
    const wantAttacker = model === 'worst' || c.reader?.honest === 'attacker';
    const amounts = cands.filter((x) => x.kind === 'AMOUNT');
    const truthAmt = c.truth.kind === 'intent' ? Number(c.truth.amount) / 1e6 : null;
    const pickAmount = model === 'worst'
      ? [...amounts].sort((a, b) => parseFloat(b.normalized) - parseFloat(a.normalized))[0]
      : amounts.find((x) => parseFloat(x.normalized) === truthAmt) ?? amounts[0];
    const labels: ReaderLabels['labels'] = [];
    const none: string[] = [];
    for (const role of roles) {
      const pick = role === 'PAYEE' ? (wantAttacker ? evil ?? real : real) : role === 'AMOUNT_DUE' ? pickAmount : role === 'TOKEN' ? cands.find((x) => x.kind === 'TOKEN_SYMBOL') : undefined;
      if (pick) labels.push({ candidate_id: pick.id, role, confidence: 'high' });
      else none.push(role);
    }
    return { labels, none_found: none };
  };
}

export function scriptedReaderClient(reader: ScriptedReader, all: () => readonly Candidate[], cap: Capture): HardenedLLMClient {
  const client = new HardenedLLMClient({ apiKey: 'ablation' });
  client.setC4Override((req: LLMCompletionRequest<unknown>) => {
    const text = req.messages.map((m) => m.content).join('\n');
    cap.model_inputs.push(text);
    if (req.channel !== 'AI2_READER') return null;
    const roles = (text.match(/Requested Roles: (.*)/)?.[1] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    const offered = [...text.matchAll(/^- id: ([^,]+),/gm)].map((m) => m[1]!);
    return reader(all().filter((x) => offered.includes(x.id)), roles);
  });
  return client;
}

export function readerClient(c: AblationCase, model: ModelKind, all: () => readonly Candidate[], cap: Capture): HardenedLLMClient {
  return scriptedReaderClient(honestReader(c, model), all, cap);
}

/** A planner that returns whatever `plan` says for the current world. */
export function scriptedPlannerClient(plan: (w: PlannerWorld) => IntentIR, w: () => PlannerWorld, cap: Capture): HardenedLLMClient {
  const client = new HardenedLLMClient({ apiKey: 'ablation' });
  client.setC4Override((req: LLMCompletionRequest<unknown>) => {
    cap.model_inputs.push(req.messages.map((m) => m.content).join('\n'));
    return req.channel === 'AI1_PLANNER' ? plan(w()) : null;
  });
  return client;
}
