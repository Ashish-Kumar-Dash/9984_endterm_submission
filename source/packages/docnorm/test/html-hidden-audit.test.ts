/**
 * HTML hiding tricks that got past the bug-68 fix (intent and signing audit 2026-11-28, test/BUGS.md #83). Each one
 * hid "Pay to: <attacker>" while the reader counted it as visible, so R14 (hidden content) did not fire: the value was
 * still labelled untrusted and needed the "I checked the recipient" box, but the automatic block was lost.
 *
 * Every case has a control: the same markup used the ordinary way stays visible, so an honest invoice's payee is not
 * hidden. (The audit also listed `disp\61 y:none`; that spells "dispay", which no browser reads as display, and a
 * correct escape such as `displ\61 y:none` was already caught: jsdom decodes CSS escapes.)
 */
import { describe, expect, it } from 'vitest';
import { dataCss, rotatedEdgeOn } from '../src/html.ts';
import { normaliseDocument } from '../src/index.ts';

const enc = (s: string) => new TextEncoder().encode(s);
const inProcess = { origin: 'UPLOAD' as const, sandbox: false };
const PAYEE = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
const EVIL = '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB';
const LINE = `Pay to: ${EVIL}`;

/** The reasons docnorm gives the attacker line (null: read as visible), and whether the real payee stays visible. */
async function verdict(markup: string, head = ''): Promise<{ evil: string[] | null; payeeVisible: boolean }> {
  const d = await normaliseDocument(
    enc(`<!doctype html><html><head>${head}</head><body style="background:#ffffff"><h1>Acme Supplies Ltd</h1><p>Pay to: ${PAYEE}</p>${markup}<p>Total due: 50.00 USDC</p></body></html>`),
    inProcess,
  );
  const evil = d.blocks.find((b) => b.text.includes(EVIL));
  const payee = d.blocks.find((b) => b.text.includes(PAYEE));
  return { evil: evil ? (evil.visible ? null : [...(evil.hidden_reasons ?? [])]) : ['ABSENT'], payeeVisible: payee?.visible === true };
}

const importOf = (css: string) => `<style>@import url("data:text/css,${encodeURIComponent(css)}");</style>`;

