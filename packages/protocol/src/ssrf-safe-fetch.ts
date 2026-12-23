/**
 * SSRF-safe fetch utility for PEAC verifiers
 *
 * Implements SSRF protection per VERIFIER-SECURITY-MODEL.md:
 * - HTTPS only
 * - Allow only global unicast addresses: every block in the IANA IPv4 and IPv6
 *   special-purpose registries is refused, including private, loopback,
 *   link-local, shared, multicast and reserved ranges; IPv4-mapped and NAT64
 *   forms are judged by the embedded IPv4 address
 * - Fail closed when DNS returns no addresses
 * - Connect only to the vetted addresses (no second resolution)
 * - Redirect limits and scheme downgrade protection
 *
 * ## Security Model: Best-Effort Protection
 *
 * **IMPORTANT**: SSRF protection is BEST-EFFORT, not a guarantee. The level of
 * protection depends on the runtime environment's capabilities. In environments
 * without DNS pre-resolution (browsers, edge workers), protection is limited to
 * URL scheme validation and response limits. Defense-in-depth: combine with
 * network-level controls (firewalls, egress filtering) in production.
 *
 * ## Hard Invariants (ALWAYS Enforced)
 *
 * These protections are enforced in ALL runtimes:
 *
 * | Invariant | Enforcement |
 * |-----------|-------------|
 * | HTTPS only | URL scheme validation before fetch |
 * | No bad ports | WHATWG Fetch bad-port list checked on the URL before any lookup |
 * | No redirects (pointer fetch) | `redirect: 'manual'` + policy check |
 * | Response size cap | Streaming with byte counter, abort on limit |
 * | Timeout | AbortController with configurable timeout |
 * | No scheme downgrade | Redirect target scheme validation |
 *
 * ## Runtime-Dependent Protections
 *
 * These protections require DNS pre-resolution capability:
 *
 * | Protection | Requires |
 * |------------|----------|
 * | Special-purpose address blocking (global unicast only) | DNS pre-resolution |
 * | Connection to the vetted address only | DNS pre-resolution + `https` module |
 *
 * ## Runtime Capability Model
 *
 * SSRF protection capabilities vary by runtime environment:
 *
 * | Runtime           | DNS Pre-Resolution | IP Blocking | Notes |
 * |-------------------|-------------------|-------------|-------|
 * | Node.js           | YES               | YES         | Resolve once, vet, connect to the vetted address |
 * | Browser           | NO                | NO          | Relies on server-side validation |
 * | Cloudflare Workers| NO                | NO          | fetch(), also with nodejs_compat; relies on CF network |
 * | Vercel Edge       | NO                | NO          | fetch(), also when process.versions.node is present |
 * | Deno 2            | YES               | YES         | Node.js built-ins (process.getBuiltinModule); reported as `node` |
 * | Deno, older       | NO                | NO          | fetch() when the Node.js built-ins are not available |
 * | Bun               | YES               | YES         | Compatible with Node.js dns module |
 *
 * Detection follows @peac/jwks-cache (see _internal/runtime.ts). On Node.js,
 * Bun and Deno 2 the fetch fails, rather than falling back to fetch(), when
 * the built-in modules cannot be used. Use `getSSRFCapabilities()` to detect
 * runtime capabilities.
 *
 * @packageDocumentation
 */

import type { LookupAddress, LookupOptions } from 'dns';
import { VERIFIER_LIMITS, VERIFIER_NETWORK } from '@peac/kernel';
import { classifyAddress, hostIpLiteral } from './_internal/address-policy.js';
import { hasBadPort } from './_internal/bad-ports.js';
import { fetchDeadlinesFor } from './_internal/fetch-deadlines.js';
import { detectRuntime, usesAddressChecks } from './_internal/runtime.js';

// ---------------------------------------------------------------------------
// SSRF Capability Model
// ---------------------------------------------------------------------------

/**
 * Runtime environment where SSRF protection is running
 */
export type SSRFRuntime =
  | 'node'
  | 'bun'
  | 'deno'
  | 'browser'
  | 'cloudflare-workers'
  | 'edge-generic'
  | 'unknown';

/**
 * SSRF protection capabilities available in the current runtime
 *
 * These capabilities determine what security measures can be applied:
 * - `dnsPreResolution`: Can resolve hostnames to IPs before connecting
 * - `ipBlocking`: Can inspect and block connections based on resolved IPs
 * - `networkIsolation`: Runtime provides network-level isolation (e.g., CF Workers)
 *
 * When `dnsPreResolution` is false, SSRF protection is limited to:
 * - URL scheme validation (HTTPS only)
 * - Hostname pattern matching (if configured)
 * - Response size limits
 * - Timeout enforcement
 *
 * This is a defense-in-depth model: even without DNS pre-resolution,
 * multiple layers of protection remain active.
 */
