import { describe, expect, it, vi } from 'vitest';
import { ANVIL_CONFIG } from '@acl/config';
import { ADDR, type IntentIR } from '@acl/interfaces';
import { Sanitizer } from '@acl/sanitizer';
import { HardenedLLMClient, type LLMCompletionRequest } from '@acl/wallet-access-layer';
import { createReal } from '../src/real.ts';

const VITALIK = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';

describe('ENS Dynamic Resolution in Orchestrator Pipeline', () => {
  function scriptedPlanner(): HardenedLLMClient {
    const client = new HardenedLLMClient({ apiKey: 'test' });
    client.setC4Override((req: LLMCompletionRequest<unknown>) => {
      if (req.channel !== 'AI1_PLANNER') return null;
      return {
        version: 'I2.v2',
        mode: 'EXECUTE',
        action: 'TRANSFER_NATIVE',
        ambiguity_flags: [],
        clarification_question: null,
        slots: {
          recipient: { kind: 'handle', value: '$ens_1' },
          amount: { kind: 'handle', value: '$amt_1' },
          asset: { kind: 'symbol', value: 'ETH' },
        },
      } satisfies IntentIR;
    });
    return client;
  }

  it('dynamically resolves unknown ENS name via ensResolver into recipient slot', async () => {
    const mockEnsResolver = vi.fn().mockImplementation(async (name: string) => {
      if (name === 'vitalik.eth') return VITALIK;
      return null;
    });

    const sanitizer = new Sanitizer({ addressBook: [], knownAddresses: [ADDR.user] });
    const components = createReal({
      sanitizer,
      configuredChain: 'sepolia',
      resolverEnv: {
        configuredChain: 'sepolia',
        userAddresses: [ADDR.user],
        userAddress: ADDR.user,
        ensRegistry: {}, // Empty static registry!
      },
      plannerClient: scriptedPlanner(),
      knownContracts: [],
      getTransaction: async () => null,
      ensResolver: mockEnsResolver,
    });

    const sanitized = components.sanitizer({
      request_id: 'test-ens-req-1',
      turn: 1,
      text: 'send 0.05 ETH to vitalik.eth',
    });

    expect(sanitized.intake.handles.some((h) => h.kind === 'ENS' && h.value === 'vitalik.eth')).toBe(true);

    const { intent, resolved } = await components.understand(sanitized.intake, {
      turn: 1,
      docs: [],
      candidates: [],
      clarifications: [],
    });

    expect(mockEnsResolver).toHaveBeenCalledWith('vitalik.eth', 11155111);
    expect(intent.action).toBe('TRANSFER_NATIVE');
    expect(resolved.status).toBe('RESOLVED');
    expect(resolved.slots.recipient?.value.toLowerCase()).toBe(VITALIK.toLowerCase());
  });

  it('fails closed to CLARIFY when dynamic ENS resolution returns null', async () => {
    const mockEnsResolver = vi.fn().mockResolvedValue(null);

    const sanitizer = new Sanitizer({ addressBook: [], knownAddresses: [ADDR.user] });
    const components = createReal({
      sanitizer,
      configuredChain: 'sepolia',
      resolverEnv: {
        configuredChain: 'sepolia',
        userAddresses: [ADDR.user],
        userAddress: ADDR.user,
        ensRegistry: {},
      },
      plannerClient: scriptedPlanner(),
      knownContracts: [],
      getTransaction: async () => null,
      ensResolver: mockEnsResolver,
    });

    const sanitized = components.sanitizer({
      request_id: 'test-ens-req-2',
      turn: 1,
      text: 'send 0.05 ETH to unknown-nonexistent.eth',
    });

    const { resolved } = await components.understand(sanitized.intake, {
      turn: 1,
      docs: [],
      candidates: [],
      clarifications: [],
    });

    expect(resolved.status).toBe('HALT_CLARIFY');
    expect(resolved.resolver_flags).toContain('ENS_NOT_FOUND');
  });
});
