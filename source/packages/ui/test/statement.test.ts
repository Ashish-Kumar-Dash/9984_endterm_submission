import { describe, expect, it } from 'vitest';
import type { HistoryEntry } from '../app/api.ts';
import { buildStatement, monthsOf, statementHtml, totalsSent } from '../app/Statement.tsx';

const e = (created_at: string, amount_display: string, status: HistoryEntry['status'] = 'CONFIRMED', label: string | null = null): HistoryEntry => ({
  request_id: created_at, created_at, action: 'TRANSFER_ERC20', amount_display, counterparty: '0x' + 'a'.repeat(40), counterparty_label: label, tx_hash: '0x' + 'b'.repeat(64), status,
});

describe('account statement', () => {
  const entries = [e('2026-10-03T10:00:00', '5 USDC'), e('2026-11-02T09:00:00', '2.5 USDC'), e('2026-11-02T18:00:00', '1 USDC', 'FAILED'), e('2026-11-20T12:00:00', '0.01 ETH')];

  it('groups one month by day, oldest first, and sums only payments that landed', () => {
    expect(monthsOf(entries)).toEqual(['2026-11', '2026-10']);
    const s = buildStatement({ entries, account: null, network: null, period: '2026-11', now: new Date() });
    expect(s.count).toBe(3);
    expect(s.months).toHaveLength(1);
    expect(s.months[0]!.days.map((d) => d.rows.length)).toEqual([2, 1]);
    expect(totalsSent(entries.slice(1))).toEqual([['USDC', 2.5], ['ETH', 0.01]]);
  });

  it('escapes contact names in the downloaded file', () => {
    const s = buildStatement({ entries: [e('2026-11-02T09:00:00', '1 USDC', 'CONFIRMED', '<img src=x onerror=alert(1)>')], account: null, network: null, period: 'all', now: new Date() });
    const html = statementHtml(s);
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });
});

describe('statement files', () => {
  const many = Array.from({ length: 60 }, (_, i) => e(`2026-11-${String(1 + (i % 28)).padStart(2, '0')}T${String(8 + (i % 10)).padStart(2, '0')}:00:00`, `${i + 1} USDC`, i % 7 ? 'CONFIRMED' : 'FAILED', i === 3 ? 'Morgan (work) \\ é 你' : null));

  it('writes a PDF whose cross-reference table points at every object, across several pages', async () => {
    const { statementPdf } = await import('../app/statement-files.ts');
    const bytes = statementPdf(buildStatement({ entries: many, account: '0x' + 'c'.repeat(40), network: 'Sepolia', period: 'all', now: new Date() }));
    const pdf = String.fromCharCode(...bytes);
    expect(pdf.startsWith('%PDF-1.4')).toBe(true);
    expect(pdf.trimEnd().endsWith('%%EOF')).toBe(true);
    const xrefAt = Number(/startxref\n(\d+)/.exec(pdf)![1]);
    expect(pdf.slice(xrefAt, xrefAt + 4)).toBe('xref');
    const offsets = [...pdf.slice(xrefAt).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
    offsets.forEach((o, i) => expect(pdf.slice(o, o + `${i + 1} 0 obj`.length)).toBe(`${i + 1} 0 obj`));
    expect(Number(/\/Count (\d+)/.exec(pdf)![1])).toBeGreaterThan(1);
    // Brackets and backslashes are escaped; letters the built-in fonts lack become "?".
    expect(pdf).toContain('Morgan \\(work\\) \\\\ \xe9 ?');
  });

  it('writes a CSV that a spreadsheet cannot run as a formula', async () => {
    const { csvCell, statementCsv } = await import('../app/statement-files.ts');
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(csvCell('Alice, Bob')).toBe('"Alice, Bob"');
    const csv = statementCsv(buildStatement({ entries: many.slice(0, 3), account: null, network: null, period: 'all', now: new Date() }));
    expect(csv.split('\r\n')[0]).toBe('\ufeffDate,Time,Action,Amount,Counterparty,Counterparty address,Status,Transaction hash');
    expect(csv.trim().split('\r\n')).toHaveLength(4);
  });
});
