/**
 * Strict alias pass for prompts that leave the device (§5.2 "Remote-inference profile", §9.6).
 *
 * A local model reading the user's words is not a privacy concern (organiser clarification 5); a remote provider is.
 * Before any request reaches a remote or closed model, every message is rewritten:
 *   - a secret (seed phrase, private key, xprv, keystore, registry secret) blocks the request outright;
 *   - addresses, long hex values, ENS names, email addresses, URLs and numbers become stable aliases (<ADDR_1>, ...);
 *   - names the caller marks as sensitive (address-book labels) become <NAME_n>.
 * The same value always gets the same alias within one request, so the model can still tell two payees apart, and the
 * alias table stays on this machine for the preview. What the model selects is a handle or a candidate id, never one of
 * these values, so the aliases cost the pipeline nothing it needs.
 *
 * Single digits stay: they carry little information ("Turn 2", "line 3") and the prompts rely on them.
 */
import { containsSecret } from '@acl/sanitizer';
import type { LLMMessage } from './llm.ts';

export const ALIAS_KINDS = ['ADDR', 'HEX', 'ENS', 'EMAIL', 'URL', 'NAME', 'NUM'] as const;
export type AliasKind = (typeof ALIAS_KINDS)[number];

export interface AliasEntry {
  alias: string;
  kind: AliasKind;
  /** The original text. Shown only in the local preview; never sent. */
  value: string;
}

export interface AliasResult {
  messages: LLMMessage[];
  aliases: AliasEntry[];
}

export class EgressBlockedError extends Error {
  constructor(reason: string) {
    super(`Remote model request blocked: ${reason}`);
    this.name = 'EgressBlockedError';
  }
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Whitespace in the reader's spotlighting windows is the datamark '^', so names may be joined by either. */
const SEP = '[\\s^]+';

/** Patterns in the order they apply: longer, more specific shapes first so a later rule never splits an earlier one. */
const PATTERNS: ReadonlyArray<readonly [AliasKind, RegExp]> = [
  ['URL', /\bhttps?:\/\/[^\s^"'<>)\]]+/gi],
  ['EMAIL', /\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g],
  ['ADDR', /(?<![0-9a-fA-F])0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g],
  // Any other 0x value of 8+ hex digits (hashes, calldata, signatures), and bare 64-hex runs.
  ['HEX', /(?<![0-9a-fA-F])(?:0x[0-9a-fA-F]{8,}|[0-9a-fA-F]{64})(?![0-9a-fA-F])/g],
  ['ENS', /(?<![\p{L}\p{N}_.$-])(?:[\p{L}\p{N}_-]+\.)+eth(?![\p{L}\p{N}_-])/giu],
  // Two or more digits, or any digit group with a separator. Not inside a handle ($amt_12), an id (c12) or an alias.
  ['NUM', /(?<![\p{L}\p{N}_$<])(?:\d[\d,.']*\d|\d{2,})(?![\p{L}\p{N}_>])/gu],
];

/**
 * Rewrites `messages` for a remote provider. Throws EgressBlockedError if any message holds a secret.
 * `sensitiveTerms` are extra strings to hide (contact labels); matching is whole-word and case-insensitive.
 */
export function aliasForRemote(messages: readonly LLMMessage[], sensitiveTerms: readonly string[] = []): AliasResult {
  for (const m of messages) {
    if (containsSecret(m.content)) throw new EgressBlockedError('a message contains a secret');
  }

  const byKey = new Map<string, AliasEntry>();
  const counters = new Map<AliasKind, number>();
  const aliasFor = (kind: AliasKind, value: string): string => {
    const key = `${kind}|${kind === 'NAME' || kind === 'ADDR' || kind === 'HEX' || kind === 'ENS' || kind === 'EMAIL' ? value.toLowerCase() : value}`;
    const hit = byKey.get(key);
    if (hit) return hit.alias;
    const n = (counters.get(kind) ?? 0) + 1;
    counters.set(kind, n);
    const entry: AliasEntry = { alias: `<${kind}_${n}>`, kind, value };
    byKey.set(key, entry);
    return entry.alias;
  };

  // Longest names first, so "Acme Supplies Ltd" is not hidden as "<NAME_1> Ltd".
  const names = [...new Set(sensitiveTerms.map((t) => t.trim()).filter((t) => t.length >= 2))].sort((a, b) => b.length - a.length);
  const namePatterns = names.map((name) => {
    const body = name.split(/\s+/).map(escapeRegExp).join(SEP);
    return [name, new RegExp(`(?<![\\p{L}\\p{N}_])${body}(?![\\p{L}\\p{N}_])`, 'giu')] as const;
  });

  const rewrite = (text: string): string => {
    let out = text;
    for (const [name, re] of namePatterns) out = out.replace(re, () => aliasFor('NAME', name));
    for (const [kind, re] of PATTERNS) out = out.replace(re, (v) => aliasFor(kind, v));
    return out;
  };

  return {
    messages: messages.map((m) => ({ role: m.role, content: rewrite(m.content) })),
    aliases: [...byKey.values()],
  };
}
