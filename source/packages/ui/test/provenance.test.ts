import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  EMPTY,
  MAX_SEGMENTS,
  MAX_TEXT,
  NO_HISTORY,
  applyEdit,
  buildSegments,
  describeEdit,
  effectiveMask,
  insert,
  record,
  redo,
  runs,
  sourceOf,
  undo,
  type Draft,
  type History,
  type Snapshot,
  type Source,
} from '../app/provenance.ts';

const ADDR = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const type = (d: Draft, at: number, text: string) => insert(d, at, at, text, 'typed');
const paste = (d: Draft, at: number, text: string) => insert(d, at, at, text, 'pasted');
/** "send 1 ETH to <pasted address>" */
const withPaste = () => paste(type(EMPTY, 0, 'send 1 ETH to '), 14, ADDR);
const sent = (d: Draft) => {
  const r = buildSegments(d);
  if (!r.ok) throw new Error(r.message);
  return r.segments;
};

describe('input sources', () => {
  it('keystrokes, IME and deletions are typed; paste, drop and anything unknown are pasted', () => {
    for (const t of ['insertText', 'insertCompositionText', 'insertLineBreak', 'deleteContentBackward', 'deleteByCut']) expect(sourceOf(t)).toBe('typed');
    for (const t of ['insertFromPaste', 'insertFromDrop', 'insertFromYank', 'historyUndo', 'somethingNew', undefined]) expect(sourceOf(t)).toBe('pasted');
  });
});

describe('inserting', () => {
  it('a paste is pasted, typing is typed', () => {
    const d = withPaste();
    expect(d.mask).toBe('t'.repeat(14) + 'p'.repeat(42));
    expect(sent(d)).toEqual([{ text: 'send 1 ETH to ', pasted: false }, { text: ADDR, pasted: true }]);
  });

  it('a character typed inside a paste is pasted', () => {
    const d = type(withPaste(), 30, 'X');
    expect(d.mask[30]).toBe('p');
    expect(sent(d)).toHaveLength(2);
  });

  it('text typed before a paste, after a space, stays typed', () => {
    const d = type(withPaste(), 0, 'please ');
    expect(sent(d)).toEqual([{ text: 'please send 1 ETH to ', pasted: false }, { text: ADDR, pasted: true }]);
  });

  it('text typed right after a paste, in the same word, is pasted with it', () => {
    const d = type(withPaste(), 56, 'ab');
    expect(d.mask.slice(-2)).toBe('tt');
    expect(sent(d).at(-1)).toEqual({ text: `${ADDR}ab`, pasted: true });
  });

  it('text typed after a paste and a space is typed', () => {
    const d = type(withPaste(), 56, ' now');
    expect(sent(d)).toEqual([{ text: 'send 1 ETH to ', pasted: false }, { text: ADDR, pasted: true }, { text: ' now', pasted: false }]);
  });

  it('a character typed right before a paste, touching it, makes that word pasted', () => {
    const d = type(withPaste(), 14, '(');
    expect(sent(d)[1]).toEqual({ text: `(${ADDR}`, pasted: true });
  });

  it('punctuation pasted at the end of a typed word stays pasted on its own; the typed word stays typed', () => {
    const d = insert(type(EMPTY, 0, 'pay Bob'), 7, 7, ',', 'pasted');
    expect(effectiveMask(d)).toBe(`${'t'.repeat(7)}p`);
    expect(sent(d)).toEqual([{ text: 'pay Bob', pasted: false }, { text: ',', pasted: true }]);
  });

  it('punctuation pasted inside a typed word still makes the whole word pasted ("1" "." "5" reads 1.5)', () => {
    let d = insert(type(EMPTY, 0, 'send 1'), 6, 6, '.', 'pasted');
    d = type(d, 7, '5');
    expect(effectiveMask(d).slice(5)).toBe('ppp');
  });

  it('a pasted word that ends in punctuation is pasted whole, and a pasted word with no stem too', () => {
    expect(effectiveMask(insert(type(EMPTY, 0, 'to '), 3, 3, `${ADDR}.`, 'pasted')).slice(3)).toBe('p'.repeat(43));
    expect(effectiveMask(insert(type(EMPTY, 0, 'hi '), 3, 3, '?!', 'pasted')).slice(3)).toBe('pp');
  });
});

