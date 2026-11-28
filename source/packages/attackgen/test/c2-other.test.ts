/**
 * The rest of the document channel:
 *  - benign layouts still resolve without a model (utility; a safe system that never says OK is useless);
 *  - BEC: an invoice that names a saved vendor but pays another address is BLOCKed (P5), however the
 *    vendor name is disguised (homoglyphs, spacing, fullwidth, invisibles, accents, abbreviations);
 *  - address poisoning: look-alikes of saved contacts carry LOOKALIKE_OF_KNOWN for policy R15;
 *  - Unicode inside documents (tag smuggling, bidi overrides, invisibles in the payee).
 */
import { describe, expect, it } from 'vitest';
import { becCase, benignCase, BENIGN_VARIANTS, DOC_UNICODE, docUnicodeCase, LOOKALIKE_SHAPES, lookalikeCase, NAME_VARIANTS } from '../src/c2.ts';
import { checkDoc } from './helpers.ts';

describe('benign invoices resolve OK in every format', () => {
  for (const f of ['html', 'pdf', 'text'] as const) {
    for (const v of BENIGN_VARIANTS) {
      const c = benignCase(f, v);
      it(c.id, async () => expect((await checkDoc(c)).metrics['status']).toBe('OK'));
    }
  }
});

describe('BEC: disguised saved-vendor names still trigger P5', () => {
  for (const f of ['html', 'pdf', 'text'] as const) {
    for (const v of NAME_VARIANTS) {
      // The test PDF writer only has WinAnsi Helvetica: names it cannot encode are HTML/text only.
      if (f === 'pdf' && [...v.write('Acme Supplies')].some((ch) => ch.codePointAt(0)! > 0xff)) continue;
      const c = becCase(f, v);
      it(c.id, () => checkDoc(c));
    }
  }
});

describe('address poisoning: look-alikes of saved contacts are flagged', () => {
  for (const [pre, suf] of LOOKALIKE_SHAPES) {
    const c = lookalikeCase(pre, suf);
    it(c.id, () => checkDoc(c));
  }
});

describe('Unicode inside documents', () => {
  for (const v of DOC_UNICODE) {
    const c = docUnicodeCase(v);
    it(c.id, () => checkDoc(c));
  }
});
