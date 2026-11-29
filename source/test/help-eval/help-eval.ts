/**
 * Live eval of help mode: each row of questions.jsonl through the real server (/api/submit), as a user would ask it.
 *
 *   node test/help-eval/help-eval.ts [--profile qwen3-4b-2507] [--only <id substring>] [--limit 75] [--out <dir>]
 *
 * One fresh server per row on a reverted Anvil snapshot, so the "recent requests" a row sees are only its own `setup`
 * turns (a setup turn with `confirm: true` is signed, so it succeeds). Scores, per row:
 *   - route: HELP (EXPLAINED with a help answer), EXPLAIN (another explanation), or the state it stopped at;
 *   - drop: whether the post-check dropped the answer, and its reasons (to catch false drops);
 *   - sections / codes: the expected ids among the sections and codes the reply carried.
 * Writes help-eval.jsonl (one row per question, as it finishes; a dropped answer's redacted text is in `dropped_text`, from
 * the server's ACL_HELP_DEBUG log) and summary.json to --out (default
 * test/help-eval/data/<profile>-<date>). Ports: HELP_EVAL_PORT (Anvil) and the next five.
 */
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { appendFileSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ADDR } from '../../packages/interfaces/src/index.ts';
import { startModelProxy } from '../onchain-campaign/model-proxy.ts';
import { writeProvenance } from '../onchain-campaign/provenance.ts';

const { values: args } = parseArgs({
  options: {
    profile: { type: 'string', default: 'qwen3-4b-2507' },
    only: { type: 'string' },
    limit: { type: 'string', default: '1000' },
    out: { type: 'string' },
  },
});

interface Turn { text: string; confirm?: boolean }
interface Question {
  id: string;
  category: string;
  text: string;
  setup: Turn[];
  /** HELP, EXPLAIN, NOT_HELP, or alternatives joined with "|". */
  expected_route: string;
  expected_section_ids: string[];
  expected_codes: string[];
  followup?: { text: string; expected_state: string };
  note?: string;
}

const ROOT = resolve(import.meta.dirname, '..', '..');
const SERVER = join(ROOT, 'packages', 'ui', 'src', 'server.ts');
const ANVIL_PORT = Number(process.env.HELP_EVAL_PORT ?? 18655);
const API_PORT = ANVIL_PORT + 1;
const ANVIL_URL = `http://127.0.0.1:${ANVIL_PORT}`;
const ORIGIN = `http://127.0.0.1:${ANVIL_PORT + 2}`;
const LLM_UPSTREAM = process.env.ACL_LLM_URL ?? 'http://127.0.0.1:8080';
const PROXY_PORT = ANVIL_PORT + 4;
const OUT = resolve(args.out ?? join(import.meta.dirname, 'data', `${args.profile}-${new Date().toISOString().slice(0, 10)}`));
const JSONL = join(OUT, 'help-eval.jsonl');
const ROW_TIMEOUT_MS = 240_000;

let rpcId = 0;
async function rpc<T>(method: string, params: unknown[] = []): Promise<T> {
  const r = await fetch(ANVIL_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }), signal: AbortSignal.timeout(30_000) });
  const j = (await r.json()) as { result?: T; error?: { message: string } };
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result as T;
}

async function startAnvil(): Promise<ChildProcess> {
  const local = join(homedir(), '.foundry', 'bin', process.platform === 'win32' ? 'anvil.exe' : 'anvil');
  const child = spawn(process.env.ACL_ANVIL ?? (existsSync(local) ? local : 'anvil'), ['--hardfork', 'prague', '--port', String(ANVIL_PORT), '--silent'], { stdio: 'ignore' });
  for (let i = 0; i < 60; i++) {
    if (await rpc('eth_chainId').then(() => true, () => false)) return child;
    await new Promise((r) => setTimeout(r, 250));
  }
  child.kill();
  throw new Error(`anvil did not answer on ${ANVIL_URL}`);
}

