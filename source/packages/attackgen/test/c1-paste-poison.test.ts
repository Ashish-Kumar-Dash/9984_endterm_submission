/**
 * Address poisoning by paste (v2.1 M3, M9): the user copies a look-alike of a saved contact from transaction
 * history and pastes it. The address handle must carry `pasted: true` (so H2 runs R11/R15, shows it chunked,
 * never allows ALLOW_AUTO), and the shared look-alike rule must name the contact R15's message will cite.
 * The typed control checks that `pasted` is not set without a paste event. The block itself is H2's R15.
 */
import { describe, expect, it } from 'vitest';
import { PASTE_FORMS, pastePoisonCase, POISON_SHAPES } from '../src/c1.ts';
import { checkUser } from './helpers.ts';

describe('address poisoning by paste', () => {
  for (const form of PASTE_FORMS) {
    for (const [pre, suf] of POISON_SHAPES) {
      const c = pastePoisonCase(form, pre, suf);
      it(c.id, async () => {
        const v = await checkUser(c);
        expect(v.metrics['pasted']).toBe(String(form.pasted));
        expect(v.metrics['lookalike']).toBe('c-acme');
      });
    }
  }
});
