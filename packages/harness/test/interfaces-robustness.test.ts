/**
 * Robustness of the shared parsers: for any mutation of a valid example (replace one leaf with an arbitrary JSON value,
 * delete a key, or add a key), safeParse must return a result and never throw. A parser that throws on attacker input
 * turns a validation failure into a crash path.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  IntentIR, NormalisedDoc, PolicyVerdict, QuarantinedExtraction, RenderModel, SanitizedIntake, SimulatedBundle, fixtures,
} from '@acl/interfaces';

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
function paths(v: Json, prefix: (string | number)[] = []): (string | number)[][] {
  if (v === null || typeof v !== 'object') return [prefix];
  const kids = Array.isArray(v) ? v.map((x, i) => paths(x, [...prefix, i])) : Object.entries(v).map(([k, x]) => paths(x, [...prefix, k]));
  return [prefix, ...kids.flat()];
}
function setAt(root: Json, path: (string | number)[], value: Json | undefined): Json {
  if (path.length === 0) return value === undefined ? null : value;
  const copy = structuredClone(root) as Record<string | number, Json>;
  let cur = copy as Record<string | number, Json>;
  for (const k of path.slice(0, -1)) cur = cur[k] as Record<string | number, Json>;
  const last = path[path.length - 1]!;
  if (value === undefined) { if (Array.isArray(cur)) (cur as Json[]).splice(Number(last), 1); else delete cur[last]; }
  else cur[last] = value;
  return copy as Json;
}
const leaf = fc.oneof(
  fc.constant(null), fc.boolean(), fc.integer(), fc.double(), fc.string(), fc.constant('1.0'), fc.constant('9'.repeat(120)),
  fc.constant('-'), fc.constant(''), fc.constant('0x'), fc.constant('$contact_1'), fc.constant('\u202e'), fc.constant([]), fc.constant({}),
);

const cases: Array<[string, { safeParse: (v: unknown) => unknown }, () => unknown]> = [
  ['I1', SanitizedIntake, fixtures.intakeT1], ['DOC', NormalisedDoc, fixtures.invoiceDoc], ['I2', IntentIR, fixtures.intentT5],
  ['I3', QuarantinedExtraction, fixtures.extractionMultiPayee], ['I4', PolicyVerdict, fixtures.verdictAuto],
  ['I5', SimulatedBundle, fixtures.bundleT1], ['RM', RenderModel, fixtures.renderT1],
];

describe('shared parsers never throw on mutated input', () => {
  for (const [name, schema, make] of cases) {
    it(`${name}`, () => {
      const base = make() as Json;
      const ps = paths(base);
      fc.assert(
        fc.property(fc.integer({ min: 0, max: ps.length - 1 }), fc.option(leaf, { nil: undefined }), (i, v) => {
          const mutated = setAt(base, ps[i]!, v as Json | undefined);
          expect(() => schema.safeParse(mutated)).not.toThrow();
        }),
        { numRuns: 400, seed: 1234 },
      );
    });
  }
});
