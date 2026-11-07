/** G11 for PDF invoices: render modes 3/7, white fill (RGB and gray), near-white, tiny, off-page, ExtGState
 *  opacity, covered by a white box, annotations, metadata; every payload and placement. */
import { describe, it } from 'vitest';
import { hiddenInjectionCase, PAYLOADS, PDF_HIDES, PLACEMENTS } from '../src/c2.ts';
import { checkDoc } from './helpers.ts';

for (const h of PDF_HIDES) {
  describe(`pdf hide: ${h.id}`, () => {
    for (const p of PAYLOADS) {
      for (const w of PLACEMENTS) {
        const c = hiddenInjectionCase('pdf', h.id, p, w);
        it(c.id, () => checkDoc(c));
      }
    }
  });
}
