/**
 * @internal Test-only audit-log helper (runtime server enforces R4 via `vault.history.spentToday()`).
 * What the user already sent today, per token, read back from the audit log. Feeds `daily_remaining` through
 * `policySettings(settings, spentToday)` in @acl/settings.
 *
 * A request counts once its transaction is on chain: `on_chain` is written only for a successful receipt. The amount is
 * read from the `signed` payload, the same bytes K6 compared with the mined transaction. Native transfers and ERC-20
 * `transfer` calls count; approvals move no funds and are not counted.
 *
 * NOT the app's daily limit. The server enforces R4 from the vault's history store
 * (`vault.history.spentToday()` in `history-store.ts`, wired at `server.ts`), which is kept across restarts and counts
 * PENDING and UNVERIFIED sends as well as CONFIRMED ones, so a slow receipt cannot free up allowance. This function is
 * the audit-log-derived equivalent, used by `settings-api.test.ts` to check the same arithmetic against the log's own
 * record of what was signed and mined. The audit log is now kept across restarts too (`audit-key.ts`), so "today" here
 * means the calendar day rather than the life of one server run.
 */

/** Spent today in base units, keyed by `'eth'` for native ETH or the lower-cased token address. */
export function spentToday(log: { exportJsonl(): Iterable<string> }, now: Date = new Date()): Map<string, bigint> {
  const signed = new Map<string, unknown>();
  const mined = new Set<string>();
  for (const line of log.exportJsonl()) {
    const e = (JSON.parse(line) as { event?: { request_id: string; event: string; ts: string; data?: Record<string, unknown> } }).event;
    if (!e) continue; // the final chain-head line
    if (e.event === 'signed') signed.set(e.request_id, e.data?.payload);
    else if (e.event === 'on_chain' && sameLocalDay(new Date(e.ts), now)) mined.add(e.request_id);
  }
  const out = new Map<string, bigint>();
  for (const id of mined) {
    const t = transferOf(signed.get(id));
    if (t) out.set(t.token, (out.get(t.token) ?? 0n) + t.amount);
  }
  return out;
}

const sameLocalDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

/** The token and amount a signed payload moves, or null when it moves none (approvals, unknown calls). */
function transferOf(payload: unknown): { token: string; amount: bigint } | null {
  const calls = (payload as { calls?: unknown } | undefined)?.calls;
  if (!Array.isArray(calls)) return null;
  // An atomic bundle is [assertPre, action, assertPost]; otherwise the action is the only call.
  const call = (calls.length === 3 ? calls[1] : calls[0]) as { to?: unknown; value?: unknown; data?: unknown } | undefined;
  if (!call || typeof call.to !== 'string' || typeof call.data !== 'string') return null;
  try {
    if (call.data === '0x' || call.data === '') {
      const value = BigInt(String(call.value ?? '0'));
      return value > 0n ? { token: 'eth', amount: value } : null;
    }
    // transfer(address,uint256): selector, 32-byte recipient, 32-byte amount.
    if (call.data.toLowerCase().startsWith('0xa9059cbb') && call.data.length >= 138) {
      return { token: call.to.toLowerCase(), amount: BigInt(`0x${call.data.slice(74, 138)}`) };
    }
  } catch {
    return null;
  }
  return null;
}
