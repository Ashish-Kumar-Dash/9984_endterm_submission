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
 *
 * Since 2026-11-29 (audit 2026-11-28: ways past the bug-68 fix) also: a lightening blend mode, text pushed behind
 * an opaque background with a negative z-index, `-webkit-text-fill-color`, a 3D rotation that turns the text
 * edge-on, an `@import` of a `data:` stylesheet, SVG text with `font-size="0"`, outside its viewport or in a
 * zero-size <svg>, a clipping box too narrow to show a letter, text pushed below the end of a fixed-height clipping
 * box, and a fixed box placed past the window. (CSS escapes such as `displ\61 y:none` jsdom already decodes.) Still
 * not seen: external stylesheets (never loaded here) and anything that needs real layout.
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

/** The CSS of an @import of a data: URL, which jsdom never loads (a browser does). Null for any other URL. */
export function dataCss(url: string): string | null {
  const m = /^data:text\/css(;charset=[^;,]*)?(;base64)?,(.*)$/is.exec(url.trim());
  if (!m) return null;
  try {
    return m[2] ? Buffer.from(m[3]!, 'base64').toString('utf8') : decodeURIComponent(m[3]!);
  } catch {
    return null;
  }
}
const IMPORT = /@import\s+(?:url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))\s*\)|"([^"]*)"|'([^']*)')[^;]*;?/gi;
/** Inlines data: imports (up to 3 levels deep), as a browser would load them. */
function prepareCss(css: string, depth = 0): string {
  return css.replace(IMPORT, (whole: string, ...g: Array<string | undefined>) => {
    const inner = dataCss(g.slice(0, 5).find((x) => x !== undefined) ?? '');
    return inner !== null && depth < 3 ? prepareCss(inner, depth + 1) : whole;
  });
}

/** Cosine of a CSS angle (deg, rad, grad, turn; unitless 0). NaN when not an angle. */
function cosOf(v: string): number {
  const m = /^(-?[\d.]+)(deg|rad|grad|turn)?$/.exec(v.trim().toLowerCase());
  if (!m || (m[2] === undefined && parseFloat(m[1]!) !== 0)) return NaN;
  const n = parseFloat(m[1]!);
  const rad = m[2] === 'rad' ? n : m[2] === 'grad' ? (n * Math.PI) / 200 : m[2] === 'turn' ? n * 2 * Math.PI : (n * Math.PI) / 180;
  return Math.cos(rad);
}
/** A 3D rotation that turns the element edge-on to the viewer (rotateX/rotateY near 90 degrees): nothing of it shows. */
export function rotatedEdgeOn(transform: string): boolean {
  for (const m of transform.toLowerCase().matchAll(/rotate(x|y|3d)\(([^)]*)\)/g)) {
    const args = m[2]!.split(',').map((a) => a.trim());
    if (m[1] === '3d') {
      const [x, y, z] = args.slice(0, 3).map(parseFloat);
      if (z === 0 && (x !== 0 || y !== 0) && Math.abs(cosOf(args[3] ?? '')) < 0.05) return true;
    } else if (Math.abs(cosOf(args[0] ?? '')) < 0.05) return true;
  }
  return false;
}
/** Blend modes that wash dark text out into a light background ("screen" turns black on white into white). */
const LIGHTENING_BLEND = /^(?:screen|lighten|color-dodge|plus-lighter|difference|exclusion|overlay|soft-light|hard-light|luminosity|color|hue|saturation)$/;

const SVG_NS = 'http://www.w3.org/2000/svg';
/** Effective font size, in px, below which text is unreadable (also the `css:tiny-font` rule). */
const MIN_READABLE_PX = 4;

