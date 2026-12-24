/**
 * Runtime detection for ssrfSafeFetch and getSSRFCapabilities, aligned with
 * @peac/jwks-cache selectTransport through the shared table in
 * tests/fixtures/address-policy/runtime-transport.json. Node.js-compatible
 * runtimes with the Node.js built-ins (Node.js, Bun, Deno 2) resolve and check
 * addresses, also when other code defines a Deno or EdgeRuntime global;
 * Cloudflare Workers, Vercel Edge and Deno without the built-ins use fetch().
 *
 * Name resolution and connections are recorded and refused, and the global
 * fetch() is a stub; nothing leaves the process.
 */

import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { detectRuntime, usesAddressChecks, type RuntimeGlobals } from '../src/_internal/runtime';
import {
  getSSRFCapabilities,
  resetSSRFCapabilitiesCache,
  ssrfSafeFetch,
} from '../src/ssrf-safe-fetch';

interface TransportCase {
  name: string;
  globals: Record<string, unknown>;
  runtime: string;
  transport: 'address' | 'fetch';
}

const TABLE = JSON.parse(
  readFileSync(
    join(__dirname, '../../../tests/fixtures/address-policy/runtime-transport.json'),
    'utf8'
  )
) as { cases: TransportCase[] };

/** Turn the modelled `getBuiltinModule: true` into a function. */
function modelGlobals(globals: Record<string, unknown>): RuntimeGlobals {
  const model = structuredClone(globals) as Record<string, unknown>;
  const proc = model.process as Record<string, unknown> | undefined;
  if (proc && proc.getBuiltinModule === true) {
    proc.getBuiltinModule = () => undefined;
  }
  return model as RuntimeGlobals;
}

const recorded = vi.hoisted(() => ({
  lookups: [] as string[],
  requests: [] as string[],
  dnsBroken: false,
}));

vi.mock('dns', async (importOriginal) => {
  const actual = await importOriginal<typeof import('dns')>();
  const resolve4 = (
    hostname: string,
    callback: (err: NodeJS.ErrnoException | null, addresses: string[]) => void
  ): void => {
    if (recorded.dnsBroken) throw new TypeError('dns.resolve4 is not available');
    recorded.lookups.push(hostname);
    callback(null, ['93.184.216.34']);
  };
  const resolve6 = (
    _hostname: string,
    callback: (err: NodeJS.ErrnoException | null, addresses: string[]) => void
  ): void => {
    if (recorded.dnsBroken) throw new TypeError('dns.resolve6 is not available');
    callback(Object.assign(new Error('no data'), { code: 'ENODATA' }), []);
  };
  return { ...actual, default: { ...actual, resolve4, resolve6 }, resolve4, resolve6 };
});

// Every request is recorded and refused; no socket is opened
vi.mock('https', async (importOriginal) => {
  const actual = await importOriginal<typeof import('https')>();
  const request = ((url: URL) => {
    recorded.requests.push(url.href);
    const req = new EventEmitter() as EventEmitter & { end(): void };
    req.end = () => {
      process.nextTick(() => req.emit('error', new Error('connections are refused in this test')));
    };
    return req;
  }) as unknown as typeof actual.request;
  return { ...actual, default: { ...actual, request }, request };
});

const fetchStub = vi.fn(
  async (_input: string | URL | Request, _init?: RequestInit) =>
    new Response('{"keys":[]}', { status: 200, headers: { 'content-type': 'application/json' } })
);

type Stub = { name: string; apply: () => void };

const proc = process as { getBuiltinModule?: unknown };
const originalGetBuiltinModule = proc.getBuiltinModule;

/** Model a runtime that reports process.versions.node without the built-ins. */
const withoutBuiltins = (): void => {
  proc.getBuiltinModule = undefined;
};

const asBun = (): void => {
  Object.defineProperty(process.versions, 'bun', {
    value: '1.2.0',
    configurable: true,
    enumerable: true,
  });
  vi.stubGlobal('HTMLRewriter', class {});
  vi.stubGlobal('caches', {});
};

const FETCH_RUNTIMES: Array<Stub & { runtime: string }> = [
  {
    name: 'Vercel Edge (EdgeRuntime set, process.versions.node without the built-ins)',
    runtime: 'edge-generic',
    apply: () => {
      vi.stubGlobal('EdgeRuntime', 'edge-runtime');
      withoutBuiltins();
    },
  },
  {
    name: 'Cloudflare Workers with nodejs_compat (user agent, Node.js-style process)',
    runtime: 'cloudflare-workers',
    apply: () => vi.stubGlobal('navigator', { userAgent: 'Cloudflare-Workers' }),
  },
  {
    name: 'Deno without the Node.js built-ins',
    runtime: 'deno',
    apply: () => {
      vi.stubGlobal('Deno', { version: { deno: '2.0.0' } });
      withoutBuiltins();
    },
  },
];

