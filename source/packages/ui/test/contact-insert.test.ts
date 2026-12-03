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
    for (const c of [',', '.', '!', '?', ';', ':', ')', ' ']) expect(dropAutoSpace(prev, `${prev}${c}`, at)).toBe(`pay Alice${c}`);
  });

  it('keeps the space before a word, and leaves every other edit alone', () => {
    expect(dropAutoSpace(prev, `${prev}r`, at)).toBe('pay Alice r');
    expect(dropAutoSpace(prev, 'pay Alice', at)).toBe('pay Alice');
    expect(dropAutoSpace(prev, `,${prev}`, at)).toBe(`,${prev}`);
    expect(dropAutoSpace(prev, `${prev},,`, at)).toBe(`${prev},,`);
    // The space is no longer where it was (the box changed since): nothing to replace.
    expect(dropAutoSpace('pay Alice', 'pay Alice,', at)).toBe('pay Alice,');
  });
});

describe('Composer with a contact name', () => {
  const setup = () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    act(() => root.render(createElement(Composer, { disabled: false, onSend: async () => true, insert: { text: 'Alice', n: 1 } })));
    const area = host.querySelector('textarea')!;
    const type = (c: string) => act(() => {
      area.dispatchEvent(Object.defineProperty(new Event('beforeinput'), 'inputType', { value: 'insertText' }));
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, `${area.value}${c}`);
      area.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const done = () => { act(() => root.unmount()); host.remove(); };
    return { area, type, done };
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
});
