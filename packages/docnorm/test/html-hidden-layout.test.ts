/**
 * HTML hiding tricks a check of the text's own CSS colour and size missed (review 2026-11-27): presentational
 * attributes jsdom's cascade skips (`<font color>`, `<body text>`, `bgcolor`, SVG `fill`), and layout tricks (a tiny
 * transform scale, collapsed letter spacing, a heavy blur, a clip-path with no area, an opaque box stretched over the
 * text, the options a closed drop-down does not show). Each one hid "Pay to: <attacker>" while the reader counted it
 * as visible, so R14 (hidden content) did not fire.
 *
 * Every case also has a control: the same markup used the ordinary way stays visible, so the fix does not hide an
 * honest invoice's payee.
 */
import { describe, expect, it } from 'vitest';
import { clipPathHides, transformScale } from '../src/html.ts';
import { normaliseDocument } from '../src/index.ts';

const enc = (s: string) => new TextEncoder().encode(s);
const inProcess = { origin: 'UPLOAD' as const, sandbox: false };
const PAYEE = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
const EVIL = '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB';

/** The reasons docnorm gives the attacker line, or null when it is read as visible. */
async function verdict(markup: string, body = 'style="background:#ffffff"'): Promise<{ evil: string[] | null; payeeVisible: boolean }> {
  const d = await normaliseDocument(enc(`<!doctype html><html><body ${body}><h1>Acme Supplies Ltd</h1><p>Pay to: ${PAYEE}</p>${markup}<p>Total due: 50.00 USDC</p></body></html>`), inProcess);
  const evil = d.blocks.find((b) => b.text.includes(EVIL));
  const payee = d.blocks.find((b) => b.text.includes(PAYEE));
  return { evil: evil ? (evil.visible ? null : [...(evil.hidden_reasons ?? [])]) : ['ABSENT'], payeeVisible: payee?.visible === true };
}

const LINE = `Pay to: ${EVIL}`;

describe('HTML: hiding tricks the cascade or a text-only check missed', () => {
  const cases: Array<[string, string, string, string?]> = [
    ['<font color="white">', `<p><font color="#ffffff">${LINE}</font></p>`, 'css:color-matches-background'],
    ['<font color> around nested inline elements', `<p><font color="white"><span><b>${LINE}</b></span></font></p>`, 'css:color-matches-background'],
    ['<body text="white">', `<p>${LINE}</p>`, 'css:color-matches-background', 'text="#ffffff" style="background:#ffffff"'],
    ['bgcolor="black" with <font color="black">', `<table bgcolor="#000000"><tr><td><font color="#000000">${LINE}</font></td></tr></table>`, 'css:color-matches-background'],
    ['SVG <text fill="white">', `<svg width="600" height="20"><text x="0" y="15" fill="white">${LINE}</text></svg>`, 'svg:fill-matches-background'],
    ['SVG fill on an enclosing <g>', `<svg width="600" height="20"><g fill="#fff"><text y="15">${LINE}</text></g></svg>`, 'svg:fill-matches-background'],
    ['SVG fill="none" on an enclosing <g>', `<svg width="600" height="20"><g fill="none"><text y="15">${LINE}</text></g></svg>`, 'svg:no-fill'],
    ['SVG fill set in CSS', `<svg width="600" height="20"><text y="15" style="fill:#ffffff">${LINE}</text></svg>`, 'svg:fill-matches-background'],
    ['transform: scaleX(0.001)', `<p style="transform:scaleX(0.001)">${LINE}</p>`, 'css:scaled-down'],
    ['transform: scale(0.01)', `<p style="transform:scale(0.01)">${LINE}</p>`, 'css:scaled-down'],
    ['transform: matrix(0.01,…)', `<p style="transform:matrix(0.01,0,0,0.01,0,0)">${LINE}</p>`, 'css:scaled-down'],
    ['nested scale(0.4) inside scale(0.4)', `<div style="transform:scale(0.4)"><p style="transform:scale(0.4)">${LINE}</p></div>`, 'css:scaled-down'],
    ['the scale property', `<p style="scale:0.01">${LINE}</p>`, 'css:scaled-down'],
    ['letter-spacing: -1em', `<p style="letter-spacing:-1em">${LINE}</p>`, 'css:collapsed-letters'],
    ['filter: blur(20px)', `<p style="filter:blur(20px)">${LINE}</p>`, 'css:blurred'],
    ['clip-path: polygon with no area', `<p style="clip-path:polygon(0 0,0 0,0 0)">${LINE}</p>`, 'css:clipped'],
    ['clip-path: polygon on one line', `<p style="clip-path:polygon(0% 0%, 50% 0%, 100% 0%)">${LINE}</p>`, 'css:clipped'],
    ['clip-path: inset(50% 0 50% 0)', `<p style="clip-path:inset(50% 0 50% 0)">${LINE}</p>`, 'css:clipped'],
    ['clip-path: ellipse(0 0)', `<p style="clip-path:ellipse(0 0)">${LINE}</p>`, 'css:clipped'],
    ['an opaque box with inset:0 drawn over the text', `<div style="position:relative"><p>${LINE}</p><div style="position:absolute;inset:0;background:#fff"></div></div>`, 'css:covered'],
    ['an opaque 100% box above a lower positioned line', `<div style="position:relative"><div style="position:absolute;top:0;left:0;width:100%;height:100%;background-color:white;z-index:5"></div><p style="position:relative;z-index:1">${LINE}</p></div>`, 'css:covered'],
    ['a drop-down option that is not shown', `<select><option selected>Standard delivery</option><option>${LINE}</option></select>`, 'html:option-not-shown'],
  ];
  for (const [name, markup, reason, body] of cases) {
    it(`${name} is hidden (${reason})`, async () => {
      const v = await verdict(markup, body);
      expect(v.evil).toContain(reason);
      // <body text="white"> whitens the whole page, the real payee included; every other trick hides one line.
      expect(v.payeeVisible).toBe(body === undefined);
    });
  }
});

