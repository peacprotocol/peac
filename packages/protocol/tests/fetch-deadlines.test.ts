/**
 * Deadlines that callers inside the package attach to an ssrfSafeFetch call
 * (_internal/fetch-deadlines.ts), checked against a local TLS server.
 *
 * The address policy is narrowed so that 127.0.0.1 stands in for a global
 * address; every other address keeps the real policy. Name resolution answers
 * from a table, with an optional delay per name.
 *
 * The Bun cases model Bun's node:https client as observed on Bun 1.3: the
 * request's 'socket' event carries a placeholder that emits no connection
 * events, and a request destroyed or aborted before its response emits
 * 'close' but no 'error'.
 */

import https from 'node:https';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { withFetchDeadlines } from '../src/_internal/fetch-deadlines';
import { ssrfSafeFetch } from '../src/ssrf-safe-fetch';
import { makeCertificate } from './helpers/tls-certificate';

const state = vi.hoisted(() => ({
  allow: new Set<string>(),
  answers: new Map<string, string[]>(),
  delays: new Map<string, number>(),
  ca: '',
  bunClient: false,
  tlsConnects: 0,
  tlsSockets: [] as Array<{ destroyed: boolean }>,
  answers6: new Map<string, string[]>(),
  requestLookups: [] as string[][],
}));

vi.mock('../src/_internal/address-policy.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/_internal/address-policy.js')>();
  return {
    ...actual,
    classifyAddress: (ip: string) =>
      state.allow.has(ip) ? { allowed: true } : actual.classifyAddress(ip),
  };
});

vi.mock('dns', async (importOriginal) => {
  const actual = await importOriginal<typeof import('dns')>();
  const noData = (): NodeJS.ErrnoException =>
    Object.assign(new Error('no data'), { code: 'ENODATA' });
  const resolve4 = (
    hostname: string,
    callback: (err: NodeJS.ErrnoException | null, addresses: string[]) => void
  ): void => {
    const answer = state.answers.get(hostname);
    const reply = (): void => {
      if (answer === undefined) callback(noData(), []);
      else callback(null, answer);
    };
    const delay = state.delays.get(hostname);
    if (delay === undefined) reply();
    else setTimeout(reply, delay);
  };
  const resolve6 = (
    hostname: string,
    callback: (err: NodeJS.ErrnoException | null, addresses: string[]) => void
  ): void => {
    const answer = state.answers6.get(hostname);
    if (answer === undefined) callback(noData(), []);
    else callback(null, answer);
  };
  return { ...actual, default: { ...actual, resolve4, resolve6 }, resolve4, resolve6 };
});

vi.mock('https', async (importOriginal) => {
  const actual = await importOriginal<typeof import('https')>();
  const { EventEmitter } = await import('node:events');
  const request = ((url: URL, options: https.RequestOptions, callback: () => void) => {
    // Record the addresses the request may connect to
    const lookup = options.lookup;
    if (lookup) {
      lookup(url.hostname, { all: true }, (_err, answer) => {
        if (Array.isArray(answer)) state.requestLookups.push(answer.map((a) => a.address));
      });
    }
    const req = actual.request(url, { ...options, ca: state.ca }, callback);
    if (state.bunClient) {
      const emit = req.emit.bind(req);
      req.emit = ((event: string | symbol, ...args: unknown[]) => {
        if (event === 'socket') return emit('socket', new EventEmitter());
        if (event === 'error') return false;
        return emit(event, ...args);
      }) as typeof req.emit;
    }
    return req;
  }) as typeof actual.request;
  return { ...actual, default: { ...actual, request }, request };
});

vi.mock('tls', async (importOriginal) => {
  const actual = await importOriginal<typeof import('tls')>();
  const connect = ((options: import('tls').ConnectionOptions) => {
    state.tlsConnects++;
    const socket = actual.connect({ ...options, ca: state.ca });
    state.tlsSockets.push(socket);
    return socket;
  }) as typeof actual.connect;
  return { ...actual, default: { ...actual, connect }, connect };
});

