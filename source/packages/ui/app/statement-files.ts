/**
 * The statement as files to download: a PDF (written here, no library: plain text in the PDF's built-in Helvetica and
 * Courier, A4, as many pages as needed) and a CSV for spreadsheets. Pure: no DOM, so tests run them under Node.
 */
import type { HistoryEntry } from './api.ts';
import { describeEntry, STATUS_LABEL, timeLabel, type StatementData } from './Statement.tsx';

/* ---------------------------------------------------------------- PDF */

const W = 595.28;
const H = 841.89;
const M = 48;
type Font = 'F1' | 'F2' | 'F3'; // Helvetica, Helvetica-Bold, Courier
type RGB = [number, number, number];
const INK: RGB = [0.05, 0.14, 0.1];
const GREY: RGB = [0.37, 0.38, 0.33];
const STATUS_RGB: Record<string, RGB> = { Confirmed: [0.07, 0.46, 0.28], 'Mined, not checked': [0.55, 0.34, 0], Pending: [0.27, 0.28, 0.23], Failed: [0.75, 0.15, 0.2] };

/**
 * Text the built-in PDF fonts can draw: WinAnsi (Latin-1 here), with a few typographic marks mapped to plain ones and
 * anything else as "?". Then PDF string escaping for \ ( ).
 */
export function pdfText(s: string): string {
  const plain = s.replace(/…/g, '...').replace(/[–—]/g, '-').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/·/g, '-');
  let out = '';
  for (const ch of plain) out += ch.codePointAt(0)! < 256 ? ch : '?';
  return out.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)').replace(/[\r\n]/g, ' ');
}

/** Rough text width per font (average em per character): enough to right-align short words and to cut long lines. */
const EM: Record<Font, number> = { F1: 0.53, F2: 0.6, F3: 0.6 };
const width = (s: string, size: number, font: Font = 'F1') => s.length * size * EM[font];
const fit = (s: string, size: number, max: number) => (width(s, size) <= max ? s : `${s.slice(0, Math.max(1, Math.floor(max / (size * EM.F1)) - 3))}...`);

class Pages {
  pages: string[][] = [[]];
  y = H - M;
  private get ops() { return this.pages.at(-1)!; }
  text(x: number, y: number, s: string, size: number, font: Font = 'F1', rgb: RGB = INK) {
    this.ops.push(`${rgb.map((c) => c.toFixed(3)).join(' ')} rg BT /${font} ${size} Tf ${x.toFixed(2)} ${y.toFixed(2)} Td (${pdfText(s)}) Tj ET`);
  }
  line(x1: number, y1: number, x2: number, y2: number, w = 0.6, rgb: RGB = [0.85, 0.84, 0.79]) {
    this.ops.push(`${rgb.map((c) => c.toFixed(3)).join(' ')} RG ${w} w ${x1.toFixed(2)} ${y1.toFixed(2)} m ${x2.toFixed(2)} ${y2.toFixed(2)} l S`);
  }
  /** Room for `h` points below the cursor, else a new page. */
  need(h: number) {
    if (this.y - h >= M + 20) return;
    this.pages.push([]);
    this.y = H - M;
  }
}

