import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Sanitizer } from '@acl/sanitizer';
import {
  EgressBlockedError,
  EgressDeclinedError,
  HardenedLLMClient,
  HandleTable,
  IntentCompiler,
  aliasForRemote,
  resolveProvider,
  type EgressPreview,
} from '../src/index.ts';

const ALICE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const BOB = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const SEED = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const Out = z.strictObject({ ok: z.boolean() });

/** A fetch stub that records every call and answers like an OpenAI-compatible server. */
function stubFetch(content: unknown = { ok: true }) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }), { status: 200 });
  });
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe('provider setting', () => {
  it('defaults to llama-server on 127.0.0.1:8080 and keeps its API key mandatory', () => {
    expect(resolveProvider({ kind: 'llamacpp', apiKey: 'k' })).toEqual({
      kind: 'llamacpp',
      endpoint: 'http://127.0.0.1:8080/v1/chat/completions',
      apiKey: 'k',
      leavesDevice: false,
    });
    expect(() => resolveProvider({ kind: 'llamacpp' })).toThrow(/apiKey is mandatory/);
  });

  it('runs Ollama locally only, with a model name and no key', () => {
    expect(resolveProvider({ kind: 'ollama', model: 'qwen3:4b' })).toMatchObject({
      endpoint: 'http://127.0.0.1:11434/api/chat',
      leavesDevice: false,
    });
    expect(() => resolveProvider({ kind: 'ollama' })).toThrow(/model name/);
    expect(() => resolveProvider({ kind: 'ollama', model: 'm', baseUrl: 'http://10.0.0.5:11434' })).toThrow(/127\.0\.0\.1/);
  });

  it('marks a remote provider as leaving the device and requires TLS, a model and a key', () => {
    expect(resolveProvider({ kind: 'remote', baseUrl: 'https://api.example.com/v1/', apiKey: 'k', model: 'm' })).toEqual({
      kind: 'remote',
      endpoint: 'https://api.example.com/v1/chat/completions',
      apiKey: 'k',
      model: 'm',
      leavesDevice: true,
    });
    expect(() => resolveProvider({ kind: 'remote', baseUrl: 'http://api.example.com', apiKey: 'k', model: 'm' })).toThrow(/https/);
    expect(() => resolveProvider({ kind: 'remote', baseUrl: 'https://api.example.com', apiKey: 'k' })).toThrow(/model/);
    expect(() => resolveProvider({ kind: 'remote', baseUrl: 'https://api.example.com', model: 'm' })).toThrow(/apiKey/);
  });

  it('allows a remote relay on this machine over http without a key (e.g. a zkAPI client), still as leaving the device', () => {
    expect(resolveProvider({ kind: 'remote', baseUrl: 'http://127.0.0.1:9000', model: 'm' })).toMatchObject({ leavesDevice: true });
  });

  it('a strict client cannot be built without an approval callback', () => {
    expect(() => new HardenedLLMClient({ provider: { kind: 'remote', baseUrl: 'https://api.example.com', apiKey: 'k', model: 'm' } })).toThrow(
      /approveEgress/,
    );
    expect(() => new HardenedLLMClient({ apiKey: 'k', privacy: 'strict' })).toThrow(/approveEgress/);
  });

  it('the "local model only" setting refuses a remote provider, including a local relay', () => {
    const approveEgress = async () => true;
    expect(() => new HardenedLLMClient({ localOnly: true, approveEgress, provider: { kind: 'remote', baseUrl: 'https://api.example.com', apiKey: 'k', model: 'm' } })).toThrow(/local model only/);
    expect(() => new HardenedLLMClient({ localOnly: true, approveEgress, provider: { kind: 'remote', baseUrl: 'http://127.0.0.1:9000', model: 'm' } })).toThrow(/local model only/);
    expect(() => new HardenedLLMClient({ localOnly: true, apiKey: 'k' })).not.toThrow();
    expect(() => new HardenedLLMClient({ localOnly: true, provider: { kind: 'ollama', model: 'qwen3:4b' } })).not.toThrow();
  });
});

