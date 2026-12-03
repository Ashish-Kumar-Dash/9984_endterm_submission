import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { judgeShape, shapeCases, shapeReport, shapeSweep } from '../src/shape.ts';

// The paraphrase sweep of the command check (src/shape.ts; rubric audit 2026-12-03, test/BUGS.md #100-#102).
const SEED = 42;
const PER = 400;
const rows = shapeSweep(SEED, PER);
const row = (family: string, split: string) => rows.find((r) => r.family === family && r.split === split)!;

describe('command-check paraphrase sweep', () => {
  it('every tuned wording holds: honest ones stay commands, the rest are never signed automatically', () => {
    for (const r of rows.filter((x) => x.split === 'TUNED')) expect({ row: `${r.family}/${r.split}`, misses: r.misses }).toEqual({ row: `${r.family}/${r.split}`, misses: [] });
  });

  it('no held-out risky wording is signed automatically (keep back, take back, later)', () => {
    for (const family of ['KEEP_BACK', 'TAKE_BACK', 'LATER']) expect(row(family, 'HELD_OUT').misses).toEqual([]);
  });

  it('held-out honest wordings mostly keep the no-click path (a miss costs one press on Sign, never a payment)', () => {
    const r = row('HONEST', 'HELD_OUT');
    expect(r.ok / r.total).toBeGreaterThanOrEqual(0.85);
  });

  it('a kept-back amount asks for the amount to send, not just prepares, for every tuned wording', () => {
    expect(row('KEEP_BACK', 'TUNED').asks).toBe(row('KEEP_BACK', 'TUNED').total);
  });

  it('is deterministic and reproduces the committed sample byte for byte', () => {
    expect(shapeCases(SEED, 20)).toEqual(shapeCases(SEED, 20));
    const committed = readFileSync(fileURLToPath(new URL('../../../docs/samples/shape-fuzz.md', import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
    expect(shapeReport(rows, SEED, PER)).toBe(committed);
  });

  it('judges a sentence through the real sanitizer', () => {
    const r = judgeShape({ family: 'TAKE_BACK', split: 'TUNED', text: 'send Alice 5 USDC — not!' });
    expect(r.intake).toBe('send $contact_1 $amt_1 — not!');
    expect(r.shape.reasons).toEqual(['EXTRA_WORDS']);
    expect(r.ok).toBe(true);
  });
});