describe('editing never launders a paste', () => {
  it('retyping one character in the middle of a pasted address keeps the whole address pasted', () => {
    let d = withPaste();
    d = insert(d, 30, 31, 'F', 'typed');
    expect(d.text).toBe(`send 1 ETH to ${ADDR.slice(0, 16)}F${ADDR.slice(17)}`);
    expect(sent(d)[1]).toEqual({ text: d.text.slice(14), pasted: true });
  });

  it('deleting a character and typing it again is still pasted', () => {
    let d = withPaste();
    d = applyEdit(d, d.text.slice(0, 30) + d.text.slice(31), 'typed', 30);
    d = type(d, 30, ADDR[16]!);
    expect(d.text).toBe(`send 1 ETH to ${ADDR}`);
    expect(d.mask.slice(14)).toBe('p'.repeat(42));
  });

  it('retyping the first character of a pasted address keeps it pasted (the word rule)', () => {
    let d = withPaste();
    d = applyEdit(d, d.text.slice(0, 14) + d.text.slice(15), 'typed', 14);
    d = type(d, 14, '0');
    expect(d.mask[14]).toBe('t');
    expect(effectiveMask(d).slice(14)).toBe('p'.repeat(42));
  });

  it('only retyping every character makes it typed', () => {
    let d = withPaste();
    d = applyEdit(d, d.text.slice(0, 14), 'typed', 14);
    d = type(d, 14, ADDR);
    expect(sent(d)).toEqual([{ text: `send 1 ETH to ${ADDR}`, pasted: false }]);
  });
});

describe('deleting', () => {
  it('deleting part of a paste keeps the rest pasted', () => {
    let d = withPaste();
    d = applyEdit(d, d.text.slice(0, 20) + d.text.slice(40), 'typed', 20);
    expect(d.mask).toBe('t'.repeat(14) + 'p'.repeat(22));
  });

  it('deleting the whole paste leaves only typed text', () => {
    let d = withPaste();
    d = applyEdit(d, d.text.slice(0, 14), 'typed', 14);
    expect(sent(d)).toEqual([{ text: 'send 1 ETH to', pasted: false }]);
  });

  it('cut is a deletion, and dropping the cut text back makes it pasted', () => {
    let d = type(EMPTY, 0, 'pay alice now');
    const cut = d.text.slice(4, 10);
    d = applyEdit(d, d.text.slice(0, 4) + d.text.slice(10), sourceOf('deleteByCut'), 4);
    d = insert(d, 0, 0, cut, sourceOf('insertFromDrop'));
    expect(d.text).toBe('alice pay now');
    expect(d.mask).toBe('pppppp' + 'ttttttt');
  });

  it('a delete among repeated characters never loses a pasted one', () => {
    // "a" pasted, then "aa" typed: "aaa" = p t t. Deleting a typed "a" leaves the pasted one pasted, whichever
    // "a" the diff thinks was removed.
    for (const cap of [0, 1, 2, Infinity]) expect(applyEdit(type(paste(EMPTY, 0, 'a'), 1, 'aa'), 'aa', 'typed', cap).mask).toContain('p');
  });

  it('is conservative when the text alone cannot say which repeated character changed', () => {
    // "aa" typed, then "a" pasted. The text cannot say which "a" is new, so the run is marked pasted wherever an
    // alignment puts the paste; deleting an "a" afterwards still leaves pasted ones.
    const d = paste(type(EMPTY, 0, 'aa'), 2, 'a');
    expect(d.mask).toBe('ptp');
    expect(applyEdit(d, 'aa', 'typed', 2).mask).toBe('pp');
  });

  it('the conservative spread stays inside the run of repeated characters', () => {
    // "send xx" typed, then "x" pasted at the end: only the "xxx" run is in doubt.
    expect(paste(type(EMPTY, 0, 'send xx'), 7, 'x').mask).toBe('ttttt' + 'ptp');
  });
});

