/** Client for the local API in src/server.ts. Every call is a POST with the launch token (local-surface.ts). */
import type { GasMode } from './gas.ts';
import type { FiredPreference } from './preferences.ts';
import type { BalanceAnswerView } from './balance-answer.ts';

/** /api/fee: the network fee for a request waiting for approval, in wei. */
export interface FeeQuote {
  gas_units: string;
  likely_wei: string;
  max_wei: string;
  /** True on non-local tiers: static upper bound shown before Confirm so eth_estimateGas is not leaked pre-approval. */
  is_upper_bound?: boolean;
}

/** /api/balance. Amounts are base-unit strings; a token amount is null when it could not be read. */
export interface WalletStatus {
  wei: string | null;
  tokens: Array<{ symbol: string; decimals: number; amount: string | null }>;
  /** Today's sends against each daily limit in the user's settings. */
  today: Array<{ token: string; symbol: string; decimals: number; spent: string; daily: string }>;
}

/** /api/allowances. Connected account's active token allowances for known spenders. */
export interface AllowanceItem {
  token: string;
  tokenAddress: string;
  spender: string;
  spenderAddress: string;
  allowance: string;
}

/** What the header's layer menu can pick (RpcBackendManager.selectLayer). */
export type EgressLayer = 'tier1' | 'tier2' | 'tier2-proofs';

export interface Session {
  network: string;
  server_id?: string;
  chain_id: number;
  explorer_url: string | null;
  /** Gateway RPC endpoint for MetaMask (http://127.0.0.1:8545). */
  rpc_url?: string;
  /** Active backend tier (1: Helios, 2: Public Sepolia, 3: Local Anvil). */
  rpc_tier?: number | null;
  rpc_trust?: string | null;
  /** PUBLIC_RPC, HELIOS, USER_NODE (your own node from SEPOLIA_RPC_URL), LOCAL_MODE. */
  rpc_mode?: string | null;
  /** Settings: MetaMask's own provider (default) or only through this computer's gateway (signing waits for a check). */
  wallet_route?: 'WALLET_DEFAULT' | 'GATEWAY_ONLY';
  /** Settings, Privacy: OFF (default) keeps no typed text, in the audit log or in this browser's saved conversation. */
  transcripts?: 'OFF' | 'ON';
  /** Tor SOCKS5 status ('off' | 'connected' | 'unreachable'). */
  tor_status?: 'off' | 'connected' | 'unreachable';
  /** True when multi-provider role split is active for non-local RPCs. */
  role_split_active?: boolean;
  /** Tier 2 balance and nonce reads are answered from proofs checked against a block two providers agree on. */
  account_proofs?: boolean;
  /** Sepolia signs in MetaMask; Anvil uses its built-in test account unless the server was started with --metamask. */
  wallet: 'metamask' | 'anvil-test';
  /** The sending account. Null until MetaMask is connected. */
  from: string | null;
  components: Record<string, 'stub' | 'real'>;
  /** True when started by scripts/app.ts, which can restart the server on the other network. */
  can_switch?: boolean;
  /** The model behind the planner and reader; null when stubbed or not configured. */
  model: { provider: string; name: string | null; remote: boolean } | null;
  /** Due payment reminders count for the connected account/chain. */
  due_reminders_count?: number;
}

export interface TraceEvent {
  seq: number;
  event: string;
  ts: string;
  stub: boolean;
  data: Record<string, unknown>;
}

export interface RenderField {
  key: string;
  canonical: string;
  display: string;
  source: { kind: string; contact_label?: string };
  untrusted: boolean;
}

export interface SignRequest {
  payload: { kind: 'TX' | 'BATCH' | 'TYPED_DATA'; chain_id: number; from: string; calls: Array<{ to: string; value: string; data: string }> };
  approval_digest: string;
  /** The fee cap bound into the approval (RenderModel `max_fee_cap_wei`, wei per gas): the page refuses a higher fee. */
  max_fee_cap_wei?: string;
}

export interface ExplanationView {
  status: 'EXPLAINED' | 'NOT_FOUND' | 'UNSUPPORTED' | 'HELP';
  facts_panel?: string;
  rendered_narrative?: string;
  fallback_narrative?: string;
  llm_prose_accepted?: boolean;
  summary_dropped?: boolean;
  rejection_reasons?: string[];
  risk_flags?: string[];
  note?: string;
  /** HELP: the checked answer, or null when it was dropped and only the texts below are shown. */
  answer?: string | null;
  dropped?: boolean;
  sections?: Array<{ id: string; title: string; text: string }>;
  errors?: Array<{ code: string; text: string }>;
}

