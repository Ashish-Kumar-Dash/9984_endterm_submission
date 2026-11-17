import { ADDR } from '@acl/interfaces';

const ANVIL_CHAIN_ID = 31337;

/**
 * The resolver's local ENS table. There is no real ENS lookup source (README, known limit 3), so on any chain other
 * than Anvil the table is empty and every name gets the ENS_NOT_FOUND question.
 *
 * On Anvil only, for the demo: `alice.eth` and `bob.eth` point at the Anvil test accounts, and each contact also
 * answers to `<label>.eth`. Neither may leak onto a real network: the test accounts' keys are public, and a name
 * resolved here loses the contact's own provenance (a contact saved from a paste would no longer read as untrusted).
 */
export function buildEnsRegistry(book: readonly { label: string; address: string }[], chainId: number): Record<string, string> {
  if (chainId !== ANVIL_CHAIN_ID) return {};
  const reg: Record<string, string> = {
    'alice.eth': ADDR.alice,
    'bob.eth': ADDR.vendor,
  };
  for (const c of book) {
    const raw = c.label.toLowerCase().trim();
    reg[raw.endsWith('.eth') ? raw : `${raw.replace(/\s+/g, '')}.eth`] = c.address;
  }
  return reg;
}
