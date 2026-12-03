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
    expect(host.textContent).toContain('0 ms');
    const timedTurn = {
      ...turn,
      events: [
        { seq: 1, event: 'intake', ts: '2026-12-03T10:00:00.000Z', stub: false, data: {}, batch: 0 },
        { seq: 2, event: 'policy.verdict', ts: '2026-12-03T10:00:28.465Z', stub: false, data: {}, batch: 0 },
      ],
    } as unknown as Turn;
    act(() => root.render(createElement(Trace, { turn: timedTurn })));
    expect(host.textContent).toContain('turn-1'.slice(0, 8));
    expect(host.textContent).toContain('28465 ms');
    act(() => root.render(createElement(Trace, { turn: null })));
    expect(host.textContent).toContain('0 ms');
    expect(host.textContent).not.toContain('28465 ms');
    expect(errors).toEqual([]);
    act(() => root.unmount());
  });
});