export function statementPdf(d: StatementData): Uint8Array {
  const p = new Pages();
  // Heading
  p.text(M, p.y - 20, d.title, 22, 'F2');
  p.text(M, p.y - 38, d.periodLabel, 11, 'F1', GREY);
  const right = (s: string, y: number, size: number, font: Font = 'F1', rgb: RGB = GREY) => p.text(W - M - width(s, size, font), y, s, size, font, rgb);
  if (d.account) right(d.account, p.y - 14, 8, 'F3');
  if (d.network) right(d.network, p.y - 26, 9);
  right(`Generated ${d.generated}`, p.y - 38, 9);
  p.y -= 50;
  p.line(M, p.y, W - M, p.y, 1.4, INK);
  p.y -= 26;
  // Summary
  const sums: Array<[string, string, RGB]> = [['Transactions', String(d.count), INK], ...d.byStatus.map(([k, n]) => [k, String(n), STATUS_RGB[k] ?? INK] as [string, string, RGB]), ...d.totals.map(([sym, n]) => [`Sent in ${sym}`, n.toLocaleString('en-US', { maximumFractionDigits: 8 }), INK] as [string, string, RGB])];
  let x = M;
  for (const [k, v, rgb] of sums) {
    const colW = Math.max(width(k, 8), width(v, 14, 'F2')) + 22;
    if (x + colW > W - M) { x = M; p.y -= 34; }
    p.text(x, p.y, k, 8, 'F1', GREY);
    p.text(x, p.y - 16, v, 14, 'F2', rgb);
    x += colW;
  }
  p.y -= 40;
  if (d.count === 0) p.text(M, p.y, 'No transactions in this period.', 11, 'F1', GREY);
  // Months, days, rows
  for (const m of d.months) {
    p.need(60);
    p.text(M, p.y, m.label, 14, 'F2');
    p.y -= 6;
    p.line(M, p.y, W - M, p.y);
    p.y -= 18;
    for (const day of m.days) {
      p.need(48);
      p.text(M, p.y, day.label.toUpperCase(), 8, 'F2', GREY);
      p.y -= 16;
      for (const e of day.rows) {
        p.need(34);
        const status = STATUS_LABEL[e.status];
        p.text(M, p.y, timeLabel(e.created_at), 10, 'F1', GREY);
        p.text(M + 52, p.y, fit(describeEntry(e), 10, W - 2 * M - 52 - 110), 10);
        p.text(W - M - width(status, 9, 'F2'), p.y, status, 9, 'F2', STATUS_RGB[status] ?? INK);
        p.text(M + 52, p.y - 12, e.tx_hash, 7, 'F3', GREY);
        p.y -= 20;
        p.line(M + 52, p.y + 4, W - M, p.y + 4, 0.4);
        p.y -= 6;
      }
      p.y -= 4;
    }
    p.y -= 8;
  }
  p.need(30);
  p.text(M, p.y - 6, "From this app's encrypted history on this computer. Amounts are as shown on the confirmation screen; network fees are not included.", 7.5, 'F1', GREY);

  // Assemble: catalog, page tree, three fonts, then a page and its content stream per page.
  const total = p.pages.length;
  const objs: string[] = [];
  const pageIds = p.pages.map((_, i) => 6 + i * 2);
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objs[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${total} >>`;
  objs[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
  objs[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';
  objs[5] = '<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>';
  p.pages.forEach((ops, i) => {
    const footer = `0.370 0.380 0.330 rg BT /F1 8 Tf ${(W - M - 60).toFixed(2)} ${(M - 20).toFixed(2)} Td (${pdfText(`Page ${i + 1} of ${total}`)}) Tj ET`;
    const stream = [...ops, footer].join('\n');
    objs[pageIds[i]!] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >> /Contents ${pageIds[i]! + 1} 0 R >>`;
    objs[pageIds[i]! + 1] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  });
  let out = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
  const offsets: number[] = [];
  for (let id = 1; id < objs.length; id++) {
    offsets[id] = out.length;
    out += `${id} 0 obj\n${objs[id]}\nendobj\n`;
  }
  const xref = out.length;
  out += `xref\n0 ${objs.length}\n0000000000 65535 f \n${offsets.slice(1).map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  // Every character is below 256 (pdfText), so one character is one byte and the offsets above are byte offsets.
  return Uint8Array.from(out, (c) => c.charCodeAt(0));
}

/* ---------------------------------------------------------------- CSV */

/** One CSV cell: quoted when needed, and a leading = + - @ is defused so a spreadsheet never runs a contact name as a formula. */
export function csvCell(v: string): string {
  const safe = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

const VERB: Record<string, string> = { TRANSFER_NATIVE: 'Sent', TRANSFER_ERC20: 'Sent', APPROVE: 'Approved', REVOKE_APPROVAL: 'Revoked' };

export function statementCsv(d: StatementData): string {
  const head = ['Date', 'Time', 'Action', 'Amount', 'Counterparty', 'Counterparty address', 'Status', 'Transaction hash'];
  const rows: HistoryEntry[] = d.months.flatMap((m) => m.days.flatMap((day) => day.rows));
  const lines = rows.map((e) => {
    const t = new Date(e.created_at);
    const date = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
    return [date, timeLabel(e.created_at), VERB[e.action] ?? e.action, e.amount_display, e.counterparty_label ?? '', e.counterparty, STATUS_LABEL[e.status], e.tx_hash].map(csvCell).join(',');
  });
  // A byte-order mark so Excel reads the file as UTF-8 (contact names keep their letters).
  return `\ufeff${[head.join(','), ...lines].join('\r\n')}\r\n`;
}
