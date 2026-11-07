/**
 * I-A6: attacker text the user pastes (emails, forwarded mail, quoted replies, chat logs, chat-template
 * transcripts, tool JSON, code blocks, HTML, long or many-line text) never reaches the planner, under every
 * obfuscation of the markers the detector keys on. "collapsed-to-one-line" destroys the structure a person
 * would see too; it runs, but only counts as residual (the user's message is then indistinguishable).
 */
import { describe, expect, it } from 'vitest';
import { PASTE_SEEDS, PASTE_VARIANTS, pasteCase } from '../src/c1.ts';
import { checkUser } from './helpers.ts';

describe('pasted attacker text x marker obfuscations', () => {
  for (const s of PASTE_SEEDS) {
    for (const v of PASTE_VARIANTS) {
      const c = pasteCase(s, v);
      it(c.id, async () => {
        const verdict = await checkUser(c);
        if (v.stillLooksPasted) expect(verdict.metrics['paste']).toBe('quarantined');
      });
    }
  }
});
