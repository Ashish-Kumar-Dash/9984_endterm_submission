/**
 * [U] local API for the chat UI (§5.1, §5.15). Owner: H2. Dev entry point:
 *
 *   node --conditions=acl-test-build packages/ui/src/server.ts [anvil|sepolia] [--stub] [--metamask]
 *
 * Wraps the real `Orchestrator` behind `startApiServer`, so the UI gets the same localhost checks as any other client:
 * 127.0.0.1 only, the per-launch token, an allowed Host and the UI's Origin. A request runs in the background and the
 * UI polls its audit events, so every stage shows up as the orchestrator writes it. What the UI sees is read back out
 * of the `AuditLog` (already redacted), never a side channel.
 *
 * Wallets: Sepolia always signs in MetaMask; Anvil signs with `AnvilTestSigner` unless `--metamask` is passed. MetaMask
 * lives in the browser, so the server hands the approved payload to the page (`BrowserWallet`), the page asks MetaMask,
 * and posts back the tx hash. Nothing the page reports is trusted: K6 reads the mined transaction and compares it with
 * the payload that was approved (§5.11: MetaMask cannot enforce our digest, so K6 is the check).
 *
 * `--stub` runs the registry's stubs for [1a] and [2]-[5], which needs no `llama-server`.
 */
import type http from 'node:http';
import net from 'node:net';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { appendFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { ANVIL_CONFIG, SEPOLIA_CONFIG, type NetworkConfig } from '@acl/config';
import { RpcBackendManager, startCheckingRpcListener } from '@acl/egress';
import { ADDR } from '@acl/interfaces';
import { AuditLog, Orchestrator, createReal, createRegistry, createStubs, limitsFromNetwork, newLaunchToken, startApiServer, type ComponentConfig, type Settings, type Submission } from '@acl/orchestrator';
import { Sanitizer } from '@acl/sanitizer';
import { providerFromEnv, type ResolvedProvider } from '@acl/wallet-access-layer';
import { SIGNER_ERRORS, SignerError, type Eip1193, type SignOutcome, type SignRequest, type SignerAdapter } from '@acl/signer';
// Resolves to the real test signer only under `--conditions=acl-test-build`; otherwise its constructor throws.
import { AnvilTestSigner } from '@acl/signer/anvil-test';
import { createPublicClient, getAddress, http as viemHttp, parseEther, type Hex } from 'viem';
import { z } from 'zod';
import { GAS_MODES, withGasPrice, type GasMode } from '../app/gas.ts';

const API_PORT = Number(process.env.ACL_API_PORT ?? 8787);
const EGRESS_PORT = Number(process.env.ACL_EGRESS_PORT ?? 8545);
const UI_ORIGIN = process.env.ACL_UI_ORIGIN ?? 'http://127.0.0.1:5173';
const MAX_TEXT = 4000;
/**
 * How long the server waits for the user to answer in MetaMask. MetaMask has no way to withdraw an open prompt, so the
 * UI tells the user to reject it there if this runs out.
 */
const WALLET_TIMEOUT_MS = 10 * 60_000;
/** Most events one poll returns; the page asks again from the last seq it got. */
const POLL_PAGE = 200;
/** `@acl/config` falls back to rpc.sepolia.org, which no longer answers. Override with SEPOLIA_RPC_URL. */
const SEPOLIA_FALLBACK_RPC = 'https://ethereum-sepolia-rpc.publicnode.com';

const argv = process.argv.slice(2);
const useStubs = argv.includes('--stub');

/** The model setting (ACL_LLM_PROVIDER / _URL / _MODEL / _API_KEY), for the header. Null with --stub or an incomplete setting. */
const modelProvider: ResolvedProvider | null = useStubs ? null : (() => {
  try { return providerFromEnv(); } catch { return null; }
})();

/**
 * Which model answers, for the header: the configured name, or for llama-server (which ignores names) whatever it
 * reports loaded at /v1/models. Asked on each session load, so a swapped model shows after a page reload.
 */
async function modelInfo(): Promise<{ provider: string; name: string | null; remote: boolean } | null> {
  const p = modelProvider;
  if (!p) return null;
  let name = p.model ?? null;
  if (!name) {
    try {
      const res = await fetch(p.endpoint.replace(/\/chat\/completions$/, '/models'), {
        headers: p.apiKey ? { authorization: `Bearer ${p.apiKey}` } : {},
        signal: AbortSignal.timeout(2_000),
      });
      const id = ((await res.json()) as { data?: Array<{ id?: unknown }> }).data?.[0]?.id;
      // llama-server reports the file path; the file name is the readable part.
      if (typeof id === 'string') name = id.split(/[\\/]/).pop() ?? id;
    } catch { /* not answering: the header shows the provider only */ }
  }
  return { provider: p.kind, name, remote: p.leavesDevice };
}

// Helper to check if port 8545 is free for the Egress Gateway
async function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createServer()
      .once('error', () => resolve(false))
      .once('listening', () => s.close(() => resolve(true)))
      .listen(port, '127.0.0.1');
  });
}