const HOP_DELAY_MS = 300;

describe('fetch deadlines', () => {
  let serverOptions: https.ServerOptions = {};
  let server: https.Server;
  let port = 0;
  // Accepts TCP connections and never answers, so a TLS handshake never ends
  let stallServer: net.Server;
  let stallPort = 0;
  const stalled = new Set<net.Socket>();

  beforeAll(async () => {
    const { key, cert } = makeCertificate([
      'chain.test',
      'slow-dns.test',
      'stall.test',
      'pin.test',
    ]);
    serverOptions = { key, cert };
    state.ca = cert;
    stallServer = net.createServer((socket) => {
      stalled.add(socket);
      socket.on('close', () => stalled.delete(socket));
    });
    await new Promise<void>((resolve) => stallServer.listen(0, '127.0.0.1', () => resolve()));
    stallPort = (stallServer.address() as AddressInfo).port;
    server = https.createServer({ key, cert }, (req, res) => {
      if (req.url === '/slow-headers') {
        // Headers 600 ms after the request, well after the handshake
        const later = setTimeout(() => {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end('late');
        }, 600);
        res.on('close', () => clearTimeout(later));
        return;
      }
      if (req.url === '/never') {
        // Never answers; the client has to give up
        return;
      }
      if (req.url === '/slow-body') {
        // Headers at once, then one byte every 100 ms for about a second
        res.writeHead(200, { 'content-type': 'text/plain' });
        let sent = 0;
        const drip = setInterval(() => {
          sent++;
          if (sent >= 10) {
            clearInterval(drip);
            res.end('.');
          } else {
            res.write('.');
          }
        }, 100);
        res.on('close', () => clearInterval(drip));
        return;
      }
      const hop = /^\/s(\d)$/.exec(req.url ?? '');
      if (hop) {
        // Each hop answers after HOP_DELAY_MS; /s0 to /s2 redirect to the next hop
        const n = Number(hop[1]);
        setTimeout(() => {
          if (n < 3) {
            res.writeHead(302, { location: `/s${n + 1}` });
            res.end('moved');
          } else {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('done');
          }
        }, HOP_DELAY_MS);
        return;
      }
      if (req.url === '/to-slow-dns') {
        res.writeHead(302, { location: `https://slow-dns.test:${port}/s3` });
        res.end('moved');
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    for (const socket of stalled) socket.destroy();
    if (stallServer) {
      await new Promise<void>((resolve) => stallServer.close(() => resolve()));
    }
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    state.tlsConnects = 0;
    state.tlsSockets = [];
    state.answers6 = new Map();
    state.requestLookups = [];
    state.allow = new Set(['127.0.0.1']);
    state.answers = new Map([
      ['chain.test', ['127.0.0.1']],
      ['slow-dns.test', ['127.0.0.1']],
      ['stall.test', ['127.0.0.1']],
    ]);
    state.delays = new Map();
  });

  describe('connection deadline', () => {
    it('stops a connection whose TLS handshake does not finish in time', async () => {
      const started = Date.now();
      const result = await ssrfSafeFetch(
        `https://stall.test:${stallPort}/config.json`,
        withFetchDeadlines({ timeoutMs: 3000 }, { connectTimeoutMs: 300 })
      );

      expect(result).toMatchObject({ ok: false, reason: 'timeout' });
      if (!result.ok) expect(result.message).toContain('Connection timeout after 300ms');
      expect(Date.now() - started).toBeLessThan(1500);
    });

    it('without one, the same connection waits for the request timeout', async () => {
      const started = Date.now();
      const result = await ssrfSafeFetch(`https://stall.test:${stallPort}/config.json`, {
        timeoutMs: 800,
      });

      expect(result).toMatchObject({ ok: false, reason: 'timeout' });
      if (!result.ok) expect(result.message).toContain('Fetch timeout after 800ms');
      expect(Date.now() - started).toBeGreaterThanOrEqual(700);
    });

    it('no longer applies once the handshake is done', async () => {
      const result = await ssrfSafeFetch(
        `https://chain.test:${port}/slow-body`,
        withFetchDeadlines({ timeoutMs: 3000 }, { connectTimeoutMs: 300 })
      );

      expect(result).toMatchObject({ ok: true, status: 200, body: '..........' });
    });

    it('does not cover the wait for response headers, and opens one connection', async () => {
      const result = await ssrfSafeFetch(
        `https://chain.test:${port}/slow-headers`,
        withFetchDeadlines({ timeoutMs: 3000 }, { connectTimeoutMs: 300 })
      );

      expect(result).toMatchObject({ ok: true, status: 200, body: 'late' });
      expect(state.tlsConnects).toBe(0);
    });
  });

  describe('on Bun', () => {
    beforeEach(() => {
      state.bunClient = true;
      Object.defineProperty(process.versions, 'bun', {
        value: '1.3.14',
        configurable: true,
        enumerable: true,
      });
    });

    afterEach(() => {
      state.bunClient = false;
      delete (process.versions as Record<string, unknown>).bun;
    });

    it('opens the connection within the deadline, then waits for late headers', async () => {
      const result = await ssrfSafeFetch(
        `https://chain.test:${port}/slow-headers`,
        withFetchDeadlines({ timeoutMs: 3000 }, { connectTimeoutMs: 300 })
      );

      expect(result).toMatchObject({ ok: true, status: 200, body: 'late' });
      expect(state.tlsConnects).toBe(1);
      // The connection opened first is closed again
      expect(state.tlsSockets.every((socket) => socket.destroyed)).toBe(true);
    }, 4000);

    it('stops a connection whose TLS handshake does not finish in time', async () => {
      const started = Date.now();
      const result = await ssrfSafeFetch(
        `https://stall.test:${stallPort}/config.json`,
        withFetchDeadlines({ timeoutMs: 3000 }, { connectTimeoutMs: 300 })
      );

      expect(result).toMatchObject({ ok: false, reason: 'timeout' });
      if (!result.ok) expect(result.message).toContain('Connection timeout after 300ms');
      expect(Date.now() - started).toBeLessThan(1500);
      // The stalled connection is closed, not left open
      expect(state.tlsConnects).toBe(1);
      expect(state.tlsSockets.every((socket) => socket.destroyed)).toBe(true);
    }, 4000);

    it('ends a fetch whose response never comes at the total deadline', async () => {
      const started = Date.now();
      const result = await ssrfSafeFetch(
        `https://chain.test:${port}/never`,
        withFetchDeadlines({ timeoutMs: 3000 }, { totalTimeoutMs: 500, connectTimeoutMs: 300 })
      );

      expect(result).toMatchObject({ ok: false, reason: 'timeout' });
      if (!result.ok) expect(result.message).toContain('500ms');
      expect(Date.now() - started).toBeLessThan(1500);
    }, 4000);

    it('sends the request to the address the first connection reached', async () => {
      state.allow.add('::1');
      state.answers.set('pin.test', ['127.0.0.1']);
      state.answers6.set('pin.test', ['::1']);

      const result = await ssrfSafeFetch(
        `https://pin.test:${port}/slow-headers`,
        withFetchDeadlines({ timeoutMs: 3000 }, { connectTimeoutMs: 300 })
      );

      expect(result).toMatchObject({ ok: true, status: 200, body: 'late' });
      expect(state.tlsConnects).toBe(1);
      expect(state.requestLookups).toEqual([['127.0.0.1']]);
    }, 4000);

    it('tries the next address when a connection is refused', async (ctx) => {
      // A TLS server on ::1 only; the same port on 127.0.0.1 refuses connections
      const v6 = https.createServer(serverOptions, (_req, res) => res.end('v6'));
      const listening = await new Promise<boolean>((resolve) => {
        v6.once('error', () => resolve(false));
        v6.listen(0, '::1', () => resolve(true));
      });
      if (!listening) ctx.skip();
      try {
        const v6Port = (v6.address() as AddressInfo).port;
        state.allow.add('::1');
        state.answers.set('pin.test', ['127.0.0.1']);
        state.answers6.set('pin.test', ['::1']);

        const result = await ssrfSafeFetch(
          `https://pin.test:${v6Port}/`,
          withFetchDeadlines({ timeoutMs: 3000 }, { connectTimeoutMs: 1000 })
        );

        expect(result).toMatchObject({ ok: true, status: 200, body: 'v6' });
        expect(state.tlsConnects).toBe(2);
        expect(state.requestLookups).toEqual([['::1']]);
      } finally {
        v6.closeAllConnections();
        await new Promise<void>((resolve) => v6.close(() => resolve()));
      }
    }, 4000);

    it('reports a certificate failure after one handshake, without trying another address', async () => {
      state.allow.add('::1');
      state.answers.set('mismatch.test', ['127.0.0.1']);
      state.answers6.set('mismatch.test', ['::1']);

      const result = await ssrfSafeFetch(
        `https://mismatch.test:${port}/slow-headers`,
        withFetchDeadlines({ timeoutMs: 3000 }, { connectTimeoutMs: 1000 })
      );

      expect(result).toMatchObject({ ok: false, reason: 'network_error' });
      if (!result.ok) expect(result.message).toContain("does not match certificate's altnames");
      expect(state.tlsConnects).toBe(1);
      expect(state.requestLookups).toEqual([]);
    }, 4000);

    it('ends a request whose response never comes at the request timeout', async () => {
      const started = Date.now();
      const result = await ssrfSafeFetch(`https://chain.test:${port}/never`, { timeoutMs: 400 });

      expect(result).toMatchObject({ ok: false, reason: 'timeout' });
      expect(Date.now() - started).toBeLessThan(1500);
    }, 4000);
  });

  describe('total deadline', () => {
    it('without one, each hop has its own timeout and a slow chain completes', async () => {
      const result = await ssrfSafeFetch(`https://chain.test:${port}/s0`, {
        timeoutMs: 2000,
        allowRedirects: true,
        maxRedirects: 3,
      });

      expect(result).toMatchObject({ ok: true, status: 200, body: 'done' });
    });

    it('covers every redirect hop', async () => {
      const started = Date.now();
      const result = await ssrfSafeFetch(
        `https://chain.test:${port}/s0`,
        withFetchDeadlines(
          { timeoutMs: 2000, allowRedirects: true, maxRedirects: 3 },
          { totalTimeoutMs: 700 }
        )
      );

      expect(result).toMatchObject({ ok: false, reason: 'timeout' });
      if (!result.ok) expect(result.message).toContain('700ms');
      expect(Date.now() - started).toBeLessThan(1500);
    });

    it('covers name resolution of the first host', async () => {
      state.delays.set('slow-dns.test', 1500);
      const started = Date.now();
      const result = await ssrfSafeFetch(
        `https://slow-dns.test:${port}/s3`,
        withFetchDeadlines({ timeoutMs: 3000 }, { totalTimeoutMs: 300 })
      );

      expect(result).toMatchObject({ ok: false, reason: 'timeout' });
      expect(Date.now() - started).toBeLessThan(1000);
    });

    it('covers name resolution of a redirect target', async () => {
      state.delays.set('slow-dns.test', 1500);
      const started = Date.now();
      const result = await ssrfSafeFetch(
        `https://chain.test:${port}/to-slow-dns`,
        withFetchDeadlines(
          { timeoutMs: 3000, allowRedirects: true, maxRedirects: 3 },
          { totalTimeoutMs: 500 }
        )
      );

      expect(result).toMatchObject({ ok: false, reason: 'timeout' });
      expect(Date.now() - started).toBeLessThan(1200);
    });

    it('lets a fetch that finishes in time succeed', async () => {
      const result = await ssrfSafeFetch(
        `https://chain.test:${port}/s3`,
        withFetchDeadlines({ timeoutMs: 3000 }, { totalTimeoutMs: 3000 })
      );

      expect(result).toMatchObject({ ok: true, status: 200, body: 'done' });
    });
  });
});
