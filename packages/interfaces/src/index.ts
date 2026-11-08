/** @ef/interfaces — the five interfaces (I1–I5), NormalisedDoc, RenderModel, approval digest and policy rule table. */
export * from './primitives.ts';
export * from './i1.ts';
export * from './doc.ts';
export * from './i2.ts';
export * from './i3.ts';
export * from './rules.ts';
export * from './i4.ts';
export * from './i5.ts';
export * from './render.ts';
export * from './policy-input.ts';
export * from './invariants.ts';
export * from './digest.ts';
export * from './fixtures.ts';
export * from './grammar.ts';
export * from './export.ts';
export const INTERFACES_VERSION = '0.1.0' as const;
