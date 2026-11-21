import { ADDR } from '@acl/interfaces';

const ANVIL_CHAIN_ID = 31337;

export const WELL_KNOWN_ENS: Record<string, string> = {
  'vitalik.eth': '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045',
  'alice.eth': ADDR.alice,
  'bob.eth': ADDR.vendor,
};

/**
 * The resolver's local ENS table. There is no real ENS lookup source (README, known limit 3), so on any chain other
 * than Anvil the table contains well-known seeds (`vitalik.eth`) and user contacts.
 *
 * On Anvil only, for the demo: `alice.eth` and `bob.eth` point at the Anvil test accounts, and each contact also
 * answers to `<label>.eth`. Neither may leak onto a real network: the test accounts' keys are public, and a name
 * resolved here loses the contact's own provenance (a contact saved from a paste would no longer read as untrusted).
 */
export function buildEnsRegistry(book: readonly { label: string; address: string }[], chainId: number): Record<string, string> {
  const reg: Record<string, string> = {
    'vitalik.eth': '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045',
  };
  if (chainId === ANVIL_CHAIN_ID) {
    reg['alice.eth'] = ADDR.alice;
    reg['bob.eth'] = ADDR.vendor;
  }
  for (const c of book) {
    const raw = c.label.toLowerCase().trim();
    reg[raw.endsWith('.eth') ? raw : `${raw.replace(/\s+/g, '')}.eth`] = c.address;
  }
  return reg;
}