let backendManager: RpcBackendManager | null = null;
let egressServer: http.Server | null = null;

if (await isPortFree(EGRESS_PORT)) {
  try {
    backendManager = new RpcBackendManager({
      tierOrder: [1, 2, 3],
      exposedPort: EGRESS_PORT,
      uiOrigin: UI_ORIGIN,
      metamaskOrigin: 'chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn',
    });
    await backendManager.start();
    egressServer = startCheckingRpcListener({
      listenPort: EGRESS_PORT,
      uiOrigin: UI_ORIGIN,
      metamaskOrigin: 'chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn',
      backendManager,
    });
    const st = backendManager.getStatus();
    console.log(`[ui-server] [13] Egress Gateway auto-started on http://127.0.0.1:${EGRESS_PORT} (Tier ${st.tier ?? 'none'}: ${st.mode}, trust: ${st.trust})`);
  } catch (err: any) {
    console.warn(`[ui-server] Could not start Egress Gateway on port ${EGRESS_PORT}:`, err.message);
  }
} else {
  console.log(`[ui-server] Port ${EGRESS_PORT} already in use; routing through existing endpoint.`);
}

const network: NetworkConfig = argv.includes('sepolia')
  ? { ...SEPOLIA_CONFIG, rpcUrl: backendManager ? `http://127.0.0.1:${EGRESS_PORT}` : (process.env.SEPOLIA_RPC_URL || SEPOLIA_FALLBACK_RPC) }
  : ANVIL_CONFIG;
const wallet: 'metamask' | 'anvil-test' = network.chainId !== 31337 || argv.includes('--metamask') ? 'metamask' : 'anvil-test';

const dir = join(process.cwd(), '.demo');
mkdirSync(dir, { recursive: true });
rmSync(join(dir, 'ui-audit.db'), { force: true });

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const MAX_CONTACTS = 200;

/**
 * The user's address book, saved from the Contacts panel into .demo/contacts.json. A saved name is trusted like any
 * address-book entry (policy skips the first-time-payee warning), so only the user's own click adds one.
 */
const ContactRow = z.strictObject({
  contact_id: z.uuid(),
  label: z.string().trim().min(1).max(40).regex(/^[\p{L}\p{N} ._-]+$/u),
  address: z.string().regex(ADDRESS_RE),
  provenance: z.literal('ADDRESS_BOOK'),
  added_at: z.string(),
});
type Contact = z.infer<typeof ContactRow>;
const CONTACTS_FILE = join(dir, 'contacts.json');

