/**
 * [U] local API for the chat UI (§5.1, §5.15). Owner: H2. Dev entry point:
 *
 *   node --conditions=acl-test-build packages/ui/src/server.ts [anvil|sepolia] [--stub] [--metamask] [--profile <id>]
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
 *
 * With a model: start `llama-server -m <gguf> --port 8080 --api-key <key> --no-slots`, put the ACL_LLM_* settings in
 * the repo's .env (see .env.example), and pass `--profile qwen3-4b-2507` (or your own id). [3] and [4] get one client
 * each, never a shared one.
 */
import type http from 'node:http';
import net from 'node:net';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { ANVIL_CONFIG, SEPOLIA_CONFIG, type NetworkConfig } from '@acl/config';
import { LAUNCH_TOKEN_HEADER, RpcBackendManager, newInternalSecret, startCheckingRpcListener, type EgressRecord } from '@acl/egress';
import { ADDR } from '@acl/interfaces';
import { AuditLog, Orchestrator, createReal, tokenRegistryFromNetwork, createRegistry, createStubs, limitsFromNetwork, newLaunchToken, startApiServer, type ComponentConfig, type Settings, type Submission } from '@acl/orchestrator';
import { Sanitizer } from '@acl/sanitizer';
import { createModelClients } from '@acl/wallet-access-layer';
import { SIGNER_ERRORS, SignerError, type Eip1193, type SignOutcome, type SignRequest, type SignerAdapter } from '@acl/signer';
// Resolves to the real test signer only under `--conditions=acl-test-build`; otherwise its constructor throws.
import { AnvilTestSigner } from '@acl/signer/anvil-test';
import { createPublicClient, getAddress, http as viemHttp, parseEther, parseUnits, type Hex } from 'viem';
import { z } from 'zod';
import { loadRepoEnv } from './env.ts';

// ACL_LLM_* and the ports from the repo's .env (see .env.example); the shell's own variables win.
loadRepoEnv();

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

/**
 * `--profile <id>` picks the model profile: which `prompts/<role>/<id>.md` the planner and reader use, and the
 * record/replay fingerprint. An id with no profile file and no builtin falls back to generic settings and
 * `prompts/<role>/default.md`, so an unknown model runs but is not tuned.
 */
const profileId = ((i) => (i >= 0 ? argv[i + 1] : undefined))(argv.indexOf('--profile'));

/**
 * [13]'s two secrets, fresh per launch. The gateway requires both: a request with no Origin counts as the orchestrator
 * only if it carries GATEWAY_TOKEN, and the internal port refuses anyone who does not hold GATEWAY_INTERNAL_SECRET.
 */
const GATEWAY_TOKEN = newLaunchToken();
const GATEWAY_INTERNAL_SECRET = newInternalSecret();

/**
 * Every request [13] lets out, for the Privacy Table (§5.13). Kept in memory and logged once each; a dropped record is
 * an unaudited egress, which is why the gateway refuses to start without a sink.
 */
const egressRecords: EgressRecord[] = [];
const recordEgress = (rec: EgressRecord): void => {
  egressRecords.push(rec);
  console.log(`[ui-server] [13] egress #${egressRecords.length} -> ${rec.dest} (${rec.bytes} B, ${rec.purpose})`);
};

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
      launchToken: GATEWAY_TOKEN,
      internalSecret: GATEWAY_INTERNAL_SECRET,
      // Nothing beyond the @acl/sanitizer detectors: this server holds no seed phrase of its own to name here.
      secretsToBlock: [],
      onEgressRecord: recordEgress,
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

/**
 * The user's address book. On Anvil it holds two saved contacts so "send 0.05 ETH to Alice" works out of the box
 * (Anvil test accounts 1 and 2); on Sepolia it is empty and every recipient is typed or pasted.
 */
const BOOK: Array<{ contact_id: string; label: string; address: string; provenance: 'ADDRESS_BOOK' }> = network.chainId === 31337
  ? [
      { contact_id: 'alice', label: 'Alice', address: ADDR.alice, provenance: 'ADDRESS_BOOK' },
      { contact_id: 'bob', label: 'Bob', address: ADDR.vendor, provenance: 'ADDRESS_BOOK' },
    ]
  : [];

/**
 * The clients [3] and [4] call, from ACL_LLM_* (see `createModelClients`). Two instances, not one: the planner and the
 * quarantined reader sit on opposite sides of a trust boundary and must not share record/replay state. Not built with
 * `--stub`, which runs no model.
 */
const llm = useStubs ? undefined : createModelClients(process.env, profileId ? { profileId } : {});
if (llm) {
  const p = llm.planner.getProvider();
  console.log(`[ui-server] model ${p.kind}${p.model ? ` ${p.model}` : ''} at ${p.endpoint}, profile ${profileId ?? '(access-layer default)'}${p.leavesDevice ? ' - LEAVES THIS DEVICE' : ''}`);
} else {
  console.log('[ui-server] no model: [1a] and [2]-[5] are stubs, so the planner is scripted, not inferred');
}

/**
 * Per-token limits: the network's native-ETH limits plus the registry tokens. A token with no entry halts at R4 on
 * every amount, so without these no USDC payment could ever be prepared.
 */