/**
 * The user's words corrected themselves, asked to explain / simulate / estimate, or hedged (BUGS #41). The digest binds
 * it; the screen shows a notice and a "Yes, send it" box, and the server refuses a Sign without that box.
 */
export interface WordsCheckView {
  kind: 'CORRECTION' | 'EXPLAIN' | 'HEDGE';
  /** The words that fired ("maybe", "actually", "dry run"), from fixed patterns; may be empty. */
  words: string;
}

export interface View {
  state: string;
  blocked: { kind: string; count: number } | null;
  intent: { mode: string; action: string; clarification_question: string | null } | null;
  /** Set when the model proposed EXECUTE and code prepared the request instead: fixed text saying why (request-shape.ts). */
  prepared_because: string | null;
  /** R15/R17 blocked: which saved contact or known site this resembles, as fixed sentences (src/lookalike-notes.ts). */
  lookalike: string[];
  /** Why a CLARIFYING request is ambiguous or conflicting (src/clarification-details.ts). */
  clarification_details?: string[];
  /** `preferences`: the user's own preferences that fired (R18), with the sentence each came from. */
  verdict: { status: string; reason: string; warnings: string[]; rule_ids: string[]; clarification_question: string | null; preferences: FiredPreference[] } | null;
  pending: {
    render_model: { fields: RenderField[]; warnings: string[]; assertions_plain: string[]; public_disclosure: string[]; confirmation: 'NORMAL' | 'TAINT_EXPLICIT'; words_check?: WordsCheckView };
    digest: string;
  } | null;
  explanation: ExplanationView | null;
  /** Set while the server waits for MetaMask: exactly the payload to send. */
  sign_request: SignRequest | null;
  tx_hash: string | null;
  post_verified: boolean | null;
  /** Signed by the session key inside the live permission (R9), with no wallet prompt. */
  automatic?: boolean;
  permission_action?: 'GRANT_PERMISSION' | 'REVOKE_PERMISSION' | null;
  /** The sanitiser asked whether a 32-byte value is a transaction hash: answer with answerHash, not a new message. */
  hash_question: boolean;
  /** The sanitiser redacted part of this message; the browser does not save its text (saved-turns.ts). */
  redacted?: boolean;
  /** This message completed a secret begun in earlier turns; their text is not saved either. */
  cross_turn_secret?: boolean;
  /** Pending FX conversion confirmation, answered only via the trusted UI button (answerFx). */
  fx_question: string | null;
  /** The yes-or-no answer to "can you send…?" (BUGS #110). A yes offers "Initiate payment" (initiate) until pressed. */
  readiness?: { ready: boolean; answer: string; initiated: boolean } | null;
  pending_clarification: {
    slot: 'recipient' | 'amount' | 'asset' | 'spender' | 'chain' | 'limit' | 'period' | 'expiry';
    role: string;
    options: Array<{ candidate_id: string; label: string; kind: string; context?: string }>;
  } | null;
  /** One payment of a typed list the server runs one after another (src/transfer-queue.ts). */
  queue?: QueueView | null;
  /** It failed or was blocked by a check and may run again (/api/retry applies the same rule). */
  retryable?: boolean;
  /** The request this one retries. */
  retry_of?: string | null;
  /** Retry was pressed on this request: the retry is a turn of its own. */
  retried?: boolean;
  /** Pre-save confirmation card when creating a payment reminder from chat. */
  reminder_proposal?: ReminderProposalView | null;
  /** Clarifying question for a missing/ambiguous reminder schedule. */
  reminder_clarification?: ReminderClarificationView | null;
  /** Open-amount / open-recipient question when paying an incomplete due reminder. */
  reminder_pay_question?: ReminderPayQuestionView | null;
  reminder_saved?: { reminder_id: string; summary: string; due_display: string } | null;
  reminder_cancelled?: boolean;
  /** A typed balance question, answered from a chain read (D-044). */
  balance_answer?: BalanceAnswerView | null;
  /** The user stopped this request while it was being worked out; `continuable`: Continue can run it again. */
  stopped?: { continuable: boolean } | null;
  /** Offered when a normal send mentions a future time (DEFERRED). */
  defer_reminder?: { due_at: string; due_display: string } | null;
  /** Pending multi-recipient batch awaiting checklist confirmation. */
  batch_proposal?: BatchProposalView | null;
  batch_cancelled?: boolean;
}

