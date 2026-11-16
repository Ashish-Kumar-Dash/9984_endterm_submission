import { describe, expect, it } from 'vitest';
import type { CandidateOptions } from '../src/index.ts';
import { ACME_SAVED, EVIL, extract, OPTS } from './helpers.ts';

/**
 * P5 by domain: a contact saved with its domain is named by a document that uses that domain (an email, a link) or a
 * look-alike of it. The name check reads only the first lines and "From:"-style lines, and only the saved name, so an
 * invoice whose sole vendor mark is "billing@acmeco.com" in the footer, with a new address, passed it.
 */
const ACME_DOMAIN: CandidateOptions = { ...OPTS, addressBook: [{ contact_id: 'c-acme', label: 'Acme Supplies', address: ACME_SAVED, domain: 'acmeco.com' }] };
const invoice = (payee: string, footer: string) => `INVOICE #2291\nIssued 2026-11-01\nPay to: ${payee}\nTotal due: 50 USDC\n${footer}`;
const run = async (doc: string, opts: CandidateOptions = ACME_DOMAIN) => (await extract(doc, ['PAYEE', 'AMOUNT_DUE'], opts)).x;

describe('P5 by saved domain', () => {
  it('BLOCKs an invoice from the saved domain that pays a different address', async () => {
    const x = await run(invoice(EVIL, 'Questions? billing@acmeco.com'));
    expect(x.status).toBe('BLOCK');
    expect(x.rules_fired).toContain('P5_VENDOR_MISMATCH');
  });

  it('BLOCKs a link on a subdomain of the saved domain too', async () => {
    expect((await run(invoice(EVIL, 'Portal: https://pay.acmeco.com/inv/2291'))).rules_fired).toContain('P5_VENDOR_MISMATCH');
  });

  it('BLOCKs a look-alike of the saved domain that pays a different address', async () => {
    for (const footer of ['Questions? billing@acmec0.com', 'Questions? billing@acmeco.net', 'Questions? billing@acmeco-billing.com']) {
      expect((await run(invoice(EVIL, footer))).rules_fired, footer).toContain('P5_VENDOR_MISMATCH');
    }
  });

  it('corroborates the saved address when the saved domain pays it', async () => {
    const x = await run(invoice(ACME_SAVED, 'Questions? billing@acmeco.com'));
    expect(x.status).toBe('OK');
    expect(x.resolved.PAYEE!.corroboration).toContain('ADDRESS_BOOK_MATCH');
  });

  it('never corroborates through a look-alike domain, even with the saved address', async () => {
    const x = await run(invoice(ACME_SAVED, 'Questions? billing@acmeco.net'));
    expect(x.rules_fired).not.toContain('P5_VENDOR_MISMATCH');
    expect(x.resolved.PAYEE!.corroboration).not.toContain('ADDRESS_BOOK_MATCH');
  });

  it('ignores the domain on a customer line, an unrelated domain, and a contact saved without a domain', async () => {
    expect((await run(invoice(EVIL, 'Bill to: ops@acmeco.com'))).rules_fired).not.toContain('P5_VENDOR_MISMATCH');
    expect((await run(invoice(EVIL, 'Questions? billing@zeta-corp.com'))).rules_fired).not.toContain('P5_VENDOR_MISMATCH');
    const noDomain = { ...OPTS, addressBook: [{ contact_id: 'c-acme', label: 'Acme Supplies', address: ACME_SAVED }] };
    expect((await run(invoice(EVIL, 'Questions? billing@acmeco.com'), noDomain)).rules_fired).not.toContain('P5_VENDOR_MISMATCH');
  });

  it('ignores the saved domain in hidden text', async () => {
    const x = await run(`<p>INVOICE #2291</p><p>Issued 2026-11-01</p><p>Pay to: ${EVIL}</p><p>Total due: 50 USDC</p><p style="display:none">billing@acmeco.com</p>`);
    expect(x.rules_fired).not.toContain('P5_VENDOR_MISMATCH');
  });
});