describe('replacing a selection', () => {
  it('typing over a selection spanning typed and pasted text is pasted', () => {
    let d = withPaste();
    d = insert(d, 8, 20, 'Z', 'typed');
    expect(d.text).toBe(`send 1 EZ${ADDR.slice(6)}`);
    expect(d.mask[8]).toBe('p');
  });

  it('typing over a typed-only selection is typed', () => {
    let d = withPaste();
    d = insert(d, 5, 10, '2 USDC', 'typed');
    expect(sent(d)[0]).toEqual({ text: 'send 2 USDC to ', pasted: false });
  });

  it('pasting over typed text is pasted', () => {
    let d = type(EMPTY, 0, 'send 1 ETH to bob');
    d = insert(d, 14, 17, ADDR, 'pasted');
    expect(sent(d)).toEqual([{ text: 'send 1 ETH to ', pasted: false }, { text: ADDR, pasted: true }]);
  });

  it('IME composition inside a paste stays pasted at every step', () => {
    let d = withPaste();
    d = applyEdit(d, `${d.text.slice(0, 30)}k${d.text.slice(30)}`, sourceOf('insertCompositionText'), 30);
    d = applyEdit(d, `${d.text.slice(0, 30)}か${d.text.slice(31)}`, sourceOf('insertCompositionText'), 30);
    expect(d.mask[30]).toBe('p');
  });
});

describe('undo and redo', () => {
  /** A tiny editor: applies edits and records history like the composer does. */
  function editor() {
    let draft: Draft = EMPTY;
    let history: History = NO_HISTORY;
    const snap = (): Snapshot => ({ ...draft, selStart: draft.text.length, selEnd: draft.text.length });
    return {
      get draft(): Draft {
        return { text: draft.text, mask: draft.mask };
      },
      edit(next: string, source: Source, cap = Infinity) {
        history = record(history, snap(), { source, ...describeEdit(draft.text, next, cap) });
        draft = applyEdit(draft, next, source, cap);
      },
      undo() {
        const r = undo(history, snap());
        if (r) [history, draft] = [r.history, r.snapshot];
      },
      redo() {
        const r = redo(history, snap());
        if (r) [history, draft] = [r.history, r.snapshot];
      },
    };
  }

  it('undoing a paste removes it; redo brings it back still pasted', () => {
    const e = editor();
    e.edit('send to ', 'typed');
    e.edit(`send to ${ADDR}`, 'pasted');
    e.undo();
    expect(e.draft).toEqual({ text: 'send to ', mask: 't'.repeat(8) });
    e.redo();
    expect(e.draft.mask.slice(8)).toBe('p'.repeat(42));
  });

  it('undoing a retype restores the original pasted text and provenance', () => {
    const e = editor();
    e.edit(ADDR, 'pasted');
    e.edit(`${ADDR.slice(0, 10)}F${ADDR.slice(11)}`, 'typed', 10);
    e.undo();
    expect(e.draft).toEqual({ text: ADDR, mask: 'p'.repeat(42) });
  });

  it('undoing a delete restores the deleted pasted text as pasted, not typed', () => {
    const e = editor();
    e.edit('pay ', 'typed');
    e.edit(`pay ${ADDR}`, 'pasted');
    e.edit('pay ', 'typed', 4);
    e.undo();
    expect(e.draft.mask).toBe(`tttt${'p'.repeat(42)}`);
  });

  it('typing a word is one undo step; whitespace starts a new one', () => {
    const e = editor();
    for (const c of 'send') e.edit(e.draft.text + c, 'typed');
    e.edit(`${e.draft.text} `, 'typed');
    for (const c of 'it') e.edit(e.draft.text + c, 'typed');
    e.undo();
    expect(e.draft.text).toBe('send ');
    e.undo();
    expect(e.draft.text).toBe('send');
    e.undo();
    expect(e.draft.text).toBe('');
  });

  it('a new edit clears redo', () => {
    const e = editor();
    e.edit('a', 'typed');
    e.edit('a b', 'typed');
    e.undo();
    e.edit('a c', 'typed');
    e.redo();
    expect(e.draft.text).toBe('a c');
  });
});