export interface BatchProposalView {
  source: 'chat';
  steps: Array<{
    index: number;
    text: string;
    amount: string;
    token: string | null;
    recipient: string;
  }>;
}

export type ReminderStatus = 'PENDING' | 'SNOOZED' | 'TRIGGERED' | 'PAID' | 'DISMISSED';

export interface ReminderSegment {
  text: string;
  pasted: boolean;
}

export interface ReminderCounterpartySnapshot {
  kind: 'CONTACT' | 'ADDRESS' | 'ENS';
  contact_id?: string;
  label: string;
  address?: string;
  pasted?: boolean;
}

export interface ReminderItem {
  reminder_id: string;
  chain_id: number;
  account: string;
  status: ReminderStatus;
  due_at: string;
  timezone: string;
  due_display: string;
  summary: string;
  segments: ReminderSegment[];
  document_ids: string[];
  has_amount: boolean;
  has_recipient: boolean;
  counterparty: ReminderCounterpartySnapshot | null;
  triggered_request_id: string | null;
  paid_tx_hash: string | null;
  created_at: string;
  updated_at: string;
  is_due: boolean;
  contact_warning: string | null;
}

export interface RemindersResponse {
  chain_id: number;
  account: string | null;
  due_count: number;
  reminders: ReminderItem[];
}

export interface ReminderProposalView {
  due_at: string;
  due_display: string;
  timezone: string;
  has_explicit_time: boolean;
  summary: string;
  segments: ReminderSegment[];
  document_ids: string[];
  has_amount: boolean;
  has_recipient: boolean;
  amount_display: string | null;
  counterparty: ReminderCounterpartySnapshot | null;
  pasted_recipient: boolean;
  pasted_input?: boolean;
  typo_warning: string | null;
  documents_meta: Array<{ id: string; label: string }>;
}

export interface ReminderClarificationView {
  kind: 'MISSING_SCHEDULE' | 'AMBIGUOUS_DATE' | 'PAST_TIME' | 'MISSING_ACTION';
  question: string;
  ambiguous_options?: Array<{ label: string; due_at: string; due_display: string }>;
}

export interface ReminderPayQuestionView {
  reminder_id: string;
  summary: string;
  due_display: string;
  missing_amount: boolean;
  missing_recipient: boolean;
  counterparty: ReminderCounterpartySnapshot | null;
  contact_warning: string | null;
  question: string;
}

export interface QueueView {
  /** 1-based: this request is payment `index` of `total`. */
  index: number;
  total: number;
  /** A rejection, failure or new message stopped the list: the later payments will not start. */
  stopped: boolean;
  remaining: number;
  steps: Array<{ text: string; status: 'done' | 'current' | 'pending' | 'skipped' }>;
}

export type HistoryStatus = 'PENDING' | 'CONFIRMED' | 'UNVERIFIED' | 'FAILED';

/** One transaction this app sent (src/history.ts). */
export interface HistoryEntry {
  request_id: string;
  created_at: string;
  action: string;
  amount_display: string;
  counterparty: string;
  counterparty_label: string | null;
  tx_hash: string;
  status: HistoryStatus;
  /**
   * PENDING only because the RPCs refused the receipt lookup just now, so whether it was mined is unknown. The history
   * route always sends it; optional so entries built elsewhere (statements, tests) and an older server's answers,
   * which have no such field, read as "checked".
   */
  unchecked?: boolean;
}

export type WalletOutcome =
  | { status: 'SUBMITTED'; kind: 'TX'; tx_hash: string }
  | { status: 'SUBMITTED'; kind: 'CALLS'; calls_id: string; tx_hash: string }
  | { status: 'SIGNED'; kind: 'TYPED_DATA'; signature: string }
  /** ERC-7715: what MetaMask granted; the server's K6 decodes and checks it. */
  | { status: 'GRANTED'; kind: 'PERMISSION'; context: string; delegation_manager: string }
  | { status: 'REJECTED' }
  /** `detail`: the wallet's own code and text, untrusted; shown under "More info" only, never posted to the server. */
  | { status: 'ERROR'; code: string; detail?: string };

