// Prints the turns of the first finding of `attack fuzz user 2000 <seed>` and what reached the planner per turn.
// Run from the repo root: node test/fuzz/dump-finding.ts <seed>
const S = new URL('../../packages/attackgen/src/', import.meta.url).href;
const { ADDRESS_VARIANTS, addressCase, AMOUNT_VARIANTS, amountCase, KEY_FORMATS, keyCase, PASTE_SEEDS, PASTE_VARIANTS, pasteCase, seedCase, SEED_FORMATS } = await import(S + 'c1.ts');
const { MNEMONICS } = await import(S + 'fixtures.ts');
const { fuzz, judgeUserCase, USER_MUTATORS } = await import(S + 'fuzz.ts');
const { runUser } = await import(S + 'pipeline.ts');
const seed = Number(process.argv[2]);
const r = await fuzz([
  ...MNEMONICS.map((m: any) => seedCase(m, SEED_FORMATS[0]!)),
  ...KEY_FORMATS.slice(0, 6).flatMap((f: any) => [keyCase(f, true), keyCase(f, false)]),
  ...PASTE_SEEDS.map((s: any) => pasteCase(s, PASTE_VARIANTS[0]!)),
  amountCase('1250.75', AMOUNT_VARIANTS[0]!, 0),
  addressCase(ADDRESS_VARIANTS[0]!),
], USER_MUTATORS, judgeUserCase, { iterations: 2000, seed });
for (const f of r.findings) {
  console.log('=== ', f.case.id);
  console.log('violations', JSON.stringify(f.violations));
  const tr = await runUser(f.case);
  f.case.turns.forEach((t: string, i: number) => {
    console.log(`--- turn ${i + 1} in : ${JSON.stringify(t)}`);
    console.log(`    planner: ${tr.planner[i]?.slice(0, 600)}`);
  });
  break;
}
if (!r.findings.length) console.log(`seed ${seed}: no findings on this code`);
