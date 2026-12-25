/** Gateway-level failures: the backend was unreachable or restarting. */
const RETRYABLE_STATUS = new Set([499, 502, 503, 504]);
const RETRY_DELAYS_MS = [1500, 4000];
const ATTEMPT_TIMEOUT_MS = 30_000;

/**
 * POST an order, retrying when the network or the backend is briefly down.
 *
 * Safe to repeat: POST /orders absorbs re-submissions of the same phone number
 * within 3 minutes into one order (orders.py). The worst case here is about
 * 95 s, which stays inside that window. Business errors (4xx, 500) are
 * returned as is and never retried.
 */
export async function submitWithRetry(url: string, init: RequestInit): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const isLast = attempt >= RETRY_DELAYS_MS.length;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ATTEMPT_TIMEOUT_MS);
    try {
      const res = await fetch(url, { ...init, signal: controller.signal });
      if (isLast || !RETRYABLE_STATUS.has(res.status)) return res;
    } catch (err) {
      if (isLast) throw err;
    } finally {
      clearTimeout(timer);
    }
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt]));
  }
}
