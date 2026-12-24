/**
 * The runtime fetch() transport (used on edge runtimes) and transport
 * selection. fetch() is replaced by a stub; nothing leaves the process.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchKeyDocument, selectTransport, type FetchLimits } from '../src/fetch.js';
import { ErrorCodes, JwksError } from '../src/errors.js';

const URL_UNDER_TEST = 'https://issuer.example/.well-known/jwks';
const LIMITS: FetchLimits = {
  timeoutMs: 300,
  maxResponseBytes: 1024 * 1024,
  allowLocalhost: false,
};
const CHUNK = new Uint8Array(64 * 1024).fill(0x20);

function stubFetch(makeResponse: () => Response) {
  const spy = vi.fn(async (_input: unknown, _init?: RequestInit) => makeResponse());
  vi.stubGlobal('fetch', spy);
  return spy;
}

async function failure(promise: Promise<unknown>): Promise<JwksError> {
  const error = await promise.then(
    () => {
      throw new Error('expected a rejection');
    },
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(JwksError);
  return error as JwksError;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('runtime fetch transport', () => {
  it('stops pulling a large body near the limit and cancels it', async () => {
    let pulled = 0;
    let cancelled = false;
    stubFetch(
      () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                if (pulled >= 32 * 1024 * 1024) {
                  controller.close();
                  return;
                }
                pulled += CHUNK.byteLength;
                controller.enqueue(CHUNK);
              },
              cancel() {
                cancelled = true;
              },
            },
            { highWaterMark: 0 }
          ),
          { status: 200 }
        )
    );

    const error = await failure(fetchKeyDocument(URL_UNDER_TEST, LIMITS, 'fetch'));

    expect(error.code).toBe(ErrorCodes.JWKS_TOO_LARGE);
    expect(pulled).toBeLessThanOrEqual(LIMITS.maxResponseBytes + 2 * CHUNK.byteLength);
    expect(cancelled).toBe(true);
  });

  it('stops a body that stalls after the headers', async () => {
    let cancelled = false;
    stubFetch(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"keys":['));
            },
            pull() {
              return new Promise<void>(() => {
                // never delivers more data
              });
            },
            cancel() {
              cancelled = true;
            },
          }),
          { status: 200 }
        )
    );

    const started = Date.now();
    const error = await failure(fetchKeyDocument(URL_UNDER_TEST, LIMITS, 'fetch'));

    expect(error.code).toBe(ErrorCodes.JWKS_TIMEOUT);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(cancelled).toBe(true);
  });

  it('refuses a declared Content-Length above the limit', async () => {
    let cancelled = false;
    stubFetch(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            cancel() {
              cancelled = true;
            },
          }),
          { status: 200, headers: { 'content-length': String(2 * 1024 * 1024) } }
        )
    );

    const error = await failure(fetchKeyDocument(URL_UNDER_TEST, LIMITS, 'fetch'));

    expect(error.code).toBe(ErrorCodes.JWKS_TOO_LARGE);
    expect(cancelled).toBe(true);
  });

  it('reports a non-success status as a fetch failure', async () => {
    stubFetch(() => new Response('unavailable', { status: 503 }));

    const error = await failure(fetchKeyDocument(URL_UNDER_TEST, LIMITS, 'fetch'));

    expect(error.code).toBe(ErrorCodes.JWKS_FETCH_FAILED);
  });

  it('maps a rejected fetch to a fetch failure', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('network down');
      })
    );

    const error = await failure(fetchKeyDocument(URL_UNDER_TEST, LIMITS, 'fetch'));

    expect(error.code).toBe(ErrorCodes.JWKS_FETCH_FAILED);
  });

  it('returns the body and headers of a normal response without following redirects', async () => {
    const body = JSON.stringify({ keys: [] });
    const spy = stubFetch(
      () =>
        new Response(body, {
          status: 200,
          headers: { 'content-type': 'application/json', 'cache-control': 'max-age=60' },
        })
    );

    const document = await fetchKeyDocument(URL_UNDER_TEST, LIMITS, 'fetch');

    expect(document.body).toBe(body);
    expect(document.headers.get('cache-control')).toBe('max-age=60');
    const init = spy.mock.calls[0][1];
    // 'manual', not 'error': Cloudflare Workers rejects redirect: 'error'
    expect(init?.redirect).toBe('manual');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it.each([301, 302, 303, 307, 308])('refuses a %i redirect without reading it', async (status) => {
    let cancelled = false;
    stubFetch(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            cancel() {
              cancelled = true;
            },
          }),
          { status, headers: { location: 'https://other.example/keys' } }
        )
    );

    const error = await failure(fetchKeyDocument(URL_UNDER_TEST, LIMITS, 'fetch'));

    expect(error.code).toBe(ErrorCodes.JWKS_FETCH_FAILED);
    expect(error.message).toContain('redirects are not followed');
    expect(cancelled).toBe(true);
  });

  it('refuses an opaque redirect response', async () => {
    const opaque = new Response(null, { status: 200 });
    Object.defineProperty(opaque, 'type', { value: 'opaqueredirect' });
    Object.defineProperty(opaque, 'status', { value: 0 });
    Object.defineProperty(opaque, 'ok', { value: false });
    stubFetch(() => opaque);

    const error = await failure(fetchKeyDocument(URL_UNDER_TEST, LIMITS, 'fetch'));

    expect(error.code).toBe(ErrorCodes.JWKS_FETCH_FAILED);
    expect(error.message).toContain('redirects are not followed');
  });
});

describe('URL scheme', () => {
  it.each([
    ['ftp://issuer.example/.well-known/jwks', false],
    ['http://issuer.example/.well-known/jwks', false],
    ['http://issuer.example/.well-known/jwks', true],
    ['http://localhost:8080/.well-known/jwks', false],
    ['not a url', false],
  ])('refuses %s (allowLocalhost %s) before any request', async (url, allowLocalhost) => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    for (const transport of ['fetch', 'node'] as const) {
      const error = await failure(fetchKeyDocument(url, { ...LIMITS, allowLocalhost }, transport));
      expect(error.code).toBe(ErrorCodes.SSRF_BLOCKED);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

interface TransportCase {
  name: string;
  globals: Record<string, unknown>;
  transport: 'address' | 'fetch';
}

// Shared with @peac/protocol runtime detection
const TRANSPORT_TABLE = JSON.parse(
  readFileSync(
    join(__dirname, '../../../tests/fixtures/address-policy/runtime-transport.json'),
    'utf8'
  )
) as { cases: TransportCase[] };

/** Turn the modelled `getBuiltinModule: true` into a function. */
function modelGlobals(globals: Record<string, unknown>): Parameters<typeof selectTransport>[0] {
  const model = structuredClone(globals) as Record<string, unknown>;
  const proc = model.process as Record<string, unknown> | undefined;
  if (proc && proc.getBuiltinModule === true) {
    proc.getBuiltinModule = () => undefined;
  }
  return model as Parameters<typeof selectTransport>[0];
}

