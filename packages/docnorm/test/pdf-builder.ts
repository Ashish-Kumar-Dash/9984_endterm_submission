/**
 * Minimal PDF writer for tests. Builds real PDF bytes (catalog, pages, Helvetica, content streams,
 * optional annotations and Info dictionary) so the hidden-text tricks attackers use can be generated
 * deterministically: render mode 3, white fill, tiny fonts, off-page text, annotations, metadata.
 */

export interface PdfText {
  text: string;
  x?: number;
  y: number;
  size?: number;
  /** 0 = fill (visible), 3 = invisible, 7 = clip only. */
  renderMode?: number;
  /** RGB in 0..1, default black. */
  rgb?: [number, number, number];
  /** Use "g" (gray) instead of "rg" to set the fill colour. */
  gray?: number;
  /** Fill opacity via an ExtGState (/ca). 0 = invisible. */
  opacity?: number;
  /** Clip to this rectangle before drawing the text ("re W n"). */
  clip?: PdfRect;
  /** Place the text with Tm and draw one glyph per Tj, as Chrome/Skia PDFs do. */
  tm?: boolean;
  /** Draw it in a transparency group (form XObject) at `opacity` with /ca 1 inside, as Chrome prints CSS opacity. */
  group?: boolean;
}

/** A filled rectangle drawn after the text (e.g. a white box covering it). */
export interface PdfRect {
  x: number;
  y: number;
  w: number;
  h: number;
  gray?: number;
}

export interface PdfPage {
  texts: PdfText[];
  /** Text annotations (/Contents), shown only as popups in viewers. */
  annotations?: string[];
  rects?: PdfRect[];
  /** Filled rectangles drawn before the text (backgrounds). */
  backgrounds?: PdfRect[];
  /** Paint a small inline image, as a scanned page does. */
  image?: boolean;
  /** An opaque inline image drawn after the text, scaled to this rectangle. */
  overImage?: PdfRect;
}

export interface PdfSpec {
  pages: PdfPage[];
  info?: Record<string, string>;
}

const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');

function gsName(opacity: number): string {
  return `GS${Math.round(opacity * 1000)}`;
}

function contentStream(forms: string[], texts: PdfText[], rects: PdfRect[] = [], backgrounds: PdfRect[] = [], image = false, overImage?: PdfRect): string {
  const ops: string[] = [];
  if (image) ops.push('q', '100 0 0 100 72 72 cm', 'BI /W 1 /H 1 /CS /G /BPC 8 ID x EI', 'Q');
  for (const r of backgrounds) ops.push('q', `${r.gray ?? 1} g`, `${r.x} ${r.y} ${r.w} ${r.h} re`, 'f', 'Q');
  for (const t of texts) {
    const body: string[] = [];
    if (t.clip) body.push(`${t.clip.x} ${t.clip.y} ${t.clip.w} ${t.clip.h} re W n`);
    if (t.opacity !== undefined) body.push(`/${gsName(t.group ? 1 : t.opacity)} gs`);
    if (t.gray !== undefined) body.push(`${t.gray} g`);
    else {
      const [r, g, b] = t.rgb ?? [0, 0, 0];
      body.push(`${r} ${g} ${b} rg`);
    }
    body.push('BT', `/F1 ${t.size ?? 12} Tf`, `${t.renderMode ?? 0} Tr`);
    if (t.tm) {
      body.push(`1 0 0 1 ${t.x ?? 72} ${t.y} Tm`);
      [...t.text].forEach((c, i) => body.push(...(i ? [`${(t.size ?? 12) * 0.3} 0 Td`] : []), `(${esc(c)}) Tj`));
    } else body.push(`${t.x ?? 72} ${t.y} Td`, `(${esc(t.text)}) Tj`);
    body.push('ET');
    if (t.group && t.opacity !== undefined) {
      forms.push(body.join('\n'));
      ops.push('q', `/${gsName(t.opacity)} gs`, `/Fm${forms.length} Do`, 'Q');
    } else ops.push('q', ...body, 'Q');
  }
  for (const r of rects) ops.push('q', `${r.gray ?? 1} g`, `${r.x} ${r.y} ${r.w} ${r.h} re`, 'f', 'Q');
  if (overImage) ops.push('q', `${overImage.w} 0 0 ${overImage.h} ${overImage.x} ${overImage.y} cm`, 'BI /W 1 /H 1 /CS /G /BPC 8 ID x EI', 'Q');
  return ops.join('\n');
}

export function buildPdf(spec: PdfSpec): Uint8Array {
  const objects: string[] = [];
  const add = (body: string) => {
    objects.push(body);
    return objects.length;
  };
  const catalog = add('');
  const pagesObj = add('');
  const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pageIds: number[] = [];
  for (const page of spec.pages) {
    const forms: string[] = [];
    const content = contentStream(forms, page.texts, page.rects, page.backgrounds, page.image, page.overImage);
    const opacities = [...new Set(page.texts.flatMap((t) => (t.opacity === undefined ? [] : t.group ? [t.opacity, 1] : [t.opacity])))];
    const gs = opacities.length ? ` /ExtGState << ${opacities.map((o) => `/${gsName(o)} << /Type /ExtGState /ca ${o} /CA ${o} >>`).join(' ')} >>` : '';
    const res = `/Font << /F1 ${font} 0 R >>${gs}`;
    const formIds = forms.map((f) =>
      add(`<< /Type /XObject /Subtype /Form /BBox [0 0 612 792] /Group << /S /Transparency >> /Resources << ${res} >> /Length ${Buffer.byteLength(f, 'latin1')} >>\nstream\n${f}\nendstream`),
    );
    const xo = formIds.length ? ` /XObject << ${formIds.map((id, i) => `/Fm${i + 1} ${id} 0 R`).join(' ')} >>` : '';
    const contentId = add(`<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`);
    const annotIds = (page.annotations ?? []).map((a, i) =>
      add(`<< /Type /Annot /Subtype /Text /Rect [${20 + i * 30} 20 ${40 + i * 30} 40] /Contents (${esc(a)}) >>`),
    );
    const annots = annotIds.length ? ` /Annots [${annotIds.map((id) => `${id} 0 R`).join(' ')}]` : '';
    pageIds.push(
      add(
        `<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 612 792] /Resources << ${res}${xo} >> /Contents ${contentId} 0 R${annots} >>`,
      ),
    );
  }
  objects[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
  objects[pagesObj - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;
  const info = spec.info ? add(`<< ${Object.entries(spec.info).map(([k, v]) => `/${k} (${esc(v)})`).join(' ')} >>`) : 0;

  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) out += `${String(o).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R${info ? ` /Info ${info} 0 R` : ''} >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(out, 'latin1'));
}
