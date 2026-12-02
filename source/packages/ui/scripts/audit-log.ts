/**
 * Read your own audit log, with nothing to extract by hand.
 *
 *   pnpm audit:log where                     which log and key file the app uses
 *   pnpm audit:log verify [expected-head]    check the hash chain end to end (exit 1 if broken)
 *   pnpm audit:log report [out-dir]          write ledger.md and ledger.json: proposed | authorised | signed | disclosed
 *   pnpm audit:log export                    every event as JSONL, then the chain head
 *   add --db <path> to read a log other than the app's
 *
 * The log is SQLCipher-encrypted and its key file is DPAPI-protected on Windows (owner-only elsewhere), so the bare
 * `audit-cli.ts` needed the key as hex in AUDIT_DB_KEY, which a user could only get with a PowerShell one-liner. This
 * script opens the key the way the app does (`readAuditKey`), as the same OS user, and never prints it. It never
 * creates a key or a log, and it only reads.
 */
import '../src/load-env.ts'; // first: the repo's .env before any module reads process.env (load-env.ts)
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { AuditLog, ledgerMarkdown } from '@acl/orchestrator';
import { auditDbPath, auditKeyPathFor, readAuditKey } from '../src/audit-key.ts';


const args = process.argv.slice(2);
const dbFlag = args.indexOf('--db');
const explicitDb = dbFlag >= 0 ? args[dbFlag + 1] : undefined;
if (dbFlag >= 0) args.splice(dbFlag, 2);
const [command = 'where', arg] = args;

const repoRoot = resolve(import.meta.dirname, '..', '..', '..');

/**
 * The app's log. Without ACL_AUDIT_DB its default sits under the directory the server was started from, which is the
 * repository root for `pnpm app:*` and packages/ui for the ui package's own scripts: look in both.
 */
function findDb(): string | null {
  if (explicitDb) return resolve(explicitDb);
  const candidates = [auditDbPath(process.env, process.cwd()), auditDbPath(process.env, repoRoot), auditDbPath(process.env, join(repoRoot, 'packages', 'ui'))];
  return candidates.find((p) => existsSync(p)) ?? null;
}

const db = findDb();
if (!db || !existsSync(db)) {
  console.error(explicitDb ? `no such audit log: ${explicitDb}` : 'no audit log found yet: start the app once (pnpm app:sepolia or pnpm app:anvil), or pass --db <path>.');
  process.exit(2);
}

if (command === 'where') {
  console.log(`audit log: ${db}\nkey file:  ${auditKeyPathFor(db)} (protected for this OS user; never printed)`);
  process.exit(0);
}

let keyHex: string;
try {
  keyHex = readAuditKey(auditKeyPathFor(db));
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(2);
}

const log = new AuditLog({ path: db, keyHex });
let code = 0;
try {
  if (command === 'verify') {
    const result = log.verify(arg);
    console.log(JSON.stringify(result));
    if (!result.ok) code = 1;
  } else if (command === 'report') {
    const out = resolve(arg ?? join(dirname(db), 'audit-report'));
    mkdirSync(out, { recursive: true });
    const rows = log.ledger();
    const head = log.head();
    writeFileSync(join(out, 'ledger.json'), `${JSON.stringify({ chain_head: head, rows }, null, 2)}\n`);
    writeFileSync(join(out, 'ledger.md'), ledgerMarkdown(rows, head));
    console.log(`wrote ${rows.length} requests to ${out} (chain head ${head})`);
  } else if (command === 'export') {
    for (const line of log.exportJsonl()) console.log(line);
  } else {
    console.error(`unknown command: ${command} (where | verify | report | export)`);
    code = 2;
  }
} finally {
  log.close();
}
process.exitCode = code;
