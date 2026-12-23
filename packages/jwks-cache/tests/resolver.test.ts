import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createResolver } from '../src/resolver.js';
import { InMemoryCache } from '../src/cache.js';
import type { JWK } from '../src/types.js';
import { startHttpServer, stubDns, type TestServer } from './helpers/network.js';

// RFC 8037 appendix A -- valid Ed25519 public key (32 bytes base64url)
const TEST_ED25519_X = '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo';

describe('createResolver singleflight', () => {
  let server: TestServer;
  let issuer: string;

  beforeEach(async () => {
    // Loopback key server; every path returns the same key set
    server = await startHttpServer((_req, res) => {
      // Simulate network delay so both calls overlap
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            keys: [{ kty: 'OKP', crv: 'Ed25519', x: TEST_ED25519_X, kid: 'test-kid' }],
          })
        );
      }, 50);
    });
    issuer = `http://localhost:${server.port}`;
    stubDns({ localhost: ['127.0.0.1'] });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await server.close();
  });

  it('coalesces concurrent resolves into one fetch', async () => {
    const resolver = createResolver({
      allowLocalhost: true,
      isAllowedHost: () => true,
    });

    // Fire two concurrent resolves for the same issuer+kid.
    // The resolver tries 3 discovery paths sequentially; the server returns 200
    // for all URLs, so path 1 (/.well-known/jwks) succeeds on the first fetch.
    // Singleflight dedup ensures only one resolveKey executes.
    const results = await Promise.allSettled([
      resolver(issuer, 'test-kid'),
      resolver(issuer, 'test-kid'),
    ]);

    expect(server.paths.length).toBe(1);

    // Both should resolve to the same outcome
    expect(results[0].status).toBe(results[1].status);
    expect(results[0].status).toBe('fulfilled');
  });

  it('allows independent resolves for different keys', async () => {
    const resolver = createResolver({
      allowLocalhost: true,
      isAllowedHost: () => true,
    });

    await Promise.allSettled([resolver(issuer, 'kid-a'), resolver(issuer, 'kid-b')]);

    // Different keys should NOT be coalesced -- each gets its own resolve
    expect(server.paths.length).toBeGreaterThan(1);
  });
});

describe('createResolver stale-if-error', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('does not fall back to stale on non-JwksError failures', async () => {
    // Preload an expired-but-stale-eligible entry
    const cache = new InMemoryCache();
    const cacheKey = 'https://issuer.example.com:test-kid';
    await cache.set(cacheKey, {
      jwk: { kty: 'OKP', crv: 'Ed25519', x: TEST_ED25519_X, kid: 'test-kid' },
      expiresAt: Math.floor(Date.now() / 1000) - 60, // expired 60s ago
    });

    // isAllowedHost throws a plain Error (not JwksError).
    // With fail-closed logic, this must NOT enable stale fallback --
    // even though allowStale is true and a stale entry exists.
    const resolver = createResolver({
      cache,
      isAllowedHost: () => {
        throw new Error('boom');
      },
      allowStale: true,
    });

    await expect(resolver('https://issuer.example.com', 'test-kid')).rejects.toThrow();
  });
});

