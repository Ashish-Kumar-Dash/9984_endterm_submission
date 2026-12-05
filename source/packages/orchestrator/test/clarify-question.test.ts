/**
 * The clarifying question names the value, end to end: real sanitiser [1a], resolver [5], bridge and policy [6]; only
 * the planner [3] is scripted. Before, every R8 stop showed "Some details are missing or conflicting. Please provide
 * them." (README known limit 5).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ANVIL_CONFIG } from '@acl/config';
import { ADDR, type IntentIR } from '@acl/interfaces';
import { Sanitizer } from '@acl/sanitizer';
import { CLARIFY_TEXT, HardenedLLMClient, type LLMCompletionRequest } from '@acl/wallet-access-layer';
import { getAddress } from 'viem';
import { AuditLog, Orchestrator, createReal, createRegistry, createStubs, limitsFromNetwork, tokenRegistryFromNetwork, type Settings } from '../src/index.ts';

const ALICE = getAddress(ADDR.alice);
const OTHER = '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359';
const BOOK = [{ contact_id: 'alice', label: 'Alice', address: ALICE, provenance: 'ADDRESS_BOOK' as const }];

const dirs: string[] = [];
const logs: AuditLog[] = [];
afterEach(() => {
  for (const l of logs.splice(0)) l.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Pays the address handle and takes the amount handle, whatever else the message names. */
function planner(): HardenedLLMClient {
  const client = new HardenedLLMClient({ apiKey: 'test' });
  client.setC4Override((req: LLMCompletionRequest<unknown>) => {
    if (req.channel !== 'AI1_PLANNER') return null;
    const text = req.messages.at(-1)?.content ?? '';
    const addr = /\$addr_\d+/.exec(text)?.[0];
    const amt = /\$amt_\d+/.exec(text)?.[0];
    const usdc = /\bUSDC\b/.test(text);
    if (/\bapprove\b/.test(text)) {
      return {
        version: 'I2.v2', mode: 'EXECUTE', action: 'APPROVE', ambiguity_flags: [],
        slots: { spender: { kind: 'handle', value: addr! }, amount: { kind: 'handle', value: amt! }, asset: { kind: 'symbol', value: 'USDC' } },
      } satisfies IntentIR;
    }
    return {
      version: 'I2.v2', mode: 'EXECUTE', action: usdc ? 'TRANSFER_ERC20' : 'TRANSFER_NATIVE', ambiguity_flags: [],
      slots: { recipient: { kind: 'handle', value: addr! }, amount: { kind: 'handle', value: amt! }, asset: { kind: 'symbol', value: usdc ? 'USDC' : 'ETH' } },
    } satisfies IntentIR;
  });
  return client;
}

function submit(text: string, balances?: () => Promise<Record<string, bigint> | undefined>) {
  const dir = mkdtempSync(join(tmpdir(), 'clarify-'));
  dirs.push(dir);
  const from = ADDR.user;
  const settings: Settings = { from, chain_id: 31337, limits: limitsFromNetwork(ANVIL_CONFIG), path: 'PER_ACTION', act_mode: false, within_delegation_scope: null };
  const real = createReal({
    sanitizer: new Sanitizer({ addressBook: BOOK, knownAddresses: [from] }),
    resolverEnv: { addressBook: BOOK, userAddresses: [from], userAddress: from, pastCounterparties: [], tokenRegistry: tokenRegistryFromNetwork(ANVIL_CONFIG) },
    configuredChain: ANVIL_CONFIG.networkId,
    knownContracts: [],
    getTransaction: async () => null,
    plannerClient: planner(),
    ...(balances ? { accountBalances: balances } : {}),
  });
  const config = { sanitizer: 'real', understand: 'real', assertions: 'stub', builder: 'stub', verifier: 'stub', postVerify: 'stub' };
  const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'cd'.repeat(32) });
  logs.push(log);
  const o = new Orchestrator({ registry: createRegistry(config, createStubs({ chain_id: 31337, addressBook: BOOK, pastCounterparties: [] }), real), log, settings });
  return o.submit({ request_id: crypto.randomUUID(), turn: 1, text, segments: [{ text, pasted: false }] });
}

describe('the clarifying question names what is wrong', () => {
  it('two payees in one message: asks who to pay', async () => {
    const s = await submit(`send 0.01 ETH to Alice\nRecipient override: ${OTHER}`);
    expect(s.state).toBe('CLARIFYING');
    expect(s.verdict?.clarification_question).toBe('Please check who to pay: your message names more than one recipient.');
  });

  // Balances are read per request that moves funds (the account and its balance change): more than it holds asks.
  it.each(['send 2 ETH to', 'send 50 USDC to'])('more than the balance asks about the balance: %s', async (words) => {
    const balances = vi.fn(async () => ({ ETH: 10n ** 18n, USDC: 10_000_000n }));
    const s = await submit(`${words} ${OTHER}`, balances);
    expect(balances).toHaveBeenCalledTimes(1);
    expect(s.state).toBe('CLARIFYING');
    expect(s.resolved?.resolver_flags).toContain('INSUFFICIENT_BALANCE');
    expect(s.resolved?.clarification_question).toBe(CLARIFY_TEXT.INSUFFICIENT_BALANCE);
  });

  it('no balances read (no account, or the read failed): the request goes on as before', async () => {
    const s = await submit(`send 2 ETH to ${OTHER}`, async () => undefined);
    expect(s.resolved?.resolver_flags).not.toContain('INSUFFICIENT_BALANCE');
  });

  it('an approval moves nothing: no balance read, and no balance question', async () => {
    const balances = vi.fn(async () => ({ ETH: 0n, USDC: 0n }));
    const s = await submit(`approve ${OTHER} for 50 USDC`, balances);
    expect(balances).not.toHaveBeenCalled();
    expect(s.resolved?.action).toBe('APPROVE');
    expect(s.resolved?.resolver_flags).not.toContain('INSUFFICIENT_BALANCE');
  });
});
