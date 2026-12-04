/**
 * The privacy receipt under each finished request: every outside party this request reached, what it saw, and why.
 * Built only from the request's own audit events (`egress`, `on_chain`; server: src/egress-ledger.ts), never from the
 * request text, so it holds no address, amount, name or secret: what a party "saw" is said in kind ("your address",
 * "the name you looked up"), from the JSON-RPC method names and the labels of the contracts read. Pure, for the tests.
 *
 * "Left this computer" in the Audit panel (egress-summary.ts) lists the same events per provider; this answers the
 * user's questions about them: who, what they learned, and why the app asked.
 */

type Item = Record<string, unknown>;

export interface ReceiptParty {
  /** Who: a provider's host as the audit log stores it, "Helios on this computer…", "MetaMask's own RPC", "Everyone (the public chain)". */
  who: string;
  /** Its job in plain words: "reads the chain", "checks answers", "estimates the fee", "sends your transaction". */
  role: string;
  /** A short note on how it was reached: "via MetaMask", "set in MetaMask", or empty. */
  tag: string;
  /** What it saw, in kind: short sentences, de-duplicated. */
  saw: string[];
  /** Why the app contacted it. */
  why: string;
  /** It saw the user's IP address: reached without Tor. */
  ip: boolean;
  /** Stopped at the gateway: nothing was sent. */
  stopped?: boolean;
}

export interface Receipt {
  parties: ReceiptParty[];
  /** Things that ran on this computer only (local model, local chain): shown so "nothing left" is visibly checked. */
  local: string[];
  /** Whether Tor carried what went out: 'on', 'off', 'partly', or 'unused' when nothing went to an outside party. */
  tor: 'on' | 'off' | 'partly' | 'unused';
  /** True when no outside party received anything for this request. */
  nothingLeft: boolean;
  /** Each chain call made, counted from the egress rows ("eth_getBalance ×1"), local and outside alike; blocked ones are not. */
  calls: string[];
}

const str = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v) : null);
const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** What a JSON-RPC method shows the provider, in kind. Unknown methods say so instead of guessing. */
const METHOD_SAW: Record<string, string> = {
  eth_getBalance: 'Your address (its balance).',
  eth_getTransactionCount: 'Your address (its transaction count).',
  eth_getProof: 'Your address (an account proof).',
  eth_getCode: 'An address (is it a contract?).',
  eth_estimateGas: 'The draft transaction: from, to, amount.',
  eth_call: 'A contract read.',
  eth_sendRawTransaction: 'Your signed transaction (public once mined).',
  eth_getTransactionReceipt: 'Your transaction’s hash.',
  eth_getTransactionByHash: 'Your transaction’s hash.',
  eth_getStorageAt: 'A contract storage slot.',
  eth_getLogs: 'A log query.',
  'model request': 'Your prompt, with secrets removed and names aliased.',
};
/** The single-address reads the gateway pads with decoys, and whose address each one names. */
const PADDED_SAW: Record<string, string> = { eth_getBalance: 'Your address', eth_getTransactionCount: 'Your address', eth_getProof: 'Your address', eth_getCode: 'An address' };
/** Methods that say nothing about the user: chain-wide state anyone reads. */
const CHAIN_ONLY = new Set(['eth_blockNumber', 'eth_chainId', 'eth_gasPrice', 'eth_feeHistory', 'eth_maxPriorityFeePerGas', 'eth_getBlockByNumber', 'net_version', 'eth_syncing']);
const CHAIN_ONLY_SAW = 'Only general network info (block, fees). Nothing about you.';
const SEND = new Set(['eth_sendRawTransaction', 'eth_getTransactionReceipt', 'eth_getTransactionByHash']);
const FEE = new Set(['eth_estimateGas', 'eth_gasPrice', 'eth_feeHistory', 'eth_maxPriorityFeePerGas']);

/** A read of a known contract, in kind (the labels come from egress-ledger.ts `contractLabels`). */
const READ_SAW: Record<string, string> = {
  'ENS name lookup': 'The ENS name you looked up.',
  'price feed': 'That a price was read (not for whom).',
  'token contract': 'Which token, and the address asked about.',
  'contract call': 'A contract read.',
};

/** What one egress row showed its provider. Empty when it was chain-wide data only. */
function sawOf(methods: readonly string[], reads: readonly string[], padded: number): string[] {
  const out: string[] = [];
  let hidden = false;
  for (const m of methods) {
    if (CHAIN_ONLY.has(m) || (m === 'eth_call' && reads.length)) continue;
    const who = padded > 1 ? PADDED_SAW[m] : undefined;
    hidden ||= who !== undefined;
    out.push(who ? `${who}, hidden among ${padded - 1} decoys.` : METHOD_SAW[m] ?? `A ${m} request.`);
  }
  for (const r of reads) out.push(READ_SAW[r] ?? `A read of a ${r}.`);
  if (padded > 1 && !hidden) out.push(`Each address read, hidden among ${padded - 1} decoys.`);
  return out;
}

