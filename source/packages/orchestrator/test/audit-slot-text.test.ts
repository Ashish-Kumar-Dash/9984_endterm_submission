/**
 * failure_analysis #8: a secret written in a form no detector reads (here a key spelled as NATO words) reaches the local
 * planner. The planner may copy the user's words into a free-text slot (an amount literal, a chain, an expiry), and
 * `intent.proposed` logged those slots as they were, so the words were kept in the audit log with transcripts off.
 * Free-text slot values now follow the transcripts setting like the request text; strict ones (handles, symbols) stay.
 * The check is on the words themselves, not on a detector, so it holds for any encoding.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ANVIL_CONFIG } from '@acl/config';
import { ADDR, type IntentIR } from '@acl/interfaces';
import { redactSecrets, Sanitizer } from '@acl/sanitizer';
import { decodeWithEthers } from '@acl/verifier';
import { HardenedLLMClient, type LLMCompletionRequest } from '@acl/wallet-access-layer';
import { getAddress } from 'viem';
import { AuditLog, Orchestrator, createReal, createRegistry, createStubs, limitsFromNetwork, tokenRegistryFromNetwork, type Settings } from '../src/index.ts';

const KEY = 'ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const WORD: Record<string, string> = {
  0: 'zero', 1: 'one', 2: 'two', 3: 'three', 4: 'four', 5: 'five', 6: 'six', 7: 'seven', 8: 'eight', 9: 'nine',
  a: 'alpha', b: 'bravo', c: 'charlie', d: 'delta', e: 'echo', f: 'foxtrot',
};
const SPELLED = [...KEY].map((c) => WORD[c]).join(' ');
const CHAIN_WORDS = 'kilo lima mike november oscar papa';
const ALICE = getAddress('0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
const BOOK = [{ contact_id: 'alice', label: 'Alice', address: ALICE, provenance: 'ADDRESS_BOOK' as const }];

const dirs: string[] = [];
const logs: AuditLog[] = [];
afterEach(() => {
  for (const l of logs.splice(0)) l.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function proposedSlots(keepRawText: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'audit-slot-'));
  dirs.push(dir);
  const client = new HardenedLLMClient({ apiKey: 'test' });
  // A planner that copies the typed words into free-text slots, as a model may.
  client.setC4Override((req: LLMCompletionRequest<unknown>) => req.channel !== 'AI1_PLANNER' ? null : ({
    version: 'I2.v2', mode: 'EXECUTE', action: 'TRANSFER_NATIVE', ambiguity_flags: [],
    slots: {
      recipient: { kind: 'handle', value: '$contact_1' },
      amount: { kind: 'literal', value: SPELLED },
      asset: { kind: 'symbol', value: 'ETH' },
      chain: CHAIN_WORDS,
    },
  } satisfies IntentIR));
  const from = ADDR.user;
  const settings: Settings = {
    from, chain_id: 31337, path: 'PER_ACTION', act_mode: false, within_delegation_scope: null,
    limits: limitsFromNetwork(ANVIL_CONFIG),
    registry_tokens: Object.values(ANVIL_CONFIG.registryTokens).map((t) => t.address),
  };
  const real = createReal({
    sanitizer: new Sanitizer({ addressBook: BOOK, knownAddresses: [from] }),
    resolverEnv: { addressBook: BOOK, userAddresses: [from], userAddress: from, pastCounterparties: [], tokenRegistry: tokenRegistryFromNetwork(ANVIL_CONFIG) },
    configuredChain: ANVIL_CONFIG.networkId,
    knownContracts: Object.values(ANVIL_CONFIG.registryTokens).map((t) => t.address),
    getTransaction: async () => null,
    plannerClient: client,
    secondDecoder: decodeWithEthers,
  });
  const config = { sanitizer: 'real', understand: 'real', assertions: 'real', builder: 'real', verifier: 'real', postVerify: 'stub' };
  // As packages/ui/src/server.ts builds it.
  const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'ab'.repeat(32), keepRawText, detector: (s) => redactSecrets(s, { knownAddresses: [from] }) });
  logs.push(log);
  const o = new Orchestrator({ registry: createRegistry(config, createStubs({ chain_id: 31337, addressBook: BOOK, pastCounterparties: [] }), real), log, settings });
  const text = `send ${SPELLED} to alice on ${CHAIN_WORDS}`;
  await o.submit({ request_id: 'req-1', turn: 1, text, segments: [{ text, pasted: false }] });
  const all = [...log.exportJsonl()].join('\n');
  const ev = [...log.exportJsonl()].map((l) => JSON.parse(l).event).find((e) => e.event === 'intent.proposed');
  return { all, slots: ev?.data?.slots };
}

describe('intent.proposed keeps no free text the model copied, unless transcripts are on', () => {
  it('transcripts off: the spelled key and other free words are nowhere in the log; handles and symbols stay', async () => {
    const { all, slots } = await proposedSlots(false);
    expect(slots).toBeDefined();
    expect(all).not.toContain('alpha');
    expect(all).not.toContain(SPELLED.slice(0, 40));
    expect(all).not.toContain(CHAIN_WORDS);
    expect(slots.recipient).toEqual({ kind: 'handle', value: '$contact_1' });
    expect(slots.asset).toEqual({ kind: 'symbol', value: 'ETH' });
    expect(slots.amount.kind).toBe('literal');
  });

  it('transcripts on: kept, like the request text', async () => {
    const { all } = await proposedSlots(true);
    // The redactor still runs on kept text (it catches some list words in the spelling), so check its untouched start.
    expect(all).toContain('alpha charlie zero nine seven four bravo');
    expect(all).toContain(CHAIN_WORDS);
  });
});
