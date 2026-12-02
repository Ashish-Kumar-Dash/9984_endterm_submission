// @vitest-environment jsdom
// BUGS #41: the confirm screen for a correction, an explain request or a hedge says what the user's words were and keeps
// Sign disabled until the separate "Yes, send it" box is ticked; the box's answer goes to /api/confirm as `words_ack`.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import type { View, WordsCheckView } from '../app/api.ts';
import type { Turn } from '../app/App.tsx';
import { Confirm, wordsNotice } from '../app/Chat.tsx';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const turn = { id: 'req-1', segments: [], events: [], view: null, running: false, error: null } as unknown as Turn;
const pending = (words_check?: WordsCheckView): NonNullable<View['pending']> => ({
  digest: `0x${'ab'.repeat(32)}`,
  render_model: {
    fields: [{ key: 'amount', canonical: '5', display: '5 USDC', source: { kind: 'USER' }, untrusted: false }],
    warnings: [], assertions_plain: [], public_disclosure: ['amount'], confirmation: 'NORMAL',
    ...(words_check ? { words_check } : {}),
  } as NonNullable<View['pending']>['render_model'],
});

function mount(p: NonNullable<View['pending']>) {
  const onAct = vi.fn();
  const host = document.createElement('div');
  const root = createRoot(host);
  act(() => root.render(createElement(Confirm, { turn, pending: p, verdict: null, metamask: false, canSign: true, unverifiedWallet: null, onAct, approval: null })));
  const sign = [...host.querySelectorAll('button')].find((b) => b.textContent?.startsWith('Sign'))!;
  return { host, root, onAct, sign };
}

describe('confirm screen words check', () => {
  it('shows the notice with the words, and Sign waits for "Yes, send it"', () => {
    const { host, root, onAct, sign } = mount(pending({ kind: 'HEDGE', words: 'maybe' }));
    expect(host.querySelector('[aria-label="Your words"]')?.textContent).toContain('Your message sounded unsure (“maybe”)');
    expect(sign.disabled).toBe(true);
    const box = host.querySelector<HTMLInputElement>('[aria-label="Your words"] input[type="checkbox"]')!;
    expect(box.closest('label')?.textContent).toContain('Yes, send it');
    act(() => box.click());
    expect(sign.disabled).toBe(false);
    act(() => sign.click());
    expect(onAct).toHaveBeenCalledWith(turn, 'confirm', expect.objectContaining({ words_ack: true }));
    act(() => root.unmount());
  });

  it('a request without it signs with one press, and sends words_ack false', () => {
    const { host, root, onAct, sign } = mount(pending());
    expect(host.querySelector('[aria-label="Your words"]')).toBeNull();
    expect(sign.disabled).toBe(false);
    act(() => sign.click());
    expect(onAct).toHaveBeenCalledWith(turn, 'confirm', expect.objectContaining({ words_ack: false }));
    act(() => root.unmount());
  });

  it('each kind has its own sentence', () => {
    expect(wordsNotice({ kind: 'CORRECTION', words: 'actually' })).toMatch(/^Your message corrected itself \(“actually”\)/);
    expect(wordsNotice({ kind: 'EXPLAIN', words: 'dry run' })).toMatch(/^Your message asked to explain, simulate or estimate this \(“dry run”\), not to send it/);
    expect(wordsNotice({ kind: 'HEDGE', words: '' })).toMatch(/^Your message sounded unsure, so/);
  });
});
