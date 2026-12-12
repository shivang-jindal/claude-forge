/**
 * Cooperative cancellation.
 *
 * An AbortSignal threads through the engine: before a step starts, between
 * retries, and during backoff. A cancelled step is recorded as `skipped`
 * with an explicit reason — never silently dropped — so an interrupted run
 * keeps a complete, auditable state.
 */

export class CancelledError extends Error {
  constructor(message = "run cancelled") {
    super(message);
    this.name = "CancelledError";
  }
}

function cancelMessage(signal: AbortSignal): string {
  const reason = signal.reason ? String(signal.reason) : "";
  return reason ? `cancelled: ${reason}` : "run cancelled";
}

export function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new CancelledError(cancelMessage(signal));
}

/** A sleep that resolves early (by throwing CancelledError) on abort. */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new CancelledError(cancelMessage(signal)));
  if (!signal) return new Promise((r) => setTimeout(r, ms));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      reject(new CancelledError(cancelMessage(signal)));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
