import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

/** The repository root's .env (gitignored; see .env.example). Variables already set in the shell win. */
export function loadRepoEnv(): void {
  const file = resolve(import.meta.dirname, '..', '..', '..', '.env');
  if (existsSync(file)) process.loadEnvFile(file);
}
