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
});
