/**
 * HTML -> blocks (architecture_v2 §5.2b). jsdom with scripts never run and external resources never loaded.
 * Nothing is dropped: text a person would not see keeps its place as a hidden block with the reason(s).
 *
 * Limitation (stated in §10.4): only inline styles and <style> rules apply, and jsdom's cascade is partial.
 * That is acceptable because the viewer shows the de-styled text, so anything missed here is still visible
 * to the user (WYSIWYR). Presentational attributes the cascade skips are read here (`<font color>`, `<body text>`,
 * `bgcolor`, SVG `fill`), and so are the layout tricks a text-only check misses: a tiny transform scale, letters
 * spaced onto each other, a heavy blur, a clip-path with no area, an opaque box stretched over the text, and the
 * options a closed drop-down does not show. Without layout, a cover sized in px and partial overlaps are not seen.
 */
import type { DocFlag } from '@acl/interfaces';
import { JSDOM } from 'jsdom';
import type { Extracted, RawBlock } from './raw.ts';

type Seg = { text: string; reasons: string[] } | 'BREAK' | 'SPACE';

/** Inline boundaries that must not glue words together ("Total" | "50.00" -> "Total 50.00"). */
const SPACE_TAGS = new Set(['TD', 'TH', 'LABEL', 'DT', 'DD', 'BUTTON', 'OPTION']);

const BREAK_TAGS = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BR', 'CAPTION', 'DD', 'DIV', 'DL', 'DT', 'FIELDSET', 'FIGCAPTION',
  'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P',
  'PRE', 'SECTION', 'TABLE', 'TBODY', 'TFOOT', 'THEAD', 'TR', 'UL', 'BODY', 'HTML', 'HEAD',
]);
/** Elements whose text content is never rendered. */
const NON_RENDERED: Record<string, string> = {
  SCRIPT: 'html:script',
  STYLE: 'html:style',
  NOSCRIPT: 'html:noscript',
  TEMPLATE: 'html:template',
  TITLE: 'html:title',
};
/** Attributes whose text is not part of the visible page. */
const TEXT_ATTRS = ['alt', 'title', 'aria-label', 'placeholder'];

const NAMED_COLOURS: Record<string, [number, number, number]> = {
  white: [255, 255, 255], black: [0, 0, 0], red: [255, 0, 0], green: [0, 128, 0], blue: [0, 0, 255],
  gray: [128, 128, 128], grey: [128, 128, 128], silver: [192, 192, 192], whitesmoke: [245, 245, 245],
  snow: [255, 250, 250], ivory: [255, 255, 240], ghostwhite: [248, 248, 255],
};