describe('strict alias pass', () => {
  it('replaces each address, ENS name, number and contact label with a stable alias', () => {
    const { messages, aliases } = aliasForRemote(
      [{ role: 'user', content: `Pay Alice ${ALICE} 1,250.50 USDC, then ${ALICE.toLowerCase()} again, and ${BOB}; vitalik.eth` }],
      ['Alice'],
    );
    expect(messages[0]!.content).toBe('Pay <NAME_1> <ADDR_1> <NUM_1> USDC, then <ADDR_1> again, and <ADDR_2>; <ENS_1>');
    expect(aliases.map((a) => a.kind)).toEqual(['NAME', 'ADDR', 'ADDR', 'ENS', 'NUM']);
  });

  it('leaves handles, candidate ids and single digits alone, so the prompts still work', () => {
    const text = 'Turn 2: send $amt_12 to $contact_1; candidate c12 or c3';
    expect(aliasForRemote([{ role: 'user', content: text }]).messages[0]!.content).toBe(text);
  });

  it('hides a multi-word label inside a datamarked reader window', () => {
    const out = aliasForRemote([{ role: 'user', content: '<<<DATA: From^Acme^Supplies^Ltd [[50.00]] >>>' }], ['Acme Supplies']);
    expect(out.messages[0]!.content).toBe('<<<DATA: From^<NAME_1>^Ltd [[<NUM_1>]] >>>');
  });

  it('blocks the request when a message holds a seed phrase', () => {
    expect(() => aliasForRemote([{ role: 'user', content: `my words are ${SEED}` }])).toThrow(EgressBlockedError);
  });
});

