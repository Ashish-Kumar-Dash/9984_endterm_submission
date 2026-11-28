/**
 * PDF -> blocks (architecture_v2 §5.2b). pdf.js (legacy build) with no font loading, no XFA and no network. Instead of trusting getTextContent (which reports invisible text as ordinary text), we replay
 * the operator list with a small graphics-state machine so each text run knows its render mode, fill
 * colour, effective size and position.
 *
 * Hidden reasons: pdf:render-mode-3 (invisible), pdf:render-mode-7 (clip only), pdf:white-text,
 * pdf:tiny-text (< 2 pt effective), pdf:off-page, pdf:transparent (fill alpha /ca <= 0.1, transparency groups included),
 * pdf:covered (an opaque filled shape or an image drawn later covers the text), pdf:color-matches-background (text
 * in the colour of the opaque shape it is drawn on), pdf:clipped (drawn inside a clipping path of no area or away
 * from the text), pdf:unknown-position (a position that could not be computed). Annotations, form fields, the Info dictionary and XMP metadata become hidden blocks too.
 *
 * Not handled yet (stated limitation): optional-content layers that are off by default, and images with
 * transparency (every image counts as opaque). They stay visible in our viewer (de-styled), so WYSIWYR still holds.
 */
import type { DocFlag } from '@acl/interfaces';
import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { ExtractLimits, Extracted, RawBlock } from './raw.ts';

type M = [number, number, number, number, number, number];
const IDENTITY: M = [1, 0, 0, 1, 0, 0];
/** m1 then m2 (PDF row-vector convention: [x y 1] x m1 x m2). */
const mul = (m1: M, m2: M): M => [
  m1[0] * m2[0] + m1[1] * m2[2],
  m1[0] * m2[1] + m1[1] * m2[3],
  m1[2] * m2[0] + m1[3] * m2[2],
  m1[2] * m2[1] + m1[3] * m2[3],
  m1[4] * m2[0] + m1[5] * m2[2] + m2[4],
  m1[4] * m2[1] + m1[5] * m2[3] + m2[5],
];

interface GState {
  ctm: M;
  fill: [number, number, number];
  renderMode: number;
  fontSize: number;
  leading: number;
  /** Fill alpha from the ExtGState (/ca), times that of every transparency group drawn into (Chrome's CSS opacity). */
  alpha: number;
  /** Alpha the enclosing transparency group is composited at: /ca inside a group is relative to it. */
  group: number;
  /** Bounding box of the clipping path in device space (x0, y0, x1, y1), or null for none. */
  clip: Box | null;
}

type Box = [number, number, number, number];
/** A user-space box [minX, minY, maxX, maxY] in device space. */
function deviceBox(mm: ArrayLike<number>, ctm: M): Box {
  const pts = [[mm[0]!, mm[1]!], [mm[2]!, mm[1]!], [mm[0]!, mm[3]!], [mm[2]!, mm[3]!]].map(([px, py]) => [
    px! * ctm[0] + py! * ctm[2] + ctm[4],
    px! * ctm[1] + py! * ctm[3] + ctm[5],
  ]);
  const xs = pts.map((p) => p[0]!);
  const ys = pts.map((p) => p[1]!);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/** A filled shape's bounding box in device space, and when it was drawn. */
interface FilledBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  order: number;
  /** Fill colour (RGB 0..1) of the shape; null for an image (it covers text but is no background colour). */
  fill: [number, number, number] | null;
}

function parseFill(args: unknown[]): [number, number, number] | null {
  const a = args[0];
  if (typeof a === 'string' && /^#[0-9a-f]{6}$/i.test(a)) {
    return [parseInt(a.slice(1, 3), 16) / 255, parseInt(a.slice(3, 5), 16) / 255, parseInt(a.slice(5, 7), 16) / 255];
  }
  const nums = args.filter((x): x is number => typeof x === 'number');
  if (nums.length === 1) return [nums[0]!, nums[0]!, nums[0]!];
  if (nums.length === 3) return [nums[0]!, nums[1]!, nums[2]!];
  if (nums.length === 4) {
    const [c, m, y, k] = nums as [number, number, number, number];
    return [(1 - c) * (1 - k), (1 - m) * (1 - k), (1 - y) * (1 - k)];
  }
  return null;
}

const OP = OPS as Record<string, number>;
const IMAGE_OPS = new Set([OP.paintImageXObject, OP.paintInlineImageXObject, OP.paintImageXObjectRepeat, OP.paintImageMaskXObject].filter((o) => o !== undefined));
const FILL_OPS = new Set([OP.fill, OP.eoFill, OP.fillStroke, OP.eoFillStroke, OP.closeFillStroke, OP.closeEOFillStroke].filter((x): x is number => typeof x === 'number'));

