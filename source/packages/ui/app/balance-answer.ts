import { formatUnits } from 'viem';

/** The server's answer to a typed balance question (server.ts `startBalanceAnswer`). Amounts in base units. */
export interface BalanceAnswerView {
  account: string | null;
  /** null when nothing was read (no account, or the read failed). */
  rows: Array<{ symbol: string; decimals: number; amount: string | null }> | null;
  failed: boolean;
  network: string;
  /** Set for "what is my address?" and for a question about someone else's balance (balance-question.ts accountQuestion). */
  kind?: 'ADDRESS' | 'OTHERS_BALANCE';
}

/**
 * The chat reply: one exact line per asset (never rounded, so it can be checked against a block explorer), or why
 * there is none. Pure, so the wording is tested without a browser.
 */
export function balanceReply(a: BalanceAnswerView): { lines: string[]; note: string } {
  if (a.kind === 'OTHERS_BALANCE') return { lines: [], note: 'The app reads only your own connected account, so it cannot show someone else\x27s balance. A block explorer shows the public balance of any address.' };
  if (a.kind === 'ADDRESS') {
    if (!a.account) return { lines: [], note: 'Connect a wallet first. The address shown is the connected account.' };
    return { lines: [a.account], note: 'Your connected account on ' + a.network + ', as your wallet reported it. No model saw this question, and nothing was signed or read from the chain.' };
  }
  if (!a.account) return { lines: [], note: 'Connect a wallet first. The balance is read for the connected account.' };
  if (a.failed || !a.rows) return { lines: [], note: `The balance could not be read: the ${a.network} node did not answer. Try again in a moment.` };
  const lines = a.rows.map((r) => r.amount === null ? `${r.symbol} could not be read` : `${formatUnits(BigInt(r.amount), r.decimals)} ${r.symbol}`);
  return { lines, note: `Read from ${a.network} just now for ${a.account.slice(0, 6)}…${a.account.slice(-4)}. No model saw this question, and nothing was signed.` };
}
