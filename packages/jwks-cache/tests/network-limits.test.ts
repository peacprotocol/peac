/**
 * Key fetching applies address, size and time limits.
 *
 * Every test uses a fixed DNS table and loopback servers only.
 */

import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createResolver, resolveKey } from '../src/resolver.js';
import { InMemoryCache } from '../src/cache.js';
import { ErrorCodes, JwksError } from '../src/errors.js';
import {
  countConnectAttempts,
  recordConnects,
  startCountingTcpServer,
  startHttpServer,
  startRawHttpServer,
  stubDns,
  type TestServer,
} from './helpers/network.js';

// RFC 8037 appendix A: a valid Ed25519 public key
const TEST_ED25519_X = '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo';
const JWKS_BODY = JSON.stringify({
  keys: [{ kty: 'OKP', crv: 'Ed25519', x: TEST_ED25519_X, kid: 'key-1' }],
});

type ResolveOptions = Parameters<typeof resolveKey>[2];

function resolveOptions(overrides: Partial<ResolveOptions> = {}): ResolveOptions {
  return {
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
    ...overrides,
  };
}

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

const servers: Array<{ close(): Promise<void> }> = [];

async function track<T extends { close(): Promise<void> }>(server: Promise<T>): Promise<T> {
  const started = await server;
  servers.push(started);
  return started;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (servers.length > 0) {
    await servers.pop()?.close();
  }
});

describe('resolved address checks', () => {
  it('refuses a host name that resolves to a loopback address and never connects', async () => {
    const target = await track(startCountingTcpServer());
    stubDns({ 'keys.internal.test': ['127.0.0.1'] });

    const error = await failure(
      resolveKey(`https://keys.internal.test:${target.port}`, 'key-1', resolveOptions())
    );

    expect(error.code).toBe(ErrorCodes.SSRF_BLOCKED);
    expect(target.connections()).toBe(0);
  });

  it.each([
    ['10.0.0.5'],
    ['172.16.4.4'],
    ['192.168.1.10'],
    ['100.64.0.1'],
    ['169.254.169.254'],
    ['0.0.0.0'],
    ['::1'],
    ['fe80::1'],
    ['fd00::1'],
    ['::ffff:10.0.0.5'],
    ['64:ff9b::a00:5'],
  ])('refuses an answer of %s without attempting a connection', async (address) => {
    stubDns({ 'keys.internal.test': [address] });
    const attempts = countConnectAttempts();

    const error = await failure(
      resolveKey('https://keys.internal.test', 'key-1', resolveOptions({ timeoutMs: 300 }))
    );

    expect(error.code).toBe(ErrorCodes.SSRF_BLOCKED);
    expect(attempts.count).toBe(0);
  });

  it('refuses an answer that mixes a refused address with another address', async () => {
    stubDns({ 'keys.internal.test': ['127.0.0.1', '10.0.0.5'] });
    const attempts = countConnectAttempts();

    const error = await failure(
      resolveKey('https://keys.internal.test', 'key-1', resolveOptions({ timeoutMs: 300 }))
    );

    expect(error.code).toBe(ErrorCodes.SSRF_BLOCKED);
    expect(attempts.count).toBe(0);
  });

  it('connects only to the checked addresses of a public answer, resolving once', async () => {
    const answer = ['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946'];
    const dnsSpies = stubDns({ 'issuer.example': answer });
    const connects = recordConnects();

    const error = await failure(
      resolveKey('https://issuer.example', 'key-1', resolveOptions({ timeoutMs: 500 }))
    );

    // The address check passed; the refused test connection is a fetch failure
    expect(error.code).toBe(ErrorCodes.JWKS_FETCH_FAILED);
    expect(connects.length).toBe(3);
    for (const options of connects) {
      expect(options.host).toBe('issuer.example');
      expect(typeof options.lookup).toBe('function');
      const pinned = await new Promise((resolve, reject) => {
        (options.lookup as (h: string, o: object, cb: (...args: unknown[]) => void) => void)(
          'issuer.example',
          { all: true },
          (err, addresses) => (err ? reject(err) : resolve(addresses))
        );
      });
      expect(pinned).toEqual([
        { address: answer[0], family: 4 },
        { address: answer[1], family: 6 },
      ]);
    }
    // One resolution per discovery path, and no second resolution at connect time
    expect(dnsSpies.promiseLookup).toHaveBeenCalledTimes(3);
    expect(dnsSpies.callbackLookup).not.toHaveBeenCalled();
  });

  it('fails closed on an empty answer', async () => {
    stubDns({ 'keys.internal.test': [] });
    const attempts = countConnectAttempts();

    const error = await failure(
      resolveKey('https://keys.internal.test', 'key-1', resolveOptions({ timeoutMs: 300 }))
    );

    expect(error.code).toBe(ErrorCodes.JWKS_FETCH_FAILED);
    expect(attempts.count).toBe(0);
  });

  it('refuses a trailing-dot localhost name, which the URL check does not catch', async () => {
    const target = await track(startCountingTcpServer());
    stubDns({ 'localhost.': ['127.0.0.1'] });

    const error = await failure(
      resolveKey(`https://localhost.:${target.port}`, 'key-1', resolveOptions())
    );

    expect(error.code).toBe(ErrorCodes.SSRF_BLOCKED);
    expect(target.connections()).toBe(0);
  });

  it('keeps loopback refused for other names when localhost is allowed', async () => {
    const target = await track(startCountingTcpServer());
    stubDns({ 'keys.internal.test': ['127.0.0.1'] });

    const error = await failure(
      resolveKey(
        `https://keys.internal.test:${target.port}`,
        'key-1',
        resolveOptions({ allowLocalhost: true })
      )
    );

    expect(error.code).toBe(ErrorCodes.SSRF_BLOCKED);
    expect(target.connections()).toBe(0);
  });

  it('does not follow a redirect', async () => {
    const other = await track(startCountingTcpServer());
    const server = await track(
      startHttpServer((_req, res) => {
        res.writeHead(302, { location: `http://localhost:${other.port}/.well-known/jwks` });
        res.end();
      })
    );
    stubDns({ localhost: ['127.0.0.1'] });

    const error = await failure(
      resolveKey(
        `http://localhost:${server.port}`,
        'key-1',
        resolveOptions({ allowLocalhost: true })
      )
    );

    expect(error.code).toBe(ErrorCodes.JWKS_FETCH_FAILED);
    expect(other.connections()).toBe(0);
  });
});

