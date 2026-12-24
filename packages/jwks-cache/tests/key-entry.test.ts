/**
 * Key entry checks.
 *
 * The vector tables are copied from the "resolveJWKS (key entry validation)"
 * tests in packages/protocol/tests/jwks-resolver.test.ts, which cover
 * jwkEntryProblem() in packages/protocol/src/jwks-resolver.ts. This package
 * copies that rule (src/key-entry.ts); keep the tables in step with the
 * protocol tests. A test below checks that the copied rule still matches the
 * protocol source.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi, afterEach, beforeEach, type MockInstance } from 'vitest';
import { jwkEntryProblem } from '../src/key-entry.js';
import { createResolver, resolveKey } from '../src/resolver.js';
import { InMemoryCache, buildCacheKey } from '../src/cache.js';
import { startKeyServer, stubDns, type KeyServer } from './helpers/network.js';

const VALID_X = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const OTHER_X = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBA';
const SECRET_D = 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCA';
// RFC 8037 appendix A public key, for paths that import the key
const RFC8037_X = '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo';
const VALID_KEY = { kty: 'OKP', crv: 'Ed25519', x: VALID_X, kid: 'valid-key' };

const INVALID_ENTRIES: Array<[string, unknown]> = [
  ['null entry', null],
  ['string entry', 'key'],
  ['array entry', [VALID_KEY]],
  ['wrong kty', { ...VALID_KEY, kty: 'EC' }],
  ['lowercase kty', { ...VALID_KEY, kty: 'okp' }],
  ['array kty', { ...VALID_KEY, kty: ['OKP'] }],
  ['missing kty', { crv: 'Ed25519', x: VALID_X, kid: 'k' }],
  ['wrong crv', { ...VALID_KEY, crv: 'X25519' }],
  ['lowercase crv', { ...VALID_KEY, crv: 'ed25519' }],
  ['array crv', { ...VALID_KEY, crv: ['Ed25519'] }],
  ['missing x', { kty: 'OKP', crv: 'Ed25519', kid: 'k' }],
  ['non-string x', { ...VALID_KEY, x: 12345 }],
  ['array x', { ...VALID_KEY, x: [VALID_X] }],
  ['x with trailing newline', { ...VALID_KEY, x: `${VALID_X}\n` }],
  ['x with leading space', { ...VALID_KEY, x: ` ${VALID_X.slice(1)}` }],
  ['x with full-width character', { ...VALID_KEY, x: `${VALID_X.slice(1)}Ａ` }],
  ['short x', { ...VALID_KEY, x: VALID_X.slice(1) }],
  ['long x', { ...VALID_KEY, x: `${VALID_X}A` }],
  ['padded x', { ...VALID_KEY, x: `${VALID_X}=` }],
  ['x with standard base64 characters', { ...VALID_KEY, x: `+/${VALID_X.slice(2)}` }],
  ['x with non-zero trailing bits', { ...VALID_KEY, x: `${VALID_X.slice(0, 42)}B` }],
  ['private key member d', { ...VALID_KEY, d: VALID_X }],
  ['null private key member d', { ...VALID_KEY, d: null }],
  ['empty private key member d', { ...VALID_KEY, d: '' }],
  ['false private key member d', { ...VALID_KEY, d: false }],
  ['use other than sig', { ...VALID_KEY, use: 'enc' }],
  ['non-string use', { ...VALID_KEY, use: 1 }],
  ['uppercase use', { ...VALID_KEY, use: 'SIG' }],
  ['null use', { ...VALID_KEY, use: null }],
  ['array use', { ...VALID_KEY, use: ['sig'] }],
  ['unsupported alg', { ...VALID_KEY, alg: 'RS256' }],
  ['non-string alg', { ...VALID_KEY, alg: null }],
  ['lowercase alg', { ...VALID_KEY, alg: 'eddsa' }],
  ['array alg', { ...VALID_KEY, alg: ['EdDSA'] }],
  ['array kid', { ...VALID_KEY, kid: ['k'] }],
  ['object kid', { ...VALID_KEY, kid: { a: 1 } }],
  ['number kid', { ...VALID_KEY, kid: 7 }],
];

const VALID_ENTRIES: Array<[string, Record<string, unknown>]> = [
  ['use sig', { ...VALID_KEY, use: 'sig' }],
  ['alg EdDSA', { ...VALID_KEY, alg: 'EdDSA' }],
  ['alg Ed25519', { ...VALID_KEY, alg: 'Ed25519' }],
  ['x ending in a zero-bit character', { ...VALID_KEY, x: `${VALID_X.slice(0, 42)}w` }],
];

describe('jwkEntryProblem', () => {
  it.each(INVALID_ENTRIES)('reports a problem for an invalid entry (%s)', (_label, entry) => {
    const problem = jwkEntryProblem(entry);
    expect(typeof problem).toBe('string');
    expect(problem).not.toContain(VALID_X);
  });

  it.each(VALID_ENTRIES)('accepts a valid entry (%s)', (_label, entry) => {
    expect(jwkEntryProblem(entry)).toBeNull();
  });

  it('accepts an entry with only the required members and a kid', () => {
    expect(jwkEntryProblem(VALID_KEY)).toBeNull();
    expect(jwkEntryProblem({ kty: 'OKP', crv: 'Ed25519', x: VALID_X })).toBeNull();
  });

  it('matches jwkEntryProblem() in the protocol source', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const protocol = readFileSync(join(here, '../../protocol/src/jwks-resolver.ts'), 'utf8');
    const copy = readFileSync(join(here, '../src/key-entry.ts'), 'utf8').replace(
      'export function jwkEntryProblem',
      'function jwkEntryProblem'
    );
    // Source text of one declaration, whitespace collapsed
    const declaration = (source: string, start: string, end: string): string => {
      const from = source.indexOf(start);
      const to = source.indexOf(end, from);
      if (from === -1 || to === -1) throw new Error(`declaration not found: ${start}`);
      return source
        .slice(from, to + end.length)
        .replace(/\s+/g, ' ')
        .trim();
    };
    for (const [start, end] of [
      ['const CANONICAL_ED25519_X =', ';\n'],
      ['function isPlainObject(', '\n}\n'],
      ['function jwkEntryProblem(', '\n}\n'],
    ]) {
      expect(declaration(copy, start, end)).toBe(declaration(protocol, start, end));
    }
  });
});

describe('resolveKey key entry checks', () => {
  // Key documents come from a loopback key server through the package's own
  // transport, with a fixed DNS table; global fetch must not be used.
  let server: KeyServer;
  let ISSUER: string;
  let warn: MockInstance<typeof console.warn>;
  let globalFetch: MockInstance<typeof fetch>;

  beforeEach(async () => {
    server = await startKeyServer();
    ISSUER = server.issuer;
    stubDns({ localhost: ['127.0.0.1'] });
    globalFetch = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('global fetch is not used for key fetches'));
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(async () => {
    expect(globalFetch).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    await server.close();
  });

  /**
   * Answer key fetches from a table of path-plus-query to JSON text. Other
   * paths get the fallback body, or 404 when there is none. Returns the list
   * of fetched paths.
   */
  function serveKeys(routes: Record<string, string>, fallback?: string): string[] {
    return server.serveKeys(routes, fallback);
  }

  function options(cache = new InMemoryCache(), maxKeys = 100) {
    return {
      cache,
      defaultTtlSeconds: 3600,
      maxTtlSeconds: 86400,
      minTtlSeconds: 60,
      timeoutMs: 5000,
      maxResponseBytes: 1024 * 1024,
      maxKeys,
      allowLocalhost: true,
      allowStale: false,
      maxStaleAgeSeconds: 172800,
    };
  }

  const keySet = (keys: unknown[]) => JSON.stringify({ keys });

  it.each(INVALID_ENTRIES)(
    'skips an invalid entry (%s) and keeps the valid key in the same set',
    async (_label, entry) => {
      const fetched = serveKeys({}, keySet([entry, VALID_KEY]));

      const result = await resolveKey(ISSUER, 'valid-key', options());

      expect(result).not.toBeNull();
      expect(result?.source).toBe('/.well-known/jwks');
      expect(result?.jwk).toEqual(VALID_KEY);
      expect(fetched).toEqual(['/.well-known/jwks']);
    }
  );

  it.each(INVALID_ENTRIES)(
    'returns no key when the single-key endpoint serves an invalid entry (%s)',
    async (_label, entry) => {
      serveKeys({ '/keys?keyID=valid-key': JSON.stringify(entry) }, keySet([]));

      await expect(resolveKey(ISSUER, 'valid-key', options())).resolves.toBeNull();
    }
  );

  it.each(VALID_ENTRIES)('resolves a valid entry (%s) from a key set', async (_label, entry) => {
    serveKeys({}, keySet([entry]));

    const result = await resolveKey(ISSUER, 'valid-key', options());

    expect(result?.source).toBe('/.well-known/jwks');
    expect(result?.jwk).toEqual(entry);
  });

  it.each(VALID_ENTRIES)(
    'resolves a valid entry (%s) from the single-key endpoint',
    async (_label, entry) => {
      serveKeys({ '/keys?keyID=valid-key': JSON.stringify(entry) }, keySet([]));

      const result = await resolveKey(ISSUER, 'valid-key', options());

      expect(result?.source).toBe('/keys');
      expect(result?.jwk).toEqual(entry);
    }
  );

  it.each([
    ['a different kid', { ...VALID_KEY, kid: 'other-key' }],
    ['no kid', { kty: 'OKP', crv: 'Ed25519', x: VALID_X }],
  ])(
    'refuses a key with %s from the single-key endpoint and caches nothing',
    async (_label, entry) => {
      const cache = new InMemoryCache();
      serveKeys({ '/keys?keyID=valid-key': JSON.stringify(entry) }, keySet([]));

      await expect(resolveKey(ISSUER, 'valid-key', options(cache))).resolves.toBeNull();
      expect(await cache.get(buildCacheKey(ISSUER, 'valid-key'))).toBeNull();
    }
  );

  it('accepts any usable key from the single-key endpoint when no kid was requested', async () => {
    const entry = { ...VALID_KEY, kid: 'other-key' };
    serveKeys({ '/keys?keyID=': JSON.stringify(entry) }, keySet([]));

    const result = await resolveKey(ISSUER, '', options());

    expect(result?.source).toBe('/keys');
    expect(result?.jwk).toEqual(entry);
  });

  it('returns null and caches nothing when no usable key remains', async () => {
    const cache = new InMemoryCache();
    serveKeys(
      {},
      keySet([
        { ...VALID_KEY, x: `${VALID_X}=` },
        { ...VALID_KEY, d: VALID_X },
        { ...VALID_KEY, use: 'enc' },
      ])
    );

    await expect(resolveKey(ISSUER, 'valid-key', options(cache))).resolves.toBeNull();
    expect(await cache.get(buildCacheKey(ISSUER, 'valid-key'))).toBeNull();

    const resolver = createResolver({ cache, allowLocalhost: true });
    await expect(resolver(ISSUER, 'valid-key')).resolves.toBeNull();
  });

  it('caches the valid key, not an invalid entry with the same kid listed first', async () => {
    const cache = new InMemoryCache();
    serveKeys({}, keySet([{ ...VALID_KEY, x: OTHER_X, d: OTHER_X }, VALID_KEY]));

    await resolveKey(ISSUER, 'valid-key', options(cache));

    const cached = await cache.get(buildCacheKey(ISSUER, 'valid-key'));
    expect(cached?.jwk).toEqual(VALID_KEY);
    expect(cached?.jwk).not.toHaveProperty('d');
  });

  it('uses the last value of a duplicate member', async () => {
    const lastWrong = `{"keys":[{"kty":"OKP","kty":"RSA","crv":"Ed25519","x":"${VALID_X}","kid":"valid-key"}]}`;
    const lastRight = `{"keys":[{"kty":"RSA","kty":"OKP","crv":"Ed25519","x":"${VALID_X}","kid":"valid-key"}]}`;

    serveKeys({}, lastWrong);
    await expect(resolveKey(ISSUER, 'valid-key', options())).resolves.toBeNull();

    serveKeys({}, lastRight);
    const accepted = await resolveKey(ISSUER, 'valid-key', options());
    expect(accepted?.jwk).toEqual(VALID_KEY);
  });

  it('skips an entry whose only member is an own __proto__ member', async () => {
    const body = `{"keys":[{"__proto__":{"kty":"OKP","crv":"Ed25519","x":"${VALID_X}","kid":"valid-key"}}]}`;
    serveKeys({}, body);

    await expect(resolveKey(ISSUER, 'valid-key', options())).resolves.toBeNull();
  });

  it('still counts skipped entries against maxKeys', async () => {
    serveKeys({}, keySet([null, { ...VALID_KEY, kty: 'EC' }, VALID_KEY]));

    await expect(
      resolveKey(ISSUER, 'valid-key', options(new InMemoryCache(), 2))
    ).rejects.toMatchObject({
      code: 'E_JWKS_TOO_MANY_KEYS',
    });
  });

  it('still rejects a key set document that is not an object with a keys array', async () => {
    for (const body of ['null', '5', '"keys"', '[]', '{}', '{"keys":null}', '{"keys":{}}']) {
      serveKeys({}, body);
      await expect(resolveKey(ISSUER, 'valid-key', options())).rejects.toMatchObject({
        code: 'E_JWKS_INVALID',
      });
    }
  });

  it('lists every skipped entry of a resolution in one warning, without key material', async () => {
    serveKeys({
      '/.well-known/jwks': keySet([
        { ...VALID_KEY, kid: 'k1', d: SECRET_D },
        { ...VALID_KEY, kty: 'EC' },
      ]),
      '/keys?keyID=valid-key': JSON.stringify({ ...VALID_KEY, x: `${OTHER_X}=` }),
      '/.well-known/jwks.json': keySet([null, VALID_KEY]),
    });

    const result = await resolveKey(ISSUER, 'valid-key', options());

    expect(result?.source).toBe('/.well-known/jwks.json');
    expect(warn).toHaveBeenCalledTimes(1);
    const message = String(warn.mock.calls[0][0]);
    expect(message).toBe(
      `[peac:jwks] Skipped 4 invalid JWKS entries for ${ISSUER} (` +
        '/.well-known/jwks #0: private key member d present; ' +
        '/.well-known/jwks #1: kty must be OKP; ' +
        '/keys: x must be a canonical base64url 32-byte value; ' +
        '/.well-known/jwks.json #0: not an object)'
    );
    for (const material of [VALID_X, OTHER_X, SECRET_D]) {
      expect(message).not.toContain(material);
    }
  });

  it('uses the singular form for one skipped entry', async () => {
    serveKeys({}, keySet([{ ...VALID_KEY, use: 'enc' }, VALID_KEY]));

    await resolveKey(ISSUER, 'valid-key', options());

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toBe(
      `[peac:jwks] Skipped 1 invalid JWKS entry for ${ISSUER} (/.well-known/jwks #0: use must be sig)`
    );
  });

  it('warns when no usable key remains and the resolution fails', async () => {
    serveKeys({ '/.well-known/jwks': keySet([{ ...VALID_KEY, alg: 'RS256' }]) });

    await expect(resolveKey(ISSUER, 'valid-key', options())).rejects.toMatchObject({
      code: 'E_JWKS_FETCH_FAILED',
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain(
      '/.well-known/jwks #0: alg must be EdDSA or Ed25519'
    );
  });

  it('does not warn when every entry is usable or the key comes from the cache', async () => {
    const cache = new InMemoryCache();
    serveKeys({}, keySet([VALID_KEY, { ...VALID_KEY, kid: 'second-key', x: OTHER_X }]));

    await resolveKey(ISSUER, 'valid-key', options(cache));
    await resolveKey(ISSUER, 'valid-key', options(cache));

    expect(warn).not.toHaveBeenCalled();
  });

  it('warns once for concurrent resolutions of the same key', async () => {
    const valid = { ...VALID_KEY, x: RFC8037_X };
    serveKeys({}, keySet([{ ...valid, crv: 'X25519' }, valid]));
    const resolver = createResolver({ cache: new InMemoryCache(), allowLocalhost: true });

    const [first, second] = await Promise.all([
      resolver(ISSUER, 'valid-key'),
      resolver(ISSUER, 'valid-key'),
    ]);

    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
