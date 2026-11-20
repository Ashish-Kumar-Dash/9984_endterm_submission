import { describe, expect, it, vi } from 'vitest';
import {
  resolveEnsName,
  populateEnsRegistry,
  SEPOLIA_UNIVERSAL_RESOLVER,
  MAINNET_UNIVERSAL_RESOLVER,
  type EnsLookupClient,
} from '../src/ens.ts';

const VITALIK = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';
const ALICE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';

describe('ENS On-Chain Resolver', () => {
  it('resolves valid .eth name to checksummed address via EnsLookupClient', async () => {
    const mockClient: EnsLookupClient = {
      getEnsAddress: vi.fn().mockImplementation(async ({ name }) => {
        if (name === 'vitalik.eth') return VITALIK;
        return null;
      }),
    };

    const res = await resolveEnsName(mockClient, 'vitalik.eth', 11155111);
    expect(res).toBe(VITALIK);
    expect(mockClient.getEnsAddress).toHaveBeenCalledWith({
      name: 'vitalik.eth',
      gatewayUrls: [],
      universalResolverAddress: SEPOLIA_UNIVERSAL_RESOLVER,
      gatewayUrls: [],
    });
  });

  it('passes Mainnet Universal Resolver address when chainId is 1', async () => {
    const mockClient: EnsLookupClient = {
      getEnsAddress: vi.fn().mockResolvedValue(VITALIK),
    };

    await resolveEnsName(mockClient, 'vitalik.eth', 1);
    expect(mockClient.getEnsAddress).toHaveBeenCalledWith({
      name: 'vitalik.eth',
      gatewayUrls: [],
      universalResolverAddress: MAINNET_UNIVERSAL_RESOLVER,
      gatewayUrls: [],
    });
  });

  it('fails closed to null for non-existent names', async () => {
    const mockClient: EnsLookupClient = {
      getEnsAddress: vi.fn().mockResolvedValue(null),
    };

    const res = await resolveEnsName(mockClient, 'unknown-xyz-not-found.eth', 11155111);
    expect(res).toBeNull();
  });

  it('fails closed to null when client throws an error or reverts', async () => {
    const mockClient: EnsLookupClient = {
      getEnsAddress: vi.fn().mockRejectedValue(new Error('RPC revert')),
    };

    const res = await resolveEnsName(mockClient, 'error.eth', 11155111);
    expect(res).toBeNull();
  });

  it('fails closed to null for names without .eth suffix', async () => {
    const mockClient: EnsLookupClient = {
      getEnsAddress: vi.fn(),
    };

    const res = await resolveEnsName(mockClient, 'vitalik.com');
    expect(res).toBeNull();
    expect(mockClient.getEnsAddress).not.toHaveBeenCalled();
  });

  it('populates missing ENS names into the registry without overwriting existing entries', async () => {
    const mockClient: EnsLookupClient = {
      getEnsAddress: vi.fn().mockImplementation(async ({ name }) => {
        if (name === 'vitalik.eth') return VITALIK;
        if (name === 'alice.eth') return '0x0000000000000000000000000000000000000000';
        return null;
      }),
    };

    const existing = {
      'alice.eth': ALICE, // already known (e.g. from Anvil or address book)
    };

    const updated = await populateEnsRegistry(
      mockClient,
      ['alice.eth', 'vitalik.eth', 'unknown.eth'],
      11155111,
      existing,
    );

    // alice.eth kept its existing address without calling client
    expect(updated['alice.eth']).toBe(ALICE);
    // vitalik.eth was populated dynamically
    expect(updated['vitalik.eth']).toBe(VITALIK);
    // unknown.eth was not found, so not added
    expect(updated['unknown.eth']).toBeUndefined();
  });
});
