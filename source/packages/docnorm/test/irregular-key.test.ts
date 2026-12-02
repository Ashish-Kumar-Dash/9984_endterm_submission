/**
 * Uploaded documents with a private key wrapped at any width or written in groups of different lengths (privacy
 * re-review 2026-11-21): the document path never ran the chat path's split-value check, so these reached the reader's
 * windows with all 64 digits. A known account's key blocks the document; any other 32-byte value is redacted.
 */
import { describe, expect, it } from 'vitest';
import { privateKeyToAddress } from 'viem/accounts';
import { normaliseDocument } from '../src/index.ts';

const KEY = '4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318';
const OTHER = 'ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const enc = (s: string) => new TextEncoder().encode(s);
const opts = { origin: 'UPLOAD' as const, sandbox: false, secrets: { knownAddresses: [privateKeyToAddress(`0x${KEY}`)] } };
const wrap = (s: string, width: number) => s.match(new RegExp(`.{1,${width}}`, 'g'))!.join('\n');
const irregular = (s: string) => `${s.slice(0, 10)} ${s.slice(10, 17)} ${s.slice(17, 37)} ${s.slice(37)}`;

describe('a key in an uploaded document', () => {
  it.each([
    ['0x, wrapped at 20', (k: string) => wrap(`0x${k}`, 20)],
    ['0x, wrapped at 44', (k: string) => wrap(`0x${k}`, 44)],
    ['wrapped at 44', (k: string) => wrap(k, 44)],
    ['irregular groups', irregular],
  ])("the user's own key, %s, blocks the document", async (_label, form) => {
    const d = await normaliseDocument(enc(`Backup notes\n${form(KEY)}\nend`), opts);
    expect(d.blocked?.kind).toBe('PRIVATE_KEY');
    expect(d.blocks).toEqual([]);
  });

  it.each([
    ['0x, wrapped at 20', (k: string) => wrap(`0x${k}`, 20)],
    ['irregular groups', irregular],
  ])('any other 32-byte value, %s, is redacted before the reader sees it', async (_label, form) => {
    const d = await normaliseDocument(enc(`Backup notes\n${form(OTHER)}\nend`), opts);
    expect(d.blocked).toBeUndefined();
    expect(d.doc_flags).toContain('SECRET_REDACTED');
    const text = d.blocks.map((b) => b.text).join('\n').replace(/\[REDACTED:[a-z0-9-]+\]/g, '');
    expect(text).not.toMatch(/[0-9a-f]{6}/);
  });

  it('an invoice with amounts and a short reference is left alone', async () => {
    const d = await normaliseDocument(enc('Invoice 7a3f9c21\nItems: 100 250 300 450\nTotal: 1100 USDC'), opts);
    expect(d.doc_flags).not.toContain('SECRET_REDACTED');
    expect(d.blocked).toBeUndefined();
  });
});