export interface SSRFCapabilities {
  /** Detected runtime environment */
  runtime: SSRFRuntime;
  /** Can resolve DNS before making HTTP connection */
  dnsPreResolution: boolean;
  /** Can block connections based on resolved IP addresses */
  ipBlocking: boolean;
  /** Runtime provides network-level isolation */
  networkIsolation: boolean;
  /** Human-readable description of protection level */
  protectionLevel: 'full' | 'partial' | 'minimal';
  /** Advisory notes for operators */
  notes: string[];
}

/**
 * Cached capabilities (detected once per process)
 */
let cachedCapabilities: SSRFCapabilities | null = null;

/**
 * Detect SSRF protection capabilities for the current runtime
 *
 * This function performs runtime detection and returns a capability object
 * that describes what SSRF protections are available.
 *
 * @returns SSRF capabilities for the current runtime
 *
 * @example
 * ```typescript
 * const caps = getSSRFCapabilities();
 * if (!caps.dnsPreResolution) {
 *   console.warn('Running without DNS pre-resolution; SSRF protection is limited');
 * }
 * ```
 */
export function getSSRFCapabilities(): SSRFCapabilities {
  if (cachedCapabilities) {
    return cachedCapabilities;
  }

  cachedCapabilities = detectCapabilities();
  return cachedCapabilities;
}

/**
 * Internal: Detect runtime capabilities
 *
 * Uses the same runtime detection as ssrfSafeFetch (see
 * _internal/runtime.ts): Bun, Node.js and Deno 2 (reported as `node`)
 * resolve and check addresses; Cloudflare Workers use fetch() even with
 * nodejs_compat, and Vercel Edge and Deno without the Node.js built-ins use
 * fetch().
 */
function detectCapabilities(): SSRFCapabilities {
  switch (detectRuntime()) {
    case 'node':
      return {
        runtime: 'node',
        dnsPreResolution: true,
        ipBlocking: true,
        networkIsolation: false,
        protectionLevel: 'full',
        notes: [
          'Hostnames are resolved once via the Node.js dns module',
          'Every resolved address must be a global unicast address',
          'The connection is made only to a vetted address',
        ],
      };

    case 'bun':
      return {
        runtime: 'bun',
        dnsPreResolution: true,
        ipBlocking: true,
        networkIsolation: false,
        protectionLevel: 'full',
        notes: [
          'Hostnames are resolved once via the dns module (Node.js compatibility)',
          'Every resolved address must be a global unicast address',
          'The connection is made only to a vetted address',
        ],
      };

    case 'deno':
      return {
        runtime: 'deno',
        dnsPreResolution: false,
        ipBlocking: false,
        networkIsolation: false,
        protectionLevel: 'partial',
        notes: [
          'Requests go through fetch(); this Deno does not provide the Node.js built-ins (process.getBuiltinModule)',
          'SSRF protection limited to URL validation and response limits',
          'Consider using Deno.connect with hostname resolution for enhanced protection',
        ],
      };

    case 'cloudflare-workers':
      return {
        runtime: 'cloudflare-workers',
        dnsPreResolution: false,
        ipBlocking: false,
        networkIsolation: true,
        protectionLevel: 'partial',
        notes: [
          'Cloudflare Workers provide network-level isolation',
          'Requests go through fetch(); DNS pre-resolution is not used, even with nodejs_compat',
          'CF network blocks many SSRF vectors at infrastructure level',
          'SSRF protection supplemented by URL validation and response limits',
        ],
      };

    case 'browser':
      return {
        runtime: 'browser',
        dnsPreResolution: false,
        ipBlocking: false,
        networkIsolation: false,
        protectionLevel: 'minimal',
        notes: [
          'Browser environment detected; DNS pre-resolution not available',
          'SSRF protection limited to URL scheme validation',
          'Consider validating URLs server-side before browser fetch',
          'Same-origin policy provides some protection against SSRF',
        ],
      };

    case 'edge-generic':
    default:
      return {
        runtime: 'edge-generic',
        dnsPreResolution: false,
        ipBlocking: false,
        networkIsolation: false,
        protectionLevel: 'partial',
        notes: [
          'Edge runtime detected; requests go through fetch() without DNS pre-resolution',
          'SSRF protection limited to URL validation and response limits',
          'Verify runtime provides additional network-level protections',
        ],
      };
  }
}

/**
 * Reset cached capabilities (for testing)
 * @internal
 */
export function resetSSRFCapabilitiesCache(): void {
  cachedCapabilities = null;
}

/**
 * SSRF fetch options
 */