/** A session permission as the Settings panel lists it (server: permissionView). */
export interface PermissionItem {
  id: string; status: 'ACTIVE' | 'EXPIRED' | 'REVOKED'; via: 'TYPED_DATA' | 'ERC7715'; granted_at: string; revoked_at: string | null; revoke_tx: string | null;
  delegate: string; token: string; symbol: string | null; decimals: number | null; period_amount: string; period_seconds: number; start: number; expiry: number;
  recipient: string | null; recipient_onchain: boolean;
}
export interface PermissionsView {
  session_address: string | null; session_balance_wei: string | null; grant_via: 'TYPED_DATA' | 'ERC7715'; delegator_ready: boolean;
  account: string | null; chain_id: number; available_this_period: string | null; available_by_id?: Record<string, string | null>; permissions: PermissionItem[];
}

/** One request in the audit ledger (server: AuditLog.recentLedger): what was proposed, authorised, signed, disclosed. */
export interface AuditLedgerRow {
  request_id: string;
  first_ts: string;
  proposed: Array<Record<string, unknown>>;
  authorised: Array<Record<string, unknown>>;
  signed: Array<Record<string, unknown>>;
  disclosed: Array<Record<string, unknown>>;
}
export interface AuditReport { chain_head: string; count: number; rows: AuditLedgerRow[] }
export type AuditVerify = { ok: true; rows: number; head: string } | { ok: false; bad_seq: number; reason: string };

export interface Poll {
  events: TraceEvent[];
  running: boolean;
  /** Stop still works: the request is being worked out and nothing has started signing. */
  stoppable?: boolean;
  error: string | null;
  /** The exception behind `error`, shown under "More info". */
  error_detail: string | null;
  view: View | null;
}

export interface AgentProposalItem {
  request_id: string;
  to: string;
  amount: string;
  token: string;
  chain_id: number;
  created_at: number;
  /** Your own checks stopped it (a limit, a look-alike address, a question): shown to you, never signable. The agent is not told. */
  stopped?: boolean;
}

export interface Contact {
  contact_id: string;
  label: string;
  address: string;
  added_at: string;
}

export class ApiError extends Error {
  readonly status: number;
  /** The server's error code from the body, e.g. `duplicate_name`, when it sent one. */
  readonly code: string | null;
  constructor(status: number, code: string | null = null) {
    super(`HTTP ${status}${code ? ` ${code}` : ''}`);
    this.status = status;
    this.code = code;
  }
}

/** One line for "More info" under an error the page shows. */
export const errorDetail = (e: unknown): string =>
  e instanceof ApiError ? `Server answered ${e.message}` : e instanceof Error ? `${e.name}: ${e.message}` : String(e);

const TOKEN_KEY = 'acl.token';

/** The server prints the UI link with the token in the fragment, which the browser never sends anywhere. */
export function takeToken(): string | null {
  const fromHash = new URLSearchParams(location.hash.slice(1)).get('token');
  if (fromHash) {
    try { sessionStorage.setItem(TOKEN_KEY, fromHash); } catch { /* private mode: the token lives for this page only */ }
    history.replaceState(null, '', location.pathname + location.search);
    return fromHash;
  }
  try { return sessionStorage.getItem(TOKEN_KEY); } catch { return null; }
}

/** What a user can do to a request from the chat. */
export type Action = 'confirm' | 'reject' | 'resume' | 'stopWaiting' | 'retry';
/** Options for 'confirm'. */
export interface ActOptions {
  /** Whether the user ticked the "I checked the recipient" box on the confirmation screen. */
  taint_ack?: boolean;
  /** The second Sign press for a request the user's own "ask me twice" preference matched (the server checks it). */
  confirm_twice?: boolean;
  /** The "Yes, send it" box for a correction, an explain request or a hedge (`render_model.words_check`). */
  words_ack?: boolean;
}

function browserTimeZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

