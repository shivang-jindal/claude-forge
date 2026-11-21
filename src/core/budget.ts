/**
 * Hard budget enforcement.
 *
 * The ContextManager *compacts* when a conversation gets long, but it cannot
 * stop a run from spending past a cap. BudgetGuard is the hard stop: once the
 * accumulated tokens or dollars cross the limit, the engine stops starting
 * new steps and marks them skipped (with a reason) instead of silently
 * running up a bill.
 *
 * Deliberately simple and dependency-free. A run-level ceiling and an optional
 * per-step ceiling are both supported.
 */

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface BudgetLimits {
  /** Maximum total tokens (input + output) for the whole run. */
  maxTokens?: number;
  /** Maximum total dollars for the whole run. */
  maxCostUsd?: number;
  /** Maximum tokens for any single step. */
  maxTokensPerStep?: number;
  /** Maximum dollars for any single step. */
  maxCostPerStepUsd?: number;
}

export interface BudgetDecision {
  allowed: boolean;
  reason?: string;
  /** Which limit fired. */
  limit?: keyof BudgetLimits;
}

export interface BudgetSnapshot {
  usage: Usage;
  limits: BudgetLimits;
  remainingTokens: number | null;
  remainingUsd: number | null;
  exceeded: boolean;
}

const ZERO: Usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };

export class BudgetGuard {
  private usage: Usage = { ...ZERO };
  private reasonText: string | undefined;
  private limit: keyof BudgetLimits | undefined;
  private readonly limits: BudgetLimits;

  constructor(limits: BudgetLimits = {}) {
    this.limits = limits;
  }

  /** Decide whether another unit of work may start. */
  allow(estimate: Partial<Usage> = {}): BudgetDecision {
    const tokens = this.usage.inputTokens + this.usage.outputTokens + (estimate.inputTokens ?? 0) + (estimate.outputTokens ?? 0);
    const cost = this.usage.costUsd + (estimate.costUsd ?? 0);

    if (this.limits.maxTokens !== undefined && tokens > this.limits.maxTokens) {
      return this.fire("maxTokens", `token budget exceeded (${tokens} > ${this.limits.maxTokens})`);
    }
    if (this.limits.maxCostUsd !== undefined && cost > this.limits.maxCostUsd) {
      return this.fire("maxCostUsd", `cost budget exceeded ($${cost.toFixed(4)} > $${this.limits.maxCostUsd.toFixed(4)})`);
    }
    if (this.limits.maxTokensPerStep !== undefined &&
        (estimate.inputTokens ?? 0) + (estimate.outputTokens ?? 0) > this.limits.maxTokensPerStep) {
      return this.fire("maxTokensPerStep", `step token estimate exceeds per-step cap`);
    }
    if (this.limits.maxCostPerStepUsd !== undefined && (estimate.costUsd ?? 0) > this.limits.maxCostPerStepUsd) {
      return this.fire("maxCostPerStepUsd", `step cost estimate exceeds per-step cap`);
    }
    return { allowed: true };
  }

  /** Record actually-observed usage after a step finishes. */
  record(usage: Partial<Usage>): void {
    this.usage.inputTokens += usage.inputTokens ?? 0;
    this.usage.outputTokens += usage.outputTokens ?? 0;
    this.usage.costUsd += usage.costUsd ?? 0;
    // Re-evaluate so the flag reflects reality, not just estimates.
    const decision = this.allow();
    if (!decision.allowed) this.fire(decision.limit!, decision.reason!);
  }

  get exceeded(): boolean {
    return this.reasonText !== undefined;
  }

  get reason(): string | undefined {
    return this.reasonText;
  }

  snapshot(): BudgetSnapshot {
    const used = this.usage.inputTokens + this.usage.outputTokens;
    return {
      usage: { ...this.usage },
      limits: { ...this.limits },
      remainingTokens: this.limits.maxTokens === undefined ? null : Math.max(0, this.limits.maxTokens - used),
      remainingUsd: this.limits.maxCostUsd === undefined ? null : Math.max(0, this.limits.maxCostUsd - this.usage.costUsd),
      exceeded: this.exceeded,
    };
  }

  reset(): void {
    this.usage = { ...ZERO };
    this.reasonText = undefined;
    this.limit = undefined;
  }

  private fire(limit: keyof BudgetLimits, reason: string): BudgetDecision {
    this.reasonText = reason;
    this.limit = limit;
    return { allowed: false, reason, limit };
  }
}
