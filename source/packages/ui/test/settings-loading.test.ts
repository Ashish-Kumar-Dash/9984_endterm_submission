// @vitest-environment jsdom
// The Settings panel and its Session permissions section while their first load is pending, and when it fails.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Permissions, Settings } from '../app/Settings.tsx';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const VIEW = { session_address: null, session_balance_wei: null, grant_via: 'TYPED_DATA', delegator_ready: true, account: null, permissions: [], available_this_period: null };
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

const retry = (host: HTMLElement) => [...host.querySelectorAll('button')].find((b) => b.textContent === 'Try again')!;

afterEach(() => { vi.unstubAllGlobals(); });

describe('Settings loading', () => {
  it('shows the chain loader while pending, then an error with retry instead of an empty panel', async () => {
    const pending: ((r: Response) => void)[] = [];
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((r) => pending.push(r))));
    const host = document.createElement('div');
    const root = createRoot(host);
    const props = { token: 't', open: true, onClose: () => {}, onNewConversation: () => {}, theme: 'light' as const, onToggleTheme: () => {}, gas: 'medium' as const, onGas: () => {} };
    await act(async () => { root.render(createElement(Settings, props)); });
    expect(host.querySelector('[aria-busy="true"] [role="status"]')?.textContent).toContain('Loading settings…');

    await act(async () => { pending[0]!(reply(500, {})); });
    expect(host.querySelector('[aria-busy]')).toBeNull();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Could not reach the local server.');

    await act(async () => { retry(host).click(); });
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector('[aria-busy="true"] [role="status"]')?.textContent).toContain('Loading settings…');
    act(() => root.unmount());
  });
});

describe('Session permissions loading', () => {
  it('shows a loading status while pending, an error with retry on failure, then the list', async () => {
    const pending: ((r: Response) => void)[] = [];
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((r) => pending.push(r))));
    const host = document.createElement('div');
    const root = createRoot(host);
    await act(async () => { root.render(createElement(Permissions, { token: 't', onAppRequest: () => {} })); });

    expect(host.querySelector('[aria-busy="true"] [role="status"]')?.textContent).toContain('Loading session permissions…');

    await act(async () => { pending[0]!(reply(500, {})); });
    expect(host.querySelector('[role="status"]')).toBeNull();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Could not read the permissions.');

    await act(async () => { retry(host).click(); });
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector('[role="status"]')?.textContent).toContain('Loading session permissions…');

    await act(async () => { pending[1]!(reply(200, VIEW)); });
    expect(host.querySelector('[aria-busy]')).toBeNull();
    expect(host.textContent).toContain('No live permission.');
    act(() => root.unmount());
  });
});
