// @vitest-environment jsdom
// The "Independence check" section in Settings (app/Independence.tsx): odd rows from the server never blank Settings.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { IndependenceList } from '../app/Independence.tsx';
import { independenceCheck } from '../app/independence.ts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('IndependenceList crash guard', () => {
  it('renders real rows and an unknown hosting value without throwing', () => {
    const host = document.createElement('div');
    const root = createRoot(host);
    const rows = independenceCheck({
      model: null,
      chain: { local: false, mode: 'PUBLIC_RPC', tor: 'off', accountProofs: false },
      wallet: { kind: 'metamask', route: 'WALLET_DEFAULT', gatewayUrl: 'http://127.0.0.1:8545' },
      livePermissions: 1,
    });
    act(() => root.render(createElement(IndependenceList, { rows })));
    const text = host.querySelector('[data-testid="independence"]')?.textContent ?? '';
    expect(text).toContain('Language model');
    expect(text).toContain('Not running');
    expect(text).toContain('Outside service');
    expect(text).toContain('To remove it:');
    act(() => root.render(createElement(IndependenceList, { rows: [{ part: 'model', title: 'x', hosting: 'WEIRD', now: 'y', remove: null }] as never })));
    expect(host.textContent).toContain('WEIRD');
    act(() => root.unmount());
  });
});