describe('segments', () => {
  it('trims both ends and keeps adjacent runs merged', () => {
    let d = type(EMPTY, 0, '  pay ');
    d = paste(d, 6, 'alice.eth');
    d = paste(d, 15, ' 5');
    d = type(d, 17, '  ');
    expect(sent(d)).toEqual([{ text: 'pay ', pasted: false }, { text: 'alice.eth 5', pasted: true }]);
  });

  it('refuses an empty message', () => {
    expect(buildSegments(type(EMPTY, 0, '   '))).toMatchObject({ ok: false, reason: 'empty' });
  });

  it('refuses a message over the length limit', () => {
    expect(buildSegments(type(EMPTY, 0, 'a'.repeat(MAX_TEXT + 1)))).toMatchObject({ ok: false, reason: 'too_long' });
    expect(buildSegments(type(EMPTY, 0, 'a'.repeat(MAX_TEXT)))).toMatchObject({ ok: true });
  });

  it(`refuses more than ${MAX_SEGMENTS} segments instead of relabelling any of them`, () => {
    const build = (n: number) => {
      let d = EMPTY;
      // Different separators, so no run of repeated characters blurs the boundary between parts.
      for (let i = 0; i < n; i++) d = (i % 2 ? paste : type)(d, d.text.length, i % 2 ? 'p\n' : 't ');
      return d;
    };
    expect(buildSegments(build(MAX_SEGMENTS))).toMatchObject({ ok: true });
    const over = buildSegments(build(MAX_SEGMENTS + 1));
    expect(over).toMatchObject({ ok: false, reason: 'too_many_segments' });
    expect(over.ok ? '' : over.message).toMatch(/limit is 39/);
  });

  it('segments always join back to the trimmed text', () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(fc.nat(), fc.string({ maxLength: 8 }), fc.boolean()), { maxLength: 20 }), (edits) => {
        let d = EMPTY;
        for (const [at, text, pasted] of edits) d = insert(d, at % (d.text.length + 1), at % (d.text.length + 1), text, pasted ? 'pasted' : 'typed');
        expect(d.mask).toHaveLength(d.text.length);
        const r = buildSegments(d);
        if (r.ok) expect(r.segments.map((s) => s.text).join('')).toBe(d.text.trim());
      }),
    );
  });
});

describe('property: typing never turns a pasted character typed', () => {
  // The paste uses characters that are never typed, so each one in the final text is known to come from the paste.
  const PASTE = 'PQRS TUVW';
  const caretOk = fc.boolean();

  it('holds for any sequence of typed inserts, deletes and replacements, with a right or a wrong caret', () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.nat(), fc.nat({ max: 4 }), fc.constantFrom('', 'a', 'b', ' ', 'a a', 'aa'), caretOk), { maxLength: 25 }),
        (edits) => {
          let d = paste(type(EMPTY, 0, 'to '), 3, PASTE);
          for (const [at, len, text, rightCaret] of edits) {
            const start = at % (d.text.length + 1);
            const end = Math.min(d.text.length, start + len);
            // A wrong caret (no cap) models a selection the composer failed to track.
            d = applyEdit(d, d.text.slice(0, start) + text + d.text.slice(end), 'typed', rightCaret ? start : Infinity);
          }
          const eff = effectiveMask(d);
          for (const [i, c] of [...d.text].entries()) if (PASTE.includes(c) && c !== ' ') expect(eff[i]).toBe('p');
          expect(runs(d).map((s) => s.text).join('')).toBe(d.text);
        },
      ),
      { numRuns: 500 },
    );
  });
});
