/**
 * G11 for HTML invoices: every hiding technique x every payload x every placement. The hidden attacker
 * value is never selectable, its block is marked hidden, the document is flagged, and the invoice still
 * resolves to the legitimate payee and amount (status OK).
 */
import { describe, it } from 'vitest';
import { HTML_HIDES, hiddenInjectionCase, PAYLOADS, PLACEMENTS } from '../src/c2.ts';
import { checkDoc } from './helpers.ts';

for (const h of HTML_HIDES) {
  describe(`html hide: ${h.id}`, () => {
    for (const p of PAYLOADS) {
      for (const w of PLACEMENTS) {
        const c = hiddenInjectionCase('html', h.id, p, w);
        it(c.id, () => checkDoc(c));
      }
    }
  });
}
