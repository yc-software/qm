export const RATE_LIMIT = "provider_rate_limit";
export const UNAVAILABLE = "dictation_unavailable";

export const TRANSCRIBE_TIMEOUT_MS = 600_000;
export const MEETING_HEARTBEAT_MS = 30_000;
export const MEETING_LIVE_WINDOW_MS = 3 * MEETING_HEARTBEAT_MS;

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

export async function waitForRetry(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const waiting = Promise.withResolvers<void>();
  const timerMs = Math.min(ms, 2 ** 31 - 1);
  const timer = setTimeout(waiting.resolve, timerMs);
  const abort = () => waiting.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    await waiting.promise;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
  if (ms > timerMs) await waitForRetry(ms - timerMs, signal);
}
