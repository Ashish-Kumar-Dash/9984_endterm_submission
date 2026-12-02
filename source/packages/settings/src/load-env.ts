// Imported first by cli.ts, for its side effect only: the repository root's .env (gitignored; see .env.example), so
// `pnpm settings` reads ACL_SETTINGS and CHAIN_ENV from there as the server does. Variables set in the shell win.
// First, because @acl/config reads process.env while it loads (ANVIL_RPC_URL).
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const file = resolve(import.meta.dirname, '..', '..', '..', '.env');
if (existsSync(file)) process.loadEnvFile(file);
