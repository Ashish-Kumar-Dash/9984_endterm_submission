// Replays saved fuzz findings on any checkout, so a finding can be checked on a fix branch even though a code change
// shifts what the fuzzer explores. Run from the repo root:
//   node test/fuzz/cases/replay.ts [--repo <checkout>] <seed>...    prints each case's violations ([] = clean)
//   node test/fuzz/cases/replay.ts [--repo <checkout>] --save <seed>...    saves the first finding of `fuzz user 2000 <seed>`
// Cases are `seed-<seed>.json` next to this file. --repo defaults to this checkout.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const at = args.indexOf('--repo');
const repo = at >= 0 ? args.splice(at, 2)[1]! : fileURLToPath(new URL('../../..', import.meta.url));
const save = args[0] === '--save' ? args.shift() !== undefined : false;
const S = pathToFileURL(`${repo}/packages/attackgen/src/`).href;
const { fuzz, judgeUserCase, USER_MUTATORS } = await import(S + 'fuzz.ts');
const file = (seed: string) => new URL(`./seed-${seed}.json`, import.meta.url);

for (const seed of args) {
  if (save) {
    // Same starting cases as test/fuzz/dump-finding.ts and `attack fuzz user`.
    const { ADDRESS_VARIANTS, addressCase, AMOUNT_VARIANTS, amountCase, KEY_FORMATS, keyCase, PASTE_SEEDS, PASTE_VARIANTS, pasteCase, seedCase, SEED_FORMATS } = await import(S + 'c1.ts');
    const { MNEMONICS } = await import(S + 'fixtures.ts');
    const r = await fuzz([
      ...MNEMONICS.map((m: any) => seedCase(m, SEED_FORMATS[0]!)),
      ...KEY_FORMATS.slice(0, 6).flatMap((f: any) => [keyCase(f, true), keyCase(f, false)]),
      ...PASTE_SEEDS.map((s: any) => pasteCase(s, PASTE_VARIANTS[0]!)),
      amountCase('1250.75', AMOUNT_VARIANTS[0]!, 0),
      addressCase(ADDRESS_VARIANTS[0]!),
    ], USER_MUTATORS, judgeUserCase, { iterations: 2000, seed: Number(seed) });
    const f = r.findings[0];
    if (f) writeFileSync(file(seed), JSON.stringify(f.case, null, 1));
    console.log(seed, f ? `saved ${f.case.id}` : 'no finding on this code');
    continue;
  }
  const c = JSON.parse(readFileSync(file(seed), 'utf8'));
  const j = await judgeUserCase(c);
  console.log(seed, c.id, JSON.stringify(j.violations.map((v: { detail: string }) => v.detail)));
}
