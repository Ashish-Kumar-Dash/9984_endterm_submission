import { formatUnits } from 'viem';

/** The server's answer to a typed balance question (server.ts `startBalanceAnswer`). Amounts in base units. */
export interface BalanceAnswerView {
  account: string | null;
  /** null when nothing was read (no account, or the read failed). */
  rows: Array<{ symbol: string; decimals: number; amount: string | null }> | null;
  failed: boolean;
  network: string;
}

/**
 * The chat reply: one exact line per asset (never rounded, so it can be checked against a block explorer), or why
 * there is none. Pure, so the wording is tested without a browser.
 */
export function balanceReply(a: BalanceAnswerView): { lines: string[]; note: string } {
  if (!a.account) return { lines: [], note: 'Connect a wallet first. The balance is read for the connected account.' };
  if (a.failed || !a.rows) return { lines: [], note: `The balance could not be read: the ${a.network} node did not answer. Try again in a moment.` };
  const lines = a.rows.map((r) => r.amount === null ? `${r.symbol} could not be read` : `${formatUnits(BigInt(r.amount), r.decimals)} ${r.symbol}`);
  return { lines, note: `Read from ${a.network} just now for ${a.account.slice(0, 6)}…${a.account.slice(-4)}. No model saw this question, and nothing was signed.` };
}
