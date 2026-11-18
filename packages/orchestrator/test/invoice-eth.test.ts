/**
 * "Pay this invoice" for an invoice in ETH, through the real pipeline: sanitiser [1a], document stage [1b]+[1c], reader
 * [4] (rules), resolver [5], policy [6], builder [7], verifier [9]. Only the planner [3] is scripted, and it does what
 * the model did in the app: it cannot see the document, so it guesses TRANSFER_ERC20 and points every slot at it.
 *
 * Regression: the document's token (ETH) then conflicted with the guessed action, the resolver flagged
 * CONFLICTING_VALUES and R8 halted with "Some details are missing or conflicting" (README known limit 1).
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ANVIL_CONFIG } from '@acl/config';
import { ADDR, type IntentIR } from '@acl/interfaces';
import { Sanitizer } from '@acl/sanitizer';
import { decodeWithEthers } from '@acl/verifier';
import { HardenedLLMClient, type LLMCompletionRequest } from '@acl/wallet-access-layer';
import { getAddress, parseEther, parseUnits } from 'viem';
import { AuditLog, Orchestrator, createDocumentStage, createReal, createRegistry, createStubs, limitsFromNetwork, tokenRegistryFromNetwork, type Attachment, type Settings } from '../src/index.ts';

const PAYEE = getAddress(ADDR.vendor);
const USDC = ANVIL_CONFIG.registryTokens['USDC']!;
const invoice = (total: string) => ['Invoice 2041', 'From: Acme Supplies', 'Bill to: Example Ltd', `Pay to: ${PAYEE}`, `Total: ${total}`, 'Payment due within 30 days'].join('\n');

const dirs: string[] = [];
const logs: AuditLog[] = [];
afterEach(() => {
  for (const l of logs.splice(0)) l.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** The planner as the model behaved: TRANSFER_ERC20, every value from the document. */
function guessingPlanner(action: IntentIR['action']): HardenedLLMClient {
  const client = new HardenedLLMClient({ apiKey: 'test' });
  client.setC4Override((req: LLMCompletionRequest<unknown>) => {
    if (req.channel !== 'AI1_PLANNER') return null;
    return {
      version: 'I2.v2', mode: 'EXECUTE', action, ambiguity_flags: [],
      slots: { recipient: { kind: 'doc_role', value: '$doc_1.PAYEE' }, amount: { kind: 'doc_role', value: '$doc_1.AMOUNT_DUE' }, asset: { kind: 'doc_role', value: '$doc_1.TOKEN' } },
    } satisfies IntentIR;
  });
  return client;
}

function rig(action: IntentIR['action']) {
  const dir = mkdtempSync(join(tmpdir(), 'invoice-eth-'));
  dirs.push(dir);
  const from = ADDR.user;
  const settings: Settings = {
    from,
    chain_id: 31337,
    limits: [...limitsFromNetwork(ANVIL_CONFIG), { token: USDC.address, per_tx: parseUnits('100', USDC.decimals).toString(), daily_remaining: parseUnits('500', USDC.decimals).toString(), hard_cap: parseUnits('1000', USDC.decimals).toString(), approve_max: parseUnits('100', USDC.decimals).toString() }],
    path: 'PER_ACTION',
    act_mode: false,
    within_delegation_scope: null,
    registry_tokens: Object.values(ANVIL_CONFIG.registryTokens).map((t) => t.address),
  };
  const registry = tokenRegistryFromNetwork(ANVIL_CONFIG);
  const real = createReal({
    sanitizer: new Sanitizer({ knownAddresses: [from] }),
    resolverEnv: { addressBook: [], userAddresses: [from], userAddress: from, pastCounterparties: [], tokenRegistry: registry },
    configuredChain: ANVIL_CONFIG.networkId,
    knownContracts: Object.values(ANVIL_CONFIG.registryTokens).map((t) => t.address),
    getTransaction: async () => null,
    plannerClient: guessingPlanner(action),
    secondDecoder: decodeWithEthers,
  });
  const config = { sanitizer: 'real', understand: 'real', assertions: 'real', builder: 'real', verifier: 'real', postVerify: 'stub' };
  const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'cd'.repeat(32) });
  logs.push(log);
  const documents = createDocumentStage({
    candidateOptions: { userAddresses: [from], addressBook: [], registry: registry.map((t) => ({ symbol: t.symbol, address: t.address === 'NATIVE' ? 'NATIVE' : t.address, decimals: t.decimals, chainId: t.chainId })) as never, chainId: 31337 },
    secrets: { knownAddresses: [from] },
    sandbox: false,
  });
  const orchestrator = new Orchestrator({ registry: createRegistry(config, createStubs({ chain_id: 31337, addressBook: [], pastCounterparties: [] }), real), log, settings, documents });
  return (text: string) => {
    const bytes = new TextEncoder().encode(text);
    const attachment: Attachment = { sha256: createHash('sha256').update(bytes).digest('hex'), bytes };
    return orchestrator.submit({ request_id: crypto.randomUUID(), turn: 1, text: 'pay this invoice', segments: [{ text: 'pay this invoice', pasted: false }], attachments: [attachment] });
  };
}

const firstCall = (s: Awaited<ReturnType<ReturnType<typeof rig>>>) => (s.pending?.payload.kind === 'TX' ? s.pending.payload.calls[0] : undefined);

describe('pay an invoice whose token the planner cannot see', () => {
  it('an invoice in ETH is paid in ETH although the planner guessed a token transfer', async () => {
    const s = await rig('TRANSFER_ERC20')(invoice('0.05 ETH'));
    expect(s.state).toBe('AWAITING_CONFIRM');
    expect(s.resolved?.action).toBe('TRANSFER_NATIVE');
    const call = firstCall(s)!;
    expect(getAddress(call.to)).toBe(PAYEE);
    expect(call.value).toBe(parseEther('0.05').toString());
    expect(call.data).toBe('0x');
  });

  it('an invoice in USDC is paid in USDC although the planner guessed a native transfer', async () => {
    const s = await rig('TRANSFER_NATIVE')(invoice('50 USDC'));
    expect(s.state).toBe('AWAITING_CONFIRM');
    expect(s.resolved?.action).toBe('TRANSFER_ERC20');
    const call = firstCall(s)!;
    expect(getAddress(call.to)).toBe(getAddress(USDC.address));
    expect(call.value).toBe('0');
    expect(call.data.toLowerCase()).toContain(PAYEE.slice(2).toLowerCase());
    expect(call.data.toLowerCase()).toContain(parseUnits('50', USDC.decimals).toString(16));
  });
});
