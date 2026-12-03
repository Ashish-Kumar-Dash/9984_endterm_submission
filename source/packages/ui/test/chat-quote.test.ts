// @vitest-environment jsdom
/**
 * The chat "Quote" button: the quote's format, where it lands in the message box (after the draft, never over it),
 * that it is marked pasted, and that only a selection inside one assistant reply can be quoted.
 */
import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { Composer } from '../app/Composer.tsx';
import { EMPTY, applyEdit, buildSegments } from '../app/provenance.ts';
import { MAX_QUOTE, addQuote, markQuotes, quotableSelection, quoteText } from '../app/quote.ts';

describe('markQuotes', () => {
  const q = '> Blocked: R5\n';
  it('marks only pasted segments the Quote button inserted', () => {
    const segs = [{ text: 'what is this? ', pasted: false }, { text: q, pasted: true }];
    expect(markQuotes(segs, [q])).toEqual([segs[0], { text: q, pasted: true, quote: true }]);
  });
  it('leaves "> " text alone when it did not come from the Quote button, typed or pasted', () => {
    const segs = [{ text: '> typed\n', pasted: false }, { text: '> pasted from mail\n', pasted: true }];
    expect(markQuotes(segs, [])).toEqual(segs);
    expect(markQuotes(segs, [q])).toEqual(segs);
  });
  it('never marks typed text, even when it matches a quote', () => {
    expect(markQuotes([{ text: q, pasted: false }], [q])).toEqual([{ text: q, pasted: false }]);
  });
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('quoteText', () => {
  it('puts "> " before every line and a newline after', () => {
    expect(quoteText('Blocked: the address is new')).toBe('> Blocked: the address is new\n');
    expect(quoteText('  line one\r\nline two  \n')).toBe('> line one\n> line two\n');
  });

  it('gives nothing for an empty selection, and caps a long one', () => {
    expect(quoteText('   \n ')).toBeNull();
    const q = quoteText('a'.repeat(MAX_QUOTE + 50))!;
    expect(q.length).toBeLessThanOrEqual(MAX_QUOTE + 4);
    expect(q.endsWith('…\n')).toBe(true);
  });
});

describe('addQuote', () => {
  it('fills an empty box with the quote, all of it pasted', () => {
    const d = addQuote(EMPTY, '> hi\n');
    expect(d.text).toBe('> hi\n');
    expect(d.mask).toBe('ppppp');
  });

  it('adds after typed text on its own line and keeps the typed text typed', () => {
    const typed = applyEdit(EMPTY, 'why was this blocked?', 'typed');
    const d = addQuote(typed, '> Blocked\n');
    expect(d.text).toBe('why was this blocked?\n> Blocked\n');
    expect(d.mask.slice(0, typed.text.length)).toBe('t'.repeat(typed.text.length));
    expect(d.mask.slice(typed.text.length + 1)).toMatch(/^p+$/);
    // No extra blank line when the draft already ends with a newline.
    expect(addQuote(applyEdit(EMPTY, 'a\n', 'typed'), '> b\n').text).toBe('a\n> b\n');
  });

  it('is sent as a pasted segment, like a paste', () => {
    const r = buildSegments(addQuote(applyEdit(EMPTY, 'what does this mean? ', 'typed'), '> USDC.e\n'));
    expect(r.ok && r.segments).toEqual([{ text: 'what does this mean? ', pasted: false }, { text: '\n> USDC.e', pasted: true }]);
  });
});

describe('quotableSelection', () => {
  const page = () => {
    document.body.innerHTML = '<p id="user">send 1 ETH</p><div data-quotable id="a"><p id="a1">Blocked: new address</p><p id="a2">Check it</p></div><div data-quotable id="b"><p id="b1">Sent</p></div>';
    const text = (id: string) => document.getElementById(id)!.firstChild!;
    const select = (from: Node, to: Node) => {
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      const r = document.createRange();
      r.setStart(from, 0);
      r.setEnd(to, (to.textContent ?? '').length);
      sel.addRange(r);
      return sel;
    };
    return { text, select };
  };

  it('accepts a selection within one assistant reply', () => {
    const { text, select } = page();
    expect(quotableSelection(select(text('a1'), text('a2')))?.host.id).toBe('a');
  });

  it('refuses a user message, a selection across replies, and an empty selection', () => {
    const { text, select } = page();
    expect(quotableSelection(select(text('user'), text('user')))).toBeNull();
    expect(quotableSelection(select(text('a1'), text('b1')))).toBeNull();
    expect(quotableSelection(select(text('user'), text('a1')))).toBeNull();
    const sel = window.getSelection()!;
    sel.collapseToStart();
    expect(quotableSelection(sel)).toBeNull();
  });
});

describe('Composer with a quote', () => {
  it('renders the quote after the draft, focuses the box and highlights it as pasted', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const props = { disabled: false, onSend: async () => true };
    // The same insert object both times: a new object would count as a second insert.
    const insert = { text: 'Alice', n: 1 };
    act(() => root.render(createElement(Composer, { ...props, insert })));
    act(() => root.render(createElement(Composer, { ...props, insert, quote: { text: '> Blocked\n', n: 1 } })));
    const area = host.querySelector('textarea')!;
    expect(area.value).toBe('send 0.001 ETH to Alice \n> Blocked\n');
    expect(document.activeElement).toBe(area);
    expect(host.querySelector('mark')?.textContent).toBe('\n> Blocked\n');
    expect(host.querySelector('#composer-paste-hint')).not.toBeNull();
    act(() => root.unmount());
    host.remove();
  });

  it.each([
    ['quote', '> Blocked\n', '> Blocked\n'],
    ['insert', 'Alice', 'send 0.001 ETH to Alice '],
  ] as const)('keeps the %s when a key is pressed straight after it', async (prop, added, shown) => {
    // Real scheduling, as in the browser: under act every update flushes at once and hides the race.
    const g = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    g.IS_REACT_ACT_ENVIRONMENT = false;
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    // Stands in for App and the Quote button (or a contact): a click sets the prop.
    const Page = () => {
      const [value, setValue] = useState<{ text: string; n: number } | null>(null);
      return createElement('div', null,
        createElement('button', { id: 'quote', onClick: () => setValue({ text: added, n: 1 }) }),
        createElement(Composer, { disabled: false, onSend: async () => true, [prop]: value }));
    };
    const settle = () => new Promise((r) => setTimeout(r, 20));
    try {
      root.render(createElement(Page));
      await settle();
      host.querySelector<HTMLButtonElement>('#quote')!.click();
      // The click's own render runs in a microtask; a key event is a later task, so it comes after that only.
      await Promise.resolve();
      const area = host.querySelector('textarea')!;
      // A key press as the browser sends it: beforeinput (jsdom's has no inputType), the new value, then input.
      area.dispatchEvent(Object.defineProperty(new Event('beforeinput'), 'inputType', { value: 'insertText' }));
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, `${area.value}why?`);
      area.dispatchEvent(new Event('input', { bubbles: true }));
      await settle();
      expect(area.value).toBe(`${shown}why?`);
      // The quote stays pasted and the typed word typed; the contact's name is typed, so nothing is highlighted.
      expect(host.querySelector('mark')?.textContent).toBe(prop === 'quote' ? shown : undefined);
    } finally {
      root.unmount();
      host.remove();
      g.IS_REACT_ACT_ENVIRONMENT = true;
    }
  });
});