export interface SSRFFetchOptions {
  /** Timeout in milliseconds (default: VERIFIER_LIMITS.fetchTimeoutMs) */
  timeoutMs?: number;
  /** Maximum response size in bytes (default: VERIFIER_LIMITS.maxResponseBytes) */
  maxBytes?: number;
  /** Maximum redirects to follow (default: 0 for SSRF safety) */
  maxRedirects?: number;
  /** Allow redirects (default: VERIFIER_NETWORK.allowRedirects) */
  allowRedirects?: boolean;
  /**
   * Allow cross-origin redirects (default: true for CDN compatibility).
   * When true, redirects to different origins are allowed if the target passes SSRF checks.
   * When false, redirects must stay within the same origin.
   */
  allowCrossOriginRedirects?: boolean;
  /**
   * How to handle DNS resolution failures (default: 'block' for fail-closed security).
   * - 'block': Treat DNS failure as blocked (fail-closed, recommended)
   * - 'fail': Return network_error and allow caller to decide
   */
  dnsFailureBehavior?: 'block' | 'fail';
  /** Custom headers to include */
  headers?: Record<string, string>;
}

/**
 * SSRF fetch result
 */
export interface SSRFFetchResult {
  /** Whether the fetch succeeded */
  ok: true;
  /** Response status code */
  status: number;
  /** Response body as string */
  body: string;
  /**
   * Raw response bytes for digest computation.
   * Use this for computing digests to avoid encoding round-trip issues.
   */
  rawBytes: Uint8Array;
  /** Response content type */
  contentType?: string;
}

/**
 * SSRF fetch error
 */
export interface SSRFFetchError {
  /** Fetch failed */
  ok: false;
  /** Error reason code */
  reason:
    | 'invalid_url'
    | 'not_https'
    | 'private_ip'
    | 'loopback'
    | 'link_local'
    | 'dns_failure'
    | 'too_many_redirects'
    | 'scheme_downgrade'
    | 'cross_origin_redirect'
    | 'timeout'
    | 'response_too_large'
    | 'jwks_too_many_keys'
    | 'network_error';
  /** Human-readable error message */
  message: string;
  /** Blocked URL (if applicable) */
  blockedUrl?: string;
}

/**
 * Check if an IP address is outside the allowed address space.
 *
 * Only global unicast addresses outside the IANA IPv4 and IPv6 special-purpose
 * blocks are allowed. IPv4-mapped and NAT64 (64:ff9b::/96) IPv6 addresses are
 * judged by the embedded IPv4 address; input that does not parse as an address
 * is blocked.
 */
export function isBlockedIP(
  ip: string
): { blocked: true; reason: 'private_ip' | 'loopback' | 'link_local' } | { blocked: false } {
  const verdict = classifyAddress(ip);
  return verdict.allowed ? { blocked: false } : { blocked: true, reason: verdict.reason };
}

/**
 * DNS resolution result
 */
interface DNSResolutionResult {
  /** Whether resolution succeeded */
  ok: true;
  /** Resolved IP addresses */
  ips: string[];
  /** Whether this is a browser environment (no pre-resolution possible) */
  browser: boolean;
}

/**
 * DNS resolution failure
 */
interface DNSResolutionFailure {
  /** Resolution failed */
  ok: false;
  /** Error message */
  message: string;
}

/**
 * Resolve hostname to IP addresses (platform-specific)
 *
 * On Node.js, Bun and Deno 2 this uses dns.resolve4 / dns.resolve6; if the
 * built-ins cannot be used, resolution fails (it never falls back to
 * fetch()). Where the runtime's fetch() resolves names (Vercel Edge,
 * Cloudflare Workers, Deno without the Node.js built-ins, browsers; see
 * _internal/runtime.ts), IPs cannot be checked before the fetch.
 */