const proc = process as { getBuiltinModule?: unknown };

/** Model a runtime that reports process.versions.node without the built-ins. */
function withoutBuiltins(): () => void {
  const original = proc.getBuiltinModule;
  proc.getBuiltinModule = undefined;
  return () => {
    proc.getBuiltinModule = original;
  };
}

describe('transport selection', () => {
  it('has a non-empty shared detection table', () => {
    expect(TRANSPORT_TABLE.cases.length).toBeGreaterThan(10);
  });

  it.each(TRANSPORT_TABLE.cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    expect(selectTransport(modelGlobals(c.globals))).toBe(
      c.transport === 'address' ? 'node' : 'fetch'
    );
  });

  it('checks addresses on Node.js', () => {
    expect(selectTransport()).toBe('node');
  });

  it('uses fetch() on Vercel and Next.js edge runtimes', () => {
    vi.stubGlobal('EdgeRuntime', 'edge-runtime');
    const restore = withoutBuiltins();
    try {
      expect(selectTransport()).toBe('fetch');
    } finally {
      restore();
    }
  });

  it('uses fetch() on Cloudflare Workers', () => {
    vi.stubGlobal('navigator', { userAgent: 'Cloudflare-Workers' });
    expect(selectTransport()).toBe('fetch');
  });

  it('keeps address checks on Node.js when Workers-style globals are polyfilled', () => {
    vi.stubGlobal('HTMLRewriter', class {});
    expect(selectTransport()).toBe('node');
  });

  it('uses fetch() outside Node.js, Bun and the named edge runtimes', () => {
    const versions = process.versions as Record<string, string | undefined>;
    const descriptor = Object.getOwnPropertyDescriptor(versions, 'node');
    delete versions.node;
    try {
      expect(selectTransport()).toBe('fetch');
    } finally {
      if (descriptor) Object.defineProperty(versions, 'node', descriptor);
    }
  });

  it('keeps address checks on Bun, which also defines HTMLRewriter', () => {
    vi.stubGlobal('HTMLRewriter', class {});
    const versions = process.versions as Record<string, string | undefined>;
    versions.bun = '1.2.0';
    try {
      expect(selectTransport()).toBe('node');
    } finally {
      delete versions.bun;
    }
  });

  it('checks addresses on Deno 2, which provides the Node.js built-ins', () => {
    vi.stubGlobal('Deno', { version: { deno: '2.9.8' } });
    vi.stubGlobal('navigator', { userAgent: 'Deno/2.9.8' });
    expect(selectTransport()).toBe('node');
  });

  it('uses fetch() on Deno without the Node.js built-ins', () => {
    vi.stubGlobal('Deno', {});
    const restore = withoutBuiltins();
    try {
      expect(selectTransport()).toBe('fetch');
    } finally {
      restore();
    }
  });

  it.each([
    ['a Deno global', { Deno: { version: { deno: 'shim' } } }],
    ['an EdgeRuntime global', { EdgeRuntime: 'edge-runtime' }],
    ['Deno and EdgeRuntime globals', { Deno: { version: { deno: 'shim' } }, EdgeRuntime: 'x' }],
  ])('keeps the address check on Node.js when other code defines %s', async (_name, globals) => {
    for (const [key, value] of Object.entries(globals)) vi.stubGlobal(key, value);
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    expect(selectTransport()).toBe('node');
    // A private address is refused before any connection; fetch() is never used
    const error = await failure(fetchKeyDocument('https://10.0.0.1/.well-known/jwks', LIMITS));
    expect(error.code).toBe(ErrorCodes.SSRF_BLOCKED);
    expect(error.message).toContain('private_ip');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('fails closed on Node.js when the built-in modules cannot be loaded', async () => {
    const original = proc.getBuiltinModule;
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    proc.getBuiltinModule = undefined;
    try {
      const error = await failure(fetchKeyDocument(URL_UNDER_TEST, LIMITS, 'node'));
      expect(error.code).toBe(ErrorCodes.SSRF_BLOCKED);
    } finally {
      proc.getBuiltinModule = original;
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
