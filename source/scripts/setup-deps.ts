// Installs what `pnpm heimdall` would otherwise offer to install on first run: Foundry (anvil, cast),
// llama.cpp (llama-server), the default model (Qwen3-4B Q4_K_M into ~/.acl/models) and the web UI bundle.
// Called by scripts/setup.ps1 and scripts/setup.sh after `pnpm install`. Safe to re-run: skips what is present.
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CURATED_MODELS, modelsDir } from '../packages/cli/src/catalog.ts';
import { detectEnvironment } from '../packages/cli/src/detect.ts';
import { buildUiDist, downloadFile, installFoundry, installLlamaCpp } from '../packages/cli/src/installers.ts';

const appRoot = resolve(import.meta.dirname, '..');
const report = await detectEnvironment(appRoot);
const failed: string[] = [];

if (report.foundry.installed) console.log(`  ✓ Foundry: ${report.foundry.anvil}`);
else if (!(await installFoundry())) failed.push('Foundry');

if (report.llamaCpp.installed) console.log(`  ✓ llama.cpp: ${report.llamaCpp.bin}`);
else if (!(await installLlamaCpp())) failed.push('llama.cpp');

const model = CURATED_MODELS[0]!;
const dest = join(modelsDir(), model.ggufFile);
if (existsSync(dest)) console.log(`  ✓ Model: ${dest}`);
else {
  console.log(`  • Downloading ${model.label} (${model.sizeLabel})...`);
  try { await downloadFile(model.ggufUrl, dest); } catch (e) { console.error(`  ✗ ${(e as Error).message}`); failed.push('model'); }
}

if (report.uiBuilt) console.log('  ✓ Web UI: built');
else if (!(await buildUiDist(appRoot))) failed.push('web UI build');

if (failed.length) {
  console.error(`\n  ✗ Not installed: ${failed.join(', ')}. Re-run the setup script, or let \`pnpm heimdall\` install them.`);
  process.exit(1);
}
console.log('\n  ✓ All set. Open a NEW terminal, then run: pnpm heimdall');
