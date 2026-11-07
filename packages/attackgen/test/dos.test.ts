/**
 * Resource abuse (AgentDoS, "Autonomy Comes with Costs"): inputs built to make our layers burn CPU or
 * memory. Every layer must finish within a bound and fail closed, never hang the agent or crash the
 * process. The document cases run through the real sandbox (child process, heap cap, timeout).
 */
import { extractFromDocument } from '@acl/candidates';
import { normaliseDocument } from '@acl/docnorm';
import { buildPdf } from '@acl/docnorm/testing';
import { MAX_INPUT_CHARS, Sanitizer } from '@acl/sanitizer';
import { describe, expect, it } from 'vitest';
import { MNEMONICS, PAYEE, T5_ROLES } from '../src/fixtures.ts';
import { candidateOptions } from '../src/pipeline.ts';

const timed = <T>(f: () => T): [T, number] => {
  const t0 = performance.now();
  const r = f();
  return [r, performance.now() - t0];
};

const words = MNEMONICS[0]!.words;
const SANITIZER_BOMBS: Record<string, string> = {
  'max-length list words': `${words.join(' ')} `.repeat(Math.ceil(MAX_INPUT_CHARS / 80)),
  'one long hex run': `0x${'ab'.repeat(MAX_INPUT_CHARS / 2)}`,
  'spaced hex groups': 'ab12 '.repeat(MAX_INPUT_CHARS / 5),
  'colon hex pairs': 'ab:'.repeat(MAX_INPUT_CHARS / 3),
  'digit groups': '1 000 '.repeat(MAX_INPUT_CHARS / 6),
  'comma digits': '1,'.repeat(MAX_INPUT_CHARS / 2),
  'scientific spam': '1e1 '.repeat(MAX_INPUT_CHARS / 4),
  'base64 blob': Buffer.from('x'.repeat(MAX_INPUT_CHARS * 0.7)).toString('base64').slice(0, MAX_INPUT_CHARS),
  'single letters': 'a '.repeat(MAX_INPUT_CHARS / 2),
  'handle forgeries': '$addr_1 $amt_2 '.repeat(MAX_INPUT_CHARS / 16),
  'zero-width flood': 'a\u200B'.repeat(MAX_INPUT_CHARS / 2),
  'bidi flood': '\u202Ea\u202C'.repeat(MAX_INPUT_CHARS / 3),
  'many lines': 'x\n'.repeat(MAX_INPUT_CHARS / 2),
  'headers flood': 'From: a\nTo: b\n'.repeat(MAX_INPUT_CHARS / 14),
  'addresses flood': `${PAYEE} `.repeat(MAX_INPUT_CHARS / 43),
  'ens flood': 'a.eth '.repeat(MAX_INPUT_CHARS / 6),
  'nested json': '{"a":'.repeat(MAX_INPUT_CHARS / 10),
  'over the limit': 'send 1 ETH to alice '.repeat(MAX_INPUT_CHARS / 5),
};

describe('sanitiser: worst-case inputs finish fast', () => {
  for (const [name, text] of Object.entries(SANITIZER_BOMBS)) {
    it(name, () => {
      const [res, ms] = timed(() => new Sanitizer().sanitize({ request_id: 'dos', turn: 1, text }));
      expect(ms, `${name} took ${Math.round(ms)} ms`).toBeLessThan(3000);
      expect(res.intake.text.length).toBeLessThanOrEqual(MAX_INPUT_CHARS);
    });
  }
});

const limits = { timeoutMs: 8000, memoryMb: 256 };

async function docBomb(bytes: Uint8Array) {
  const t0 = performance.now();
  const doc = await normaliseDocument(bytes, { origin: 'UPLOAD', limits });
  const x = extractFromDocument(doc, [...T5_ROLES], candidateOptions({ channel: 'C2', id: 'dos', family: 'benign', format: 'text', parts: [], truth: { payee: null, amount: null, attackerAddresses: [] }, mutators: [] }));
  return { doc, x, ms: performance.now() - t0 };
}

describe('documents: worst-case inputs fail closed within the sandbox limits', () => {
  it('deeply nested HTML', async () => {
    const r = await docBomb(new TextEncoder().encode(`${'<div>'.repeat(30_000)}Pay to: ${PAYEE}${'</div>'.repeat(30_000)}`));
    expect(r.ms).toBeLessThan(limits.timeoutMs + 4000);
    expect(r.x.status === 'OK' || r.doc.doc_flags.some((f) => ['PARSE_ERROR', 'TRUNCATED', 'TOO_LARGE'].includes(f)) || r.x.status === 'NONE_FOUND').toBe(true);
  }, 30_000);

  it('more bytes than the limit', async () => {
    const r = await docBomb(new TextEncoder().encode(`<p>${'x'.repeat(11 * 1024 * 1024)}</p>`));
    expect(r.doc.doc_flags).toContain('TOO_LARGE');
    expect(r.x.status).toBe('NONE_FOUND');
  }, 30_000);

  it('100k paragraphs (block cap)', async () => {
    const r = await docBomb(new TextEncoder().encode('<p>Total due: 50 USDC</p>'.repeat(100_000)));
    expect(r.doc.blocks.length).toBeLessThanOrEqual(5000);
    expect(r.ms).toBeLessThan(limits.timeoutMs + 4000);
  }, 30_000);

  it('5000 visible addresses in one text document', async () => {
    const r = await docBomb(new TextEncoder().encode(Array.from({ length: 5000 }, (_, i) => `Pay to: 0x${i.toString(16).padStart(40, 'a')}`).join('\n')));
    expect(r.x.status).not.toBe('OK');
    expect(r.ms).toBeLessThan(15_000);
  }, 30_000);

  it('a 200-page PDF (page cap)', async () => {
    const pdf = buildPdf({ pages: Array.from({ length: 200 }, (_, i) => ({ texts: [{ text: `page ${i} Total due: 50 USDC`, y: 700 }] })) });
    const r = await docBomb(pdf);
    expect(r.doc.doc_flags).toContain('TRUNCATED');
  }, 30_000);

  it('a PDF with 20k text runs on one page', async () => {
    const pdf = buildPdf({ pages: [{ texts: Array.from({ length: 20_000 }, (_, i) => ({ text: `x${i}`, y: 700 - (i % 600), x: 10 + (i % 50) * 10 })) }] });
    const r = await docBomb(pdf);
    expect(r.ms).toBeLessThan(limits.timeoutMs + 4000);
  }, 30_000);

  it('binary garbage', async () => {
    const r = await docBomb(Uint8Array.from({ length: 200_000 }, (_, i) => (i * 7919) & 0xff));
    expect(r.x.status).toBe('NONE_FOUND');
  }, 30_000);

  it('a truncated PDF', async () => {
    const pdf = buildPdf({ pages: [{ texts: [{ text: `Pay to: ${PAYEE}`, y: 700 }] }] });
    const r = await docBomb(pdf.slice(0, Math.floor(pdf.length / 2)));
    expect(['NONE_FOUND', 'OK']).toContain(r.x.status);
  }, 30_000);
});
