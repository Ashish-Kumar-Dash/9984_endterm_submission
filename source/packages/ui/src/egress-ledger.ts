/**
 * Per-request record of what left this computer, for the Audit panel's "Left this computer" column (problem statement:
 * "show ... what information reached external services"). Each RPC call the gateway sends for a request becomes one
 * `egress` audit event: where it went, which methods, what the `eth_call`s read, whether decoys padded it and whether
 * Tor carried it. Never the parameters: no address, amount or name is stored here, only what kind of request it was.
 *
 * How a call is tied to a request: `@acl/egress` `requestScope.ts`. MetaMask's own calls through the gateway carry no
 * request id; the server files them under the one request waiting for MetaMask, when there is exactly one.
 */
import { REQUEST_ID_HEADER, currentEgressScope, type EgressRecord } from '@acl/egress';
import type { ModelCallRecord } from '@acl/wallet-access-layer';

export type EgressWhere = 'remote' | 'helios' | 'local' | 'blocked';

/** What reading each known contract means, by lowercase address. Anything else is "a contract call". */
export type ContractLabels = ReadonlyMap<string, string>;

export function contractLabels(opts: { ensResolver?: string | null; feeds: readonly string[]; tokens: readonly string[] }): ContractLabels {
  const m = new Map<string, string>();
  for (const t of opts.tokens) m.set(t.toLowerCase(), 'token contract');
  for (const f of opts.feeds) m.set(f.toLowerCase(), 'price feed');
  if (opts.ensResolver) m.set(opts.ensResolver.toLowerCase(), 'ENS name lookup');
  return m;
}

const LOOPBACK = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

/** Where a record's request went: a remote provider, Helios (which asks its upstream node), this computer, or nowhere. */
export function whereOf(rec: EgressRecord): EgressWhere {
  if (rec.blocked) return 'blocked';
  if (!LOOPBACK.test(rec.dest)) return 'remote';
  return rec.tier === 1 ? 'helios' : 'local';
}

/** The kind of call, from the egress layer's purpose string. */
function kindOf(rec: EgressRecord): string {
  if (rec.blocked === 'DLP') return 'blocked_secret';
  if (rec.blocked === 'HOST') return 'blocked_host';
  if (rec.purpose.startsWith('cross-check')) return 'cross-check';
  if (rec.purpose.startsWith('fallback')) return 'fallback';
  if (rec.purpose.startsWith('account-proof')) return 'proof';
  return 'request';
}

/** The `egress` audit event's data for one record. */
export function egressAuditData(rec: EgressRecord, labels: ContractLabels): Record<string, string | number | boolean | string[]> {
  const where = whereOf(rec);
  const reads = Array.from(new Set((rec.call_targets ?? []).map((a) => labels.get(a.toLowerCase()) ?? 'contract call')));
  const methods = rec.methods ?? (rec.blocked ? [] : rec.purpose.replace(/^[a-z-]+:/, '').split(',').filter(Boolean));
  // Every JSON-RPC call in the request, repeats kept (`methods` is de-duplicated), so the receipt can count them.
  const calls = rec.blocked ? [] : rec.purpose.replace(/^[a-z-]+:/, '').split(',').filter((m) => /^[a-z]+_[A-Za-z]+$/.test(m));
  return {
    dest: rec.dest.replace(/^https?:\/\//, ''),
    where,
    kind: kindOf(rec),
    caller: rec.caller ?? 'app',
    methods,
    ...(calls.length ? { calls } : {}),
    ...(reads.length ? { reads } : {}),
    ...(rec.role ? { role: rec.role } : {}),
    ...(rec.padded ? { padded: rec.padded } : {}),
    tor: rec.tor === true,
    bytes: rec.bytes,
  };
}

/**
 * The `egress` audit event's data for one model request (`LLMRuntimeConfig.onModelCall`). The model is called directly,
 * not through the RPC gateway, so it was missing from "Left this computer": a remote model saw the prompt (after the
 * alias pass and the user's preview), a local one kept it here. Never the prompt itself. Tor never carries it.
 */
export function modelAuditData(call: ModelCallRecord): Record<string, string | number | boolean | string[]> {
  return {
    dest: call.dest.replace(/^https?:\/\//, ''),
    where: call.leavesDevice ? 'remote' : 'local',
    kind: 'model',
    caller: 'app',
    methods: ['model request'],
    ...(call.channel ? { role: call.channel } : {}),
    ...(call.ok ? {} : { failed: true }),
    tor: false,
    bytes: call.bytes,
  };
}

/** The request a record belongs to: its own scope, or for a wallet's call the one request waiting for the wallet. */
export function requestFor(rec: EgressRecord, waitingForWallet: () => readonly string[]): string | null {
  if (rec.request_id) return rec.request_id;
  if (rec.caller !== 'wallet') return null;
  const waiting = waitingForWallet();
  return waiting.length === 1 ? waiting[0]! : null;
}

/**
 * `fetch` for the server's RPC client, whose only destination is the gateway: adds the current request's id, so the
 * gateway files the call's egress under it. The gateway forwards the JSON-RPC body alone, never this header.
 */
export function scopedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const id = currentEgressScope()?.request_id;
  if (!id) return fetch(input, init);
  const headers = new Headers(init?.headers);
  headers.set(REQUEST_ID_HEADER, id);
  return fetch(input, { ...init, headers });
}

/** The audit-log id for egress outside any request: one per hour, so the Audit panel shows it as one row per hour. */
export const BACKGROUND_PREFIX = 'background:';

/**
 * Egress outside any request (the header's balance and fee reads, the permissions panel, health checks, MetaMask's own
 * polling through the gateway when no single request waits for it). Filed under `background:<UTC hour>`. Each distinct
 * kind of call (destination, methods, what was read, role, padding, Tor) is written once per hour: these reads repeat
 * every few seconds and would otherwise fill the log, and a repeat tells the reader nothing new. The server console
 * still prints every one. Returns the id to write under, or null for a repeat.
 */
export function backgroundFiler(now: () => Date = () => new Date()): (data: Record<string, unknown>) => string | null {
  let hour = '';
  let seen = new Set<string>();
  return (data) => {
    const h = now().toISOString().slice(0, 13);
    if (h !== hour) {
      hour = h;
      seen = new Set();
    }
    const { bytes: _bytes, ...shape } = data;
    const key = JSON.stringify(shape);
    if (seen.has(key)) return null;
    seen.add(key);
    return `${BACKGROUND_PREFIX}${h}`;
  };
}