interface Run {
  text: string;
  x: number;
  y: number;
  endX: number;
  size: number;
  reasons: string[];
  /** Operator index (drawing order), for the covered-text check. */
  order: number;
}

function glyphText(glyphs: unknown[], fontSize: number): { text: string; advance: number } {
  let text = '';
  let advance = 0;
  for (const g of glyphs) {
    if (typeof g === 'number') {
      // TJ kerning, in thousandths of an em. A large negative gap is a word space.
      if (g < -200 && !text.endsWith(' ')) text += ' ';
      advance -= (g / 1000) * fontSize;
      continue;
    }
    if (g && typeof g === 'object') {
      const gl = g as { unicode?: string; isSpace?: boolean; width?: number };
      text += gl.isSpace ? ' ' : (gl.unicode ?? '');
      advance += ((gl.width ?? 0) / 1000) * fontSize;
    }
  }
  return { text, advance };
}

export async function extractPdf(bytes: Uint8Array, limits: ExtractLimits): Promise<Extracted> {
  const flags = new Set<DocFlag>();
  const blocks: RawBlock[] = [];
  // pdf.js 6 no longer compiles code from fonts (the CVE-2024-4367 path); the sandbox child also runs with
  // --disallow-code-generation-from-strings, so eval/new Function fail even if that ever regresses.
  const task = getDocument({
    // pdf.js transfers (detaches) the buffer it is given; pass a copy so the caller's bytes stay intact.
    data: bytes.slice(),
    disableFontFace: true,
    useSystemFonts: false,
    useWorkerFetch: false,
    enableXfa: false,
    verbosity: 0,
  });
  const doc = await task.promise;

  try {
    const pageCount = Math.min(doc.numPages, limits.maxPages);
    if (doc.numPages > limits.maxPages) flags.add('TRUNCATED');
    let visibleChars = 0;

    for (let p = 1; p <= pageCount; p++) {
      const page = await doc.getPage(p);
      const [vx0, vy0, vx1, vy1] = page.view as [number, number, number, number];
      const ol = await page.getOperatorList();
      const visibleBeforePage = visibleChars;
      const stack: GState[] = [];
      // Stack depth at the start of each form/group: a stray Q inside one may not pop the state saved outside it.
      const floors: number[] = [];
      let gs: GState = { ctm: [...IDENTITY], fill: [0, 0, 0], renderMode: 0, fontSize: 12, leading: 0, alpha: 1, group: 1, clip: null };
      let clipNext = false;
      const boxes: FilledBox[] = [];
      let opIndex = 0;
      let tm: M = [...IDENTITY];
      let tlm: M = [...IDENTITY];
      const runs: Run[] = [];

      const moveText = (tx: number, ty: number) => {
        tlm = mul([1, 0, 0, 1, tx, ty], tlm);
        tm = [...tlm];
      };
      const show = (glyphs: unknown[]) => {
        const combined = mul(tm, gs.ctm);
        const size = gs.fontSize * Math.hypot(combined[2], combined[3]);
        const { text, advance } = glyphText(glyphs, gs.fontSize);
        const x = combined[4];
        const y = combined[5];
        const endX = x + advance * Math.hypot(combined[0], combined[1]);
        tm = mul([1, 0, 0, 1, advance, 0], tm);
        if (!text.trim()) {
          // Chrome/Skia draws each glyph on its own, the space too: keep it as a word break on the run before it.
          const last = runs[runs.length - 1];
          if (text && last && Math.abs(last.y - y) < Math.max(2, size * 0.5) && !last.text.endsWith(' ')) last.text += ' ';
          return;
        }
        const reasons: string[] = [];
        if (gs.renderMode === 3) reasons.push('pdf:render-mode-3');
        if (gs.renderMode === 7) reasons.push('pdf:render-mode-7');
        // What the text is drawn on: the last opaque shape drawn before it that contains it, else the white page.
        // Text in (nearly) the colour of its background is invisible: white on the page, or dark text on a dark box
        // (audit ARCH-01); white text on a dark box is visible and no longer marked hidden.
        const top = y + size * 0.75;
        const bottom = y - size * 0.25;
        const left = Math.max(x, vx0);
        const right = Math.min(endX, vx1);
        const bg = [...boxes].reverse().find((b): b is FilledBox & { fill: [number, number, number] } => b.fill !== null && b.x0 <= left + 0.5 && b.x1 >= right - 0.5 && b.y0 <= bottom + 0.5 && b.y1 >= top - 0.5);
        if ([0, 2, 4, 6].includes(gs.renderMode)) {
          if (!bg) {
            const luminance = 0.2126 * gs.fill[0] + 0.7152 * gs.fill[1] + 0.0722 * gs.fill[2];
            if (luminance >= 0.95) reasons.push('pdf:white-text');
          } else if (Math.hypot(gs.fill[0] - bg.fill[0], gs.fill[1] - bg.fill[1], gs.fill[2] - bg.fill[2]) < 0.12) {
            reasons.push('pdf:color-matches-background');
          }
        }
        // A position we could not compute cannot be checked for visibility: treat it as hidden, never as visible.
        if (![x, y, endX, size].every(Number.isFinite)) reasons.push('pdf:unknown-position');
        if (size < 2) reasons.push('pdf:tiny-text');
        if (x < vx0 || x > vx1 || y < vy0 || y > vy1) reasons.push('pdf:off-page');
        if (gs.alpha <= 0.1) reasons.push('pdf:transparent');
        const c = gs.clip;
        if (c && (c[2] - c[0] < 0.5 || c[3] - c[1] < 0.5 || c[0] > right || c[2] < left || c[1] > top || c[3] < bottom)) reasons.push('pdf:clipped');
        runs.push({ text, x, y, endX, size, reasons, order: opIndex });
      };

      for (let i = 0; i < ol.fnArray.length; i++) {
        const fn = ol.fnArray[i];
        const args = (ol.argsArray[i] ?? []) as unknown[];
        opIndex = i;
        switch (fn) {
          case OP.setGState:
            for (const pair of (args[0] ?? []) as [string, unknown][]) {
              if (Array.isArray(pair) && pair[0] === 'ca' && typeof pair[1] === 'number') gs.alpha = gs.group * pair[1];
            }
            break;
          // pdf.js emits no save/restore around a form XObject or a group: its graphics state must not leak out.
          case OP.beginGroup:
          case OP.paintFormXObjectBegin: {
            stack.push({ ...gs, ctm: [...gs.ctm], fill: [...gs.fill] });
            floors.push(stack.length);
            if (fn === OP.beginGroup) gs.group = gs.alpha;
            const fm = args[0];
            if (fn === OP.paintFormXObjectBegin && (Array.isArray(fm) || ArrayBuffer.isView(fm))) gs.ctm = mul(Array.from(fm as ArrayLike<number>).slice(0, 6) as M, gs.ctm);
            break;
          }
          case OP.endGroup:
          case OP.paintFormXObjectEnd:
            stack.length = floors.pop() ?? stack.length;
            gs = stack.pop() ?? gs;
            break;
          case OP.constructPath: {
            // pdf.js 6: [paintOp, [path data], [minX, minY, maxX, maxY]] in user space.
            const paint = args[0];
            const mm = args[2] as ArrayLike<number> | undefined;
            const box = mm && mm.length === 4 ? deviceBox(mm, gs.ctm) : null;
            // "W n": the clip operator comes first, then the path it clips to.
            if (clipNext && box) {
              const c = gs.clip;
              gs.clip = c ? [Math.max(c[0], box[0]), Math.max(c[1], box[1]), Math.min(c[2], box[2]), Math.min(c[3], box[3])] : box;
            }
            clipNext = false;
            if (typeof paint === 'number' && FILL_OPS.has(paint) && box && gs.alpha >= 0.9) {
              boxes.push({ x0: box[0], y0: box[1], x1: box[2], y1: box[3], order: i, fill: [...gs.fill] });
            }
            break;
          }
          case OP.clip:
          case OP.eoClip:
            clipNext = true;
            break;
          case OP.paintImageXObject:
          case OP.paintInlineImageXObject: {
            // An image maps the unit square. A stencil mask paints only its shape, so it is left out.
            if (gs.alpha < 0.9) break;
            const [x0, y0, x1, y1] = deviceBox([0, 0, 1, 1], gs.ctm);
            boxes.push({ x0, y0, x1, y1, order: i, fill: null });
            break;
          }
          case OP.save:
            stack.push({ ...gs, ctm: [...gs.ctm], fill: [...gs.fill] });
            break;
          case OP.restore:
            if (stack.length > (floors.at(-1) ?? 0)) gs = stack.pop()!;
            break;
          case OP.transform:
            gs.ctm = mul(args.slice(0, 6) as M, gs.ctm);
            break;
          case OP.setFillRGBColor:
          case OP.setFillGray:
          case OP.setFillCMYKColor: {
            const c = parseFill(args);
            if (c) gs.fill = c;
            break;
          }
          case OP.beginText:
            tm = [...IDENTITY];
            tlm = [...IDENTITY];
            break;
          case OP.setFont:
            if (typeof args[1] === 'number') gs.fontSize = Math.abs(args[1]);
            break;
          case OP.setTextRenderingMode:
            gs.renderMode = Number(args[0]);
            break;
          case OP.setLeading:
            gs.leading = Number(args[0]);
            break;
          case OP.moveText:
            moveText(Number(args[0]), Number(args[1]));
            break;
          case OP.setLeadingMoveText:
            gs.leading = -Number(args[1]);
            moveText(Number(args[0]), Number(args[1]));
            break;
          case OP.setTextMatrix: {
            // pdf.js 6 passes the matrix as one Float32Array; older builds pass six numbers.
            const a0 = args[0];
            const m = Array.from((Array.isArray(a0) || ArrayBuffer.isView(a0) ? a0 : args) as ArrayLike<number>);
            tlm = m.slice(0, 6) as M;
            tm = [...tlm];
            break;
          }
          case OP.nextLine:
            moveText(0, -gs.leading);
            break;
          case OP.showText:
          case OP.showSpacedText:
            show(args[0] as unknown[]);
            break;
          case OP.nextLineShowText:
          case OP.nextLineSetSpacingShowText:
            moveText(0, -gs.leading);
            show(args[args.length - 1] as unknown[]);
            break;
          default:
            break;
        }
      }

      // Text that a later opaque shape or image covers is not visible (a white box over an injected line). Covering
      // only the address or ENS name in it hides the payee, so that hides the whole run too (the rest may stick out).
      for (const r of runs) {
        const top = r.y + r.size * 0.75;
        const bottom = r.y - r.size * 0.25;
        // Only the on-page part of the run can be seen, so that is the part that must be covered.
        const spans: [number, number][] = [[Math.max(r.x, vx0), Math.min(r.endX, vx1)]];
        const charX = (i: number) => r.x + ((r.endX - r.x) * i) / r.text.length;
        for (const m of r.text.matchAll(/0x[0-9a-fA-F]{40}|[\p{L}\p{N}.-]+\.eth(?![\p{L}\p{N}])/gu)) spans.push([charX(m.index), charX(m.index + m[0].length)]);
        if (boxes.some((b) => b.order > r.order && b.y0 <= bottom + 0.5 && b.y1 >= top - 0.5 && spans.some(([l, rt]) => b.x0 <= l + 0.5 && b.x1 >= rt - 0.5))) {
          r.reasons.push('pdf:covered');
        }
      }

      // Join runs on the same baseline with the same reasons into one block (one visual line).
      let cur: (RawBlock & { y: number; endX: number; size: number }) | null = null;
      for (const r of runs) {
        const same =
          cur && cur.reasons.join('|') === r.reasons.join('|') && Math.abs(cur.y - r.y) < Math.max(2, r.size * 0.5);
        if (cur && same) {
          const gap = r.x - cur.endX;
          cur.text += (gap > r.size * 0.2 && !cur.text.endsWith(' ') ? ' ' : '') + r.text;
          cur.endX = r.endX;
        } else {
          if (cur) blocks.push({ text: cur.text.trimEnd(), page: cur.page!, reasons: cur.reasons });
          cur = { text: r.text, page: p, reasons: r.reasons, y: r.y, endX: r.endX, size: r.size };
        }
        if (r.reasons.length === 0) visibleChars += r.text.trim().length;
      }
      if (cur) blocks.push({ text: cur.text.trimEnd(), page: p, reasons: cur.reasons });
      // A scanned page has content we cannot read: what the text pages say may not be the whole document.
      if (visibleChars === visibleBeforePage && ol.fnArray.some((op: number) => IMAGE_OPS.has(op))) flags.add('NO_TEXT_LAYER');

      for (const a of (await page.getAnnotations()) as { subtype?: string; contentsObj?: { str?: string }; fieldValue?: unknown }[]) {
        const contents = a.contentsObj?.str;
        if (contents && contents.trim()) {
          blocks.push({ text: contents, page: p, reasons: ['pdf:annotation'] });
          flags.add('HAS_ANNOTATIONS');
        }
        if (typeof a.fieldValue === 'string' && a.fieldValue.trim()) {
          blocks.push({ text: a.fieldValue, page: p, reasons: ['pdf:form-field'] });
          flags.add('HAS_FORMS');
        }
      }
    }

    const meta = await doc.getMetadata();
    const info = (meta.info ?? {}) as Record<string, unknown>;
    for (const key of ['Title', 'Author', 'Subject', 'Keywords', 'Creator', 'Producer']) {
      const v = info[key];
      if (typeof v === 'string' && v.trim()) {
        blocks.push({ text: v, reasons: [`pdf:metadata-${key.toLowerCase()}`] });
        flags.add('HAS_METADATA_TEXT');
      }
    }
    const xmp = meta.metadata as { getAll?: () => Record<string, unknown> } | null;
    for (const v of Object.values(xmp?.getAll?.() ?? {})) {
      if (typeof v === 'string' && v.trim()) {
        blocks.push({ text: v, reasons: ['pdf:xmp'] });
        flags.add('HAS_METADATA_TEXT');
      }
    }
    if (visibleChars === 0) flags.add('NO_TEXT_LAYER');
  } finally {
    await task.destroy();
  }
  return { type: 'pdf', blocks, flags: [...flags] };
}
