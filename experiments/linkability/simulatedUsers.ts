/**
 * Synthetic User & Action Generator (§PHASE 2A.3).
 *
 * Simulates 20 synthetic users x 5 sessions x 10 actions.
 * Generates actions: balance read, nonce read, gas estimate, sendRawTransaction.
 * Strictly separates GroundTruthLabel (stored separately) from ProviderViewRecord.
 */

import type { GroundTruthLabel } from './types.ts';
import type { Mulberry32 } from './prng.ts';

export interface SyntheticAction {
  id: string;
  userId: string;
  sessionId: string;
  actionType: 'BALANCE' | 'NONCE' | 'ESTIMATE_GAS' | 'SEND_TRANSACTION';
  role: 'read' | 'verify' | 'broadcast';
  method: string;
  realAddress: string;
  params: any[];
  decoyAddresses?: string[];
  groundTruth: GroundTruthLabel;
}

export interface SyntheticUser {
  id: string;
  address: string;
  apiKey: string;
  homeIp: string;
  txHistoryCount: number;
}

export class UserSimulator {
  private prng: Mulberry32;
  private users: SyntheticUser[] = [];
  private decoyPool: string[] = [];
  private sessionCohorts: Map<string, string[]> = new Map();

  constructor(prng: Mulberry32, userCount = 20) {
    this.prng = prng;
    this.initUsers(userCount);
    this.initDecoyPool(100);
  }

  getUsers(): SyntheticUser[] {
    return this.users;
  }

  getDecoyPool(): string[] {
    return this.decoyPool;
  }

  getDecoys(count: number, excludeAddress: string): string[] {
    const candidates = this.decoyPool.filter(
      (a) => a.toLowerCase() !== excludeAddress.toLowerCase()
    );
    return this.prng.sample(candidates, count);
  }

  getSessionDecoys(sessionId: string, count: number, excludeAddress: string): string[] {
    const key = `${sessionId}:${excludeAddress.toLowerCase()}`;
    if (!this.sessionCohorts.has(key)) {
      const candidates = this.decoyPool.filter(
        (a) => a.toLowerCase() !== excludeAddress.toLowerCase()
      );
      this.sessionCohorts.set(key, this.prng.sample(candidates, count));
    }
    return this.sessionCohorts.get(key)!;
  }

  private initUsers(count: number): void {
    for (let i = 0; i < count; i++) {
      const address = this.generateAddress(i);
      const apiKey = `key_usr_${i.toString().padStart(3, '0')}_${this.prng.next().toString(16).slice(2, 8)}`;
      const homeIp = `198.51.100.${10 + i}`;
      this.users.push({
        id: `user_${i + 1}`,
        address,
        apiKey,
        homeIp,
        txHistoryCount: this.prng.nextInt(1, 50),
      });
    }
  }

  private initDecoyPool(size: number): void {
    for (let i = 0; i < size; i++) {
      this.decoyPool.push(this.generateAddress(1000 + i));
    }
  }

  private generateAddress(index: number): string {
    const hex = index.toString(16).padStart(4, '0');
    const randomHex = Array.from({ length: 36 }, () =>
      Math.floor(this.prng.next() * 16).toString(16)
    ).join('');
    return `0x${hex}${randomHex}`.toLowerCase();
  }

  generateUserActions(
    user: SyntheticUser,
    sessionIndex: number,
    actionCount = 10,
    decoyK = 0
  ): SyntheticAction[] {
    const actions: SyntheticAction[] = [];
    const sessionId = `sess_${user.id}_${sessionIndex + 1}`;

    // Standard EVM wallet flow sequence:
    // Reads (balance, nonce) -> Verify (estimateGas) -> Broadcast (sendRawTransaction)
    for (let a = 0; a < actionCount; a++) {
      const actionSeq = a % 4;
      const reqId = `req_${user.id}_s${sessionIndex + 1}_a${a + 1}_${Math.floor(this.prng.next() * 10000)}`;

      if (actionSeq === 0) {
        // Read: eth_getBalance
        const decoys = decoyK > 1 ? this.getSessionDecoys(sessionId, decoyK - 1, user.address) : [];
        const allAddresses = this.prng.shuffle([user.address, ...decoys]);
        actions.push({
          id: reqId,
          userId: user.id,
          sessionId,
          actionType: 'BALANCE',
          role: 'read',
          method: 'eth_getBalance',
          realAddress: user.address,
          params: [user.address, 'latest'],
          decoyAddresses: allAddresses,
          groundTruth: {
            requestId: reqId,
            userId: user.id,
            sessionId,
            isDecoy: false,
            realAddress: user.address,
          },
        });
      } else if (actionSeq === 1) {
        // Read: eth_getTransactionCount
        const decoys = decoyK > 1 ? this.getSessionDecoys(sessionId, decoyK - 1, user.address) : [];
        const allAddresses = this.prng.shuffle([user.address, ...decoys]);
        actions.push({
          id: reqId,
          userId: user.id,
          sessionId,
          actionType: 'NONCE',
          role: 'read',
          method: 'eth_getTransactionCount',
          realAddress: user.address,
          params: [user.address, 'pending'],
          decoyAddresses: allAddresses,
          groundTruth: {
            requestId: reqId,
            userId: user.id,
            sessionId,
            isDecoy: false,
            realAddress: user.address,
          },
        });
      } else if (actionSeq === 2) {
        // Verify: eth_estimateGas
        actions.push({
          id: reqId,
          userId: user.id,
          sessionId,
          actionType: 'ESTIMATE_GAS',
          role: 'verify',
          method: 'eth_estimateGas',
          realAddress: user.address,
          params: [
            {
              from: user.address,
              to: '0x1111111111111111111111111111111111111111',
              value: '0x38d7ea4c68000',
            },
          ],
          groundTruth: {
            requestId: reqId,
            userId: user.id,
            sessionId,
            isDecoy: false,
            realAddress: user.address,
          },
        });
      } else {
        // Broadcast: eth_sendRawTransaction
        // In EVM transactions, the sender's address is revealed at broadcast via ecrecover
        actions.push({
          id: reqId,
          userId: user.id,
          sessionId,
          actionType: 'SEND_TRANSACTION',
          role: 'broadcast',
          method: 'eth_sendRawTransaction',
          realAddress: user.address,
          params: [
            // Stand-in for a signed transaction: the observer reads the sender back out, as ecrecover would.
            `0x02f870820aa36a7...sender_${user.address.slice(2)}...`,
          ],
          groundTruth: {
            requestId: reqId,
            userId: user.id,
            sessionId,
            isDecoy: false,
            realAddress: user.address,
          },
        });
      }
    }

    return actions;
  }
}

