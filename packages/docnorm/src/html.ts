/**
 * HTML -> blocks (architecture_v2 §5.2b). jsdom with scripts never run and external resources never loaded.
 * Nothing is dropped: text a person would not see keeps its place as a hidden block with the reason(s).
 *
 * Limitation (stated in §10.4): only inline styles and <style> rules apply, and jsdom's cascade is partial.
 * That is acceptable because the viewer shows the de-styled text, so anything missed here is still visible
 * to the user (WYSIWYR).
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
  const background = (el: Element): [number, number, number] => {
    for (let e: Element | null = el; e; e = e.parentElement) {
      const s = style(e);
      const inline = (e as HTMLElement).style;
      // The computed background-color is "rgba(0, 0, 0, 0)" when only the shorthand is set, so every source
      // is tried in turn (attackgen: black text on a black "background:#000" parent was read as visible).
      for (const v of [s?.getPropertyValue('background-color'), s?.getPropertyValue('background'), inline?.getPropertyValue('background-color'), inline?.getPropertyValue('background'), rawDecl(e, 'background')]) {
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
    if (/inset\(\s*(50|100)%\s*\)|circle\(\s*0/.test(get('clip-path'))) r.push('css:clipped');
    const overflowHidden = get('overflow') === 'hidden';
    if (overflowHidden && (px(get('height')) === 0 || px(get('width')) === 0 || px(get('max-height')) === 0)) r.push('css:zero-size');
    if (/scale\(\s*0(\.0+)?\s*\)/.test(get('transform'))) r.push('css:zero-size');
    if (el.hasAttribute('hidden')) r.push('html:hidden-attribute');
    if (el.getAttribute('aria-hidden') === 'true') r.push('html:aria-hidden');
    return r;
  };

  const colourReason = (el: Element): string | null => {
    const c = parseColour(inherited(el, 'color'));
    if (c === 'transparent') return 'css:transparent-text';
    if (c && colourDistance(c, background(el)) < 30) return 'css:color-matches-background';
    return null;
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
      const extra = parent && inheritedReasons.length === 0 ? colourReason(parent) : null;
      push(node.nodeValue ?? '', extra ? [...inheritedReasons, extra] : inheritedReasons);
      return;
    }
    if (node.nodeType !== win.Node.ELEMENT_NODE) return;
    const el = node as Element;
    const tag = el.tagName.toUpperCase();
    const own = [...new Set([...inheritedReasons, ...styleReasons(el), ...(NON_RENDERED[tag] ? [NON_RENDERED[tag]!] : [])])];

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
