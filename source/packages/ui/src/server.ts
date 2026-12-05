/**
 * [U] local API for the chat UI (§5.1, §5.15). Owner: H2. Dev entry point:
 *
 *   node packages/ui/src/server.ts [sepolia|anvil] [--stub] [--metamask] [--profile <id>]
 *
 * Sepolia is the default. `anvil` (the local test chain) needs `--conditions=acl-test-build` for its test signer.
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
import './load-env.ts'; // first: the repo's .env before any module reads process.env (load-env.ts)
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ANVIL_CONFIG, SEPOLIA_CONFIG, type NetworkConfig } from '@acl/config';
import { LAUNCH_TOKEN_HEADER, type RpcBackendManager, upstreamIsUsersOwn, newInternalSecret, runInEgressScope, currentEgressScope, walletOriginsFromEnv, type EgressRecord } from '@acl/egress';
import { ADDR, PREFERENCE_DETAIL, UnsignedPayload } from '@acl/interfaces';
import { castBinary, computeRiskFlags, decodeActionFields } from '@acl/verifier';
import { AuditLog, installCrashRedaction, Orchestrator, Vault, createFxSignVerifier, createReal, tokenRegistryFromNetwork, createRegistry, createStubs, newLaunchToken, periodAvailable, startApiServer, type Attachment, type ComponentConfig, type PermissionRecord, type ReminderRecord, type SessionPermissions, type Settings, type Submission } from '@acl/orchestrator';
import { DELEGATION_FRAMEWORK } from '@acl/builder';
import { createDocumentStage, recentOutcomes, simulatePayload } from '@acl/orchestrator';
import { isAboutPending, shouldContinueClarification } from './clarification.ts';
import { readinessOf, type Readiness, type ReadinessAsset } from './readiness.ts';
import { MAX_ATTACHMENTS, attachmentsFor, documentRoutes, uploadBodyLimit } from './documents.ts';
import type { PendingProposal, ProposalSink } from '@acl/mcp-gateway/gateway';
import { startProposalBridgeServer, type ProposalBridgeServer } from '@acl/mcp-gateway/http-sink';
import { OrchestratorProposalSink } from '@acl/mcp-gateway/orchestrator-sink';
import { Sanitizer, holdsKeyMaterial, isCleanSingleLinePaste, parseDeferredScheduleOnly, parseReminderSegments, redactSecrets } from '@acl/sanitizer';
import { auditLogOptions, loadSettings, settingsPath, tokenChoices, type UserSettings } from '@acl/settings';
import { CHAINLINK_FEEDS, HardenedLLMClient, MAINNET_UNIVERSAL_RESOLVER, SEPOLIA_UNIVERSAL_RESOLVER, SHAPE_NOTE, llmConfigFromEnv, type ModelCallRecord } from '@acl/wallet-access-layer';
import { confirmGate, withBroadcastApproval } from './confirm-gate.ts';
import { queueView, splitTransfers, type BatchProposal, type QueueStep, type TransferQueue } from './transfer-queue.ts';
import { SIGNER_ERRORS, SessionKeyAdapter, SessionSignerProcess, SignerError, type Eip1193, type SignOutcome, type SignRequest, type SignerAdapter } from '@acl/signer';
// Resolves to the real test signer only under `--conditions=acl-test-build`; otherwise its constructor throws.
import { AnvilTestSigner } from '@acl/signer/anvil-test';
import { createPublicClient, erc20Abi, getAddress, http as viemHttp, keccak256, parseEther, TransactionReceiptNotFoundError, type Address, type Hex } from 'viem';
import { mainnet, sepolia } from 'viem/chains';
import { z } from 'zod';
import { unreadEnvWarning } from './env.ts';
import { admissionGate } from './admission.ts';
import { continuable, runStep, signUnlessStopped, stopJob, type StoppableJob } from './stop-request.ts';
import { dropOldest } from './bounded.ts';
import { SettingsApi } from './settings-api.ts';
import { PreferencesApi, preferencesPath } from './preferences-api.ts';

import { entriesFor, historyRoutes, knownCounterparties, type ReceiptCheck } from './history.ts';
import { analyzeReminderSegments, mergeReminderPayReply, reminderRoutes, ReminderSchemas, replaySegmentsForExecution, resolveExplicitDateTime, contactWarningFor, type ReminderClarificationState, type ReminderPayQuestionState, type ReminderProposal } from './reminders.ts';
import { lookalikeNotes, refusalReason } from './lookalike-notes.ts';
import { clarificationDetails } from './clarification-details.ts';
import { keyPathFor, loadOrCreateVaultKey, vaultPath } from './vault-key.ts';
import { auditDbPath, auditKeyPathFor, auditPruneBefore, auditRetentionDays, loadOrCreateAuditKey } from './audit-key.ts';
import { revokeKit, sweepRawMatches, sweepValue } from './exit-kit.ts';
import { ContactBook, contactRoutes, contactsPath } from './contacts.ts';
import { fetchAllowances } from './allowances.ts';
import { NETWORKS, SWITCH_EXIT } from './network-switch.ts';
import { devRoutes, devUiOn, record } from './dev-traces.ts';
import { computeRoutes } from './model-compute.ts';
import { buildEnsRegistry } from './ens-registry.ts';
import { ANVIL_DEFAULT_PORT, bootEgressGateway, isLoopbackHost, isPrivateHost, ownNodeFromEnv, parseEgressPort, resolveOwnNode, staticGasUpperBound, type StartedEgressGateway } from './ports.ts';
import { describeBlockedPort, ensurePortFree } from './free-port.ts';
import { ensureTor } from '../scripts/tor.ts';
import { WalletRouteProbe } from './wallet-route.ts';
import { BroadcastGate } from './broadcast-gate.ts';
import { backgroundFiler, contractLabels, egressAuditData, modelAuditData, requestFor, scopedFetch } from './egress-ledger.ts';
import { accountQuestion, balanceQuestion, type AccountAsk, type BalanceAsk } from './balance-question.ts';
import { independenceCheck } from '../app/independence.ts';

/**
 * One step of a request: its developer trace (a no-op when the page is off), and its egress scope, so every RPC call
 * the step causes is filed under the request in the audit log ("Left this computer", egress-ledger.ts).
 */
const inRequest = <T,>(request_id: string, kind: string, run: () => Promise<T>): Promise<T> =>
  runInEgressScope({ request_id, caller: 'app' }, () => record(request_id, kind, run));

/** An agent's proposal shows on the developer trace page like a chat request (a no-op when the page is off). */
const agentTrace = <T,>(request_id: string, run: () => Promise<T>): Promise<T> => inRequest(request_id, 'agent_proposal', run);

// The repo's .env (see .env.example) was loaded by the first import (load-env.ts); the shell's own variables win.
const unreadEnv = unreadEnvWarning(process.env);
if (unreadEnv) console.warn(unreadEnv);
import { feesFor, GAS_MODES, withGasPrice, type GasMode } from '../app/gas.ts';

const argv = process.argv.slice(2);
const isAnvil = argv.includes('anvil');
const useStubs = argv.includes('--stub');
const anvilPort = (() => {
  try {
    return Number(new URL(ANVIL_CONFIG.rpcUrl).port) || ANVIL_DEFAULT_PORT;
  } catch {
    return ANVIL_DEFAULT_PORT;
  }
})();

const API_PORT = Number(process.env.ACL_API_PORT ?? 8787);
const MCP_BRIDGE_PORT = Number(process.env.ACL_GATEWAY_PORT ?? 43123);
const MCP_BRIDGE_TOKEN = process.env.ACL_GATEWAY_TOKEN?.trim() || undefined;
const UI_ORIGIN = process.env.ACL_UI_ORIGIN ?? 'http://127.0.0.1:5173';
/** Started by scripts/app.ts, which restarts this server on the other network when it exits with a SWITCH_EXIT code. */
const SUPERVISED = process.env.ACL_SUPERVISED === '1';
const MAX_TEXT = 4000;
/**
 * How long the server waits for the user to answer in MetaMask. MetaMask has no way to withdraw an open prompt, so the
 * UI tells the user to reject it there if this runs out.
 */
const WALLET_TIMEOUT_MS = 10 * 60_000;
/** Most events one poll returns; the page asks again from the last seq it got. */
const POLL_PAGE = 200;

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
 * Every request [13] lets out, for the Privacy Table (§5.13). Logged once each; a dropped record is an unaudited egress,
 * which is why the gateway refuses to start without a sink. Every record also goes to the audit log (`egressToAudit`, set
 * once the log exists): under its request, or outside one under `background:<hour>`, once per kind of call per hour.
 * That is what the Audit panel's "Left this computer" shows.
 */
let egressCount = 0;
let egressToAudit: ((rec: EgressRecord) => void) | null = null;
/**
 * Each live model request, for the privacy receipt: filed under the request whose step made it (the egress scope), or
 * dropped outside one (the preferences model's own checks, start-up). Set once the audit log exists.
 */
let modelCallToAudit: ((call: ModelCallRecord) => void) | null = null;
const onModelCall = (call: ModelCallRecord): void => modelCallToAudit?.(call);
const recordEgress = (rec: EgressRecord): void => {
  egressCount += 1;
  console.log(`[ui-server] [13] egress #${egressCount} -> ${rec.dest} (${rec.bytes} B, ${rec.purpose})${rec.request_id ? ` for ${rec.request_id.slice(0, 8)}` : ''}`);
  egressToAudit?.(rec);
};

/**
 * Which model answers, for the header: the configured name, or for llama-server (which ignores names) whatever it
 * reports loaded at /v1/models. Asked on each session load, so a swapped model shows after a page reload.
 */
async function modelInfo(): Promise<{ provider: string; name: string | null; remote: boolean } | null> {
  const p = llm?.planner.getProvider();
  if (!p) return null;
  let name = p.model ?? null;
  if (!name) {
    try {
      const res = await fetch(p.endpoint.replace(/\/chat\/completions$/, '/models'), {
        headers: process.env.ACL_LLM_API_KEY ? { authorization: `Bearer ${process.env.ACL_LLM_API_KEY}` } : {},
        signal: AbortSignal.timeout(2_000),
      });
      const id = ((await res.json()) as { data?: Array<{ id?: unknown }> }).data?.[0]?.id;
      // llama-server reports the file path; the file name is the readable part.
      if (typeof id === 'string') name = id.split(/[\\/]/).pop() ?? id;
    } catch { /* not answering: the header shows the provider only */ }
  }
  return { provider: p.kind, name, remote: p.leavesDevice };
}

const initialSettings = (() => {
  try {
    return loadSettings(settingsPath());
  } catch {
    return null;
  }
})();
/** Sepolia: the user's own node from SEPOLIA_RPC_URL (read now, after .env is loaded); it replaces the public pools. */
const ownNodeUrl = isAnvil ? null : ownNodeFromEnv(process.env);
/**
 * Sepolia starts on Tier 2 with account proofs on (the `tier2-proofs` layer) unless the user's own node replaces the
 * public pool, or `ACL_ACCOUNT_PROOFS=0` turns them off. `STRICT_HELIOS=1` keeps Tier 1, and proofs stay off there
 * (`startEgressGateway` refuses them next to Helios).
 */
const accountProofsOnBoot = (() => {
  if (isAnvil) return false;
  if (/^(0|off|false|no)$/i.test(process.env.ACL_ACCOUNT_PROOFS ?? '')) return false;
  if (!ownNodeUrl) return true;
  try {
    return 'ignored' in resolveOwnNode(ownNodeUrl, Number(process.env.ACL_EGRESS_PORT ?? 8545));
  } catch {
    return false;
  }
})();
const initialTorEnabled = initialSettings?.privacy.broadcast === 'TOR';
const initialJitterEnabled = initialSettings?.trafficJitter === 'ON';
if (initialTorEnabled) {
  await ensureTor(initialSettings?.tor_proxy).catch((e: Error) =>
    console.warn(`[ui-server] Tor is enabled in Settings but could not be started: ${e.message}`)
  );
}

/**
 * Accounts whose private keys must never leave or be logged: the connected account and its session key. A raw 32-byte
 * value is a secret only if it derives to one of these (tx hashes look the same and are public). Filled in once both
 * exist (below); the egress DLP and the audit log read it on every request.
 */
const ownAccounts = { list: (): string[] => [] };

/** Whether MetaMask's own traffic reaches the gateway. Signing waits on it only under `walletRoute: GATEWAY_ONLY`. */
const walletRoute = new WalletRouteProbe();
/** Wallets besides MetaMask's Chrome Web Store build (Firefox installs, other wallets). Web Origins are dropped. */
const walletOrigins = walletOriginsFromEnv(process.env);
if (walletOrigins.rejected.length > 0) {
  console.warn(`[ui-server] Ignored in ACL_WALLET_ORIGINS, not a browser extension Origin: ${walletOrigins.rejected.join(', ')}.`);
}

/**
 * The pre-broadcast approval gate (broadcast-gate.ts): the gateway refuses a `eth_sendRawTransaction` whose destination,
 * amount and calldata are not an approved call, the session key's redemption, an approved batch's self-call, or the
 * session key's gas sweep. `account` is read per transaction: the user can switch accounts at any time.
 */
const broadcastGate = new BroadcastGate({
  chainId: (isAnvil ? ANVIL_CONFIG : SEPOLIA_CONFIG).chainId,
  delegationManager: DELEGATION_FRAMEWORK.contracts.DelegationManager,
  account: () => account,
  sessionAddress: () => sessionSigner?.address() ?? null,
  requireSender: true,
  redeemMaxFeeCapWei: () => 500n * 10n ** 9n,
});

function isAddrInUseError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  const msg = err instanceof Error ? err.message : String(err);
  return code === 'EADDRINUSE' || /EADDRINUSE/i.test(msg);
}

async function withPortFailsafe<T>(port: number, label: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (!isAddrInUseError(err)) throw err;
    const freed = await ensurePortFree(port);
    if (!freed.freed) {
      // Not one of ours (the user's own node or dev server): leave it running and fail as before.
      if (freed.blockedBy.length > 0) console.warn(`[ui-server] ${label}: ${describeBlockedPort(port, freed.blockedBy)}`);
      throw err;
    }
    console.warn(`[ui-server] Port ${port} (${label}) was held by a leftover process of this app; stopped it and retrying`);
    return await fn();
  }
}

const targetEgressPort = parseEgressPort(process.env.ACL_EGRESS_PORT, { isAnvil, anvilPort });
let gateway: StartedEgressGateway | null = await withPortFailsafe(targetEgressPort, 'Egress Gateway', () =>
  bootEgressGateway({
    isAnvil,
    rawEgressPort: process.env.ACL_EGRESS_PORT,
    anvilPort,
    uiOrigin: UI_ORIGIN,
    walletOrigins: walletOrigins.origins,
    launchToken: GATEWAY_TOKEN,
    internalSecret: GATEWAY_INTERNAL_SECRET,
    // Nothing beyond the @acl/sanitizer detectors: this server holds no seed phrase of its own to name here.
    secretsToBlock: [],
    dlpKnownAddresses: () => ownAccounts.list(),
    // Each account keeps its decoy cohort across runs (decoyPadder.ts): a new one per run lets logs be intersected.
    decoyCohortPath: process.env.ACL_DECOY_COHORTS || join(homedir(), '.acl', 'decoy-cohorts-sepolia.json'),
    onEgressRecord: recordEgress,
    onExtensionRpc: (method, params) => walletRoute.observe(method, params),
    ownNodeUrl,
    rawTxValidator: (tx, from) => broadcastGate.validate(tx, from),
    accountProofs: accountProofsOnBoot,
    backendConfig: {
      // No tierOrder here: startEgressGateway picks [2] on Sepolia, [1] under STRICT_HELIOS, [2] for the user's own node.
      // Setting [2] here overrode the STRICT_HELIOS choice, so strict mode filtered to no tier and the gateway never started.
      tor: {
        enabled: initialTorEnabled,
        proxyUrl: initialSettings?.tor_proxy ?? 'socks5h://127.0.0.1:9050',
        strictFailClosed: true,
      },
      jitter: { enabled: initialJitterEnabled || initialTorEnabled },
    },
  }),
);
if (!gateway) process.exit(1);
const EGRESS_PORT = gateway.listenPort;

// Sepolia unless `anvil` is asked for. Both modes route through the checking Egress Gateway [13].
const network: NetworkConfig = isAnvil
  ? { ...ANVIL_CONFIG, rpcUrl: `http://127.0.0.1:${EGRESS_PORT}` }
  : { ...SEPOLIA_CONFIG, rpcUrl: `http://127.0.0.1:${EGRESS_PORT}` };

let backendManager: RpcBackendManager | null = gateway.backendManager;
const st = backendManager.getStatus();
console.log(`[ui-server] [13] Egress Gateway auto-started on http://127.0.0.1:${EGRESS_PORT} (Tier ${st.tier ?? 'none'}: ${st.mode}, trust: ${st.trust})`);

function syncPrivacyTransport(next: UserSettings | null): void {
  backendManager?.updatePrivacyTransport({
    torEnabled: next?.privacy.broadcast === 'TOR',
    torProxyUrl: next?.tor_proxy,
    jitterEnabled: next?.trafficJitter === 'ON',
  });
}

const wallet: 'metamask' | 'anvil-test' = network.chainId !== 31337 || argv.includes('--metamask') ? 'metamask' : 'anvil-test';

/**
 * The user's address book, from the contacts file (contacts.ts). On Anvil, a file with no Anvil list starts with two
 * contacts so "send 0.05 ETH to Alice" works out of the box (Anvil test accounts 1 and 2). `BOOK` is the book's live
 * array: the Contacts tab and /save change it in place, and every conversation reads it on each request.
 */
const contactBook = new ContactBook({
  path: contactsPath(),
  chainId: network.chainId,
  seed: network.chainId === 31337 ? [{ contact_id: 'alice', label: 'Alice', address: ADDR.alice }, { contact_id: 'bob', label: 'Bob', address: ADDR.vendor }] : [],
  ownAddresses: () => (account ? [account] : []),
});
const BOOK = contactBook.entries;

/**
 * The clients [3] and [4] call, from ACL_LLM_* (see `createModelClients`). Two instances, not one: the planner and the
 * quarantined reader sit on opposite sides of a trust boundary and must not share record/replay state. Not built with
 * `--stub`, which runs no model.
 */
