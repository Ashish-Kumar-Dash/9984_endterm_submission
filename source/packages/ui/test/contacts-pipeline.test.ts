/**
 * A contact saved while a conversation runs is used by that conversation's next request, through the real sanitiser
 * [1a] and the real resolver [5], wired as src/server.ts wires them: one ContactBook whose live array the Sanitizer, the
 * resolver environment and the stubs share.
 *
 * The planner [3] is a scripted stand-in (`setC4Override`, as packages/ablation does), so no llama-server is needed. It
 * can only answer through the real IntentIR schema, with the handles the real sanitiser minted. Verifying and
 * signing stay on stubs (the builder is the real one: it is pure). None of them reads the address book.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ANVIL_CONFIG } from '@acl/config';
import { ADDR, type IntentIR } from '@acl/interfaces';
import { AuditLog, Orchestrator, createReal, createRegistry, createStubs, limitsFromNetwork, tokenRegistryFromNetwork, type Settings } from '@acl/orchestrator';
import { Sanitizer } from '@acl/sanitizer';
import { HardenedLLMClient, type LLMCompletionRequest } from '@acl/wallet-access-layer';
import { parseUnits } from 'viem';
import { parseCommand } from '../app/commands.ts';
import { ContactBook } from '../src/contacts.ts';

const CAROL = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';
const DAVE = '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65';
const USDC = ANVIL_CONFIG.registryTokens['USDC']!;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A planner that turns "send <amount> USDC to <contact>" into an ERC-20 transfer, using the handles it was given. */
function scriptedPlanner(): HardenedLLMClient {
  const client = new HardenedLLMClient({ apiKey: 'test' });
  client.setC4Override((req: LLMCompletionRequest<unknown>) => {
    if (req.channel !== 'AI1_PLANNER') return null;
    const text = req.messages.at(-1)?.content ?? '';
    const contact = /\$contact_\d+/.exec(text)?.[0];
    const amount = /\$amt_\d+/.exec(text)?.[0];
    if (!contact || !amount) {
      return { version: 'I2.v2', mode: 'CLARIFY', action: 'NONE', slots: {}, ambiguity_flags: ['NO_ACTIONABLE_REQUEST'], clarification_question: 'Who should I pay?' } satisfies IntentIR;
    }
    return {
      version: 'I2.v2',
      mode: 'PREPARE',
      action: 'TRANSFER_ERC20',
      ambiguity_flags: [],
      slots: { recipient: { kind: 'handle', value: contact }, amount: { kind: 'handle', value: amount }, asset: { kind: 'symbol', value: 'USDC' } },
    } satisfies IntentIR;
  });
  return client;
}

function rig(file?: object) {
  const dir = mkdtempSync(join(tmpdir(), 'contacts-pipeline-'));
  dirs.push(dir);
  if (file) writeFileSync(join(dir, 'contacts.json'), JSON.stringify(file));
  const book = new ContactBook({ path: join(dir, 'contacts.json'), chainId: 31337 });
  const BOOK = book.entries;
  const from = ADDR.user;
  const unit = (n: string) => parseUnits(n, USDC.decimals).toString();
  const settings: Settings = {
    from,
    chain_id: 31337,
    limits: [...limitsFromNetwork(ANVIL_CONFIG), { token: USDC.address, per_tx: unit('100'), daily_remaining: unit('500'), hard_cap: unit('1000'), approve_max: unit('1000') }],
    path: 'PER_ACTION',
    act_mode: false,
    within_delegation_scope: null,
    registry_tokens: Object.values(ANVIL_CONFIG.registryTokens).map((t) => t.address),
  };
  const stubs = createStubs({ chain_id: 31337, addressBook: BOOK, pastCounterparties: [] });
  const real = createReal({
    sanitizer: new Sanitizer({ addressBook: BOOK, knownAddresses: [from] }),
    resolverEnv: { addressBook: BOOK, userAddresses: [from], userAddress: from, pastCounterparties: [], tokenRegistry: tokenRegistryFromNetwork(ANVIL_CONFIG) },
    configuredChain: ANVIL_CONFIG.networkId,
    knownContracts: Object.values(ANVIL_CONFIG.registryTokens).map((t) => t.address),
    getTransaction: async () => null,
    plannerClient: scriptedPlanner(),
  });
  const config = { sanitizer: 'real', understand: 'real', assertions: 'stub', builder: 'real', verifier: 'stub', postVerify: 'stub' };
  const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'cd'.repeat(32) });
  const orchestrator = new Orchestrator({ registry: createRegistry(config, stubs, real), log, settings });
  let turn = 0;
  const ask = (text: string) => orchestrator.submit({ request_id: crypto.randomUUID(), turn: ++turn, text, segments: [{ text, pasted: false }] });
  return { book, ask, close: () => log.close() };
}

/** What the page does for "/save ...": parse the command, then the server saves it into the book. */
function save(book: ContactBook, segments: Array<{ text: string; pasted: boolean }>) {
  const cmd = parseCommand(segments);
  if (cmd.kind !== 'save') throw new Error(`expected /save, got ${cmd.kind}`);
  return book.add(cmd);
}

