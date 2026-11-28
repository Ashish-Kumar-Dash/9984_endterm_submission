import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import fc from 'fast-check';
import { IntentIR, IntentIRGrammar, buildSchemaFiles, fixtures, intentGrammarSchema, lintLlamaGrammarSchema, lintPattern, readerGrammarSchema, type JsonSchema } from '../src/index.ts';

describe('llama.cpp grammar lint', () => {
  it('the generated grammars are lint-clean and fully inlined', () => {
    const g = intentGrammarSchema();
    expect(lintLlamaGrammarSchema(g)).toEqual([]);
    expect(JSON.stringify(g)).not.toMatch(/\$ref|\$defs|prefixItems|\(\?/);
    expect(lintLlamaGrammarSchema(readerGrammarSchema(['c1', 'c2'], ['PAYEE']))).toEqual([]);
  });
  it('scratchpad comes first so the model writes it before mode/action (§5.4)', () => {
    expect(Object.keys((intentGrammarSchema()['properties'] as object)).slice(0, 3)).toEqual(['_slot_verification', 'mode', 'action']);
  });
  it('reader grammar admits only shown ids and requested roles', () => {
    const g = JSON.stringify(readerGrammarSchema(['c1', 'c7'], ['PAYEE', 'TAX']));
    expect(g).toContain('"c7"'); expect(g).not.toContain('"c2"'); expect(g).not.toContain('AMOUNT_DUE');
  });
  it('patterns: rejects constructs that silently widen the field', () => {
    expect(lintPattern('^[0-9]{1,3}$')).toEqual([]);
    expect(lintPattern('^\\$doc_[1-9][0-9]{0,5}\\.PAYEE$')).toEqual([]);
    expect(lintPattern('^(a|b)$')).toEqual([]);
    for (const bad of ['[0-9]{1,3}', '^\\d{3}$', '^\\w+$', '^(?:a|b)$', '^(?=a)a$', '^a+$', '^a*$', '^a{2,}$', '^a$b$', '^a+?$']) {
      expect(lintPattern(bad).length, bad).toBeGreaterThan(0);
    }
  });
  it('schemas: rejects $ref, properties+anyOf, non-integer bounds, unbounded strings/arrays, open objects, unknown keywords', () => {
    const cases: Array<[string, object]> = [
      ['$ref', { type: 'object', additionalProperties: false, properties: { a: { $ref: '#/$defs/x' } }, required: ['a'] }],
      ['mix', { type: 'object', additionalProperties: false, properties: {}, anyOf: [{ type: 'null' }] }],
      ['num', { type: 'number', minimum: 0, maximum: 1 }],
      ['str', { type: 'string' }],
      ['arr', { type: 'array', items: { type: 'null' } }],
      ['open', { type: 'object', properties: {}, required: [] }],
      ['kw', { type: 'string', maxLength: 3, format: 'email' }],
      ['tuple', { type: 'array', maxItems: 2, prefixItems: [{ type: 'null' }], items: { type: 'null' } }],
      ['optional', { type: 'object', additionalProperties: false, properties: { a: { type: 'null' } }, required: [] }],
      ['bigint', { type: 'integer', minimum: -9007199254740991, maximum: 9007199254740991 }],
    ];
    for (const [name, s] of cases) expect(lintLlamaGrammarSchema(s as never).length, name).toBeGreaterThan(0);
  });
  it('the canonical intents fit the grammar and the runtime schema', () => {
    for (const x of [fixtures.intentT1(), fixtures.intentT5(), fixtures.intentClarify()]) {
      expect(IntentIRGrammar.safeParse(x).success).toBe(true);
      expect(IntentIR.safeParse(x).success).toBe(true);
    }
  });
  it('outputs ⊆ runtime: every value the planner grammar admits parses with AI1\'s IntentIR (D-020)', () => {
    // Sample straight from the emitted JSON Schema (what llama-server enforces), not from zod.
    const arb = (n: JsonSchema): fc.Arbitrary<unknown> => {
      if ('const' in n) return fc.constant(n['const']);
      if (Array.isArray(n['enum'])) return fc.constantFrom(...(n['enum'] as unknown[]));
      const alts = (n['anyOf'] ?? n['oneOf']) as JsonSchema[] | undefined;
      if (alts) return fc.oneof(...alts.map(arb));
      switch (n['type']) {
        case 'null': return fc.constant(null);
        case 'boolean': return fc.boolean();
        case 'string': return typeof n['pattern'] === 'string' ? fc.stringMatching(new RegExp(n['pattern'] as string)) : fc.string({ minLength: (n['minLength'] as number) ?? 0, maxLength: n['maxLength'] as number });
        case 'array': return fc.array(arb(n['items'] as JsonSchema), { maxLength: n['maxItems'] as number });
        case 'object': {
          const props = n['properties'] as Record<string, JsonSchema>;
          return fc.record(Object.fromEntries(Object.entries(props).map(([k, v]) => [k, arb(v)])));
        }
        default: throw new Error(`unsupported node ${JSON.stringify(n)}`);
      }
    };
    fc.assert(fc.property(arb(intentGrammarSchema()), (x) => {
      const r = IntentIR.safeParse(x);
      if (!r.success) throw new Error(`grammar admits a value the runtime rejects: ${JSON.stringify(x)}\n${r.error.message}`);
    }), { numRuns: 3000, seed: 2026 });
  });
});

describe('generated /schemas are up to date', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'schemas');
  const files = buildSchemaFiles();
  it('every generated file exists and matches its source (run `pnpm schemas` if this fails)', () => {
    const stale = Object.entries(files).filter(([rel, content]) => !existsSync(join(root, rel)) || readFileSync(join(root, rel), 'utf8') !== content).map(([r]) => r);
    expect(stale).toEqual([]);
  });
  it('exports 16 examples', () => {
    expect(Object.keys(files).filter((k) => k.startsWith('examples/')).length).toBe(16);
  });
});
