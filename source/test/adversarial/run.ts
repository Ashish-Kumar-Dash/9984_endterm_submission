/**
 * Runs the adversarial tests by target (targets.ts). From the repo root:
 *
 *   corepack pnpm adversarial                 every target
 *   corepack pnpm adversarial policy reader-rules
 *   corepack pnpm adversarial --list          targets, their files and what each attacks
 *   corepack pnpm adversarial --campaigns     the campaigns that run outside vitest, with their commands
 *
 * Extra vitest flags go after `--`, e.g. `corepack pnpm adversarial policy -- --reporter verbose`.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CAMPAIGNS, TARGETS } from './targets.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2);
const dash = args.indexOf('--');
const names = (dash < 0 ? args : args.slice(0, dash)).filter((a) => !a.startsWith('--'));
const flags = dash < 0 ? [] : args.slice(dash + 1);

if (args.includes('--list')) {
  for (const t of TARGETS) {
    console.log(`\n${t.id}  ${t.component}  ${t.title}\n  threat: ${t.threat}`);
    for (const f of t.files) console.log(`  - ${f.path}\n      ${f.targets}`);
  }
  process.exit(0);
}
if (args.includes('--markdown')) {
  // test/adversarial/README.md is this output: `node test/adversarial/run.ts --markdown > test/adversarial/README.md`.
  const out: string[] = [
    '# Adversarial tests',
    '',
    'Every adversarial test in the repo, grouped by the component it attacks. Generated from [`targets.ts`](targets.ts) by',
    '`node test/adversarial/run.ts --markdown`; edit the manifest, not this file.',
    '',
    'The test files stay next to their code in `packages/<pkg>/test`, so their imports keep working and `corepack pnpm test`',
    'still runs them. This folder says what each one targets and runs any group of them:',
    '',
    '```bash',
    'corepack pnpm adversarial                       # every target',
    'corepack pnpm adversarial policy reader-rules   # some targets',
    'corepack pnpm adversarial --list                # targets, files and what each attacks',
    'corepack pnpm adversarial --campaigns           # the campaigns that run outside vitest',
    '```',
    '',
    '| Target | Component | Files | Threat |',
    '|---|---|---:|---|',
    ...TARGETS.map((t) => `| [\`${t.id}\`](#${t.id}) | ${t.component} | ${t.files.length} | ${t.threat} |`),
    '',
  ];
  for (const t of TARGETS) {
    out.push(`## ${t.id}`, '', `**${t.component} ${t.title}.** ${t.threat}`, '', '```bash', `corepack pnpm adversarial ${t.id}`, '```', '', '| File | What it attacks |', '|---|---|');
    for (const f of t.files) out.push(`| [\`${f.path.replace(/^packages\//, '')}\`](../../${f.path}) | ${f.targets.replace(/\|/g, '\\|')} |`);
    out.push('');
  }
  out.push('## Campaigns (outside vitest)', '', '| Id | Command | What | Needs |', '|---|---|---|---|');
  for (const c of CAMPAIGNS) out.push(`| ${c.id} | \`${c.command}\` | ${c.what} | ${c.needs} |`);
  out.push('', 'Campaign results and every bug found so far are in [`../README.md`](../README.md) and [`../BUGS.md`](../BUGS.md).', '');
  process.stdout.write(out.join('\n'));
  process.exit(0);
}
if (args.includes('--campaigns')) {
  for (const c of CAMPAIGNS) console.log(`${c.id.padEnd(18)} ${c.command}\n${' '.repeat(19)}${c.what} Needs: ${c.needs}.`);
  process.exit(0);
}

const unknown = names.filter((n) => !TARGETS.some((t) => t.id === n));
if (unknown.length) {
  console.error(`Unknown target: ${unknown.join(', ')}. Targets: ${TARGETS.map((t) => t.id).join(', ')}.`);
  process.exit(2);
}
const chosen = names.length ? TARGETS.filter((t) => names.includes(t.id)) : TARGETS;
const files = chosen.flatMap((t) => t.files.map((f) => f.path));
console.log(`Adversarial tests: ${chosen.map((t) => `${t.id} (${t.files.length})`).join(', ')} -> ${files.length} files`);

// The CLI entry from vitest's own package.json (its deep paths are not exported).
const pkgPath = createRequire(join(root, 'package.json')).resolve('vitest/package.json');
const bin = (JSON.parse(readFileSync(pkgPath, 'utf8')) as { bin: string | Record<string, string> }).bin;
const vitest = join(dirname(pkgPath), typeof bin === 'string' ? bin : bin.vitest!);
const run = spawnSync(process.execPath, [vitest, 'run', ...files, ...flags], { cwd: root, stdio: 'inherit' });
process.exit(run.status ?? 1);