describe('response size limit', () => {
  const BODY_BYTES = 32 * 1024 * 1024;
  const CHUNK = Buffer.alloc(64 * 1024, 0x20);

  async function streamUntilClosed(res: ServerResponse, sent: number[], index: number) {
    let closed = false;
    res.on('close', () => {
      closed = true;
    });
    // Chunked transfer, no Content-Length
    res.writeHead(200, { 'content-type': 'application/json' });
    while (sent[index] < BODY_BYTES && !closed) {
      const flushed = res.write(CHUNK);
      sent[index] += CHUNK.length;
      if (!flushed) {
        await new Promise<void>((resolve) => {
          const done = (): void => {
            res.off('drain', done);
            res.off('close', done);
            resolve();
          };
          res.on('drain', done);
          res.on('close', done);
        });
      }
    }
    if (!closed) res.end();
  }

  it('stops reading a large chunked body near the limit', async () => {
    const sent: number[] = [];
    const server: TestServer = await track(
      startHttpServer((_req, res) => {
        const index = sent.push(0) - 1;
        void streamUntilClosed(res, sent, index);
      })
    );
    stubDns({ localhost: ['127.0.0.1'] });

    // Default limits; localhost allowed so the loopback server can be used
    const resolver = createResolver({ allowLocalhost: true });
    const error = await failure(resolver(`http://localhost:${server.port}`, 'key-1'));

    expect(error.code).toBe(ErrorCodes.JWKS_TOO_LARGE);
    expect(sent.length).toBeGreaterThan(0);
    // The server can only get ahead of the reader by the socket buffers
    for (const bytes of sent) {
      expect(bytes).toBeLessThan(8 * 1024 * 1024);
    }
  }, 30_000);

  it('refuses a declared Content-Length above the limit before reading', async () => {
    const server = await track(
      startHttpServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': '2000000' });
        res.write('{');
      })
    );
    stubDns({ localhost: ['127.0.0.1'] });

    const error = await failure(
      resolveKey(
        `http://localhost:${server.port}`,
        'key-1',
        resolveOptions({ allowLocalhost: true, timeoutMs: 1000 })
      )
    );

    expect(error.code).toBe(ErrorCodes.JWKS_TOO_LARGE);
  });
});