/** Parse a CSS colour. Returns null if unknown, 'transparent' for fully/near transparent colours. */
export function parseColour(v: string): [number, number, number] | 'transparent' | null {
  const s = v.trim().toLowerCase();
  if (!s) return null;
  if (s === 'transparent') return 'transparent';
  if (NAMED_COLOURS[s]) return NAMED_COLOURS[s];
  let m = /^#([0-9a-f]{3,4})$/.exec(s);
  if (m) {
    const [r, g, b, a] = [...m[1]!].map((c) => parseInt(c + c, 16));
    if (a !== undefined && a / 255 <= 0.1) return 'transparent';
    return [r!, g!, b!];
  }
  m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/.exec(s);
  if (m) {
    if (m[2] && parseInt(m[2], 16) / 255 <= 0.1) return 'transparent';
    return [parseInt(m[1]!.slice(0, 2), 16), parseInt(m[1]!.slice(2, 4), 16), parseInt(m[1]!.slice(4, 6), 16)];
  }
  m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+%?))?\s*\)$/.exec(s);
  if (m) {
    if (m[4] !== undefined) {
      const a = m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
      if (a <= 0.1) return 'transparent';
    }
    return [Number(m[1]), Number(m[2]), Number(m[3])];
  }
  // Modern colour functions jsdom passes through. color(srgb r g b) exactly; lab/lch/oklab/oklch only when grey (no
  // chroma), from the lightness alone: enough for white on white, and a coloured value stays unknown (null).
  const num = (x: string, full: number) => (x.endsWith('%') ? (parseFloat(x) / 100) * full : x === 'none' ? 0 : parseFloat(x));
  const transparent = (a: string | undefined) => a !== undefined && num(a, 1) <= 0.1;
  m = /^color\(\s*srgb\s+([\d.]+%?)\s+([\d.]+%?)\s+([\d.]+%?)\s*(?:\/\s*([\d.]+%?))?\s*\)$/.exec(s);
  if (m) return transparent(m[4]) ? 'transparent' : [num(m[1]!, 1) * 255, num(m[2]!, 1) * 255, num(m[3]!, 1) * 255];
  m = /^(ok)?(lab|lch)\(\s*([\d.]+%?|none)\s+(-?[\d.]+%?|none)\s+(-?[\d.]+%?|none)\s*(?:\/\s*([\d.]+%?))?\s*\)$/.exec(s);
  if (m) {
    if (transparent(m[6])) return 'transparent';
    const ok = m[1] !== undefined;
    const [l, c] = [num(m[3]!, ok ? 1 : 100), m[2] === 'lch' ? num(m[4]!, ok ? 0.4 : 150) : Math.hypot(num(m[4]!, ok ? 0.4 : 125), num(m[5]!, ok ? 0.4 : 125))];
    if (c > (ok ? 0.02 : 5)) return null;
    const y = ok ? l ** 3 : l > 8 ? ((l + 16) / 116) ** 3 : l / 903.3;
    const v = Math.round(255 * Math.min(1, y <= 0.0031308 ? 12.92 * y : 1.055 * y ** (1 / 2.4) - 0.055));
    return [v, v, v];
  }
  return null;
}

/** CSS length in px (px, pt, or unitless 0). Null for relative units we do not resolve. */
function px(v: string): number | null {
  const m = /^(-?[\d.]+)(px|pt)?$/.exec(v.trim().toLowerCase());
  if (!m) return null;
  const n = parseFloat(m[1]!);
  if (m[2] === 'pt') return n * (4 / 3);
  if (m[2] === undefined && n !== 0) return null;
  return n;
}

const colourDistance = (a: [number, number, number], b: [number, number, number]) =>
  Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** Alpha of a CSS colour (1 when none is written, NaN when the value is not a colour this file reads). */
function colourAlpha(v: string): number {
  const s = v.trim().toLowerCase();
  if (s === 'transparent') return 0;
  let m = /^#(?:[0-9a-f]{3}([0-9a-f])|[0-9a-f]{6}([0-9a-f]{2}))$/.exec(s);
  if (m) return parseInt(m[1] ? m[1] + m[1] : m[2]!, 16) / 255;
  m = /^(?:rgba?|hsla?)\([^)]*?[\s,/]([\d.]+%?)\s*\)$/.exec(s);
  if (m && /^(?:rgba|hsla)\(|\//.test(s)) return m[1]!.endsWith('%') ? parseFloat(m[1]!) / 100 : parseFloat(m[1]!);
  return parseColour(s) === null ? NaN : 1;
}

/**
 * How much a CSS `transform` (and the `scale` property) shrinks the element, as [x, y] factors: scale, scaleX,
 * scaleY, scale3d, matrix and matrix3d, multiplied in order. Rotation and skew are kept in the matrix factors (the
 * length of each column), so a rotated element is not read as smaller. Unknown functions count as 1.
 */
export function transformScale(transform: string, scaleProp = ''): [number, number] {
  let sx = 1;
  let sy = 1;
  const nums = (a: string) => a.split(/[\s,]+/).filter(Boolean).map((x) => (x.endsWith('%') ? parseFloat(x) / 100 : parseFloat(x)));
  for (const m of transform.toLowerCase().matchAll(/(scale3d|scalex|scaley|scale|matrix3d|matrix)\(([^)]*)\)/g)) {
    const v = nums(m[2]!);
    if (v.some((x) => Number.isNaN(x))) continue;
    switch (m[1]) {
      case 'scale': sx *= v[0]!; sy *= v[1] ?? v[0]!; break;
      case 'scalex': sx *= v[0]!; break;
      case 'scaley': sy *= v[0]!; break;
      case 'scale3d': sx *= v[0]!; sy *= v[1]!; break;
      case 'matrix': sx *= Math.hypot(v[0]!, v[1]!); sy *= Math.hypot(v[2]!, v[3]!); break;
      case 'matrix3d': sx *= Math.hypot(v[0]!, v[1]!); sy *= Math.hypot(v[4]!, v[5]!); break;
    }
  }
  const p = nums(scaleProp.toLowerCase());
  if (p.length && !p.some((x) => Number.isNaN(x))) {
    sx *= p[0]!;
    sy *= p[1] ?? p[0]!;
  }
  return [Math.abs(sx), Math.abs(sy)];
}

