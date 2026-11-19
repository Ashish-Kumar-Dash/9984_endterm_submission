/**
 * Request Jitter & Timing Obfuscation (§PHASE 2B.3).
 *
 * Injects random pre-read delays and bounded pre-broadcast delays to defeat
 * temporal traffic correlation attacks.
 *
 * Designed with an injectable Clock and PRNG for deterministic fast testing.
 */

import type { Clock } from '../../../experiments/linkability/clock.ts';
import { RealClock } from '../../../experiments/linkability/clock.ts';
import type { Mulberry32 } from '../../../experiments/linkability/prng.ts';

export interface JitterConfig {
  enabled: boolean;
  minReadJitterMs: number;
  maxReadJitterMs: number;
  minBroadcastJitterMs: number;
  maxBroadcastJitterMs: number;
}

export const DEFAULT_JITTER_CONFIG: JitterConfig = {
  enabled: process.env.JITTER_ENABLED !== 'false', // Standalone default; RpcBackendManager keeps jitter opt-in (false by default in types.ts)
  minReadJitterMs: Number(process.env.JITTER_MIN_READ_MS) || 20,
  maxReadJitterMs: Number(process.env.JITTER_MAX_READ_MS) || 150,
  minBroadcastJitterMs: Number(process.env.JITTER_MIN_BROADCAST_MS) || 100,
  maxBroadcastJitterMs: Number(process.env.JITTER_MAX_BROADCAST_MS) || 600, // Kept strictly <= 600ms so nonces and base fees do not go stale
};

export class JitterManager {
  private config: JitterConfig;
  private clock: Clock;
  private prng?: Mulberry32;

  constructor(
    config: Partial<JitterConfig> = {},
    clock: Clock = new RealClock(),
    prng?: Mulberry32
  ) {
    this.config = { ...DEFAULT_JITTER_CONFIG, ...config };
    this.clock = clock;
    this.prng = prng;
  }

  setEnabled(enabled: boolean): void {
    this.config.enabled = enabled;
  }

  isEnabled(): boolean {
    return this.config.enabled;
  }

  async applyJitter(role: 'read' | 'verify' | 'broadcast'): Promise<number> {
    if (!this.config.enabled) return 0;

    let min = 0;
    let max = 0;

    if (role === 'broadcast') {
      min = this.config.minBroadcastJitterMs;
      max = this.config.maxBroadcastJitterMs;
    } else {
      min = this.config.minReadJitterMs;
      max = this.config.maxReadJitterMs;
    }

    const delayMs = this.randomBetween(min, max);
    if (delayMs > 0) {
      await this.clock.sleep(delayMs);
    }
    return delayMs;
  }

  private randomBetween(min: number, max: number): number {
    if (min >= max) return min;
    if (this.prng) {
      return this.prng.nextInt(min, max);
    }
    return Math.floor(Math.random() * (max - min + 1)) + min;
  }
}

