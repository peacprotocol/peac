/**
 * Bounded fetch for key documents.
 *
 * Every fetch has one deadline (`timeoutMs`) that covers name resolution,
 * connecting, the response headers and the whole response body. The body is
 * read as a stream and abandoned as soon as it passes `maxResponseBytes`.
 * Redirects are not followed. A URL whose port is on the WHATWG Fetch
 * bad-port list (see bad-ports.ts) is refused before any name lookup, with
 * every transport.
 *
 * On Node.js, Bun and Deno 2 the host name is resolved once, every address in the
 * answer must be a global unicast address (see address-policy.ts), and the
 * connection is made only to those addresses: the socket lookup returns the
 * checked answer, so the name is not resolved again between the check and the
 * connection. The URL host is still used for the Host header, TLS server name
 * and certificate verification.
 *
 * Edge runtimes (Cloudflare Workers, Vercel Edge, Fastly Compute, Akamai
 * EdgeWorkers, browsers) and Deno without the Node.js built-ins resolve names
 * inside fetch(), so there the resolved address cannot be checked by this
 * package. The URL checks, the size limit and the deadline still apply.
 */

import { classifyAddress, hostIpLiteral } from './address-policy.js';
import { hasBadPort } from './bad-ports.js';
import { ErrorCodes, JwksError } from './errors.js';
import { isLocalhostHost } from './security.js';

/** Limits applied to one key-document fetch. */
export interface FetchLimits {
  /** Deadline for the whole fetch, including the body, in milliseconds */
  timeoutMs: number;
  /** Largest accepted response body, in bytes */
  maxResponseBytes: number;
  /** Allow loopback answers for localhost names (development only) */
  allowLocalhost: boolean;
}

/** A fetched key document. */
export interface KeyDocument {
  /** Response headers */
  headers: Headers;
  /** Response body decoded as UTF-8 */
  body: string;
}

/**
 * How the request is made: `node` resolves and checks addresses before
 * connecting; `fetch` uses the runtime's fetch().
 */
export type Transport = 'node' | 'fetch';

// Structural types for the Node.js built-ins used here, so this package does
// not need Node.js type definitions or imports that edge bundlers would reject.
interface LookupEntry {
  address: string;
  family: number;
}

type LookupCallback = (
  error: Error | null,
  address: string | LookupEntry[],
  family?: number
) => void;

interface NodeDns {
  promises: {
    lookup(hostname: string, options: { all: true }): Promise<LookupEntry[]>;
  };
}

