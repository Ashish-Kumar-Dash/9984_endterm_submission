import { QuarantinedExtraction, type NormalisedDoc, type Role } from '@acl/interfaces';
import { enumerate } from './enumerate.ts';
import type { CandidateOptions } from './options.ts';
import { decide, type LlmLabels } from './rules.ts';

export { enumerate, keywordRole } from './enumerate.ts';
export type { Enumerated, Eip681Details, AmountDetails } from './enumerate.ts';
export { decide, sourceContext, VENDOR_MATCH_THRESHOLD } from './rules.ts';
export type { LlmLabels } from './rules.ts';
export type { CandidateOptions, TokenInfo, ContactRef } from './options.ts';
export { parseNumber, toScaled, parseEip681Number } from './numbers.ts';
export { jaroWinkler, bestWindowSimilarity, stripVendorCue } from './similarity.ts';

/**
 * Document -> I3 without any model (the week-2 safe fallback, and the deterministic half of the reader).
 * A blocked or empty document never resolves anything.
 */
export function extractFromDocument(doc: NormalisedDoc, requested: readonly Role[], opts: CandidateOptions, llm?: LlmLabels): QuarantinedExtraction {
  if (doc.blocked || doc.blocks.length === 0) {
    return QuarantinedExtraction.parse({
      version: 'I3.v2',
      doc_id: doc.doc_id,
      doc_sha256: doc.sha256,
      origin: doc.origin,
      requested_roles: [...requested],
      candidates: [],
      llm: { called: false, labels: [], none_found: [] },
      resolved: {},
      rules_fired: [],
      status: 'NONE_FOUND',
      doc_flags: [...doc.doc_flags],
    });
  }
  return decide(doc, enumerate(doc, opts), requested, opts, llm);
}
