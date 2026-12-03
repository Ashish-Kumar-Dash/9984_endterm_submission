// @vitest-environment jsdom
// The "Privacy receipt" under a finished request (app/PrivacyReceipt.tsx): malformed audit events never blank the chat.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { PrivacyReceipt } from '../app/PrivacyReceipt.tsx';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('PrivacyReceipt crash guard', () => {
  it('renders malformed events without throwing', () => {
    const host = document.createElement('div');
    const root = createRoot(host);
    const junk = [null, 7, 'x', {}, { event: 'egress' }, { event: 'egress', data: { where: 'remote', methods: 'nope', reads: [1, 2] } }, { event: 'on_chain', data: { public_fields: [null] } }];
    act(() => root.render(createElement(PrivacyReceipt, { events: junk })));
    expect(host.querySelector('[data-testid="privacy-receipt"]')?.textContent).toContain('Privacy receipt');
    act(() => root.render(createElement(PrivacyReceipt, { events: [] })));
    expect(host.textContent).toContain('nothing left this machine');
    act(() => root.unmount());
  });
});