interface NodeIncomingMessage {
  statusCode?: number;
  statusMessage?: string;
  headers: Record<string, string | string[] | undefined>;
  on(event: 'data', listener: (chunk: Uint8Array) => void): unknown;
  on(event: 'end' | 'close', listener: () => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  destroy(error?: Error): unknown;
}

interface NodeClientRequest {
  on(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'close', listener: () => void): unknown;
  end(): unknown;
}

interface NodeRequestOptions {
  method: 'GET';
  headers: Record<string, string>;
  lookup: (hostname: string, options: unknown, callback: LookupCallback) => void;
  agent: false;
  signal: AbortSignal;
}

interface NodeHttp {
  request(
    url: URL,
    options: NodeRequestOptions,
    callback: (response: NodeIncomingMessage) => void
  ): NodeClientRequest;
}

interface NodeModules {
  dns: NodeDns;
  http: NodeHttp;
  https: NodeHttp;
}

interface ProcessLike {
  versions?: { node?: unknown; bun?: unknown };
  getBuiltinModule?: (id: string) => unknown;
}

interface RuntimeGlobals {
  process?: ProcessLike;
  EdgeRuntime?: unknown;
  Deno?: unknown;
  navigator?: { userAgent?: unknown };
}

/**
 * Pick the transport for the current runtime. The order matches
 * @peac/protocol runtime detection (src/_internal/runtime.ts); both are
 * checked against tests/fixtures/address-policy/runtime-transport.json.
 *
 * 1. Bun: address checks (it also defines Workers-style globals such as
 *    HTMLRewriter).
 * 2. Cloudflare Workers (navigator.userAgent `Cloudflare-Workers`): fetch(),
 *    also with nodejs_compat, whose Node.js-style http modules do not connect
 *    through the checked lookup.
 * 3. A Node.js-compatible runtime with the Node.js built-ins
 *    (process.versions.node and process.getBuiltinModule; Node.js and Deno 2):
 *    address checks, before the `Deno` and `EdgeRuntime` checks, so a global
 *    that other code defines does not switch the checks off.
 * 4. Vercel Edge (`EdgeRuntime`) and Deno without the Node.js built-ins:
 *    fetch().
 * 5. Node.js without process.getBuiltinModule: address checks, which then
 *    fail closed (see loadNodeModules).
 * 6. Everything else (other Workers configurations, browsers): fetch().
 */
export function selectTransport(g: RuntimeGlobals = globalThis as RuntimeGlobals): Transport {
  const proc = g.process;
  const versions = proc?.versions;
  const reportsNode = typeof versions?.node === 'string';
  if (typeof versions?.bun === 'string') return 'node';
  if (g.navigator?.userAgent === 'Cloudflare-Workers') return 'fetch';
  if (reportsNode && typeof proc?.getBuiltinModule === 'function') return 'node';
  if (typeof g.EdgeRuntime === 'string') return 'fetch';
  if (g.Deno !== undefined) return 'fetch';
  if (reportsNode) return 'node';
  return 'fetch';
}

function loadNodeModules(): NodeModules {
  const proc = (globalThis as RuntimeGlobals).process;
  const load = proc?.getBuiltinModule;
  if (typeof load !== 'function') {
    // Fail closed: without the built-ins the resolved address cannot be checked
    throw new JwksError(
      ErrorCodes.SSRF_BLOCKED,
      'Resolved-address checks need process.getBuiltinModule (Node.js 20.16+ or 22.3+)'
    );
  }
  return {
    dns: load.call(proc, 'node:dns') as NodeDns,
    http: load.call(proc, 'node:http') as NodeHttp,
    https: load.call(proc, 'node:https') as NodeHttp,
  };
}

/**
 * Fetch a key document within the given limits.
 *
 * @throws JwksError with E_SSRF_BLOCKED (address refused), E_JWKS_TOO_LARGE,
 *   E_JWKS_TIMEOUT or E_JWKS_FETCH_FAILED
 */
export async function fetchKeyDocument(
  url: string,
  limits: FetchLimits,
  transport: Transport = selectTransport()
): Promise<KeyDocument> {
  const target = parseFetchUrl(url, limits.allowLocalhost);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The deadline rejects by itself, so the fetch ends at timeoutMs even when
  // the transport does not report the abort
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new JwksError(ErrorCodes.JWKS_TIMEOUT, `Fetch timeout after ${limits.timeoutMs}ms`));
    }, limits.timeoutMs);
  });
  const work = (async (): Promise<KeyDocument> =>
    transport === 'node'
      ? fetchFromCheckedAddresses(target, limits, controller.signal, loadNodeModules())
      : fetchWithRuntime(target, limits, controller.signal))();
  // Once the deadline has won, a late failure of the transport is not reported
  work.catch(() => undefined);

  try {
    return await Promise.race([work, deadline]);
  } catch (error) {
    const timedOut = controller.signal.aborted;
    // Release anything still in flight
    controller.abort();
    if (error instanceof JwksError) {
      throw error;
    }
    if (timedOut) {
      throw new JwksError(ErrorCodes.JWKS_TIMEOUT, `Fetch timeout after ${limits.timeoutMs}ms`);
    }
    throw new JwksError(
      ErrorCodes.JWKS_FETCH_FAILED,
      `Fetch failed: ${error instanceof Error ? error.message : String(error)}`
    );
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Parse the URL and require HTTPS, or plain HTTP for a localhost name when
 * localhost is allowed, and a port that is not a WHATWG Fetch bad port.
 * Callers run validateUrl() first; this keeps the fetch itself, with any
 * transport, from ever using another scheme or a bad port.
 */
function parseFetchUrl(url: string, allowLocalhost: boolean): URL {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    throw new JwksError(ErrorCodes.SSRF_BLOCKED, `Invalid URL: ${url}`);
  }
  const plainLocalhost =
    target.protocol === 'http:' && allowLocalhost && isLocalhostHost(target.hostname);
  if (target.protocol !== 'https:' && !plainLocalhost) {
    throw new JwksError(ErrorCodes.SSRF_BLOCKED, `HTTPS required, got ${target.protocol}`);
  }
  if (hasBadPort(target)) {
    throw new JwksError(ErrorCodes.SSRF_BLOCKED, `Port ${target.port} is blocked`);
  }
  return target;
}

