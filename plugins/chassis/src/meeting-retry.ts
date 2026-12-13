export const RATE_LIMIT = "provider_rate_limit";
export const UNAVAILABLE = "dictation_unavailable";

export const TRANSCRIBE_TIMEOUT_MS = 600_000;

export function meetingRetryDelay(
  status: number,
  code: unknown,
  retryAfter: string | null | undefined,
  backoff: number,
): number | null {
  if (!(status === 429 && code === RATE_LIMIT) && !(status === 503 && code === UNAVAILABLE)) return null;
  const seconds = Number(retryAfter);
  return Number.isSafeInteger(seconds) && seconds > 0 ? Math.max(backoff, seconds * 1000) : backoff;
}

const MAX_SIGNED_32_BIT_TIMER_MS = 2 ** 31 - 1;

export async function waitForRetry(ms: number, signal: AbortSignal): Promise<void> {
  while (ms > 0) {
    signal.throwIfAborted();
    const chunk = Math.min(ms, MAX_SIGNED_32_BIT_TIMER_MS);
    const waiting = Promise.withResolvers<void>();
    const timer = setTimeout(waiting.resolve, chunk);
    const abort = () => waiting.reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    try {
      await waiting.promise;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
    ms -= chunk;
  }
}
