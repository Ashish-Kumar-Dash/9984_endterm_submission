// @vitest-environment jsdom
/** A contact's name in the message box: a space follows it, and a space or punctuation typed next takes its place. */
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { Composer } from '../app/Composer.tsx';
import { SAMPLE, dropAutoSpace, withName } from '../app/contact-insert.ts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('withName', () => {
  it('puts the sample around the name in an empty box, and a space after the name', () => {
    expect(withName('', 'Alice')).toBe(`${SAMPLE}Alice `);
  });

  it('adds after typed text with one space between, and a space after', () => {
    expect(withName('pay', 'Alice')).toBe('pay Alice ');
    expect(withName('pay ', 'Alice')).toBe('pay Alice ');
  });
});

describe('dropAutoSpace', () => {
  const prev = 'pay Alice ';
  const at = prev.length - 1;

  it('lets punctuation or a space take the place of the space after the name', () => {
    for (const c of [',', '.', '!', '?', ';', ':', ')', ' ']) expect(dropAutoSpace(prev, `${prev}${c}`, at, 'insertText')).toBe(`pay Alice${c}`);
  });

  it('keeps the space before a word, and leaves every other edit alone', () => {
    expect(dropAutoSpace(prev, `${prev}r`, at, 'insertText')).toBe('pay Alice r');
    expect(dropAutoSpace(prev, 'pay Alice', at, 'insertText')).toBe('pay Alice');
    expect(dropAutoSpace(prev, `,${prev}`, at, 'insertText')).toBe(`,${prev}`);
    expect(dropAutoSpace(prev, `${prev},,`, at, 'insertText')).toBe(`${prev},,`);
    // The space is no longer where it was (the box changed since): nothing to replace.
    expect(dropAutoSpace('pay Alice', 'pay Alice,', at, 'insertText')).toBe('pay Alice,');
  });

  it('swaps however the character arrives: a key, Enter, a paste, a drop, an IME commit or autocomplete', () => {
    expect(dropAutoSpace(prev, `${prev}.`, at, 'insertLineBreak')).toBe('pay Alice.');
    for (const t of ['insertFromPaste', 'insertFromDrop', 'insertCompositionText', 'insertReplacementText', undefined]) expect(dropAutoSpace(prev, `${prev},`, at, t)).toBe('pay Alice,');
  });
});

describe('Composer with a contact name', () => {
  const setup = (insert: { text: string; n: number } | null = { text: 'Alice', n: 1 }) => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const render = (i: typeof insert) => act(() => root.render(createElement(Composer, { disabled: false, onSend: async () => true, insert: i })));
    render(insert);
    const area = host.querySelector('textarea')!;
    const edit = (inputType: string) => (c: string) => act(() => {
      area.dispatchEvent(Object.defineProperty(new Event('beforeinput'), 'inputType', { value: inputType }));
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, `${area.value}${c}`);
      area.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const key = (k: string) => act(async () => { area.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true })); });
    const done = () => { act(() => root.unmount()); host.remove(); };
    return { host, area, render, type: edit('insertText'), paste: edit('insertFromPaste'), key, done };
  };

  it('goes on as the next word', () => {
    const { area, type, done } = setup();
    expect(area.value).toBe(`${SAMPLE}Alice `);
    type('r');
    expect(area.value).toBe(`${SAMPLE}Alice r`);
    done();
  });

  it('puts a comma straight after the name, and only the first key replaces the space', () => {
    const { area, type, done } = setup();
    type(',');
    expect(area.value).toBe(`${SAMPLE}Alice,`);
    type(' ');
    type(' ');
    expect(area.value).toBe(`${SAMPLE}Alice,  `);
    done();
  });

  it('puts a pasted comma straight after the name, and marks only the comma pasted', () => {
    const { host, area, paste, done } = setup();
    paste(',');
    expect(area.value).toBe(`${SAMPLE}Alice,`);
    expect([...host.querySelectorAll('mark')].map((m) => m.textContent)).toEqual([',']);
    done();
  });

  // Review probe: the space after a name sent earlier must not swallow the space at the end of Tab's sample.
  it('forgets the space after a name once the message is sent, or Tab fills the box', async () => {
    const { area, render, type, key, done } = setup(null);
    type('pay');
    render({ text: 'Bob Smithsons', n: 1 });
    expect(area.value).toBe('pay Bob Smithsons ');
    await key('Enter');
    expect(area.value).toBe('');
    await key('Tab');
    expect(area.value).toBe(SAMPLE);
    type(',');
    expect(area.value).toBe(`${SAMPLE},`);
    done();
  });
});