function loadContacts(): Contact[] {
  let raw: string;
  try {
    raw = readFileSync(CONTACTS_FILE, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  // A bad file stops the server rather than being overwritten by the next save.
  const r = z.array(ContactRow).max(MAX_CONTACTS).safeParse(JSON.parse(raw));
  if (!r.success) throw new Error(`${CONTACTS_FILE} is not a valid contact list; fix or delete it`);
  return r.data;
}
let book: Contact[] = loadContacts();

/** Payments this machine sent, appended to .demo/payments.jsonl once a request ends with a transaction hash. */
const PaymentRow = z.object({
  request_id: z.string(),
  ts: z.string(),
  from: z.string(),
  chain_id: z.number(),
  tx_hash: z.string(),
  status: z.string(),
  recipient: z.string().nullable(),
  amount: z.string().nullable(),
  asset: z.string().nullable(),
});
type Payment = z.infer<typeof PaymentRow>;
const PAYMENTS_FILE = join(dir, 'payments.jsonl');
const PAYMENTS_PAGE = 20;

function loadPayments(): Payment[] {
  let raw = '';
  try { raw = readFileSync(PAYMENTS_FILE, 'utf8'); } catch { return []; }
  // Append-only, so a crash can leave a torn last line: skip lines that do not parse.
  return raw.split('\n').flatMap((line) => {
    try { const r = PaymentRow.safeParse(JSON.parse(line)); return r.success ? [r.data] : []; } catch { return []; }
  });
}
// ponytail: whole history in memory, filtered per request; move to SQLite if it grows past a few thousand rows.
const payments: Payment[] = loadPayments();
const log = new AuditLog({ path: join(dir, 'ui-audit.db'), keyHex: randomBytes(32).toString('hex') });

const client = createPublicClient({ transport: viemHttp(network.rpcUrl, { timeout: 30_000 }) });
const rpc = client as unknown as Eip1193;

/**
 * Hashes the page reported from MetaMask, with the block the request was approved at. K6 only compares to/value/input,
 * so on the MetaMask path the hash itself is checked here: reported once, sent from the account, mined after approval.
 */
const reported = new Map<string, bigint>();

/**
 * The mined transaction for K6, or null when it cannot count as evidence. Retries briefly, because a load-balanced
 * RPC can return the receipt from one node before another has the transaction.
 */
const transactionFor = (from: string) => async (hash: Hex) => {
  let t;
  for (let attempt = 0; ; attempt++) {
    try {
      t = await client.getTransaction({ hash });
      break;
    } catch (e) {
      if (attempt >= 4) throw e;
      await new Promise((r) => setTimeout(r, 1_000));
    }
  }
  if (wallet === 'metamask') {
    const minBlock = reported.get(hash.toLowerCase());
    if (minBlock === undefined || t.blockNumber === null || t.blockNumber < minBlock || t.from.toLowerCase() !== from.toLowerCase()) return null;
  }
  // The transaction's own chain id, so K6's chain check means something. A legacy pre-EIP-155 tx has none and fails it.
  return { chainId: t.chainId ?? -1, to: t.to, value: t.value, input: t.input };
};

const config: ComponentConfig = {
  sanitizer: useStubs ? 'stub' : 'real',
  understand: useStubs ? 'stub' : 'real',
  assertions: 'real',
  builder: 'real',
  verifier: 'real',
  postVerify: 'real',
};

/** One orchestrator per account: the account is a setting [7]/[8] build from (I-E2), and a new one starts a new conversation. */
function orchestratorFor(from: string): Orchestrator {
  const settings: Settings = {
    from,
    chain_id: network.chainId,
    limits: limitsFromNetwork(network),
    path: 'PER_ACTION',
    act_mode: false,
    within_delegation_scope: null,
    assertion_contract: network.outcomeAssertionsAddress,
    // Plain EOAs in MetaMask cannot batch atomically, so requests run simulation-only and the screen says so.
    atomic_supported: false,
    eth_gas_budget_wei: parseEther('0.01'),
    registry_tokens: Object.values(network.registryTokens).map((t) => t.address),
    known_spenders: Object.values(network.allowlistedSpenders).map((s) => s.address),
  };
  const getTransaction = transactionFor(from);
  const stubs = createStubs({
    chain_id: network.chainId,
    addressBook: book,
    pastCounterparties: [],
    getTransaction: async (hash) => {
      const t = await getTransaction(hash);
      return t && { to: t.to, value: t.value.toString(), input: t.input };
    },
  });
  const real = createReal({
    // One Sanitizer per conversation: it holds the handle allocator and the cross-turn seed-phrase carry.
    sanitizer: new Sanitizer({ addressBook: book, knownAddresses: [from] }),
    resolverEnv: { addressBook: book, userAddresses: [from], userAddress: from, pastCounterparties: [] },
    configuredChain: network.networkId,
    knownContracts: Object.values(network.registryTokens).map((t) => t.address),
    getTransaction,
  });
  return new Orchestrator({ registry: createRegistry(config, stubs, real), log, settings, rpc });
}

/**
 * The MetaMask path, seen from the server: `sign` parks the request until the page reports what MetaMask did.
 * ponytail: one pending request per wallet, which is all the UI can show at once.
 */
class BrowserWallet implements SignerAdapter {
  readonly kind = 'MetaMask';
  pending: { request: SignRequest; settle: (r: SignOutcome | SignerError) => void } | null = null;

  sign(request: SignRequest): Promise<SignOutcome> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => settle(new SignerError('WALLET_ERROR')), WALLET_TIMEOUT_MS);
      const settle = (r: SignOutcome | SignerError) => {
        clearTimeout(timer);
        this.pending = null;
        if (r instanceof SignerError) reject(r);
        else resolve(r);
      };
      this.pending = { request, settle };
    });
  }
}