export function api(token: string) {
  const post = async <T>(path: string, body: unknown = {}): Promise<T> => {
    const res = await fetch(`/api/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ef-token': token },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
      throw new ApiError(res.status, typeof body?.error === 'string' ? body.error : null);
    }
    return (await res.json()) as T;
  };
  return {
    clearChat: () => post<{ ok: boolean }>('clear', {}),
    session: () => post<Session>('session'),
    switchNetwork: (network: 'anvil' | 'sepolia') => post<{ ok: true }>('network/switch', { network }),
    /** The header's layer menu. Not saved: a restart goes back to the configured layer. */
    switchLayer: (layer: EgressLayer) =>
      post<{ ok: boolean; reason: string | null; tier: number | null; trust: string | null; mode: string | null; account_proofs: boolean; tor_status?: 'off' | 'connected' | 'unreachable' }>('egress/layer', { layer }),
    /** `atomic`: what MetaMask reports for this account (EIP-5792); the server uses the on-chain checks only on `supported`. */
    connect: (address: string, atomic?: 'supported' | 'ready' | 'unsupported', erc7715_supported?: boolean) =>
      post<{ from: string }>('connect', { address, ...(atomic ? { atomic } : {}), ...(erc7715_supported !== undefined ? { erc7715_supported } : {}) }),
    disconnect: () => post<{ from: null }>('disconnect'),
    balance: () => post<WalletStatus>('balance'),
    allowances: () => post<{ allowances: AllowanceItem[] }>('allowances'),
    fee: (request_id: string, gas: GasMode) => post<FeeQuote>('fee', { request_id, gas }),
    signed: (request_id: string, outcome: WalletOutcome) => post<{ ok: true }>('signed', { request_id, outcome }),
    /** `documents`: ids of stored documents (documents-api.ts) this request carries. Only text and pasted go to the server (strict schema). */
    submit: (segments: Array<{ text: string; pasted: boolean }>, documents: string[] = []) => {
      const s = segments.map(({ text, pasted }) => ({ text, pasted }));
      const timezone = browserTimeZone();
      return post<{ request_id: string }>('submit', {
        segments: s,
        ...(documents.length ? { documents } : {}),
        ...(timezone ? { timezone } : {}),
      });
    },
    poll: (request_id: string, after: number) => post<Poll>('poll', { request_id, after }),
    /** Starts the next payment of a typed list once this one (`request_id`) was sent and checked. 409 if it may not. */
    queueNext: (request_id: string) => post<{ request_id: string }>('queue-next', { request_id }),
    /** Confirms or cancels a multi-recipient batch with the user's checked transaction indices. */
    confirmBatch: (request_id: string, confirm: boolean, selected_indices?: number[]) =>
      post<{ request_id: string | null }>('confirm-batch', {
        request_id,
        confirm,
        ...(selected_indices ? { selected_indices } : {}),
      }),
    proposals: () => post<{ proposals: AgentProposalItem[] }>('proposals'),
    /** `digest`: the one on the screen the user pressed Sign on; `taint_ack`: its "I checked" box. Both checked by the server. */
    confirm: (request_id: string, gas: GasMode, digest: string, taint_ack = false, confirm_twice = false, words_ack = false) => post<{ ok: true }>('confirm', { request_id, gas, digest, taint_ack, confirm_twice, words_ack }),
    /** A random address for the page to ask MetaMask about; then `walletRoute` says whether the gateway saw it. */
    walletProbe: () => post<{ address: string }>('wallet-probe'),
    walletRoute: () => post<{ on_gateway: boolean }>('wallet-route'),
    contacts: () => post<{ contacts: Contact[] }>('contacts'),
    saveContact: (label: string, address: string) => post<{ contacts: Contact[] }>('contacts/save', { label, address }),
    removeContact: (contact_id: string) => post<{ contacts: Contact[] }>('contacts/remove', { contact_id }),
    reject: (request_id: string) => post<{ ok: true }>('reject', { request_id }),
    /** Ends a request still waiting for MetaMask after the page that asked it was reloaded (nothing can answer it now). */
    stopWaiting: (request_id: string) => post<{ ok: true }>('stop-waiting', { request_id }),
    /** Stops a request still being worked out (409 once it has started signing or has finished). */
    stop: (request_id: string) => post<{ ok: true }>('stop', { request_id }),
    /** Runs a stopped request again from the start, as a new request (its id is returned). */
    continueStopped: (request_id: string) => post<{ request_id: string }>('continue', { request_id }),
    /** Yes runs the message again as a new request (its id is returned); no ends it (null). */
    answerHash: (request_id: string, is_tx_hash: boolean) => post<{ request_id: string | null }>('answer-hash', { request_id, is_tx_hash }),
    /** Trusted UI confirmation for FX conversion quote; true replays with confirm_fx_conversion: true. */
    answerFx: (request_id: string, confirm: boolean) => post<{ request_id: string | null }>('answer-fx', { request_id, confirm }),
    /** "Initiate payment" on a yes to "can you send…?": a fresh request with the same words, ending on the confirm screen. */
    initiate: (request_id: string) => post<{ request_id: string }>('initiate', { request_id }),
    /** Trusted UI click on a clarification candidate button. */
    answerClarification: (request_id: string, slot: 'recipient' | 'amount' | 'asset' | 'spender' | 'chain' | 'limit' | 'period' | 'expiry', candidate_id: string) =>
      post<{ request_id: string }>('answer-clarification', { request_id, slot, candidate_id }),
    /** Dismisses an open clarifying question so the next typed message starts a fresh request. */
    cancelClarification: (request_id: string) => post<{ ok: true }>('cancel-clarification', { request_id }),
    history: () => post<{ entries: HistoryEntry[] }>('history/list'),
    resume: (request_id: string) => post<{ ok: true }>('resume', { request_id }),
    /** Runs a failed or blocked request again as a new one (its id is returned), through every check. */
    retry: (request_id: string) => post<{ request_id: string }>('retry', { request_id }),
    permissions: () => post<PermissionsView>('permissions'),
    auditVerify: () => post<AuditVerify>('audit/verify'),
    /** The most recent requests, newest first (the whole log: `pnpm audit:log report`). */
    auditReport: (limit = 50) => post<AuditReport>('audit/report', { limit }),
    /** Starts a revoke of the chosen (or single live) permission; follow the returned request like any other. */
    revokePermission: (id?: string) => post<{ request_id: string }>('permissions/revoke', id ? { id } : {}),
    /** Starts an ETH transfer from the account to the session key for its gas; confirmed like any other. */
    fundSession: (eth: string) => post<{ request_id: string }>('permissions/fund', { eth }),
    reminders: () => post<RemindersResponse>('reminders/list'),
    createReminder: (input: {
      recipient?: string;
      recipient_pasted?: boolean;
      amount?: string;
      token?: string;
      note?: string;
      date?: string;
      time?: string;
      due_at?: string;
      documents?: string[];
    }) => {
      const timezone = browserTimeZone();
      return post<RemindersResponse & { reminder: ReminderItem }>('reminders/create', {
        ...input,
        ...(timezone ? { timezone } : {}),
      });
    },
    saveReminderDraft: (
      request_id: string,
      save: boolean,
      override?: { date?: string; time?: string; due_at?: string },
    ) => {
      const timezone = browserTimeZone();
      return post<{ saved: boolean; reminder?: ReminderItem }>('reminders/save-draft', {
        request_id,
        save,
        ...override,
        ...(timezone ? { timezone } : {}),
      });
    },
    pickReminderSchedule: (request_id: string, due_at: string) => {
      const timezone = browserTimeZone();
      return post<{ ok: true }>('reminders/pick-schedule', { request_id, due_at, ...(timezone ? { timezone } : {}) });
    },
    saveDeferredReminder: (request_id: string) => {
      const timezone = browserTimeZone();
      return post<{ saved: boolean; reminder: ReminderItem }>('reminders/save-deferred', { request_id, ...(timezone ? { timezone } : {}) });
    },
    snoozeReminder: (reminder_id: string, opts: { minutes?: number; date?: string; time?: string; due_at?: string }) => {
      const timezone = browserTimeZone();
      return post<RemindersResponse & { reminder: ReminderItem }>('reminders/snooze', { reminder_id, ...opts, ...(timezone ? { timezone } : {}) });
    },
    updateReminder: (input: {
      reminder_id: string;
      recipient?: string;
      recipient_pasted?: boolean;
      amount?: string;
      token?: string;
      note?: string;
      date?: string;
      time?: string;
      due_at?: string;
      documents?: string[];
    }) => {
      const timezone = browserTimeZone();
      return post<RemindersResponse & { reminder: ReminderItem }>('reminders/update', {
        ...input,
        ...(timezone ? { timezone } : {}),
      });
    },
    dismissReminder: (reminder_id: string) => post<RemindersResponse & { reminder: ReminderItem }>('reminders/dismiss', { reminder_id }),
    payReminder: (reminder_id: string) => post<{ request_id: string; reminder_id: string }>('reminders/pay', { reminder_id }),
    answerReminderPay: (
      request_id: string,
      payload: { segments?: ReminderSegment[]; amount?: string; token?: string; recipient?: string; recipient_pasted?: boolean },
    ) => post<{ request_id: string }>('reminders/answer-pay', { request_id, ...payload }),
    cancelReminderPay: (request_id: string) => post<{ ok: true }>('reminders/cancel-pay', { request_id }),
  };
}
