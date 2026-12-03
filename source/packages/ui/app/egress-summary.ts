/**
 * The Audit panel's "Left this computer" column: a request's `egress` and `on_chain` events (server: egress-ledger.ts),
 * one line per provider, so a dozen reads to the same node read as one line. Pure, for the tests.
 */

import { isLocalTestChain } from './privacy-receipt.ts';

type Item = Record<string, unknown>;

const str = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v) : null);
const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const short = (h: string) => (h.length > 14 ? `${h.slice(0, 8)}…${h.slice(-4)}` : h);
const size = (b: number) => (b < 1024 ? `${b} B` : `${(b / 1024).toFixed(1)} KB`);

interface Group {
  item: Item;
  methods: Set<string>;
  reads: Set<string>;
  count: number;
  bytes: number;
  padded: number;
}

function groupLine(g: Group): string {
  const { item } = g;
  const where = str(item.where);
  const methods = [...g.methods].join(', ') || 'requests';
  const reads = g.reads.size ? `; read ${[...g.reads].join(', ')}` : '';
  const count = `${g.count} ${g.count === 1 ? 'request' : 'requests'}, ${size(g.bytes)}`;
  const byWallet = item.caller === 'wallet' ? 'MetaMask, through this gateway, to ' : '';
  if (where === 'blocked') {
    return item.kind === 'blocked_secret'
      ? 'Stopped at the gateway: the request held a secret, so nothing was sent'
      : `Stopped at the gateway: ${str(item.dest) ?? 'that host'} is not on the allowlist, so nothing was sent`;
  }
  if (where === 'local') return `Stayed on this computer (${str(item.dest)}): ${methods}${reads} · ${count}`;
  if (where === 'helios') return `${byWallet}Helios on this computer, which asks its upstream node: ${methods}${reads} · ${count}${item.tor === true ? ' · through Tor' : ''}`;
  const role = str(item.role);
  const what =
    item.kind === 'cross-check' ? ', a second provider asked the same to compare answers'
      : item.kind === 'fallback' ? ', used because the usual providers refused'
        : item.kind === 'proof' ? ', for a state root to check a proof against'
          : '';
  const padded = g.padded > 1 ? `; each address read inside a batch of ${g.padded} (${g.padded - 1} decoys)` : '';
  const route = item.tor === true ? 'through Tor' : 'direct, so the provider sees your IP address';
  return `${byWallet}${str(item.dest)}${role ? ` (${role} provider)` : ''}${what}: ${methods}${reads}${padded} · ${count} · ${route}`;
}

/** The column's lines, in the order things happened. Empty when the request sent nothing. */
export function disclosedLines(items: readonly unknown[]): string[] {
  const lines: Array<string | Group> = [];
  const groups = new Map<string, Group>();
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Item;
    if (Array.isArray(item.public_fields)) {
      const tx = str(item.tx_hash) ? ` (tx ${short(str(item.tx_hash)!)})` : '';
      lines.push(isLocalTestChain(item) ? `Mined on the local test chain, not public${tx}` : `Public on chain: ${list(item.public_fields).join(', ')}${tx}`);
      continue;
    }
    if (str(item.purpose) === 'broadcast' && !str(item.where)) {
      const tx = str(item.tx_hash) ? ` (tx ${short(str(item.tx_hash)!)})` : '';
      if (item.by === 'wallet' && item.wallet_route !== 'gateway') lines.push(`Broadcast by MetaMask, through the RPC MetaMask is set to${tx}`);
      else if (item.by === 'wallet') lines.push(`Broadcast by MetaMask through this app's gateway (route checked)${tx}; where it went is listed here`);
      else if (item.by === 'app') lines.push(`Broadcast by this app through the gateway${tx}; the provider is listed here`);
      // Rows written before this change (2026-11-21): `via` came from the setting, not from the route the request took.
      else lines.push(`Broadcast${tx}${str(item.via) ? ` (setting at the time: ${str(item.via)})` : ''}`);
      continue;
    }
    if (!str(item.where)) {
      lines.push(`${str(item.purpose) ?? 'request'} to ${str(item.dest) ?? 'network'}`);
      continue;
    }
    const key = [item.where, item.dest, item.role, item.caller, item.tor, item.kind].map(String).join('|');
    let g = groups.get(key);
    if (!g) {
      g = { item, methods: new Set(), reads: new Set(), count: 0, bytes: 0, padded: 0 };
      groups.set(key, g);
      lines.push(g);
    }
    for (const m of list(item.methods)) g.methods.add(m);
    for (const r of list(item.reads)) g.reads.add(r);
    g.count += 1;
    g.bytes += typeof item.bytes === 'number' ? item.bytes : 0;
    if (typeof item.padded === 'number') g.padded = Math.max(g.padded, item.padded);
  }
  return lines.map((l) => (typeof l === 'string' ? l : groupLine(l)));
}