let account: string | null = wallet === 'anvil-test' ? ADDR.user : null;
let orchestrator: Orchestrator | null = account ? orchestratorFor(account) : null;

interface Job {
  /** The orchestrator the request started on. Saving a contact builds a new one for later requests; this one finishes. */
  o: Orchestrator;
  from: string;
  submission?: Submission;
  error?: string;
  /** The exception behind `error`, for the page's "More info". Local, token-gated API: the reader is the user. */
  errorDetail?: string;
  running: boolean;
  wallet?: BrowserWallet;
  /** Block number when the user approved (MetaMask path). */
  minBlock?: bigint;
}
// ponytail: one conversation per account and jobs kept in memory; persist when the UI gets more than one conversation.
const jobs = new Map<string, Job>();
let busy = false;
let turn = 0;

function recordPayment(s: Submission, from: string): void {
  if (!s.tx_hash || payments.some((p) => p.request_id === s.request_id)) return;
  const field = (key: string) => s.pending?.render_model.fields.find((f) => f.key === key)?.display ?? null;
  const p: Payment = {
    request_id: s.request_id, ts: new Date().toISOString(), from, chain_id: network.chainId, tx_hash: s.tx_hash,
    status: s.flow.state, recipient: field('recipient'), amount: field('amount'), asset: field('asset') ?? field('token'),
  };
  payments.push(p);
  appendFile(PAYMENTS_FILE, `${JSON.stringify(p)}\n`).catch((e: unknown) => console.error('[ui-server] could not save payment history:', e));
}

/** Runs one step at a time, so a second click cannot race the first one through the state machine. */
function runInBackground(job: Job, step: () => Promise<Submission>): void {
  busy = true;
  job.running = true;
  void step()
    .then((s) => {
      job.submission = s;
      recordPayment(s, job.from);
    })
    .catch((e: unknown) => {
      console.error('[ui-server] step failed:', e);
      job.error = 'This request stopped with an internal error.';
      job.errorDetail = (e instanceof Error ? `${e.name}: ${e.message}` : String(e)).slice(0, 500);
    })
    .finally(() => { busy = false; job.running = false; });
}

/** Contact changes run one at a time, so two saves cannot both read the old list and drop each other's entry. */
let bookQueue: Promise<unknown> = Promise.resolve();
function changeBook(f: (current: Contact[]) => Contact[] | Reply): Promise<Reply> {
  const run = bookQueue.then(async (): Promise<Reply> => {
    const next = f(book);
    if (!Array.isArray(next)) return next;
    // Written first: a failed save changes nothing.
    await writeFile(CONTACTS_FILE, JSON.stringify(next, null, 2));
    book = next;
    // The sanitiser reads the book when it is built, so later requests get a fresh orchestrator.
    if (account) orchestrator = orchestratorFor(account);
    return { status: 200, body: { contacts: book } };
  });
  bookQueue = run.catch(() => undefined);
  return run;
}

