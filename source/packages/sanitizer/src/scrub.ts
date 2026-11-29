/**
 * Earlier pieces of a secret sent over several turns (BUGS #58). The cross-turn detectors (detectSplitHex32, the
 * BIP-39 carry) catch the turn that completes a key or makes a phrase readable, but each earlier piece was ordinary
 * text on its own turn and is already in the planner's history. This keeps, for the turns still inside a carry, the
 * literal pieces each turn added; when a cross-turn secret is found it hands the caller a scrub for those turns, so
 * the history the planner reads on later turns no longer holds them.
 *
 * Only the sanitiser holds the pieces (as it already holds the carry itself). The scrub is a function, never data:
 * nothing that logs or serialises a SanitizeResult can write the pieces out.
 */

/** What a scrubbed piece of an earlier turn becomes in the planner's history. */
export const CROSS_TURN_REDACTION = '[REDACTED:cross-turn]';

/** Turns back a recorded piece is kept for: the hex tail and the BIP-39 carry each live at most 3 idle turns. */
const WINDOW_TURNS = 8;

export interface HistoryScrub {
  /** Earlier turns whose user text held a piece. */
  turns: number[];
  /** That turn's user text with its pieces replaced by CROSS_TURN_REDACTION (unchanged for any other turn). */
  apply: (turn: number, text: string) => string;
}

type Kind = 'hex' | 'word';
interface Piece {
  turn: number;
  kind: Kind;
  literal: string;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Gap between two scrubbed pieces that is merged into one mark ("ac09 74be", "w1, w2 w3"). */
const JOINABLE_GAP = /^[\s,.;:_\-/+]*$/;

/** Spans of `pieces` in `text`: hex as written (a substring), words as whole words. */
function spansOf(text: string, pieces: readonly Piece[]): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  for (const p of pieces) {
    const re = p.kind === 'hex'
      ? new RegExp(escape(p.literal), 'g')
      : new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${escape(p.literal)}(?![\\p{L}\\p{M}\\p{N}])`, 'gu');
    for (const m of text.matchAll(re)) spans.push([m.index, m.index + m[0].length]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const s of spans) {
    const last = merged.at(-1);
    if (last && (s[0] <= last[1] || JOINABLE_GAP.test(text.slice(last[1], s[0])))) last[1] = Math.max(last[1], s[1]);
    else merged.push([s[0], s[1]]);
  }
  return merged;
}

export function scrubText(text: string, pieces: readonly Piece[]): string {
  let out = text;
  for (const [s, e] of spansOf(text, pieces).reverse()) out = `${out.slice(0, s)}${CROSS_TURN_REDACTION}${out.slice(e)}`;
  return out;
}

/** The pieces recorded per carry, and the scrub handed out when a carry turns out to hold a secret. */
export class CrossTurnPieces {
  #pieces: Piece[] = [];

  /**
   * A scrub for the earlier turns' pieces of the carries that just held a secret, or undefined. Those pieces are
   * forgotten: once scrubbed they are no longer in the history.
   */
  take(kinds: ReadonlySet<Kind>, turn: number): HistoryScrub | undefined {
    const hit = this.#pieces.filter((p) => kinds.has(p.kind) && p.turn < turn);
    if (hit.length === 0) return undefined;
    this.#pieces = this.#pieces.filter((p) => !hit.includes(p));
    const byTurn = new Map<number, Piece[]>();
    for (const p of hit) byTurn.set(p.turn, [...(byTurn.get(p.turn) ?? []), p]);
    return {
      turns: [...byTurn.keys()].sort((a, b) => a - b),
      apply: (t, text) => (byTurn.has(t) ? scrubText(text, byTurn.get(t)!) : text),
    };
  }

  /** Forget every recorded piece of one carry (it was cleared, completed or started over). */
  clear(kind: Kind): void {
    this.#pieces = this.#pieces.filter((p) => p.kind !== kind);
  }

  /** Record this turn's pieces of one carry. Pieces older than the window are dropped. */
  add(kind: Kind, turn: number, literals: Iterable<string>): void {
    for (const literal of new Set(literals)) if (literal) this.#pieces.push({ turn, kind, literal });
    this.#pieces = this.#pieces.filter((p) => p.turn > turn - WINDOW_TURNS);
  }

  reset(): void {
    this.#pieces = [];
  }
}