/**
 * A `clip-path` that leaves nothing of the box: a circle or ellipse of radius 0, an inset whose two opposite
 * percentages add up to 100% or more, or a polygon with no area (every point on one line). Lengths in px are judged
 * only where they need no layout (a polygon whose points all use the same unit).
 */
export function clipPathHides(v: string): boolean {
  const s = v.trim().toLowerCase();
  if (/^(?:circle|ellipse)\(\s*0(?:px|%)?(?:\s|\)|$)/.test(s)) return true;
  let m = /^inset\(([^)]*)\)$/.exec(s);
  if (m) {
    const parts = m[1]!.split(/\s+round\s+/)[0]!.trim().split(/\s+/);
    const [t, r = t, b = t, l = r] = parts;
    const pct = (x: string | undefined) => (x && x.endsWith('%') ? parseFloat(x) : NaN);
    return pct(t) + pct(b) >= 100 || pct(l) + pct(r) >= 100;
  }
  m = /^polygon\((?:\s*(?:nonzero|evenodd)\s*,)?([^)]*)\)$/.exec(s);
  if (m) {
    const pts = m[1]!.split(',').map((p) => p.trim().split(/\s+/));
    if (pts.length < 3) return true;
    if (pts.some((p) => p.length !== 2)) return false;
    const unit = (x: string) => /[a-z%]*$/.exec(x)![0] || 'px';
    const units = new Set(pts.flat().map(unit));
    if (pts.every((p) => p.join(' ') === pts[0]!.join(' '))) return true;
    if (units.size !== 1) return false;
    const xy = pts.map((p) => p.map((x) => parseFloat(x)) as [number, number]);
    if (xy.flat().some((x) => Number.isNaN(x))) return false;
    let area = 0;
    for (let i = 0; i < xy.length; i++) {
      const [x1, y1] = xy[i]!;
      const [x2, y2] = xy[(i + 1) % xy.length]!;
      area += x1 * y2 - x2 * y1;
    }
    return Math.abs(area) < 1e-9;
  }
  return false;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
/** Effective font size, in px, below which text is unreadable (also the `css:tiny-font` rule). */
const MIN_READABLE_PX = 4;

