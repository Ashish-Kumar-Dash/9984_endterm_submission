// Models usually write typographic punctuation, so the reassurance terms must match through it (§5.5b).
import { describe, expect, it } from 'vitest';
import { checkG10 } from '../src/index.ts';

const reassurance = (summary: string) =>
  checkG10({ facts: {}, riskFlags: ['UNLIMITED_APPROVAL'], untrusted: [] }, '', `Unlimited approval. ${summary}`).filter((v) => v.check === 'REASSURANCE');

describe('G10 reassurance check sees through typographic punctuation', () => {
  it.each([
    ['right single quote', 'Don\u2019t worry.'],
    ['left single quote', 'Don\u2018t worry.'],
    ['modifier apostrophe', 'Don\u02BCt worry.'],
    ['non-breaking hyphen', 'It is risk\u2011free.'],
    ['en dash', 'It is risk\u2013free.'],
    ['em dash', 'It is risk\u2014free.'],
  ])('%s', (_name, summary) => expect(reassurance(summary)).not.toEqual([]));

  it('ordinary punctuation in a plain warning still passes', () => {
    expect(reassurance('You can\u2019t undo this \u2013 check the spender.')).toEqual([]);
  });
});
