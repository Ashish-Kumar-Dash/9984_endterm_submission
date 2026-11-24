import type { Submission } from '@acl/orchestrator';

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