/**
 * Resolve the host once, refuse any answer that contains a disallowed
 * address, then connect only to the checked addresses.
 */
async function fetchFromCheckedAddresses(
  url: URL,
  limits: FetchLimits,
  signal: AbortSignal,
  modules: NodeModules
): Promise<KeyDocument> {
  const hostname = url.hostname;
  const literal = hostIpLiteral(hostname);
  const answer: LookupEntry[] =
    literal !== null
      ? [{ address: literal, family: literal.includes(':') ? 6 : 4 }]
      : await abortable(modules.dns.promises.lookup(hostname, { all: true }), signal);

  if (answer.length === 0) {
    throw new JwksError(ErrorCodes.JWKS_FETCH_FAILED, `No addresses found for ${hostname}`);
  }

  const loopbackAllowed = limits.allowLocalhost && isLocalhostHost(hostname);
  for (const entry of answer) {
    const verdict = classifyAddress(entry.address);
    if (verdict.allowed || (verdict.reason === 'loopback' && loopbackAllowed)) {
      continue;
    }
    throw new JwksError(
      ErrorCodes.SSRF_BLOCKED,
      `Resolved address not allowed for ${hostname} (${verdict.reason})`
    );
  }

  const checked = answer.map((entry) => ({ address: entry.address, family: entry.family }));
  // The answer is given asynchronously, as dns.lookup gives it: Deno reports a
  // connection that --allow-net refuses by throwing from inside the answer,
  // which only reaches the request as an error when the answer comes later
  const lookup = (_hostname: string, options: unknown, callback: LookupCallback): void => {
    const all = typeof options === 'object' && options !== null && 'all' in options && options.all;
    queueMicrotask(() => {
      if (all) {
        callback(null, checked);
      } else {
        callback(null, checked[0].address, checked[0].family);
      }
    });
  };

  const client = url.protocol === 'https:' ? modules.https : modules.http;
  const response = await new Promise<NodeIncomingMessage>((resolve, reject) => {
    let responded = false;
    const request = client.request(
      url,
      {
        method: 'GET',
        headers: { Accept: 'application/json', 'Accept-Encoding': 'identity' },
        lookup,
        agent: false,
        signal,
      },
      (incoming) => {
        responded = true;
        resolve(incoming);
      }
    );
    request.on('error', reject);
    // A request can close without a response and without an 'error' event,
    // for example after a 101 (upgrade) answer; it must still settle
    request.once('close', () => {
      if (!responded) {
        reject(new Error(signal.aborted ? 'aborted' : 'Connection closed before a response'));
      }
    });
    request.end();
  });
  // Keep an error listener attached for the life of the response
  response.on('error', () => undefined);

  const status = response.statusCode ?? 0;
  if (status < 200 || status >= 300) {
    response.destroy();
    const note = status >= 300 && status < 400 ? ' (redirects are not followed)' : '';
    throw new JwksError(
      ErrorCodes.JWKS_FETCH_FAILED,
      `HTTP ${status}: ${response.statusMessage ?? ''}${note}`
    );
  }

  const headers = toHeaders(response.headers);
  if (exceedsDeclaredLength(headers.get('content-length'), limits.maxResponseBytes)) {
    response.destroy();
    throw tooLarge(limits.maxResponseBytes);
  }

  const bytes = await readNodeBody(response, limits.maxResponseBytes, signal);
  return { headers, body: new TextDecoder().decode(bytes) };
}

