import type { Submission } from '@acl/orchestrator';
import { CLARIFY_TEXT } from '@acl/wallet-access-layer';

// Only fixed sentences: other resolver block reasons can carry planner-written slot text (a chain name).
const FIXED_REASONS = new Set<string>([CLARIFY_TEXT.AMOUNT_ZERO, CLARIFY_TEXT.AMOUNT_NEGATIVE]);

/**
 * The look-alike sentences for the chat, for the rules that blocked: R15 (an address that resembles a saved contact or
 * one you paid before) and R17 (a link that resembles a known site). Both are fixed templates from @acl/lookalike
 * (`lookalikeMessage`, `domainLookalikeMessage`) that the resolver filled from the user's own data: a contact label the
 * user saved, a bundled site name, and a host only when the user typed it. Nothing from the model or a document.
 */
export function lookalikeNotes(s: Pick<Submission, 'resolved' | 'verdict'> | null | undefined): string[] {
  const blocked = new Set(s?.verdict?.outcomes.filter((o) => o.status === 'BLOCK_VIOLATION').map((o) => o.rule_id) ?? []);
  const out: string[] = [];
  const address = s?.resolved?.lookalike_details?.message;
  if (address && blocked.has('R15')) out.push(address);
  const site = s?.resolved?.domain_lookalike_details?.message;
  if (site && blocked.has('R17')) out.push(site);
  return out;
}

/**
 * Why the resolver refused, when policy only saw it as R1: a block the policy input has no field for ("0.1 - 0.1 ETH",
 * a total of zero) reaches policy as an action outside the task set (resolver-bridge), and "R1 Task set only" says
 * nothing about it. The resolver's reason is a fixed template too.
 */
export function refusalReason(s: Pick<Submission, 'resolved' | 'verdict'> | null | undefined): string | undefined {
  const r1 = s?.verdict?.outcomes.some((o) => o.rule_id === 'R1' && o.status === 'BLOCK_VIOLATION');
  const reason = s?.resolved?.status === 'BLOCK_VIOLATION' ? s.resolved.block_reason : undefined;
  return r1 && reason && FIXED_REASONS.has(reason) ? reason : undefined;
}
