/**
 * Which user request an outbound RPC call was made for, so the Audit panel can show per request what left this computer
 * (problem statement: "show ... what information reached external services").
 *
 * The app's server runs each request step inside `runInEgressScope({ request_id, caller: 'app' })`. Its RPC client sends
 * the id in `REQUEST_ID_HEADER` to the gateway (a loopback HTTP hop, which async context does not cross), and the gateway
 * opens the same scope around the dispatch, taking the header only from a caller that holds the launch token. Every
 * `EgressRecord` emitted inside a scope carries its `request_id` and `caller`. The header never goes upstream: the
 * gateway forwards the JSON-RPC body only.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

/** Who called the gateway: this app's server, a wallet extension (MetaMask), or the app's page. */
export type EgressCaller = 'app' | 'wallet' | 'page';

export interface EgressScope {
  request_id?: string;
  caller?: EgressCaller;
}

/** Sent by the app's own RPC client to the gateway; read only from a caller with the launch token. */
export const REQUEST_ID_HEADER = 'x-acl-request-id';

/** A request id as the app mints them (randomUUID). Anything else in the header is ignored. */
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isRequestId(v: unknown): v is string {
  return typeof v === 'string' && REQUEST_ID.test(v);
}

const als = new AsyncLocalStorage<EgressScope>();

/** Runs `fn` with `scope` visible to every egress record it causes, across awaits. */
export function runInEgressScope<T>(scope: EgressScope, fn: () => T): T {
  return als.run(scope, fn);
}

export function currentEgressScope(): EgressScope | undefined {
  return als.getStore();
}

/** The scope's fields for an `EgressRecord`; empty outside a scope (start-up checks, background timers). */
export function scopeFields(): EgressScope {
  const s = als.getStore();
  if (!s) return {};
  return { ...(s.request_id ? { request_id: s.request_id } : {}), ...(s.caller ? { caller: s.caller } : {}) };
}
