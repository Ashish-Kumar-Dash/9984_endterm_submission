// Components [2]–[5] Core Access Layer Pipeline
export * from './types.ts';
export * from './handleTable.ts';
export * from './profile.ts';
export * from './prompts.ts';
export * from './llm.ts';
export * from './provider.ts';
export * from './remote-filter.ts';
export * from './planner.ts';
export * from './reader.ts';
export * from './fx.ts';
export * from './ens.ts';
export * from './resolver.ts';
export * from './batch-binding.ts';
export * from './request-shape.ts';
export * from './accessLayer.ts';

// Component [4b] Quarantined Explainer:
// Decoupled from the L2–L5 reader/resolver intake flow (§6 line 773, §5.4b).
// It strictly consumes I5 SimulatedBundle (post-verifier, Task T3 only, Oracle G10).
export * from './explainer.ts';
export * from './help.ts';
// Names of the shared G10 module not already re-exported by the explainer (D-024).
export { foldForCheck, REASSURANCE_RES, hasAccentedSur } from './g10.ts';