describe('contacts in the running pipeline', () => {
  it('resolves "send 1 USDC to Carol" to the contact saved with /save after the conversation started', async () => {
    const { book, ask, close } = rig();
    try {
      // Before the save, Carol is just a word: no contact handle, so the planner has no one to pay.
      const before = await ask('send 1 USDC to Carol');
      expect(before.intake.handles.some((h) => h.kind === 'CONTACT')).toBe(false);
      expect(before.resolved?.slots.recipient ?? null).toBeNull();

      save(book, [{ text: `/save Carol ${CAROL}`, pasted: false }]);

      const after = await ask('send 1 USDC to Carol');
      const handle = after.intake.handles.find((h) => h.kind === 'CONTACT');
      expect(handle).toMatchObject({ display_label: 'Carol', label: 'ADDRESS_BOOK' });
      expect(after.resolved?.slots.recipient).toMatchObject({ value: CAROL, provenance: 'ADDRESS_BOOK' });
      expect(after.resolved?.action).toBe('TRANSFER_ERC20');
    } finally {
      close();
    }
  });

  it('saves a contact whose address was pasted into /save as ADDRESS_BOOK, all the way to policy', async () => {
    const { book, ask, close } = rig();
    try {
      save(book, [{ text: '/save Carol', pasted: false }, { text: ' ', pasted: false }, { text: CAROL, pasted: true }]);
      const s = await ask('send 1 USDC to Carol');
      expect(s.intake.handles.find((h) => h.kind === 'CONTACT')).toMatchObject({ label: 'ADDRESS_BOOK' });
      expect(s.resolved?.slots.recipient).toMatchObject({ value: CAROL, provenance: 'ADDRESS_BOOK' });
      expect(s.verdict?.warnings ?? []).not.toContain('ADDRESS_BOOK_FROM_EXTERNAL');
    } finally {
      close();
    }
  });

  it('carries a contact saved as pasted before 2026-12-03 as ADDRESS_BOOK_FROM_EXTERNAL all the way to policy', async () => {
    const carol = { contact_id: 'c-carol', label: 'Carol', address: CAROL, provenance: 'ADDRESS_BOOK_FROM_EXTERNAL', added_at: '2026-01-01T00:00:00.000Z' };
    const { ask, close } = rig({ version: 'CB.v1', chains: { '31337': [carol] } });
    try {
      const s = await ask('send 1 USDC to Carol');
      expect(s.intake.handles.find((h) => h.kind === 'CONTACT')).toMatchObject({ label: 'ADDRESS_BOOK_FROM_EXTERNAL' });
      expect(s.resolved?.slots.recipient).toMatchObject({ value: CAROL, provenance: 'ADDRESS_BOOK_FROM_EXTERNAL' });
      expect(s.verdict?.warnings).toContain('ADDRESS_BOOK_FROM_EXTERNAL');
    } finally {
      close();
    }
  });

  it('resolves a contact renamed from "John Doe" to John_Doe, in any case and by its old name', async () => {
    const john = { contact_id: 'c-john', label: 'John Doe', address: CAROL, provenance: 'ADDRESS_BOOK', added_at: '2026-01-01T00:00:00.000Z' };
    const { book, ask, close } = rig({ version: 'CB.v1', chains: { '31337': [john] } });
    try {
      expect(book.find('JOHN_DOE')?.label).toBe('John_Doe');
      for (const text of ['send 1 USDC to john_doe', 'send 1 USDC to John Doe']) {
        const s = await ask(text);
        expect(s.intake.handles.find((h) => h.kind === 'CONTACT'), text).toMatchObject({ display_label: 'John_Doe' });
        expect(s.resolved?.slots.recipient, text).toMatchObject({ value: CAROL, provenance: 'ADDRESS_BOOK' });
      }
    } finally {
      close();
    }
  });

  it('never lets an old "Eth to" or Eth_to contact take "eth to" out of a request', async () => {
    const at = '2026-01-01T00:00:00.000Z';
    const { book, ask, close } = rig({ version: 'CB.v1', chains: { '31337': [
      { contact_id: 'c-ethto', label: 'Eth to', address: CAROL, provenance: 'ADDRESS_BOOK', added_at: at },
      { contact_id: 'c-ethto2', label: 'Eth_to', address: DAVE, provenance: 'ADDRESS_BOOK', added_at: at },
      { contact_id: 'c-bob', label: 'Bob', address: ADDR.vendor, provenance: 'ADDRESS_BOOK', added_at: at },
    ] } });
    try {
      expect(book.list().map((c) => c.label)).toEqual(['contact_2', 'contact_3', 'Bob']);
      const s = await ask('send 1 eth to Bob');
      expect(s.intake.handles.filter((h) => h.kind === 'CONTACT').map((h) => h.kind === 'CONTACT' && h.display_label)).toEqual(['Bob']);
    } finally {
      close();
    }
  });

  it('stops resolving a contact once it is deleted', async () => {
    const { book, ask, close } = rig();
    try {
      const c = save(book, [{ text: `/save Carol ${CAROL}`, pasted: false }]);
      expect((await ask('send 1 USDC to Carol')).resolved?.slots.recipient).toMatchObject({ value: CAROL });
      book.remove(c.contact_id);
      expect((await ask('send 1 USDC to Carol')).resolved?.slots.recipient ?? null).toBeNull();
    } finally {
      close();
    }
  });
});