/** Fetch with the runtime's fetch(); used where addresses cannot be checked. */
async function fetchWithRuntime(
  url: URL,
  limits: FetchLimits,
  signal: AbortSignal
): Promise<KeyDocument> {
  const response = await fetch(url.href, {
    signal,
    // 'manual' returns a redirect as a response, which is refused below.
    // 'error' would be simpler, but Cloudflare Workers rejects it.
    redirect: 'manual',
    headers: { Accept: 'application/json' },
  });

  if (!response.ok) {
    await cancelQuietly(response.body);
    const status = response.status;
    const redirected = response.type === 'opaqueredirect' || (status >= 300 && status < 400);
    const note = redirected ? ' (redirects are not followed)' : '';
    throw new JwksError(
      ErrorCodes.JWKS_FETCH_FAILED,
      `HTTP ${status}: ${response.statusText}${note}`
    );
  }

  if (exceedsDeclaredLength(response.headers.get('content-length'), limits.maxResponseBytes)) {
    await cancelQuietly(response.body);
    throw tooLarge(limits.maxResponseBytes);
  }

  const bytes = await readStreamBody(response.body, limits.maxResponseBytes, signal);
  return { headers: response.headers, body: new TextDecoder().decode(bytes) };
}

/** Read a Node.js response body, stopping as soon as it passes `maxBytes`. */
function readNodeBody(
  response: NodeIncomingMessage,
  maxBytes: number,
  signal: AbortSignal
): Promise<Uint8Array> {
  return new Promise<Uint8Array>((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    let settled = false;

    const finish = (error: Error | null): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      if (error) {
        response.destroy();
        reject(error);
      } else {
        resolve(concat(chunks, total));
      }
    };
    const onAbort = (): void => finish(new Error('aborted'));

    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });

    response.on('data', (chunk: Uint8Array) => {
      if (settled) return;
      total += chunk.byteLength;
      if (total > maxBytes) {
        finish(tooLarge(maxBytes));
        return;
      }
      chunks.push(chunk);
    });
    response.on('end', () => finish(null));
    response.on('error', (error: Error) => finish(error));
    response.on('close', () => finish(new Error('Connection closed before the body was complete')));
  });
}

/** Read a web stream body, stopping as soon as it passes `maxBytes`. */
async function readStreamBody(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  signal: AbortSignal
): Promise<Uint8Array> {
  if (!stream) {
    return new Uint8Array(0);
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await abortable(reader.read(), signal);
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw tooLarge(maxBytes);
      }
      chunks.push(value);
    }
  } catch (error) {
    reader.cancel().catch(() => undefined);
    throw error;
  }
  return concat(chunks, total);
}

/** Settle with `promise`, or reject as soon as `signal` aborts. */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new Error('aborted'));
    if (signal.aborted) {
      promise.catch(() => undefined);
      onAbort();
      return;
    }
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

async function cancelQuietly(stream: ReadableStream<Uint8Array> | null): Promise<void> {
  try {
    await stream?.cancel();
  } catch {
    // The body is being discarded; a cancel failure changes nothing
  }
}

function toHeaders(raw: Record<string, string | string[] | undefined>): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else {
      headers.set(name, value);
    }
  }
  return headers;
}

function exceedsDeclaredLength(value: string | null, maxBytes: number): boolean {
  if (value === null) return false;
  const declared = Number.parseInt(value, 10);
  return Number.isFinite(declared) && declared > maxBytes;
}

function tooLarge(maxBytes: number): JwksError {
  return new JwksError(ErrorCodes.JWKS_TOO_LARGE, `Response larger than ${maxBytes} bytes`);
}

function concat(chunks: readonly Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
