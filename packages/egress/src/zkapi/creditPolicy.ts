export interface CreditPolicyConfig {
  sessionBudgetCapWei: bigint;
  dailyBudgetCapWei: bigint;
  endpointAllowlist: string[];
}

export type PolicyCheckResult =
  | { allowed: true }
  | { allowed: false; code: 'ENDPOINT_NOT_ALLOWLISTED' | 'SESSION_CAP_EXCEEDED' | 'DAILY_CAP_EXCEEDED'; reason: string };

/**
 * Policy engine for zkAPI credit budgets and destination allowlists (§5.14, Phase 3).
 * Enforces spending caps and endpoint restrictions strictly outside the model.
 */
export class CreditPolicy {
  private readonly config: CreditPolicyConfig;
  private dailySpentWei = 0n;
  private lastResetDay: number;

  constructor(config: CreditPolicyConfig) {
    this.config = config;
    this.lastResetDay = this.currentDayIndex();
  }

  private currentDayIndex(): number {
    return Math.floor(Date.now() / 86400000);
  }

  private maybeRollDay(): void {
    const today = this.currentDayIndex();
    if (today > this.lastResetDay) {
      this.dailySpentWei = 0n;
      this.lastResetDay = today;
    }
  }

  checkSessionRequest(budgetWei: bigint, endpointUrl: string): PolicyCheckResult {
    this.maybeRollDay();

    // 1. Destination Allowlist Check
    let hostname: string;
    try {
      const parsed = new URL(endpointUrl);
      hostname = parsed.hostname;
    } catch {
      return {
        allowed: false,
        code: 'ENDPOINT_NOT_ALLOWLISTED',
        reason: `Malformed destination URL: ${endpointUrl}`,
      };
    }

    const isAllowlisted = this.config.endpointAllowlist.some(
      (allowed) => hostname === allowed || hostname.endsWith(`.${allowed}`)
    );

    if (!isAllowlisted) {
      return {
        allowed: false,
        code: 'ENDPOINT_NOT_ALLOWLISTED',
        reason: `Endpoint ${hostname} is not on the credit destination allowlist`,
      };
    }

    // 2. Per-Session Cap Check
    if (budgetWei > this.config.sessionBudgetCapWei) {
      return {
        allowed: false,
        code: 'SESSION_CAP_EXCEEDED',
        reason: `Requested session budget ${budgetWei} wei exceeds session cap ${this.config.sessionBudgetCapWei} wei`,
      };
    }

    // 3. Cumulative Daily Cap Check
    if (this.dailySpentWei + budgetWei > this.config.dailyBudgetCapWei) {
      return {
        allowed: false,
        code: 'DAILY_CAP_EXCEEDED',
        reason: `Requested session budget ${budgetWei} wei exceeds remaining daily budget (${this.config.dailyBudgetCapWei - this.dailySpentWei} wei remaining)`,
      };
    }

    return { allowed: true };
  }

  recordSpent(amountWei: bigint): void {
    this.maybeRollDay();
    this.dailySpentWei += amountWei;
  }

  getDailySpent(): bigint {
    this.maybeRollDay();
    return this.dailySpentWei;
  }

  resetDaily(): void {
    this.dailySpentWei = 0n;
    this.lastResetDay = this.currentDayIndex();
  }
}

