import { describe, it, expect, beforeEach } from 'vitest';
import {
  type Hex,
  parseEther,
  decodeFunctionData,
  isAddressEqual,
} from 'viem';
import {
  createNote,
  bindNoteLeafIndex,
  deriveCommitment,
  deriveNullifier,
  ZkApiNoteStore,
  checkDepositHygiene,
} from '../src/index.ts';
import {
  buildZkApiDeposit,
  buildZkApiMutualClose,
  buildZkApiInitiateEscape,
  buildZkApiFinalizeEscape,
  ZKAPI_VAULT_ABI,
} from '../../builder/src/index.ts';

describe('zkAPI Phase 1: Vault & Note Lifecycle', () => {
  const VAULT_ADDR = '0x1000000000000000000000000000000000000001' as const;
  const ALICE = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' as const;
  const OPERATOR = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' as const;
  const MAIN_WALLET = '0xcccccccccccccccccccccccccccccccccccccccc' as const;

  describe('1. Note Cryptography & Key Separation', () => {
    it('creates a note with valid commitment and strictly isolated secrets', () => {
      const amount = parseEther('0.1');
      const note = createNote(amount);

      expect(note.amountWei).toBe(amount);
      expect(note.secret).toMatch(/^0x[0-9a-fA-F]{64}$/);
      expect(note.nullifierSecret).toMatch(/^0x[0-9a-fA-F]{64}$/);
      expect(note.commitment).toMatch(/^0x[0-9a-fA-F]{64}$/);
      expect(note.leafIndex).toBeNull();
      expect(note.nullifier).toBeNull();
      expect(note.spent).toBe(false);
    });

    it('binds leaf index and derives deterministic nullifier', () => {
      const note = createNote(parseEther('0.05'));
      const bound = bindNoteLeafIndex(note, 42);

      expect(bound.leafIndex).toBe(42);
      expect(bound.nullifier).toMatch(/^0x[0-9a-fA-F]{64}$/);

      // Verify deterministic nullifier derivation
      const expectedNullifier = deriveNullifier(note.nullifierSecret, 42);
      expect(bound.nullifier).toBe(expectedNullifier);
    });

    it('reproduces identical commitment given same secrets (deterministic test mode)', () => {
      const secret = '0x1111111111111111111111111111111111111111111111111111111111111111' as Hex;
      const nullifierSecret = '0x2222222222222222222222222222222222222222222222222222222222222222' as Hex;
      const amount = parseEther('1.0');

      const c1 = deriveCommitment(secret, nullifierSecret, amount);
      const c2 = deriveCommitment(secret, nullifierSecret, amount);
      expect(c1).toBe(c2);

      const note = createNote(amount, { secret, nullifierSecret });
      expect(note.commitment).toBe(c1);
    });

    it('refuses creation of zero or negative value notes', () => {
      expect(() => createNote(0n)).toThrow('Note amount must be strictly greater than 0');
      expect(() => createNote(-100n)).toThrow('Note amount must be strictly greater than 0');
    });
  });

  describe('2. Local Note Storage & Secret Redaction', () => {
    let store: ZkApiNoteStore;

    beforeEach(() => {
      store = new ZkApiNoteStore();
    });

    it('manages note lifecycle and unspent note queries', () => {
      const note1 = createNote(parseEther('0.01'));
      const note2 = createNote(parseEther('0.02'));

      store.addNote(note1);
      store.addNote(note2);

      // Notes without leaf index are unconfirmed deposits
      expect(store.getUnspentNotes()).toHaveLength(0);

      // Confirm deposit on-chain
      const bound1 = bindNoteLeafIndex(note1, 0);
      store.updateNote(bound1);

      expect(store.getUnspentNotes()).toHaveLength(1);
      expect(store.getUnspentNotes()[0]?.commitment).toBe(note1.commitment);

      // Mark spent after usage
      store.markNoteSpent(bound1.nullifier!);
      expect(store.getUnspentNotes()).toHaveLength(0);
    });

    it('exports public summaries with zero secrets', () => {
      const note = bindNoteLeafIndex(createNote(parseEther('0.5')), 10);
      store.addNote(note);

      const summaries = store.getPublicSummaries();
      expect(summaries).toHaveLength(1);
      const summary = summaries[0]!;

      expect(summary.commitment).toBe(note.commitment);
      expect(summary.nullifier).toBe(note.nullifier);
      expect(summary.amountWei).toBe(parseEther('0.5').toString());

      // Crucial security invariant: raw secrets MUST NOT be present in public summaries
      expect((summary as any).secret).toBeUndefined();
      expect((summary as any).nullifierSecret).toBeUndefined();
    });
  });

  describe('3. Deposit Hygiene & Public Transparency', () => {
    it('warns user when funding from primary main wallet address', () => {
      const check = checkDepositHygiene(MAIN_WALLET, MAIN_WALLET);

      expect(check.safe).toBe(false);
      expect(check.isMainWalletFunding).toBe(true);
      expect(check.warning).toContain('funding zkAPI credits from your primary wallet');
      expect(check.publicDisclosureText).toContain('PUBLIC ON-CHAIN ACTION');
    });

    it('passes cleanly when funding from an unlinked dedicated test address', () => {
      const check = checkDepositHygiene(ALICE, MAIN_WALLET);

      expect(check.safe).toBe(true);
      expect(check.isMainWalletFunding).toBe(false);
      expect(check.warning).toBeUndefined();
      expect(check.publicDisclosureText).toContain('PUBLIC ON-CHAIN ACTION');
    });
  });

  describe('4. Transaction Builder Calldata Compilation', () => {
    it('builds deposit calldata and preserves value', () => {
      const commitment = '0x1234567890123456789012345678901234567890123456789012345678901234' as Hex;
      const amount = parseEther('0.05');

      const call = buildZkApiDeposit({
        vaultAddress: VAULT_ADDR,
        commitment,
        amountWei: amount,
      });

      expect(isAddressEqual(call.to, VAULT_ADDR)).toBe(true);
      expect(call.value).toBe(amount);

      const decoded = decodeFunctionData({
        abi: ZKAPI_VAULT_ABI,
        data: call.data,
      });
      expect(decoded.functionName).toBe('deposit');
      expect(decoded.args[0]).toBe(commitment);
    });

    it('builds mutualClose calldata with zero value', () => {
      const nullifier = '0xaaaabbbbccccddddeeeeffff0000111122223333444455556666777788889999' as Hex;
      const sig = '0x1234' as Hex;

      const call = buildZkApiMutualClose({
        vaultAddress: VAULT_ADDR,
        nullifier,
        recipient: ALICE,
        userAmountWei: parseEther('0.04'),
        operatorAmountWei: parseEther('0.01'),
        nonce: 1n,
        operatorSignature: sig,
      });

      expect(call.value).toBe(0n);
      const decoded = decodeFunctionData({
        abi: ZKAPI_VAULT_ABI,
        data: call.data,
      });
      expect(decoded.functionName).toBe('mutualClose');
      expect(decoded.args[0]).toBe(nullifier);
      expect(isAddressEqual(decoded.args[1] as any, ALICE)).toBe(true);
      expect(decoded.args[2]).toBe(parseEther('0.04'));
      expect(decoded.args[3]).toBe(parseEther('0.01'));
      expect(decoded.args[4]).toBe(1n);
    });

    it('builds initiateEscape calldata', () => {
      const nullifier = '0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef' as Hex;

      const call = buildZkApiInitiateEscape({
        vaultAddress: VAULT_ADDR,
        nullifier,
        recipient: ALICE,
        amountWei: parseEther('0.05'),
      });

      expect(call.value).toBe(0n);
      const decoded = decodeFunctionData({
        abi: ZKAPI_VAULT_ABI,
        data: call.data,
      });
      expect(decoded.functionName).toBe('initiateEscapeWithdrawal');
      expect(decoded.args[0]).toBe(nullifier);
      expect(isAddressEqual(decoded.args[1] as any, ALICE)).toBe(true);
      expect(decoded.args[2]).toBe(parseEther('0.05'));
    });

    it('builds finalizeEscape calldata', () => {
      const nullifier = '0xfeedfacefeedfacefeedfacefeedfacefeedfacefeedfacefeedfacefeedface' as Hex;

      const call = buildZkApiFinalizeEscape({
        vaultAddress: VAULT_ADDR,
        nullifier,
      });

      expect(call.value).toBe(0n);
      const decoded = decodeFunctionData({
        abi: ZKAPI_VAULT_ABI,
        data: call.data,
      });
      expect(decoded.functionName).toBe('finalizeEscapeWithdrawal');
      expect(decoded.args[0]).toBe(nullifier);
    });
  });
});