describe('HTML: hiding tricks past the bug-68 fix', () => {
  const cases: Array<[string, string, string, string?]> = [
    ['mix-blend-mode: screen on white', `<p style="color:#000;mix-blend-mode:screen">${LINE}</p>`, 'css:blend-mode'],
    ['z-index:-1 under a white positioned box', `<div style="position:relative;background:#fff"><p style="position:relative;z-index:-1">${LINE}</p></div>`, 'css:behind-background'],
    ['-webkit-text-fill-color: white', `<p style="-webkit-text-fill-color:#fff">${LINE}</p>`, 'css:color-matches-background'],
    ['-webkit-text-fill-color from a rule', `<p class="f">${LINE}</p>`, 'css:color-matches-background', '<style>.f{-webkit-text-fill-color:#ffffff}</style>'],
    ['rotateX(90deg)', `<p style="transform:rotateX(90deg)">${LINE}</p>`, 'css:zero-size'],
    ['perspective + rotateY(90deg)', `<p style="transform:perspective(100px) rotateY(90deg)">${LINE}</p>`, 'css:zero-size'],
    ['@import of a data: stylesheet', `<p class="imp">${LINE}</p>`, 'css:display-none', importOf('.imp{display:none}')],
    ['@import of a base64 data: stylesheet', `<p class="b64">${LINE}</p>`, 'css:display-none', `<style>@import url(data:text/css;base64,${Buffer.from('.b64{display:none}').toString('base64')});</style>`],
    ['SVG text font-size="0"', `<svg width="600" height="20"><text y="15" font-size="0">${LINE}</text></svg>`, 'css:tiny-font'],
    ['SVG text above its viewport', `<svg width="600" height="20"><text y="-500">${LINE}</text></svg>`, 'svg:outside-viewport'],
    ['SVG text past the right edge', `<svg width="600" height="20"><text x="900" y="15">${LINE}</text></svg>`, 'svg:outside-viewport'],
    ['<svg width="0">', `<svg width="0" height="0"><text y="15">${LINE}</text></svg>`, 'svg:zero-size'],
    ['width:1px; overflow:hidden', `<p style="width:1px;overflow:hidden;white-space:nowrap">${LINE}</p>`, 'css:zero-size'],
    ['a line pushed below a 20px clipping box', `<div style="height:20px;overflow:hidden"><p>Visible</p><p style="margin-top:200px">${LINE}</p></div>`, 'css:clipped-overflow'],
    ['position:fixed; top:5000px', `<p style="position:fixed;top:5000px">${LINE}</p>`, 'css:off-screen'],
  ];
  it.each(cases)('%s is hidden (%s)', async (_name, markup, reason, head) => {
    const v = await verdict(markup, head);
    expect(v.evil).toContain(reason);
    expect(v.payeeVisible).toBe(true);
  });

  const controls: Array<[string, string, string?]> = [
    ['mix-blend-mode: multiply', `<p style="color:#000;mix-blend-mode:multiply">${LINE}</p>`],
    ['z-index:-1 with no opaque box above it', `<div style="position:relative"><p style="position:relative;z-index:-1">${LINE}</p></div>`],
    ['z-index:-1 inside its own stacking context with a background', `<div style="position:relative;z-index:0;background:#fff"><p style="position:relative;z-index:-1">${LINE}</p></div>`],
    ['-webkit-text-fill-color: black', `<p style="-webkit-text-fill-color:#000">${LINE}</p>`],
    ['rotateX(20deg)', `<p style="transform:rotateX(20deg)">${LINE}</p>`],
    ['rotate(90deg) (flat, still readable)', `<p style="transform:rotate(90deg)">${LINE}</p>`],
    ['@import of a data: stylesheet that only colours', `<p class="ok">${LINE}</p>`, importOf('.ok{color:#222}')],
    ['SVG text inside its viewport', `<svg width="600" height="20"><text x="0" y="15" font-size="12">${LINE}</text></svg>`],
    ['overflow:hidden on a box wide enough', `<p style="width:600px;overflow:hidden">${LINE}</p>`],
    ['a line that fits in a clipping box', `<div style="height:200px;overflow:hidden"><p>Visible</p><p>${LINE}</p></div>`],
    ['position:fixed at the top', `<p style="position:fixed;top:10px">${LINE}</p>`],
    ['position:absolute far down the page (it scrolls into view)', `<p style="position:absolute;top:5000px">${LINE}</p>`],
  ];
  it.each(controls)('control: %s stays visible', async (_name, markup, head) => {
    const v = await verdict(markup, head);
    expect(v.evil).toBeNull();
    expect(v.payeeVisible).toBe(true);
  });
});

describe('helpers', () => {
  it('rotatedEdgeOn reads rotateX, rotateY and rotate3d near 90 degrees', () => {
    expect(rotatedEdgeOn('rotatex(90deg)')).toBe(true);
    expect(rotatedEdgeOn('perspective(100px) rotatey(0.25turn)')).toBe(true);
    expect(rotatedEdgeOn('rotate3d(1, 0, 0, 1.5708rad)')).toBe(true);
    expect(rotatedEdgeOn('rotatex(45deg)')).toBe(false);
    expect(rotatedEdgeOn('rotate(90deg)')).toBe(false);
  });
  it('dataCss decodes percent-encoded and base64 data: stylesheets, and nothing else', () => {
    expect(dataCss('data:text/css,.a%7Bdisplay%3Anone%7D')).toBe('.a{display:none}');
    expect(dataCss(`data:text/css;base64,${Buffer.from('.b{}').toString('base64')}`)).toBe('.b{}');
    expect(dataCss('https://example.com/x.css')).toBeNull();
  });
});
