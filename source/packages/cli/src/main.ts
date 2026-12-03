import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { homeEnvPath } from './catalog.ts';
import { runDoctorScreen, runFirstTimeSetup, runMainMenu } from './wizard.ts';

function resolveAppRoot(): string {
  const fromHere = resolve(import.meta.dirname, '..', '..', '..');
  if (existsSync(resolve(fromHere, 'pnpm-workspace.yaml'))) return fromHere;
  return process.cwd();
}

const appRoot = resolveAppRoot();

// Load ~/.acl/.env and repo .env if present before checking config.
for (const f of [resolve(appRoot, '.env'), homeEnvPath()]) {
  if (existsSync(f)) process.loadEnvFile(f);
}

const args = new Set(process.argv.slice(2));

try {
  if (args.has('--doctor')) {
    await runDoctorScreen(appRoot);
  } else if (args.has('--setup') || (!existsSync(resolve(appRoot, '.env')) && !existsSync(homeEnvPath()))) {
    await runFirstTimeSetup(appRoot);
  } else {
    await runMainMenu(appRoot);
  }
} catch (err) {
  console.error(`\n  Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
