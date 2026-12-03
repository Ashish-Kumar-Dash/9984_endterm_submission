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
  const code = (err as NodeJS.ErrnoException)?.code;
  const msg = err instanceof Error ? err.message : String(err);
  if (code === 'EADDRINUSE' || /EADDRINUSE/i.test(msg)) {
    console.error(`\n  Error: A required local port is still in use (${msg}).`);
    console.error('  Close any leftover Heimdall/Vite/Node processes and try again.');
  } else if (code === 'EACCES' || /EACCES/i.test(msg)) {
    console.error(`\n  Error: Permission denied binding a local port or accessing files (${msg}).`);
  } else if (code === 'ECONNREFUSED' || /ECONNREFUSED/i.test(msg)) {
    console.error(`\n  Error: Could not connect to a local service (${msg}).`);
  } else {
    console.error(`\n  Error: ${msg}`);
  }
  process.exit(1);
}