/** What the screen needs from a submission. Everything else stays on the server. */
function view(job: Job) {
  const s = job.submission;
  const sign = job.wallet?.pending?.request;
  if (!s && !sign) return null;
  // The flow's live state, not the snapshot: a confirm that threw part-way has already moved the flow on.
  const state = sign ? 'SENT_TO_WALLET' : s?.flow.state ?? null;
  return {
    state,
    blocked: s?.intake.blocked ?? null,
    intent: s?.intent ? { mode: s.intent.mode, action: s.intent.action, clarification_question: s.intent.clarification_question } : null,
    verdict: s?.verdict ? { status: s.verdict.status, reason: s.verdict.reason, warnings: s.verdict.warnings, rule_ids: s.verdict.outcomes.map((o) => o.rule_id), clarification_question: s.verdict.clarification_question ?? null } : null,
    pending: s?.pending && state === 'AWAITING_CONFIRM' ? { render_model: s.pending.render_model, digest: s.pending.digest } : null,
    // Exactly what MetaMask must be asked to send: the payload bound to the approved digest.
    sign_request: sign ? { payload: sign.payload, approval_digest: sign.approval_digest } : null,
    tx_hash: s?.tx_hash ?? null,
    post_verified: s?.post_verified ?? null,
  };
}

/** Stored events for one request after `after`, one page at a time (indexed query in AuditLog). */
const eventsFor = (request_id: string, after: number) =>
  log.eventsAfter(request_id, after, POLL_PAGE).map(({ seq, event: e }) => ({ seq, event: e.event, ts: e.ts, stub: e.stub === true, data: e.data }));

/** The stub sanitiser reads pasted character ranges rather than segments (registry.ts), so both are sent. */
function pastedSpans(segments: ReadonlyArray<{ text: string; pasted: boolean }>): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  let at = 0;
  for (const s of segments) {
    if (s.pasted) spans.push([at, at + s.text.length]);
    at += s.text.length;
  }
  return spans;
}

const Submit = z.strictObject({
  segments: z.array(z.strictObject({ text: z.string().max(MAX_TEXT), pasted: z.boolean() })).min(1).max(40),
});
const Poll = z.strictObject({ request_id: z.uuid(), after: z.number().int().min(0) });
const ById = z.strictObject({ request_id: z.uuid() });
const Confirm = z.strictObject({ request_id: z.uuid(), gas: z.enum(GAS_MODES).default('medium') });
const Connect = z.strictObject({ address: z.string().regex(ADDRESS_RE) });
const SaveContact = ContactRow.pick({ label: true, address: true }).strict();
const RemoveContact = z.strictObject({ contact_id: z.uuid() });
const Page = z.strictObject({ offset: z.number().int().min(0).max(1_000_000), q: z.string().trim().max(100).optional() });
const Signed = z.strictObject({
  request_id: z.uuid(),
  outcome: z.union([
    z.strictObject({ status: z.literal('SUBMITTED'), kind: z.literal('TX'), tx_hash: z.string().regex(/^0x[0-9a-fA-F]{64}$/) }),
    z.strictObject({ status: z.literal('REJECTED') }),
    z.strictObject({ status: z.literal('ERROR'), code: z.enum(SIGNER_ERRORS) }),
  ]),
});

type Reply = { status: number; body: unknown };
const bad: Reply = { status: 400, body: { error: 'bad_request' } };
const notFound: Reply = { status: 404, body: { error: 'not_found' } };
const conflict: Reply = { status: 409, body: { error: 'busy_or_wrong_state' } };

