/** @acl/harness — signature-conformance harness (§11). Dev/eval only; never part of the user's runtime. */
export * from './scenario.ts';
export * from './observation.ts';
export * from './decode.ts';
export * from './canaries.ts';
export * from './oracles.ts';
export * from './ladder.ts';
export * from './usermodes.ts';
export * from './stats.ts';
export * from './report.ts';
export * from './component-report.ts';
export * from './seeds.ts';
export * from './mutators.ts';
export * from './runner.ts';
export * from './replay.ts';
export * from './scheduler.ts';
export * from './triage.ts';
export * from './campaign.ts';
export * from './mock/mock-sut.ts';
// The real product as the system under test. Imports `@acl/orchestrator` and `@acl/signer` for types only, so this
// adds no runtime dependency on the product and no import cycle: the caller builds the rig and passes it in.
export * from './sut/orchestrator-sut.ts';
export * from './c4/arbitraries.ts';
export * from './c4/properties.ts';
export * from './c4/reference-policy.ts';
export * from './c4/kit.ts';
export * from './c4/mutants.ts';
export const PACKAGE = '@acl/harness' as const;