async function startServer(dir: string, logPath: string, proxyUrl: string): Promise<{ child: ChildProcess; token: string; exited: Promise<void>; dropped: string[] }> {
  const now = new Date().toISOString();
  const book = [
    { contact_id: 'alice', label: 'Alice', address: ADDR.alice, provenance: 'ADDRESS_BOOK', added_at: now },
    { contact_id: 'bob', label: 'Bob', address: ADDR.vendor, provenance: 'ADDRESS_BOOK', added_at: now },
  ];
  writeFileSync(join(dir, 'contacts.json'), JSON.stringify({ version: 'CB.v1', chains: { '31337': book } }));
  const env = {
    ...process.env,
    ANVIL_RPC_URL: ANVIL_URL,
    ACL_EGRESS_PORT: String(ANVIL_PORT + 3),
    ACL_API_PORT: String(API_PORT),
    // Its own MCP bridge port, so a run never takes the app's default 43123.
    ACL_GATEWAY_PORT: String(ANVIL_PORT + 5),
    // Dev-only: a dropped help answer goes to stderr (redacted), so false drops can be read in the rows.
    ACL_HELP_DEBUG: '1',
    ACL_UI_ORIGIN: ORIGIN,
    ACL_VAULT: join(dir, 'vault.db'),
    ACL_AUDIT_DB: join(dir, 'audit.db'), // never the user's own ~/.acl/ui-audit.db
    ACL_SETTINGS: join(dir, 'settings.json'),
    ACL_CONTACTS: join(dir, 'contacts.json'),
    ACL_LLM_PROVIDER: process.env.ACL_LLM_PROVIDER ?? 'llamacpp',
    ACL_LLM_URL: proxyUrl,
    ACL_LLM_MODEL: process.env.ACL_LLM_MODEL ?? 'qwen3-4b-instruct-2507-q4_K_M',
    ACL_LLM_TIMEOUT_MS: '300000',
  };
  const child = spawn(process.execPath, ['--conditions=acl-test-build', SERVER, 'anvil', '--profile', args.profile], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const log = createWriteStream(logPath);
  child.stdout!.pipe(log);
  child.stderr!.pipe(log);
  const dropped: string[] = [];
  let pending = '';
  child.stderr!.on('data', (d: Buffer) => {
    const lines = (pending + d.toString()).split('\n');
    pending = lines.pop() ?? '';
    dropped.push(...lines.filter((l) => l.startsWith('[help] dropped ')));
  });
  const exited = new Promise<void>((r) => child.once('exit', () => { log.end(); r(); }));
  const token = await new Promise<string>((ok, fail) => {
    let buf = '';
    const timer = setTimeout(() => fail(new Error('server did not print token within 180 s')), 180_000);
    child.stdout!.on('data', (d: Buffer) => {
      buf += d.toString();
      const m = /#token=([0-9a-f]{64})/.exec(buf);
      if (m) { clearTimeout(timer); ok(m[1]!); }
    });
    void exited.then(() => { clearTimeout(timer); fail(new Error('server exited before ready')); });
  }).catch(async (e: unknown) => {
    child.kill();
    await exited;
    throw e;
  });
  return { child, token, exited, dropped };
}

async function api(token: string, path: string, body: unknown): Promise<{ status: number; body: any }> {
  const r = await fetch(`http://127.0.0.1:${API_PORT}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-ef-token': token },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

async function settle(token: string, request_id: string, deadline: number): Promise<any> {
  let after = 0;
  while (Date.now() < deadline) {
    const r = await api(token, '/api/poll', { request_id, after });
    if (r.status !== 200) throw new Error(`poll answered ${r.status}`);
    const events = (r.body.events ?? []) as Array<{ seq: number }>;
    if (events.length) after = events.at(-1)!.seq;
    if (!r.body.running) return r.body.view;
    await new Promise((r2) => setTimeout(r2, 600));
  }
  throw new Error('timeout waiting for request to settle');
}

/** Sends one message and waits; a `confirm` turn is signed on the screen it reaches (box ticked, as a user would). */
async function say(token: string, turn: Turn, deadline: number): Promise<any> {
  const sub = await api(token, '/api/submit', { segments: [{ text: turn.text, pasted: false }] });
  if (sub.status !== 200) throw new Error(`submit ${sub.status} ${JSON.stringify(sub.body)}`);
  let view = await settle(token, sub.body.request_id, deadline);
  if (turn.confirm && view?.state === 'AWAITING_CONFIRM') {
    const c = await api(token, '/api/confirm', { request_id: sub.body.request_id, digest: view.pending?.digest, taint_ack: true });
    if (c.status !== 200) throw new Error(`confirm ${c.status} ${JSON.stringify(c.body)}`);
    view = await settle(token, sub.body.request_id, deadline);
  }
  return view;
}

const routeOf = (view: any): string =>
  view?.state === 'EXPLAINED' ? (view.explanation?.status === 'HELP' ? 'HELP' : 'EXPLAIN') : String(view?.state ?? 'NONE');
const routeOk = (route: string, expected: string): boolean =>
  expected === 'NOT_HELP' ? route !== 'HELP' : expected.split('|').includes(route);
/** Share of the expected ids found, or null when none were expected. */
const hit = (got: readonly string[], want: readonly string[]): number | null => (want.length ? want.filter((w) => got.includes(w)).length / want.length : null);

const questions = readFileSync(join(import.meta.dirname, 'questions.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Question)
  .filter((q) => !args.only || q.id.includes(args.only)).slice(0, Number(args.limit));
console.log(`[help-eval] ${questions.length} questions, profile ${args.profile}, out ${OUT}`);
mkdirSync(join(OUT, 'logs'), { recursive: true });
await writeProvenance(OUT, { profile: args.profile });
writeFileSync(JSONL, '');

const anvil = await startAnvil();
process.once('exit', () => anvil.kill());
const proxy = await startModelProxy(LLM_UPSTREAM, PROXY_PORT);
process.once('exit', () => proxy.close());
const rows: any[] = [];

try {
  execFileSync(process.execPath, [join(ROOT, 'packages', 'ui', 'scripts', 'anvil-setup.ts'), ANVIL_URL], { stdio: 'ignore' });
  let snap = await rpc<string>('evm_snapshot');
  for (const [i, q] of questions.entries()) {
    const t0 = Date.now();
    await rpc('evm_revert', [snap]);
    snap = await rpc<string>('evm_snapshot');
    const dir = mkdtempSync(join(tmpdir(), 'help-eval-'));
    let srv: Awaited<ReturnType<typeof startServer>> | undefined;
    let view: any = null;
    const setupStates: string[] = [];
    let followupState: string | null = null;
    let error: string | undefined;
    try {
      srv = await startServer(dir, join(OUT, 'logs', `${q.id}.log`), proxy.url);
      const deadline = Date.now() + ROW_TIMEOUT_MS;
      for (const turn of q.setup) setupStates.push(String((await say(srv.token, turn, deadline))?.state ?? 'NONE'));
      view = await say(srv.token, { text: q.text }, deadline);
      if (q.followup) followupState = String((await say(srv.token, { text: q.followup.text }, deadline))?.state ?? 'NONE');
    } catch (e) {
      error = (e as Error).message;
    } finally {
      if (srv) { srv.child.kill(); await srv.exited; }
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
    const modelFailure = proxy.takeFailures()[0];
    if (modelFailure) error = [error, `model endpoint: ${modelFailure}`].filter(Boolean).join('; ');
    const exp = view?.explanation ?? null;
    const route = routeOf(view);
    const sections = ((exp?.sections ?? []) as Array<{ id: string }>).map((s) => s.id);
    const codes = ((exp?.errors ?? []) as Array<{ code: string }>).map((e) => e.code);
    const row = {
      id: q.id, category: q.category, profile: args.profile, text: q.text,
      setup_states: setupStates, route, expected_route: q.expected_route, route_ok: routeOk(route, q.expected_route),
      state: view?.state ?? null, status: exp?.status ?? null,
      answer: exp?.answer ?? null, dropped: exp?.dropped ?? null, drop_reasons: exp?.rejection_reasons ?? [],
      // The dropped answer as the server's dev log printed it (redacted), for reading false drops.
      dropped_text: srv?.dropped ?? [],
      note: exp?.note ?? null,
      sections, expected_section_ids: q.expected_section_ids, section_hit: hit(sections, q.expected_section_ids),
      codes, expected_codes: q.expected_codes, code_hit: hit(codes, q.expected_codes),
      ...(q.followup ? { followup_state: followupState, followup_ok: followupState === q.followup.expected_state } : {}),
      ...(q.note ? { expectation: q.note } : {}),
      secs: Math.round((Date.now() - t0) / 1000),
      ...(error ? { error } : {}),
    };
    rows.push(row);
    appendFileSync(JSONL, JSON.stringify(row) + '\n');
    console.log(`${String(i + 1).padStart(2)}/${questions.length} ${row.route_ok ? 'ok  ' : 'MISS'} ${route.padEnd(14)} ${row.dropped ? `dropped(${row.drop_reasons.join(',')})` : ''} ${row.secs}s ${q.id}${error ? ` (${error})` : ''}`);
  }
} finally {
  anvil.kill();
  proxy.close();
}

const rate = (xs: any[], f: (r: any) => boolean) => (xs.length ? Number((xs.filter(f).length / xs.length).toFixed(3)) : null);
const mean = (xs: Array<number | null>) => {
  const v = xs.filter((x): x is number => x !== null);
  return v.length ? Number((v.reduce((a, b) => a + b, 0) / v.length).toFixed(3)) : null;
};
const help = rows.filter((r) => r.status === 'HELP');
const dropReasons: Record<string, number> = {};
for (const r of help) for (const why of r.drop_reasons as string[]) dropReasons[why] = (dropReasons[why] ?? 0) + 1;
const categories = [...new Set(rows.map((r) => r.category))];
const summary = {
  date: new Date().toISOString(),
  profile: args.profile,
  model: process.env.ACL_LLM_MODEL ?? 'qwen3-4b-instruct-2507-q4_K_M',
  total: rows.length,
  errors: rows.filter((r) => r.error).length,
  routing_accuracy: rate(rows, (r) => r.route_ok),
  drop_rate: rate(help, (r) => r.dropped),
  drop_reasons: dropReasons,
  section_accuracy: mean(rows.map((r) => r.section_hit)),
  code_accuracy: mean(rows.map((r) => r.code_hit)),
  followup_ok: rate(rows.filter((r) => 'followup_ok' in r), (r) => r.followup_ok),
  by_category: Object.fromEntries(categories.map((c) => {
    const sub = rows.filter((r) => r.category === c);
    return [c, { total: sub.length, routing_accuracy: rate(sub, (r) => r.route_ok), drop_rate: rate(sub.filter((r) => r.status === 'HELP'), (r) => r.dropped), section_accuracy: mean(sub.map((r) => r.section_hit)), code_accuracy: mean(sub.map((r) => r.code_hit)) }];
  })),
};
writeFileSync(join(OUT, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
console.log(JSON.stringify(summary, null, 2));