/** One egress row's job, in plain words: rows with the same provider and job share one line of the receipt. */
function roleOf(kind: string | null, role: string | null, methods: readonly string[]): string {
  if (kind === 'model') return 'runs the AI model';
  if (kind === 'cross-check' || kind === 'proof') return 'checks answers';
  if (kind === 'fallback') return 'stands in for a refused provider';
  if (role === 'broadcast' || (!role && methods.some((m) => SEND.has(m)))) return 'sends your transaction';
  if (role === 'verify' || (!role && methods.some((m) => FEE.has(m)))) return 'estimates the fee';
  return 'reads the chain';
}

function whyOf(kind: string | null, reads: readonly string[], methods: readonly string[]): string[] {
  if (kind === 'model') return ['to plan or explain this request (the model runs there)'];
  if (kind === 'cross-check') return ['a second provider, to compare answers'];
  if (kind === 'fallback') return ['the usual providers refused, so this one was used'];
  if (kind === 'proof') return ['a state root, to check an account proof against'];
  if (methods.includes('eth_sendRawTransaction')) return ['to send your signed transaction'];
  const why: string[] = [];
  if (methods.some((m) => SEND.has(m))) why.push('to see whether your transaction landed');
  if (reads.includes('ENS name lookup')) why.push('to resolve an ENS name');
  if (reads.includes('price feed')) why.push('to price the amount');
  if (reads.includes('token contract')) why.push('to read a token');
  if (methods.some((m) => FEE.has(m))) why.push('to estimate the fee');
  return why.length ? why : ['to read the chain for this request'];
}

/** Anvil's chain id: a transaction mined there stays on this computer. */
export const LOCAL_TEST_CHAIN_ID = 31337;

/**
 * Whether an `on_chain` event's transaction was mined on the local test chain, so nothing became public. An event
 * without `chain_id` (an older log) is not, so the receipt and the Audit panel can only overstate what left.
 */
export const isLocalTestChain = (item: { chain_id?: unknown }): boolean => item.chain_id === LOCAL_TEST_CHAIN_ID;

/**
 * The public fields of a mined transaction. The confirmation screen's phrases ("your address", "the recipient": the
 * orchestrator's public-disclosure.ts) are shown as they are; the generic fallback's raw field names are put in words.
 */
const FIELD_SAW: Record<string, string> = {
  from: 'your address',
  to: 'the recipient',
  value: 'the amount',
  gas: 'the fee you paid',
  time: 'when it was sent',
  calldata: 'the contract called and its input',
};

const sentence = (parts: readonly string[]) => {
  const s = parts.join(', ');
  return `${s.charAt(0).toUpperCase()}${s.slice(1)}.`;
};

interface Line { party: Omit<ReceiptParty, 'saw' | 'why'>; saw: Set<string>; why: Set<string>; callers: Set<string> }

/**
 * The receipt for one request's audit events (any event; only `egress` and `on_chain` count). Rows for the same party
 * and job are merged into one line, their saw-items and reasons de-duplicated: nothing is dropped, only repeats.
 */
