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