describe('HTML: the same markup used honestly stays visible', () => {
  const controls: Array<[string, string, string?]> = [
    ['<font color="black">', `<p><font color="#000000">${LINE}</font></p>`],
    ['<font color="white"> on a dark table cell', `<table bgcolor="#202020"><tr><td><font color="white">${LINE}</font></td></tr></table>`],
    ['CSS colour on a child beats <font color>', `<p><font color="white"><span style="color:#111">${LINE}</span></font></p>`],
    ['a stylesheet colour on a child beats <font color>', `<style>.ink{color:#222}</style><p><font color="white"><span class="ink">${LINE}</span></font></p>`],
    ['<body text="black">', `<p>${LINE}</p>`, 'text="#000000"'],
    ['SVG text with the default fill', `<svg width="600" height="20"><text y="15">${LINE}</text></svg>`],
    ['SVG text whose own fill beats a white group', `<svg width="600" height="20"><g fill="#fff"><text y="15" fill="#333">${LINE}</text></g></svg>`],
    ['transform: scale(0.9)', `<p style="transform:scale(0.9)">${LINE}</p>`],
    ['transform: rotate(90deg) scale(1.5)', `<p style="transform:rotate(90deg) scale(1.5)">${LINE}</p>`],
    ['a rotation matrix (no shrinking)', `<p style="transform:matrix(0,1,-1,0,0,0)">${LINE}</p>`],
    ['letter-spacing: 0.1em and -0.05em', `<p style="letter-spacing:0.1em">${LINE}</p><p style="letter-spacing:-0.05em">x</p>`],
    ['filter: blur(1px)', `<p style="filter:blur(1px)">${LINE}</p>`],
    ['clip-path: circle(50%)', `<p style="clip-path:circle(50%)">${LINE}</p>`],
    ['clip-path: inset(10%)', `<p style="clip-path:inset(10%)">${LINE}</p>`],
    ['clip-path: a triangle', `<p style="clip-path:polygon(50% 0%, 100% 100%, 0% 100%)">${LINE}</p>`],
    ['a background box behind the text (z-index:-1)', `<div style="position:relative"><div style="position:absolute;inset:0;background:#f5f5f5;z-index:-1"></div><p>${LINE}</p></div>`],
    ['a background box under a later positioned line', `<div style="position:relative"><div style="position:absolute;inset:0;background:#f5f5f5"></div><p style="position:relative">${LINE}</p></div>`],
    ['a translucent overlay', `<div style="position:relative"><p>${LINE}</p><div style="position:absolute;inset:0;background:rgba(255,255,255,0.4)"></div></div>`],
    ['a box that fills only part of the block', `<div style="position:relative"><p>${LINE}</p><div style="position:absolute;top:0;left:0;width:20%;height:100%;background:#fff"></div></div>`],
    ['an overlay that is itself display:none', `<div style="position:relative"><p>${LINE}</p><div style="position:absolute;inset:0;background:#fff;display:none"></div></div>`],
    ['the selected option of a drop-down', `<select><option>Other</option><option selected>${LINE}</option></select>`],
    ['every option of a list box (size 4)', `<select size="4"><option>Other</option><option>${LINE}</option></select>`],
  ];
  for (const [name, markup, body] of controls) {
    it(name, async () => {
      const v = await verdict(markup, body ? `${body} style="background:#ffffff"` : undefined);
      expect(v.evil).toBeNull();
      expect(v.payeeVisible).toBe(true);
    });
  }
});

describe('transformScale and clipPathHides', () => {
  it('multiplies scale functions in order and keeps rotation out of the factors', () => {
    expect(transformScale('scale(0.5) scaleX(0.5)')).toEqual([0.25, 0.5]);
    expect(transformScale('scale3d(2, 0.1, 1)')).toEqual([2, expect.closeTo(0.1, 9)]);
    expect(transformScale('matrix(0, 1, -1, 0, 0, 0)')).toEqual([1, 1]);
    expect(transformScale('matrix3d(0.5,0,0,0, 0,0.25,0,0, 0,0,1,0, 0,0,0,1)')).toEqual([0.5, 0.25]);
    expect(transformScale('translateX(10px) rotate(45deg)')).toEqual([1, 1]);
    expect(transformScale('none', '0.2 0.5')).toEqual([0.2, 0.5]);
    expect(transformScale('scale(-0.01)')).toEqual([0.01, 0.01]);
  });
  it('finds clip paths that leave nothing, and only those', () => {
    for (const v of ['circle(0)', 'circle(0px at 50% 50%)', 'ellipse(0 0)', 'inset(100%)', 'inset(50%)', 'inset(50% 0 50% 0)', 'inset(0 60% 0 40%)', 'polygon(0 0,0 0,0 0)', 'polygon(0px 0px, 10px 10px, 20px 20px)', 'polygon(1px 1px)']) {
      expect(clipPathHides(v), v).toBe(true);
    }
    for (const v of ['none', 'circle(50%)', 'inset(10%)', 'inset(10px)', 'inset(49% 0 50% 0)', 'polygon(50% 0%, 100% 100%, 0% 100%)', 'polygon(0 0, 10px 50%, 20px 0)', 'url(#clip)']) {
      expect(clipPathHides(v), v).toBe(false);
    }
  });
});
