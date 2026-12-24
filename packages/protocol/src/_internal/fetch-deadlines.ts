/**
 * Deadlines that callers inside this package can add to an ssrfSafeFetch call.
 *
 * The public `timeoutMs` option bounds each request (response headers and
 * body) on its own. The discovery helpers also need a deadline for the whole
 * fetch (name resolution, every redirect hop and every body) and, for the
 * issuer configuration, a connection deadline (PEAC-ISSUER.md section 6.2).
 * They attach these to their own options object here, so the exported
 * SSRFFetchOptions type does not change and code outside the package cannot
 * set them.
 */

export interface FetchDeadlines {
  /** Deadline for the whole fetch, in ms: lookups, every redirect hop and the body */
  totalTimeoutMs?: number;
  /**
   * Deadline for each connection, in ms: from opening the socket to the end
   * of the TLS handshake. Applies where ssrfSafeFetch connects by itself
   * (Node.js, Bun, Deno 2); where the runtime's fetch() connects, only the total
   * deadline applies.
   */
  connectTimeoutMs?: number;
}

const attached = new WeakMap<object, FetchDeadlines>();

/** Attach deadlines to an options object; returns the same object. */
export function withFetchDeadlines<T extends object>(options: T, deadlines: FetchDeadlines): T {
  attached.set(options, { ...deadlines });
  return options;
}

/** The deadlines attached to an options object, if any. */
export function fetchDeadlinesFor(options: object): FetchDeadlines | undefined {
  return attached.get(options);
}
