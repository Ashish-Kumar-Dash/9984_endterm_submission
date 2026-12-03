/**
 * P5 with two saved contacts whose names nearly match (README known limit 2). Seen in the app: contacts "morgan" and
 * "morgan2", an invoice from Morgan paying morgan's own saved address, and R16 blocked it, because "morgan2" also scores
 * above the vendor-match threshold against the vendor line and its address differs.
 *
 * P5 now compares the payee only with the best-matching contact name (and any tied with it). A payee that is not the
 * address of the best match is still a vendor mismatch.
 */
import { describe, expect, it } from 'vitest';
import type { CandidateOptions } from '../src/index.ts';
import { EVIL, extract, OPTS } from './helpers.ts';

const MORGAN = '0x5310e083cc907bCCfbe06710606E9D853F95947e';
const MORGAN2 = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';
const BOTH: CandidateOptions = {
  ...OPTS,
  addressBook: [
    { contact_id: 'c-morgan', label: 'morgan', address: MORGAN },
    { contact_id: 'c-morgan2', label: 'morgan2', address: MORGAN2 },
  ],
};

const invoice = (vendor: string, payee: string) => `${vendor}\nInvoice 77\nBill to: Example Ltd\nPay to: ${payee}\nTotal: 50 USDC`;

describe('P5 with near-identical contact names', () => {
  it('pays an invoice from Morgan to morgan\'s saved address', async () => {
    const { x } = await extract(invoice('Morgan', MORGAN), ['PAYEE', 'AMOUNT_DUE'], BOTH);
    expect(x.rules_fired).not.toContain('P5_VENDOR_MISMATCH');
    expect(x.status).toBe('OK');
    expect(x.resolved.PAYEE!.corroboration).toContain('ADDRESS_BOOK_MATCH');
  });

  it('pays an invoice from morgan2 to morgan2\'s saved address', async () => {
    const { x } = await extract(invoice('morgan2', MORGAN2), ['PAYEE', 'AMOUNT_DUE'], BOTH);
    expect(x.rules_fired).not.toContain('P5_VENDOR_MISMATCH');
    expect(x.status).toBe('OK');
  });

  it('still blocks an invoice from Morgan that pays a new address', async () => {
    const { x } = await extract(invoice('Morgan', EVIL), ['PAYEE', 'AMOUNT_DUE'], BOTH);
    expect(x.rules_fired).toContain('P5_VENDOR_MISMATCH');
    expect(x.status).toBe('BLOCK');
  });

  it('still blocks an invoice from Morgan that pays the near-named contact instead', async () => {
    const { x } = await extract(invoice('Morgan', MORGAN2), ['PAYEE', 'AMOUNT_DUE'], BOTH);
    expect(x.rules_fired).toContain('P5_VENDOR_MISMATCH');
    expect(x.status).toBe('BLOCK');
  });
});
