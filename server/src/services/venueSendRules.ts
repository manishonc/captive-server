/**
 * Which provider failures are worth another try (services/venueSendQueue.ts).
 * Pure: no Firestore, so tests can load it without credentials.
 */

/** Meta codes worth another try: rate limits, "something went wrong", service down. */
const WA_TRANSIENT = new Set([1, 2, 4, 17, 341, 80007, 130429, 131000, 131016, 131048, 131056]);

/**
 * Will trying again help? Network errors, timeouts, 429 and 5xx: yes. A provider
 * that answered with a definite refusal (4xx, or a Meta error code outside the
 * transient list): no.
 */
export function isTransientSendError(err: unknown): boolean {
  const e = err as { status?: unknown; statusCode?: unknown; code?: unknown; response?: { status?: unknown }; message?: unknown };
  const message = String(e?.message ?? err ?? '');

  const wa = /\[WHATSAPP API ERROR\] (\d+):/.exec(message);
  if (wa) {
    const code = Number(wa[1]);
    if (code === 429 || (code >= 500 && code < 600)) return true;
    return WA_TRANSIENT.has(code);
  }

  const status = Number(e?.status ?? e?.statusCode ?? e?.response?.status);
  if (Number.isFinite(status) && status > 0) {
    return status === 408 || status === 429 || status >= 500;
  }
  // No HTTP answer at all: network, DNS, timeout.
  return true;
}

