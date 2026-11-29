// @vitest-environment jsdom
// The pipeline panel calls the same hooks whether or not a request is open. Before the fix, `useStageProgression` ran
// only after the "no request yet" early return, so sending the first message crashed the panel with "Rendered more
// hooks than during the previous render".
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Turn } from '../app/App.tsx';
import { Trace } from '../app/Trace.tsx';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const turn = { id: 'turn-1', segments: [], events: [], view: null, running: false, error: null } as unknown as Turn;

describe('Trace hooks', () => {
  afterEach(() => vi.restoreAllMocks());

  it('renders a request after the empty state without changing the hook order', () => {
    const errors: unknown[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a) => { errors.push(a); });
    const host = document.createElement('div');
    const root = createRoot(host);
    act(() => root.render(createElement(Trace, { turn: null })));
    act(() => root.render(createElement(Trace, { turn })));
    expect(host.textContent).toContain('turn-1'.slice(0, 8));
    act(() => root.render(createElement(Trace, { turn: null })));
    expect(errors).toEqual([]);
    act(() => root.unmount());
  });
});