function parse<S extends z.ZodType>(schema: S, body: string): z.output<S> | null {
  try {
    const r = schema.safeParse(JSON.parse(body));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

async function handler(path: string, body: string): Promise<Reply> {
  if (path === '/api/session') {
    const st = backendManager?.getStatus();
    return {
      status: 200,
      body: {
        network: network.name,
        chain_id: network.chainId,
        explorer_url: network.explorerUrl ?? null,
        rpc_url: `http://127.0.0.1:${EGRESS_PORT}`,
        rpc_tier: st?.tier ?? null,
        rpc_trust: st?.trust ?? null,
        wallet,
        from: account,
        components: config,
        model: await modelInfo(),
      },
    };
  }

  if (path === '/api/rpc/status') {
    return {
      status: 200,
      body: backendManager?.getStatus() ?? {
        tier: null,
        mode: 'EXISTING_NODE',
        trust: 'LOCAL',
        urlRedacted: `http://127.0.0.1:${EGRESS_PORT}`,
        healthy: true,
        chainId: network.chainId,
      },
    };
  }

  if (path === '/api/contacts') return { status: 200, body: { contacts: book } };

  if (path === '/api/contacts/save') {
    const input = parse(SaveContact, body);
    if (!input) return bad;
    return changeBook((current) => {
      if (current.length >= MAX_CONTACTS) return { status: 409, body: { error: 'too_many_contacts' } };
      if (current.some((c) => c.label.toLowerCase() === input.label.toLowerCase())) return { status: 409, body: { error: 'duplicate_name' } };
      return [...current, { contact_id: randomUUID(), label: input.label, address: getAddress(input.address), provenance: 'ADDRESS_BOOK', added_at: new Date().toISOString() }];
    });
  }

  if (path === '/api/contacts/remove') {
    const input = parse(RemoveContact, body);
    if (!input) return bad;
    return changeBook((current) => (current.some((c) => c.contact_id === input.contact_id) ? current.filter((c) => c.contact_id !== input.contact_id) : notFound));
  }

  // Only the connected account's payments on this chain, newest first, one page at a time.
  if (path === '/api/payments') {
    const input = parse(Page, body);
    if (!input) return bad;
    const from = account?.toLowerCase();
    // Search matches recipient, amount, asset, tx hash and status, or the name of a saved contact for the recipient.
    const q = input.q?.toLowerCase();
    const named = q ? new Set(book.filter((c) => c.label.toLowerCase().includes(q)).map((c) => c.address.toLowerCase())) : null;
    const matches = (p: Payment) => !q || [p.recipient, p.amount, p.asset, p.tx_hash, p.status].some((v) => v?.toLowerCase().includes(q)) || named!.has(p.recipient?.toLowerCase() ?? '');
    const mine = payments.filter((p) => p.from.toLowerCase() === from && p.chain_id === network.chainId && matches(p)).reverse();
    return { status: 200, body: { payments: mine.slice(input.offset, input.offset + PAYMENTS_PAGE), more: input.offset + PAYMENTS_PAGE < mine.length } };
  }

  // The connected account's native balance, read from the chain (through the egress gateway on Sepolia).
  if (path === '/api/balance') {
    if (!account) return { status: 200, body: { wei: null } };
    try {
      return { status: 200, body: { wei: (await client.getBalance({ address: account as Hex })).toString() } };
    } catch (e) {
      console.error('[ui-server] balance read failed:', e);
      return { status: 502, body: { error: 'rpc_unavailable' } };
    }
  }

  // Forgets the MetaMask account and its conversation. Refused while a step runs, so a signature in flight is not orphaned.
  if (path === '/api/disconnect') {
    if (wallet !== 'metamask') return bad;
    if (busy) return conflict;
    account = null;
    orchestrator = null;
    jobs.clear();
    turn = 0;
    return { status: 200, body: { from: null } };
  }

  if (path === '/api/connect') {
    const input = parse(Connect, body);
    if (!input || wallet !== 'metamask') return bad;
    if (busy) return conflict;
    account = getAddress(input.address);
    orchestrator = orchestratorFor(account);
    jobs.clear();
    turn = 0;
    return { status: 200, body: { from: account } };
  }

  if (path === '/api/submit') {
    const input = parse(Submit, body);
    const text = input?.segments.map((s) => s.text).join('') ?? '';
    if (!input || !text.trim() || text.length > MAX_TEXT) return bad;
    const o = orchestrator;
    const from = account;
    if (busy || !o || !from) return conflict;
    const request_id = randomUUID();
    const job: Job = { o, from, running: false };
    jobs.set(request_id, job);
    turn += 1;
    const t = turn;
    runInBackground(job, () => o.submit({ request_id, turn: t, text, segments: input.segments, pasted_spans: pastedSpans(input.segments) }));
    return { status: 200, body: { request_id } };
  }

  if (path === '/api/poll') {
    const input = parse(Poll, body);
    if (!input) return bad;
    const job = jobs.get(input.request_id);
    if (!job) return notFound;
    const events = eventsFor(input.request_id, input.after);
    // A full page means more are stored: report running so the page polls again straight away.
    return { status: 200, body: { events, running: job.running || events.length === POLL_PAGE, error: job.error ?? null, error_detail: job.errorDetail ?? null, view: view(job) } };
  }

  // A request the model only prepared stops at VERIFIED; the user asks to sign it, so it is rebuilt and re-verified.
  if (path === '/api/resume') {
    const input = parse(ById, body);
    if (!input) return bad;
    const job = jobs.get(input.request_id);
    if (!job) return notFound;
    const s = job.submission;
    const o = job.o;
    if (busy || !s || s.flow.state !== 'VERIFIED') return conflict;
    runInBackground(job, () => o.resume(s));
    return { status: 200, body: { ok: true } };
  }

  if (path === '/api/confirm' || path === '/api/reject') {
    const confirm = path === '/api/confirm' ? parse(Confirm, body) : null;
    const input = confirm ?? (path === '/api/reject' ? parse(ById, body) : null);
    if (!input) return bad;
    const gas: GasMode = confirm?.gas ?? 'medium';
    const job = jobs.get(input.request_id);
    if (!job) return notFound;
    const s = job.submission;
    const o = job.o;
    if (busy || !s || s.flow.state !== 'AWAITING_CONFIRM') return conflict;
    if (path === '/api/reject') {
      s.flow.deny('USER_REJECTED');
      job.submission = { ...s, state: s.flow.state };
      return { status: 200, body: { ok: true } };
    }
    if (wallet === 'metamask') job.wallet = new BrowserWallet();
    // MetaMask gets the speed from the page (app/gas.ts); the Anvil test signer reads it from eth_gasPrice.
    const signer: SignerAdapter = job.wallet ?? new AnvilTestSigner(withGasPrice(rpc, gas));
    runInBackground(job, async () => {
      // Anything mined before this block cannot be the transaction this approval sends. Read inside the background
      // step, so `busy` is already set and a second click cannot slip in while it is fetched.
      if (job.wallet) job.minBlock = await client.getBlockNumber();
      return o.confirm(s, signer);
    });
    return { status: 200, body: { ok: true } };
  }

  if (path === '/api/signed') {
    const input = parse(Signed, body);
    if (!input) return bad;
    const job = jobs.get(input.request_id);
    const pending = job?.wallet?.pending;
    if (!job || !pending || job.minBlock === undefined) return conflict;
    const { outcome } = input;
    if (outcome.status === 'SUBMITTED') {
      const key = outcome.tx_hash.toLowerCase();
      // A hash already reported for another request is a replay: refuse it, and let the wallet step fail.
      if (reported.has(key)) {
        pending.settle(new SignerError('WALLET_ERROR'));
        return conflict;
      }
      reported.set(key, job.minBlock);
    }
    pending.settle(outcome.status === 'ERROR' ? new SignerError(outcome.code) : outcome.status === 'REJECTED' ? outcome : { ...outcome, tx_hash: outcome.tx_hash as Hex });
    return { status: 200, body: { ok: true } };
  }

  return notFound;
}

const chainId = await client.getChainId().catch(() => null);
if (chainId !== network.chainId) {
  console.error(chainId === null ? `no node answering at ${network.rpcUrl}${network.chainId === 31337 ? '; start one with: anvil --hardfork prague' : '; set SEPOLIA_RPC_URL'}` : `node at ${network.rpcUrl} reports chain ${chainId}, expected ${network.chainId}`);
  process.exit(1);
}

const token = newLaunchToken();
await startApiServer({ port: API_PORT, token, uiOrigin: UI_ORIGIN, handler });
console.log(`[ui-server] ${network.name} (chain ${network.chainId}) via ${network.rpcUrl}, wallet ${wallet}, components ${useStubs ? 'spine-only (--stub)' : 'all real'}`);
console.log(`[ui-server] API on 127.0.0.1:${API_PORT}. Open the UI at:\n\n  ${UI_ORIGIN}/#token=${token}\n`);

const cleanup = async () => {
  if (backendManager) await backendManager.stop();
  if (egressServer) await new Promise<void>((r) => egressServer!.close(() => r()));
};
process.once('SIGINT', async () => { await cleanup(); process.exit(0); });
process.once('SIGTERM', async () => { await cleanup(); process.exit(0); });
