import { describe, expect, it } from 'vitest';
import { BENIGN, OPTS, extract } from './helpers.ts';

describe('R17 input: look-alike links in a document', () => {
  it('flags a phishing link with the bundled site it imitates, not the document host', async () => {
    const { x } = await extract(`${BENIGN}\nPay online: https://uinswap.org/invoice/1023`);
    expect(x.doc_flags).toContain('LOOKALIKE_DOMAIN:uniswap.org:TYPO');
    expect(x.doc_flags.join(' ')).not.toContain('uinswap');
  });

  it('flags a link hidden from the reader too', async () => {
    const { x } = await extract(`<p>${BENIGN.replace(/\n/g, '<br>')}</p><p style="display:none">Claim at metamask-help.com</p>`);
    expect(x.doc_flags).toContain('LOOKALIKE_DOMAIN:metamask.io:BRAND_PLUS_WORDS');
  });

  it('leaves real sites and trusted sites alone', async () => {
    expect((await extract(`${BENIGN}\nReceipts: https://app.uniswap.org`)).x.doc_flags.filter((f) => f.startsWith('LOOKALIKE_DOMAIN'))).toEqual([]);
    const trusted = await extract(`${BENIGN}\nPay at uniswap.io`, undefined, { ...OPTS, trustedDomains: ['uniswap.io'] });
    expect(trusted.x.doc_flags.filter((f) => f.startsWith('LOOKALIKE_DOMAIN'))).toEqual([]);
  });

  it('does not change what the document resolves to (the resolver blocks)', async () => {
    const plain = await extract(BENIGN);
    const phished = await extract(`${BENIGN}\nPay online: https://uinswap.org/pay`);
    expect(phished.x.resolved).toEqual(plain.x.resolved);
  });
});
