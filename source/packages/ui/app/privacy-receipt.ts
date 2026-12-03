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
  /** Who: a provider's host, "Helios on this computer", "your wallet's RPC", "everyone (the public chain)". */
  who: string;
  /** What it saw, in kind. */
  saw: string[];
  /** Why the app contacted it. */
  why: string;
  /** How it got there: "through Tor", "direct (sees your IP address)", or empty for the chain or a stop. */
  route: string;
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
  eth_getBalance: 'your address (a balance read)',
  eth_getTransactionCount: 'your address (its nonce)',
  eth_getProof: 'your address (an account proof)',
  eth_getCode: 'an address (whether it is a contract)',
  eth_estimateGas: 'the draft transaction: from, to and amount',
  eth_call: 'a contract read',
  eth_sendRawTransaction: 'the signed transaction (public once mined)',
  eth_getTransactionReceipt: 'the transaction hash',
  eth_getTransactionByHash: 'the transaction hash',
  eth_getStorageAt: 'a contract storage slot',
  eth_getLogs: 'a log query',
};
/** Methods that say nothing about the user: chain-wide state anyone reads. */
const CHAIN_ONLY = new Set(['eth_blockNumber', 'eth_chainId', 'eth_gasPrice', 'eth_feeHistory', 'eth_maxPriorityFeePerGas', 'eth_getBlockByNumber', 'net_version', 'eth_syncing']);

/** A read of a known contract, in kind (the labels come from egress-ledger.ts `contractLabels`). */
const READ_SAW: Record<string, string> = {
  'ENS name lookup': 'the ENS name you looked up',
  'price feed': 'that a price was read (the feed, not who for)',
  'token contract': 'which token was read, and the address asked about',
  'contract call': 'a contract read',
};

function sawOf(methods: Iterable<string>, reads: Iterable<string>, padded: number): string[] {
  const out = new Set<string>();
  const readList = [...reads];
  for (const m of methods) {
    if (CHAIN_ONLY.has(m)) continue;
    if (m === 'model request') { out.add('the prompt, after secrets were removed and names aliased'); continue; }
    if (m === 'eth_call' && readList.length) continue;
    out.add(METHOD_SAW[m] ?? `a ${m} request`);
  }
  for (const r of readList) out.add(READ_SAW[r] ?? `a read of a ${r}`);
  if (padded > 1) out.add(`each address read inside a batch of ${padded} (${padded - 1} decoys)`);
  if (out.size === 0) out.add('only chain-wide data (block number, fees): nothing about you');
  return [...out];
}

function whyOf(kind: string, reads: ReadonlySet<string>, methods: ReadonlySet<string>): string {
  if (kind === 'model') return 'the model plans or explains this request, and it runs on that server';
  if (kind === 'cross-check') return 'a second provider asked the same, to compare answers';
  if (kind === 'fallback') return 'the usual providers refused, so this one was used';
  if (kind === 'proof') return 'a state root, to check an account proof against';
  if (methods.has('eth_sendRawTransaction')) return 'to send your signed transaction';
  const why: string[] = [];
  if (reads.has('ENS name lookup')) why.push('to resolve an ENS name');
  if (reads.has('price feed')) why.push('to price the amount');
  if (reads.has('token contract')) why.push('to read a token');
  if (methods.has('eth_estimateGas')) why.push('to estimate the fee');
  return why.length ? why.join('; ') : 'to read the chain for this request';
}

interface Group { item: Item; methods: Set<string>; reads: Set<string>; padded: number }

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

