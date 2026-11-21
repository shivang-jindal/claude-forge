/**
 * Retry policies with jitter.
 *
 * Fixed exponential backoff makes a fleet of failing workers retry in lockstep
 * and hammer the provider. This adds full jitter (and optional decorrelation)
 * behind an injectable RNG so it is deterministic in tests.
 */

export interface RetryPolicy {
  /** Additional attempts after the first. Default 0. */
  retries?: number;
  /** First retry delay. Default 1000ms. */
  baseMs?: number;
  /** Exponential multiplier. Default 2. */
  factor?: number;
  /** Upper bound on delay. Default 8000ms. */
  maxMs?: number;
  /** Jitter as a fraction of the computed delay, 0–1. Default 0.25. */
  jitter?: number;
  /** Return false to stop retrying this error. */
  shouldRetry?: (error: unknown) => boolean;
}

export type RandomFn = () => number;

/** Delay before a given retry attempt (attempt 1 = first retry). */
export function delayFor(attempt: number, policy: RetryPolicy = {}, rng: RandomFn = Math.random): number {
  const base = policy.baseMs ?? 1000;
  const factor = policy.factor ?? 2;
  const cap = policy.maxMs ?? 8000;
  const jitter = Math.max(0, Math.min(1, policy.jitter ?? 0.25));

  const exponential = Math.min(cap, base * factor ** Math.max(0, attempt - 1));
  // Full jitter: uniform in [d*(1-j), d*(1+j)], then clamped to the cap.
  const spread = exponential * jitter;
  const value = exponential - spread + rng() * 2 * spread;
  return Math.max(0, Math.min(cap, Math.round(value)));
}

/** A policy that never retries. */
export const NO_RETRY: RetryPolicy = { retries: 0 };

/** Transform a step's `retries` number into a policy, preserving old configs. */
export function policyFromRetries(retries: number | undefined, override?: RetryPolicy): RetryPolicy {
  return { retries: retries ?? 0, ...(override ?? {}) };
}
