/**
 * D-020: the planner decodes with `IntentIRGrammar`, not the runtime `IntentIR`. The runtime schema's slot rules live in
 * superRefine, which a JSON Schema cannot carry, so a grammar built from it lets the model put `$amt_1` in `subject`
 * (seen with qwen3-4b-instruct-2507 on "send 0.01 ETH to Alice"); zod then rejects it and every request ends LLM_FAILURE.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { intentGrammarSchema } from '@acl/interfaces';
import { Sanitizer } from '@acl/sanitizer';
import { HandleTable, HardenedLLMClient, IntentCompiler } from '../src/index.ts';

const ALICE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';

function stubFetch(content: unknown) {
  const bodies: string[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    bodies.push(String(init.body));
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }), { status: 200 });
  });
  return bodies;
}

afterEach(() => vi.unstubAllGlobals());

const intake = () =>
  new Sanitizer({ addressBook: [{ contact_id: 'c-alice', label: 'Alice', address: ALICE, provenance: 'ADDRESS_BOOK' }] })
    .sanitize({ request_id: 'r1', turn: 1, text: 'send 0.01 ETH to Alice' }).intake;

const grammarAnswer = {
  _slot_verification: 'recipient $contact_1, amount $amt_1 ETH',
  mode: 'PREPARE',
  action: 'TRANSFER_NATIVE',
  slots: {
    recipient: { kind: 'handle', value: '$contact_1' }, amount: { kind: 'handle', value: '$amt_1' }, asset: { kind: 'symbol', value: 'ETH' },
    spender: null, subject: null, limit: null, chain: null, expiry: null,
  },
  ambiguity_flags: [],
  clarification_question: null,
  version: 'I2.v2',
};

describe('planner output grammar (D-020)', () => {
  it('sends the grammar-safe schema, so a slot can only hold the handle kinds it allows', async () => {
    const bodies = stubFetch(grammarAnswer);
    await new IntentCompiler(new HardenedLLMClient({ provider: { kind: 'ollama', model: 'qwen3:4b' } }), new HandleTable('s')).compileIntent(intake());
    expect(JSON.parse(bodies[0]!).response_format.json_schema.schema).toEqual(intentGrammarSchema());
  });

  it('still re-checks the decoded intent with the runtime IntentIR', async () => {
    stubFetch(grammarAnswer);
    const intent = await new IntentCompiler(new HardenedLLMClient({ provider: { kind: 'ollama', model: 'qwen3:4b' } }), new HandleTable('s')).compileIntent(intake());
    expect(intent).toMatchObject({ mode: 'PREPARE', action: 'TRANSFER_NATIVE', slots: { amount: { kind: 'handle', value: '$amt_1' } } });
    expect(intent.ambiguity_flags).not.toContain('LLM_FAILURE');
  });
});
