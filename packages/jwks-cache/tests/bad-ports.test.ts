/**
 * Bad ports (WHATWG Fetch Standard, section 2.9): key fetches refuse a URL
 * whose port is on the list before any name lookup, with both transports. The
 * list is shared with @peac/protocol through
 * tests/fixtures/address-policy/bad-ports.json.
 *
 * Name resolution and connections are recorded and refused, and fetch() is a
 * stub; nothing leaves the process.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BAD_PORTS, hasBadPort } from '../src/bad-ports.js';
import { InMemoryCache } from '../src/cache.js';
import { ErrorCodes, JwksError } from '../src/errors.js';
import { fetchKeyDocument, type FetchLimits, type Transport } from '../src/fetch.js';
import { resolveKey } from '../src/resolver.js';
import { countConnectAttempts, stubDns } from './helpers/network.js';

interface BadPortFixture {
  source: string;
  source_date: string;
  ports: Array<{ port: number; service: string }>;
}

const fixture = JSON.parse(
  readFileSync(join(__dirname, '../../../tests/fixtures/address-policy/bad-ports.json'), 'utf8')
) as BadPortFixture;
const LISTED = fixture.ports.map((entry) => entry.port);
const LISTED_SET = new Set(LISTED);

// Ports next to listed ones, the top of the range and common alternates
const NOT_LISTED = [2, 24, 26, 444, 1024, 8080, 8443, 10079, 10081, 65535];

const LIMITS: FetchLimits = {
  timeoutMs: 2000,
  maxResponseBytes: 1024 * 1024,
  allowLocalhost: false,
};
const TRANSPORTS: Transport[] = ['node', 'fetch'];

async function failure(promise: Promise<unknown>): Promise<JwksError> {
  const outcome = await promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error })
  );
  if (!('error' in outcome)) {
    throw new Error(`expected a rejection, got ${JSON.stringify(outcome.value)}`);
  }
  expect(outcome.error).toBeInstanceOf(JwksError);
  return outcome.error as JwksError;
}

/** Record every way a fetch could leave the process, and refuse each one. */
function recordNetwork() {
  const dns = stubDns({ 'keys.example': ['93.184.216.34'] });
  const connects = countConnectAttempts();
  const fetchSpy = vi.fn(async () => new Response('{"keys":[]}', { status: 200 }));
  vi.stubGlobal('fetch', fetchSpy);
  return {
    lookups: () => dns.promiseLookup.mock.calls.length + dns.callbackLookup.mock.calls.length,
    connects: () => connects.count,
    fetches: () => fetchSpy.mock.calls.length,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('bad-port list', () => {
  it('matches the shared fixture copied from the Fetch Standard', () => {
    expect(fixture.source).toBe('https://fetch.spec.whatwg.org/#port-blocking');
    expect(LISTED).toEqual([...LISTED_SET].sort((a, b) => a - b));
    expect([...BAD_PORTS].sort((a, b) => a - b)).toEqual(LISTED);
  });

  it('flags exactly the listed ports, for https and http, and never a default port', () => {
    const wrong: string[] = [];
    for (const scheme of ['https', 'http']) {
      for (let port = 0; port <= 65535; port++) {
        const url = new URL(`${scheme}://keys.example:${port}/`);
        if (hasBadPort(url) !== LISTED_SET.has(port)) wrong.push(url.href);
      }
    }
    expect(wrong).toEqual([]);
    expect(hasBadPort(new URL('https://keys.example/'))).toBe(false);
    expect(hasBadPort(new URL('http://keys.example/'))).toBe(false);
  });
});

describe.each(TRANSPORTS)('%s transport and bad ports', (transport) => {
  it.each(LISTED)('refuses port %i before any lookup or connection', async (port) => {
    const network = recordNetwork();

    const error = await failure(
      fetchKeyDocument(`https://keys.example:${port}/.well-known/jwks`, LIMITS, transport)
    );

    expect(error.code).toBe(ErrorCodes.SSRF_BLOCKED);
    expect(network.lookups()).toBe(0);
    expect(network.connects()).toBe(0);
    expect(network.fetches()).toBe(0);
  });

  it('refuses a bad port on a localhost name, even when localhost is allowed', async () => {
    const network = recordNetwork();

    const error = await failure(
      fetchKeyDocument(
        'http://localhost:6000/.well-known/jwks',
        { ...LIMITS, allowLocalhost: true },
        transport
      )
    );

    expect(error.code).toBe(ErrorCodes.SSRF_BLOCKED);
    expect(network.lookups()).toBe(0);
    expect(network.connects()).toBe(0);
    expect(network.fetches()).toBe(0);
  });

  it.each(NOT_LISTED)('does not refuse port %i on the port check', async (port) => {
    const network = recordNetwork();
    const url = `https://keys.example:${port}/.well-known/jwks`;

    if (transport === 'fetch') {
      const document = await fetchKeyDocument(url, LIMITS, transport);
      expect(document.body).toBe('{"keys":[]}');
      expect(network.fetches()).toBe(1);
    } else {
      // The lookup is answered and the connection attempt is refused by this test
      const error = await failure(fetchKeyDocument(url, LIMITS, transport));
      expect(error.code).toBe(ErrorCodes.JWKS_FETCH_FAILED);
      expect(network.lookups()).toBe(1);
      expect(network.connects()).toBe(1);
    }
  });
});

describe('key resolution and bad ports', () => {
  it('reports E_SSRF_BLOCKED for an issuer on a bad port, without a lookup', async () => {
    const network = recordNetwork();

    const error = await failure(
      resolveKey('https://issuer.example:25', 'key-1', {
        cache: new InMemoryCache(),
        defaultTtlSeconds: 3600,
        maxTtlSeconds: 86400,
        minTtlSeconds: 60,
        timeoutMs: 2000,
        maxResponseBytes: 1024 * 1024,
        maxKeys: 100,
        allowLocalhost: false,
        allowStale: false,
        maxStaleAgeSeconds: 172800,
      })
    );

    expect(error.code).toBe(ErrorCodes.SSRF_BLOCKED);
    expect(network.lookups()).toBe(0);
    expect(network.connects()).toBe(0);
    expect(network.fetches()).toBe(0);
  });
});
