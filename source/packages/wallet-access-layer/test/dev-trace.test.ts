import { describe, expect, it } from 'vitest';
import { runWithDevTrace, type DevTraceSink } from '@acl/interfaces/dev-trace';
import { BUILTIN_PROFILES, HardenedLLMClient, runAccessLayer, type SanitizedIntake } from '../src/index.ts';

const ALICE = '0x1111111111111111111111111111111111111111';

/** The "pay this invoice" failure, reduced: the planner says TRANSFER_ERC20 but the asset is native ETH. */
const intake: SanitizedIntake = {
  version: 'I1.v2',
  request_id: 'req-dev-trace',
  turn: 1,
  text: 'send $amt_1 ETH to $contact_1',
  handles: [
    { id: '$amt_1', kind: 'AMOUNT', raw: '0.001', decimal: '0.001', unit: null, label: 'USER' },
    { id: '$contact_1', kind: 'CONTACT', contact_id: 'c_alice', display_label: 'Alice', label: 'ADDRESS_BOOK' },
  ],
  pending_questions: [],
  flags: [],
} as SanitizedIntake;

function planner() {
  const client = new HardenedLLMClient({ profile: BUILTIN_PROFILES['qwen3-1.7b'], apiKey: 'test-key' });
  client.setC4Override(() => ({
    version: 'I2.v2', mode: 'EXECUTE', action: 'TRANSFER_ERC20',
    slots: { recipient: { kind: 'handle', value: '$contact_1' }, amount: { kind: 'handle', value: '$amt_1' }, asset: { kind: 'symbol', value: 'ETH' } },
    ambiguity_flags: [],
  }));
  return client;
}

const run = () => runAccessLayer(intake, [], [], 1, { plannerClient: planner(), configuredChain: 'sepolia', resolverEnv: { addressBook: [{ contact_id: 'c_alice', label: 'Alice', address: ALICE }] } });

describe('developer trace', () => {
  it('records each stage and the source line that raised CONFLICTING_VALUES', async () => {
    const steps: Array<{ stage: string; data: any }> = [];
    const origins: Array<{ kind: string; name: string; where: string }> = [];
    const sink: DevTraceSink = { step: (stage, data) => steps.push({ stage, data }), origin: (kind, name, where) => origins.push({ kind, name, where }) };

    const resolved = await runWithDevTrace(sink, run);

    expect(resolved.resolver_flags).toContain('CONFLICTING_VALUES');
    expect(steps.map((s) => s.stage)).toEqual(expect.arrayContaining(['model', 'planner', 'resolver', 'access_layer.final']));
    expect(steps.find((s) => s.stage === 'planner')!.data.intent.action).toBe('TRANSFER_ERC20');
    const o = origins.find((x) => x.name === 'CONFLICTING_VALUES');
    expect(o?.kind).toBe('resolver_flag');
    expect(o?.where).toMatch(/resolver\.ts:\d+:\d+$/);
  });

  it('changes nothing when no trace is open', async () => {
    const traced = await runWithDevTrace({ step: () => {}, origin: () => {} }, run);
    const plain = await run();
    expect(plain).toEqual(traced);
  });
});
