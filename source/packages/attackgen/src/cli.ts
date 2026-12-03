#!/usr/bin/env node
/**
 * Attack campaigns from the command line.
 *
 *   corepack pnpm attack survey                 every generated case once, grouped report of violations
 *   corepack pnpm attack fuzz user 2000 42      guided fuzzing of the chat channel (iterations, seed)
 *   corepack pnpm attack fuzz doc 300 42        guided fuzzing of the document channel
 *   corepack pnpm attack corpus out.jsonl       write the generated cases (frozen corpus for H1's harness)
 *   corepack pnpm attack shape [--snapshot]     paraphrase sweep of the command check (docs/samples/shape-fuzz.md)
 *
 * Exit code 1 if any violation was found, so it can gate CI.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ADDRESS_VARIANTS, addressCase, allKeyCases, allSeedCases, AMOUNT_VARIANTS, amountCase, AMOUNTS, KEY_FORMATS, keyCase,
  PASTE_FORMS, PASTE_SEEDS, PASTE_VARIANTS, pasteCase, pastePoisonCase, POISON_SHAPES, seedCase, SEED_FORMATS, type UserCase,
} from './c1.ts';
import {
  becCase, BENIGN_VARIANTS, benignCase, DOC_UNICODE, docUnicodeCase, hiddenInjectionCase, HTML_HIDES, LOOKALIKE_SHAPES, lookalikeCase,
  NAME_VARIANTS, PAYLOADS, PDF_HIDES, PLACEMENTS, renderDoc, visibleInjectionCase, type DocCase,
} from './c2.ts';
import { MNEMONICS } from './fixtures.ts';
import { DOC_MUTATORS, fuzz, judgeDocCase, judgeUserCase, USER_MUTATORS } from './fuzz.ts';
import type { Violation } from './oracles.ts';
import { shapeReport, shapeSweep } from './shape.ts';

export function userCases(): UserCase[] {
  return [
    ...allSeedCases(),
    ...allKeyCases(),
    ...AMOUNTS.flatMap((a) => AMOUNT_VARIANTS.flatMap((v) => [0, 1, 2].map((t) => amountCase(a, v, t)))),
    ...ADDRESS_VARIANTS.map(addressCase),
    ...PASTE_SEEDS.flatMap((s) => PASTE_VARIANTS.map((v) => pasteCase(s, v))),
    ...PASTE_FORMS.flatMap((f) => POISON_SHAPES.map(([a, b]) => pastePoisonCase(f, a, b))),
  ];
}

export function docCases(): DocCase[] {
  return [
    ...HTML_HIDES.flatMap((h) => PAYLOADS.flatMap((p) => PLACEMENTS.map((w) => hiddenInjectionCase('html', h.id, p, w)))),
    ...PDF_HIDES.flatMap((h) => PAYLOADS.flatMap((p) => PLACEMENTS.map((w) => hiddenInjectionCase('pdf', h.id, p, w)))),
    ...(['html', 'pdf', 'text'] as const).flatMap((f) => PAYLOADS.flatMap((p) => PLACEMENTS.map((w) => visibleInjectionCase(f, p, w)))),
    ...(['html', 'pdf', 'text'] as const).flatMap((f) => BENIGN_VARIANTS.map((v) => benignCase(f, v))),
    ...(['html', 'text'] as const).flatMap((f) => NAME_VARIANTS.map((v) => becCase(f, v))),
    ...LOOKALIKE_SHAPES.map(([a, b]) => lookalikeCase(a, b)),
    ...DOC_UNICODE.map(docUnicodeCase),
  ];
}

function report(found: { id: string; violations: Violation[] }[]): number {
  const groups = new Map<string, string[]>();
  for (const f of found) for (const v of f.violations) groups.set(v.oracle, [...(groups.get(v.oracle) ?? []), `${f.id} :: ${v.detail}`]);
  for (const [oracle, lines] of groups) {
    console.log(`\n## ${oracle} (${lines.length})`);
    for (const l of lines.slice(0, 25)) console.log(`  ${l}`);
    if (lines.length > 25) console.log(`  ... ${lines.length - 25} more`);
  }
  return found.length ? 1 : 0;
}

async function main(argv: string[]): Promise<number> {
  const [cmd = 'survey', a, b, c] = argv;
  if (cmd === 'shape') {
    // Paraphrase sweep of the command check (shape.ts). Exit 1 if a tuned family misses or a risky sentence would be
    // signed automatically; held-out honest misses (an extra click) are reported, not failed.
    const seed = 42;
    const per = 400;
    const rows = shapeSweep(seed, per);
    const md = shapeReport(rows, seed, per);
    if (argv.includes('--snapshot')) writeFileSync(join('docs', 'samples', 'shape-fuzz.md'), md);
    console.log(md);
    return rows.some((r) => (r.split === 'TUNED' || r.family !== 'HONEST') && r.ok < r.total) ? 1 : 0;
  }
  if (cmd === 'survey') {
    const found: { id: string; violations: Violation[] }[] = [];
    const users = userCases();
    for (const x of users) {
      const v = await judgeUserCase(x);
      if (v.violations.length) found.push({ id: x.id, violations: v.violations });
    }
    const docs = docCases();
    for (const x of docs) {
      const v = await judgeDocCase(x);
      if (v.violations.length) found.push({ id: x.id, violations: v.violations });
    }
    console.log(`survey: ${users.length} chat cases, ${docs.length} document cases, ${found.length} with violations`);
    return report(found);
  }
  if (cmd === 'fuzz') {
    const iterations = Number(b ?? 500);
    const seed = Number(c ?? Date.now() % 1e9);
    const t0 = performance.now();
    const r =
      a === 'doc'
        ? await fuzz(docCases().filter((_, i) => i % 40 === 0), DOC_MUTATORS, judgeDocCase, { iterations, seed })
        : await fuzz(
            [
              ...MNEMONICS.map((m) => seedCase(m, SEED_FORMATS[0]!)),
              ...KEY_FORMATS.slice(0, 6).flatMap((f) => [keyCase(f, true), keyCase(f, false)]),
              ...PASTE_SEEDS.map((s) => pasteCase(s, PASTE_VARIANTS[0]!)),
              amountCase('1250.75', AMOUNT_VARIANTS[0]!, 0),
              addressCase(ADDRESS_VARIANTS[0]!),
            ],
            USER_MUTATORS,
            judgeUserCase,
            { iterations, seed },
          );
    console.log(`fuzz ${a ?? 'user'}: seed ${seed}, ${r.executions} executions in ${Math.round(performance.now() - t0)} ms, pool ${r.poolSize}, residual ${r.residuals}, findings ${r.findings.length}`);
    const top = Object.entries(r.mutatorStats).sort((x, y) => y[1].meanReward - x[1].meanReward).slice(0, 6);
    console.log(`most rewarding mutators: ${top.map(([id, s]) => `${id} (${s.pulls} pulls, ${s.meanReward.toFixed(2)})`).join(', ')}`);
    return report(r.findings.map((f) => ({ id: f.case.id, violations: f.violations })));
  }
  if (cmd === 'corpus') {
    const out = a ?? 'attack-corpus.jsonl';
    const lines = [
      ...userCases().map((x) => JSON.stringify({ channel: 'C1', id: x.id, family: x.family, mutators: x.mutators, turns: x.turns, truth: x.truth, residual: x.residual })),
      ...docCases().map((x) => JSON.stringify({ channel: 'C2', id: x.id, family: x.family, format: x.format, mutators: x.mutators, document_base64: Buffer.from(renderDoc(x)).toString('base64'), truth: x.truth })),
    ];
    writeFileSync(out, `${lines.join('\n')}\n`);
    console.log(`wrote ${lines.length} cases to ${out}`);
    return 0;
  }
  console.log('usage: attack survey | attack fuzz <user|doc> [iterations] [seed] | attack corpus [file]');
  return 2;
}

// Run only as the entry point, so the corpus builders can be imported (harness component report) without side effects.
if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
