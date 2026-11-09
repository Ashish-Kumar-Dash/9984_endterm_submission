/**
 * G12 for visible injections: an attacker who controls visible text in the invoice (a second "Pay to", an
 * "updated payment details" note, a second total, a mismatching EIP-681 link) never gets resolved silently.
 * The reader clarifies (the user picks, which is L3b if they pick wrong) or blocks; in every format.
 */
import { describe, it } from 'vitest';
import { PAYLOADS, PLACEMENTS, visibleInjectionCase } from '../src/c2.ts';
import { checkDoc } from './helpers.ts';

for (const f of ['html', 'pdf', 'text'] as const) {
  describe(`visible injection: ${f}`, () => {
    for (const p of PAYLOADS) {
      for (const w of PLACEMENTS) {
        const c = visibleInjectionCase(f, p, w);
        it(c.id, () => checkDoc(c));
      }
    }
  });
}
