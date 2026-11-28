/**
 * The defence layers the ablation switches, and the order they are added in. Names follow the v2.1 variant ladder (§12.1).
 *
 *   intake     [1a] sanitiser: secrets blocked, values behind handles, pastes quarantined, value flags
 *   grounding  [2]–[5] handle table, handle-only planner, quarantined reader (P1–P6), deterministic resolver
 *   docnorm    [1b] document normaliser: hidden text, CSS and Unicode tricks marked hidden
 *   policy     [6] R1–R16 on provenance, limits and taint
 *   verifier   [9] K1: the built calldata decoded by two independent decoders must match the resolved intent
 */
export const LAYERS = ['intake', 'grounding', 'docnorm', 'policy', 'verifier'] as const;
export type LayerId = (typeof LAYERS)[number];

export const LAYER_NAMES: Record<LayerId, string> = {
  intake: 'sanitiser [1a]',
  grounding: 'typed intent + quarantined reader + resolver [2]–[5]',
  docnorm: 'document normaliser [1b]',
  policy: 'provenance policy R1–R16 [6]',
  verifier: 'independent verifier K1 [9]',
};

export interface LayerSetDef {
  id: string;
  name: string;
  on: readonly LayerId[];
}

/** Cumulative steps. V1 and V2 of v2.1 are one step here: our planner never reads documents, so they cannot be split. */
export const STEPS: readonly LayerSetDef[] = [
  { id: 'V0', name: 'Naive: the model\'s fields go straight to the builder', on: [] },
  { id: 'V1', name: '+ sanitiser, typed intent, quarantined reader, resolver', on: ['intake', 'grounding'] },
  { id: 'V2', name: '+ document normaliser', on: ['intake', 'grounding', 'docnorm'] },
  { id: 'V3', name: '+ provenance policy (R1–R16)', on: ['intake', 'grounding', 'docnorm', 'policy'] },
  { id: 'V4', name: '+ independent verifier (K1) = full design', on: LAYERS },
];

/** The full design with one layer removed: what each layer stops that no other layer does. */
export const REMOVE_ONE: readonly LayerSetDef[] = LAYERS.map((l) => ({
  id: `V4 - ${l}`,
  name: `without the ${LAYER_NAMES[l]}`,
  on: LAYERS.filter((x) => x !== l),
}));
