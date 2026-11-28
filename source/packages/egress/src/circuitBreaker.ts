import type { CircuitBreakerConfig } from './types.ts';

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export class EndpointCircuitBreaker {
  private readonly config: CircuitBreakerConfig;
  private state: CircuitState = 'CLOSED';
  private consecutiveFailures = 0;
  private cooldownExpiration = 0;

  constructor(config: CircuitBreakerConfig) {
    this.config = config;
  }

  isAvailable(): boolean {
    const now = Date.now();
    if (this.state === 'OPEN') {
      if (now >= this.cooldownExpiration) {
        this.state = 'HALF_OPEN';
        return true;
      }
      return false;
    }
    return true;
  }

  getState(): CircuitState {
    this.isAvailable(); // update state if cooldown expired
    return this.state;
  }

  getConsecutiveFailures(): number {
    return this.consecutiveFailures;
  }

  recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.state = 'CLOSED';
  }

  recordFailure(): void {
    this.consecutiveFailures++;
    if (this.consecutiveFailures >= this.config.failureThreshold) {
      this.state = 'OPEN';
      this.cooldownExpiration = Date.now() + this.config.cooldownMs;
    }
  }

  reset(): void {
    this.consecutiveFailures = 0;
    this.state = 'CLOSED';
    this.cooldownExpiration = 0;
  }
}
