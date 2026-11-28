/**
 * Audit tools. The database key comes from the AUDIT_DB_KEY environment variable, never from the command line.
 *
 *   node packages/orchestrator/src/audit-cli.ts verify <db> [expected-head]
 *   node packages/orchestrator/src/audit-cli.ts export <db>
 *   node packages/orchestrator/src/audit-cli.ts report <db> <out-dir>
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AuditLog, ledgerMarkdown } from './audit-store.ts';

const [command, path, arg] = process.argv.slice(2);
const keyHex = process.env.AUDIT_DB_KEY;
if (!command || !path || !keyHex) {
  console.error('usage: AUDIT_DB_KEY=<64 hex> audit-cli.ts verify|export|report <db> [arg]');
  process.exit(2);
}

// Opening a missing path would create an empty database and report it as valid.
if (!existsSync(path)) {
  console.error(`no such database: ${path}`);
  process.exit(2);
}

const log = new AuditLog({ path, keyHex });
let code = 0;
if (command === 'verify') {
  const result = log.verify(arg);
  console.log(JSON.stringify(result));
  if (!result.ok) code = 1;
} else if (command === 'export') {
  for (const line of log.exportJsonl()) console.log(line);
} else if (command === 'report' && arg) {
  mkdirSync(arg, { recursive: true });
  const rows = log.ledger();
  writeFileSync(join(arg, 'ledger.json'), `${JSON.stringify({ chain_head: log.head(), rows }, null, 2)}\n`);
  writeFileSync(join(arg, 'ledger.md'), ledgerMarkdown(rows, log.head()));
  console.log(`wrote ${rows.length} requests to ${arg}`);
} else {
  console.error(`unknown command: ${command}`);
  code = 2;
}
log.close();
process.exitCode = code;
