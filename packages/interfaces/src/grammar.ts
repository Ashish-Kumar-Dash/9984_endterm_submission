/**
 * llama-server output grammars (JSON Schema → GBNF) and a lint for constructs the converter drops or widens (D-003).
 *
 * Verified against llama.cpp master `common/json-schema-to-grammar.cpp` on 2026-11-07; the lint is deliberately more
 * conservative than master so it also holds on older pinned builds (AI1 re-verifies on the pinned commit). Findings:
 * - an unsupported regex construct does not fail: the field silently becomes "any string" (warning only);
 * - when a string has `pattern`, `maxLength` is ignored, so the pattern itself must bound the length;
 * - only these escapes are understood: \^ \$ \. \[ \] \( \) \| \{ \} \* \+ \? \t \r \n \\ \" \- \xHH \uHHHH;
 *   class shorthands such as \d \w \s \b widen the field;
 * - lookarounds / named groups / inline flags are unsupported; `(?:` is accepted on master but not on older builds;
 * - older builds: nested $ref broken, properties cannot be mixed with anyOf/oneOf, min/max only on integers,
 *   prefixItems broken, no patternProperties, unsupported keywords are skipped silently.
 */
import { z } from 'zod';
import { IntentIRGrammar } from './i2-grammar.ts';
import { readerOutputSchema, type Role } from './i3.ts';

export type JsonSchema = { [k: string]: unknown };

/** Keywords the lint accepts in a grammar schema. Anything else is reported (it would be skipped silently). */
const ALLOWED_KEYWORDS = new Set([
  'type', 'properties', 'required', 'additionalProperties', 'items', 'minItems', 'maxItems', 'enum', 'const',
  'anyOf', 'oneOf', 'pattern', 'minLength', 'maxLength', 'minimum', 'maximum', 'description', 'title',
]);
const SUPPORTED_ESCAPE = /^\\(?:[\^$.[\]()|{}*+?trn\\"-]|x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4})/;

export type LintIssue = { path: string; problem: string };

/** Lint one regex for the llama.cpp pattern converter. */
export function lintPattern(pattern: string): string[] {
  const out: string[] = [];
  if (!pattern.startsWith('^') || !pattern.endsWith('$') || pattern.length < 2) out.push('pattern must be anchored with ^…$');
  const body = pattern.slice(1, -1);
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (c === '\\') {
      const m = SUPPORTED_ESCAPE.exec(body.slice(i));
      if (!m) { out.push(`unsupported escape ${body.slice(i, i + 2)} (field would accept any string)`); i++; continue; }
      i += m[0].length - 1;
    } else if (c === '(' && body[i + 1] === '?') {
      out.push('group syntax (? … ) is not portable; use a plain group');
    } else if ((c === '^' || c === '$')) {
      out.push('anchor inside the pattern');
    } else if (c === '*' || c === '+') {
      out.push(`unbounded quantifier ${c}: maxLength is ignored when a pattern is present`);
    } else if (c === '{') {
      const m = /^\{(\d+)(,(\d*))?\}/.exec(body.slice(i));
      if (!m) out.push('malformed {} quantifier');
      else if (m[2] !== undefined && m[3] === '') out.push('unbounded {n,} quantifier: maxLength is ignored when a pattern is present');
      if (m) i += m[0].length - 1;
    } else if (c === '?' && (body[i + 1] === '?' || body[i + 1] === '+')) {
      out.push('lazy/possessive quantifiers are unsupported');
    }
  }
  return out;
}

/** Lint a JSON Schema for use as a llama-server grammar. Empty result = safe to use. */
export function lintLlamaGrammarSchema(schema: JsonSchema): LintIssue[] {
  const issues: LintIssue[] = [];
  const walk = (node: unknown, path: string, root: boolean) => {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) { issues.push({ path, problem: 'schema node must be an object' }); return; }
    const n = node as JsonSchema;
    for (const k of Object.keys(n)) {
      if (k === '$schema' && root) continue;
      if (!ALLOWED_KEYWORDS.has(k)) issues.push({ path, problem: `keyword "${k}" is unsupported or skipped silently` });
    }
    const alts = (n['anyOf'] ?? n['oneOf']) as unknown[] | undefined;
    if (alts !== undefined) {
      if (n['properties'] !== undefined) issues.push({ path, problem: 'properties mixed with anyOf/oneOf in one node' });
      if (!Array.isArray(alts) || alts.length === 0) issues.push({ path, problem: 'empty anyOf/oneOf' });
      else alts.forEach((a, i) => walk(a, `${path}/${n['anyOf'] ? 'anyOf' : 'oneOf'}/${i}`, false));
      return;
    }
    if ('const' in n || 'enum' in n) return;
    const t = n['type'];
    if (t === undefined) { issues.push({ path, problem: 'node has no type (would accept anything)' }); return; }
    if (Array.isArray(t)) { issues.push({ path, problem: 'type arrays are not portable; use anyOf' }); return; }
    if ((n['minimum'] !== undefined || n['maximum'] !== undefined) && t !== 'integer') issues.push({ path, problem: 'minimum/maximum only supported on integers' });
    switch (t) {
      case 'object': {
        if (n['additionalProperties'] !== false) issues.push({ path, problem: 'objects must set additionalProperties: false' });
        const props = (n['properties'] ?? {}) as Record<string, unknown>;
        const req = new Set((n['required'] as string[] | undefined) ?? []);
        for (const [k, v] of Object.entries(props)) {
          if (!req.has(k)) issues.push({ path: `${path}/properties/${k}`, problem: 'optional property: make it required and nullable (stable key order and presence)' });
          walk(v, `${path}/properties/${k}`, false);
        }
        break;
      }
      case 'array':
        if (typeof n['maxItems'] !== 'number') issues.push({ path, problem: 'arrays must be bounded (maxItems)' });
        walk(n['items'], `${path}/items`, false);
        break;
      case 'string':
        if (typeof n['pattern'] === 'string') for (const p of lintPattern(n['pattern'])) issues.push({ path, problem: p });
        else if (typeof n['maxLength'] !== 'number') issues.push({ path, problem: 'strings must be bounded (maxLength or a bounded pattern)' });
        break;
      case 'integer': {
        const lo = n['minimum'] as number | undefined, hi = n['maximum'] as number | undefined;
        if (lo === undefined || hi === undefined || hi - lo > 1e6) issues.push({ path, problem: 'integers must have a small explicit range (grammar size)' });
        break;
      }
      case 'boolean': case 'null': break;
      default: issues.push({ path, problem: `type ${String(t)} not allowed in grammars` });
    }
  };
  walk(schema, '#', true);
  return issues;
}

function toGrammar(s: z.ZodType): JsonSchema {
  const js = z.toJSONSchema(s, { io: 'output', unrepresentable: 'throw' }) as JsonSchema;
  const issues = lintLlamaGrammarSchema(js);
  if (issues.length) throw new Error(`grammar lint failed:\n${issues.map((i) => `  ${i.path}: ${i.problem}`).join('\n')}`);
  return js;
}

/** Grammar for the planner (AI1). Generated from `IntentIRGrammar`; AI1's `IntentIR` is re-checked after decoding. */
export const intentGrammarSchema = (): JsonSchema => toGrammar(IntentIRGrammar);
/** Per-call grammar for the quarantined reader (AI2): closed enum of shown candidate ids and requested roles. */
export const readerGrammarSchema = (candidateIds: readonly string[], roles: readonly Role[]): JsonSchema =>
  toGrammar(readerOutputSchema(candidateIds as [string, ...string[]], roles as [Role, ...Role[]]));