describe('createResolver keeps issuers and key ids apart', () => {
  const data = new TextEncoder().encode('message');
  const local = { allowLocalhost: true, isAllowedHost: () => true };
  const servers: TestServer[] = [];

  function makeKey(kid: string): { jwk: JWK; signature: Uint8Array } {
    const pair = generateKeyPairSync('ed25519');
    const { x } = (pair.publicKey as KeyObject).export({ format: 'jwk' });
    return {
      jwk: { kty: 'OKP', crv: 'Ed25519', x: x as string, kid },
      signature: new Uint8Array(sign(null, data, pair.privateKey)),
    };
  }

  /** Serves one key set at /.well-known/jwks and 404 elsewhere. */
  async function serveKeySet(keys: JWK[], delayMs = 0): Promise<TestServer> {
    const server = await startHttpServer((req, res) => {
      setTimeout(() => {
        const found = req.url === '/.well-known/jwks';
        res.writeHead(found ? 200 : 404, { 'Content-Type': 'application/json' });
        res.end(found ? JSON.stringify({ keys }) : '{}');
      }, delayMs);
    });
    servers.push(server);
    return server;
  }

  beforeEach(() => {
    stubDns({
      '127.0.0.1': ['127.0.0.1'], // the servers themselves listen through dns.lookup
      localhost: ['127.0.0.1'],
      'first.localhost': ['127.0.0.1'],
      'second.localhost': ['127.0.0.1'],
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(servers.splice(0).map((server) => server.close()));
  });

  it('does not share a lookup in progress between two issuers', async () => {
    const key = makeKey('k-1');
    const first = await serveKeySet([key.jwk], 100);
    const second = await serveKeySet([makeKey('k-2').jwk]);
    const issuer = `http://second.localhost:${second.port}`;
    const other = `x@first.localhost:${first.port}`;
    const resolver = createResolver(local);

    // Two different pairs of issuer and key id
    const [forFirst, forSecond] = await Promise.allSettled([
      resolver(`${issuer}:${other}`, 'k-1'),
      resolver(issuer, `${other}:k-1`),
    ]);

    expect(forFirst.status).toBe('fulfilled');
    expect(second.paths.length).toBeGreaterThan(0);
    const verify = forSecond.status === 'fulfilled' ? forSecond.value : null;
    expect(verify === null ? false : await verify(data, key.signature)).toBe(false);
  });

  it('does not use a cached key with another key id', async () => {
    const wrong = makeKey('unused');
    const right = makeKey('k-1');
    const server = await serveKeySet([right.jwk]);
    const cache = new InMemoryCache();
    // An entry whose key has another key id
    await cache.set(`http://localhost:${server.port}:k-1`, {
      jwk: { ...wrong.jwk, kid: `${server.port}:k-1` },
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });

    const verify = await createResolver({ ...local, cache })(
      `http://localhost:${server.port}`,
      'k-1'
    );

    expect(server.paths).toEqual(['/.well-known/jwks']);
    expect(await verify?.(data, right.signature)).toBe(true);
    expect(await verify?.(data, wrong.signature)).toBe(false);
  });

  it('does not cache or reuse a key for an empty key id', async () => {
    const key = makeKey('k-1');
    const server = await startHttpServer((req, res) => {
      const found = req.url === '/keys?keyID=';
      res.writeHead(found ? 200 : 404, { 'Content-Type': 'application/json' });
      res.end(found ? JSON.stringify(key.jwk) : '{}');
    });
    servers.push(server);
    const issuer = `http://localhost:${server.port}`;
    const cache = new InMemoryCache();
    const resolver = createResolver({ ...local, cache });

    expect(await (await resolver(issuer, ''))?.(data, key.signature)).toBe(true);
    expect(cache.size).toBe(0);

    const wrong = makeKey('k-1');
    await cache.set(`${issuer}:`, {
      jwk: wrong.jwk,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    const verify = await resolver(issuer, '');
    expect(await verify?.(data, key.signature)).toBe(true);
    expect(await verify?.(data, wrong.signature)).toBe(false);
  });

  it('does not use a stale cached key with another key id', async () => {
    const server = await startHttpServer((_req, res) => res.writeHead(503).end());
    servers.push(server);
    const cache = new InMemoryCache();
    await cache.set(`http://localhost:${server.port}:k-1`, {
      jwk: { ...makeKey('unused').jwk, kid: `${server.port}:k-1` },
      expiresAt: Math.floor(Date.now() / 1000) - 60,
    });

    await expect(
      createResolver({ ...local, cache, allowStale: true })(
        `http://localhost:${server.port}`,
        'k-1'
      )
    ).rejects.toMatchObject({ code: 'E_JWKS_FETCH_FAILED' });
  });

  it('does not use a stale cached key that is missing from a key set it could read', async () => {
    const server = await serveKeySet([makeKey('k-2').jwk]);
    const cache = new InMemoryCache();
    await cache.set(`http://localhost:${server.port}:k-1`, {
      jwk: makeKey('k-1').jwk,
      expiresAt: Math.floor(Date.now() / 1000) - 60,
    });

    await expect(
      createResolver({ ...local, cache, allowStale: true })(
        `http://localhost:${server.port}`,
        'k-1'
      )
    ).rejects.toMatchObject({ code: 'E_JWKS_FETCH_FAILED' });
  });

  it('uses a stale cached key when no path could be read', async () => {
    const server = await startHttpServer((_req, res) => res.writeHead(503).end());
    servers.push(server);
    const key = makeKey('k-1');
    const cache = new InMemoryCache();
    await cache.set(`http://localhost:${server.port}:k-1`, {
      jwk: key.jwk,
      expiresAt: Math.floor(Date.now() / 1000) - 60,
    });

    const verify = await createResolver({ ...local, cache, allowStale: true })(
      `http://localhost:${server.port}`,
      'k-1'
    );

    expect(await verify?.(data, key.signature)).toBe(true);
  });
});
