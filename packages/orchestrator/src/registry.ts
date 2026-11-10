/**
 * Component registry (walking skeleton). `config/components.json` says, per component, "stub" or "real", so each owner can
 * swap in their package with one line and the pipeline keeps running. Anything a stub produced is logged with `stub: true`.
 */
import type { AssertionSpec, IntentIR, SanitizedIntake, SimulatedBundle, UnsignedPayload } from '@acl/interfaces';
import type { ResolvedIntentLike } from '@acl/resolver-bridge';
import type { Hex } from 'viem';

/** What AI1's resolver returns, including the details the UI shows for a look-alike (R15, v2.1 M9). */
export type Resolved = ResolvedIntentLike & {
  lookalike_details?: { resembled_label?: string | undefined; resembled_address: string; message?: string | undefined; address_book_link: string } | undefined;
};

export interface SanitizeInput {
  request_id: string;
  turn: number;
  text: string;
  /** Character ranges the UI saw pasted (v2.1 M3). */
  pasted_spans?: ReadonlyArray<[number, number]>;
}

export interface Components {
  /** [1a] AI2 */
  sanitizer: (input: SanitizeInput) => SanitizedIntake;
  /** [3] AI1 */
  planner: (intake: SanitizedIntake) => IntentIR;
  /** [5] AI1 */
  resolver: (intent: IntentIR, intake: SanitizedIntake) => Resolved;
  /** [8] BC2. Null means simulation-only. */
  assertions: (resolved: Resolved) => AssertionSpec | null;
  /** [7] BC1. Null means this action cannot be built. */
  builder: (resolved: Resolved, from: string) => UnsignedPayload | null;
  /** [9] BC1 */
  verifier: (payload: UnsignedPayload, spec: AssertionSpec | null, resolved: Resolved) => SimulatedBundle;
  /** K6, BC1: did the mined transaction match the verified payload? */
  postVerify: (payload: UnsignedPayload, txHash: Hex) => Promise<boolean>;
}

export const COMPONENT_NAMES = ['sanitizer', 'planner', 'resolver', 'assertions', 'builder', 'verifier', 'postVerify'] as const satisfies ReadonlyArray<keyof Components>;
export type ComponentName = (typeof COMPONENT_NAMES)[number];
export type ComponentConfig = Record<ComponentName, 'stub' | 'real'>;

export interface Registry {
  components: Components;
  isStub(name: ComponentName): boolean;
}

/** Throws on a config that names no choice for a component, or asks for a real one nobody supplied. */
export function createRegistry(config: Readonly<Record<string, unknown>>, stubs: Components, real: Partial<Components> = {}): Registry {
  const unknown = Object.keys(config).filter((k) => !(COMPONENT_NAMES as readonly string[]).includes(k));
  if (unknown.length) throw new Error(`unknown components in config: ${unknown.join(', ')}`);
  const stubbed = new Set<ComponentName>();
  const components = {} as Record<ComponentName, unknown>;
  for (const name of COMPONENT_NAMES) {
    const choice = config[name];
    if (choice !== 'stub' && choice !== 'real') throw new Error(`component ${name} must be "stub" or "real"`);
    if (choice === 'real' && !real[name]) throw new Error(`component ${name} is set to "real" but no implementation was supplied`);
    components[name] = choice === 'real' ? real[name] : stubs[name];
    if (choice === 'stub') stubbed.add(name);
  }
  return { components: components as unknown as Components, isStub: (name) => stubbed.has(name) };
}