function tokenLimits() {
  const unit = (t: { decimals: number }, n: string) => parseUnits(n, t.decimals).toString();
  const tokens = Object.values(network.registryTokens).map((t) => ({
    token: t.address,
    ...(t.symbol === 'USDC'
      ? { per_tx: unit(t, '100'), daily_remaining: unit(t, '500'), hard_cap: unit(t, '1000'), approve_max: unit(t, '1000') }
      : { per_tx: unit(t, '1'), daily_remaining: unit(t, '5'), hard_cap: unit(t, '10'), approve_max: unit(t, '10') }),
  }));
  return [...limitsFromNetwork(network), ...tokens];
}

const dir = join(process.cwd(), '.demo');
mkdirSync(dir, { recursive: true });
rmSync(join(dir, 'ui-audit.db'), { force: true });
const log = new AuditLog({ path: join(dir, 'ui-audit.db'), keyHex: randomBytes(32).toString('hex') });

// With [13] in front, network.rpcUrl is the gateway, and the gateway treats a request with no Origin as the
// orchestrator only if it carries the launch token - so the server's own reads must send it. A public RPC never sees
// it: the header goes on only when the gateway is the destination.
const client = createPublicClient({
  transport: viemHttp(network.rpcUrl, {
    timeout: 30_000,
    ...(backendManager ? { fetchOptions: { headers: { [LAUNCH_TOKEN_HEADER]: GATEWAY_TOKEN } } } : {}),
  }),
});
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
    limits: tokenLimits(),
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
    addressBook: BOOK,
    pastCounterparties: [],
    getTransaction: async (hash) => {
      const t = await getTransaction(hash);
      return t && { to: t.to, value: t.value.toString(), input: t.input };
    },
  });
  const real = createReal({
    // One Sanitizer per conversation: it holds the handle allocator and the cross-turn seed-phrase carry.
    sanitizer: new Sanitizer({ addressBook: BOOK, knownAddresses: [from] }),
    resolverEnv: { addressBook: BOOK, userAddresses: [from], userAddress: from, pastCounterparties: [], tokenRegistry: tokenRegistryFromNetwork(network) },
    configuredChain: network.networkId,
    knownContracts: Object.values(network.registryTokens).map((t) => t.address),
    getTransaction,
    // [3] and [4]. Without them the planner cannot compile an intent and every request ends in CLARIFY, which reads as
    // a model that cannot understand the user rather than a pipeline that was never wired.
    ...(llm ? { plannerClient: llm.planner, readerClient: llm.reader } : {}),
    ...(profileId ? { profile: profileId } : {}),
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
  submission?: Submission;
  error?: string;
  running: boolean;
  wallet?: BrowserWallet;
  /** Block number when the user approved (MetaMask path). */
  minBlock?: bigint;
}
// ponytail: one conversation per account and jobs kept in memory; persist when the UI gets more than one conversation.
const jobs = new Map<string, Job>();
let busy = false;
let turn = 0;

/** Runs one step at a time, so a second click cannot race the first one through the state machine. */
function runInBackground(job: Job, step: () => Promise<Submission>): void {
  busy = true;
  job.running = true;
  void step()
    .then((s) => { job.submission = s; })
    .catch((e: unknown) => {
      console.error('[ui-server] step failed:', e);
      job.error = 'This request stopped with an internal error. Details are in the server log.';
    })
    .finally(() => { busy = false; job.running = false; });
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
const Connect = z.strictObject({ address: z.string().regex(/^0x[0-9a-fA-F]{40}$/) });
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

function parse<T>(schema: z.ZodType<T>, body: string): T | null {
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
        // The gateway when this server started it; otherwise the endpoint actually in use (on Sepolia with Anvil
        // holding the port, 127.0.0.1:8545 would point MetaMask's "Sepolia" at the local Anvil chain).
        rpc_url: backendManager ? `http://127.0.0.1:${EGRESS_PORT}` : network.rpcUrl,
        rpc_tier: st?.tier ?? null,
        rpc_trust: st?.trust ?? null,
        wallet,
        from: account,
        components: config,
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
    if (busy || !o) return conflict;
    const request_id = randomUUID();
    const job: Job = { running: false };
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
    return { status: 200, body: { events, running: job.running || events.length === POLL_PAGE, error: job.error ?? null, view: view(job) } };
  }

  if (path === '/api/confirm' || path === '/api/reject') {
    const input = parse(ById, body);
    if (!input) return bad;
    const job = jobs.get(input.request_id);
    if (!job) return notFound;
    const s = job.submission;
    const o = orchestrator;
    if (busy || !s || !o || s.flow.state !== 'AWAITING_CONFIRM') return conflict;
    if (path === '/api/reject') {
      s.flow.deny('USER_REJECTED');
      job.submission = { ...s, state: s.flow.state };
      return { status: 200, body: { ok: true } };
    }
    if (wallet === 'metamask') job.wallet = new BrowserWallet();
    const signer: SignerAdapter = job.wallet ?? new AnvilTestSigner(rpc);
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
console.log(`[ui-server] ${network.name} (chain ${network.chainId}) via ${network.rpcUrl}, wallet ${wallet}, components ${useStubs ? 'spine-only (--stub)' : 'all real'}${BOOK.length ? `, contacts: ${BOOK.map((c) => c.label).join(', ')}` : ''}`);
console.log(`[ui-server] API on 127.0.0.1:${API_PORT}. Open the UI at:\n\n  ${UI_ORIGIN}/#token=${token}\n`);

const cleanup = async () => {
  if (backendManager) await backendManager.stop();
  if (egressServer) await new Promise<void>((r) => egressServer!.close(() => r()));
};
process.once('SIGINT', async () => { await cleanup(); process.exit(0); });
process.once('SIGTERM', async () => { await cleanup(); process.exit(0); });
