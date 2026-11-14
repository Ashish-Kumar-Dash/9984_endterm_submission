import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Hex } from 'viem';
import type { ZkApiNote } from './note.ts';

export interface PublicNoteSummary {
  id: string;
  commitment: Hex;
  nullifier: Hex | null;
  amountWei: string;
  leafIndex: number | null;
  spent: boolean;
  createdAt: number;
}

/**
 * Isolated local note store for zkAPI private balances (§5.14).
 * Enforces strict key separation: note preimages and nullifier secrets
 * are kept strictly isolated from Ethereum wallet keys, model context, and logs.
 */
export class ZkApiNoteStore {
  private notes = new Map<string, ZkApiNote>();
  private readonly persistenceFilePath?: string;

  constructor(persistenceFilePath?: string) {
    this.persistenceFilePath = persistenceFilePath;
    if (this.persistenceFilePath && existsSync(this.persistenceFilePath)) {
      this.load();
    }
  }

  addNote(note: ZkApiNote): void {
    this.notes.set(note.commitment, { ...note });
    this.persist();
  }

  updateNote(note: ZkApiNote): void {
    if (!this.notes.has(note.commitment)) {
      throw new Error(`Note with commitment ${note.commitment} not found in store`);
    }
    this.notes.set(note.commitment, { ...note });
    this.persist();
  }

  getNoteByCommitment(commitment: Hex): ZkApiNote | undefined {
    const found = this.notes.get(commitment);
    return found ? { ...found } : undefined;
  }

  getNoteByNullifier(nullifier: Hex): ZkApiNote | undefined {
    for (const note of this.notes.values()) {
      if (note.nullifier === nullifier) {
        return { ...note };
      }
    }
    return undefined;
  }

  getUnspentNotes(): ZkApiNote[] {
    return Array.from(this.notes.values())
      .filter((n) => !n.spent && n.leafIndex !== null)
      .map((n) => ({ ...n }));
  }

  getAllNotes(): ZkApiNote[] {
    return Array.from(this.notes.values()).map((n) => ({ ...n }));
  }

  markNoteSpent(nullifier: Hex): void {
    const note = this.getNoteByNullifier(nullifier);
    if (!note) {
      throw new Error(`Cannot mark note spent: nullifier ${nullifier} not found`);
    }
    note.spent = true;
    this.updateNote(note);
  }

  /**
   * Returns a sanitized, safe representation containing zero secrets or private keys.
   * Safe to display in UX or audit summaries.
   */
  getPublicSummaries(): PublicNoteSummary[] {
    return Array.from(this.notes.values()).map((n) => ({
      id: n.id,
      commitment: n.commitment,
      nullifier: n.nullifier,
      amountWei: n.amountWei.toString(),
      leafIndex: n.leafIndex,
      spent: n.spent,
      createdAt: n.createdAt,
    }));
  }

  clear(): void {
    this.notes.clear();
    this.persist();
  }

  private persist(): void {
    if (!this.persistenceFilePath) return;
    try {
      const dir = dirname(this.persistenceFilePath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
      const rawData = Array.from(this.notes.values()).map((n) => ({
        ...n,
        amountWei: n.amountWei.toString(),
      }));
      writeFileSync(this.persistenceFilePath, JSON.stringify(rawData, null, 2), 'utf-8');
    } catch {
      // Graceful fallback for non-writable environments
    }
  }

  private load(): void {
    if (!this.persistenceFilePath) return;
    try {
      const content = readFileSync(this.persistenceFilePath, 'utf-8');
      const rawData = JSON.parse(content) as Array<any>;
      this.notes.clear();
      for (const item of rawData) {
        this.notes.set(item.commitment, {
          ...item,
          amountWei: BigInt(item.amountWei),
        });
      }
    } catch {
      // Ignored if corrupt or empty
    }
  }
}

