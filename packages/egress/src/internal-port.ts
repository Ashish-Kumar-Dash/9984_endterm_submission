/**
 * Internal ports (§5.15). Owner: BC1.
 *
 * The checking RPC listener is meant to be the only door to the chain. The service behind it (the Helios proxy, or a
 * node) listens on another 127.0.0.1 port, and any web page or local program can send to that port directly. Then the
 * listener's Host, Origin, token and method checks never run.
 *
 * So an internal service we own accepts a request only when all of these hold:
 *   - it carries the per-launch internal secret, which only the listener holds and which no browser page can learn;
 *   - its Host is exactly 127.0.0.1:<port>, which defeats DNS rebinding;
 *   - it has no Origin and no Sec-Fetch-Site header, which browsers always send on a cross-origin POST;
 *   - it is a POST with a JSON content type.
 * Every refusal is the same 403, so a probe learns nothing about which check failed.
 *
 * A third-party binary that has no authentication (Anvil) cannot be closed this way. `probeInternalPort` reports it as
 * open so that the gap is visible instead of assumed away (docs/compromised-device.md).
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

export const INTERNAL_SECRET_HEADER = 'x-ef-internal';

/** A random 256-bit secret for one launch. Keep it in memory only; never log it or put it in a URL. */
export const newInternalSecret = (): string => randomBytes(32).toString('hex');

const sha256 = (s: string) => createHash('sha256').update(s).digest();

/** True only for a request that came from the listener (see the module comment). */
export function internalRequestAllowed(req: IncomingMessage, port: number, secret: string): boolean {
  const given = req.headers[INTERNAL_SECRET_HEADER];
  const contentType = (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
  return (
    req.method === 'POST' &&
    contentType === 'application/json' &&
    req.headers.host === `127.0.0.1:${port}` &&
    req.headers.origin === undefined &&
    req.headers['sec-fetch-site'] === undefined &&
    typeof given === 'string' &&
    timingSafeEqual(sha256(given), sha256(secret))
  );
}

export type PortState = 'closed' | 'open' | 'unreachable';

/**
 * Sends what an attacker would send to an internal port: a plain eth_chainId with no secret. `open` means the port
 * answered with JSON-RPC, so anything on this machine can bypass the listener through it.
 */
export async function probeInternalPort(url: string, timeoutMs = 3000): Promise<PortState> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return 'unreachable';
  }
  if (!res.ok) return 'closed';
  try {
    const body = (await res.json()) as { result?: unknown; error?: unknown };
    return body && (body.result !== undefined || body.error !== undefined) ? 'open' : 'closed';
  } catch {
    return 'closed';
  }
}
