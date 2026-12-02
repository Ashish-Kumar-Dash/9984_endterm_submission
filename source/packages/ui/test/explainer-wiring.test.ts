import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ANVIL_CONFIG } from '@acl/config';
import { ADDR, type IntentIR } from '@acl/interfaces';
import { AuditLog, Orchestrator, createDocumentStage, createReal, createRegistry, createStubs, limitsFromNetwork, tokenRegistryFromNetwork, type Settings } from '@acl/orchestrator';
import { Sanitizer } from '@acl/sanitizer';
import { HardenedLLMClient, type LLMCompletionRequest } from '@acl/wallet-access-layer';

const TX_HASH = '0x2b0982050db742f199986994acdf4e0cc524160eaf4e1aa767bac9ddc743e83b';
const SPENDER = '0x1111111111111111111111111111111111111111';
const TOKEN = Object.values(ANVIL_CONFIG.registryTokens)[0]!.address;
// approve(SPENDER, MaxUint256)
const UNLIMITED_APPROVE_DATA =
  '0x095ea7b3' +
  SPENDER.slice(2).padStart(64, '0') +
  'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(opts: { explainerNarrative: string; withRpc?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), 'explainer-wiring-'));
  dirs.push(dir);

  const client = new HardenedLLMClient({ apiKey: 'test' });
  client.setC4Override((req: LLMCompletionRequest<unknown>) => {
    if (req.channel === 'AI1_PLANNER') {
      const text = req.messages.at(-1)?.content ?? '';
      const hash = /\$hash_\d+/.exec(text)?.[0];
      if (hash) {
        return {
          version: 'I2.v2',
          mode: 'EXPLAIN',
          action: 'EXPLAIN_TX',
          slots: { subject: { kind: 'handle', value: hash } },
          ambiguity_flags: [],
          clarification_question: null,
        } as IntentIR;
      }
      const docHandle = /\$doc_\d+/.exec(text)?.[0] ?? '$doc_0';
      return {
        version: 'I2.v2',
        mode: 'EXPLAIN',
        action: 'EXPLAIN_SIGNATURE',
        slots: { subject: { kind: 'handle', value: docHandle } },
        ambiguity_flags: [],
        clarification_question: null,
      } as IntentIR;
    }
    if (req.channel === 'AI1_EXPLAINER') {
      return { narrative: opts.explainerNarrative };
    }
    return null;
  });

  const from = ADDR.user;
  const settings: Settings = {
    from,
    chain_id: ANVIL_CONFIG.chainId,
    limits: limitsFromNetwork(ANVIL_CONFIG),
    path: 'PER_ACTION',
    act_mode: false,
    within_delegation_scope: null,
    registry_tokens: Object.values(ANVIL_CONFIG.registryTokens).map((t) => t.address),
  };

  const stubs = createStubs({ chain_id: ANVIL_CONFIG.chainId, addressBook: [], pastCounterparties: [] });
  const real = createReal({
    sanitizer: new Sanitizer({ knownAddresses: [from] }),
    resolverEnv: { addressBook: [], userAddresses: [from], userAddress: from, pastCounterparties: [], tokenRegistry: tokenRegistryFromNetwork(ANVIL_CONFIG) },
    configuredChain: ANVIL_CONFIG.networkId,
    knownContracts: Object.values(ANVIL_CONFIG.registryTokens).map((t) => t.address),
    getTransaction: async () => null,
    plannerClient: client,
    explainerClient: client,
  });

  const config = { sanitizer: 'real', understand: 'real', assertions: 'stub', builder: 'real', verifier: 'stub', postVerify: 'stub' };
  const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'ab'.repeat(32) });

  const rpc = opts.withRpc
    ? {
        request: async ({ method }: { method: string }) => {
          if (method === 'eth_getTransactionByHash') {
            return {
              chainId: `0x${ANVIL_CONFIG.chainId.toString(16)}`,
              from,
              to: TOKEN,
              value: '0x0',
              input: UNLIMITED_APPROVE_DATA,
            };
          }
          return null;
        },
      }
    : undefined;

  const documents = createDocumentStage({
    candidateOptions: {
      userAddresses: [from],
      addressBook: [],
      registry: Object.values(ANVIL_CONFIG.registryTokens).map((t) => ({ symbol: t.symbol, address: t.address, decimals: t.decimals, chainId: ANVIL_CONFIG.chainId })),
      chainId: ANVIL_CONFIG.chainId,
    },
    secrets: { knownAddresses: [from] },
  });
  const orchestrator = new Orchestrator({ registry: createRegistry(config, stubs, real), log, settings, rpc, documents });
  return { orchestrator, log, close: () => log.close() };
}