const ADDRESS_RUNTIMES: Array<Stub & { runtime: string }> = [
  { name: 'Node.js', runtime: 'node', apply: () => undefined },
  { name: 'Bun (with Workers-style globals)', runtime: 'bun', apply: asBun },
  {
    name: 'Deno 2 with the Node.js built-ins',
    runtime: 'node',
    apply: () => {
      vi.stubGlobal('Deno', { version: { deno: '2.9.8' } });
      vi.stubGlobal('navigator', { userAgent: 'Deno/2.9.8' });
    },
  },
  {
    name: 'Node.js with a Deno global defined by other code',
    runtime: 'node',
    apply: () => vi.stubGlobal('Deno', { version: { deno: 'shim' } }),
  },
  {
    name: 'Node.js with an EdgeRuntime global defined by other code',
    runtime: 'node',
    apply: () => vi.stubGlobal('EdgeRuntime', 'edge-runtime'),
  },
  {
    name: 'Node.js with Deno and EdgeRuntime globals defined by other code',
    runtime: 'node',
    apply: () => {
      vi.stubGlobal('Deno', { version: { deno: 'shim' } });
      vi.stubGlobal('EdgeRuntime', 'edge-runtime');
    },
  },
];

beforeEach(() => {
  recorded.lookups = [];
  recorded.requests = [];
  recorded.dnsBroken = false;
  fetchStub.mockClear();
  vi.stubGlobal('fetch', fetchStub);
  resetSSRFCapabilitiesCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete (process.versions as Record<string, unknown>).bun;
  proc.getBuiltinModule = originalGetBuiltinModule;
  resetSSRFCapabilitiesCache();
});

describe('detectRuntime', () => {
  it('has a non-empty shared detection table', () => {
    expect(TABLE.cases.length).toBeGreaterThan(10);
  });

  it.each(TABLE.cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const kind = detectRuntime(modelGlobals(c.globals));
    expect(kind).toBe(c.runtime);
    expect(usesAddressChecks(kind)).toBe(c.transport === 'address');
  });

  it('checks addresses only for the node and bun kinds', () => {
    expect(usesAddressChecks('node')).toBe(true);
    expect(usesAddressChecks('bun')).toBe(true);
    for (const kind of ['deno', 'browser', 'cloudflare-workers', 'edge-generic'] as const) {
      expect(usesAddressChecks(kind)).toBe(false);
    }
  });
});

describe.each(FETCH_RUNTIMES)('$name', ({ apply, runtime }) => {
  it('reports no DNS pre-resolution', () => {
    apply();
    expect(getSSRFCapabilities()).toMatchObject({ runtime, dnsPreResolution: false });
  });

  it('fetches through fetch() without a lookup or a direct connection', async () => {
    apply();
    const result = await ssrfSafeFetch('https://keys.example/jwks.json');

    expect(result).toMatchObject({ ok: true, status: 200 });
    expect(fetchStub).toHaveBeenCalledTimes(1);
    expect(fetchStub.mock.calls[0][0]).toBe('https://keys.example/jwks.json');
    expect(fetchStub.mock.calls[0][1]).toMatchObject({ redirect: 'manual' });
    expect(recorded.lookups).toEqual([]);
    expect(recorded.requests).toEqual([]);
  });

  it('still refuses a private IP-literal host before fetch()', async () => {
    apply();
    const result = await ssrfSafeFetch('https://10.0.0.1/jwks.json');

    expect(result).toMatchObject({ ok: false, reason: 'private_ip' });
    expect(fetchStub).not.toHaveBeenCalled();
  });
});

describe.each(ADDRESS_RUNTIMES)('$name', ({ apply, runtime }) => {
  it('reports DNS pre-resolution', () => {
    apply();
    expect(getSSRFCapabilities()).toMatchObject({ runtime, dnsPreResolution: true });
  });

  it('resolves and checks the address and connects directly, never through fetch()', async () => {
    apply();
    const result = await ssrfSafeFetch('https://keys.example/jwks.json');

    // The connection itself is refused by this test
    expect(result).toMatchObject({ ok: false, reason: 'network_error' });
    expect(recorded.lookups).toEqual(['keys.example']);
    expect(recorded.requests).toEqual(['https://keys.example/jwks.json']);
    expect(fetchStub).not.toHaveBeenCalled();
  });
});

describe('Node.js without usable built-ins', () => {
  it('fails closed instead of falling back to fetch()', async () => {
    recorded.dnsBroken = true;
    const result = await ssrfSafeFetch('https://keys.example/jwks.json');

    expect(result).toMatchObject({ ok: false, reason: 'dns_failure' });
    expect(recorded.requests).toEqual([]);
    expect(fetchStub).not.toHaveBeenCalled();
  });
});