describe('response time limit', () => {
  it('stops a slow body after the configured timeout', async () => {
    const timers: NodeJS.Timeout[] = [];
    const server = await track(
      startHttpServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"keys":[');
        let ticks = 0;
        const drip = setInterval(() => {
          ticks++;
          if (ticks >= 40) {
            clearInterval(drip);
            res.end(']}');
            return;
          }
          res.write(' ');
        }, 100);
        timers.push(drip);
        res.on('close', () => clearInterval(drip));
      })
    );
    stubDns({ localhost: ['127.0.0.1'] });

    const resolver = createResolver({ allowLocalhost: true, timeoutMs: 400 });
    const started = Date.now();
    const error = await failure(resolver(`http://localhost:${server.port}`, 'key-1'));
    const elapsed = Date.now() - started;
    for (const timer of timers) clearInterval(timer);

    expect(error.code).toBe(ErrorCodes.JWKS_TIMEOUT);
    // Three discovery paths, each bounded by the timeout
    expect(elapsed).toBeLessThan(3000);
  }, 30_000);

  it('stops when headers never arrive', async () => {
    const server = await track(
      startHttpServer(() => {
        // never respond
      })
    );
    stubDns({ localhost: ['127.0.0.1'] });

    const started = Date.now();
    const error = await failure(
      resolveKey(
        `http://localhost:${server.port}`,
        'key-1',
        resolveOptions({ allowLocalhost: true, timeoutMs: 300 })
      )
    );

    expect(error.code).toBe(ErrorCodes.JWKS_TIMEOUT);
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe('connections that end without a response', () => {
  const SWITCHING =
    'HTTP/1.1 101 Switching Protocols\r\nUpgrade: other\r\nConnection: Upgrade\r\n\r\n';

  it('ends a fetch answered with 101 Switching Protocols within the timeout', async () => {
    const server = await track(startRawHttpServer((socket) => socket.write(SWITCHING)));
    stubDns({ localhost: ['127.0.0.1'] });

    const started = Date.now();
    const error = await failure(
      resolveKey(
        `http://localhost:${server.port}`,
        'key-1',
        resolveOptions({ allowLocalhost: true, timeoutMs: 1000 })
      )
    );

    expect(error.code).toBe(ErrorCodes.JWKS_FETCH_FAILED);
    expect(server.requests()).toBeGreaterThan(0);
    // Each discovery path ends well inside its own timeout
    expect(Date.now() - started).toBeLessThan(3000);
  }, 8000);

  it('ends a fetch whose connection closes after the request is sent', async () => {
    const server = await track(startRawHttpServer((socket) => socket.destroy()));
    stubDns({ localhost: ['127.0.0.1'] });

    const error = await failure(
      resolveKey(
        `http://localhost:${server.port}`,
        'key-1',
        resolveOptions({ allowLocalhost: true, timeoutMs: 1000 })
      )
    );

    expect(error.code).toBe(ErrorCodes.JWKS_FETCH_FAILED);
  }, 8000);

  it('lets a later resolution of the same key fetch again after such a failure', async () => {
    const server = await track(startRawHttpServer((socket) => socket.write(SWITCHING)));
    stubDns({ localhost: ['127.0.0.1'] });
    const resolver = createResolver({ allowLocalhost: true, timeoutMs: 1000 });
    const issuer = `http://localhost:${server.port}`;

    const first = await failure(resolver(issuer, 'key-1'));
    const afterFirst = server.requests();
    const second = await failure(resolver(issuer, 'key-1'));

    expect(first.code).toBe(ErrorCodes.JWKS_FETCH_FAILED);
    expect(second.code).toBe(ErrorCodes.JWKS_FETCH_FAILED);
    expect(server.requests()).toBeGreaterThan(afterFirst);
  }, 8000);

  it('fails a key set whose body is cut off with a transient code a stale key can answer', async () => {
    const cutOff = (socket: import('node:net').Socket): void => {
      socket.write(
        'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 100000\r\n\r\n{"keys":['
      );
      setTimeout(() => socket.destroy(), 30);
    };
    const server = await track(startRawHttpServer(cutOff));
    stubDns({ localhost: ['127.0.0.1'] });
    const issuer = `http://localhost:${server.port}`;

    const error = await failure(
      resolveKey(issuer, 'key-1', resolveOptions({ allowLocalhost: true, timeoutMs: 1000 }))
    );
    expect(error.code).toBe(ErrorCodes.JWKS_FETCH_FAILED);

    // With allowStale, an expired cached key answers the same failure
    const cache = new InMemoryCache();
    const now = Math.floor(Date.now() / 1000);
    await cache.set(`${issuer}:key-1`, {
      jwk: { kty: 'OKP', crv: 'Ed25519', x: TEST_ED25519_X, kid: 'key-1' },
      expiresAt: now - 10,
    });
    const stale = await resolveKey(
      issuer,
      'key-1',
      resolveOptions({ cache, allowLocalhost: true, timeoutMs: 1000, allowStale: true })
    );
    expect(stale).toMatchObject({ stale: true, cached: true });
  }, 8000);

  it('reports a connection refused inside the address answer as a fetch error', async () => {
    stubDns({ localhost: ['127.0.0.1'] });
    const proc = process as { getBuiltinModule: (id: string) => unknown };
    const real = proc.getBuiltinModule.bind(process);
    const escaped: unknown[] = [];
    type Lookup = (hostname: string, options: unknown, callback: () => void) => void;
    // Models Deno: when the address answer comes synchronously, a connection
    // that --allow-net refuses throws from inside the answer; when it comes
    // later, the refusal is reported on the request
    const refusing = {
      request: (_url: URL, options: { lookup: Lookup }) => {
        const req = new EventEmitter() as EventEmitter & { end(): void };
        req.end = () => {
          setTimeout(() => {
            let answering = true;
            try {
              options.lookup('localhost', { all: true }, () => {
                const denied = new Error('Requires net access to "127.0.0.1:8080"');
                if (answering) throw denied;
                req.emit('error', denied);
                req.emit('close');
              });
            } catch (error) {
              escaped.push(error);
            }
            answering = false;
          }, 0);
        };
        return req;
      },
    };
    vi.spyOn(proc, 'getBuiltinModule').mockImplementation((id: string) =>
      id === 'node:http' || id === 'node:https' ? refusing : real(id)
    );

    const error = await failure(
      resolveKey(
        'http://localhost:8080',
        'key-1',
        resolveOptions({ allowLocalhost: true, timeoutMs: 1000 })
      )
    );

    expect(error.code).toBe(ErrorCodes.JWKS_FETCH_FAILED);
    expect(escaped).toEqual([]);
  }, 8000);

  it('ends a fetch at the timeout even when the request never reports the abort', async () => {
    stubDns({ localhost: ['127.0.0.1'] });
    const proc = process as { getBuiltinModule: (id: string) => unknown };
    const real = proc.getBuiltinModule.bind(process);
    // A client whose request emits nothing at all, not even after an abort
    const silent = {
      request: () => ({ on: () => undefined, once: () => undefined, end: () => undefined }),
    };
    vi.spyOn(proc, 'getBuiltinModule').mockImplementation((id: string) =>
      id === 'node:http' || id === 'node:https' ? silent : real(id)
    );

    const started = Date.now();
    const error = await failure(
      resolveKey(
        'http://localhost:8080',
        'key-1',
        resolveOptions({ allowLocalhost: true, timeoutMs: 300 })
      )
    );

    expect(error.code).toBe(ErrorCodes.JWKS_TIMEOUT);
    // Three discovery paths, each ended by its own deadline
    expect(Date.now() - started).toBeLessThan(2000);
  }, 8000);
});

describe('normal key sets', () => {
  it('resolves a key from a well-formed key set', async () => {
    const server = await track(
      startHttpServer((_req, res) => {
        res.writeHead(200, {
          'content-type': 'application/json',
          'cache-control': 'max-age=600',
        });
        res.end(JWKS_BODY);
      })
    );
    stubDns({ localhost: ['127.0.0.1'] });
    const cache = new InMemoryCache();

    const before = Math.floor(Date.now() / 1000);
    const resolved = await resolveKey(
      `http://localhost:${server.port}`,
      'key-1',
      resolveOptions({ cache, allowLocalhost: true })
    );

    expect(resolved).toEqual({
      jwk: { kty: 'OKP', crv: 'Ed25519', x: TEST_ED25519_X, kid: 'key-1' },
      source: '/.well-known/jwks',
      cached: false,
    });
    expect(server.paths).toEqual(['/.well-known/jwks']);
    const entry = await cache.get(`http://localhost:${server.port}:key-1`);
    expect(entry?.expiresAt).toBeGreaterThanOrEqual(before + 600);
    expect(entry?.expiresAt).toBeLessThanOrEqual(before + 601);
  });

  it('accepts a body exactly at the size limit', async () => {
    const padded = JWKS_BODY.padEnd(4096, ' ');
    const server = await track(
      startHttpServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(padded);
      })
    );
    stubDns({ localhost: ['127.0.0.1'] });

    const resolved = await resolveKey(
      `http://localhost:${server.port}`,
      'key-1',
      resolveOptions({ allowLocalhost: true, maxResponseBytes: 4096 })
    );

    expect(resolved?.jwk.kid).toBe('key-1');
  });

  it('falls through to the next discovery path on a missing key set', async () => {
    const server = await track(
      startHttpServer((req, res) => {
        if (req.url === '/.well-known/jwks.json') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JWKS_BODY);
          return;
        }
        res.writeHead(404);
        res.end();
      })
    );
    stubDns({ localhost: ['127.0.0.1'] });

    const resolved = await resolveKey(
      `http://localhost:${server.port}`,
      'key-1',
      resolveOptions({ allowLocalhost: true })
    );

    expect(resolved?.source).toBe('/.well-known/jwks.json');
    expect(server.paths).toEqual([
      '/.well-known/jwks',
      '/keys?keyID=key-1',
      '/.well-known/jwks.json',
    ]);
  });
});
