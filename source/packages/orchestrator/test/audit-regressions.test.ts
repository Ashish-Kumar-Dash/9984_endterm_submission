import { describe, expect, it } from 'vitest';
import { ANVIL_CONFIG } from '@acl/config';
import { compileBatchAssertionSpec } from '@acl/assertions';
import { ADDR, UnsignedPayload } from '@acl/interfaces';
import { Sanitizer } from '@acl/sanitizer';
import { createReal, tokenRegistryFromNetwork, type Resolved } from '../src/index.ts';

describe('Audit regressions (orchestrator)', () => {
  it('F-12: real.verifier calls opts.simulate for BATCH payloads', async () => {
    let simulateCalled = 0;
    const real = createReal({
      sanitizer: new Sanitizer({ addressBook: [], knownAddresses: [ADDR.user] }),
      resolverEnv: {
        addressBook: [],
        userAddresses: [ADDR.user],
        userAddress: ADDR.user,
        pastCounterparties: [],
        tokenRegistry: tokenRegistryFromNetwork(ANVIL_CONFIG),
      },
      configuredChain: ANVIL_CONFIG.networkId,
      knownContracts: [],
      getTransaction: async () => null,
      simulate: async () => {
        simulateCalled++;
        return { reverted: false, state_diff: [], events: [] };
      },
      secondDecoder: async () => {
        throw new Error('not needed for ETH');
      },
    });

    const payload = UnsignedPayload.parse({
      kind: 'BATCH',
      chain_id: 31337,
      from: ADDR.user,
      calls: [
        { to: ADDR.alice, value: '1000', data: '0x' },
        { to: ADDR.vendor, value: '2000', data: '0x' },
      ],
      atomic_required: true,
    });
    const spec = compileBatchAssertionSpec([
      {
        taskKind: 'TRANSFER',
        user: ADDR.user,
        token: '0x0000000000000000000000000000000000000000',
        recipientOrSpender: ADDR.alice,
        amount: '1000',
        ethGasBudget: '1000000000000000',
        expectedCodeHash: ('0x' + '00'.repeat(32)) as `0x${string}`,
        registryTokens: [],
        knownSpenders: [],
      },
      {
        taskKind: 'TRANSFER',
        user: ADDR.user,
        token: '0x0000000000000000000000000000000000000000',
        recipientOrSpender: ADDR.vendor,
        amount: '2000',
        ethGasBudget: '1000000000000000',
        expectedCodeHash: ('0x' + '00'.repeat(32)) as `0x${string}`,
        registryTokens: [],
        knownSpenders: [],
      },
    ]);
    const slot = (value: string) => ({ value, provenance: 'ADDRESS_BOOK' as const, selected_by: null, pasted: false });
    const amt = (value: bigint) => ({ value, provenance: 'USER' as const, selected_by: null, pasted: false });
    const eth = { symbol: 'ETH', decimals: 18 };
    const resolved: Resolved = {
      request_id: 'req-batch-sim',
      mode: 'EXECUTE',
      action: 'BATCH',
      slots: {
        recipient: slot(ADDR.alice),
        asset: eth,
        amount: null,
        chain: { chainId: 31337 },
        batch: [
          { action: 'TRANSFER_NATIVE', recipient: slot(ADDR.alice), asset: eth, amount: amt(1000n) },
          { action: 'TRANSFER_NATIVE', recipient: slot(ADDR.vendor), asset: eth, amount: amt(2000n) },
        ],
      } as Resolved['slots'],
      fired_reader_rules: [],
      resolver_flags: [],
      status: 'RESOLVED',
    };

    await real.verifier!(payload, spec, resolved, {
      from: ADDR.user,
      chain_id: 31337,
      assertion_contract: null,
      atomic_supported: true,
      eth_gas_budget_wei: 10n ** 15n,
      expected_user_code_hash: ('0x' + '00'.repeat(32)) as `0x${string}`,
      registry_tokens: [],
      known_spenders: [],
    });
    expect(simulateCalled).toBe(1);
  });

  it('F-14: real.explain marks contract-creation tx (to === null) as CONTRACT_CREATION instead of 0x000...000', async () => {
    const real = createReal({
      sanitizer: new Sanitizer({ addressBook: [], knownAddresses: [ADDR.user] }),
      resolverEnv: {
        addressBook: [],
        userAddresses: [ADDR.user],
        userAddress: ADDR.user,
        pastCounterparties: [],
        tokenRegistry: tokenRegistryFromNetwork(ANVIL_CONFIG),
      },
      configuredChain: ANVIL_CONFIG.networkId,
      knownContracts: [],
      getTransaction: async () => null,
    });

    const res = await real.explain!({
      request_id: 'req-explain-create',
      lookupTransaction: async () => ({
        chainId: 31337,
        to: null,
        value: 0n,
        input: '0x6080604052' as `0x${string}`,
      }),
      resolved: {
        request_id: 'req-explain-create',
        mode: 'EXPLAIN',
        action: 'EXPLAIN_TX',
        slots: { subject: { kind: 'TX_HASH', value: ('0x' + '11'.repeat(32)) as `0x${string}` } } as any,
        fired_reader_rules: [],
        resolver_flags: [],
        status: 'RESOLVED',
      },
    } as any);

    expect(JSON.stringify(res)).toContain('CONTRACT_CREATION');
  });
});