export function extractHtml(html: string): Extracted {
  const dom = new JSDOM(html); // defaults: scripts are not run, sub-resources are not loaded
  const win = dom.window;
  // Before any style is read: data: imports inlined into their <style>, as a browser would load them.
  for (const st of Array.from(win.document.querySelectorAll('style'))) {
    const css = st.textContent ?? '';
    const prepared = prepareCss(css);
    if (prepared !== css) st.textContent = prepared;
  }
  const segs: Seg[] = [];
  const flags = new Set<DocFlag>();

  // The document is never changed during extraction, so each element's computed style, its own hidden reasons and its
  // accumulated scale are worked out once (jsdom's getComputedStyle walks every rule each time it is asked).
  const styles = new Map<Element, CSSStyleDeclaration | null>();
  const style = (el: Element) => {
    if (styles.has(el)) return styles.get(el)!;
    let s: CSSStyleDeclaration | null;
    try {
      s = win.getComputedStyle(el);
    } catch {
      s = null;
    }
    styles.set(el, s);
    return s;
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
  const inlineDecls = new Map<Element, Map<string, string>>();
  const rawDecl = (el: Element, prop: string): string => {
    let d = inlineDecls.get(el);
    if (!d) {
      d = new Map();
      for (const part of (el.getAttribute('style') ?? '').split(';')) {
        const i = part.indexOf(':');
        if (i > 0) d.set(part.slice(0, i).trim().toLowerCase(), part.slice(i + 1).trim().toLowerCase());
      }
      inlineDecls.set(el, d);
    }
    return d.get(prop) ?? '';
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
  /**
   * The rules that declare one of `props` and match the element, found once per element and group. Matching is done
   * only against rules that set those properties: `el.matches` over every rule for every element made a page with
   * 2,000 table rows and 1,500 rules take minutes instead of seconds.
   */
  const COLOUR_PROPS = ['color', 'fill'];
  // Its own group: most pages set no text fill, and then no rule is matched for it (the colour index is built only when needed).
  const FILL_PROPS = ['-webkit-text-fill-color'];
  const BACKGROUND_PROPS = ['background', 'background-color', 'background-image'];
  // Indexed from the rule side: one querySelectorAll per rule, built the first time a group is needed (el.matches per
  // element and rule was 18 s on a 1,000-row page with 300 rules).
  const groups = new Map<string[], { candidates: typeof rules; byElement: Map<Element, typeof rules> | null }>(
    [COLOUR_PROPS, BACKGROUND_PROPS, FILL_PROPS].map((g) => [g, { candidates: rules.filter((r) => g.some((p) => r.style.getPropertyValue(p))), byElement: null }]),
  );
  const NO_RULES: typeof rules = [];
  const rulesFor = (el: Element, group: string[]): typeof rules => {
    const g = groups.get(group)!;
    if (g.candidates.length === 0) return NO_RULES;
    if (!g.byElement) {
      const index = new Map<Element, typeof rules>();
      for (const r of g.candidates) {
        let hits: Element[];
        try {
          hits = Array.from(win.document.querySelectorAll(r.selector));
        } catch {
          continue; // a selector jsdom cannot run (pseudo-elements and the like) matches no element here
        }
        for (const e of hits) {
          const list = index.get(e);
          if (list) list.push(r);
          else index.set(e, [r]);
        }
      }
      g.byElement = index;
    }
    return g.byElement.get(el) ?? NO_RULES;
  };
  /** Values that hand the property down from the parent: they do not stop the walk up to a presentational attribute. */
  const PASS_DOWN = /^(?:inherit|currentcolor|unset|revert|revert-layer)$/;
  /** The element's own CSS (style attribute or a matching rule) sets `prop` to a value of its own, so a presentational
   *  attribute on it or on an ancestor does not apply (CSS beats presentational hints: HTML §15.3.1, SVG 2 §6.8).
   *  `inherit` / `currentColor` take the parent's value, so `<font color="white"><span style="color:inherit">` is white. */
  const declares = (el: Element, prop: string): boolean => {
    const own = [(el as HTMLElement).style?.getPropertyValue(prop) ?? '', rawDecl(el, prop), ...rulesFor(el, COLOUR_PROPS).map((r) => r.style.getPropertyValue(prop) ?? '')]
      .map((v) => v.trim().toLowerCase())
      .filter(Boolean);
    return own.length > 0 && !own.every((v) => PASS_DOWN.test(v.replace(/\s*!important$/, '')));
  };
  /** A legacy colour attribute: browsers read "ffffff" as #ffffff (HTML "rules for parsing a legacy colour value"). */
  const legacyColour = (v: string) => (/^(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(v) ? `#${v}` : v);
  /**
   * The presentational attribute that colours the element's text, if one applies: the nearest `<font color>`,
   * `<body text>` (for `color`) or SVG `fill` attribute with no CSS declaration of the property between it and the
   * element, the element included. Null when CSS decides, or when there is no such attribute. Kept per element: each
   * one costs one step up the tree.
   */
  const ownAttr = (el: Element, prop: 'color' | 'fill'): string | null => {
    const tag = el.tagName.toUpperCase();
    const attr =
      prop === 'fill'
        ? el.namespaceURI === SVG_NS ? el.getAttribute('fill') : null
        : tag === 'FONT' ? el.getAttribute('color') : tag === 'BODY' ? el.getAttribute('text') : null;
    return attr?.trim() ? legacyColour(attr.trim().toLowerCase()) : null;
  };
  /** Some ancestor (or the element) carries such an attribute. Most pages have none, and then CSS is never matched. */
  const attrAbove = new Map<string, Map<Element, boolean>>([['color', new Map()], ['fill', new Map()]]);
  const hasAttrAbove = (el: Element, prop: 'color' | 'fill'): boolean => {
    const cache = attrAbove.get(prop)!;
    let v = cache.get(el);
    if (v === undefined) {
      v = ownAttr(el, prop) !== null || (el.parentElement !== null && hasAttrAbove(el.parentElement, prop));
      cache.set(el, v);
    }
    return v;
  };
  const attrPaint = new Map<string, Map<Element, string | null>>([['color', new Map()], ['fill', new Map()]]);
  const presentedAttr = (el: Element, prop: 'color' | 'fill'): string | null => {
    if (!hasAttrAbove(el, prop)) return null;
    const cache = attrPaint.get(prop)!;
    if (cache.has(el)) return cache.get(el)!;
    const out = declares(el, prop) ? null : ownAttr(el, prop) ?? (el.parentElement ? presentedAttr(el.parentElement, prop) : null);
    cache.set(el, out);
    return out;
  };
  /**
   * The colour (`color`) or SVG paint (`fill`) the text is drawn in. jsdom's cascade ignores presentational
   * attributes, so `<font color="white">`, `<body text="white">` and SVG `fill="white"` (on the text or any group around
   * it) were read as the default black: white text on white counted as visible (review 2026-11-27). From the element
   * up, the first CSS declaration wins; failing that, the first presentational attribute; failing both, the computed
   * value (default black). jsdom's computed value already carries what CSS declared further up.
   */
  const presented = (el: Element, prop: 'color' | 'fill'): string => presentedAttr(el, prop) ?? inherited(el, prop);
  /** The first colour in a background value; a gradient counts by its first stop ("linear-gradient(#000, #333)"). */
  const firstColour = (v: string): [number, number, number] | null => {
    for (const m of v.toLowerCase().replace(/url\([^)]*\)/g, ' ').matchAll(/(?:rgba?|hsla?|color|(?:ok)?l(?:ab|ch))\([^)]*\)|#[0-9a-f]{3,8}\b|[a-z]+/g)) {
      const c = parseColour(m[0]);
      if (c && c !== 'transparent') return c;
    }
    return null;
  };
  /** The colour behind the element and the element that paints it (null: the page, assumed white). Kept per element. */
  type Behind = { rgb: [number, number, number]; by: Element | null };
  const behind = new Map<Element, Behind>();
  const backgroundOf = (el: Element): Behind => {
    const known = behind.get(el);
    if (known) return known;
    const s = style(el);
    const inline = (el as HTMLElement).style;
    // The computed background-color is "rgba(0, 0, 0, 0)" when only the shorthand is set, so every source
    // is tried in turn (attackgen: black text on a black "background:#000" parent was read as visible).
    // A shorthand in a stylesheet rule is read from the rule. `bgcolor` (body, table, tr, td, th) is a presentational
    // attribute jsdom's cascade does not apply; CSS on the same element comes first.
    const sources = [
      s?.getPropertyValue('background-color'), s?.getPropertyValue('background'), inline?.getPropertyValue('background-color'),
      inline?.getPropertyValue('background'), rawDecl(el, 'background'),
      ...rulesFor(el, BACKGROUND_PROPS).flatMap((r) => [r.style.getPropertyValue('background-color'), r.style.getPropertyValue('background')]),
      legacyColour((el.getAttribute('bgcolor') ?? '').trim().toLowerCase()),
    ];
    let out: Behind | null = null;
    for (const v of sources) {
      const c = v ? firstColour(v) : null;
      if (c) {
        out = { rgb: c, by: el };
        break;
      }
    }
    out ??= el.parentElement ? backgroundOf(el.parentElement) : { rgb: [255, 255, 255], by: null };
    behind.set(el, out);
    return out;
  };
  const background = (el: Element) => backgroundOf(el).rgb;

  /**
   * How much the element is shrunk on screen, as [x, y]: its own transform, `scale` and `zoom` times every ancestor's,
   * since nested scale(0.4) boxes shrink each other (review 2026-11-27: scaleX(0.001) was read as visible; only
   * scale(0) was caught). Kept per element, so each one costs one step up the tree.
   */
  const scales = new Map<Element, [number, number]>();
  const scaleOf = (el: Element): [number, number] => {
    const known = scales.get(el);
    if (known) return known;
    const s = style(el);
    const [x, y] = transformScale(s?.getPropertyValue('transform') || rawDecl(el, 'transform'), rawDecl(el, 'scale'));
    const zm = /^([\d.]+)(%?)$/.exec(s?.getPropertyValue('zoom') || rawDecl(el, 'zoom'));
    const zoom = zm ? parseFloat(zm[1]!) / (zm[2] ? 100 : 1) : 1;
    const [px0, py0] = el.parentElement ? scaleOf(el.parentElement) : [1, 1];
    const out: [number, number] = [px0 * x * zoom, py0 * y * zoom];
    scales.set(el, out);
    return out;
  };

  const reasonsCache = new Map<Element, string[]>();
  const styleReasons = (el: Element): string[] => {
    const cached = reasonsCache.get(el);
    if (cached) return cached;
    const r = ownStyleReasons(el);
    reasonsCache.set(el, r);
    return r;
  };
  const ownStyleReasons = (el: Element): string[] => {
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
    // SVG presentation attributes again: font-size="0", and an <svg> with no width or height shows nothing.
    if (attrNum('font-size') < MIN_READABLE_PX) r.push('css:tiny-font');
    if (el.namespaceURI === SVG_NS && el.tagName.toLowerCase() === 'svg' && (attrNum('width') === 0 || attrNum('height') === 0 || px(get('width')) === 0 || px(get('height')) === 0)) r.push('svg:zero-size');
    if (rotatedEdgeOn(get('transform'))) r.push('css:zero-size');
    if (LIGHTENING_BLEND.test(get('mix-blend-mode'))) r.push('css:blend-mode');
    const pos = get('position');
    if (pos === 'absolute' || pos === 'fixed') {
      for (const side of ['left', 'top', 'right', 'bottom']) {
        const v = px(get(side));
        if (v !== null && v <= -500) {
          r.push('css:off-screen');
          break;
        }
      }
    }
    // A fixed box stays where it is put relative to the window, so one placed far past it never scrolls into view.
    if (pos === 'fixed' && ['top', 'left'].some((side) => (px(get(side)) ?? 0) >= 2000)) r.push('css:off-screen');
    const indent = px(get('text-indent'));
    if (indent !== null && indent <= -500) r.push('css:off-screen');
    const clip = get('clip').replace(/\s|px/g, '');
    if (clip === 'rect(0,0,0,0)' || clip === 'rect(0000)') r.push('css:clipped');
    if (clipPathHides(get('clip-path'))) r.push('css:clipped');
    const overflowHidden = ['hidden', 'clip'].includes(get('overflow'));
    if (overflowHidden && (px(get('height')) === 0 || px(get('width')) === 0 || px(get('max-height')) === 0)) r.push('css:zero-size');
    // Too narrow or too low to show one letter ("width:1px; overflow:hidden").
    else if (overflowHidden && ([px(get('width')), px(get('max-width'))].some((w) => w !== null && w < 8) || [px(get('height')), px(get('max-height'))].some((h) => h !== null && h < MIN_READABLE_PX))) r.push('css:zero-size');
    // Scale: this element's transform times every ancestor's, since nested scale(0.4) boxes shrink each other. Text
    // whose glyphs end up under MIN_READABLE_PX on either axis is hidden like tiny text (review 2026-11-27:
    // scaleX(0.001) was read as visible; only scale(0) was caught).
    const fontPx = fs ?? 16;
    const [sx, sy] = scaleOf(el);
    if (sx === 0 || sy === 0) r.push('css:zero-size');
    else if (Math.min(sx, sy) < 1 && Math.min(sx, sy) * fontPx < MIN_READABLE_PX) r.push('css:scaled-down');
    // Letters pulled onto each other: at -0.25em or less each glyph advances by about a third of its width or less, so
    // a line collapses into a smudge (letter-spacing:-1em was read as visible). Body text rarely goes below -0.05em.
    const spacing = px(get('letter-spacing'));
    if (spacing !== null && spacing <= -0.25 * fontPx) r.push('css:collapsed-letters');
    // A blur radius of 0.15 of the font size or more (2.4 px at 16 px) leaves no readable glyph (filter:blur(20px) was
    // read as visible). Honest invoices do not blur text.
    const blur = /blur\(\s*([\d.]+)px\s*\)/.exec(get('filter'));
    if (blur && parseFloat(blur[1]!) >= 0.15 * fontPx) r.push('css:blurred');
    if (el.hasAttribute('hidden')) r.push('html:hidden-attribute');
    if (el.getAttribute('aria-hidden') === 'true') r.push('html:aria-hidden');
    return r;
  };

  /**
   * `filter: invert()` between the text and whatever paints its background flips the text's colour but not that
   * background: black text inverted on a white page is white on white. An invert on the background's own element flips
   * both, so it does not count.
   */
  const inverted = (el: Element, by: Element | null): boolean => {
    let flips = 0;
    for (let e: Element | null = el; e && e !== by; e = e.parentElement) {
      const m = /invert\(\s*([\d.]+)(%?)\s*\)/.exec(style(e)?.getPropertyValue('filter') || rawDecl(e, 'filter'));
      if (m && parseFloat(m[1]!) / (m[2] ? 100 : 1) >= 0.5) flips++;
    }
    return flips % 2 === 1;
  };
  const flip = (c: [number, number, number]): [number, number, number] => [255 - c[0], 255 - c[1], 255 - c[2]];

  /**
   * What SVG text is drawn on: the last rectangle earlier in the same <svg> that lies under the whole line, else the
   * page behind the svg. A rectangle counts when it spans the svg (x and y 0 or unset, width and height 100% or at least
   * the svg's own), or when, in plain user units with no transform, it encloses the text's box: from its x, y anchor, a
   * line of the font size high and half the font size wide per character. White text on a dark band is visible; a small
   * dark rect elsewhere does not count, so it cannot make white-on-white text look visible.
   */
  const svgBackground = (el: Element): [number, number, number] => {
    const svg = el.closest('svg');
    if (!svg) return background(el);
    const text = el.closest('text') ?? el;
    const num = (e: Element, a: string) => {
      const v = e.getAttribute(a);
      return v === null || v.trim() === '' ? 0 : /^-?[\d.]+(?:px)?$/.test(v.trim()) ? parseFloat(v) : NaN;
    };
    const fontPx = px(style(text)?.getPropertyValue('font-size') ?? '') ?? 16;
    const box = { x: num(text, 'x'), y: num(text, 'y') - 0.75 * fontPx, w: (text.textContent ?? '').length * fontPx * 0.5, h: fontPx };
    const spans = (v: string | null, full: string | null) =>
      v !== null && (v.trim() === '100%' || (full !== null && parseFloat(v) >= parseFloat(full)));
    const transformed = (e: Element) => e.hasAttribute('transform') || text.hasAttribute('transform');
    let found: [number, number, number] | null = null;
    for (const r of Array.from(svg.querySelectorAll('rect'))) {
      if (!(r.compareDocumentPosition(el) & win.Node.DOCUMENT_POSITION_FOLLOWING)) break;
      const [x, y, w, h] = ['x', 'y', 'width', 'height'].map((a) => num(r, a)) as [number, number, number, number];
      const full = (x <= 0 || Number.isNaN(x)) && (y <= 0 || Number.isNaN(y)) && spans(r.getAttribute('width'), svg.getAttribute('width')) && spans(r.getAttribute('height'), svg.getAttribute('height'));
      const encloses = !transformed(r) && [x, y, w, h, box.x, box.y].every(Number.isFinite) && x <= box.x && y <= box.y && x + w >= box.x + box.w && y + h >= box.y + box.h;
      if (!full && !encloses) continue;
      const c = parseColour(presented(r, 'fill'));
      if (c && c !== 'transparent' && styleReasons(r).length === 0) found = c;
    }
    return found ?? background(svg);
  };

  /** The nearest -webkit-text-fill-color that is not currentcolor (it is inherited). Null when none applies. */
  // Declared values only (style attribute or a matching rule): jsdom's computed value is not reliable for it.
  const textFill = (el: Element): string | null => {
    for (let e: Element | null = el; e; e = e.parentElement) {
      const declared = [(e as HTMLElement).style?.getPropertyValue('-webkit-text-fill-color') ?? '', rawDecl(e, '-webkit-text-fill-color'), ...rulesFor(e, FILL_PROPS).map((x) => x.style.getPropertyValue('-webkit-text-fill-color') ?? '')]
        .map((v) => v.replace(/\s*!important$/, '').trim().toLowerCase())
        .filter(Boolean);
      const v = declared[0];
      if (v && !PASS_DOWN.test(v)) return v;
    }
    return null;
  };

  /**
   * SVG text placed outside its <svg>'s viewport (y="-500"): an <svg> in a page clips what falls outside it. Only in
   * plain user units with no transform on the text or a group around it, and not when the svg lets overflow show.
   */
  const svgOutside = (el: Element): string | null => {
    const text = el.closest('text');
    const svg = el.closest('svg');
    if (!text || !svg) return null;
    for (let e: Element | null = text; e && e !== svg.parentElement; e = e.parentElement) {
      const t = (style(e)?.getPropertyValue('transform') ?? '').trim();
      if (e.hasAttribute('transform') || (t && t !== 'none')) return null;
    }
    if (/^(?:visible|auto)$/.test((svg.getAttribute('overflow') || style(svg)?.getPropertyValue('overflow') || '').trim())) return null;
    const n = (v: string | null) => (v !== null && /^-?[\d.]+(?:px)?$/.test(v.trim()) ? parseFloat(v) : NaN);
    const vb = (svg.getAttribute('viewBox') ?? '').trim().split(/[\s,]+/).map(Number);
    const [bx, by, bw, bh] = vb.length === 4 && vb.every(Number.isFinite) ? vb : [0, 0, n(svg.getAttribute('width')), n(svg.getAttribute('height'))];
    const first = (a: string) => n((text.getAttribute(a) ?? '0').trim().split(/[\s,]+/)[0] ?? '0');
    const [x, y] = [first('x'), first('y')];
    const fontPx = n(text.getAttribute('font-size')) || px(style(text)?.getPropertyValue('font-size') ?? '') || 16;
    if (![bx, by, bw, bh, x, y].every((v) => Number.isFinite(v))) return null;
    const width = (text.textContent ?? '').length * fontPx * 0.6;
    return y <= by! || y - fontPx >= by! + bh! || x >= bx! + bw! || x + width <= bx! ? 'svg:outside-viewport' : null;
  };

  /**
   * Text pushed behind an opaque background: a positioned element with a negative z-index paints under the
   * backgrounds of its ancestors up to the nearest stacking context (a white position:relative box over z-index:-1
   * text hid it). The page's own background (body, html) is painted below, so it does not count.
   */
  const createsStackingContext = (e: Element): boolean => {
    const st = style(e);
    if (!st) return false;
    const z = (st.getPropertyValue('z-index') || 'auto').trim();
    if (positioned(e) && z !== 'auto') return true;
    const op = parseFloat(st.getPropertyValue('opacity'));
    const t = (st.getPropertyValue('transform') || rawDecl(e, 'transform')).trim();
    return (!Number.isNaN(op) && op < 1) || (t !== '' && t !== 'none');
  };
  const behindReason = (el: Element): string | null => {
    for (let e: Element | null = el; e; e = e.parentElement) {
      if (!positioned(e) || zIndex(e) >= 0) continue;
      for (let a = e.parentElement; a && !['BODY', 'HTML'].includes(a.tagName.toUpperCase()); a = a.parentElement) {
        // A stacking context paints its own background first, under its negative-z children, so the walk stops there.
        if (createsStackingContext(a)) break;
        const st = style(a);
        if (st && paintsOpaque(a, st)) return 'css:behind-background';
      }
    }
    return null;
  };

  /**
   * Text placed below the end of a box that clips at a fixed height ("height:20px; overflow:hidden", the line pushed
   * down by a margin or by the lines before it). Without layout the offset is estimated: margins, paddings and a
   * relative top on the way down, and a line (or the set height) for each block with text before it.
   */
  /** The height (px) at which the element clips its content, or null: overflow hidden/clip with a px height. Kept per element. */
  const clipHeights = new Map<Element, number | null>();
  const clipHeight = (box: Element): number | null => {
    if (clipHeights.has(box)) return clipHeights.get(box)!;
    let out: number | null = null;
    const ov = (style(box)?.getPropertyValue('overflow') || rawDecl(box, 'overflow')).trim();
    if (['hidden', 'clip'].includes(ov)) {
      const h = [px(style(box)?.getPropertyValue('height') || rawDecl(box, 'height')), px(style(box)?.getPropertyValue('max-height') || rawDecl(box, 'max-height'))].filter((v): v is number => v !== null);
      if (h.length) out = Math.min(...h);
    }
    clipHeights.set(box, out);
    return out;
  };
  /** Whether the element or an ancestor clips at a fixed height. Kept per element: one step up the tree each. */
  const underClip = new Map<Element, boolean>();
  const clippedAbove = (el: Element): boolean => {
    let v = underClip.get(el);
    if (v === undefined) {
      const parent = el.parentElement;
      v = parent !== null && (clipHeight(parent) !== null || clippedAbove(parent));
      underClip.set(el, v);
    }
    return v;
  };
  const clipReason = (el: Element): string | null => {
    // Most pages clip nothing at a fixed height: then this costs one cached step per element.
    if (!clippedAbove(el)) return null;
    const lineOf = (e: Element) => (px(style(e)?.getPropertyValue('font-size') ?? '') ?? 16) * 1.2;
    const len = (e: Element, p: string) => Math.max(0, px(style(e)?.getPropertyValue(p) || rawDecl(e, p)) ?? 0);
    let offset = 0;
    for (let e: Element | null = el; e && e.parentElement; e = e.parentElement) {
      offset += len(e, 'margin-top') + len(e, 'padding-top') + (style(e)?.getPropertyValue('position') === 'relative' ? len(e, 'top') : 0);
      let blocks = 0;
      for (let sib = e.previousElementSibling; sib && blocks < 200; sib = sib.previousElementSibling) {
        if (!BREAK_TAGS.has(sib.tagName.toUpperCase()) || !(sib.textContent ?? '').trim()) continue;
        blocks++;
        offset += (px(style(sib)?.getPropertyValue('height') || rawDecl(sib, 'height')) ?? lineOf(sib)) + len(sib, 'margin-top') + len(sib, 'margin-bottom');
      }
      const box: Element = e.parentElement;
      const h = clipHeight(box);
      if (h !== null && offset >= h) return 'css:clipped-overflow';
      if (!clippedAbove(box)) return null;
      offset += len(box, 'padding-top');
    }
    return null;
  };

  const colourReason = (el: Element): string | null => {
    // SVG text is painted with `fill`, not `color` (an SVG <text fill="white"> was read as visible).
    if (el.namespaceURI === SVG_NS && el.closest('text')) {
      const outside = svgOutside(el);
      if (outside) return outside;
      const paint = presented(el, 'fill');
      if (/^(?:none|transparent)$/.test(paint.trim().toLowerCase())) return 'svg:no-fill';
      const c = parseColour(paint);
      if (c === 'transparent') return 'svg:no-fill';
      if (c && colourDistance(c, svgBackground(el)) < 30) return 'svg:fill-matches-background';
      return null;
    }
    // -webkit-text-fill-color paints the glyphs instead of "color" (Blink, WebKit and Firefox).
    const c = parseColour(textFill(el) ?? presented(el, 'color'));
    if (c === 'transparent') return 'css:transparent-text';
    if (!c) return null;
    const bg = backgroundOf(el);
    if (colourDistance(inverted(el, bg.by) ? flip(c) : c, bg.rgb) < 30) return 'css:color-matches-background';
    return null;
  };

  /**
   * Covers: an empty, opaque, absolutely or fixed positioned box stretched over its containing block, painted over
   * the text in that block (review 2026-11-27: a white box with `position:absolute; inset:0` laid over "Pay to: …"
   * hid it, and the text was read as visible). The box paints an opaque colour, an image or a gradient, or is an image
   * itself, and is drawn at 0.9 opacity or more. jsdom has no layout, so only a box whose own CSS makes it reach every
   * edge of the block counts: each side at 0 or beyond (`inset: 0`, `top: -10px`), or a width/height of 100% or more.
   * A box sized in px, a `::before`/`::after` box (jsdom has no pseudo-elements), or one that covers only part of the
   * text, is not detected; the PDF side measures real boxes (`pdf:covered`).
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
  /** Replaced content a box paints edge to edge; an image's transparency is unknown here, so it counts as opaque, as
   *  images do on the PDF side (`pdf:covered`). */
  const IMAGE_LIKE = new Set(['IMG', 'SVG', 'CANVAS', 'VIDEO', 'OBJECT', 'EMBED', 'PICTURE', 'IFRAME']);
  /** The box paints something opaque of its own: a colour with alpha 0.9 or more, a background image or gradient, or
   *  replaced content. */
  const paintsOpaque = (el: Element, s: CSSStyleDeclaration): boolean => {
    if (IMAGE_LIKE.has(el.tagName.toUpperCase())) return true;
    const decls = [
      s.getPropertyValue('background-color'), s.getPropertyValue('background'), s.getPropertyValue('background-image'),
      (el as HTMLElement).style?.getPropertyValue('background-color') ?? '', (el as HTMLElement).style?.getPropertyValue('background') ?? '',
      rawDecl(el, 'background'), rawDecl(el, 'background-image'),
      ...rulesFor(el, BACKGROUND_PROPS).flatMap((r) => [r.style.getPropertyValue('background-color'), r.style.getPropertyValue('background'), r.style.getPropertyValue('background-image')]),
    ].map((v) => (v ?? '').toLowerCase());
    if (decls.some((v) => /url\(|gradient\(/.test(v))) return true;
    return decls.some((v) => {
      for (const m of v.matchAll(/(?:rgba?|hsla?)\([^)]*\)|#[0-9a-f]{3,8}\b|[a-z]+/g)) {
        const c = parseColour(m[0]);
        if (c && c !== 'transparent' && colourAlpha(m[0]) >= 0.9) return true;
      }
      return false;
    });
  };
  /** Opacity the box is drawn with: its own times every ancestor's. */
  const opacityOf = (el: Element) => {
    let o = 1;
    for (let e: Element | null = el; e; e = e.parentElement) {
      const v = parseFloat(style(e)?.getPropertyValue('opacity') ?? '');
      if (!Number.isNaN(v)) o *= v;
    }
    return o;
  };
  for (const el of Array.from(win.document.body?.querySelectorAll('*') ?? [])) {
    const s = style(el);
    const pos = s?.getPropertyValue('position');
    if (!s || (pos !== 'absolute' && pos !== 'fixed') || (el.textContent ?? '').trim()) continue;
    if (zIndex(el) < 0 || !paintsOpaque(el, s) || opacityOf(el) < 0.9) continue;
    const len = (p: string) => (s.getPropertyValue(p) || rawDecl(el, p)).trim();
    // `inset` is jsdom's view of all four sides at once ("0px" or "0px auto auto 0px"); a side it leaves out is read
    // on its own. A side at 0 or beyond the block's edge, and a size of 100% or more, reach the edge.
    const [it, ir = it, ib = it, il = ir] = len('inset').split(/\s+/).filter(Boolean);
    const side: Record<string, string | undefined> = { top: it, right: ir, bottom: ib, left: il };
    const edge = (p: string) => {
      const v = px(len(p)) ?? px(side[p] ?? '');
      return v !== null && v <= 0;
    };
    const full = (p: string) => /^\d+(?:\.\d+)?%$/.test(len(p)) && parseFloat(len(p)) >= 100;
    if (!(edge('top') && (edge('bottom') || full('height')) && edge('left') && (edge('right') || full('width')))) continue;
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
      const extra = parent && inheritedReasons.length === 0 ? colourReason(parent) ?? coverReason(parent) ?? behindReason(parent) ?? clipReason(parent) : null;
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
