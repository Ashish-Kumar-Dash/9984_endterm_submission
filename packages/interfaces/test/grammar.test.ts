import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IntentIR, buildSchemaFiles, fixtures, intentGrammarSchema, lintLlamaGrammarSchema, lintPattern, readerGrammarSchema } from '../src/index.ts';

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
  it('every grammar-valid example is still checked by the full zod schema', () => {
    // The grammar cannot express cross-field rules; IntentIR must catch them after decoding.
    const x = fixtures.intentT1(); x.mode = 'EXPLAIN';
    expect(IntentIR.safeParse(x).success).toBe(false);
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