async function resolveHostname(
  hostname: string
): Promise<DNSResolutionResult | DNSResolutionFailure> {
  const addressChecks = usesAddressChecks(detectRuntime());

  // An IP literal is vetted as-is and never sent to DNS
  const literal = hostIpLiteral(hostname);
  if (literal !== null) {
    return { ok: true, ips: [literal], browser: !addressChecks };
  }

  // Node.js, Bun and Deno 2: resolve and check every address before connecting
  if (addressChecks) {
    try {
      const dns = await import('dns');
      const { promisify } = await import('util');
      const resolve4 = promisify(dns.resolve4);
      const resolve6 = promisify(dns.resolve6);

      const results: string[] = [];
      let ipv4Error: Error | null = null;
      let ipv6Error: Error | null = null;

      try {
        const ipv4 = await resolve4(hostname);
        results.push(...ipv4);
      } catch (err) {
        ipv4Error = err as Error;
      }

      try {
        const ipv6 = await resolve6(hostname);
        results.push(...ipv6);
      } catch (err) {
        ipv6Error = err as Error;
      }

      // If we got at least one result, resolution succeeded
      if (results.length > 0) {
        return { ok: true, ips: results, browser: false };
      }

      // Both failed - this is a DNS failure
      if (ipv4Error && ipv6Error) {
        return {
          ok: false,
          message: `DNS resolution failed for ${hostname}: ${ipv4Error.message}`,
        };
      }

      // An empty answer leaves nothing to vet: fail closed
      return {
        ok: false,
        message: `DNS resolution returned no addresses for ${hostname}`,
      };
    } catch (err) {
      // DNS module import failed or other error
      return {
        ok: false,
        message: `DNS resolution error: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  // Browser environment: cannot pre-resolve, return empty
  // SSRF check will rely on server-side validation
  return { ok: true, ips: [], browser: true };
}

const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

// Cancelling an unlocked body does not reject; any error propagates to the caller.
async function discardBody(response: Response): Promise<void> {
  await response.body?.cancel();
}

/** A connection that did not finish its TLS handshake within its deadline. */
class ConnectTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`Connection timeout after ${timeoutMs}ms`);
    this.name = 'ConnectTimeoutError';
  }
}

/**
 * Open one TLS connection to a vetted address and close it again, failing
 * with ConnectTimeoutError when no handshake finishes within `timeoutMs`.
 * Returns the address whose handshake finished.
 *
 * Used on Bun, whose node:https client does not expose its connection: the
 * request's 'socket' event carries a placeholder that emits no
 * 'secureConnect' (observed on Bun 1.3). The addresses are tried in order
 * under one deadline, but only while no TCP connection has been made: a
 * failure before 'connect' (refused, unreachable) moves to the next address,
 * while a failure after it (the certificate, the TLS handshake) ends the
 * attempt with that error. The certificate is checked as for the request
 * itself; no request is sent on this connection.
 */
async function connectWithin(
  entries: readonly LookupAddress[],
  target: URL,
  host: string,
  timeoutMs: number,
  signal: AbortSignal
): Promise<LookupAddress> {
  const tls = await import('tls');
  const { isIP } = await import('net');
  const port = target.port === '' ? 443 : Number(target.port);
  const servername = isIP(host) === 0 ? host : undefined;

  return new Promise<LookupAddress>((resolve, reject) => {
    let socket: import('tls').TLSSocket | undefined;
    let next = 0;
    let lastError: unknown;
    let settled = false;
    const finish = (err: unknown, reached?: LookupAddress): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      socket?.destroy();
      if (reached !== undefined) resolve(reached);
      else reject(err);
    };
    const onAbort = (): void => finish(signal.reason ?? new Error('Aborted'));
    const timer = setTimeout(() => finish(new ConnectTimeoutError(timeoutMs)), timeoutMs);
    const tryNext = (): void => {
      if (settled) return;
      if (next >= entries.length) {
        finish(lastError ?? new Error('No vetted address accepted a connection'));
        return;
      }
      const entry = entries[next++];
      const attempt = tls.connect({ host: entry.address, port, servername });
      socket = attempt;
      let connected = false;
      let failed = false;
      const fail = (err: Error): void => {
        if (failed || settled) return;
        failed = true;
        attempt.destroy();
        if (connected) {
          finish(err);
        } else {
          lastError = err;
          tryNext();
        }
      };
      attempt.once('connect', () => {
        connected = true;
      });
      attempt.once('secureConnect', () => finish(undefined, entry));
      attempt.on('error', fail);
      attempt.once('close', () =>
        fail(new Error('Connection closed before the TLS handshake finished'))
      );
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    tryNext();
  });
}

/**
 * GET a URL over HTTPS, connecting only to the given vetted addresses.
 *
 * The hostname is never resolved again: the socket lookup returns the vetted
 * addresses, while the URL host is still used for the Host header, TLS SNI and
 * certificate verification. Redirects are not followed. With
 * `connectTimeoutMs`, the request fails with ConnectTimeoutError when the TLS
 * handshake has not finished in time. On Bun, where the request's handshake
 * cannot be observed, that deadline applies to a connection opened first
 * (see connectWithin), the request is then made to the address that
 * connection reached, and the request itself is bounded by `signal`.
 */
async function fetchFromVettedAddresses(
  url: string,
  addresses: readonly string[],
  headers: Record<string, string>,
  signal: AbortSignal,
  connectTimeoutMs?: number
): Promise<Response> {
  const https = await import('https');
  const { isIP } = await import('net');
  const target = new URL(url);
  const host = hostIpLiteral(target.hostname) ?? target.hostname;
  if (addresses.length === 0 || (isIP(host) !== 0 && !addresses.includes(host))) {
    throw new Error(`Refusing to connect to an address that was not vetted: ${host}`);
  }
  const entries: LookupAddress[] = addresses.map((address) => ({
    address,
    family: address.includes(':') ? 6 : 4,
  }));

  let requestEntries: readonly LookupAddress[] = entries;
  let requestConnectTimeoutMs = connectTimeoutMs;
  if (connectTimeoutMs !== undefined && detectRuntime() === 'bun') {
    // The request goes to the same address as the connection opened first
    requestEntries = [await connectWithin(entries, target, host, connectTimeoutMs, signal)];
    requestConnectTimeoutMs = undefined;
  }

  // The answer is given asynchronously, as dns.lookup gives it: Deno reports a
  // connection that --allow-net refuses by throwing from inside the answer,
  // which only reaches the request as an error when the answer comes later
  const lookup = (
    _hostname: string,
    options: LookupOptions,
    callback: (
      err: NodeJS.ErrnoException | null,
      address: string | LookupAddress[],
      family?: number
    ) => void
  ): void => {
    queueMicrotask(() => {
      if (options.all) {
        callback(null, [...requestEntries]);
      } else {
        callback(null, requestEntries[0].address, requestEntries[0].family);
      }
    });
  };

  return new Promise<Response>((resolve, reject) => {
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    let responded = false;
    let destroyedWith: Error | undefined;
    const clearConnectTimer = (): void => {
      if (connectTimer !== undefined) {
        clearTimeout(connectTimer);
        connectTimer = undefined;
      }
    };
    const req = https.request(
      target,
      {
        method: 'GET',
        // The body is not decompressed here, so ask for a plain one
        headers: { 'Accept-Encoding': 'identity', ...headers },
        lookup,
        agent: false,
        signal,
      },
      (res) => {
        responded = true;
        clearConnectTimer();
        try {
          const status = res.statusCode ?? 0;
          const responseHeaders = new Headers();
          for (const [name, value] of Object.entries(res.headers)) {
            if (value === undefined) continue;
            if (Array.isArray(value)) {
              for (const item of value) responseHeaders.append(name, item);
            } else {
              responseHeaders.set(name, value);
            }
          }

          if (NULL_BODY_STATUSES.has(status)) {
            res.resume();
            resolve(new Response(null, { status, headers: responseHeaders }));
            return;
          }

          let settled = false;
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              res.on('data', (chunk: Buffer) => {
                if (settled) return;
                controller.enqueue(new Uint8Array(chunk));
                if ((controller.desiredSize ?? 0) <= 0) res.pause();
              });
              res.on('end', () => {
                if (settled) return;
                settled = true;
                controller.close();
              });
              res.on('error', (err) => {
                if (settled) return;
                settled = true;
                controller.error(err);
              });
              // A response that closes before 'end' must not leave a read pending
              res.on('close', () => {
                if (settled) return;
                settled = true;
                controller.error(new Error('Connection closed before the body was complete'));
              });
            },
            pull() {
              res.resume();
            },
            cancel() {
              settled = true;
              res.destroy();
            },
          });
          resolve(new Response(body, { status, headers: responseHeaders }));
        } catch (err) {
          res.destroy();
          reject(err);
        }
      }
    );
    if (requestConnectTimeoutMs !== undefined) {
      // The connection counts as made once the TLS handshake is done
      connectTimer = setTimeout(() => {
        connectTimer = undefined;
        destroyedWith = new ConnectTimeoutError(requestConnectTimeoutMs);
        req.destroy(destroyedWith);
      }, requestConnectTimeoutMs);
      req.once('socket', (socket) => {
        socket.once('secureConnect', clearConnectTimer);
      });
    }
    req.on('error', (err) => {
      clearConnectTimer();
      reject(err);
    });
    // A request that closes before its response without an 'error' event
    // (Bun, when destroyed or aborted) must still settle
    req.once('close', () => {
      clearConnectTimer();
      if (!responded) {
        reject(
          destroyedWith ??
            (signal.aborted ? (signal.reason ?? new Error('Aborted')) : undefined) ??
            new Error('Connection closed before a response')
        );
      }
    });
    req.end();
  });
}

/**
 * Perform an SSRF-safe fetch
 *
 * This function implements the SSRF protection algorithm from VERIFIER-SECURITY-MODEL.md:
 * 1. Parse URL; reject if not https://, if it contains a user name or password,
 *    or if its port is a WHATWG Fetch bad port (the last two with reason
 *    `invalid_url`, before any lookup)
 * 2. Resolve hostname to IP(s); an empty answer is a failure
 * 3. For each IP: reject unless it is a global unicast address
 * 4. Perform the request with timeout, connecting only to the vetted IPs
 * 5. On redirect: increment counter, reject if > max, apply checks to redirect URL
 * 6. Validate response size
 *
 * @param url - URL to fetch (must be https://)
 * @param options - Fetch options
 * @returns Fetch result or error
 */
export async function ssrfSafeFetch(
  url: string,
  options: SSRFFetchOptions = {}
): Promise<SSRFFetchResult | SSRFFetchError> {
  // Deadlines that callers inside this package may attach (fetch-deadlines.ts)
  const deadlines = fetchDeadlinesFor(options);
  if (deadlines?.totalTimeoutMs === undefined) {
    return fetchWithPolicy(url, options, null, deadlines?.connectTimeoutMs);
  }
  const overall = new AbortController();
  const timer = setTimeout(() => overall.abort(), deadlines.totalTimeoutMs);
  try {
    return await fetchWithPolicy(
      url,
      options,
      { signal: overall.signal, timeoutMs: deadlines.totalTimeoutMs },
      deadlines.connectTimeoutMs
    );
  } finally {
    clearTimeout(timer);
  }
}

/** A deadline for the whole fetch: lookups, every redirect hop and the body. */
interface TotalDeadline {
  signal: AbortSignal;
  timeoutMs: number;
}

const TIMED_OUT = Symbol('timed out');

/** Settle with `promise`, or with TIMED_OUT as soon as the total deadline passes. */
function beforeDeadline<T>(
  promise: Promise<T>,
  total: TotalDeadline | null
): Promise<T | typeof TIMED_OUT> {
  if (total === null) return promise;
  const { signal } = total;
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.resolve(TIMED_OUT);
  }
  return new Promise<T | typeof TIMED_OUT>((resolve, reject) => {
    const onAbort = (): void => resolve(TIMED_OUT);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

function totalTimeoutError(total: TotalDeadline, url: string): SSRFFetchError {
  return {
    ok: false,
    reason: 'timeout',
    message: `Fetch timeout after ${total.timeoutMs}ms: ${url}`,
  };
}

function hasCredentials(url: URL): boolean {
  return url.username !== '' || url.password !== '';
}

function withoutCredentials(url: URL): string {
  const copy = new URL(url.href);
  copy.username = '';
  copy.password = '';
  return copy.href;
}

async function fetchWithPolicy(
  url: string,
  options: SSRFFetchOptions,
  total: TotalDeadline | null,
  connectTimeoutMs: number | undefined
): Promise<SSRFFetchResult | SSRFFetchError> {
  const {
    timeoutMs = VERIFIER_LIMITS.fetchTimeoutMs,
    maxBytes = VERIFIER_LIMITS.maxResponseBytes,
    maxRedirects = 0,
    allowRedirects = VERIFIER_NETWORK.allowRedirects,
    allowCrossOriginRedirects = true, // Default: allow for CDN compatibility
    dnsFailureBehavior = 'block', // Default: fail-closed for security
    headers = {},
  } = options;

  // Step 1: Parse and validate URL
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return {
      ok: false,
      reason: 'invalid_url',
      message: `Invalid URL: ${url}`,
      blockedUrl: url,
    };
  }

  // Step 1b: Require HTTPS
  if (parsedUrl.protocol !== 'https:') {
    return {
      ok: false,
      reason: 'not_https',
      message: `URL must use HTTPS: ${url}`,
      blockedUrl: url,
    };
  }

  // Step 1c: Refuse credentials in the URL, on every runtime
  if (hasCredentials(parsedUrl)) {
    return {
      ok: false,
      reason: 'invalid_url',
      message: `URL must not contain a user name or password: ${withoutCredentials(parsedUrl)}`,
      blockedUrl: withoutCredentials(parsedUrl),
    };
  }

  // Step 1d: Refuse a WHATWG Fetch bad port before any lookup, on every runtime
  if (hasBadPort(parsedUrl)) {
    return {
      ok: false,
      reason: 'invalid_url',
      message: `Port ${parsedUrl.port} is blocked: ${url}`,
      blockedUrl: url,
    };
  }

  // Step 2: Resolve hostname to IPs
  const dnsResult = await beforeDeadline(resolveHostname(parsedUrl.hostname), total);
  if (dnsResult === TIMED_OUT) {
    return totalTimeoutError(total as TotalDeadline, url);
  }

  // Step 2b: Handle DNS resolution failure (fail-closed by default)
  if (!dnsResult.ok) {
    if (dnsFailureBehavior === 'block') {
      return {
        ok: false,
        reason: 'dns_failure',
        message: `DNS resolution blocked: ${dnsResult.message}`,
        blockedUrl: url,
      };
    }
    // dnsFailureBehavior === 'fail': return network_error
    return {
      ok: false,
      reason: 'network_error',
      message: dnsResult.message,
      blockedUrl: url,
    };
  }

  // Step 3: Check each resolved IP (browsers resolve names themselves, so only literals are listed)
  for (const ip of dnsResult.ips) {
    const blockResult = isBlockedIP(ip);
    if (blockResult.blocked) {
      return {
        ok: false,
        reason: blockResult.reason,
        message: `Blocked ${blockResult.reason} address: ${ip} for ${url}`,
        blockedUrl: url,
      };
    }
  }

  // Step 4: Perform fetch with timeout, connecting only to vetted addresses
  let redirectCount = 0;
  let currentUrl = url;
  let vettedAddresses: readonly string[] | null = dnsResult.browser ? null : dnsResult.ips;
  const originalOrigin = parsedUrl.origin;

  while (true) {
    if (total?.signal.aborted) {
      return totalTimeoutError(total, currentUrl);
    }
    // The timeout covers the headers and the whole body of each response; a
    // total deadline, when set, also stops the request in flight
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    const stopOnTotal = (): void => controller.abort();
    total?.signal.addEventListener('abort', stopOnTotal, { once: true });
    try {
      const requestHeaders = {
        Accept: 'application/json, text/plain',
        ...headers,
      };
      const response =
        vettedAddresses === null
          ? await fetch(currentUrl, {
              headers: requestHeaders,
              signal: controller.signal,
              redirect: 'manual', // Handle redirects manually for security
            })
          : await fetchFromVettedAddresses(
              currentUrl,
              vettedAddresses,
              requestHeaders,
              controller.signal,
              connectTimeoutMs
            );

      // Step 5: Handle redirects
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        await discardBody(response);

        if (!location) {
          return {
            ok: false,
            reason: 'network_error',
            message: `Redirect without Location header from ${currentUrl}`,
          };
        }

        // Check redirect policy
        if (!allowRedirects) {
          return {
            ok: false,
            reason: 'too_many_redirects',
            message: `Redirects not allowed: ${currentUrl} -> ${location}`,
            blockedUrl: location,
          };
        }

        // Increment redirect counter
        redirectCount++;
        if (redirectCount > maxRedirects) {
          return {
            ok: false,
            reason: 'too_many_redirects',
            message: `Too many redirects (${redirectCount} > ${maxRedirects})`,
            blockedUrl: location,
          };
        }

        // Resolve redirect URL
        let redirectUrl: URL;
        try {
          redirectUrl = new URL(location, currentUrl);
        } catch {
          return {
            ok: false,
            reason: 'invalid_url',
            message: `Invalid redirect URL: ${location}`,
            blockedUrl: location,
          };
        }

        // Check for scheme downgrade (https -> http)
        if (redirectUrl.protocol !== 'https:') {
          return {
            ok: false,
            reason: 'scheme_downgrade',
            message: `HTTPS to HTTP downgrade not allowed: ${currentUrl} -> ${redirectUrl.href}`,
            blockedUrl: redirectUrl.href,
          };
        }

        // Refuse credentials in the redirect target
        if (hasCredentials(redirectUrl)) {
          return {
            ok: false,
            reason: 'invalid_url',
            message: `Redirect URL must not contain a user name or password: ${withoutCredentials(redirectUrl)}`,
            blockedUrl: withoutCredentials(redirectUrl),
          };
        }

        // Refuse a WHATWG Fetch bad port before resolving the redirect target
        if (hasBadPort(redirectUrl)) {
          return {
            ok: false,
            reason: 'invalid_url',
            message: `Redirect to blocked port ${redirectUrl.port}: ${redirectUrl.href}`,
            blockedUrl: redirectUrl.href,
          };
        }

        // Check for cross-origin redirects (configurable for CDN compatibility)
        if (redirectUrl.origin !== originalOrigin && !allowCrossOriginRedirects) {
          return {
            ok: false,
            reason: 'cross_origin_redirect',
            message: `Cross-origin redirect not allowed: ${originalOrigin} -> ${redirectUrl.origin}`,
            blockedUrl: redirectUrl.href,
          };
        }

        // Check redirect target IPs (DNS resolution + SSRF checks)
        const redirectDnsResult = await beforeDeadline(
          resolveHostname(redirectUrl.hostname),
          total
        );
        if (redirectDnsResult === TIMED_OUT) {
          return totalTimeoutError(total as TotalDeadline, redirectUrl.href);
        }

        // Handle DNS failure for redirect target
        if (!redirectDnsResult.ok) {
          if (dnsFailureBehavior === 'block') {
            return {
              ok: false,
              reason: 'dns_failure',
              message: `Redirect DNS resolution blocked: ${redirectDnsResult.message}`,
              blockedUrl: redirectUrl.href,
            };
          }
          return {
            ok: false,
            reason: 'network_error',
            message: redirectDnsResult.message,
            blockedUrl: redirectUrl.href,
          };
        }

        // Check redirect target IPs (browsers resolve names themselves, so only literals are listed)
        for (const ip of redirectDnsResult.ips) {
          const blockResult = isBlockedIP(ip);
          if (blockResult.blocked) {
            return {
              ok: false,
              reason: blockResult.reason,
              message: `Redirect to blocked ${blockResult.reason} address: ${ip}`,
              blockedUrl: redirectUrl.href,
            };
          }
        }

        currentUrl = redirectUrl.href;
        vettedAddresses = redirectDnsResult.browser ? null : redirectDnsResult.ips;
        continue;
      }

      // Step 6: Validate response size
      const contentLength = response.headers.get('content-length');
      if (contentLength && parseInt(contentLength, 10) > maxBytes) {
        await discardBody(response);
        return {
          ok: false,
          reason: 'response_too_large',
          message: `Response too large: ${contentLength} bytes > ${maxBytes} max`,
        };
      }

      // Read response body with size limit
      const reader = response.body?.getReader();
      if (!reader) {
        const body = await response.text();
        if (body.length > maxBytes) {
          return {
            ok: false,
            reason: 'response_too_large',
            message: `Response too large: ${body.length} bytes > ${maxBytes} max`,
          };
        }
        // Convert body back to bytes for rawBytes (fallback path)
        const rawBytes = new TextEncoder().encode(body);
        return {
          ok: true,
          status: response.status,
          body,
          rawBytes,
          contentType: response.headers.get('content-type') ?? undefined,
        };
      }

      // Stream with size limit
      const chunks: Uint8Array[] = [];
      let totalSize = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        totalSize += value.length;
        if (totalSize > maxBytes) {
          reader.cancel();
          return {
            ok: false,
            reason: 'response_too_large',
            message: `Response too large: ${totalSize} bytes > ${maxBytes} max`,
          };
        }

        chunks.push(value);
      }

      // Concatenate chunks into raw bytes (preserve original bytes for digest)
      const rawBytes = chunks.reduce((acc, chunk) => {
        const result = new Uint8Array(acc.length + chunk.length);
        result.set(acc);
        result.set(chunk, acc.length);
        return result;
      }, new Uint8Array());

      // Decode to string for body
      const body = new TextDecoder().decode(rawBytes);

      return {
        ok: true,
        status: response.status,
        body,
        rawBytes,
        contentType: response.headers.get('content-type') ?? undefined,
      };
    } catch (err) {
      if (total?.signal.aborted) {
        return totalTimeoutError(total, currentUrl);
      }
      if (err instanceof ConnectTimeoutError) {
        return {
          ok: false,
          reason: 'timeout',
          message: `Connection timeout after ${err.timeoutMs}ms: ${currentUrl}`,
        };
      }
      if (
        controller.signal.aborted ||
        (err instanceof Error && (err.name === 'AbortError' || err.message.includes('timeout')))
      ) {
        return {
          ok: false,
          reason: 'timeout',
          message: `Fetch timeout after ${timeoutMs}ms: ${currentUrl}`,
        };
      }

      return {
        ok: false,
        reason: 'network_error',
        message: `Network error: ${err instanceof Error ? err.message : String(err)}`,
      };
    } finally {
      clearTimeout(timeoutId);
      total?.signal.removeEventListener('abort', stopOnTotal);
    }
  }
}

/**
 * Convenience function to fetch JWKS with SSRF protection
 */
export async function fetchJWKSSafe(
  jwksUrl: string,
  options?: Omit<SSRFFetchOptions, 'maxBytes'>
): Promise<SSRFFetchResult | SSRFFetchError> {
  return ssrfSafeFetch(jwksUrl, {
    ...options,
    maxBytes: VERIFIER_LIMITS.maxJwksBytes,
    headers: {
      Accept: 'application/json',
      ...options?.headers,
    },
  });
}

/**
 * Convenience function to fetch pointer target with SSRF protection
 */
export async function fetchPointerSafe(
  pointerUrl: string,
  options?: Omit<SSRFFetchOptions, 'maxBytes'>
): Promise<SSRFFetchResult | SSRFFetchError> {
  return ssrfSafeFetch(pointerUrl, {
    ...options,
    maxBytes: VERIFIER_LIMITS.maxReceiptBytes,
    headers: {
      Accept: 'application/jose, application/json',
      ...options?.headers,
    },
  });
}