export function extractHtml(html: string): Extracted {
  const dom = new JSDOM(html); // defaults: scripts are not run, sub-resources are not loaded
  const win = dom.window;
  const segs: Seg[] = [];
  const flags = new Set<DocFlag>();

  const style = (el: Element) => {
    try {
      return win.getComputedStyle(el);
    } catch {
      return null;
    }
  };
  /** Nearest declared value of a property on the element or an ancestor (manual inheritance). */
  const inherited = (el: Element | null, prop: string): string => {
    for (let e = el; e; e = e.parentElement) {
      const v = style(e)?.getPropertyValue(prop) || (e as HTMLElement).style?.getPropertyValue(prop);
      if (v) return v;
    }
    return '';
  };
  /** A declaration from the element's own style attribute; jsdom's CSS layer drops properties it does not
   *  know (content-visibility, some filter values), so they are read from the attribute text as well. */
  const rawDecl = (el: Element, prop: string): string => {
    const m = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, 'i').exec(el.getAttribute('style') ?? '');
    return m ? m[1]!.trim().toLowerCase() : '';
  };
  /** Every style rule of the document's own sheets, nested @media/@supports rules included. Read once. */
  const rules: Array<{ selector: string; style: CSSStyleDeclaration }> = [];
  const collect = (list: CSSRuleList | undefined) => {
    for (const r of Array.from(list ?? [])) {
      const rule = r as CSSStyleRule & { cssRules?: CSSRuleList };
      if (rule.selectorText && rule.style) rules.push({ selector: rule.selectorText, style: rule.style });
      else if (rule.cssRules) collect(rule.cssRules);
    }
  };
  for (const sheet of Array.from(win.document.styleSheets)) {
    try {
      collect((sheet as CSSStyleSheet).cssRules);
    } catch {
      // an unreadable sheet adds nothing
    }
  }
  /** The element's own CSS (style attribute or a matching rule) sets `prop`, so a presentational attribute on it or a
   *  closer one does not apply (CSS beats presentational hints: HTML §15.3.1, SVG 2 §6.8). */
  const declares = (el: Element, prop: string): boolean => {
    if ((el as HTMLElement).style?.getPropertyValue(prop) || rawDecl(el, prop)) return true;
    return rules.some((r) => {
      try {
        return Boolean(r.style.getPropertyValue(prop)) && el.matches(r.selector);
      } catch {
        return false;
      }
    });
  };
  /**
   * The colour (`color`) or SVG paint (`fill`) the text is drawn in. jsdom's cascade ignores presentational
   * attributes, so `<font color="white">`, `<body text="white">` and SVG `fill="white"` (on the text or any group around
   * it) were read as the default black: white text on white counted as visible (review 2026-11-27). From the element
   * up, the first CSS declaration wins; failing that, the first presentational attribute; failing both, the computed
   * value (default black).
   */
  const presented = (el: Element, prop: 'color' | 'fill'): string => {
    for (let e: Element | null = el; e; e = e.parentElement) {
      if (declares(e, prop)) return style(e)?.getPropertyValue(prop) || rawDecl(e, prop);
      const tag = e.tagName.toUpperCase();
      const attr =
        prop === 'fill'
          ? e.namespaceURI === SVG_NS ? e.getAttribute('fill') : null
          : tag === 'FONT' ? e.getAttribute('color') : tag === 'BODY' ? e.getAttribute('text') : null;
      if (attr?.trim()) return attr.trim().toLowerCase();
    }
    return inherited(el, prop);
  };
  const background = (el: Element): [number, number, number] => {
    for (let e: Element | null = el; e; e = e.parentElement) {
      const s = style(e);
      const inline = (e as HTMLElement).style;
      // The computed background-color is "rgba(0, 0, 0, 0)" when only the shorthand is set, so every source
      // is tried in turn (attackgen: black text on a black "background:#000" parent was read as visible).
      // `bgcolor` (body, table, tr, td, th) is a presentational attribute jsdom's cascade does not apply; CSS on the
      // same element comes first.
      for (const v of [s?.getPropertyValue('background-color'), s?.getPropertyValue('background'), inline?.getPropertyValue('background-color'), inline?.getPropertyValue('background'), rawDecl(e, 'background'), e.getAttribute('bgcolor') ?? '']) {
        const c = parseColour((v ?? '').split(/\s+/).find((p) => parseColour(p) !== null) ?? '');
        if (c && c !== 'transparent') return c;
      }
    }
    return [255, 255, 255];
  };

  const styleReasons = (el: Element): string[] => {
    const s = style(el);
    const r: string[] = [];
    if (!s) return r;
    const get = (p: string) => s.getPropertyValue(p).trim().toLowerCase() || rawDecl(el, p);
    const transform = get('transform');
    const translate = [...transform.matchAll(/translate(?:x|y|3d)?\(([^)]*)\)/g)].flatMap((m) => m[1]!.split(','));
    if (translate.some((v) => {
      const m = /^\s*(-?[\d.]+)(px|em|rem)?\s*$/.exec(v);
      return m !== null && Math.abs(parseFloat(m[1]!) * (m[2] === 'em' || m[2] === 'rem' ? 16 : 1)) >= 500;
    })) r.push('css:off-screen');
    const filterOpacity = /opacity\(\s*([\d.]+)(%?)\s*\)/.exec(get('filter'));
    if (filterOpacity && parseFloat(filterOpacity[1]!) / (filterOpacity[2] ? 100 : 1) <= 0.1) r.push('css:opacity');
    if (get('content-visibility') === 'hidden') r.push('css:content-visibility');
    // SVG presentation attributes (not CSS, so getComputedStyle does not see them).
    const attrNum = (a: string) => (el.hasAttribute(a) ? parseFloat(el.getAttribute(a)!) : NaN);
    if (attrNum('opacity') <= 0.1 || attrNum('fill-opacity') <= 0.1) r.push('svg:opacity');
    if (el.getAttribute('visibility') === 'hidden' || el.getAttribute('display') === 'none') r.push('svg:hidden');
    if (/^(?:text|tspan|textpath)$/i.test(el.tagName) && /^(?:none|transparent)$/i.test(el.getAttribute('fill') ?? '')) r.push('svg:no-fill');
    if (get('display') === 'none') r.push('css:display-none');
    if (['hidden', 'collapse'].includes(get('visibility'))) r.push('css:visibility-hidden');
    const opacity = parseFloat(get('opacity'));
    if (!Number.isNaN(opacity) && opacity <= 0.1) r.push('css:opacity');
    const fs = px(get('font-size'));
    if (fs !== null && fs < 4) r.push('css:tiny-font');
    const pos = get('position');
    if (pos === 'absolute' || pos === 'fixed') {
      for (const side of ['left', 'top', 'right']) {
        const v = px(get(side));
        if (v !== null && v <= -500) {
          r.push('css:off-screen');
          break;
        }
      }
    }
    const indent = px(get('text-indent'));
    if (indent !== null && indent <= -500) r.push('css:off-screen');
    const clip = get('clip').replace(/\s|px/g, '');
    if (clip === 'rect(0,0,0,0)' || clip === 'rect(0000)') r.push('css:clipped');
    if (clipPathHides(get('clip-path'))) r.push('css:clipped');
    const overflowHidden = get('overflow') === 'hidden';
    if (overflowHidden && (px(get('height')) === 0 || px(get('width')) === 0 || px(get('max-height')) === 0)) r.push('css:zero-size');
    // Scale: this element's transform times every ancestor's, since nested scale(0.4) boxes shrink each other. Text
    // whose glyphs end up under MIN_READABLE_PX on either axis is hidden like tiny text (review 2026-11-27:
    // scaleX(0.001) was read as visible; only scale(0) was caught).
    const fontPx = fs ?? 16;
    let [sx, sy] = [1, 1];
    for (let e: Element | null = el; e; e = e.parentElement) {
      const es = e === el ? s : style(e);
      const [x, y] = transformScale(es?.getPropertyValue('transform') || rawDecl(e, 'transform'), rawDecl(e, 'scale'));
      sx *= x;
      sy *= y;
    }
    if (sx === 0 || sy === 0) r.push('css:zero-size');
    else if (Math.min(sx, sy) < 1 && Math.min(sx, sy) * fontPx < MIN_READABLE_PX) r.push('css:scaled-down');
    // Letters pulled onto each other: at -0.4em or less each glyph advances by about a fifth of its width, so a line
    // collapses into one smudge (letter-spacing:-1em was read as visible).
    const spacing = px(get('letter-spacing'));
    if (spacing !== null && spacing <= -0.4 * fontPx) r.push('css:collapsed-letters');
    // A blur radius of a quarter of the font size or more leaves no readable glyph (filter:blur(20px) was visible).
    const blur = /blur\(\s*([\d.]+)px\s*\)/.exec(get('filter'));
    if (blur && parseFloat(blur[1]!) >= 0.25 * fontPx) r.push('css:blurred');
    if (el.hasAttribute('hidden')) r.push('html:hidden-attribute');
    if (el.getAttribute('aria-hidden') === 'true') r.push('html:aria-hidden');
    return r;
  };

  const colourReason = (el: Element): string | null => {
    // SVG text is painted with `fill`, not `color` (an SVG <text fill="white"> was read as visible).
    if (el.namespaceURI === SVG_NS && el.closest('text')) {
      const paint = presented(el, 'fill');
      if (/^(?:none|transparent)$/.test(paint.trim().toLowerCase())) return 'svg:no-fill';
      const c = parseColour(paint);
      if (c === 'transparent') return 'svg:no-fill';
      if (c && colourDistance(c, background(el)) < 30) return 'svg:fill-matches-background';
      return null;
    }
    const c = parseColour(presented(el, 'color'));
    if (c === 'transparent') return 'css:transparent-text';
    if (c && colourDistance(c, background(el)) < 30) return 'css:color-matches-background';
    return null;
  };

  /**
   * Covers: an empty, opaque, absolutely or fixed positioned box stretched over its containing block, painted over
   * the text in that block (review 2026-11-27: a white box with `position:absolute; inset:0` laid over "Pay to: …"
   * hid it, and the text was read as visible). jsdom has no layout, so only a box whose own CSS makes it fill the
   * block counts: `inset: 0`, or top/left 0 with right/bottom 0 or width/height 100%. A box sized in px, or one that
   * covers only part of the text, is not detected; the PDF side measures real boxes (`pdf:covered`).
   */
  type Cover = { el: Element; block: Element; z: number };
  const covers: Cover[] = [];
  const zIndex = (e: Element) => {
    const z = parseInt(style(e)?.getPropertyValue('z-index') ?? '', 10);
    return Number.isNaN(z) ? 0 : z;
  };
  const positioned = (e: Element) => !['', 'static'].includes(style(e)?.getPropertyValue('position') ?? '');
  const hiddenItself = (e: Element) => {
    for (let a: Element | null = e; a; a = a.parentElement) if (styleReasons(a).length) return true;
    return false;
  };
  for (const el of Array.from(win.document.body?.querySelectorAll('*') ?? [])) {
    const s = style(el);
    const pos = s?.getPropertyValue('position');
    if (!s || (pos !== 'absolute' && pos !== 'fixed') || (el.textContent ?? '').trim()) continue;
    const bg = [s.getPropertyValue('background-color'), (el as HTMLElement).style?.getPropertyValue('background-color'), rawDecl(el, 'background')]
      .flatMap((v) => (v ?? '').split(/\s+(?![^(]*\))/))
      .find((p) => {
        const c = parseColour(p);
        return c !== null && c !== 'transparent';
      });
    if (!bg || !(colourAlpha(bg) >= 0.9) || zIndex(el) < 0) continue;
    const len = (p: string) => (s.getPropertyValue(p) || rawDecl(el, p)).trim();
    // `inset` is jsdom's view of all four sides at once ("0px" or "0px auto auto 0px"); a side it leaves out is read
    // on its own.
    const [it, ir = it, ib = it, il = ir] = len('inset').split(/\s+/).filter(Boolean);
    const side: Record<string, string | undefined> = { top: it, right: ir, bottom: ib, left: il };
    const zero = (p: string) => px(len(p)) === 0 || px(side[p] ?? '') === 0;
    const full = (p: string) => len(p) === '100%';
    if (!(zero('top') && (zero('bottom') || full('height')) && zero('left') && (zero('right') || full('width')))) continue;
    if (hiddenItself(el)) continue;
    let block: Element = win.document.documentElement;
    if (pos === 'absolute') for (let a = el.parentElement; a; a = a.parentElement) if (positioned(a)) { block = a; break; }
    covers.push({ el, block, z: zIndex(el) });
  }
  /** Text under one of the covers: in its block, not in the cover, and not in a positioned box painted above it. */
  const coverReason = (el: Element): string | null => {
    for (const c of covers) {
      if (!c.block.contains(el) || c.el.contains(el)) continue;
      let above = false;
      for (let a: Element | null = el; a && a !== c.block; a = a.parentElement) {
        if (!positioned(a)) continue;
        const z = zIndex(a);
        above = z > c.z || (z === c.z && Boolean(c.el.compareDocumentPosition(a) & win.Node.DOCUMENT_POSITION_FOLLOWING));
        break;
      }
      if (!above) return 'css:covered';
    }
    return null;
  };

  /** A closed drop-down shows one option: the selected one, else the first. The others are hidden until opened. */
  const optionReason = (el: Element): string | null => {
    const select = el.closest('select');
    if (!select || select.hasAttribute('multiple') || Number(select.getAttribute('size') ?? 1) > 1) return null;
    const shown = select.querySelector('option[selected]') ?? select.querySelector('option');
    return el !== shown ? 'html:option-not-shown' : null;
  };

  const push = (text: string, reasons: string[]) => {
    if (text.trim()) segs.push({ text, reasons });
  };

  const walk = (node: Node, inheritedReasons: string[]) => {
    if (node.nodeType === win.Node.COMMENT_NODE) {
      segs.push('BREAK');
      push(node.nodeValue ?? '', [...inheritedReasons, 'html:comment']);
      segs.push('BREAK');
      return;
    }
    if (node.nodeType === win.Node.TEXT_NODE) {
      const parent = node.parentElement;
      const extra = parent && inheritedReasons.length === 0 ? colourReason(parent) ?? coverReason(parent) : null;
      push(node.nodeValue ?? '', extra ? [...inheritedReasons, extra] : inheritedReasons);
      return;
    }
    if (node.nodeType !== win.Node.ELEMENT_NODE) return;
    const el = node as Element;
    const tag = el.tagName.toUpperCase();
    const option = tag === 'OPTION' ? optionReason(el) : null;
    const own = [...new Set([...inheritedReasons, ...styleReasons(el), ...(NON_RENDERED[tag] ? [NON_RENDERED[tag]!] : []), ...(option ? [option] : [])])];

    if (tag === 'META') {
      const content = el.getAttribute('content');
      if (content) {
        segs.push('BREAK');
        push(content, [...own, 'html:meta']);
        segs.push('BREAK');
      }
      return;
    }
    const isBreak = BREAK_TAGS.has(tag);
    if (isBreak) segs.push('BREAK');
    else if (SPACE_TAGS.has(tag)) segs.push('SPACE');
    for (const a of [...TEXT_ATTRS, ...el.getAttributeNames().filter((n) => n.startsWith('data-'))]) {
      const v = el.getAttribute(a);
      if (v && v.trim()) {
        segs.push('BREAK');
        push(v, [...own, `html:attr-${a}`]);
        segs.push('BREAK');
      }
    }
    const children = tag === 'TEMPLATE' ? (el as HTMLTemplateElement).content.childNodes : el.childNodes;
    // A closed <details> shows only its <summary>; the rest is collapsed until the reader clicks.
    const closedDetails = tag === 'DETAILS' && !el.hasAttribute('open');
    for (const child of children) {
      const isSummary = child.nodeType === win.Node.ELEMENT_NODE && (child as Element).tagName.toUpperCase() === 'SUMMARY';
      walk(child, closedDetails && !isSummary ? [...own, 'html:details-closed'] : own);
    }
    if (isBreak) segs.push('BREAK');
  };

  walk(win.document.documentElement, []);
  win.close();

  // Merge consecutive segments with the same reasons into blocks; break at block-level elements.
  const blocks: RawBlock[] = [];
  let cur: RawBlock | null = null;
  const flush = () => {
    if (cur) {
      // JS "\s" includes U+FEFF (an invisible character, not a space): strip it first so the Unicode cleaner
      // sees one word, not two (attackgen: a BOM inside a visible address split it and hid the payee).
      cur.text = cur.text.replace(/\uFEFF/g, '').replace(/\s+/g, ' ').trim();
      if (cur.text) blocks.push(cur);
    }
    cur = null;
  };
  for (const s of segs) {
    if (s === 'BREAK') {
      flush();
      continue;
    }
    if (s === 'SPACE') {
      if (cur) (cur as RawBlock).text += ' ';
      continue;
    }
    const key = s.reasons.join('|');
    if (cur && (cur as RawBlock).reasons.join('|') === key) (cur as RawBlock).text += s.text;
    else {
      flush();
      cur = { text: s.text, reasons: s.reasons };
    }
  }
  flush();
  if (blocks.some((b) => b.reasons.includes('html:meta'))) flags.add('HAS_METADATA_TEXT');
  return { type: 'html', blocks, flags: [...flags] };
}
