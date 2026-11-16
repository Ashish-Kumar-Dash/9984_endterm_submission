/** Client for the local API in src/server.ts. Every call is a POST with the launch token (local-surface.ts). */

export interface Session {
  network: string;
  chain_id: number;
  explorer_url: string | null;
  /** Gateway RPC endpoint for MetaMask (http://127.0.0.1:8545). */
  rpc_url?: string;
  /** Active backend tier (1: Helios, 2: Public Sepolia, 3: Local Anvil). */
  rpc_tier?: number | null;
  rpc_trust?: string | null;
  /** Sepolia signs in MetaMask; Anvil uses its built-in test account unless the server was started with --metamask. */
  wallet: 'metamask' | 'anvil-test';
  /** The sending account. Null until MetaMask is connected. */
  from: string | null;
  components: Record<string, 'stub' | 'real'>;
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
}

export interface ExplanationView {
  status: 'EXPLAINED' | 'NOT_FOUND' | 'UNSUPPORTED';
  facts_panel?: string;
  rendered_narrative?: string;
  fallback_narrative?: string;
  llm_prose_accepted?: boolean;
  summary_dropped?: boolean;
  rejection_reasons?: string[];
  risk_flags?: string[];
  note?: string;
}

export interface View {
  state: string;
  blocked: { kind: string; count: number } | null;
  intent: { mode: string; action: string; clarification_question: string | null } | null;
  verdict: { status: string; reason: string; warnings: string[]; rule_ids: string[]; clarification_question: string | null } | null;
  pending: {
    render_model: { fields: RenderField[]; warnings: string[]; assertions_plain: string[]; public_disclosure: string[]; confirmation: 'NORMAL' | 'TAINT_EXPLICIT' };
    digest: string;
  } | null;
  explanation: ExplanationView | null;
  /** Set while the server waits for MetaMask: exactly the payload to send. */
  sign_request: SignRequest | null;
  tx_hash: string | null;
  post_verified: boolean | null;
  /** The sanitiser asked whether a 32-byte value is a transaction hash: answer with answerHash, not a new message. */
  hash_question: boolean;
  /** Pending FX conversion confirmation, answered only via the trusted UI button (answerFx). */
  fx_question: string | null;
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
}

export type WalletOutcome = { status: 'SUBMITTED'; kind: 'TX'; tx_hash: string } | { status: 'REJECTED' } | { status: 'ERROR'; code: string };

export interface Poll {
  events: TraceEvent[];
  running: boolean;
  error: string | null;
  view: View | null;
}

export class ApiError extends Error {
  constructor(readonly status: number) {
    super(`http ${status}`);
  }
}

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

export function api(token: string) {
  const post = async <T>(path: string, body: unknown = {}): Promise<T> => {
    const res = await fetch(`/api/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ef-token': token },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new ApiError(res.status);
    return (await res.json()) as T;
  };
  return {
    session: () => post<Session>('session'),
    connect: (address: string) => post<{ from: string }>('connect', { address }),
    signed: (request_id: string, outcome: WalletOutcome) => post<{ ok: true }>('signed', { request_id, outcome }),
    /** `documents`: ids of stored documents (documents-api.ts) this request carries. */
    submit: (segments: Array<{ text: string; pasted: boolean }>, documents: string[] = []) => post<{ request_id: string }>('submit', documents.length ? { segments, documents } : { segments }),
    poll: (request_id: string, after: number) => post<Poll>('poll', { request_id, after }),
    confirm: (request_id: string) => post<{ ok: true }>('confirm', { request_id }),
    reject: (request_id: string) => post<{ ok: true }>('reject', { request_id }),
    /** Yes runs the message again as a new request (its id is returned); no ends it (null). */
    answerHash: (request_id: string, is_tx_hash: boolean) => post<{ request_id: string | null }>('answer-hash', { request_id, is_tx_hash }),
    /** Trusted UI confirmation for FX conversion quote; true replays with confirm_fx_conversion: true. */
    answerFx: (request_id: string, confirm: boolean) => post<{ request_id: string | null }>('answer-fx', { request_id, confirm }),
    history: () => post<{ entries: HistoryEntry[] }>('history/list'),
  };
}