/** The receipt for one request's audit events (any event; only `egress` and `on_chain` count). */
export function privacyReceipt(events: readonly unknown[]): Receipt {
  const groups = new Map<string, Group>();
  const order: Array<Group | ReceiptParty> = [];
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
      order.push({ who: 'everyone (the public chain)', saw: list(item.public_fields).map((f) => FIELD_SAW[f] ?? f), why: 'a mined transaction is public by design', route: '' });
      continue;
    }
    const where = str(item.where);
    if (where && where !== 'blocked') for (const m of list(item.calls)) calls.set(m, (calls.get(m) ?? 0) + 1);
    if (!where) {
      // MetaMask proven to send through this app's gateway: the gateway's own rows (caller wallet) say where it went
      // (the local chain on Anvil, a provider on Sepolia). Unproven, its own RPC is listed as an outside party.
      if (str(item.purpose) === 'broadcast' && item.by === 'wallet' && item.wallet_route !== 'gateway') {
        order.push({ who: 'the RPC your wallet (MetaMask) is set to', saw: ['the signed transaction (public once mined)'], why: 'MetaMask sent the transaction itself', route: 'set in MetaMask, not by this app' });
      }
      // by: 'app' is listed through its gateway record (eth_sendRawTransaction) with the provider and route.
      continue;
    }
    if (where === 'local') {
      local.add(item.kind === 'model' ? `the model (${str(item.dest)})` : `the local chain (${str(item.dest)})`);
      continue;
    }
    if (where === 'blocked') {
      order.push({
        who: item.kind === 'blocked_secret' ? 'the gateway' : str(item.dest) ?? 'a host',
        saw: ['nothing: stopped before it was sent'],
        why: item.kind === 'blocked_secret' ? 'the request held a secret' : 'that host is not on the allowlist',
        route: '',
        stopped: true,
      });
      continue;
    }
    if (item.tor === true) torOn += 1;
    else torOff += 1;
    const key = [where, item.dest, item.role, item.caller, item.tor, item.kind].map(String).join('|');
    let g = groups.get(key);
    if (!g) {
      g = { item, methods: new Set(), reads: new Set(), padded: 0 };
      groups.set(key, g);
      order.push(g);
    }
    for (const m of list(item.methods)) g.methods.add(m);
    for (const r of list(item.reads)) g.reads.add(r);
    if (typeof item.padded === 'number') g.padded = Math.max(g.padded, item.padded);
  }

  const parties = order.map((o): ReceiptParty => {
    if (!('item' in o)) return o;
    const { item, methods, reads, padded } = o;
    const dest = str(item.dest) ?? 'a provider';
    const role = str(item.role);
    const viaWallet = item.caller === 'wallet' ? ' (MetaMask, through this app’s gateway)' : '';
    const who = item.where === 'helios'
      ? `Helios on this computer, and the upstream node it asks${viaWallet}`
      : item.kind === 'model'
        ? `remote model at ${dest}`
        : `${dest}${role ? ` (${role} provider)` : ''}${viaWallet}`;
    const saw = sawOf(methods, reads, padded);
    if (item.tor !== true) saw.push('your IP address');
    return { who, saw, why: whyOf(str(item.kind) ?? 'request', reads, methods), route: item.tor === true ? 'through Tor' : 'direct (sees your IP address)' };
  });

  const outside = parties.filter((p) => !p.stopped);
  const tor = torOn + torOff === 0 ? 'unused' : torOff === 0 ? 'on' : torOn === 0 ? 'off' : 'partly';
  const counted = [...calls].map(([m, n]) => `${m} ×${n}`);
  return { parties, local: [...local], tor, nothingLeft: outside.length === 0, calls: counted };
}

/**
 * The receipt's Tor line. "Unused" with outside parties listed (the public chain, or MetaMask sending through its own
 * RPC) means this app itself sent nothing out, not that nothing left; the line says which.
 */
export function torLine(r: Receipt): string {
  if (r.tor === 'on') return 'on for everything this app sent out';
  if (r.tor === 'partly') return 'on for some of it (see each line)';
  if (r.tor === 'off') return 'off, so each provider above saw your IP address';
  return r.nothingLeft ? 'not needed, nothing went to an outside party' : 'not used, this app sent nothing out itself';
}

/** The one-line summary on the receipt's toggle. */
export function receiptSummary(r: Receipt): string {
  if (r.nothingLeft) return 'Privacy receipt: nothing left this machine';
  const n = r.parties.filter((p) => !p.stopped).length;
  // 'unused': this app sent nothing out itself (only the public chain or MetaMask's own RPC is listed), as the open
  // receipt's Tor line says; "Tor off" would claim traffic went out without it.
  const tor = r.tor === 'on' ? 'Tor on' : r.tor === 'partly' ? 'Tor for some' : r.tor === 'unused' ? 'Tor not used' : 'Tor off';
  return `Privacy receipt: ${n} outside ${n === 1 ? 'party' : 'parties'} · ${tor}`;
}
