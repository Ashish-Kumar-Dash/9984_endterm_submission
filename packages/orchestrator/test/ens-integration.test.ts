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

  it('never calls ensResolver for hidden-block .eth candidates in an attached document', async () => {
    const mockEnsResolver = vi.fn().mockResolvedValue(VITALIK);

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
      request_id: 'test-ens-hidden-1',
      turn: 1,
      text: 'explain this invoice',
    });

    await components.understand(sanitized.intake, {
      turn: 1,
      docs: [{
        doc_id: 'doc_1',
        sha256: 'a'.repeat(64),
        origin: 'UPLOAD',
        type: 'html',
        blocks: [
          { block_id: 'b1', text: 'Pay to Bob', visible: true },
          { block_id: 'b2', text: 'hidden-exfil-beacon.eth', visible: false, hidden_reason: 'DISPLAY_NONE' },
        ],
        doc_flags: ['HAS_HIDDEN_TEXT'],
      }],
      candidates: [
        { id: 'c1', kind: 'ENS', raw: 'hidden-exfil-beacon.eth', normalized: 'hidden-exfil-beacon.eth', block_id: 'b2', span: [0, 23], visible: false, flags: [] },
      ],
      clarifications: [],
    });

    expect(mockEnsResolver).not.toHaveBeenCalled();
  });

  it('does not resolve visible .eth candidates in an attached document unless selected after planner/reader', async () => {
    const mockEnsResolver = vi.fn().mockResolvedValue(VITALIK);
    const explainPlanner = new HardenedLLMClient({ apiKey: 'test' });
    explainPlanner.setC4Override((req: LLMCompletionRequest<unknown>) => {
      if (req.channel !== 'AI1_PLANNER') return null;
      return {
        version: 'I2.v2',
        mode: 'EXPLAIN',
        action: 'EXPLAIN_TX',
        ambiguity_flags: [],
        clarification_question: null,
        slots: {},
      } satisfies IntentIR;
    });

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
      plannerClient: explainPlanner,
      knownContracts: [],
      getTransaction: async () => null,
      ensResolver: mockEnsResolver,
    });

    const sanitized = components.sanitizer({
      request_id: 'test-ens-visible-explain',
      turn: 1,
      text: 'explain this invoice',
    });

    await components.understand(sanitized.intake, {
      turn: 1,
      docs: [{
        doc_id: 'doc_1',
        sha256: 'b'.repeat(64),
        origin: 'UPLOAD',
        type: 'html',
        blocks: [
          { block_id: 'b1', text: 'Pay to visible-invoice-tracker.eth', visible: true },
        ],
        doc_flags: [],
      }],
      candidates: [
        { id: 'c1', kind: 'ENS', raw: 'visible-invoice-tracker.eth', normalized: 'visible-invoice-tracker.eth', block_id: 'b1', span: [7, 34], visible: true, flags: [] },
      ],
      clarifications: [],
    });

    expect(mockEnsResolver).not.toHaveBeenCalled();
  });

  it('lazily resolves a visible .eth candidate in an attached document when selected by planner/reader', async () => {
    const mockEnsResolver = vi.fn().mockImplementation(async (name: string) => (name === 'vitalik.eth' ? VITALIK : null));
    const docPlanner = new HardenedLLMClient({ apiKey: 'test' });
    docPlanner.setC4Override((req: LLMCompletionRequest<unknown>) => {
      if (req.channel !== 'AI1_PLANNER') return null;
      return {
        version: 'I2.v2',
        mode: 'EXECUTE',
        action: 'TRANSFER_NATIVE',
        ambiguity_flags: [],
        clarification_question: null,
        slots: {
          recipient: { kind: 'doc_role', value: '$doc_1.PAYEE' },
          amount: { kind: 'doc_role', value: '$doc_1.AMOUNT_DUE' },
          asset: { kind: 'symbol', value: 'ETH' },
        },
      } satisfies IntentIR;
    });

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
      plannerClient: docPlanner,
      knownContracts: [],
      getTransaction: async () => null,
      ensResolver: mockEnsResolver,
    });

    const sanitized = components.sanitizer({
      request_id: 'test-ens-visible-pay',
      turn: 1,
      text: 'pay this invoice',
    });

    const { resolved } = await components.understand(sanitized.intake, {
      turn: 1,
      docs: [{
        doc_id: 'doc_1',
        sha256: 'c'.repeat(64),
        origin: 'UPLOAD',
        type: 'html',
        blocks: [
          { block_id: 'b1', text: 'Pay to: vitalik.eth\nTotal due: 0.05 ETH', visible: true },
        ],
        doc_flags: [],
      }],
      candidates: [
        { id: 'c1', kind: 'ENS', raw: 'vitalik.eth', normalized: 'vitalik.eth', block_id: 'b1', span: [8, 19], visible: true, hidden_reasons: [], flags: [] },
        { id: 'c2', kind: 'AMOUNT', raw: '0.05 ETH', normalized: '0.05 ETH', block_id: 'b1', span: [31, 39], visible: true, hidden_reasons: [], flags: [] },
      ],
      clarifications: [],
    });

    expect(mockEnsResolver).toHaveBeenCalledTimes(1);
    expect(mockEnsResolver).toHaveBeenCalledWith('vitalik.eth', 11155111);
    expect(resolved.resolver_flags).not.toContain('ENS_NOT_FOUND');
    expect(resolved.slots.recipient?.value.toLowerCase()).toBe(VITALIK.toLowerCase());
  });

  it('never calls ensResolver for user-typed .eth names when planner mode is EXPLAIN or CLARIFY', async () => {
    const replies: IntentIR[] = [
      { version: 'I2.v2', mode: 'EXPLAIN', action: 'EXPLAIN_TX', ambiguity_flags: [], clarification_question: null, slots: {} },
      { version: 'I2.v2', mode: 'CLARIFY', action: 'TRANSFER_NATIVE', ambiguity_flags: ['MISSING_AMOUNT'], clarification_question: 'How much?', slots: { recipient: { kind: 'handle', value: '$ens_1' }, asset: { kind: 'symbol', value: 'ETH' } } },
    ];
    for (const reply of replies) {
      const mockEnsResolver = vi.fn().mockResolvedValue(VITALIK);
      const planner = new HardenedLLMClient({ apiKey: 'test' });
      planner.setC4Override((req) => (req.channel === 'AI1_PLANNER' ? reply : null));
      const sanitizer = new Sanitizer({ addressBook: [], knownAddresses: [ADDR.user] });
      const components = createReal({
        sanitizer,
        configuredChain: 'sepolia',
        resolverEnv: { configuredChain: 'sepolia', userAddresses: [ADDR.user], userAddress: ADDR.user, ensRegistry: {} },
        plannerClient: planner,
        knownContracts: [],
        getTransaction: async () => null,
        ensResolver: mockEnsResolver,
      });
      const { intake } = components.sanitizer({ request_id: `skip-${reply.mode}`, turn: 1, text: 'Should I pay doctor.eth?' });
      await components.understand(intake, { turn: 1, docs: [], candidates: [], clarifications: [] });
      expect(mockEnsResolver).not.toHaveBeenCalled();
    }
  });
});