const llmConfig = (() => {
  if (useStubs) return undefined;
  try {
    return llmConfigFromEnv(process.env, { ...(profileId ? { profileId } : {}), onModelCall });
  } catch (e) {
    console.error(`[ui-server] model startup check failed: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
})();
const llm = llmConfig ? { planner: new HardenedLLMClient(llmConfig), reader: new HardenedLLMClient(llmConfig) } : undefined;
if (llm) {
  const p = llm.planner.getProvider();
  const h = llm.planner.getModelHash();
  console.log(`[ui-server] model ${p.kind}${p.model ? ` ${p.model}` : ''} at ${p.endpoint}, profile ${llm.planner.getProfileId()}${h ? `, sha256 ${h}` : ''}${p.leavesDevice ? ' - LEAVES THIS DEVICE' : ''}`);
} else {
  console.log('[ui-server] no model: [1a] and [2]-[5] are stubs, so the planner is scripted, not inferred');
}

/**
 * The audit log is kept across restarts (§5.13, §9.2): its key lives in a file the operating system protects for this
 * user, exactly as the vault key does, and old rows are removed by retention rather than by deleting the file. A user
 * who wants to see what the system did last week can read it; `AuditLog.prune()` re-anchors the hash chain to the last
 * removed row, so a pruned log still verifies end to end. Set ACL_AUDIT_RETENTION_DAYS=0 to keep everything.
 *
 * Privacy is unchanged: redaction runs at write time (`redactSecrets`: phrases, xprv, keystores, encoded secrets and the
 * keys of the user's own accounts, while tx hashes and digests stay readable). Transcripts are ON by default (D-044), so
 * the log keeps the request text inside the encrypted file; with them OFF it holds only an HMAC of the text.
 */
const AUDIT_DB = auditDbPath();
mkdirSync(dirname(AUDIT_DB), { recursive: true, mode: 0o700 });
const logOptions = (() => {
  try {
    return { path: AUDIT_DB, keyHex: loadOrCreateAuditKey(auditKeyPathFor(AUDIT_DB)), detector: (text: string) => redactSecrets(text, { knownAddresses: ownAccounts.list() }) };
  } catch (e) {
    console.error(`[ui-server] cannot open the audit log: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
})();

/**
 * The user's vault (vault.ts in @acl/orchestrator): stored documents and transaction history, encrypted, kept across
 * restarts. Unlike the audit log above, it is never wiped on start. Its key lives in a file the operating system
 * protects for this user (vault-key.ts).
 */
const VAULT = vaultPath();
mkdirSync(dirname(VAULT), { recursive: true, mode: 0o700 });
const vault = (() => {
  try {
    return new Vault({ path: VAULT, keyHex: loadOrCreateVaultKey(keyPathFor(VAULT)) });
  } catch (e) {
    console.error(`[ui-server] cannot open the vault: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
})();

/**
 * The session key (docs/session-permissions.md, Decision 1): held only by the signer process [S], protected with DPAPI on
 * Windows. This process only ever learns its address. Without it, granting permissions and automatic signing are off;
 * everything else works as before.
 *
 * One key per (chain, account), in <vault>.session-key.<chainId>.<account>: a single session address shared by two
 * accounts would link them on chain the first time both granted it a permission. [S] is started for the account when
 * it connects and stopped when it disconnects.
 */
// Typed through `as` so the top-level code below does not narrow it to null: useSessionKeyFor assigns it.
let sessionSigner = null as SessionSignerProcess | null;
const sessionKeyPath = (chainId: number, who: string) => `${VAULT}.session-key.${chainId}.${who.toLowerCase()}`;
let sessionKeyOwner: string | null = null;
async function useSessionKeyFor(who: string | null): Promise<void> {
  // A page reload reconnects the same account: keep its [S] rather than restart it.
  if (who && sessionSigner && sessionKeyOwner === who.toLowerCase()) return;
  sessionKeyOwner = who?.toLowerCase() ?? null;
  sessionSigner?.close();
  sessionSigner = null;
  if (!who) return;
  sessionSigner = await SessionSignerProcess.start({ keyPath: sessionKeyPath(network.chainId, who) }).catch((e: unknown) => {
    console.warn(`[ui-server] no session key (${e instanceof Error ? e.message : String(e)}): session permissions are off`);
    return null;
  });
  if (sessionSigner) console.log(`[ui-server] session key ${sessionSigner.address()} for ${who} in the signer process [S]`);
}
// Before keys were per account there was one file for all of them. A permission granted to it is no longer used for
// automatic payments (its delegate is not this account's session key, so R9 asks instead); it can still be revoked.
if (existsSync(`${VAULT}.session-key`)) console.warn(`[ui-server] ${VAULT}.session-key is the old shared session key: permissions granted to it still show and can be revoked, but no longer pay automatically. Grant a new one.`);
/** The user's account delegates (EIP-7702) to MetaMask's smart-account contract, which a delegation needs. Set at connect. */
let delegatorReady = false;
const nowSec = () => Math.floor(Date.now() / 1000);
/**
 * The chain's clock, from the latest block. A grant's period starts no later than it, or the period enforcer sees a
 * period that has not begun (Anvil mines no block while idle, so its latest block can be minutes old).
 */
let chainTime: number | null = null;
let pendingChainTime: Promise<void> | null = null;
const refreshChainTime = (): Promise<void> => {
  const p = runInEgressScope({ caller: 'app' }, () => client.getBlock().catch(() => null)).then((b) => {
    if (b) chainTime = Number(b.timestamp);
  });
  pendingChainTime = p;
  return p;
};

/**
 * The user's settings (settings-api.ts): signing preset, per-token limits and privacy, from $ACL_SETTINGS or
 * ~/.acl/settings.json. Changed only from the Settings panel; each request runs with the values saved before it began.
 */
const userSettings = new SettingsApi({
  path: settingsPath(),
  tokens: tokenChoices(network),
  isBusy: () => busy,
  // The automatic presets need a live session delegation for the connected account (Decision 4).
  delegation: () => {
    if (!sessionSigner) return { live: false, reason: 'There is no session key (the signer process did not start), so nothing can be signed automatically.' };
    // Only a delegation to this account's session key counts: one granted to an older key cannot be redeemed by it.
    const session = sessionSigner.address();
    const live = account ? vault.permissions.activeAll(network.chainId, account, nowSec()).some((r) => r.scope.delegate.toLowerCase() === session.toLowerCase()) : false;
    if (!live) return { live: false, reason: null };
    return { live: true, reason: null };
  },
  // From the vault's history, so the daily limit still counts earlier sends after a restart.
  spentToday: () => (account ? vault.history.spentToday(network.chainId, account) : new Map()),
  // The audit log takes keepRawText when it opens, so a transcripts change reopens it (same file and key) and starts a
  // new conversation on it, as switching accounts does: earlier requests wrote to the closed log, so they are dropped
  // rather than confirmed later. Saving is refused while a request runs.
  onSaved: (next) => {
    syncPrivacyTransport(next);
    if (auditLogOptions(next.privacy).keepRawText === logKeepsText) return;
    log.close();
    logKeepsText = auditLogOptions(next.privacy).keepRawText;
    log = new AuditLog({ ...logOptions, keepRawText: logKeepsText });
    if (account) orchestrator = orchestratorFor(account);
    // Agent proposals queued on the old orchestrator are dropped with its requests.
    proposalSink = orchestrator ? new OrchestratorProposalSink({ orchestrator, trace: agentTrace }) : null;
    jobs.clear();
    lastJobId = null;
    turn = 0;
  },
});
/**
 * The user's preferences (preferences-api.ts): sentences compiled once by the local model into rules the policy
 * engine enforces (R18). The compile step has its own client, so it shares no record/replay state with [3] or [4];
 * with no model, existing rules still apply and only adding a new one waits.
 */
const prefsModel = llmConfig ? new HardenedLLMClient(llmConfig) : undefined;
const preferences = new PreferencesApi({
  path: preferencesPath(),
  tokens: () => tokenChoices(network),
  contacts: () => BOOK,
  isBusy: () => busy,
  model: prefsModel
    ? async ({ messages, schema, sensitiveTerms }) => (await prefsModel.complete({ messages, schema, schemaName: 'preferences', channel: 'PREFERENCES_COMPILER', sensitiveTerms, temperature: 0 })).data
    : undefined,
  // The stricter check: a preference has no hash question, so a bare 32-byte value or part of a phrase is refused too.
  containsSecret: (text) => holdsKeyMaterial(text, { knownAddresses: ownAccounts.list() }),
});
console.log(`[ui-server] preferences: ${preferences.describe()}`);

/** Before any request: settings and preferences must both be readable, or nothing starts. */
function beginRequest() {
  return userSettings.beginRequest() ?? preferences.beginRequest();
}

let logKeepsText = auditLogOptions(userSettings.privacy()).keepRawText;
let log = new AuditLog({ ...logOptions, keepRawText: logKeepsText });
// A crash trace can carry request text: it goes through the same redactor before the log or stderr sees it.
installCrashRedaction(() => log);

// Retention, once per start: old rows go, the rest still verifies (prune re-anchors the chain to the last removed row).
(() => {
  const days = auditRetentionDays();
  const before = auditPruneBefore(days);
  if (!before) {
    console.log(`[ui-server] [12] audit log ${AUDIT_DB} (retention: keep everything)`);
    return;
  }
  const removed = log.prune(before);
  console.log(`[ui-server] [12] audit log ${AUDIT_DB} (retention ${days}d, ${removed} row(s) pruned)`);
})();

// With [13] in front, network.rpcUrl is the gateway, and the gateway treats a request with no Origin as the
// orchestrator only if it carries the launch token - so the server's own reads must send it. A public RPC never sees
// it: the header goes on only when the gateway is the destination.
const client = createPublicClient({
  chain: network.chainId === 11155111 ? sepolia : network.chainId === 1 ? mainnet : undefined,
  transport: viemHttp(network.rpcUrl, {
    timeout: 30_000,
    retryCount: 1,
    ...(backendManager
      ? {
          fetchOptions: { headers: { [LAUNCH_TOKEN_HEADER]: GATEWAY_TOKEN } },
          // The request this call is made for, so the gateway files its egress under it (requestScope.ts). Only the
          // gateway sees this header; it forwards the JSON-RPC body alone.
          fetchFn: scopedFetch,
        }
      : {}),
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
  const deadline = Date.now() + 45_000;
  for (let attempt = 0; ; attempt++) {
    try {
      t = await client.getTransaction({ hash });
      // The cross-check reports a transaction pending until both providers have its block (crossCheck.ts asPending).
      const minBlock = wallet === 'metamask' ? reported.get(hash.toLowerCase()) : undefined;
      const notYetMined = t.blockNumber === null || (minBlock !== undefined && t.blockNumber < minBlock);
      if (notYetMined && attempt < 12 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1_000));
        continue;
      }
      break;
    } catch (e) {
      if (attempt >= 12 || Date.now() >= deadline) throw e;
      await new Promise((r) => setTimeout(r, 1_000));
    }
  }
  const feeFields = {
    ...(t.maxFeePerGas !== undefined ? { maxFeePerGas: t.maxFeePerGas } : {}),
    ...(t.gasPrice !== undefined ? { effectiveGasPrice: t.gasPrice } : {}),
  };
  // An automatic payment: sent by [S] from the session key, after this server asked for it.
  const sessionBlock = sessionTxs.get(hash.toLowerCase());
  if (sessionBlock !== undefined) {
    if (t.blockNumber === null || t.blockNumber < sessionBlock || !sessionSigner || t.from.toLowerCase() !== sessionSigner.address().toLowerCase()) return null;
    return { chainId: t.chainId ?? -1, from: t.from, to: t.to, value: t.value, input: t.input, ...feeFields };
  }
  if (wallet === 'metamask') {
    const minBlock = reported.get(hash.toLowerCase());
    if (minBlock === undefined || t.blockNumber === null || t.blockNumber < minBlock) return null;
  }
  if (t.from.toLowerCase() !== from.toLowerCase()) return null;
  // The transaction's own chain id, so K6's chain check means something. A legacy pre-EIP-155 tx has none and fails it.
  return { chainId: t.chainId ?? -1, from: t.from, to: t.to, value: t.value, input: t.input, ...feeFields };
};

const config: ComponentConfig = {
  sanitizer: useStubs ? 'stub' : 'real',
  understand: useStubs ? 'stub' : 'real',
  assertions: 'real',
  builder: 'real',
  verifier: 'real',
  postVerify: 'real',
};

/**
 * Counterparties this account reached before, from the vault's own history (`knownCounterparties`: CONFIRMED sends
 * only). Read on every request, so a payment counts from the next one.
 */
function sentBefore(from: string, actions: readonly string[]): Array<{ label: string; address: string }> {
  return knownCounterparties(vault.history.list(network.chainId, from, 500), actions);
}

/** One orchestrator per account: the account is a setting [7]/[8] build from (I-E2), and a new one starts a new conversation. */
function orchestratorFor(from: string): Orchestrator {
  // path, act_mode, limits and privacy come from the user's settings, read per request (settings-api.ts).
  const settings: Settings = userSettings.liveSettings({
    from,
    chain_id: network.chainId,
    within_delegation_scope: null,
    assertion_contract: network.outcomeAssertionsAddress,
    // A plain EOA cannot batch atomically, so its requests run simulation-only and the screen says so. A MetaMask smart
    // account sends [assertPre, action, assertPost] as one batch, and the chain reverts an outcome the user did not approve.
    atomic_supported: batchAccount !== null,
    ...(batchAccount ? { expected_user_code_hash: batchAccount.code_hash } : {}),
    eth_gas_budget_wei: parseEther('0.01'),
    registry_tokens: Object.values(network.registryTokens).map((t) => t.address),
    registry_token_symbols: Object.fromEntries(Object.values(network.registryTokens).map((t) => [t.address.toLowerCase(), t.symbol])),
    known_spenders: Object.values(network.allowlistedSpenders).map((s) => s.address),
  }, { preferences: () => preferences.enforced() });
  const getTransaction = transactionFor(from);
  const stubs = createStubs({
    chain_id: network.chainId,
    addressBook: BOOK,
    pastCounterparties: [],
    ensRegistry: buildEnsRegistry(BOOK, network.chainId),
    getTransaction: async (hash) => {
      const t = await getTransaction(hash);
      return t && { to: t.to, value: t.value.toString(), input: t.input };
    },
  });
  const real = createReal({
    // One Sanitizer per conversation: it holds the handle allocator and the cross-turn seed-phrase carry.
    // The session key's address too: a 32-byte value that derives to it is its private key, never a tx hash to ask about.
    sanitizer: new Sanitizer({
      addressBook: BOOK,
      knownAddresses: [from, ...(sessionSigner ? [sessionSigner.address()] : [])],
      allowlistedSpenders: Object.fromEntries(Object.entries(network.allowlistedSpenders).map(([name, s]) => [name, s.address])),
    }),
    resolverEnv: {
      addressBook: BOOK,
      userAddresses: [from],
      userAddress: from,
      pastCounterparties: [],
      // R15 against Permit2, the routers and the DelegationManager too: a look-alike spender is blocked, not just new.
      knownContracts: Object.values(network.allowlistedSpenders).map((s) => ({ label: s.label, address: s.address })),
      tokenRegistry: tokenRegistryFromNetwork(network),
      ensRegistry: buildEnsRegistry(BOOK, network.chainId),
    },
    // R15 against your own payment history (address poisoning), and R11 for repeat payees: read per request.
    pastCounterparties: () => sentBefore(from, ['TRANSFER_NATIVE', 'TRANSFER_ERC20']),
    // INSUFFICIENT_BALANCE: the balance panel's read, when the request moves funds (ETH and every registry token, so the
    // reads do not say which token is sent). A failed read leaves the check off rather than blocking; the wallet still
    // refuses an unfunded send.
    accountBalances: async () => {
      try {
        const { wei, tokens } = await readBalances(from as Hex);
        return { ETH: BigInt(wei), ...Object.fromEntries(tokens.flatMap((t) => (t.amount === null ? [] : [[t.symbol, BigInt(t.amount)]]))) };
      } catch {
        return undefined;
      }
    },
    configuredChain: network.networkId,
    knownContracts: Object.values(network.registryTokens).map((t) => t.address),
    getTransaction,
    // [9] simulates the exact payload on the node before the confirmation screen (K2 balance changes, K3 events).
    simulate: async (payload) => {
      const mode = userSettings.current()?.preSignSimulation ?? 'AUTO';
      if (mode === 'OFF') return null;
      if (mode === 'AUTO') {
        // A local chain or the user's own node (SEPOLIA_RPC_URL): no third party learns the transaction before approval.
        const activeTier = backendManager?.getActiveTier() ?? backendManager?.getStatus().tier;
        if (!upstreamIsUsersOwn(activeTier, backendManager?.getStatus().trust)) return null;
      }
      return simulatePayload((args) => rpc.request(args), payload);
    },
    fxClient: client,
    ensClient: client,
    // [3] and [4]. Without them the planner cannot compile an intent and every request ends in CLARIFY, which reads as
    // a model that cannot understand the user rather than a pipeline that was never wired.
    ...(llm ? { plannerClient: llm.planner, readerClient: llm.reader } : {}),
    ...(llm?.planner.getProfile() ? { profile: llm.planner.getProfile() } : profileId ? { profile: profileId } : {}),
  });
  // Pasted blocks and attached documents: [1b] + [1c] in front of [4], every time (src/documents.ts, README).
  const documents = createDocumentStage({
    candidateOptions: { userAddresses: [from], addressBook: BOOK, registry: Object.values(network.registryTokens).map((t) => ({ symbol: t.symbol, address: t.address, decimals: t.decimals, chainId: network.chainId })), chainId: network.chainId },
    secrets: { knownAddresses: ownAccounts.list() },
  });
  return new Orchestrator({
    registry: createRegistry(config, stubs, real),
    log,
    settings,
    rpc,
    documents,
    // Agent proposals are checked against the live book (R15): the MCP gateway itself never sees it.
    // R15/R11 for agent proposals: saved contacts and the addresses this account paid before.
    addressBook: () => [...BOOK, ...sentBefore(from, ['TRANSFER_NATIVE', 'TRANSFER_ERC20'])],
    // R5: a spender this account approved before is not a new spender.
    pastSpenders: () => sentBefore(from, ['APPROVE']).map((p) => p.address),
    walletOnGateway: () => walletRoute.onGateway(),
    verifyFxQuoteBeforeSign: createFxSignVerifier(client, network.chainId),
    permissions: permissionsFor(),
  });
}

const ethCall = async (to: Address, data: Hex): Promise<Hex | null> => ((await client.call({ to, data }).catch(() => null))?.data ?? null) as Hex | null;

/**
 * Whether the connected wallet takes ERC-7715 permission requests: MetaMask does, and refuses delegation typed data from
 * a dApp for its own accounts; any other EIP-6963 wallet is asked for an EIP-712 delegation instead. Set once, when the
 * page connects (from which wallet it is), never switched on a refusal: switching MetaMask to typed data would only fail
 * differently, for every later grant.
 */
let erc7715Supported = true;
/** Session permissions for the pipeline (docs/session-permissions.md). */
function permissionsFor(): SessionPermissions {
  return {
    sessionAddress: () => sessionSigner?.address() ?? null,
    get grantVia() {
      return wallet === 'metamask' && erc7715Supported ? 'ERC7715' : 'TYPED_DATA';
    },
    delegatorReady: () => delegatorReady,
    store: vault.permissions,
    // A minute back, and never after the latest block: the period enforcer refuses a redemption before the start.
    now: () => Math.min(nowSec() - 60, chainTime ?? Number.MAX_SAFE_INTEGER),
    available: (rec) => periodAvailable(rec, ethCall),
    refresh: () => pendingChainTime ?? Promise.resolve(),
  };
}

/** Does `address` delegate (EIP-7702) to MetaMask's smart-account contract (EIP7702StatelessDeleGatorImpl)? */
async function isMetaMaskSmartAccount(address: Hex): Promise<boolean> {
  const code = await client.getCode({ address }).catch(() => undefined);
  return code?.toLowerCase() === `0xef0100${DELEGATION_FRAMEWORK.contracts.EIP7702StatelessDeleGatorImpl.slice(2).toLowerCase()}`;
}

/** Hashes of automatic payments [S] signed, with the block before they were sent, for K6 (see transactionFor). */
const sessionTxs = new Map<string, bigint>();

/** The session signer [S] behind the SessionKeyAdapter, recording what it sends so K6 accepts it as ours. */
function automaticSigner(): SignerAdapter | null {
  if (!sessionSigner) return null;
  const adapter = new SessionKeyAdapter(sessionSigner, rpc);
  return {
    kind: 'SessionKey',
    sign: async (req) => {
      const minBlock = await client.getBlockNumber();
      const out = await adapter.sign(req);
      if (out.status === 'SUBMITTED' && out.tx_hash) sessionTxs.set(out.tx_hash.toLowerCase(), minBlock);
      return out;
    },
  };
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

/**
 * Set at connect when MetaMask reports the account as an already-upgraded smart account (EIP-5792 atomic `supported`)
 * and the chain shows it has code. `code_hash` is what assertPost requires the account's code to still be.
 * Never on `ready`: that status means MetaMask would ask for the EIP-7702 upgrade inside a payment, and the user makes
 * that choice in MetaMask's own settings, not here.
 */
let batchAccount: { code_hash: Hex } | null = null;
async function batchAccountFor(address: Hex, atomic: string | undefined): Promise<{ code_hash: Hex } | null> {
  if (atomic !== 'supported') return null;
  // A call to an address with no code succeeds, so without the contract every assertion would pass unchecked.
  const [code, assertions] = await Promise.all([
    client.getCode({ address }).catch(() => undefined),
    client.getCode({ address: network.outcomeAssertionsAddress }).catch(() => undefined),
  ]);
  if (!assertions || assertions === '0x') {
    console.warn(`[ui-server] no OutcomeAssertions contract at ${network.outcomeAssertionsAddress}: requests run simulation-only`);
    return null;
  }
  return code && code !== '0x' ? { code_hash: keccak256(code) } : null;
}

// Anvil: the test user counts as a smart account once scripts/anvil-smart-account.ts delegated it (EIP-7702 code).
if (wallet === 'anvil-test') {
  const code = await client.getCode({ address: ADDR.user as Hex }).catch(() => undefined);
  batchAccount = await batchAccountFor(ADDR.user as Hex, code?.toLowerCase().startsWith('0xef0100') ? 'supported' : undefined);
  console.log(`[ui-server] Anvil test user: ${batchAccount ? 'smart account, on-chain assertions on' : 'plain account, simulation-only'}`);
  delegatorReady = await isMetaMaskSmartAccount(ADDR.user as Hex);
  if (delegatorReady) {
    console.log('[ui-server] Anvil test user is a MetaMask smart account: session permissions can be granted');
  } else {
    console.log('[ui-server] Anvil test user is a plain EOA (run `pnpm anvil:smart-account` to enable EIP-7702 session permissions and on-chain assertions)');
  }
}

let account: string | null = wallet === 'anvil-test' ? ADDR.user : null;
ownAccounts.list = () => [...(account ? [account] : []), ...(sessionSigner ? [sessionSigner.address()] : [])];
await useSessionKeyFor(account);
let orchestrator: Orchestrator | null = account ? orchestratorFor(account) : null;
let proposalSink: OrchestratorProposalSink | null = orchestrator ? new OrchestratorProposalSink({ orchestrator, trace: agentTrace }) : null;

/** `StoppableJob`: Stop and Continue (stop-request.ts). */
interface Job extends StoppableJob {
  /** The orchestrator the request started on, for resume. */
  o: Orchestrator;
  /** Shared request id across clarification turns so HandleTable preserves state. */
  logicalRequestId: string;
  eventOffset: number;
  segments: Segment[];
  /**
   * For a typed reply to a clarifying question: the index in `segments` where the user's replies begin (after the
   * original request and the newline joining them). Kept across replies, so every reply the user typed counts.
   */
  answerFrom?: number;
  documents: string[];
  submission?: Submission;
  error?: string;
  /** The exception behind `error`, for the page's "More info". Local, token-gated API: the reader is the user. */
  errorDetail?: string;
  running: boolean;
  wallet?: BrowserWallet;
  /** Block number when the user approved (MetaMask path). */
  minBlock?: bigint;
  /**
   * What the user approved for MetaMask, kept after the wait for MetaMask ends (timeout, "stop waiting"): MetaMask can
   * still send it, and a late report must still count toward today's limit. `late` once one has been recorded.
   */
  walletApproved?: { submission: Submission; late?: true };
  /**
   * [1a] could not tell whether a 32-byte value is a transaction hash or a private key, and asked. What is needed to run
   * the message again once the user answers: the refs [1a] minted, and the message itself. Held in memory only, and
   * dropped on the answer or on the next request, whichever comes first (the value may be a key).
   */
  hashQuestion?: { refs: string[]; segments: Segment[]; documents: string[] };
  /** Pending FX conversion quote confirmation (`FX_CONVERSION_CONFIRM`), answered only via `/api/answer-fx`. */
  fxQuestion?: { question: string; segments: Segment[]; documents: string[] };
  /** The yes-or-no answer to "can you send…?" (readiness.ts, BUGS #110). A yes offers "Initiate payment" (`/api/initiate`). */
  readiness?: Readiness;
  /** "Initiate payment" was pressed for this answer: it starts one fresh request, once. */
  initiated?: true;
  /** Browser IANA timezone passed from the page when creating/clarifying a reminder. */
  timezone?: string;
  /** Due payment reminder id when this job was launched from "Pay now" on a saved reminder. */
  reminderId?: string;
  /** Pre-save confirmation card produced when the user asks to be reminded about a payment. */
  reminderProposal?: ReminderProposal & { documents_meta: Array<{ id: string; label: string }> };
  /** Missing/ambiguous schedule clarification when creating a payment reminder. */
  reminderClarify?: ReminderClarificationState;
  /** Interactive prompt asking for missing amount/recipient when paying an incomplete due reminder. */
  reminderAsk?: ReminderPayQuestionState;
  reminderSaved?: { reminder_id: string; summary: string; due_display: string };
  reminderBlocked?: { kind: string; count: number };
  reminderCancelled?: boolean;
  /** One payment of a typed list run one after another (transfer-queue.ts), and which one (0-based). */
  queue?: { q: TransferQueue; index: number };
  /** Pending multi-transaction batch awaiting user checklist confirmation before execution. */
  batchProposal?: BatchProposal;
  batchCancelled?: boolean;
  /** A typed balance question answered from the chain (balance-question.ts): what was asked, then the read. */
  balance?: { assets: string[] | null; account: string | null; rows?: BalanceRow[]; failed?: true; kind?: AccountAsk };
}
type Segment = { text: string; pasted: boolean; quote?: true };
/** States after which a queued payment did not go through: the rest of its queue never starts. */
const QUEUE_STOPS = new Set(['DENIED', 'FAILED', 'BLOCKED_SECRET', 'EXPLAINED']);
/** Open payment queues, by id. A queue is dropped once it is finished or stopped. */
const queues = new Map<string, TransferQueue>();
function stopQueues(): void {
  for (const q of queues.values()) q.stopped = true;
  queues.clear();
}
// ponytail: one conversation per account and jobs kept in memory; persist when the UI gets more than one conversation.
const jobs = new Map<string, Job>();
const SERVER_ID = randomUUID();
let lastJobId: string | null = null;
/** How many requests the page can still open. A long session no longer holds every request's documents in memory. */
const MAX_JOBS = 200;
/**
 * Adds a job, dropping the oldest ones past MAX_JOBS. Kept regardless: the newest, a running one, one waiting for
 * MetaMask, one that failed while MetaMask can still report it late (/api/signed), and the current step of an open queue.
 */
function addJob(id: string, job: Job): void {
  jobs.set(id, job);
  dropOldest(jobs, MAX_JOBS, (key, j) =>
    key === id
    || key === lastJobId
    || j.running
    || Boolean(j.wallet?.pending)
    || (j.walletApproved !== undefined && !j.walletApproved.late && j.submission?.flow.state === 'FAILED')
    || (j.queue !== undefined && queues.has(j.queue.q.id)));
}

/** Contracts whose reads the Audit panel names: the registry's tokens, the chain's price feeds, the ENS resolver. */
const egressLabels = contractLabels({
  tokens: Object.values(network.registryTokens).map((t) => t.address),
  feeds: (CHAINLINK_FEEDS[network.chainId] ?? []).map((f) => f.address),
  ensResolver: network.chainId === 11155111 ? SEPOLIA_UNIVERSAL_RESOLVER : network.chainId === 1 ? MAINNET_UNIVERSAL_RESOLVER : null,
});
/** Requests waiting for MetaMask: its calls through the gateway in that time are filed under the one waiting, if one. */
const waitingForWallet = () => [...jobs.values()].filter((j) => j.wallet?.pending).map((j) => j.logicalRequestId);
/** Egress outside any request: once per kind of call per hour, under `background:<hour>` (egress-ledger.ts). */
const background = backgroundFiler();
egressToAudit = (rec) => {
  const data = egressAuditData(rec, egressLabels);
  const request_id = requestFor(rec, waitingForWallet) ?? background(data);
  if (!request_id) return;
  try {
    log.append({ request_id, event: 'egress', data });
  } catch (e) {
    console.error('[ui-server] egress record not written to the audit log:', e instanceof Error ? e.message : String(e));
  }
};
modelCallToAudit = (call) => {
  const request_id = currentEgressScope()?.request_id;
  if (!request_id) return;
  try {
    log.append({ request_id, event: 'egress', data: modelAuditData(call) });
  } catch (e) {
    console.error('[ui-server] model request not written to the audit log:', e instanceof Error ? e.message : String(e));
  }
};
let busy = false;
let turn = 0;

/** Runs one step at a time, so a second click cannot race the first one through the state machine. */
function runInBackground(job: Job, request_id: string, kind: string, step: () => Promise<Submission>): void {
  busy = true;
  void runStep(job, () => inRequest(request_id, kind, step), {
    ok: (s) => {
      job.submission = s;
      const st = s.flow.state;
      if (job.reminderId && (st === 'FAILED' || st === 'DENIED' || st === 'BLOCKED_SECRET')) {
        vault.reminders.revertTriggered(job.reminderId);
      }
    },
    fail: (e) => {
      if (job.reminderId) vault.reminders.revertTriggered(job.reminderId);
      // An error can quote what it failed on (model output, request text): redacted before stderr or the screen.
      const known = { knownAddresses: ownAccounts.list() };
      console.error('[ui-server] step failed:', redactSecrets(e instanceof Error ? (e.stack ?? e.message) : String(e), known));
      job.error = 'This request stopped with an internal error.';
      job.errorDetail = redactSecrets(e instanceof Error ? `${e.name}: ${e.message}` : String(e), known).slice(0, 500);
    },
    release: () => { busy = false; },
  });
}

/** The user's own preferences that fired (R18), with the sentence each came from, for the chat and the Sign screen. */
function firedPreferences(v: NonNullable<Submission['verdict']>) {
  return v.outcomes.flatMap((o) => {
    const id = o.rule_id === 'R18' && o.detail ? PREFERENCE_DETAIL.exec(o.detail)?.[1] : undefined;
    const rule = id ? preferences.describeRule(id) : null;
    return rule ? [{ ...rule, effect: o.status === 'BLOCK_VIOLATION' ? ('BLOCK' as const) : ('CONFIRM_TWICE' as const) }] : [];
  });
}

/** Sanitiser flags that mean part of the message was replaced before the model saw it. */
const REDACTION_FLAGS: ReadonlySet<string> = new Set(['PARTIAL_SEED_REDACTED', 'XPUB_REDACTED', 'CROSS_TURN_SECRET']);
/** The sanitiser's placeholders for a removed secret-shaped value (`[UNPARSED_HEX]` stands in for a key written as a number). */
const REDACTION_MARK = /\[(?:REDACTED:|UNPARSED_HEX\])/;

/** What the screen needs from a submission. Everything else stays on the server. */
function view(job: Job) {
  if (job.stopped) {
    return {
      state: 'STOPPED',
      blocked: null,
      intent: null,
      prepared_because: null,
      lookalike: [],
      clarification_details: [],
      verdict: null,
      pending: null,
      explanation: null,
      sign_request: null,
      tx_hash: null,
      post_verified: null,
      hash_question: false,
      fx_question: null,
      pending_clarification: null,
      queue: null,
      stopped: { continuable: continuable(job) },
    };
  }
  if (job.reminderBlocked) {
    return {
      state: 'BLOCKED_SECRET',
      blocked: job.reminderBlocked,
      intent: null,
      prepared_because: null,
      lookalike: [],
      clarification_details: [],
      verdict: null,
      pending: null,
      explanation: null,
      sign_request: null,
      tx_hash: null,
      post_verified: null,
      hash_question: false,
      fx_question: null,
      pending_clarification: null,
      queue: null,
    };
  }
  if (job.batchCancelled) {
    return {
      state: 'EXPLAINED',
      blocked: null,
      intent: null,
      prepared_because: null,
      lookalike: [],
      clarification_details: [],
      verdict: null,
      pending: null,
      explanation: null,
      sign_request: null,
      tx_hash: null,
      post_verified: null,
      hash_question: false,
      fx_question: null,
      pending_clarification: null,
      queue: null,
      batch_cancelled: true,
    };
  }
  if (job.batchProposal) {
    return {
      state: 'CLARIFYING',
      blocked: null,
      intent: null,
      prepared_because: null,
      lookalike: [],
      clarification_details: [],
      verdict: null,
      pending: null,
      explanation: null,
      sign_request: null,
      tx_hash: null,
      post_verified: null,
      hash_question: false,
      fx_question: null,
      pending_clarification: null,
      queue: null,
      batch_proposal: {
        source: job.batchProposal.source,
        steps: job.batchProposal.steps.map((s, i) => ({
          index: i,
          text: s.text,
          amount: s.amount,
          token: s.token,
          recipient: s.recipient,
        })),
      },
    };
  }
  if (job.balance) {
    const b = job.balance;
    return {
      state: job.running ? null : 'EXPLAINED',
      blocked: null,
      intent: null,
      prepared_because: null,
      lookalike: [],
      clarification_details: [],
      verdict: null,
      pending: null,
      explanation: null,
      sign_request: null,
      tx_hash: null,
      post_verified: null,
      hash_question: false,
      fx_question: null,
      pending_clarification: null,
      queue: null,
      balance_answer: job.running ? null : { account: b.account, rows: b.rows ?? null, failed: b.failed === true, network: network.name, ...(b.kind ? { kind: b.kind } : {}) },
    };
  }
  if (job.reminderSaved || job.reminderCancelled) {
    return {
      state: 'EXPLAINED',
      blocked: null,
      intent: null,
      prepared_because: null,
      lookalike: [],
      clarification_details: [],
      verdict: null,
      pending: null,
      explanation: null,
      sign_request: null,
      tx_hash: null,
      post_verified: null,
      hash_question: false,
      fx_question: null,
      pending_clarification: null,
      queue: null,
      reminder_saved: job.reminderSaved ?? null,
      reminder_cancelled: job.reminderCancelled ?? false,
    };
  }
  if (job.reminderProposal || job.reminderClarify || job.reminderAsk) {
    return {
      state: 'CLARIFYING',
      blocked: null,
      intent: null,
      prepared_because: null,
      lookalike: [],
      clarification_details: [],
      verdict: null,
      pending: null,
      explanation: null,
      sign_request: null,
      tx_hash: null,
      post_verified: null,
      hash_question: false,
      fx_question: null,
      pending_clarification: null,
      queue: null,
      reminder_proposal: job.reminderProposal ?? null,
      reminder_clarification: job.reminderClarify ?? null,
      reminder_pay_question: job.reminderAsk ?? null,
    };
  }
  const s = job.submission;
  const sign = job.wallet?.pending?.request;
  if (!s && !sign) return null;
  // The flow's live state, not the snapshot: a confirm that threw part-way has already moved the flow on.
  const state = sign ? 'SENT_TO_WALLET' : s?.flow.state ?? null;
  const clarifiedQuestion = s?.resolved?.clarification_question ?? null;
  const shape = s?.resolved?.request_shape;
  const because = shape?.lowered_from ? shape.reasons.find((r): r is keyof typeof SHAPE_NOTE => r in SHAPE_NOTE) : undefined;
  const deferSchedule =
    state === 'CLARIFYING' && shape?.reasons.includes('DEFERRED') && job.segments.length > 0
      ? parseDeferredScheduleOnly(job.segments, { timezone: job.timezone, hasAttachments: job.documents.length > 0 })
      : null;
  return {
    state,
    blocked: s?.intake.blocked ?? null,
    // Set when the sanitiser redacted part of the message (the model saw a placeholder): the browser must not save the
    // raw text it still holds (app/saved-turns.ts). `cross_turn_secret`: this message completed a secret begun in
    // earlier turns, so their text must go too.
    redacted: s ? REDACTION_MARK.test(s.intake.text) || s.intake.flags.some((f) => REDACTION_FLAGS.has(f)) : false,
    cross_turn_secret: s?.intake.flags.includes('CROSS_TURN_SECRET') ?? false,
    // R6: questions on screen are fixed templates from the resolver or the policy, never the model's own words.
    intent: s?.intent ? { mode: s.intent.mode, action: s.intent.action, clarification_question: clarifiedQuestion ?? s.verdict?.clarification_question ?? null } : null,
    prepared_because: because ? SHAPE_NOTE[because] : null,
    // R15/R17: which saved contact or known site this resembles, in the resolver's fixed sentence (contact labels are
    // the user's own; a document's host is never in it). Only when the matching rule fired.
    lookalike: lookalikeNotes(s),
    clarification_details: state === 'CLARIFYING' ? clarificationDetails(s) : [],
    verdict: s?.verdict ? { status: s.verdict.status, reason: refusalReason(s) ?? s.verdict.reason, warnings: s.verdict.warnings, rule_ids: s.verdict.outcomes.map((o) => o.rule_id), clarification_question: clarifiedQuestion ?? s.verdict.clarification_question ?? null, preferences: firedPreferences(s.verdict) } : null,
    pending: s?.pending && state === 'AWAITING_CONFIRM' ? { render_model: s.pending.render_model, digest: s.pending.digest } : null,
    explanation: s?.explanation ?? null,
    // Exactly what MetaMask must be asked to send: the payload bound to the approved digest.
    sign_request: sign ? { payload: sign.payload, approval_digest: sign.approval_digest, ...(sign.render_model?.max_fee_cap_wei !== undefined ? { max_fee_cap_wei: sign.render_model.max_fee_cap_wei } : {}) } : null,
    tx_hash: s?.tx_hash ?? null,
    post_verified: s?.post_verified ?? null,
    /** Signed by the session key inside the live permission (R9), with no wallet prompt. */
    automatic: s?.auto !== undefined,
    /** What this request did to session permissions, for the result line. */
    permission_action: s?.resolved?.action === 'GRANT_PERMISSION' || s?.resolved?.action === 'REVOKE_PERMISSION' ? s.resolved.action : null,
    /** The question is [1a]'s "is this a transaction hash?", answered with /api/answer-hash, not with a new message. */
    hash_question: job.hashQuestion !== undefined,
    /** Pending FX conversion confirmation, answered only via /api/answer-fx. */
    fx_question: job.fxQuestion?.question ?? null,
    /** The yes-or-no answer to "can you send…?"; a yes shows "Initiate payment" (/api/initiate) until it is pressed. */
    readiness: job.readiness ? { ...job.readiness, initiated: job.initiated === true } : null,
    pending_clarification: s?.resolved?.pending_clarification ?? null,
    /** The Retry button: the same rule /api/retry applies. */
    retryable: retryBlock(job) === null,
    retry_of: s?.retry_of ?? null,
    retried: s?.retried === true,
    /** This request is one payment of a typed list (transfer-queue.ts): which one, and every step's words. */
    queue: job.queue ? queueView({ ...job.queue.q, stopped: job.queue.q.stopped || (state !== null && QUEUE_STOPS.has(state)) }, job.queue.index) : null,
    ...(deferSchedule ? { defer_reminder: { due_at: deferSchedule.due_at, due_display: deferSchedule.due_display } } : {}),
  };
}

function currentLogOffset(logicalRequestId: string): number {
  let offset = 0;
  let page = log.eventsAfter(logicalRequestId, offset, POLL_PAGE);
  while (page.length > 0) {
    offset = page[page.length - 1]!.seq;
    if (page.length < POLL_PAGE) break;
    page = log.eventsAfter(logicalRequestId, offset, POLL_PAGE);
  }
  return offset;
}

/**
 * Starts one request in the background. `confirmed` carries the refs of 32-byte values the user just said are
 * transaction hashes; anything else is asked about again.
 */
function startRequest(
  o: Orchestrator,
  segments: Segment[],
  documents: string[],
  attachments: Attachment[],
  confirmed: string[] = [],
  confirmFxConversion = false,
  opts?: {
    clarifications?: Array<{ slot: 'recipient' | 'amount' | 'asset' | 'spender' | 'chain' | 'limit' | 'period' | 'expiry'; candidate_id: string }>;
    continueJob?: Job;
    /** The queued payment this request runs. A turn that continues a step (an answer to its question) stays that step. */
    queue?: { q: TransferQueue; index: number };
    timezone?: string;
    skipAutoRedeem?: boolean;
    reminderId?: string;
    /** A help question about the open clarifying question ("why?"): that question stays the one a reply answers. */
    keepPending?: boolean;
    /** "Initiate payment" on a yes to "can you send…?" (BUGS #110). Only `/api/initiate` sets it. */
    initiated?: boolean;
  },
): string {
  // A new request overtakes any open "is this a transaction hash?" or FX confirmation question.
  for (const j of jobs.values()) {
    delete j.hashQuestion;
    delete j.fxQuestion;
  }
  const continueJob = opts?.continueJob;
  const jobId = randomUUID();
  const logicalRequestId = continueJob?.logicalRequestId ?? jobId;
  const eventOffset = continueJob ? currentLogOffset(logicalRequestId) : 0;
  // The reply starts after the earlier segments and the joining newline (see /api/submit); a reply to a reply keeps the
  // first reply's start, so the resolver sees every answer the user typed (clarification loop, scan item 1).
  const answerFrom = continueJob?.segments.length ? (continueJob.answerFrom ?? continueJob.segments.length + 1) : undefined;
  const queue = opts?.queue ?? continueJob?.queue;
  const reminderId = opts?.reminderId ?? continueJob?.reminderId;
  const timezone = opts?.timezone ?? continueJob?.timezone;
  const skipAutoRedeem = opts?.skipAutoRedeem ?? Boolean(reminderId);
  const job: Job = {
    o,
    logicalRequestId,
    eventOffset,
    segments,
    documents,
    running: false,
    ...(answerFrom !== undefined ? { answerFrom } : {}),
    ...(queue ? { queue } : {}),
    ...(timezone ? { timezone } : {}),
    ...(reminderId ? { reminderId } : {}),
  };
  // The user's last requests as catalogue codes, for a help question ("why did that fail?"), before this one is added.
  const recent = recentOutcomes([...jobs.values()].flatMap((j) => (j.submission ? [j.submission] : [])));
  addJob(jobId, job);
  if (!opts?.keepPending) lastJobId = jobId;
  turn += 1;
  const t = turn;
  const text = segments.map((s) => s.text).join('');
  job.stoppable = true;
  if (!continueJob && !queue && !reminderId && !opts?.keepPending) {
    job.restart = () => startRequest(o, segments, documents, attachments, confirmed, confirmFxConversion, opts);
  }
  runInBackground(job, logicalRequestId, 'submit', async () => {
    void refreshChainTime();
    const s = await o.submit({
      request_id: logicalRequestId, turn: t, text, segments, pasted_spans: pastedSpans(segments), attachments, recent,
      ...(answerFrom !== undefined ? { answer_from: answerFrom } : {}),
      ...(confirmed.length ? { confirmed_tx_hash_refs: confirmed } : {}),
      ...(confirmFxConversion ? { confirm_fx_conversion: true } : {}),
      ...(skipAutoRedeem ? { skip_auto_redeem: true } : {}),
      ...(opts?.initiated ? { initiated: true } : {}),
      ...(opts?.clarifications?.length ? { clarifications: opts.clarifications } : {}),
    });
    // R9 allowed it inside the live delegation: [S] signs it with the session key, no wallet prompt. Not once stopped.
    if (s.flow.state === 'AUTO_REDEEM') return signUnlessStopped(job, s, (x) => runAutomatic(o, x));
    const refs = s.intake.pending_questions.filter((q) => q.kind === 'IS_THIS_A_TX_HASH').map((q) => q.ref);
    if (s.flow.state === 'CLARIFYING' && refs.length > 0) job.hashQuestion = { refs, segments, documents };
    if (s.flow.state === 'CLARIFYING' && s.resolved?.resolver_flags.includes('FX_CONVERSION_CONFIRM')) {
      job.fxQuestion = {
        question: s.resolved.clarification_question ?? 'Confirm FX conversion?',
        segments,
        documents,
      };
    }
    // "Can you send…?" (BUGS #110): the yes-or-no answer. The request stopped before anything was built; this only reads.
    if (s.flow.state === 'CLARIFYING' || s.flow.state === 'DENIED') {
      const answer = await readinessOf(s.resolved, s.verdict, balanceFor);
      if (answer) job.readiness = answer;
    }
    return s;
  });
  return jobId;
}

/** An automatic payment: signed by [S], mined, K6-checked, and recorded in the history like any other send. */
async function runAutomatic(o: Orchestrator, s: Submission): Promise<Submission> {
  const signer = automaticSigner();
  if (!signer || !s.auto) {
    s.flow.fail('NO_SESSION_KEY');
    return { ...s, state: s.flow.state };
  }
  const done = await o.autoRedeem(s, signer);
  if (account) {
    const shown = { ...s, pending: { payload: s.auto.payload, assertion_spec: null, render_model: s.auto.render_model, digest: s.auto.digest } };
    const entries = await entriesFor(shown, done, { chain_id: network.chainId, account, receipt }).catch(() => []);
    for (const entry of entries) vault.history.record(entry);
  }
  const rem = [...jobs.values()].find((j) => j.logicalRequestId === s.request_id)?.reminderId;
  settleReminder(rem, done);
  return done;
}

/**
 * A reminder is PAID only when its payment was mined and post-verified (K6). Before, any tx hash marked it paid, so a
 * reverted payment showed as paid. Refused or failed before a hash: back to PENDING. Failed with a hash (reverted,
 * mismatched, receipt timed out): it stays TRIGGERED and still shows as due, since the transaction may yet land and
 * paying again could pay twice.
 */
function settleReminder(reminderId: string | undefined, done: Submission): void {
  if (!reminderId) return;
  if (done.flow.state === 'POST_VERIFIED' && done.tx_hash) vault.reminders.markPaid(reminderId, done.tx_hash);
  else if (!done.tx_hash && (done.flow.state === 'FAILED' || done.flow.state === 'DENIED')) vault.reminders.revertTriggered(reminderId);
}

/** A request from one of the app's own buttons (Revoke, Fund): no text, no model, then the same confirmation. */
function startAppRequest(o: Orchestrator, r: { kind: 'REVOKE_PERMISSION'; permission_id?: Hex } | { kind: 'FUND_SESSION_KEY'; amount_wei: bigint }): string {
  const request_id = randomUUID();
  const job: Job = { o, logicalRequestId: request_id, eventOffset: 0, segments: [], documents: [], running: false };
  addJob(request_id, job);
  turn += 1;
  runInBackground(job, request_id, 'submit', async () => {
    void refreshChainTime();
    return o.submitAppRequest({ request_id, ...r });
  });
  return request_id;
}

/**
 * Why /api/retry refuses this job, or null: the orchestrator's rule (retryBlocked), and a reminder or a list payment is
 * started again from its own button.
 */
function retryBlock(job: Job): string | null {
  const s = job.submission;
  if (!s || job.running) return 'NOT_FINISHED';
  if (job.reminderId || job.queue) return 'NOT_RETRYABLE';
  return job.o.retryBlocked(s);
}

/** Retry: a new request and turn. Never signed automatically: Orchestrator.retry turns that off, and [S] is not run here. */
function startRetry(job: Job): string {
  const original = job.submission!;
  const request_id = randomUUID();
  const next: Job = { o: job.o, logicalRequestId: request_id, eventOffset: 0, segments: [], documents: [], running: false };
  addJob(request_id, next);
  turn += 1;
  runInBackground(next, request_id, 'retry', async () => {
    await refreshChainTime();
    return job.o.retry(original, request_id);
  });
  return request_id;
}

/** A permission as the panel lists it: the scope from the vault, amounts in base units. */
function permissionView(r: PermissionRecord) {
  const s = r.scope;
  return {
    id: r.id, status: r.status, via: r.via, granted_at: r.granted_at, revoked_at: r.revoked_at ?? null, revoke_tx: r.revoke_tx ?? null,
    delegate: s.delegate, token: s.token, symbol: r.asset?.symbol ?? null, decimals: r.asset?.decimals ?? null,
    period_amount: s.period_amount.toString(), period_seconds: s.period_seconds, start: s.start, expiry: s.expiry,
    recipient: s.recipient, recipient_onchain: r.recipient_onchain,
  };
}

/** Stored events for one request after `after`, one page at a time (indexed query in AuditLog). */
const eventsFor = (request_id: string, after: number) => {
  const job = jobs.get(request_id);
  const logId = job?.logicalRequestId ?? request_id;
  const minSeq = Math.max(after, job?.eventOffset ?? 0);
  return log.eventsAfter(logId, minSeq, POLL_PAGE).map(({ seq, event: e }) => ({ seq, event: e.event, ts: e.ts, stub: e.stub === true, data: e.data }));
};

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
  segments: z.array(z.strictObject({ text: z.string().max(MAX_TEXT), pasted: z.boolean(), quote: z.literal(true).optional() })).max(40),
  /** Ids of stored documents attached to this request. */
  documents: z.array(z.uuid()).max(MAX_ATTACHMENTS).optional(),
  /** Browser IANA timezone used by the deterministic reminder schedule parser. */
  timezone: z.string().max(80).optional(),
});
const Poll = z.strictObject({ request_id: z.uuid(), after: z.number().int().min(0) });
const ById = z.strictObject({ request_id: z.uuid() });
const FeeQuery = z.strictObject({ request_id: z.uuid(), gas: z.enum(GAS_MODES) });
const AnswerHash = z.strictObject({ request_id: z.uuid(), is_tx_hash: z.boolean() });
/**
 * `digest`: the approval digest on the screen the user pressed Sign on. The server approves only that digest, so a
 * request rebuilt after it was shown ("Sign this request", a policy re-run) is never approved by a click on the old one.
 * `taint_ack`: the "I checked the recipient" box, required here (not only in the page) when the screen asks for it.
 */
const Confirm = z.strictObject({
  request_id: z.uuid(),
  gas: z.enum(GAS_MODES).default('medium'),
  digest: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
  taint_ack: z.boolean().default(false),
  // The second Sign press for a request one of the user's "ask me twice" preferences matched (R18, confirm-gate.ts).
  confirm_twice: z.boolean().default(false),
  // The "Yes, send it" box for a correction, an explain request or a hedge (render_model.words_check, BUGS #41).
  words_ack: z.boolean().default(false),
});
const AnswerFx = z.strictObject({ request_id: z.uuid(), confirm: z.boolean() });
const ConfirmBatch = z.strictObject({
  request_id: z.uuid(),
  confirm: z.boolean(),
  selected_indices: z.array(z.number().int().min(0)).optional(),
});
const AnswerClarification = z.strictObject({
  request_id: z.uuid(),
  slot: z.enum(['recipient', 'amount', 'asset', 'spender', 'chain', 'limit', 'period', 'expiry']),
  candidate_id: z.string().min(1).max(128),
});
const CancelClarification = z.strictObject({ request_id: z.uuid() });
const RevokePermission = z.strictObject({ id: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional() });
const Connect = z.strictObject({ address: z.string().regex(/^0x[0-9a-fA-F]{40}$/), atomic: z.enum(['supported', 'ready', 'unsupported']).optional(), erc7715_supported: z.boolean().optional() });
const Signed = z.strictObject({
  request_id: z.uuid(),
  outcome: z.union([
    z.strictObject({ status: z.literal('SUBMITTED'), kind: z.literal('TX'), tx_hash: z.string().regex(/^0x[0-9a-fA-F]{64}$/) }),
    // A batch, once MetaMask reports the one transaction it landed in.
    z.strictObject({ status: z.literal('SUBMITTED'), kind: z.literal('CALLS'), calls_id: z.string().min(1).max(256), tx_hash: z.string().regex(/^0x[0-9a-fA-F]{64}$/) }),
    // Typed data: the signature, which the pipeline checks itself (K6 for typed data) before claiming anything.
    z.strictObject({ status: z.literal('SIGNED'), kind: z.literal('TYPED_DATA'), signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/) }),
    // ERC-7715: what MetaMask granted. K6 decodes it and checks it against the approved scope before anything is kept.
    z.strictObject({ status: z.literal('GRANTED'), kind: z.literal('PERMISSION'), context: z.string().regex(/^0x([0-9a-fA-F]{2}){1,32768}$/), delegation_manager: z.string().regex(/^0x[0-9a-fA-F]{40}$/) }),
    z.strictObject({ status: z.literal('REJECTED') }),
    z.strictObject({ status: z.literal('ERROR'), code: z.enum(SIGNER_ERRORS) }),
  ]),
});

type Reply = { status: number; body: unknown };
const bad: Reply = { status: 400, body: { error: 'bad_request' } };
const notFound: Reply = { status: 404, body: { error: 'not_found' } };
const conflict: Reply = { status: 409, body: { error: 'busy_or_wrong_state' } };

const NetworkSwitch = z.strictObject({ network: z.enum(NETWORKS) });
/** The header's layer menu (RpcBackendManager.selectLayer). Tier 3 is not here: a local Anvil is another chain. */
const LayerSwitch = z.strictObject({ layer: z.enum(['tier1', 'tier2', 'tier2-proofs']) });
/** ETH for the session key's gas: at most 0.1, as typed ("0.005"). */
const Fund = z.strictObject({ eth: z.string().regex(/^(0(\.\d{1,6})?|0?\.\d{1,6})$/).refine((v) => Number(v) > 0 && Number(v) <= 0.1) });

/** /api/audit/report: how many of the most recent requests to return (the whole log is `pnpm audit:log report`). */
const AuditPage = z.strictObject({ limit: z.number().int().min(1).max(200).default(50) });

function parse<S extends z.ZodType>(schema: S, body: string): z.output<S> | null {
  try {
    const r = schema.safeParse(JSON.parse(body));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

/** /api/model/compute/*: CPU or GPU for llama-server (model-compute.ts); refused with 409 while a request runs. */
const computeRoute = computeRoutes(() => busy);
/** /api/contacts/*: refused with 409 while a request runs. */
const contactRoute = contactRoutes(contactBook, () => busy);
// `log` is reopened when the transcripts setting changes (same file and key), so the routes read the current one.
const docRoutes = documentRoutes(() => vault.documents, { secrets: () => ({ knownAddresses: ownAccounts.list() }) });
/** Receipt status from the node the app already uses: never an explorer or indexer, so no address leaves the machine. */
const receipt: ReceiptCheck = async (hash) => {
  try {
    return (await client.getTransactionReceipt({ hash })).status;
  } catch (e) {
    // The node answered "no receipt": not mined yet. Any other error (rate limit, used-up quota, a cross-check with no
    // second answer) is not an answer, so History can say it could not check rather than "pending".
    return e instanceof TransactionReceiptNotFoundError ? null : 'unavailable';
  }
};
const historyRoute = historyRoutes(() => vault.history, { chain_id: network.chainId, account: () => account, receipt });

function startReminderPayQuestion(o: Orchestrator, r: ReminderRecord): string {
  const jobId = randomUUID();
  const counterpartyLabel = r.counterparty?.label ?? null;
  const contactWarn = contactWarningFor(r, BOOK);
  const missing_amount = !r.has_amount;
  const missing_recipient = !r.has_recipient;
  const question =
    missing_amount && !missing_recipient && counterpartyLabel
      ? `Reminder due (${r.due_display}): Pay ${counterpartyLabel}. How much would you like to send, and which token? (e.g. 0.05 ETH)`
      : !missing_amount && missing_recipient
        ? `Reminder due (${r.due_display}): Who would you like to pay? (saved contact name, 0x address, or ENS)`
        : `Reminder due (${r.due_display}): What payment details should I use? (e.g. 0.05 ETH to Alice)`;

  const job: Job = {
    o,
    logicalRequestId: jobId,
    eventOffset: 0,
    segments: r.segments,
    documents: r.document_ids,
    running: false,
    timezone: r.timezone,
    reminderId: r.reminder_id,
    reminderAsk: {
      reminder_id: r.reminder_id,
      summary: r.summary,
      due_display: r.due_display,
      missing_amount,
      missing_recipient,
      segments: r.segments,
      documents: r.document_ids,
      counterparty: r.counterparty,
      contact_warning: contactWarn,
      question,
    },
  };
  addJob(jobId, job);
  lastJobId = jobId;
  log.append({
    request_id: jobId,
    event: 'reminder.pay_started',
    data: { reminder_id: r.reminder_id, missing_amount, missing_recipient },
  });
  return jobId;
}

const reminderRoute = reminderRoutes({
  store: () => vault.reminders,
  chainId: network.chainId,
  account: () => account,
  addressBook: () => BOOK,
  knownAddresses: () => ownAccounts.list(),
  hasDocument: (id) => vault.documents.get(id) !== null,
  onAudit: (event, data) => {
    log.append({ request_id: `reminder:${String(data.reminder_id ?? randomUUID())}`, event, data });
  },
  onPay: (r) => {
    const o = orchestrator;
    if (!o) return conflict;
    if (!r.has_amount || !r.has_recipient) {
      if (busy) return conflict;
      const reqId = startReminderPayQuestion(o, r);
      vault.reminders.markTriggered(r.reminder_id, reqId);
      return { status: 200, body: { request_id: reqId, reminder_id: r.reminder_id } };
    }
    const attachments = attachmentsFor(vault.documents, r.document_ids);
    if (!attachments) return notFound;
    return withAdmission(() => {
      stopQueues();
      const segs = replaySegmentsForExecution(r.segments, { stubMode: useStubs });
      const reqId = startRequest(o, segs, r.document_ids, attachments, [], false, {
        timezone: r.timezone,
        skipAutoRedeem: true,
        reminderId: r.reminder_id,
      });
      vault.reminders.markTriggered(r.reminder_id, reqId);
      return { status: 200, body: { request_id: reqId, reminder_id: r.reminder_id } };
    });
  },
});

/**
 * True when the node behind [13] serves this server's chain. The Sepolia tier order has no local tier ([1, 2], or [2]
 * with the user's own node: ports.ts), so this guards against an upstream that reports another chain, or none after
 * every node failed its check; reading balances, estimating fees or simulating a request there would answer about the
 * wrong chain. So retry the nodes (at most every 30 s, the checks take seconds), and say no rather than answer.
 */
let lastChainRetry = 0;
async function onConfiguredChain(): Promise<boolean> {
  if (!backendManager || backendManager.getStatus().chainId === network.chainId) return true;
  if (Date.now() - lastChainRetry < 30_000) return false;
  lastChainRetry = Date.now();
  backendManager.resetCircuitBreakers();
  const reason = isAnvil
    ? `not serving chain ${network.chainId}; retrying local Anvil`
    : `not serving chain ${network.chainId}; retrying ${ownNodeUrl ? 'your node' : 'the public nodes'}`;
  await backendManager.tryActivateTier(isAnvil ? 3 : 2, reason).catch(() => false);
  return backendManager.getStatus().chainId === network.chainId;
}
const wrongChain: Reply = { status: 503, body: { error: 'wrong_chain' } };

/**
 * The account's ETH and registry-token balances, base units, through [13] (the egress gateway on Sepolia). One token
 * failing to read (no contract on this chain) is null and does not hide the others; the ETH read failing throws.
 */
async function readBalances(owner: Hex): Promise<{ wei: string; tokens: BalanceRow[] }> {
  const registry = Object.values(network.registryTokens);
  const [wei, ...held] = await Promise.all([
    client.getBalance({ address: owner }),
    ...registry.map((t) => client.readContract({ address: t.address as Hex, abi: erc20Abi, functionName: 'balanceOf', args: [owner] }).catch(() => null)),
  ]);
  return { wei: wei.toString(), tokens: registry.map((t, i) => ({ symbol: t.symbol, decimals: t.decimals, amount: held[i]?.toString() ?? null })) };
}
type BalanceRow = { symbol: string; decimals: number; amount: string | null };

/**
 * Answers a typed balance question (balance-question.ts) from the chain, as its own request: no model, no plan, nothing
 * to sign. The reads are filed under the request, so the privacy receipt and the Audit panel list them. A side read:
 * an open question, a pending hash or FX question and a running payment list are left as they were.
 */
function startBalanceAnswer(o: Orchestrator, text: string, ask: BalanceAsk): string {
  const jobId = randomUUID();
  const job: Job = { o, logicalRequestId: jobId, eventOffset: 0, segments: [], documents: [], running: true, balance: { assets: ask.assets, account } };
  addJob(jobId, job);
  log.append({ request_id: jobId, event: 'request.received', data: { text_hash: log.textHash(text) } });
  busy = true;
  const owner = account;
  void inRequest(jobId, 'balance', async () => (owner ? readBalances(owner as Hex) : null))
    .then((read) => {
      if (!read) return;
      const rows: BalanceRow[] = [{ symbol: 'ETH', decimals: 18, amount: read.wei }, ...read.tokens];
      job.balance!.rows = ask.assets ? rows.filter((r) => ask.assets!.includes(r.symbol)) : rows;
      log.append({ request_id: jobId, event: 'balance.answered', data: { assets: job.balance!.rows.map((r) => r.symbol) } });
    })
    .catch((e: unknown) => {
      console.error('[ui-server] balance read failed:', e instanceof Error ? e.message : String(e));
      job.balance!.failed = true;
    })
    .finally(() => { busy = false; job.running = false; });
  return jobId;
}

/**
 * "what is my address?" or "what is bob's balance?" (accountQuestion): answered from what the server already holds, the
 * connected account, with no model, no chain read and nothing to sign. So the privacy receipt has nothing to list.
 */
function startAccountAnswer(o: Orchestrator, text: string, kind: AccountAsk): string {
  const jobId = randomUUID();
  const job: Job = { o, logicalRequestId: jobId, eventOffset: 0, segments: [], documents: [], running: false, balance: { assets: [], account, rows: [], kind } };
  addJob(jobId, job);
  log.append({ request_id: jobId, event: 'request.received', data: { text_hash: log.textHash(text) } });
  log.append({ request_id: jobId, event: 'balance.answered', data: { assets: [], kind } });
  return jobId;
}

/**
 * The account's balance of one token, for the yes-or-no answer to "can you send…?" (readiness.ts): one of the reads
 * /api/balance makes, through the same client. Null when it cannot be read (no account, wrong chain, RPC down).
 */
async function balanceFor(asset: ReadinessAsset): Promise<bigint | null> {
  if (!account || !(await onConfiguredChain())) return null;
  const owner = account as Hex;
  try {
    return asset.contractAddress
      ? await client.readContract({ address: asset.contractAddress as Hex, abi: erc20Abi, functionName: 'balanceOf', args: [owner] })
      : await client.getBalance({ address: owner });
  } catch {
    return null;
  }
}

/**
 * Single admission gate for every execution route: busy lock, configured-chain check, and settings/preferences snapshot.
 * A route changes its state (queues, pending questions) only inside `run`, so a refused request leaves it as it was.
 */
const withAdmission = admissionGate({ busy: () => busy, onConfiguredChain, beginRequest, conflict, wrongChain });

async function handler(path: string, body: string): Promise<Reply> {
  const settingsReply = userSettings.handle(path, body);
  if (settingsReply) {
    if (settingsReply.status === 200 && userSettings.privacy().broadcast === 'TOR') {
      await ensureTor(userSettings.current()?.tor_proxy).catch((e: Error) =>
        console.warn(`[ui-server] Tor is enabled in Settings but could not be started: ${e.message}`)
      );
    }
    return settingsReply;
  }
  const preferencesReply = await preferences.handle(path, body);
  if (preferencesReply) return preferencesReply;
  const computeReply = computeRoute(path, body);
  if (computeReply) return computeReply;
  const contactReply = contactRoute(path, body);
  if (contactReply) return contactReply;
  const docReply = await docRoutes(path, body);
  if (docReply) return docReply;
  const historyReply = await historyRoute(path);
  if (historyReply) return historyReply;
  if (path === '/api/reminders/list' && account) {
    // Any TRIGGERED reminder whose active job vanished (e.g. after server restart/disconnect) becomes PENDING again.
    for (const r of vault.reminders.list(network.chainId, account)) {
      if (r.status === 'TRIGGERED' && (!r.triggered_request_id || !jobs.has(r.triggered_request_id))) {
        vault.reminders.revertTriggered(r.reminder_id);
      }
    }
  }
  const reminderReply = await reminderRoute(path, body);
  if (reminderReply) return reminderReply;
  const devReply = devRoutes(path, body, (id) => {
    const job = jobs.get(id);
    return job ? { view: view(job), running: job.running, error: job.error ?? null, error_detail: job.errorDetail ?? null, events: eventsFor(id, 0) } : null;
  });
  if (devReply) return devReply;

  if (path === '/api/session') {
    const torStatus = backendManager ? await backendManager.probeTorStatus() : 'off';
    const st = backendManager?.getStatus();
    return {
      status: 200,
      body: {
        network: network.name,
        server_id: SERVER_ID,
        chain_id: network.chainId,
        explorer_url: network.explorerUrl ?? null,
        // The gateway when this server started it; otherwise the endpoint actually in use (on Sepolia with Anvil
        // holding the port, 127.0.0.1:8545 would point MetaMask's "Sepolia" at the local Anvil chain).
        rpc_url: backendManager ? `http://127.0.0.1:${EGRESS_PORT}` : network.rpcUrl,
        rpc_tier: st?.tier ?? null,
        rpc_trust: st?.trust ?? null,
        rpc_mode: st?.mode ?? null,
        // Where MetaMask's reads and broadcast may go (Settings): GATEWAY_ONLY makes signing wait for a passed probe.
        wallet_route: userSettings.walletRoute(),
        // The page keeps the conversation's text in this browser only when transcripts are ON (saved-turns.ts).
        transcripts: userSettings.privacy().transcripts,
        tor_status: torStatus,
        role_split_active: st?.roleSplitActive ?? false,
        account_proofs: st?.accountProofs ?? false,
        wallet,
        from: account,
        components: config,
        can_switch: SUPERVISED,
        model: await modelInfo(),
        due_reminders_count: account ? vault.reminders.due(network.chainId, account).length : 0,
      },
    };
  }

  // The independence check (Settings): the model, chain access, wallet and exit kit, from the running config.
  if (path === '/api/independence') {
    const provider = llm?.planner.getProvider();
    const st = backendManager?.getStatus();
    const tor = backendManager ? await backendManager.probeTorStatus() : 'off';
    const live = account ? vault.permissions.list(network.chainId, account, nowSec()).filter((r) => r.status === 'ACTIVE').length : 0;
    // SEPOLIA_RPC_URL can name a hosted service (Infura, Alchemy): only a host on this machine or the LAN is the user's own.
    const nodeHost = (() => {
      try {
        return ownNodeUrl ? new URL(ownNodeUrl).hostname.toLowerCase() : null;
      } catch {
        return null;
      }
    })();
    const ownNode = nodeHost === null ? null : { host: nodeHost, where: isLoopbackHost(nodeHost) ? ('LOCAL' as const) : isPrivateHost(nodeHost) ? ('PRIVATE' as const) : ('REMOTE' as const) };
    const rows = independenceCheck({
      model: provider ? { provider: provider.kind, leavesDevice: provider.leavesDevice } : null,
      chain: { local: isAnvil, mode: st?.mode ?? null, tor, accountProofs: st?.accountProofs ?? false, ownNode },
      wallet: { kind: wallet, route: userSettings.walletRoute(), gatewayUrl: network.rpcUrl },
      livePermissions: live,
    });
    return { status: 200, body: { rows } };
  }

  if (path === '/api/network/switch') {
    const input = parse(NetworkSwitch, body);
    if (!input) return bad;
    if (!SUPERVISED) return { status: 409, body: { error: 'not_supervised' } };
    if (busy) return conflict;
    if ((input.network === 'anvil') === (network.chainId === 31337)) return { status: 200, body: { ok: true } };
    // Reply first, then free the ports and exit; the supervisor starts this server again on the other network.
    // Marked busy so no request or settings save starts in the gap.
    busy = true;
    setTimeout(() => void cleanup().finally(() => process.exit(SWITCH_EXIT[input.network])), 100);
    return { status: 200, body: { ok: true } };
  }

  if (path === '/api/audit/verify') {
    const res = log.verify();
    return {
      status: 200,
      body: res.ok
        ? { ok: true, rows: res.rows, head: res.head }
        : { ok: false, bad_seq: res.bad_seq, reason: res.reason },
    };
  }

  if (path === '/api/audit/report') {
    // The most recent requests only, newest first: the panel shows a screenful, and `pnpm audit:log report` writes all.
    const input = parse(AuditPage, body.trim() || '{}');
    if (!input) return { status: 400, body: { error: 'bad_request' } };
    const { total, rows } = log.recentLedger(input.limit);
    return { status: 200, body: { chain_head: log.head(), count: total, rows } };
  }

  if (path === '/api/rpc/status') {
    if (backendManager) await backendManager.probeTorStatus();
    return {
      status: 200,
      body: backendManager?.getStatus() ?? {
        tier: null,
        mode: 'EXISTING_NODE',
        trust: 'LOCAL',
        urlRedacted: `http://127.0.0.1:${EGRESS_PORT}`,
        healthy: true,
        chainId: network.chainId,
        torStatus: 'off',
        roleSplitActive: false,
      },
    };
  }

  if (path === '/api/egress/layer') {
    const input = parse(LayerSwitch, body);
    if (!input) return bad;
    if (!backendManager) return { status: 409, body: { error: 'no_gateway' } };
    if (busy) return conflict;
    const stNow = backendManager.getStatus();
    if (!isAnvil && stNow.trust !== 'USER_NODE' && input.layer !== 'tier2-proofs') {
      const torStatus = await backendManager.probeTorStatus();
      return {
        status: 200,
        body: {
          ok: false,
          reason: 'Account proofs with cross-checking remain enabled on Sepolia.',
          tier: stNow.tier,
          trust: stNow.trust,
          mode: stNow.mode,
          account_proofs: stNow.accountProofs ?? false,
          tor_status: torStatus,
        },
      };
    }
    const res = await backendManager.selectLayer(input.layer);
    syncPrivacyTransport(userSettings.current());
    const torStatus = await backendManager.probeTorStatus();
    const st = backendManager.getStatus();
    return {
      status: 200,
      body: { ok: res.ok, reason: res.reason ?? null, tier: st.tier, trust: st.trust, mode: st.mode, account_proofs: st.accountProofs ?? false, tor_status: torStatus },
    };
  }

  // The connected account's balances (ETH and the registry tokens), read from the chain (through the egress gateway on
  // Sepolia), and today's sends against the daily limits, from the vault's history. Amounts in base units.
  if (path === '/api/balance') {
    if (!account) return { status: 200, body: { wei: null, tokens: [], today: [] } };
    if (!(await onConfiguredChain())) return wrongChain;
    try {
      const { wei, tokens } = await readBalances(account as Hex);
      const spent = vault.history.spentToday(network.chainId, account);
      const today = (userSettings.current()?.limits ?? []).map((l) => ({ token: l.token, symbol: l.symbol, decimals: l.decimals, spent: (spent.get(l.token.toLowerCase()) ?? 0n).toString(), daily: l.daily }));
      return { status: 200, body: { wei, tokens, today } };
    } catch (e) {
      console.error('[ui-server] balance read failed:', e);
      return { status: 502, body: { error: 'rpc_unavailable' } };
    }
  }

  // The connected account's active token allowances for known spenders, read from the chain.
  if (path === '/api/allowances') {
    if (!account) return { status: 200, body: { allowances: [] } };
    if (!(await onConfiguredChain())) return wrongChain;
    const owner = account as Hex;
    const registry = Object.values(network.registryTokens);
    const spenders = Object.values(network.allowlistedSpenders);
    try {
      const allowances = await fetchAllowances(client, owner, registry, spenders);
      return { status: 200, body: { allowances } };
    } catch (e) {
      console.error('[ui-server] allowance read failed:', e);
      return { status: 502, body: { error: 'rpc_unavailable' } };
    }
  }

  // The network fee for a request waiting for approval, at a gas speed: gas units estimated per call against the node in
  // use, priced from the last blocks' fees (gas.ts). Shown before signing; fees are not part of what the user approves.
  // `likely` is the next base fee plus the tip; `max` is the most the transaction can cost. The Anvil test signer sends
  // legacy transactions at the max fee, so there the two are the same.
  if (path === '/api/fee') {
    const input = parse(FeeQuery, body);
    if (!input) return bad;
    const job = jobs.get(input.request_id);
    const pending = job?.submission?.pending;
    if (!pending) return notFound;
    if (!(await onConfiguredChain())) return wrongChain;
    const { payload } = pending;
    // A typed-data signature is not a transaction: no gas.
    if (!('calls' in payload)) return { status: 200, body: { gas_units: '0', likely_wei: '0', max_wei: '0', is_upper_bound: false } };
    const activeTier = backendManager?.getActiveTier() ?? backendManager?.getStatus().tier;
    // A local chain or the user's own node (SEPOLIA_RPC_URL): no third party sees the transaction, as for AUTO simulation.
    const isLocal = upstreamIsUsersOwn(activeTier, backendManager?.getStatus().trust);
    try {
      // Anywhere else (public RPCs, Helios), never send from/to/value/data to eth_estimateGas before Confirm:
      // show a static upper bound priced against generic eth_feeHistory, and run real eth_estimateGas only at sign time.
      // Filed under the request, so the fee reads show in its "Left this computer" (egress-ledger.ts).
      const [units, fees] = await runInEgressScope({ request_id: job?.logicalRequestId ?? input.request_id, caller: 'app' }, () => Promise.all([
        isLocal
          ? Promise.all(payload.calls.map((c) => client.estimateGas({ account: payload.from as Hex, to: c.to as Hex, value: BigInt(c.value), data: c.data as Hex }))).then((g) => g.reduce((a, b) => a + b, 0n))
          : Promise.resolve(staticGasUpperBound(payload, job?.submission?.resolved?.action)),
        feesFor((a) => rpc.request(a), input.gas),
      ]));
      const likelyPrice = wallet === 'anvil-test' ? fees.maxFeePerGas : fees.baseFeePerGas + fees.maxPriorityFeePerGas;
      return {
        status: 200,
        body: {
          gas_units: units.toString(),
          likely_wei: (units * likelyPrice).toString(),
          max_wei: (units * fees.maxFeePerGas).toString(),
          is_upper_bound: !isLocal,
        },
      };
    } catch (e) {
      console.error('[ui-server] fee estimate failed:', e);
      return { status: 502, body: { error: 'rpc_unavailable' } };
    }
  }

  // Session permissions (docs/session-permissions.md): the session key, its gas, all live permissions and the past ones.
  if (path === '/api/permissions') {
    const session = sessionSigner?.address() ?? null;
    const balance = session ? await client.getBalance({ address: session }).catch(() => null) : null;
    const list = account ? vault.permissions.list(network.chainId, account, nowSec()) : [];
    const liveList = list.filter((r) => r.status === 'ACTIVE');
    const availableById: Record<string, string | null> = {};
    for (const r of liveList) {
      const left = await periodAvailable(r, ethCall);
      availableById[r.id] = left?.toString() ?? null;
    }
    return {
      status: 200,
      body: {
        session_address: session, session_balance_wei: balance?.toString() ?? null, grant_via: wallet === 'metamask' ? 'ERC7715' : 'TYPED_DATA',
        delegator_ready: delegatorReady, account, chain_id: network.chainId,
        available_this_period: liveList[0] ? availableById[liveList[0].id] ?? null : null,
        available_by_id: availableById,
        permissions: list.map(permissionView),
      },
    };
  }

  // Revoke: a disableDelegation transaction from the account, built by code and confirmed in the wallet like any other.
  if (path === '/api/permissions/revoke') {
    if (!orchestrator || !account) return bad;
    const input = parse(RevokePermission, body.trim() || '{}');
    if (!input) return bad;
    const requestedId = input.id as Hex | undefined;
    const liveList = vault.permissions.activeAll(network.chainId, account, nowSec());
    const target = requestedId
      ? liveList.find((r) => r.id.toLowerCase() === requestedId.toLowerCase())
      : liveList[0];
    if (!target) return notFound;
    return withAdmission(() => ({ status: 200, body: { request_id: startAppRequest(orchestrator!, { kind: 'REVOKE_PERMISSION', permission_id: target.id }) } }));
  }

  // Fund the session key with ETH for gas (Decision 5): an ordinary transfer from the account, confirmed by the user.
  if (path === '/api/permissions/fund') {
    const input = parse(Fund, body);
    if (!input || !orchestrator || !sessionSigner) return bad;
    return withAdmission(() => ({ status: 200, body: { request_id: startAppRequest(orchestrator!, { kind: 'FUND_SESSION_KEY', amount_wei: parseEther(input.eth) }) } }));
  }

  // The revoke kit (exit-kit.ts): each live permission's delegation and the ready disableDelegation transaction, so the
  // user can end it from any wallet without this app. Read-only; nothing is signed or sent.
  if (path === '/api/permissions/revoke-kit') {
    if (!account) return bad;
    const session = sessionSigner?.address() ?? null;
    const balance = session ? await client.getBalance({ address: session }).catch(() => null) : null;
    return {
      status: 200,
      body: revokeKit({
        chain_id: network.chainId,
        network: network.name,
        account: account as Address,
        permissions: vault.permissions.list(network.chainId, account, nowSec()),
        session: session ? { address: session, balance_wei: balance?.toString() ?? null } : null,
      }),
    };
  }

  // Returns the session key's gas ETH to the account (exit-kit.ts). [S] signs only a plain transfer to the account its
  // key file is named for, so this route cannot send it anywhere else; the signed bytes are checked again here.
  if (path === '/api/permissions/sweep') {
    if (!account || !sessionSigner || !sessionKeyOwner) return bad;
    if (busy) return conflict;
    // One request id from the first read, so the balance and nonce reads show in this sweep's audit entry too.
    const request_id = randomUUID();
    const sessionSignerNow = sessionSigner;
    const ownerNow = sessionKeyOwner;
    return runInEgressScope({ request_id, caller: 'app' }, async (): Promise<Reply> => {
      const owner = getAddress(ownerNow);
      const session = sessionSignerNow.address();
      const [balance, gasPrice, nonce] = await Promise.all([
        client.getBalance({ address: session }),
        client.getGasPrice(),
        client.getTransactionCount({ address: session, blockTag: 'pending' }),
      ]).catch(() => [null, null, null] as const);
      if (balance === null || gasPrice === null || nonce === null) return { status: 503, body: { error: 'chain_unavailable' } };
      const value = sweepValue(balance, gasPrice);
      if (value === null) return { status: 409, body: { error: 'nothing_to_return', balance_wei: balance.toString() } };
      log.append({ request_id, event: 'intent.proposed', data: { source: 'APP_BUTTON', action: 'RETURN_SESSION_GAS', from: session, to: owner, amount: value.toString() } });
      let raw_tx: Hex;
      try {
        ({ raw_tx } = await sessionSignerNow.signSweep({ chain_id: network.chainId, to: owner, value: value.toString(), tx: { nonce, gas_price: gasPrice.toString() } }));
      } catch (e) {
        const code = e instanceof Error ? e.message : 'SIGNER_ERROR';
        log.append({ request_id, event: 'state.refused', data: { by: 'signer', code } });
        return { status: 409, body: { error: 'signer_refused', code } };
      }
      if (!sweepRawMatches(raw_tx, { to: owner, value, chain_id: network.chainId })) return { status: 500, body: { error: 'payload_mismatch' } };
      // The session key's return transfer has no approval screen: this server builds it, so the gate is told to allow it.
      broadcastGate.approveCall({ chain_id: network.chainId, to: owner, value, from: session, maxFeeCapWei: gasPrice });
      log.append({ request_id, event: 'signed', data: { signer: 'SessionKey', automatic: false, to: owner, value: value.toString() } });
      let tx_hash: Hex;
      try {
        tx_hash = await client.sendRawTransaction({ serializedTransaction: raw_tx });
      } catch {
        return { status: 502, body: { error: 'broadcast_failed' } };
      }
      // Which provider got it, and whether Tor carried it, is in the gateway's own egress events for this request.
      log.append({ request_id, event: 'egress', data: { purpose: 'broadcast', by: 'app', tx_hash } });
      return { status: 200, body: { request_id, tx_hash, value_wei: value.toString(), to: owner } };
    });
  }

  // Forgets the MetaMask account and its conversation. Refused while a step runs, so a signature in flight is not orphaned.
  if (path === '/api/disconnect') {
    if (wallet !== 'metamask') return bad;
    if (busy) return conflict;
    account = null;
    erc7715Supported = true;
    await useSessionKeyFor(null);
    // New Tor circuits for whoever connects next, so the next account's RPC traffic does not share this one's exit.
    backendManager?.newCircuitSession();
    batchAccount = null;
    delegatorReady = false;
    orchestrator = null;
    proposalSink = null;
    jobs.clear();
    lastJobId = null;
    turn = 0;
    return { status: 200, body: { from: null } };
  }

  if (path === '/api/connect') {
    const input = parse(Connect, body);
    if (!input || wallet !== 'metamask') return bad;
    if (busy) return conflict;
    account = getAddress(input.address);
    erc7715Supported = input.erc7715_supported ?? true;
    await useSessionKeyFor(account);
    backendManager?.newCircuitSession();
    batchAccount = await batchAccountFor(account as Hex, input.atomic);
    delegatorReady = await isMetaMaskSmartAccount(account as Hex);
    orchestrator = orchestratorFor(account);
    proposalSink = new OrchestratorProposalSink({ orchestrator, trace: agentTrace });
    jobs.clear();
    lastJobId = null;
    turn = 0;
    return { status: 200, body: { from: account } };
  }

  if (path === '/api/proposals') {
    const stoppedIds = new Set((proposalSink?.stopped() ?? []).map(({ proposal }) => proposal.request_id));
    const proposals = [...(proposalSink?.pending() ?? []), ...(proposalSink?.stopped() ?? [])].map(({ proposal }) => ({
      request_id: proposal.request_id,
      to: proposal.to,
      amount: proposal.amount,
      token: proposal.token,
      chain_id: proposal.chain_id,
      created_at: proposal.created_at,
      stopped: stoppedIds.has(proposal.request_id),
    }));
    return { status: 200, body: { proposals } };
  }

  if (path === '/api/reminders/save-draft') {
    const input = parse(ReminderSchemas.SaveDraftBody, body);
    if (!input) return bad;
    const job = jobs.get(input.request_id);
    if (!job) return notFound;
    const proposal = job.reminderProposal;
    if (!proposal || !account) return conflict;
    if (!input.save) {
      delete job.reminderProposal;
      job.reminderCancelled = true;
      if (lastJobId === input.request_id) lastJobId = null;
      return { status: 200, body: { saved: false } };
    }
    if (proposal.document_ids.some((id) => vault.documents.get(id) === null)) return notFound;
    let dueAt = proposal.due_at;
    let dueDisplay = proposal.due_display;
    let tz = proposal.timezone;
    if (input.date || input.time || input.due_at) {
      const resolvedTime = resolveExplicitDateTime({
        date: input.date,
        time: input.time,
        due_at: input.due_at,
        timezone: input.timezone ?? proposal.timezone,
      });
      if (!resolvedTime.ok) return { status: 400, body: { error: resolvedTime.error } };
      dueAt = resolvedTime.due_at;
      dueDisplay = resolvedTime.due_display;
      tz = resolvedTime.timezone;
    }
    const created = vault.reminders.create({
      chain_id: network.chainId,
      account,
      due_at: dueAt,
      timezone: tz,
      due_display: dueDisplay,
      summary: proposal.summary,
      segments: proposal.segments,
      document_ids: proposal.document_ids,
      has_amount: proposal.has_amount,
      has_recipient: proposal.has_recipient,
      counterparty: proposal.counterparty,
    });
    delete job.reminderProposal;
    job.reminderSaved = { reminder_id: created.reminder_id, summary: created.summary, due_display: created.due_display };
    if (lastJobId === input.request_id) lastJobId = null;
    log.append({
      request_id: job.logicalRequestId,
      event: 'reminder.saved',
      data: { reminder_id: created.reminder_id, due_at: created.due_at, has_amount: created.has_amount, has_recipient: created.has_recipient },
    });
    return { status: 200, body: { saved: true, reminder: created } };
  }

  if (path === '/api/reminders/pick-schedule') {
    const PickBody = z.strictObject({ request_id: z.uuid(), due_at: z.string().max(64), timezone: z.string().max(80).optional() });
    const input = parse(PickBody, body);
    if (!input) return bad;
    const job = jobs.get(input.request_id);
    if (!job || !job.reminderClarify || !account) return notFound;
    const cl = job.reminderClarify;
    const parsedTime = resolveExplicitDateTime({ due_at: input.due_at, timezone: input.timezone ?? job.timezone });
    if (!parsedTime.ok) return { status: 400, body: { error: parsedTime.error } };
    const synth = parseReminderSegments(cl.segments, { timezone: parsedTime.timezone, hasAttachments: cl.documents.length > 0 });
    const strippedSegs = synth.status === 'PARSED' ? synth.stripped_segments : cl.segments.map((s) => ({
      text: !s.pasted || isCleanSingleLinePaste(s.text)
        ? s.text
            .replace(/^(?:please\s+)?(?:remind\s+me(?:\s+about)?|(?:set|create|add|schedule)\s+(?:a\s+)?(?:payment\s+)?reminder(?:\s+for)?)\s*/i, '')
            .replace(/^(?:(?:on|for|by)\s+)?\d{1,2}\/\d{1,2}(?:\/\d{4})?\s*(?:at\s+(?:\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)|\d{1,2}:\d{2}|noon|midnight)\s*)?(?:to\s+)?/i, '')
            .trim()
        : s.text,
      pasted: s.pasted,
    })).filter((s) => s.text.length > 0);
    const analysis = analyzeReminderSegments(strippedSegs, {
      addressBook: BOOK,
      knownAddresses: ownAccounts.list(),
      documentIds: cl.documents,
    });
    if (analysis.blocked || analysis.pending_hash_question) return { status: 400, body: { error: 'blocked_secret' } };
    const docsMeta = cl.documents
      .map((id) => vault.documents.get(id))
      .filter((d): d is NonNullable<typeof d> => d !== null)
      .map((d) => ({ id: d.doc.id, label: d.doc.name }));
    const pastedInput = cl.segments.some((s) => s.pasted);
    delete job.reminderClarify;
    job.reminderProposal = {
      due_at: parsedTime.due_at,
      due_display: parsedTime.due_display,
      timezone: parsedTime.timezone,
      has_explicit_time: true,
      summary: analysis.summary,
      segments: analysis.segments,
      document_ids: analysis.document_ids,
      has_amount: analysis.has_amount,
      has_recipient: analysis.has_recipient,
      amount_display: analysis.amount_display,
      counterparty: analysis.counterparty,
      pasted_recipient: analysis.pasted_recipient,
      ...(pastedInput ? { pasted_input: true } : {}),
      typo_warning: analysis.typo_warning,
      documents_meta: docsMeta,
    };
    return { status: 200, body: { ok: true } };
  }

  if (path === '/api/reminders/save-deferred') {
    const input = parse(ReminderSchemas.SaveDeferredBody, body);
    if (!input) return bad;
    const job = jobs.get(input.request_id);
    if (!job || !account) return notFound;
    const s = job.submission;
    if (!s || s.flow.state !== 'CLARIFYING' || !s.resolved?.request_shape?.reasons.includes('DEFERRED')) return conflict;
    if (job.documents.some((id) => vault.documents.get(id) === null)) return notFound;
    const parsed = parseDeferredScheduleOnly(job.segments, {
      timezone: input.timezone ?? job.timezone,
      hasAttachments: job.documents.length > 0,
    });
    if (!parsed) return { status: 400, body: { error: 'missing_schedule' } };
    const synth = parseReminderSegments([{ text: 'remind me ', pasted: false }, ...job.segments], {
      timezone: parsed.timezone,
      hasAttachments: job.documents.length > 0,
    });
    if (synth.status !== 'PARSED') return { status: 400, body: { error: 'missing_schedule' } };
    const analysis = analyzeReminderSegments(synth.stripped_segments, {
      addressBook: BOOK,
      knownAddresses: ownAccounts.list(),
      documentIds: job.documents,
      summaryHint: synth.summary_hint,
    });
    if (analysis.blocked || analysis.pending_hash_question) return { status: 400, body: { error: 'blocked_secret' } };
    const created = vault.reminders.create({
      chain_id: network.chainId,
      account,
      due_at: parsed.due_at,
      timezone: parsed.timezone,
      due_display: parsed.due_display,
      summary: analysis.summary,
      segments: analysis.segments,
      document_ids: analysis.document_ids,
      has_amount: analysis.has_amount,
      has_recipient: analysis.has_recipient,
      counterparty: analysis.counterparty,
    });
    if (lastJobId === input.request_id) lastJobId = null;
    log.append({
      request_id: job.logicalRequestId,
      event: 'reminder.saved',
      data: { reminder_id: created.reminder_id, due_at: created.due_at, from_deferred: true },
    });
    return { status: 200, body: { saved: true, reminder: created } };
  }

  if (path === '/api/reminders/answer-pay') {
    const input = parse(ReminderSchemas.PayAnswerBody, body);
    if (!input) return bad;
    const job = jobs.get(input.request_id);
    const o = orchestrator;
    if (!job || !o || !job.reminderAsk) return notFound;
    const ask = job.reminderAsk;
    const replySegs: Segment[] = input.segments?.length
      ? input.segments.map((s) => ({ text: s.text, pasted: s.pasted }))
      : (() => {
          const out: Segment[] = [];
          const amt = input.amount?.trim();
          const tok = input.token?.trim();
          const rec = input.recipient?.trim();
          if (amt) out.push({ text: `${amt}${tok ? ` ${tok}` : ''}`, pasted: false });
          if (amt && rec) out.push({ text: ' to ', pasted: false });
          if (rec) out.push({ text: rec, pasted: Boolean(input.recipient_pasted) });
          return out;
        })();
    if (replySegs.length === 0) return bad;
    const merged = mergeReminderPayReply(ask, replySegs, {
      addressBook: BOOK,
      knownAddresses: ownAccounts.list(),
      stubMode: useStubs,
    });
    if (!merged.ok) return { status: 400, body: { error: merged.error } };
    const attachments = attachmentsFor(vault.documents, merged.documents);
    if (!attachments) return notFound;
    return withAdmission(() => {
      stopQueues();
      delete job.reminderAsk;
      const reqId = startRequest(o, merged.segments, merged.documents, attachments, [], false, {
        timezone: job.timezone,
        skipAutoRedeem: true,
        reminderId: ask.reminder_id,
      });
      vault.reminders.markTriggered(ask.reminder_id, reqId);
      return { status: 200, body: { request_id: reqId } };
    }, { stateOk: () => Boolean(job.reminderAsk) });
  }

  if (path === '/api/reminders/cancel-pay') {
    const input = parse(ReminderSchemas.CancelPayBody, body);
    if (!input) return bad;
    const job = jobs.get(input.request_id);
    if (!job) return notFound;
    if (job.reminderAsk) {
      vault.reminders.revertTriggered(job.reminderAsk.reminder_id);
      delete job.reminderAsk;
      job.reminderCancelled = true;
    }
    if (lastJobId === input.request_id) lastJobId = null;
    return { status: 200, body: { ok: true } };
  }

  if (path === '/api/submit') {
    const input = parse(Submit, body);
    const text = input?.segments.map((s) => s.text).join('') ?? '';
    const hasDocs = (input?.documents?.length ?? 0) > 0;
    if (!input || (!text.trim() && !hasDocs) || text.length > MAX_TEXT) return bad;
    const prevJob = lastJobId ? jobs.get(lastJobId) : undefined;
    const o = orchestrator;
    if (!o) return conflict;

    // Helper: builds a reminder proposal or clarification turn after running full Sanitizer secret checks.
    const tryHandleReminder = (segs: Segment[], docIds: string[]): Reply | null => {
      const parsed = parseReminderSegments(segs, { timezone: input.timezone, hasAttachments: docIds.length > 0 });
      if (parsed.status === 'NONE') return null;
      const scanInput = parsed.status === 'PARSED' ? parsed.stripped_segments : segs;
      const analysis = analyzeReminderSegments(scanInput, {
        addressBook: BOOK,
        knownAddresses: ownAccounts.list(),
        documentIds: docIds,
        summaryHint: parsed.status === 'PARSED' ? parsed.summary_hint : undefined,
      });
      const jobId = randomUUID();
      if (analysis.blocked) {
        log.append({ request_id: jobId, event: 'request.received', data: {} });
        const blockedJob: Job = { o, logicalRequestId: jobId, eventOffset: 0, segments: [], documents: [], running: false, timezone: input.timezone, reminderBlocked: analysis.blocked };
        addJob(jobId, blockedJob);
        return { status: 200, body: { request_id: jobId } };
      }
      if (analysis.pending_hash_question) {
        return null; // Fall through to standard sanitizer [1a] hash-vs-key prompt for unrecognized 32-byte hex
      }
      if (parsed.status === 'CLARIFY') {
        const clarifyJob: Job = {
          o,
          logicalRequestId: jobId,
          eventOffset: 0,
          segments: segs,
          documents: docIds,
          running: false,
          timezone: input.timezone,
          reminderClarify: {
            kind: parsed.reason,
            question: parsed.question,
            segments: segs,
            documents: docIds,
            ...(parsed.ambiguous_options ? { ambiguous_options: parsed.ambiguous_options } : {}),
          },
        };
        addJob(jobId, clarifyJob);
        lastJobId = jobId;
        return { status: 200, body: { request_id: jobId } };
      }
      const docsMeta = docIds
        .map((id) => vault.documents.get(id))
        .filter((d): d is NonNullable<typeof d> => d !== null)
        .map((d) => ({ id: d.doc.id, label: d.doc.name }));
      const propJob: Job = {
        o,
        logicalRequestId: jobId,
        eventOffset: 0,
        segments: segs,
        documents: docIds,
        running: false,
        timezone: parsed.timezone,
        reminderProposal: {
          due_at: parsed.due_at,
          due_display: parsed.due_display,
          timezone: parsed.timezone,
          has_explicit_time: parsed.has_explicit_time,
          summary: analysis.summary,
          segments: analysis.segments,
          document_ids: analysis.document_ids,
          has_amount: analysis.has_amount,
          has_recipient: analysis.has_recipient,
          amount_display: analysis.amount_display,
          counterparty: analysis.counterparty,
          pasted_recipient: analysis.pasted_recipient,
          ...(parsed.pasted_input ? { pasted_input: true } : {}),
          typo_warning: analysis.typo_warning,
          documents_meta: docsMeta,
        },
      };
      addJob(jobId, propJob);
      lastJobId = jobId;
      log.append({
        request_id: jobId,
        event: 'reminder.proposed',
        data: { due_at: parsed.due_at, has_amount: analysis.has_amount, has_recipient: analysis.has_recipient, doc_count: docIds.length },
      });
      return { status: 200, body: { request_id: jobId } };
    };

    // 1. Continuation of an open due-reminder details question ("remind me to pay to Alice tomorrow" -> now paying -> user enters "0.05 ETH").
    if (prevJob?.reminderAsk) {
      const ask = prevJob.reminderAsk;
      if (/^\s*(?:cancel|never\s*mind|nvm|stop)\s*$/i.test(text) && input.segments.every((s) => !s.pasted)) {
        vault.reminders.revertTriggered(ask.reminder_id);
        delete prevJob.reminderAsk;
        prevJob.reminderCancelled = true;
        if (lastJobId === prevJob.logicalRequestId) lastJobId = null;
        return { status: 200, body: { request_id: prevJob.logicalRequestId } };
      }
      if (!shouldContinueClarification(text)) {
        // User started a brand new command (e.g. "send 0.05 ETH to Bob" or "remind me..."): revert Alice's triggered reminder cleanly and fall through.
        vault.reminders.revertTriggered(ask.reminder_id);
        delete prevJob.reminderAsk;
      } else {
        const merged = mergeReminderPayReply(ask, input.segments, {
          addressBook: BOOK,
          knownAddresses: ownAccounts.list(),
          stubMode: useStubs,
        });
        if (merged.ok) {
          const attachments = attachmentsFor(vault.documents, merged.documents);
          if (!attachments) return notFound;
          return withAdmission(() => {
            stopQueues();
            delete prevJob.reminderAsk;
            const reqId = startRequest(o, merged.segments, merged.documents, attachments, [], false, {
              timezone: input.timezone ?? prevJob.timezone,
              skipAutoRedeem: true,
              reminderId: ask.reminder_id,
            });
            vault.reminders.markTriggered(ask.reminder_id, reqId);
            return { status: 200, body: { request_id: reqId } };
          }, { stateOk: () => Boolean(prevJob.reminderAsk) });
        }
      }
    }

    // 2. Continuation of a reminder missing its schedule ("remind me to pay Alice" -> "tomorrow at 9am").
    if (prevJob?.reminderClarify && shouldContinueClarification(text)) {
      const docIds = input.documents?.length ? input.documents : prevJob.reminderClarify.documents;
      const attachments = attachmentsFor(vault.documents, docIds);
      if (!attachments) return notFound;
      const combinedSegs: Segment[] = [...prevJob.reminderClarify.segments, { text: ' ', pasted: false }, ...input.segments];
      const remReply = tryHandleReminder(combinedSegs, docIds);
      if (remReply) {
        delete prevJob.reminderClarify;
        return remReply;
      }
    }

    // 3. Explicit new reminder request ("remind me tomorrow at 5pm to pay 0.05 ETH to Alice").
    const freshDocIds = input.documents ?? [];
    if (freshDocIds.length && !attachmentsFor(vault.documents, freshDocIds)) return notFound;
    const directReminder = tryHandleReminder(input.segments, freshDocIds);
    if (directReminder) return directReminder;

    const openQuestion = prevJob?.submission?.flow.state === 'CLARIFYING' && !prevJob.hashQuestion && !prevJob.fxQuestion;
    const continueJob = openQuestion && shouldContinueClarification(text) ? prevJob : undefined;
    // "what is my USDC balance?": typed, nothing attached, not a reply to an open question. Read from the chain, not
    // answered by help (D-044). Anything still open stays open (startBalanceAnswer).
    const asked = !continueJob && freshDocIds.length === 0 && input.segments.every((s) => !s.pasted)
      ? balanceQuestion(text, Object.values(network.registryTokens).map((t) => t.symbol))
      : null;
    if (asked) return withAdmission(() => ({ status: 200, body: { request_id: startBalanceAnswer(o, text, asked) } }));
    const accountAsk = !continueJob && freshDocIds.length === 0 && input.segments.every((s) => !s.pasted) ? accountQuestion(text) : null;
    if (accountAsk) return withAdmission(() => ({ status: 200, body: { request_id: startAccountAnswer(o, text, accountAsk) } }));
    // "why?" while a question is open: answered by help, and the question stays open for the next reply.
    const keepPending = openQuestion && isAboutPending(text);
    const docIds = input.documents?.length ? input.documents : (continueJob?.documents ?? []);
    const attachments = attachmentsFor(vault.documents, docIds);
    if (!attachments) return notFound;
    // Queues are stopped and created inside the admitted step only: a refused message (busy, wrong chain, unreadable
    // settings) did not start anything, so the list the user is running keeps going.
    if (!continueJob) {
      // Several payments typed in one message, for an account that cannot batch (transfer-queue.ts), with no document:
      // a checklist first, so the user can uncheck any before the first starts. Each payment then runs through the whole
      // pipeline on its own; if any of the message was pasted, every step is marked pasted (never upgraded by the split).
      // Never from a document's text: a document is data, and its lines are not the user's commands (its payee and
      // amount go through the document stage and rules P1-P6 instead). A smart account sends the list as one batch.
      const fullText = input.segments.map((s) => s.text).join('');
      const anyPasted = input.segments.some((s) => s.pasted);
      const rawSteps = docIds.length === 0 && batchAccount === null ? splitTransfers(fullText) : null;
      const batchSteps: QueueStep[] | null = rawSteps ? rawSteps.map((s) => ({ ...s, pasted: anyPasted })) : null;

      if (batchSteps) {
        const jobId = randomUUID();
        const batchJob: Job = {
          o,
          logicalRequestId: jobId,
          eventOffset: 0,
          segments: input.segments,
          documents: docIds,
          running: false,
          ...(input.timezone ? { timezone: input.timezone } : {}),
          batchProposal: {
            source: 'chat',
            steps: batchSteps,
            ...(input.timezone ? { timezone: input.timezone } : {}),
          },
        };
        addJob(jobId, batchJob);
        lastJobId = jobId;
        return { status: 200, body: { request_id: jobId } };
      }
    }
    // A short typed reply to a clarifying question completes the earlier request rather than losing its context.
    const segments = continueJob && continueJob.segments.length ? [...continueJob.segments, { text: '\n', pasted: false }, ...input.segments] : input.segments;
    return withAdmission(
      () => {
        if (!continueJob && !keepPending) stopQueues();
        return {
          status: 200,
          body: {
            request_id: startRequest(o, segments, docIds, attachments, [], false, {
              ...(continueJob ? { continueJob } : keepPending ? { keepPending } : {}),
              ...(input.timezone ? { timezone: input.timezone } : {}),
            }),
          },
        };
      },
      // A reply still answers the same open question once admitted (not overtaken, not answered meanwhile).
      continueJob ? { stateOk: () => continueJob === (lastJobId ? jobs.get(lastJobId) : undefined) && continueJob.submission?.flow.state === 'CLARIFYING' && !continueJob.hashQuestion && !continueJob.fxQuestion } : {},
    );
  }

  if (path === '/api/confirm-batch') {
    const input = parse(ConfirmBatch, body);
    if (!input) return bad;
    const job = jobs.get(input.request_id);
    if (!job) return notFound;
    const proposal = job.batchProposal;
    const o = orchestrator;
    if (busy || !o || !proposal) return conflict;
    if (!input.confirm) {
      delete job.batchProposal;
      job.batchCancelled = true;
      return { status: 200, body: { request_id: null } };
    }
    const rawIndices =
      input.selected_indices ?? proposal.steps.map((_, i) => i);
    const chosenIndices = [...new Set(rawIndices)]
      .filter((i) => i >= 0 && i < proposal.steps.length)
      .sort((a, b) => a - b);
    const selectedSteps = chosenIndices.map((i) => proposal.steps[i]!);
    if (selectedSteps.length === 0) {
      delete job.batchProposal;
      job.batchCancelled = true;
      return { status: 200, body: { request_id: null } };
    }
    return withAdmission(
      () => {
        stopQueues();
        delete job.batchProposal;
        if (selectedSteps.length === 1) {
          const single = selectedSteps[0]!;
          return {
            status: 200,
            body: {
              request_id: startRequest(
                o,
                [{ text: single.text, pasted: Boolean(single.pasted) }],
                [],
                [],
                [],
                false,
                { ...(proposal.timezone ? { timezone: proposal.timezone } : {}) },
              ),
            },
          };
        }
        const q: TransferQueue = { id: randomUUID(), steps: selectedSteps, current: 0, stopped: false };
        queues.set(q.id, q);
        return {
          status: 200,
          body: {
            request_id: startRequest(
              o,
              [{ text: selectedSteps[0]!.text, pasted: Boolean(selectedSteps[0]!.pasted) }],
              [],
              [],
              [],
              false,
              { queue: { q, index: 0 }, ...(proposal.timezone ? { timezone: proposal.timezone } : {}) },
            ),
          },
        };
      },
      { stateOk: () => job.batchProposal === proposal },
    );
  }

  // The next payment of a typed list, once this one was sent and checked on chain (K6). Only from the step running now,
  // and only once: a reload, a second tab or a replayed call cannot start a payment twice or skip one.
  if (path === '/api/queue-next') {
    const input = parse(ById, body);
    if (!input) return bad;
    const job = jobs.get(input.request_id);
    if (!job) return notFound;
    const o = orchestrator;
    const at = job.queue;
    if (!o || !at) return conflict;
    const stepIsCurrent = () =>
      !at.q.stopped && queues.has(at.q.id) && at.q.current === at.index && !job.running && job.submission?.flow.state === 'POST_VERIFIED';
    if (!stepIsCurrent()) return conflict;
    const index = at.index + 1;
    const step = at.q.steps[index];
    if (!step) {
      queues.delete(at.q.id);
      return conflict;
    }
    // The queue moves on only once admitted: a refused "next" (busy, wrong chain) can be sent again. Checked again in
    // the same tick, so a second "next" sees `current` moved (and `busy` set) and is refused.
    return withAdmission(
      () => {
        at.q.current = index;
        if (index === at.q.steps.length - 1) queues.delete(at.q.id);
        return {
          status: 200,
          body: { request_id: startRequest(o, [{ text: step.text, pasted: Boolean(step.pasted) }], [], [], [], false, { queue: { q: at.q, index } }) },
        };
      },
      { stateOk: stepIsCurrent },
    );
  }

  if (path === '/api/answer-hash') {
    const input = parse(AnswerHash, body);
    if (!input) return bad;
    const job = jobs.get(input.request_id);
    if (!job) return notFound;
    const q = job.hashQuestion;
    const o = orchestrator;
    if (busy || !o || !q) return conflict;
    // "No": the value is treated as a private key. Nothing runs, and the message holding it is forgotten now.
    if (!input.is_tx_hash) {
      delete job.hashQuestion;
      return { status: 200, body: { request_id: null } };
    }
    const attachments = attachmentsFor(vault.documents, q.documents);
    if (!attachments) return notFound;
    // "Yes": the question stays until the re-run is admitted (startRequest drops it), so a refused answer can be sent again.
    return withAdmission(
      () => ({ status: 200, body: { request_id: startRequest(o, q.segments, q.documents, attachments, q.refs, false, { continueJob: job }) } }),
      { stateOk: () => job.hashQuestion === q },
    );
  }

  if (path === '/api/answer-fx') {
    const input = parse(AnswerFx, body);
    if (!input) return bad;
    const job = jobs.get(input.request_id);
    if (!job) return notFound;
    const q = job.fxQuestion;
    const o = orchestrator;
    if (busy || !o || !q || job.submission?.flow.state !== 'CLARIFYING') return conflict;
    if (!input.confirm) {
      delete job.fxQuestion;
      return { status: 200, body: { request_id: null } };
    }
    const attachments = attachmentsFor(vault.documents, q.documents);
    if (!attachments) return notFound;
    // Kept until the re-run is admitted (startRequest drops it), so a refused confirmation can be sent again.
    return withAdmission(
      () => ({ status: 200, body: { request_id: startRequest(o, q.segments, q.documents, attachments, [], true, { continueJob: job }) } }),
      { stateOk: () => job.fxQuestion === q && job.submission?.flow.state === 'CLARIFYING' },
    );
  }

  // "Initiate payment" on a yes to "can you send…?" (BUGS #110): the same words again as a fresh request through the whole
  // pipeline (resolver, policy, build, verifier), read as the command the button gave. It ends on the confirmation screen:
  // never signed automatically (pipeline: `initiated` turns R9's automatic signing off). Once per answer.
  if (path === '/api/initiate') {
    const input = parse(ById, body);
    if (!input) return bad;
    const job = jobs.get(input.request_id);
    if (!job) return notFound;
    const o = orchestrator;
    const open = () => job.readiness?.ready === true && !job.initiated && job.submission?.flow.state === 'CLARIFYING';
    if (!o || !open()) return conflict;
    const attachments = attachmentsFor(vault.documents, job.documents);
    if (!attachments) return notFound;
    return withAdmission(() => {
      stopQueues();
      job.initiated = true;
      const id = startRequest(o, job.segments, job.documents, attachments, [], false, { initiated: true, skipAutoRedeem: true, ...(job.timezone ? { timezone: job.timezone } : {}) });
      return { status: 200, body: { request_id: id } };
    }, { stateOk: open });
  }

  if (path === '/api/answer-clarification') {
    const input = parse(AnswerClarification, body);
    if (!input) return bad;
    const job = jobs.get(input.request_id);
    if (!job) return notFound;
    const o = orchestrator;
    if (!o || job.submission?.flow.state !== 'CLARIFYING') return conflict;
    const attachments = attachmentsFor(vault.documents, job.documents);
    if (!attachments) return notFound;
    return withAdmission(
      () => ({
        status: 200,
        body: {
          request_id: startRequest(o, job.segments, job.documents, attachments, [], false, {
            clarifications: [{ slot: input.slot, candidate_id: input.candidate_id }],
            continueJob: job,
          }),
        },
      }),
      { stateOk: () => job.submission?.flow.state === 'CLARIFYING' },
    );
  }

  if (path === '/api/cancel-clarification') {
    const input = parse(CancelClarification, body);
    if (!input) return bad;
    const job = jobs.get(input.request_id);
    if (!job) return notFound;
    if (job.reminderId) vault.reminders.revertTriggered(job.reminderId);
    if (job.reminderClarify) {
      delete job.reminderClarify;
      job.reminderCancelled = true;
    }
    if (lastJobId === input.request_id) lastJobId = null;
    return { status: 200, body: { ok: true } };
  }

  if (path === '/api/poll') {
    const input = parse(Poll, body);
    if (!input) return bad;
    const job = jobs.get(input.request_id);
    if (!job) return notFound;
    const events = eventsFor(input.request_id, input.after);
    // A full page means more are stored: report running so the page polls again straight away.
    return { status: 200, body: { events, running: job.running || events.length === POLL_PAGE, stoppable: Boolean(job.running && job.stoppable), error: job.error ?? null, error_detail: job.errorDetail ?? null, view: view(job) } };
  }

  // A request the model only prepared stops at VERIFIED; the user asks to sign it, so it is rebuilt and re-verified.
  if (path === '/api/resume') {
    const input = parse(ById, body);
    if (!input) return bad;
    const job = jobs.get(input.request_id);
    if (!job) return notFound;
    const s = job.submission;
    const o = job.o;
    return withAdmission(() => {
      runInBackground(job, input.request_id, 'resume', () => o.resume(s!));
      return { status: 200, body: { ok: true } };
    }, { stateOk: () => Boolean(s && s.flow.state === 'VERIFIED') });
  }

  // A request that failed or was blocked by a check runs again as a new request, through every check (Orchestrator.retry).
  if (path === '/api/retry') {
    const input = parse(ById, body);
    if (!input) return bad;
    const job = jobs.get(input.request_id);
    if (!job) return notFound;
    const why = retryBlock(job);
    if (why) return { status: 409, body: { error: why } };
    return withAdmission(() => ({ status: 200, body: { request_id: startRetry(job) } }), { stateOk: () => retryBlock(job) === null });
  }

  // Strict wallet route: the page asks MetaMask for this random address's balance, then `/api/wallet-route` says
  // whether that read reached the gateway from the extension (wallet-route.ts).
  if (path === '/api/wallet-probe') {
    if (wallet !== 'metamask') return bad;
    return { status: 200, body: { address: walletRoute.start() } };
  }
  if (path === '/api/wallet-route') {
    return { status: 200, body: { on_gateway: wallet !== 'metamask' || walletRoute.onGateway() } };
  }

  if (path === '/api/confirm' || path === '/api/reject') {
    const confirm = path === '/api/confirm' ? parse(Confirm, body) : null;
    const input = confirm ?? (path === '/api/reject' ? parse(ById, body) : null);
    if (!input) return bad;
    // GATEWAY_ONLY: MetaMask broadcasts through whatever RPC it uses, so nothing is handed to it to sign unless a fresh
    // probe showed that RPC is this gateway. The default (WALLET_DEFAULT) never waits here.
    if (confirm && wallet === 'metamask' && userSettings.walletRoute() === 'GATEWAY_ONLY' && !walletRoute.onGateway()) {
      return { status: 428, body: { error: 'WALLET_NOT_ON_GATEWAY' } };
    }
    const gas: GasMode = confirm?.gas ?? 'medium';
    const job = jobs.get(input.request_id);
    if (!job) return notFound;
    const s = job.submission;
    const o = job.o;
    if (confirm && s?.pending && s.flow.state === 'AWAITING_CONFIRM') {
      // The same ask-twice rules the Sign screen shows (firedPreferences), so the page and this check never disagree.
      const askTwice = s.verdict ? firedPreferences(s.verdict).some((p) => p.effect === 'CONFIRM_TWICE') : false;
      const refused = confirmGate(s.pending, confirm, { askTwice });
      if (refused) return { status: refused.status, body: { error: refused.error } };
    }
    if (path === '/api/reject') {
      if (busy || !s || s.flow.state !== 'AWAITING_CONFIRM') return conflict;
      proposalSink?.reject(input.request_id);
      s.flow.deny('USER_REJECTED');
      job.submission = { ...s, state: s.flow.state };
      if (job.reminderId) vault.reminders.revertTriggered(job.reminderId);
      // Rejecting one payment of a list stops the rest: none of them starts without the user asking again.
      if (job.queue) {
        job.queue.q.stopped = true;
        queues.delete(job.queue.q.id);
      }
      return { status: 200, body: { ok: true } };
    }
    return withAdmission(() => {
      if (wallet === 'metamask') {
        job.wallet = new BrowserWallet();
        if (s) job.walletApproved = { submission: s };
      }
      // MetaMask gets the speed from the page (app/gas.ts); the Anvil test signer reads it from eth_gasPrice.
      const rawFeeCap = s?.pending?.render_model.max_fee_cap_wei;
      const feeCapWei = rawFeeCap !== undefined ? BigInt(rawFeeCap) : undefined;
      const baseSigner: SignerAdapter = job.wallet ?? new AnvilTestSigner(withGasPrice(rpc, gas, feeCapWei));
      // Record the approved calls in BroadcastGate only when signing is actually reached (after o.confirm's
      // POLICY_CHANGED, FX slippage, and sendToWallet digest checks pass), so a denied confirm leaves no stale approval.
      const signer: SignerAdapter = confirm ? withBroadcastApproval(baseSigner, broadcastGate, feeCapWei) : baseSigner;
      // Nothing awaited before runInBackground: `busy` is set in the same tick the gate admitted this confirm.
      runInBackground(job, job.logicalRequestId, 'confirm', async () => {
        const isAgentProposal = Boolean(await proposalSink?.status(input.request_id));
        // Anything mined before this block cannot be the transaction this approval sends. Read inside the background
        // step, so `busy` is already set and a second click cannot slip in while it is fetched.
        if (job.wallet) job.minBlock = await client.getBlockNumber();
        const agent = isAgentProposal && proposalSink ? await proposalSink.confirm(input.request_id, signer) : undefined;
        if (isAgentProposal && !agent) throw new Error('Agent proposal is no longer awaiting confirmation.');
        const done = agent ? (agent as Submission) : await o.confirm(s!, signer, { words_ack: confirm?.words_ack === true });
        const sender = account;
        if (sender) {
          // A batch is one entry per action, so each transfer counts toward today's limit for its own token.
          const entries = await entriesFor(s!, done, { chain_id: network.chainId, account: sender, receipt }).catch(() => []);
          for (const entry of entries) vault.history.record(entry);
        }
        settleReminder(job.reminderId, done);
        return done;
      });
      return { status: 200, body: { ok: true } };
    }, { stateOk: () => Boolean(s && s.flow.state === 'AWAITING_CONFIRM') });
  }

  if (path === '/api/signed') {
    const input = parse(Signed, body);
    if (!input) return bad;
    const job = jobs.get(input.request_id);
    const pending = job?.wallet?.pending;
    const { outcome } = input;
    // MetaMask answered after the app stopped waiting (WALLET_TIMEOUT_MS, "stop waiting", a reload). The request already
    // failed, but MetaMask did send it, so it is recorded as UNVERIFIED (K6 never ran on it) and counts toward today's
    // limit; before this, the 409 below dropped it and the daily limit undercounted. Once per request, never a replay.
    const approved = job?.walletApproved;
    if (job && !pending && approved && !approved.late && job.minBlock !== undefined && outcome.status === 'SUBMITTED'
      && job.submission?.flow.state === 'FAILED' && !reported.has(outcome.tx_hash.toLowerCase())) {
      reported.set(outcome.tx_hash.toLowerCase(), job.minBlock);
      approved.late = true;
      const tx_hash = outcome.tx_hash as Hex;
      log.append({ request_id: job.logicalRequestId, event: 'signed.late', data: { tx_hash, kind: outcome.kind } });
      if (account) {
        const entries = await entriesFor(approved.submission, { ...approved.submission, tx_hash }, { chain_id: network.chainId, account, receipt }).catch(() => []);
        for (const entry of entries) vault.history.record(entry);
      }
      if (job.reminderId) vault.reminders.markPaid(job.reminderId, tx_hash);
      return { status: 200, body: { ok: true, late: true } };
    }
    if (!job || !pending || job.minBlock === undefined) return conflict;
    if (outcome.status === 'SUBMITTED') {
      const key = outcome.tx_hash.toLowerCase();
      // A hash already reported for another request is a replay: refuse it, and let the wallet step fail.
      if (reported.has(key)) {
        pending.settle(new SignerError('WALLET_ERROR'));
        return conflict;
      }
      reported.set(key, job.minBlock);
    }
    pending.settle(
      outcome.status === 'ERROR'
        ? new SignerError(outcome.code)
        : outcome.status === 'REJECTED'
          ? outcome
          : outcome.status === 'SIGNED'
            ? { ...outcome, signature: outcome.signature as Hex }
            : outcome.status === 'GRANTED'
              ? { ...outcome, context: outcome.context as Hex, delegation_manager: outcome.delegation_manager as Hex }
              : { ...outcome, tx_hash: outcome.tx_hash as Hex },
    );
    return { status: 200, body: { ok: true } };
  }

  // Stop (the square button, or Esc) while a chat request is still being worked out, e.g. after spotting a typo in the
  // amount. The step cannot be cut off part-way: it finishes in the background and what it returns is dropped. The lock
  // is freed now, so the corrected request starts at once.
  // ponytail: the model call is not aborted, so the next request waits for it at the model; pass an AbortSignal through
  // the planner if that wait matters.
  if (path === '/api/stop') {
    const input = parse(ById, body);
    if (!input) return bad;
    const job = jobs.get(input.request_id);
    if (!job) return notFound;
    if (!stopJob(job)) return conflict;
    busy = false;
    if (job.reminderId) vault.reminders.revertTriggered(job.reminderId);
    if (job.queue) {
      job.queue.q.stopped = true;
      queues.delete(job.queue.q.id);
    }
    log.append({ request_id: job.logicalRequestId, event: 'request.stopped', data: {} });
    return { status: 200, body: { ok: true } };
  }

  // Continue after Stop: the same message runs again from the start, through every check, as a new request.
  if (path === '/api/continue') {
    const input = parse(ById, body);
    if (!input) return bad;
    const job = jobs.get(input.request_id);
    if (!job) return notFound;
    if (!continuable(job) || job.o !== orchestrator) return conflict;
    return withAdmission(() => {
      job.continued = true;
      return { status: 200, body: { request_id: job.restart!() } };
    }, { stateOk: () => continuable(job) });
  }

  // The page that asked MetaMask was reloaded: its promise, the only thing that could report back here, is gone, so
  // the request would hold `busy` until WALLET_TIMEOUT_MS. The user ends it; settling it is what the timeout would do.
  if (path === '/api/stop-waiting') {
    const input = parse(ById, body);
    if (!input) return bad;
    const job = jobs.get(input.request_id);
    const pending = job?.wallet?.pending;
    if (!pending) return conflict;
    if (job?.reminderId) vault.reminders.revertTriggered(job.reminderId);
    pending.settle(new SignerError('WALLET_ERROR'));
    return { status: 200, body: { ok: true } };
  }

  return notFound;
}

const chainId = await client.getChainId().catch(() => null);
// Tor chosen in Settings but not reachable: every outside request fails closed, so no node answers. Exiting here would
// also shut the UI where Tor is turned off, so stay up instead. Requests answer wrong_chain until a node answers;
// onConfiguredChain retries the nodes, and saving Settings starts Tor or turns it off.
const torBlocksStart = chainId === null && network.chainId !== 31337 && initialTorEnabled;
if (torBlocksStart) {
  const proxy = initialSettings?.tor_proxy ?? 'socks5h://127.0.0.1:9050';
  console.warn(
    `[ui-server] Tor is selected in Settings, but no Sepolia node answered through ${proxy}. Every outside request fails ` +
      'closed until Tor listens there: start Tor (README, Optional tools), or choose Directly in Settings -> How ' +
      'transactions are sent. The UI stays available.',
  );
}
if (chainId !== network.chainId && !torBlocksStart) {
  const why = backendManager?.getStatus().lastSwitchReason;
  const hint = network.chainId === 31337
    ? '; start one with: anvil --hardfork prague'
    : ownNodeUrl
      ? `; check that your node (SEPOLIA_RPC_URL) is running, on Sepolia and synced${why ? ` (${why})` : ''}`
      : `; no public Sepolia node answered${why ? ` (${why})` : ''}. To use your own node, set SEPOLIA_RPC_URL`;
  console.error(chainId === null ? `no node answering at ${network.rpcUrl}${hint}` : `node at ${network.rpcUrl} reports chain ${chainId}, expected ${network.chainId}`);
  if (gateway) await gateway.stop().catch(() => {});
  sessionSigner?.close();
  vault.close();
  log.close();
  process.exit(1);
}

// Anvil forgets its chain when it restarts. If the newest recorded Anvil transaction is unknown to this node, the
// recorded ones belong to an earlier chain: drop them, so the history and today's total match this chain.
if (network.chainId === 31337 && account) {
  const newest = vault.history.list(network.chainId, account, 1)[0];
  if (newest && !(await client.getTransaction({ hash: newest.tx_hash as Hex }).catch(() => null))) {
    console.log(`[ui-server] Anvil was restarted: cleared ${vault.history.clearChain(network.chainId)} old Anvil history entries`);
    // A reminder's paid tx hash and saved recipient belonged to that chain too.
    vault.reminders.clearChain(network.chainId);
  }
}
console.log(`[ui-server] vault: ${VAULT}`);

// Under the supervisor the token survives a network switch, so the open page keeps working.
const supervisorToken = process.env.ACL_LAUNCH_TOKEN;
const token = SUPERVISED && supervisorToken && /^[0-9a-f]{64}$/.test(supervisorToken) ? supervisorToken : newLaunchToken();
const apiListener = await withPortFailsafe(API_PORT, 'UI API', () =>
  startApiServer({ port: API_PORT, token, uiOrigin: UI_ORIGIN, handler, maxBodyBytes: uploadBodyLimit }),
);

const bridgeSink: ProposalSink = {
  async submit(proposal: PendingProposal) {
    const sink = proposalSink;
    if (!sink) throw new Error('WALLET_NOT_CONNECTED');
    // The agent's proposal runs the same pipeline as a typed request, so it holds the same lock for as long: `busy` is
    // set in the tick it is admitted and cleared when the proposal is prepared or fails. A UI request meanwhile gets 409.
    const refused = await withAdmission(() => {
      busy = true;
      return null;
    });
    if (refused) {
      const code = refused === conflict ? 'BUSY' : refused === wrongChain ? 'WRONG_CHAIN' : String((refused.body as { error?: string }).error ?? 'ADMISSION_REFUSED').toUpperCase();
      throw new Error(code);
    }
    let res: Awaited<ReturnType<typeof sink.submit>>;
    try {
      res = await sink.submit(proposal);
    } finally {
      busy = false;
    }
    // A proposal the user's checks stopped is held (orchestrator-sink.ts): the agent is told nothing, the user sees it.
    const queued = [...sink.pending(), ...sink.stopped()].find((p) => p.proposal.request_id === res.request_id);
    if (queued && orchestrator) {
      addJob(res.request_id, {
        o: orchestrator,
        logicalRequestId: res.request_id,
        eventOffset: 0,
        segments: [],
        documents: [],
        submission: queued.submission as Submission,
        running: false,
      });
    }
    return res;
  },
  async status(requestId: string) {
    if (!proposalSink) return null;
    return proposalSink.status(requestId);
  },
  // Read-only: the agent's explain_tx. Decoded by the verifier's code from this server's own node; no model, no wallet.
  async explain(txHash: string, chainId: number) {
    if (chainId !== network.chainId) return { status: 'WRONG_CHAIN' as const, chain_id: network.chainId };
    const tx = await client.getTransaction({ hash: txHash as Hex }).catch(() => null);
    if (!tx) return { status: 'NOT_FOUND' as const, chain_id: chainId };
    const isContractCreation = tx.to === null;
    const payload = UnsignedPayload.parse({
      kind: 'TX',
      chain_id: chainId,
      from: getAddress(tx.from),
      calls: [{ to: tx.to ? getAddress(tx.to) : '0x0000000000000000000000000000000000000000', value: tx.value.toString(), data: tx.input }],
    });
    const knownContracts = Object.values(network.registryTokens).map((t) => getAddress(t.address));
    const fields = decodeActionFields(payload).map((f) => ({
      name: f.key,
      value: isContractCreation && (f.key === 'action' || f.key === 'recipient') ? 'CONTRACT_CREATION' : f.display,
    }));
    const risk_flags = computeRiskFlags(payload, { configuredChainId: network.chainId, knownContracts });
    log.append({
      request_id: randomUUID(),
      event: 'mcp.explain_tx',
      data: { tx_hash: txHash, chain_id: chainId, is_contract_creation: isContractCreation, risk_flags },
    });
    return {
      status: 'OK' as const,
      chain_id: chainId,
      from: getAddress(tx.from),
      ...(tx.to ? { to: getAddress(tx.to) } : { to: 'CONTRACT_CREATION' }),
      value_wei: tx.value.toString(),
      fields,
      risk_flags,
    };
  },
};

let proposalBridge: ProposalBridgeServer | null = null;
try {
  proposalBridge = await withPortFailsafe(MCP_BRIDGE_PORT, 'MCP proposal bridge', () =>
    startProposalBridgeServer({ sink: bridgeSink, port: MCP_BRIDGE_PORT, ...(MCP_BRIDGE_TOKEN ? { token: MCP_BRIDGE_TOKEN } : {}) }),
  );
  console.log(`[ui-server] MCP proposal bridge on ${proposalBridge.url} (ACL_GATEWAY_SINK_URL=${proposalBridge.url} ACL_GATEWAY_SINK_TOKEN=${proposalBridge.token})`);
} catch (err: any) {
  console.warn(`[ui-server] Could not start MCP proposal bridge on port ${MCP_BRIDGE_PORT}:`, err.message);
}

console.log(`[ui-server] ${network.name} (chain ${network.chainId}) via ${network.rpcUrl}, wallet ${wallet}, components ${useStubs ? 'spine-only (--stub)' : 'all real'}${BOOK.length ? `, contacts: ${BOOK.map((c) => c.label).join(', ')}` : ''}`);
{
  const castPath = castBinary();
  const castCheck = spawnSync(castPath, ['--version'], { encoding: 'utf8', timeout: 3000 });
  if (castCheck.error || castCheck.status !== 0) {
    console.warn(`[ui-server] WARNING: Foundry 'cast' not found at "${castPath}". K1 decodes ERC-20 calldata a second time with the in-process ethers decoder instead (an implementation independent of the viem builder, but in the same process). Install Foundry or set ACL_CAST_PATH for the out-of-process cast decoder.`);
  }
}
console.log(`[ui-server] settings: ${userSettings.describe()}`);
console.log(`[ui-server] API on 127.0.0.1:${API_PORT}. Open the UI at:\n\n  ${UI_ORIGIN}/#token=${token}\n`);
if (devUiOn()) console.log(`[ui-server] developer trace page (ACL_DEV_UI=1):

  ${UI_ORIGIN}/dev.html#token=${token}
`);

const cleanup = async () => {
  if (proposalBridge) await proposalBridge.close();
  await apiListener.close();
  if (gateway) {
    await gateway.stop();
    gateway = null;
    backendManager = null;
  }
  sessionSigner?.close();
  vault.close();
  log.close();
};
process.once('SIGINT', async () => { await cleanup(); process.exit(0); });
process.once('SIGTERM', async () => { await cleanup(); process.exit(0); });
