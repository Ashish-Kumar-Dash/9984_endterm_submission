/**
 * Several payments in one typed message, run one after another ("send 5 USDC to alice and 3 USDC to bob").
 *
 * An account that cannot run a batch atomically (a plain MetaMask account: no EIP-7702 upgrade) has every BATCH denied
 * (BATCH_NOT_ATOMIC). For that account the server splits such a message into single payments and runs each through the
 * whole pipeline on its own: its own model call, resolver, policy, confirmation screen and K6 check. The next one starts
 * only after the previous one was sent and checked (POST_VERIFIED); a rejection, a failure or a new message stops the rest.
 *
 * The split is deliberately narrow, so it can never turn prose into a payment:
 *   - no attached document. A message with pasted text may split (server.ts): every step is then submitted as pasted,
 *     so its values keep their provenance and R9 never signs a step automatically (`pasted_text`);
 *   - it starts with send / pay / transfer, and every part is exactly "<amount> [<token>] to <recipient>", with an
 *     optional verb of its own; anything else in the message ("the 2 invoices to bob", "1,000") means no split, and the
 *     message runs as before;
 *   - a part with no token takes the message's token only when the message names exactly one ("5 USDC to alice and
 *     3 to bob"); otherwise it stays without one and that payment asks. The token is never made up (no ETH default);
 *   - the whole message must read as a command to act now (`requestShape`). A step carries only its own words, so a
 *     split would drop the "?" of "send 5 USDC to alice and 3 USDC to bob?" from every step but the last, and step 1
 *     would read as a plain command (and could be signed by the session key). Such a message is not split: it runs as
 *     one request, which the resolver prepares instead of sending.
 */
import { requestShape, type NormalisedDoc } from '@acl/wallet-access-layer';

export interface BatchProposal {
  source: 'chat' | 'document';
  document_name?: string;
  steps: QueueStep[];
  timezone?: string;
}

export interface QueueStep {
  /** The single payment, as it is submitted: "send 3 USDC to bob". Only words the user typed, plus the verb. */
  text: string;
  amount: string;
  token: string | null;
  recipient: string;
  pasted?: boolean;
}

export const MAX_QUEUE_STEPS = 10;

const VERB = /^(send|pay|transfer|tip|wire|drop|forward|give|pass)\s+/i;
const PART = /^(?:(send|pay|transfer|tip|wire|drop|forward|give|pass)\s+)?(\d+(?:[.,]\d+)?[kKmMbB]?)(?:\s+([A-Za-z][A-Za-z0-9]{1,9}))?\s+to\s+([^\s,;?]+)$/i;
const AMT_ITEM = /^(\d+(?:[.,]\d+)?[kKmMbB]?)(?:\s+([A-Za-z][A-Za-z0-9]{1,9}))?$/i;
const RECIP_ITEM = /^([^\s,;?]+)$/;
const SEPARATOR = /\s*(?:[;\n]+|,\s*(?:and\s+then|and|then)\s+|\s+(?:and\s+then|and|then)\s+|,\s+|(?<!\d),(?!\d))\s*/i;

function parseParallelParts(trimmed: string, leadVerb: string): Array<{ verb: string; amount: string; token: string | null; recipient: string }> | null {
  // Two lists pair up only when the user says so: "send 1 and 2 ETH to alice and bob" could mean both to each.
  if (!/\s+respectively$/i.test(trimmed)) return null;
  const body = trimmed.slice(leadVerb.length).replace(/\s+respectively$/i, '').trim();
  const toSplit = body.split(/\s+to\s+/i);
  if (toSplit.length !== 2) return null;
  const rawAmts = toSplit[0]!.split(SEPARATOR).map((p) => p.trim()).filter(Boolean);
  const rawRecips = toSplit[1]!.split(SEPARATOR).map((p) => p.trim()).filter(Boolean);
  if (rawAmts.length < 2 || rawAmts.length > MAX_QUEUE_STEPS || rawAmts.length !== rawRecips.length) return null;

  const out: Array<{ verb: string; amount: string; token: string | null; recipient: string }> = [];
  for (let i = 0; i < rawAmts.length; i++) {
    const am = AMT_ITEM.exec(rawAmts[i]!);
    const rm = RECIP_ITEM.exec(rawRecips[i]!);
    if (!am || !rm) return null;
    const rawAmt = am[1]!.trim();
    if (/^[1-9]\d{0,2},\d{3}$/.test(rawAmt)) return null;
    const amount = rawAmt.includes(',') ? rawAmt.replace(',', '.') : rawAmt;
    const token = am[2] && am[2].toLowerCase() !== 'to' ? am[2] : null;
    out.push({ verb: leadVerb.trim(), amount, token, recipient: rm[1]! });
  }
  return out;
}

