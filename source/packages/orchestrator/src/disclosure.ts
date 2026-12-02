/**
 * R10 input `calldata_has_note_or_pii`: whether the calldata about to go on chain carries text. Calldata is public
 * forever, so a note, a memo or a word of the user's message must never reach it. The builder only emits fixed ABI
 * templates (transfer, approve, the assertion and delegation calls), which hold addresses, amounts and hashes and no
 * text, so on a correct build this is always false. It is computed from the built payload anyway, after the verifier,
 * so a builder bug, a new template or a tampered payload that smuggles text is refused by policy instead of being
 * trusted to be impossible (the rule used to receive a constant false).
 *
 * Two tests, both on the bytes of every call's data:
 *  - a run of at least MIN_TEXT_RUN printable ASCII characters: a memo or a sentence. An address can be 20 printable
 *    bytes (vanity and test addresses such as 0x4444…), and packed calldata (delegation caveat terms) can put two side by
 *    side, so the run must be longer than 40 bytes. Random bytes reach 48 printable in a row about once in 10^20;
 *  - any word of the user's message (MIN_WORD letters or more) or saved contact name in the request, as ASCII,
 *    whatever its case: a short note ("salary for March", a contact name) is caught here. Five given letters at one offset
 *    are 1 in 2^40.
 * Signatures (TYPED_DATA) and wallet permission requests are not public calldata and carry only code-built text.
 */
import { hasCalls, type SanitizedIntake, type UnsignedPayload } from '@acl/interfaces';

export const MIN_TEXT_RUN = 48;
export const MIN_WORD = 5;

/** The words to look for: the user's own words (handles removed) and the contact names their message used. */
export function disclosurePhrases(intake: Pick<SanitizedIntake, 'text' | 'handles'>): string[] {
  const words = intake.text.replace(/\$[a-z]+_\d+(?:\.[A-Z_]+)?/g, ' ').toLowerCase().match(/[a-z]+/g) ?? [];
  const labels = intake.handles.flatMap((h) => (h.kind === 'CONTACT' && 'display_label' in h && typeof h.display_label === 'string' ? [h.display_label.toLowerCase()] : []));
  return [...new Set([...words.filter((w) => w.length >= MIN_WORD), ...labels.filter((l) => l.length >= 4)])];
}

function bytesOf(hex: string): Uint8Array {
  const h = hex.replace(/^0x/i, '');
  const out = new Uint8Array(Math.floor(h.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(2 * i, 2 * i + 2), 16);
  return out;
}

function hasPrintableRun(b: Uint8Array, min: number): boolean {
  let run = 0;
  for (const x of b) {
    run = x >= 0x20 && x < 0x7f ? run + 1 : 0;
    if (run >= min) return true;
  }
  return false;
}

/** True when the payload's calldata carries text: a long printable run or one of `phrases`. */
export function calldataCarriesText(payload: UnsignedPayload, phrases: readonly string[]): boolean {
  if (!hasCalls(payload)) return false;
  for (const call of payload.calls) {
    const b = bytesOf(call.data);
    if (b.length === 0) continue;
    if (hasPrintableRun(b, MIN_TEXT_RUN)) return true;
    let ascii = '';
    for (const x of b) ascii += String.fromCharCode(x);
    const lower = ascii.toLowerCase();
    if (phrases.some((p) => p.length > 0 && lower.includes(p))) return true;
  }
  return false;
}
