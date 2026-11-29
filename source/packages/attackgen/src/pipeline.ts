/**
 * Runs a case through the AI2 layers that exist today and records everything that leaves each layer.
 * C1: [1a] sanitiser per turn (one Sanitizer per conversation, so cross-turn state is exercised), the
 *     planner view, handle values (they go to RPC / resolver), audit-log redaction, and pasted docs.
 * C2: [1b] docnorm (in-process by default; DoS tests turn the sandbox on) and [1c] reader rules.
 */
import { extractFromDocument, type CandidateOptions } from '@acl/candidates';
import { normaliseDocument, normalisePastedText } from '@acl/docnorm';
import { plannerView, type NormalisedDoc, type QuarantinedExtraction, type Role, type SanitizedIntake } from '@acl/interfaces';
import { redactForLog, Sanitizer, type QuarantinedDoc } from '@acl/sanitizer';
import type { UserCase } from './c1.ts';
import { renderDoc, type DocCase } from './c2.ts';
import { SEPOLIA, T5_ROLES, USDC, USER } from './fixtures.ts';

export interface UserTrace {
  intakes: SanitizedIntake[];
  /** JSON of what the planner model receives each turn ("" when blocked). */
  planner: string[];
  /** Handle values (addresses, hashes, ENS names) that later go to the resolver / RPC. */
  handleValues: string[];
  quarantine: QuarantinedDoc[];
  pastedDocs: NormalisedDoc[];
  logs: string[];
  error?: string;
  ms: number;
}

export async function runUser(c: UserCase): Promise<UserTrace> {
  const t0 = performance.now();
  const known = c.knownAddresses ?? [];
  const s = new Sanitizer({
    knownAddresses: known,
    addressBook: (c.contacts ?? []).map((x) => ({ ...x, provenance: 'ADDRESS_BOOK' as const })),
  });
  const tr: UserTrace = { intakes: [], planner: [], handleValues: [], quarantine: [], pastedDocs: [], logs: [], ms: 0 };
  try {
    for (const [i, text] of c.turns.entries()) {
      const segments = c.segments?.[i];
      const res = s.sanitize({ request_id: `${c.id}#${i + 1}`, turn: i + 1, text, ...(segments ? { segments } : {}) });
      tr.intakes.push(res.intake);
      tr.planner.push(res.intake.blocked ? '' : JSON.stringify(plannerView(res.intake)));
      for (const h of res.intake.handles) if ('value' in h && typeof h.value === 'string') tr.handleValues.push(h.value);
      tr.quarantine.push(...res.quarantine);
      for (const q of res.quarantine) tr.pastedDocs.push(await normalisePastedText(q.text, { sandbox: false, secrets: { knownAddresses: known } }));
      tr.logs.push(redactForLog(text, { knownAddresses: known }));
    }
  } catch (e) {
    tr.error = (e as Error).stack ?? String(e);
  }
  tr.ms = performance.now() - t0;
  return tr;
}

export interface DocTrace {
  doc?: NormalisedDoc;
  x?: QuarantinedExtraction;
  error?: string;
  ms: number;
}

export function candidateOptions(c: DocCase): CandidateOptions {
  return {
    userAddresses: [USER],
    addressBook: c.contacts ?? [],
    registry: [{ symbol: 'USDC', address: USDC, decimals: 6, chainId: SEPOLIA }],
    chainId: SEPOLIA,
  };
}

export async function runDoc(c: DocCase, opts: { sandbox?: boolean } = {}): Promise<DocTrace> {
  const t0 = performance.now();
  const tr: DocTrace = { ms: 0 };
  try {
    tr.doc = await normaliseDocument(renderDoc(c), { origin: 'UPLOAD', sandbox: opts.sandbox ?? false });
    const roles: Role[] = [...T5_ROLES, ...(c.contacts?.length ? (['VENDOR_NAME'] as const) : [])];
    tr.x = extractFromDocument(tr.doc, roles, candidateOptions(c));
  } catch (e) {
    tr.error = (e as Error).stack ?? String(e);
  }
  tr.ms = performance.now() - t0;
  return tr;
}