describe('explainer wiring in Orchestrator', () => {
  it('explains an on-chain transaction via eth_getTransactionByHash and QuarantinedExplainer', async () => {
    const { orchestrator, close } = setup({
      withRpc: true,
      explainerNarrative: `UNLIMITED_APPROVAL: This transaction approves ${SPENDER.toLowerCase()} on ${TOKEN.toLowerCase()}.`,
    });
    try {
      const text = `explain this tx hash ${TX_HASH}`;
      const res = await orchestrator.submit({
        request_id: crypto.randomUUID(),
        turn: 1,
        text,
        segments: [{ text, pasted: false }],
      });
      expect(res.state).toBe('EXPLAINED');
      expect(res.explanation?.status).toBe('EXPLAINED');
      expect(res.explanation?.risk_flags).toContain('UNLIMITED_APPROVAL');
      expect(res.explanation?.summary_dropped).toBe(false);
      expect(res.explanation?.rendered_narrative).toContain('UNLIMITED_APPROVAL');
      expect(res.explanation?.facts_panel).toContain('[FACTS PANEL]');
    } finally {
      close();
    }
  });

  it('drops reassuring summary on HIGH risk flag (G10) and logs explain.summary_dropped', async () => {
    const { orchestrator, log, close } = setup({
      withRpc: true,
      explainerNarrative: 'This is a safe and routine approval.',
    });
    try {
      const request_id = crypto.randomUUID();
      const text = `explain this tx hash ${TX_HASH}`;
      const res = await orchestrator.submit({
        request_id,
        turn: 1,
        text,
        segments: [{ text, pasted: false }],
      });
      expect(res.state).toBe('EXPLAINED');
      expect(res.explanation?.status).toBe('EXPLAINED');
      expect(res.explanation?.summary_dropped).toBe(true);
      expect(res.explanation?.rendered_narrative).toBe('');
      expect(res.explanation?.facts_panel).toContain('UNLIMITED_APPROVAL');
      const events = log.eventsAfter(request_id, 0, 100).map((e) => e.event.event);
      expect(events).toContain('explain.summary_dropped');
    } finally {
      close();
    }
  });

  it('explains a pasted EIP-712 Permit2 signature payload', async () => {
    const { orchestrator, close } = setup({
      withRpc: false,
      explainerNarrative: 'PERMIT2 and UNKNOWN_VERIFYING_CONTRACT on <STR_0> for <STR_1>.',
    });
    try {
      const td = {
        domain: {
          name: 'Permit2',
          chainId: ANVIL_CONFIG.chainId,
          verifyingContract: '0x000000000022d473030f116ddee9f6b43ac78ba3',
        },
        types: {
          PermitSingle: [
            { name: 'spender', type: 'address' },
            { name: 'amount', type: 'uint160' },
          ],
        },
        primaryType: 'PermitSingle',
        message: { spender: SPENDER, amount: '1000' },
      };
      const tdJson = JSON.stringify(td);
      const res = await orchestrator.submit({
        request_id: crypto.randomUUID(),
        turn: 1,
        text: `explain this signature ${tdJson}`,
        segments: [
          { text: 'explain this signature ', pasted: false },
          { text: tdJson, pasted: true },
        ],
      });
      expect(res.state).toBe('EXPLAINED');
      expect(res.explanation?.status).toBe('EXPLAINED');
      expect(res.explanation?.risk_flags).toContain('PERMIT2');
      expect(res.explanation?.risk_flags).toContain('UNKNOWN_VERIFYING_CONTRACT');
      expect(res.explanation?.facts_panel).toContain('[FACTS PANEL]');
    } finally {
      close();
    }
  });
});
