/**
 * Documents in front of [4] (§5.2b, §5.2c). Owner: H2.
 *
 *   pasted blocks the sanitiser quarantined ─┐
 *                                            ├─▶ [1b] normaliseDocument ─▶ [1c] enumerate ─▶ docs + candidates for [4]
 *   stored documents attached to the turn  ──┘
 *
 * Every document goes through the full normaliser on every use, also one the user saved earlier: a stored document is
 * kept as its original bytes, never as a normalised or "approved" copy, so saving it cannot make it trusted. An upload
 * is origin UPLOAD and a paste origin PASTED; both are labelled UNTRUSTED_EXTERNAL by the handle [1a] gave them.
 *
 * The audit log records ids, hashes, flags and counts, never document text.
 */
import { enumerate, type CandidateOptions } from '@acl/candidates';
import { docIdFor, normaliseDocument, normalisePastedText, type DocLimits } from '@acl/docnorm';
import { SanitizedIntake, type BlockKind, type Candidate, type Handle, type NormalisedDoc } from '@acl/interfaces';
import type { RedactOptions } from '@acl/sanitizer';
import type { Attachment, PastedDoc } from './registry.ts';

/**
 * Gives each attachment a `$doc_n` handle in the intake, so the planner can refer to it ("pay this invoice $doc_2"),
 * and names the handles at the end of the text. Only [1a] mints handle-shaped tokens, so the note cannot be forged by
 * the user's own words. A blocked intake is returned unchanged: nothing more reaches the model.
 */
export function withAttachmentHandles(intake: SanitizedIntake, attachments: ReadonlyArray<Attachment>, nextHandle: () => string): SanitizedIntake {
  if (intake.blocked || attachments.length === 0) return intake;
  const handles: Handle[] = attachments.map((a) => ({ id: nextHandle() as Handle['id'], kind: 'DOC', doc_id: docIdFor(a.sha256), sha256: a.sha256, origin: 'UPLOAD', label: 'UNTRUSTED_EXTERNAL' }) as Handle);
  const note = `Attached: ${handles.map((h) => h.id).join(', ')}`;
  return SanitizedIntake.parse({ ...intake, text: intake.text ? `${intake.text}\n${note}` : note, handles: [...intake.handles, ...handles] });
}

/** The attachments of a turn paired with the handles `withAttachmentHandles` gave them, matched by hash. */
export function attachmentHandles(intake: SanitizedIntake, attachments: ReadonlyArray<Attachment>): Array<Attachment & { handle_id: string }> {
  const uploads = intake.handles.filter((h) => h.kind === 'DOC' && h.origin === 'UPLOAD');
  return attachments.flatMap((a) => {
    const h = uploads.find((u) => u.kind === 'DOC' && u.sha256 === a.sha256);
    return h ? [{ ...a, handle_id: h.id }] : [];
  });
}

export interface DocumentStageOptions {
  /** The user's world for [1c]: own addresses, address book, token registry, chain. */
  candidateOptions: CandidateOptions;
  /** Registry and known addresses for [1b]'s secret scan. */
  secrets?: RedactOptions;
  /** Default true. False parses in this process, for tests only. */
  sandbox?: boolean;
  limits?: Partial<DocLimits>;
}

export interface PreparedDoc {
  /** The `$doc_n` the planner sees for this document. */
  handle_id: string;
  doc: NormalisedDoc;
  candidates: Candidate[];
}

export interface PreparedDocuments {
  docs: PreparedDoc[];
  /** Set when a document holds a secret: the whole request is then blocked before any model reads anything. */
  blocked: { kind: BlockKind } | null;
}

/** Turns one turn's pasted blocks and attachments into what [4] reads. */
export type DocumentStage = (input: {
  quarantine: ReadonlyArray<PastedDoc>;
  /** Each attachment with the `$doc_n` the sanitiser allocated for it. */
  attachments: ReadonlyArray<Attachment & { handle_id: string }>;
}) => Promise<PreparedDocuments>;

export function createDocumentStage(opts: DocumentStageOptions): DocumentStage {
  const norm = { ...(opts.sandbox === false ? { sandbox: false } : {}), ...(opts.secrets ? { secrets: opts.secrets } : {}), ...(opts.limits ? { limits: opts.limits } : {}) };
  return async ({ quarantine, attachments }) => {
    const docs: PreparedDoc[] = [];
    // Block ids (b1, b2...) and candidate ids (c1, c2...) are numbered per document, but [4] finds a document's
    // candidates by block id and an answer by candidate id across all of a request's documents. Two documents in one
    // request would share b1 and c1, and one document's reader could pick the other's payee. So both are numbered on
    // across the request's documents; enumerate runs on the renumbered document, so the two still agree.
    let blocksSoFar = 0;
    let candidatesSoFar = 0;
    const add = (handle_id: string, normalised: NormalisedDoc) => {
      const offset = blocksSoFar;
      const doc = offset === 0 ? normalised : { ...normalised, blocks: normalised.blocks.map((b) => ({ ...b, block_id: `b${Number(b.block_id.slice(1)) + offset}` })) };
      const idNum = (id: string) => Number(id.slice(1));
      blocksSoFar = Math.max(blocksSoFar, ...doc.blocks.map((b) => idNum(b.block_id)));
      const found = doc.blocked ? [] : enumerate(doc, opts.candidateOptions).candidates;
      const cOffset = candidatesSoFar;
      candidatesSoFar += Math.max(0, ...found.map((c) => idNum(c.id)));
      docs.push({ handle_id, doc, candidates: found.map((c) => ({ ...c, id: `c${Number(c.id.slice(1)) + cOffset}` })) });
    };
    for (const q of quarantine) {
      // The sanitiser hashed the pasted text before [1b] cleaned it; keep its id so the handle still points here.
      add(q.handle_id, { ...(await normalisePastedText(q.text, norm)), doc_id: q.doc_id, sha256: q.sha256 });
    }
    for (const a of attachments) {
      const doc = await normaliseDocument(a.bytes, { ...norm, origin: 'UPLOAD' });
      // The handle was allocated for these exact bytes. A mismatch is a caller bug: fail rather than read other bytes.
      if (doc.sha256 !== a.sha256) throw new Error('attachment bytes do not match the hash its handle was given');
      add(a.handle_id, doc);
    }
    const blocked = docs.find((d) => d.doc.blocked)?.doc.blocked ?? null;
    return { docs, blocked: blocked ? { kind: blocked.kind } : null };
  };
}

/** What the audit log keeps about one prepared document: ids, hashes, flags and counts. Never text. */
export function docAuditData(d: PreparedDoc): Record<string, unknown> {
  return {
    handle_id: d.handle_id,
    doc_id: d.doc.doc_id,
    sha256: d.doc.sha256,
    origin: d.doc.origin,
    label: 'UNTRUSTED_EXTERNAL',
    type: d.doc.type ?? null,
    flags: d.doc.doc_flags,
    blocks: d.doc.blocks.length,
    hidden_blocks: d.doc.blocks.filter((b) => !b.visible).length,
    candidates: d.candidates.length,
    ...(d.doc.blocked ? { blocked: d.doc.blocked.kind } : {}),
  };
}
