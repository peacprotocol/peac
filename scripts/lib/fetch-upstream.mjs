/**
 * Read-only GET for the upstream drift checks. A connection failure is retried;
 * an HTTP error status or a redirect is not accepted. Node built-ins only.
 */

import { setTimeout as delay } from 'node:timers/promises';

const TIMEOUT_MS = 20_000;
const ATTEMPTS = 3;

export async function fetchUpstream(url, { headers = {}, retryDelayMs = 1_000 } = {}) {
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetch(url, {
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      if (attempt < ATTEMPTS) {
        await delay(retryDelayMs);
        continue;
      }
      throw new Error(`fetch failed: ${url} -> ${err.cause?.message || err.message}`);
    }
    if (!res.ok) throw new Error(`fetch failed: ${url} -> HTTP ${res.status}`);
    return res;
  }
}
