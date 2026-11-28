/**
 * Transaction history for the local API (history-store.ts in @acl/orchestrator).
 *
 *   /api/history/list  {}  → this account's transactions on this network, newest first
 *
 * An entry is written when a confirmed request has been broadcast, from what the user approved: the render model the
 * approval digest bound and the signed payload. Nothing comes from the model, and nothing is fetched from an indexer or
 * explorer, so building the history never sends the user's address anywhere. Receipts for entries still PENDING are
 * checked against the node the app already uses, when the list is opened.
 */
import type { HistoryEntry, HistoryStatus, HistoryStore, Submission } from '@acl/orchestrator';
import { batchActions } from '@acl/verifier';
import { formatEther, formatUnits, getAddress, type Hex } from 'viem';

type Reply = { status: number; body: unknown };
type Field = { key: string; canonical: string; display: string; source: { kind: string; contact_label?: string } };

/**
 * A receipt check: 'success', 'reverted', null when the node has no receipt yet, or 'unavailable' when the RPCs refused
 * the lookup (rate limit, used-up quota, cross-check with no second answer), so whether it was mined is unknown.
 */
export type ReceiptCheck = (hash: Hex) => Promise<'success' | 'reverted' | 'unavailable' | null>;

/** The token and amount a signed payload moves, or null when it moves none (approvals, unknown calls). */
export function transferOf(payload: unknown): { token: string; amount: bigint } | null {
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

/** "25 USDC (25000000 base units)" → "25 USDC": the history shows what the user read on the confirmation screen. */
const shortAmount = (display: string) => display.replace(/\s*\(\d+ base units\)$/, '');

/**
 * The history entry for a request that was broadcast, or null when nothing was sent (rejected in the wallet, a signer
 * error, or no pending payload). `approved` is the submission as it was on the confirmation screen; `done` is the
 * result of confirming it.
 */
export async function entryFor(approved: Submission, done: Submission, ctx: { chain_id: number; account: string; receipt: ReceiptCheck }): Promise<Parameters<HistoryStore['record']>[0] | null> {
  const tx_hash = done.tx_hash;
  const pending = approved.pending;
  const action = approved.resolved?.action;
  if (!tx_hash || !pending || !action) return null;
  const fields = pending.render_model.fields as Field[];
  const field = (k: string) => fields.find((f) => f.key === k);
  const party = field('recipient') ?? field('spender');
  if (!party) return null;
  const moved = transferOf(pending.payload);
  const amountField = field('amount') ?? field('allowance');
  const token = moved?.token ?? (field('token')?.canonical.toLowerCase() ?? 'eth');
  const amount = moved ? moved.amount.toString() : /^\d+$/.test(amountField?.canonical ?? '') ? amountField!.canonical : '0';
  let status: HistoryStatus;
  if (done.post_verified === true) status = 'CONFIRMED';
  else {
    const r = await ctx.receipt(tx_hash).catch(() => null);
    status = r === 'reverted' ? 'FAILED' : r === 'success' ? 'UNVERIFIED' : 'PENDING';
  }
  const label = party.source.kind === 'ADDRESS_BOOK' || party.source.kind === 'ADDRESS_BOOK_FROM_EXTERNAL' ? party.source.contact_label ?? null : null;
  return {
    request_id: approved.request_id,
    chain_id: ctx.chain_id,
    account: ctx.account,
    action,
    token,
    amount,
    amount_display: amountField ? shortAmount(amountField.display) : action === 'REVOKE_APPROVAL' ? 'Revoke' : '',
    counterparty: getAddress(party.canonical),
    counterparty_label: label,
    tx_hash,
    status,
  };
}

const BATCH_ACTION: Readonly<Record<string, string>> = { transfer_native: 'TRANSFER_NATIVE', transfer_erc20: 'TRANSFER_ERC20', approve: 'APPROVE' };

/**
 * Every history entry for a request that was broadcast. A single action is one entry (`entryFor`). A batch is one entry
 * per action, `<request_id>:<n>` in call order, each with its own token and amount: the daily limit counts what each
 * transfer moved (`spentToday` sums transfer and approve entries per token), so a batch uses up the limit as separate requests
 * would. The actions are read from the signed payload (`batchActions`, as [9] decoded them for the screen).
 */
export async function entriesFor(approved: Submission, done: Submission, ctx: { chain_id: number; account: string; receipt: ReceiptCheck }): Promise<Array<NonNullable<Awaited<ReturnType<typeof entryFor>>>>> {
  const pending = approved.pending;
  if (pending?.payload.kind !== 'BATCH') {
    const one = await entryFor(approved, done, ctx);
    return one ? [one] : [];
  }
  const tx_hash = done.tx_hash;
  if (!tx_hash) return [];
  let status: HistoryStatus;
  if (done.post_verified === true) status = 'CONFIRMED';
  else {
    const r = await ctx.receipt(tx_hash).catch(() => null);
    status = r === 'reverted' ? 'FAILED' : r === 'success' ? 'UNVERIFIED' : 'PENDING';
  }
  const items = approved.resolved?.slots.batch ?? [];
  return batchActions(pending.payload.calls).flatMap((a, i) => {
    const action = BATCH_ACTION[a.kind];
    if (!action) return [];
    const asset = items[i]?.asset as { symbol: string; contractAddress?: string; decimals?: number } | null | undefined;
    const sameToken = !!asset && typeof asset.decimals === 'number' && (a.token === 'eth' ? !asset.contractAddress : asset.contractAddress?.toLowerCase() === a.token);
    const amount_display = a.token === 'eth'
      ? `${formatEther(BigInt(a.amount))} ETH`
      : sameToken ? `${formatUnits(BigInt(a.amount), asset!.decimals!)} ${asset!.symbol}` : `${a.amount} base units`;
    return [{
      request_id: `${approved.request_id}:${i + 1}`,
      chain_id: ctx.chain_id,
      account: ctx.account,
      action,
      token: a.token,
      amount: a.amount,
      amount_display,
      counterparty: getAddress(a.counterparty),
      counterparty_label: null,
      tx_hash,
      status,
    }];
  });
}

/**
 * Counterparties this account reached before (R11 repeat payee, R15 address poisoning, R5 known spender): what this app
 * sent, never incoming transfers (address-poisoning dust would otherwise vouch for the attacker). CONFIRMED only: K6
 * matched the mined transaction to what the user approved. An UNVERIFIED send (mined, but K6 failed or never ran) still
 * counts toward the daily limit (`spentToday`), but does not make its counterparty known, so the next payment there is
 * warned about as a first one. PENDING and FAILED never moved funds to anyone.
 */
export function knownCounterparties(entries: ReadonlyArray<Pick<HistoryEntry, 'action' | 'status' | 'counterparty' | 'counterparty_label'>>, actions: readonly string[]): Array<{ label: string; address: string }> {
  return entries
    .filter((e) => actions.includes(e.action) && e.status === 'CONFIRMED')
    .map((e) => ({ label: e.counterparty_label ?? 'an address you paid before', address: e.counterparty }));
}

/** What the page sees of an entry. */
const listed = (e: HistoryEntry, unchecked: boolean) => ({
  request_id: e.request_id, created_at: e.created_at, action: e.action, amount_display: e.amount_display,
  counterparty: e.counterparty, counterparty_label: e.counterparty_label, tx_hash: e.tx_hash, status: e.status,
  // PENDING only because the RPCs refused the receipt lookup on this open, not because the node said "not mined".
  unchecked,
});

export function historyRoutes(storeOf: () => HistoryStore, ctx: { chain_id: number; account: () => string | null; receipt: ReceiptCheck }) {
  return async (path: string): Promise<Reply | null> => {
    if (path !== '/api/history/list') return null;
    const account = ctx.account();
    if (!account) return { status: 200, body: { entries: [] } };
    const store = storeOf();
    // A PENDING entry may have been mined since: ask the node once per open of the list.
    const unchecked = new Set<string>();
    for (const e of store.list(ctx.chain_id, account).filter((x) => x.status === 'PENDING')) {
      const r = await ctx.receipt(e.tx_hash as Hex).catch(() => 'unavailable' as const);
      if (r === 'unavailable') unchecked.add(e.request_id);
      else if (r) store.setStatus(e.request_id, r === 'reverted' ? 'FAILED' : 'UNVERIFIED');
    }
    return { status: 200, body: { entries: store.list(ctx.chain_id, account).map((e) => listed(e, unchecked.has(e.request_id))) } };
  };
}
