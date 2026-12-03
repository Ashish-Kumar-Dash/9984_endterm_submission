// Every text colour the privacy receipt (app/PrivacyReceipt.tsx) uses meets WCAG AA (4.5:1) on the page and on the
// receipt's raised box, in the light and the dark theme. The colours are read from app/styles.css, so a token change
// that dims the receipt fails here.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('../app/styles.css', import.meta.url), 'utf8');
const tsx = readFileSync(new URL('../app/PrivacyReceipt.tsx', import.meta.url), 'utf8');

/** The custom properties of the first block that opens with `selector {`. */
function tokens(selector: string): Record<string, string> {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`no block ${selector}`);
  const body = css.slice(start, css.indexOf('}', start));
  return Object.fromEntries([...body.matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})\b/g)].map((m) => [m[1]!, m[2]!]));
}

const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};

const THEMES = { light: tokens(':root'), dark: tokens(":root[data-theme='dark']") };
const used = [...new Set([...tsx.matchAll(/\btext-(ink(?:-[23])?|ok|warn|bad)\b/g)].map((m) => m[1]!))];

describe('privacy receipt contrast', () => {
  it('uses theme colours only', () => {
    expect(used.length).toBeGreaterThan(0);
    expect(tsx).not.toMatch(/text-\[#|style=\{\{[^}]*color/);
  });

  it.each(Object.entries(THEMES))('%s theme: every receipt text colour is at least 4.5:1 on the page and on the box', (_, t) => {
    for (const name of used) {
      for (const ground of ['bg', 'raised']) {
        expect(contrast(t[name]!, t[ground]!), `${name} on ${ground}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('the dark theme in the media query matches the explicit dark theme', () => {
    const media = css.slice(css.indexOf('@media (prefers-color-scheme: dark)'));
    const block = media.slice(media.indexOf('{', media.indexOf(':root')) + 1, media.indexOf('}'));
    const auto = Object.fromEntries([...block.matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})\b/g)].map((m) => [m[1]!, m[2]!]));
    for (const name of [...used, 'bg', 'raised']) expect(auto[name], name).toBe(THEMES.dark[name]);
  });
});