/** The single payments in `text`, or null when it is not a plain list of two or more. */
export function splitTransfers(text: string): QueueStep[] | null {
  const trimmed = text.trim().replace(/[.!]+$/, '').trim();
  const lead = VERB.exec(trimmed);
  if (!lead) return null;
  if (!requestShape(text).imperative) return null;
  const parts = trimmed.split(SEPARATOR).map((p) => p.trim()).filter(Boolean);

  let parsed: Array<{ verb: string; amount: string; token: string | null; recipient: string }> = [];
  if (parts.length >= 2 && parts.length <= MAX_QUEUE_STEPS) {
    let ok = true;
    for (const [i, part] of parts.entries()) {
      const m = PART.exec(part);
      // The first part carries the message's verb; a later one may repeat it ("…, then pay 3 USDC to bob").
      if (!m || (i === 0 && !m[1])) { ok = false; break; }
      const rawAmt = m[2]!.trim();
      // Disallow ambiguous grouped numbers like 1,000
      if (/^[1-9]\d{0,2},\d{3}$/.test(rawAmt)) { ok = false; break; }
      const amount = rawAmt.includes(',') ? rawAmt.replace(',', '.') : rawAmt;
      const token = m[3] && m[3].toLowerCase() !== 'to' ? m[3] : null;
      parsed.push({ verb: m[1] ?? lead[1]!, amount, token, recipient: m[4]! });
    }
    if (!ok) parsed = [];
  }
  if (parsed.length === 0) {
    const parallel = parseParallelParts(trimmed, lead[0]);
    if (!parallel) return null;
    parsed = parallel;
  }

  const named = new Set(parsed.flatMap((p) => (p.token ? [p.token.toUpperCase()] : [])));
  const inherited = named.size === 1 ? parsed.find((p) => p.token)!.token : null;
  return parsed.map((p) => {
    const token = p.token ?? inherited;
    return { text: `${p.verb.toLowerCase()} ${p.amount}${token ? ` ${token}` : ''} to ${p.recipient}`, amount: p.amount, token, recipient: p.recipient };
  });
}

/** Extracts a multi-transfer batch from the visible text of an uploaded document, marking every step untrusted (`pasted: true`). */
export function extractDocumentBatchSteps(doc: NormalisedDoc): QueueStep[] | null {
  if (doc.blocked || doc.doc_flags.includes('NO_TEXT_LAYER') || doc.doc_flags.includes('SECRET_BLOCKED')) {
    return null;
  }
  const visibleText = doc.blocks
    .filter((b) => b.visible)
    .map((b) => b.text)
    .join('\n')
    .trim();
  if (!visibleText) return null;
  const steps = splitTransfers(visibleText);
  if (!steps) return null;
  return steps.map((s) => ({ ...s, pasted: true }));
}

/** A queue's progress, shared by the jobs of its steps (a clarification turn inside a step continues the same queue). */
export interface TransferQueue {
  id: string;
  steps: QueueStep[];
  /** The step running now (0-based). Advanced only by /api/queue-next from the job of this very step. */
  current: number;
  /** Set by a rejection, a failed or blocked step, or a new message: no later step starts. */
  stopped: boolean;
}

export type QueueStepStatus = 'done' | 'current' | 'pending' | 'skipped';

/** What the page shows: each step's words and where the queue is. */
export function queueView(q: TransferQueue, index: number) {
  return {
    index: index + 1,
    total: q.steps.length,
    stopped: q.stopped,
    remaining: q.steps.length - index - 1,
    steps: q.steps.map((s, i) => ({
      text: s.text,
      status: (i < index ? 'done' : i === index ? 'current' : q.stopped ? 'skipped' : 'pending') as QueueStepStatus,
    })),
  };
}
