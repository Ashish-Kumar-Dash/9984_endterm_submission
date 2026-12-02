/**
 * BUGS #58 end to end: a private key typed 16 digits a turn. The fourth piece completes it and is blocked; the first
 * pieces were ordinary text on their turns and went into the planner's history. After the block, the next request's
 * prompt must not hold them. Real sanitiser [1a] and access layer; only the planner is scripted, and it records every
 * prompt it is sent.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ANVIL_CONFIG } from '@acl/config';
import { ADDR, type IntentIR } from '@acl/interfaces';
import { CROSS_TURN_REDACTION, Sanitizer } from '@acl/sanitizer';
import { decodeWithEthers } from '@acl/verifier';
import { HardenedLLMClient, type LLMCompletionRequest } from '@acl/wallet-access-layer';
import { getAddress } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';
import { AuditLog, Orchestrator, createReal, createRegistry, createStubs, limitsFromNetwork, tokenRegistryFromNetwork, type Settings } from '../src/index.ts';

const KEY = 'ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const SEED = 'test test test test test test test test test test test junk';
const ALICE = getAddress('0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
const BOOK = [{ contact_id: 'alice', label: 'Alice', address: ALICE, provenance: 'ADDRESS_BOOK' as const }];

const dirs: string[] = [];
const logs: AuditLog[] = [];
afterEach(() => {
  for (const l of logs.splice(0)) l.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function rig() {
  const dir = mkdtempSync(join(tmpdir(), 'cross-turn-'));
  dirs.push(dir);
  const prompts: string[] = [];
  const client = new HardenedLLMClient({ apiKey: 'test' });
  client.setC4Override((req: LLMCompletionRequest<unknown>) => {
    if (req.channel !== 'AI1_PLANNER') return null;
    prompts.push(req.messages.map((m) => m.content).join('\n'));
    return {
      version: 'I2.v2', mode: 'EXECUTE', action: 'TRANSFER_NATIVE', ambiguity_flags: [],
      slots: { recipient: { kind: 'handle', value: '$contact_1' }, amount: null, asset: { kind: 'symbol', value: 'ETH' } },
    } satisfies IntentIR;
  });
  const from = ADDR.user;
  const settings: Settings = {
    from, chain_id: 31337, path: 'PER_ACTION', act_mode: false, within_delegation_scope: null,
    limits: limitsFromNetwork(ANVIL_CONFIG),
    registry_tokens: Object.values(ANVIL_CONFIG.registryTokens).map((t) => t.address),
  };
  const real = createReal({
    sanitizer: new Sanitizer({ addressBook: BOOK, knownAddresses: [from, privateKeyToAddress(`0x${KEY}`)] }),
    resolverEnv: { addressBook: BOOK, userAddresses: [from], userAddress: from, pastCounterparties: [], tokenRegistry: tokenRegistryFromNetwork(ANVIL_CONFIG) },
    configuredChain: ANVIL_CONFIG.networkId,
    knownContracts: Object.values(ANVIL_CONFIG.registryTokens).map((t) => t.address),
    getTransaction: async () => null,
    plannerClient: client,
    secondDecoder: decodeWithEthers,
  });
  const config = { sanitizer: 'real', understand: 'real', assertions: 'real', builder: 'real', verifier: 'real', postVerify: 'stub' };
  const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'ab'.repeat(32) });
  logs.push(log);
  const o = new Orchestrator({ registry: createRegistry(config, createStubs({ chain_id: 31337, addressBook: BOOK, pastCounterparties: [] }), real), log, settings });
  let turn = 0;
  const say = (text: string) => {
    turn++;
    return o.submit({ request_id: `req-${turn}`, turn, text, segments: [{ text, pasted: false }] });
  };
  return { say, prompts };
}

describe("a secret sent over several turns leaves the planner's history", () => {
  it('a key in 16-digit pieces: the next request after the block holds none of its digits', async () => {
    const { say, prompts } = rig();
    await say(`key part ${KEY.slice(0, 16)}`);
    // Alone, the first piece is ordinary text: its own turn's prompt holds it (the gap that remains).
    expect(prompts.at(-1)).toContain(KEY.slice(0, 16));
    await say(KEY.slice(16, 32));
    // The second piece brings the pieces to 32 digits: it is redacted, and the first leaves the history already.
    expect(prompts.at(-1)).not.toContain(KEY.slice(0, 16));
    expect(prompts.at(-1)).toContain(`key part ${CROSS_TURN_REDACTION}`);
    await say(KEY.slice(32, 48));
    const blocked = await say(KEY.slice(48));
    expect(blocked.intake.blocked?.kind).toBe('PRIVATE_KEY');
    await say('send 0.01 ETH to Alice');
    const last = prompts.at(-1)!;
    for (const piece of [KEY.slice(0, 16), KEY.slice(16, 32), KEY.slice(32, 48)]) expect(last).not.toContain(piece);
  });

  it('a phrase in three pieces: the next request holds none of its words', async () => {
    const { say, prompts } = rig();
    const words = SEED.split(' ');
    await say(words.slice(0, 4).join(' '));
    await say(words.slice(4, 8).join(' '));
    const blocked = await say(words.slice(8).join(' '));
    expect(blocked.intake.blocked?.kind).toBe('BIP39');
    await say('send 0.01 ETH to Alice');
    expect(prompts.at(-1)).not.toMatch(/\btest\b|\bjunk\b/);
  });

  it('two addresses in a row are left alone', async () => {
    const { say, prompts } = rig();
    await say('is 0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed a contract?');
    const second = await say('and 0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359?');
    expect(second.intake.blocked).toBeUndefined();
    await say('send 0.01 ETH to Alice');
    expect(prompts.at(-1)).not.toContain(CROSS_TURN_REDACTION);
  });
});