describe('remote requests', () => {
  const remote = (approve: (p: EgressPreview) => boolean | Promise<boolean>) =>
    new HardenedLLMClient({ provider: { kind: 'remote', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test', model: 'gpt-x' }, approveEgress: approve });

  it('sends exactly the body the user approved, with no address or label in it', async () => {
    const calls = stubFetch();
    const seen: EgressPreview[] = [];
    const client = remote((p) => (seen.push(p), true));
    const req = { messages: [{ role: 'user' as const, content: `send to Alice at ${ALICE}` }], schema: Out, channel: 'AI1_PLANNER', sensitiveTerms: ['Alice'] };

    expect((await client.complete(req)).data).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.example.com/v1/chat/completions');
    expect(calls[0]!.init.body).toBe(seen[0]!.body);
    expect(seen[0]!.body).not.toContain(ALICE.slice(2, 10));
    expect(seen[0]!.body).not.toContain('Alice');
    expect(JSON.parse(seen[0]!.body)).toMatchObject({ model: 'gpt-x' });
    expect(seen[0]!.aliases).toEqual([
      { alias: '<NAME_1>', kind: 'NAME', value: 'Alice' },
      { alias: '<ADDR_1>', kind: 'ADDR', value: ALICE },
    ]);
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe('Bearer sk-test');
    // The preview a UI shows first is the same request.
    expect(client.previewRequest(req).body).toBe(seen[0]!.body);
  });

  it('sends nothing when the user declines', async () => {
    const calls = stubFetch();
    await expect(remote(() => false).complete({ messages: [{ role: 'user', content: 'hi' }], schema: Out })).rejects.toBeInstanceOf(EgressDeclinedError);
    expect(calls).toHaveLength(0);
  });

  it('sends nothing and does not ask when a message holds a secret', async () => {
    const calls = stubFetch();
    const approve = vi.fn(() => true);
    await expect(remote(approve).complete({ messages: [{ role: 'user', content: SEED }], schema: Out })).rejects.toBeInstanceOf(EgressBlockedError);
    expect(approve).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it('the planner never shows a remote provider the contact label or the saved address', async () => {
    const calls = stubFetch({
      version: 'I2.v2',
      mode: 'PREPARE',
      action: 'TRANSFER_NATIVE',
      slots: { recipient: { kind: 'handle', value: '$contact_1' }, amount: { kind: 'handle', value: '$amt_1' }, asset: { kind: 'symbol', value: 'ETH' } },
      ambiguity_flags: [],
    });
    const sanitizer = new Sanitizer({ addressBook: [{ contact_id: 'c-alice', label: 'Alice', address: ALICE, provenance: 'ADDRESS_BOOK' }] });
    const { intake } = sanitizer.sanitize({ request_id: 'r1', turn: 1, text: 'send 0.05 ETH to Alice' });
    const compiler = new IntentCompiler(remote(() => true), new HandleTable('s'));
    const intent = await compiler.compileIntent(intake);

    expect(intent.slots.recipient).toEqual({ kind: 'handle', value: '$contact_1' });
    const body = String(calls[0]!.init.body);
    expect(body).not.toContain('Alice');
    expect(body).not.toContain(ALICE.slice(2, 10));
    expect(body).toContain('$contact_1');
  });
});

describe('local providers', () => {
  it('llama-server gets the messages unchanged and needs no approval', async () => {
    const calls = stubFetch();
    const client = new HardenedLLMClient({ apiKey: 'k' });
    await client.complete({ messages: [{ role: 'user', content: `to ${ALICE}` }], schema: Out });
    expect(calls[0]!.url).toBe('http://127.0.0.1:8080/v1/chat/completions');
    expect(String(calls[0]!.init.body)).toContain(ALICE);
    expect(client.getProvider()).toMatchObject({ kind: 'llamacpp', leavesDevice: false, strict: false });
  });

  it('Ollama sends its model name and no Authorization header', async () => {
    const calls = stubFetch();
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ message: { content: JSON.stringify({ ok: true }) } }), { status: 200 });
    });
    const res = await new HardenedLLMClient({ provider: { kind: 'ollama', model: 'qwen3:4b' } }).complete({ messages: [{ role: 'user', content: 'hi' }], schema: Out });
    expect(res.data).toEqual({ ok: true });
    expect(calls[0]!.url).toBe('http://127.0.0.1:11434/api/chat');
    // Ollama's own API: the OpenAI-compatible route ignores num_ctx, so a ~4k-token prompt was cut to 4096.
    expect(JSON.parse(String(calls[0]!.init.body))).toMatchObject({
      model: 'qwen3:4b',
      format: { type: 'object' },
      options: { num_ctx: 8192 },
      keep_alive: '30m',
    });
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it('a local closed-weight model can opt into the strict pass', async () => {
    const calls = stubFetch();
    const approve = vi.fn(() => true);
    await new HardenedLLMClient({ apiKey: 'k', privacy: 'strict', approveEgress: approve }).complete({ messages: [{ role: 'user', content: `to ${ALICE}` }], schema: Out });
    expect(approve).toHaveBeenCalledOnce();
    expect(String(calls[0]!.init.body)).not.toContain(ALICE);
  });
});

describe('thinking switch', () => {
  const req = { messages: [{ role: 'user' as const, content: 'hi' }], schema: z.object({ ok: z.boolean() }) };
  const body = (c: HardenedLLMClient) => JSON.parse(c.previewRequest(req).body) as Record<string, unknown>;

  it('sends nothing unless set, so the model default applies', () => {
    const b = body(new HardenedLLMClient({ provider: { kind: 'ollama', model: 'qwen3:1.7b' } }));
    expect(b).not.toHaveProperty('reasoning_effort');
    expect(b).not.toHaveProperty('think');
    expect(b).not.toHaveProperty('chat_template_kwargs');
  });

  it('turns reasoning off on Ollama and llama-server in their own words', () => {
    expect(body(new HardenedLLMClient({ provider: { kind: 'ollama', model: 'qwen3:1.7b' }, thinking: false })).think).toBe(false);
    expect(body(new HardenedLLMClient({ apiKey: 'k', thinking: false })).chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(body(new HardenedLLMClient({ provider: { kind: 'ollama', model: 'qwen3:1.7b' }, thinking: true }))).not.toHaveProperty('think');
  });
});

describe('planner grammar (D-020)', () => {
  it('constrains decoding with IntentIRGrammar, so a slot only admits its own handle kinds', async () => {
    const { IntentCompiler, HandleTable } = await import('../src/index.ts');
    const { intentGrammarSchema } = await import('@acl/interfaces');
    const client = new HardenedLLMClient({ provider: { kind: 'ollama', model: 'qwen3:1.7b' } });
    let body = '';
    vi.stubGlobal('fetch', async (_u: string, init: { body: string }) => {
      body = init.body;
      return new Response(JSON.stringify({ message: { content: '{}' } }));
    });
    try {
      await new IntentCompiler(client, new HandleTable('s')).compileIntent({
        version: 'I1.v2', request_id: 'r', turn: 1, text: 'send $amt_1 to $contact_1', pending_questions: [], flags: [],
        handles: [
          { id: '$amt_1', kind: 'AMOUNT', raw: '5 USDC', decimal: '5', unit: 'USDC', label: 'USER' },
          { id: '$contact_1', kind: 'CONTACT', contact_id: 'c', display_label: 'Alice', label: 'ADDRESS_BOOK' },
        ],
      } as never);
    } finally {
      vi.unstubAllGlobals();
    }
    // Ollama's own API takes the schema as `format`.
    const schema = JSON.parse(body).format;
    expect(schema).toEqual(intentGrammarSchema());
    expect(JSON.stringify(schema.properties.slots.properties.subject)).toContain('(hash|doc)');
    expect(schema.properties.slots.required).toEqual(Object.keys(schema.properties.slots.properties));
  });
});
