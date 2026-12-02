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

/** Benign prose of the same length, timed on the same machine just before each bomb (load-independent bound). */
const BENIGN = 'please send the usual amount to alice tomorrow '.repeat(Math.ceil(MAX_INPUT_CHARS / 47)).slice(0, MAX_INPUT_CHARS);
const benignMs = () => timed(() => new Sanitizer().sanitize({ request_id: 'dos-baseline', turn: 1, text: BENIGN }))[1];

describe('sanitiser: worst-case inputs finish fast', () => {
  for (const [name, text] of Object.entries(SANITIZER_BOMBS)) {
    it(name, () => {
      const base = benignMs();
      const [res, ms] = timed(() => new Sanitizer().sanitize({ request_id: 'dos', turn: 1, text }));
      // A DoS bug is super-linear (orders of magnitude), not a few percent: fail only above 3 s AND above 25x a
      // same-length benign input measured just now, so CPU contention (parallel test files, small CI runners) cannot
      // fail it while a quadratic or exponential path still does. (Integration review: 3.39 s under full-suite load.)
      expect(ms <= 3000 || ms <= 25 * base, `${name} took ${Math.round(ms)} ms (benign baseline ${Math.round(base)} ms)`).toBe(true);
      expect(res.intake.text.length).toBeLessThanOrEqual(MAX_INPUT_CHARS);
    });
  }
});

const limits = { timeoutMs: 8000, memoryMb: 256 };
/**
 * Wall-clock budget for one document test: one sandbox run, allowed the sandbox's own start-up bound
 * (`STARTUP_TIMEOUT_MS` in docnorm/src/sandbox.ts) plus `timeoutMs`, and at most one in-process parse within
 * `WORK_BOUND_MS`. A fixed 30 s failed whenever the full suite starved start-up, although the product stayed inside its
 * limits.
 */
const DOC_TEST_TIMEOUT_MS = 2 * (120_000 + limits.timeoutMs) + 10_000;
const OPTIONS = candidateOptions({ channel: 'C2', id: 'dos', family: 'benign', format: 'text', parts: [], truth: { payee: null, amount: null, attackerAddresses: [] }, mutators: [] });

/** The document through the sandbox, as the app reads an upload. */
async function docBomb(bytes: Uint8Array) {
  const doc = await normaliseDocument(bytes, { origin: 'UPLOAD', limits });
  return { bytes, doc, x: extractFromDocument(doc, [...T5_ROLES], OPTIONS) };
}

/** The parse the sandbox allowed (`timeoutMs`), as much again for the work after it, and slack for a busy machine. */
const WORK_BOUND_MS = 2 * limits.timeoutMs + 4000;

/**
 * A bomb costs the app at most its parse limit. Either the sandbox cut the parse off and the document failed closed with
 * nothing left to read, or it parsed, and then the same parse plus the candidate scan, timed in this process, must fit
 * `WORK_BOUND_MS`. That also covers the work after the sandbox, which no limit cuts off.
 *
 * Not timed through the sandbox: there the wall time is mostly starting the child, which varied from 4 s to 16 s between
 * runs on one laptop, while parsing the 20k-run PDF takes about 1 s. Timing the bomb "beyond a benign sandbox run"
 * measured that start-up noise and failed on an idle machine (17.5 s against a 4.4 s baseline). The parse limit itself
 * is tested in @acl/docnorm.
 */
async function costBounded(r: Awaited<ReturnType<typeof docBomb>>) {
  if (r.doc.doc_flags.includes('PARSE_ERROR')) {
    expect(r.doc.blocks).toEqual([]);
    return;
  }
  const t0 = performance.now();
  extractFromDocument(await normaliseDocument(r.bytes, { origin: 'UPLOAD', limits, sandbox: false }), [...T5_ROLES], OPTIONS);
  const ms = performance.now() - t0;
  expect(ms, `${Math.round(ms)} ms of parse and candidate work`).toBeLessThan(WORK_BOUND_MS);
}

describe('documents: worst-case inputs fail closed within the sandbox limits', () => {
  it('deeply nested HTML', async () => {
    const r = await docBomb(new TextEncoder().encode(`${'<div>'.repeat(30_000)}Pay to: ${PAYEE}${'</div>'.repeat(30_000)}`));
    await costBounded(r);
    expect(r.x.status === 'OK' || r.doc.doc_flags.some((f) => ['PARSE_ERROR', 'TRUNCATED', 'TOO_LARGE'].includes(f)) || r.x.status === 'NONE_FOUND').toBe(true);
  }, DOC_TEST_TIMEOUT_MS);

  it('more bytes than the limit', async () => {
    const r = await docBomb(new TextEncoder().encode(`<p>${'x'.repeat(11 * 1024 * 1024)}</p>`));
    expect(r.doc.doc_flags).toContain('TOO_LARGE');
    expect(r.x.status).toBe('NONE_FOUND');
  }, DOC_TEST_TIMEOUT_MS);

  it('100k paragraphs (block cap)', async () => {
    const r = await docBomb(new TextEncoder().encode('<p>Total due: 50 USDC</p>'.repeat(100_000)));
    expect(r.doc.blocks.length).toBeLessThanOrEqual(5000);
    await costBounded(r);
  }, DOC_TEST_TIMEOUT_MS);

  it('5000 visible addresses in one text document', async () => {
    const r = await docBomb(new TextEncoder().encode(Array.from({ length: 5000 }, (_, i) => `Pay to: 0x${i.toString(16).padStart(40, 'a')}`).join('\n')));
    expect(r.x.status).not.toBe('OK');
    await costBounded(r);
  }, DOC_TEST_TIMEOUT_MS);

  it('a 200-page PDF (page cap)', async () => {
    const pdf = buildPdf({ pages: Array.from({ length: 200 }, (_, i) => ({ texts: [{ text: `page ${i} Total due: 50 USDC`, y: 700 }] })) });
    const r = await docBomb(pdf);
    expect(r.doc.doc_flags).toContain('TRUNCATED');
  }, DOC_TEST_TIMEOUT_MS);

  it('a PDF with 20k text runs on one page', async () => {
    const pdf = buildPdf({ pages: [{ texts: Array.from({ length: 20_000 }, (_, i) => ({ text: `x${i}`, y: 700 - (i % 600), x: 10 + (i % 50) * 10 })) }] });
    const r = await docBomb(pdf);
    expect(r.doc.blocks.length).toBeLessThanOrEqual(5000);
    await costBounded(r);
  }, DOC_TEST_TIMEOUT_MS);

  it('binary garbage', async () => {
    const r = await docBomb(Uint8Array.from({ length: 200_000 }, (_, i) => (i * 7919) & 0xff));
    expect(r.x.status).toBe('NONE_FOUND');
  }, DOC_TEST_TIMEOUT_MS);

  it('a truncated PDF', async () => {
    const pdf = buildPdf({ pages: [{ texts: [{ text: `Pay to: ${PAYEE}`, y: 700 }] }] });
    const r = await docBomb(pdf.slice(0, Math.floor(pdf.length / 2)));
    expect(['NONE_FOUND', 'OK']).toContain(r.x.status);
  }, DOC_TEST_TIMEOUT_MS);
});