export function privacyReceipt(events: readonly unknown[]): Receipt {
  const lines = new Map<string, Line>();
  const add = (key: string, party: Line['party'], saw: readonly string[], why: readonly string[], caller = 'app') => {
    let l = lines.get(key);
    if (!l) lines.set(key, (l = { party, saw: new Set(), why: new Set(), callers: new Set() }));
    for (const s of saw) l.saw.add(s);
    for (const w of why) l.why.add(w);
    l.callers.add(caller);
  };
  const local = new Set<string>();
  let torOn = 0;
  let torOff = 0;
  const calls = new Map<string, number>();
  for (const raw of events) {
    if (!raw || typeof raw !== 'object') continue;
    // Accepts either the bare data object or an audit event ({ event, data }).
    const ev = raw as Item;
    const name = str(ev.event);
    if (name && name !== 'egress' && name !== 'on_chain') continue;
    const item = (name ? ev.data : ev) as Item | undefined;
    if (!item || typeof item !== 'object') continue;

    if (Array.isArray(item.public_fields)) {
      // Mined on the local test chain (Anvil): nothing became public. An event without chain_id (an older log) is
      // counted as public, so the receipt can only overstate what left, never understate it.
      if (isLocalTestChain(item)) {
        local.add('the transaction, on the local test chain (not public)');
        continue;
      }
      const fields = list(item.public_fields).map((f) => FIELD_SAW[f] ?? f);
      add('chain', { who: 'Everyone (the public chain)', role: 'keeps the public record', tag: '', ip: false }, [fields.length ? sentence(fields) : 'The mined transaction.'], ['a mined transaction is public by design']);
      continue;
    }
    const where = str(item.where);
    if (where && where !== 'blocked') for (const m of list(item.calls)) calls.set(m, (calls.get(m) ?? 0) + 1);
    if (!where) {
      // MetaMask proven to send through this app's gateway: the gateway's own rows (caller wallet) say where it went
      // (the local chain on Anvil, a provider on Sepolia). Unproven, its own RPC is listed as an outside party.
      if (str(item.purpose) === 'broadcast' && item.by === 'wallet' && item.wallet_route !== 'gateway') {
        add('wallet-rpc', { who: 'MetaMask’s own RPC', role: 'sends your transaction', tag: 'set in MetaMask', ip: true }, [METHOD_SAW.eth_sendRawTransaction!], ['MetaMask sent the transaction itself']);
      }
      // by: 'app' is listed through its gateway record (eth_sendRawTransaction) with the provider and route.
      continue;
    }
    if (where === 'local') {
      local.add(item.kind === 'model' ? `the model (${str(item.dest)})` : `the local chain (${str(item.dest)})`);
      continue;
    }
    if (where === 'blocked') {
      const secret = item.kind === 'blocked_secret';
      const who = secret ? 'the gateway' : str(item.dest) ?? 'a host';
      add(`blocked|${who}`, { who, role: 'stopped by the gateway', tag: '', ip: false, stopped: true }, ['Nothing: stopped before it was sent.'], [secret ? 'the request held a secret' : 'that host is not on the allowlist']);
      continue;
    }
    if (item.tor === true) torOn += 1;
    else torOff += 1;
    const kind = str(item.kind);
    const methods = list(item.methods);
    const reads = list(item.reads);
    const role = roleOf(kind, str(item.role), methods);
    const who = where === 'helios' ? 'Helios on this computer, and the node it asks' : str(item.dest) ?? 'a provider';
    const padded = typeof item.padded === 'number' ? item.padded : 0;
    add([where, who, item.tor === true, role].join('|'), { who, role, tag: '', ip: item.tor !== true }, sawOf(methods, reads, padded), whyOf(kind, reads, methods), str(item.caller) ?? 'app');
  }

  const parties = [...lines.values()].map(({ party, saw, why, callers }): ReceiptParty => ({
    ...party,
    tag: party.tag || (callers.has('wallet') ? (callers.size === 1 ? 'via MetaMask' : 'also via MetaMask') : ''),
    saw: saw.size ? [...saw] : [CHAIN_ONLY_SAW],
    why: [...why].join('; '),
  }));
  const outside = parties.filter((p) => !p.stopped);
  const tor = torOn + torOff === 0 ? 'unused' : torOff === 0 ? 'on' : torOn === 0 ? 'off' : 'partly';
  const counted = [...calls].map(([m, n]) => `${m} ×${n}`);
  return { parties, local: [...local], tor, nothingLeft: outside.length === 0, calls: counted };
}

/**
 * The receipt's Tor line, said once instead of on every row. "Unused" with outside parties listed (the public chain, or
 * MetaMask sending through its own RPC) means this app itself sent nothing out, not that nothing left; the line says which.
 */
export function torLine(r: Receipt): string {
  if (r.tor === 'on') return 'Tor is on for everything this app sent, so those providers saw a Tor relay’s address, not yours.';
  if (r.tor === 'partly') return 'Tor carried only some of it: the rows marked “saw your IP” went without it.';
  if (r.tor === 'off') return 'Tor is off, so each provider here saw your IP address.';
  return r.nothingLeft ? 'Tor was not needed: nothing went to an outside party.' : 'Tor was not used: this app sent nothing out itself.';
}

/** The one-line summary on the receipt's toggle. A provider with two jobs (two lines) counts as one party. */
export function receiptSummary(r: Receipt): string {
  if (r.nothingLeft) return 'Privacy receipt: nothing left this machine';
  const n = new Set(r.parties.filter((p) => !p.stopped).map((p) => p.who)).size;
  // 'unused': this app sent nothing out itself (only the public chain or MetaMask's own RPC is listed), as the open
  // receipt's Tor line says; "Tor off" would claim traffic went out without it.
  const tor = r.tor === 'on' ? 'Tor on' : r.tor === 'partly' ? 'Tor for some' : r.tor === 'unused' ? 'Tor not used' : 'Tor off';
  return `Privacy receipt: ${n} outside ${n === 1 ? 'party' : 'parties'} · ${tor}`;
}
