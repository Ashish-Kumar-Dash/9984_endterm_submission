/**
 * Injected Clock abstraction (§PHASE 2A, §PHASE 2B).
 *
 * Allows linkability simulation and jitter code to run on a VirtualClock
 * with instantaneous time advancement, finishing 10 seeds x all conditions
 * in seconds while production uses RealClock.
 */

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export class RealClock implements Clock {
  now(): number {
    return Date.now();
  }

  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

export class VirtualClock implements Clock {
  private currentTime: number;

  constructor(initialTime = 1_700_000_000_000) {
    this.currentTime = initialTime;
  }

  now(): number {
    return this.currentTime;
  }

  advance(ms: number): void {
    if (ms < 0) throw new Error('Cannot advance clock backward');
    this.currentTime += ms;
  }

  async sleep(ms: number): Promise<void> {
    this.advance(ms);
  }
}

