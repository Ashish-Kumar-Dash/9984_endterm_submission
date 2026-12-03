// @vitest-environment jsdom
// Guards against the blank-page class of bug (PR #215): every UI component follows React's rules of hooks (checked by
// oxlint), and a render error shows a message in place of the part that failed instead of unmounting the app.
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { ErrorBoundary } from '../app/ErrorBoundary.tsx';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const appDir = join(import.meta.dirname, '..', 'app');

describe('UI crash guards', () => {
  it('no component breaks the rules of hooks (oxlint react/rules-of-hooks)', () => {
    const bin = join(dirname(createRequire(import.meta.url).resolve('oxlint/package.json')), 'bin', 'oxlint');
    // oxlint exits non-zero on any violation; execFileSync then throws with the report in stdout.
    try {
      execFileSync(process.execPath, [bin, '--react-plugin', '-A', 'all', '-D', 'react/rules-of-hooks', appDir], { encoding: 'utf8' });
    } catch (e) {
      expect.fail(`rules-of-hooks violations:\n${String((e as { stdout?: string }).stdout ?? e)}`);
    }
  });

  it('a component that throws while rendering leaves a message, not a blank page', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const Boom = (): never => { throw new Error('boom'); };
    const host = document.createElement('div');
    const root = createRoot(host);
    act(() => root.render(createElement('div', null, createElement('p', null, 'chat stays'), createElement(ErrorBoundary, { label: 'pipeline panel', children: createElement(Boom) }))));
    expect(host.textContent).toContain('chat stays');
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('The pipeline panel hit an error');
    act(() => root.unmount());
    vi.restoreAllMocks();
  });

  it('the chat renders with Quote, and selecting reply text offers it while user text does not', async () => {
    const { Thread } = await import('../app/Chat.tsx');
    // jsdom has no layout: scrolling the chat column is a no-op here.
    Element.prototype.scrollTo ??= () => {};
    const turn = { id: 't1', segments: [{ text: 'send 1 ETH', pasted: false }], events: [], view: null, running: false, error: 'The address is new to you.' };
    const quotes: string[] = [];
    const noop = () => {};
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    act(() => root.render(createElement(Thread, {
      turns: [turn], selected: null, session: null, onSelect: noop, onAct: noop, onAnswerHash: noop, onAnswerFx: noop,
      onAnswerClarification: noop, onSuggest: noop, onConnect: noop, onLocal: noop, onQuote: (q: string) => quotes.push(q),
    } as never)));
    const select = (node: Node) => act(() => {
      const r = document.createRange();
      r.selectNodeContents(node);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(r);
      document.dispatchEvent(new Event('selectionchange'));
    });
    const quoteButton = () => [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Quote'));
    const reply = [...host.querySelectorAll('[data-quotable] *')].find((e) => e.textContent === 'The address is new to you.')!;
    select(reply);
    expect(quoteButton()).toBeDefined();
    act(() => quoteButton()!.click());
    expect(quotes).toEqual(['> The address is new to you.\n']);
    const user = [...host.querySelectorAll('p')].find((e) => e.textContent === 'send 1 ETH')!;
    select(user);
    expect(quoteButton()).toBeUndefined();
    act(() => root.unmount());
    host.remove();
  });

  it('the chat renders a balance answer, and a failed read, without throwing', async () => {
    const { Thread } = await import('../app/Chat.tsx');
    Element.prototype.scrollTo ??= () => {};
    const answer = { account: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8', rows: [{ symbol: 'USDC', decimals: 6, amount: '12500000' }, { symbol: 'WETH', decimals: 18, amount: null }], failed: false, network: 'Foundry Anvil Local' };
    const turn = (id: string, balance_answer: unknown) => ({ id, segments: [{ text: 'what is my USDC balance?', pasted: false }], events: [], running: false, view: { state: 'EXPLAINED', lookalike: [], balance_answer } });
    const noop = () => {};
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    act(() => root.render(createElement(Thread, {
      turns: [turn('b1', answer), turn('b2', { ...answer, rows: null, failed: true })], selected: null, session: null, onSelect: noop, onAct: noop,
      onAnswerHash: noop, onAnswerFx: noop, onAnswerClarification: noop, onSuggest: noop, onConnect: noop, onLocal: noop, onQuote: noop,
    } as never)));
    expect(host.textContent).toContain('12.5 USDC');
    expect(host.textContent).toContain('WETH could not be read');
    expect(host.textContent).toContain('node did not answer');
    act(() => root.unmount());
    host.remove();
  });
});
