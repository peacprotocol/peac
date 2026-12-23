/**
 * Discovery fetches (issuer config, policy manifest, legacy discovery) apply
 * the verifier network policy. Checked against a local TLS server.
 *
 * The address policy is narrowed so that 127.0.0.1 stands in for a global
 * address; every other address keeps the real policy. The global fetch() is
 * replaced by a stub that serves every document, so a helper that bypassed
 * the vetted fetch would succeed where these tests expect a refusal.
 */

import https from 'node:https';
import type { AddressInfo } from 'node:net';
import type { TLSSocket } from 'node:tls';
import { gzipSync } from 'node:zlib';
import { ISSUER_CONFIG, VERIFIER_LIMITS } from '@peac/kernel';
import { PEAC_ISSUER_CONFIG_MAX_BYTES, PEAC_POLICY_MAX_BYTES } from '@peac/schema';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchDeadlinesFor } from '../src/_internal/fetch-deadlines';
import { fetchDiscovery, fetchIssuerConfig, fetchPolicyManifest } from '../src/discovery';
import { ssrfSafeFetch } from '../src/ssrf-safe-fetch';
import { makeCertificate } from './helpers/tls-certificate';

const state = vi.hoisted(() => ({
  allow: new Set<string>(),
  answers: new Map<string, string[]>(),
  resolveCalls: [] as string[],
  ca: '',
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
    state.resolveCalls.push(hostname);
    const answer = state.answers.get(hostname);
    if (answer === undefined) callback(noData(), []);
    else callback(null, answer);
  };
  const resolve6 = (
    _hostname: string,
    callback: (err: NodeJS.ErrnoException | null, addresses: string[]) => void
  ): void => {
    callback(noData(), []);
  };
  return { ...actual, default: { ...actual, resolve4, resolve6 }, resolve4, resolve6 };
});

vi.mock('https', async (importOriginal) => {
  const actual = await importOriginal<typeof import('https')>();
  const request = ((url: URL, options: https.RequestOptions, callback: () => void) =>
    actual.request(url, { ...options, ca: state.ca }, callback)) as typeof actual.request;
  return { ...actual, default: { ...actual, request }, request };
});

// Pass-through spy: the real fetch runs, and the limits it was given are recorded
vi.mock('../src/ssrf-safe-fetch.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/ssrf-safe-fetch.js')>();
  return { ...actual, ssrfSafeFetch: vi.fn(actual.ssrfSafeFetch) };
});

const HOSTS = [
  'issuer.test',
  'redirect.test',
  'big.test',
  'policy.test',
  'policy-redirect.test',
  'policy-fallback-redirect.test',
  'legacy.test',
  'legacy-moved.test',
  'hop-same.test',
  'hop-cross.test',
  'hop-three.test',
  'hop-four.test',
  'hop-private.test',
  'hop-downgrade.test',
  'hop-badport.test',
  'hop-credentials.test',
  'compress.test',
  'cdn.test',
];

const POLICY_TEXT = 'version: peac-policy/0.1\nusage: open\n';

function issuerConfig(origin: string): string {
  return JSON.stringify({
    version: 'peac-issuer/0.1',
    issuer: origin,
    jwks_uri: `${origin}/.well-known/jwks.json`,
  });
}

function legacyDiscovery(origin: string): string {
  return [
    'version: peac/0.9',
    `issuer: ${origin}`,
    `verify: ${origin}/verify`,
    `jwks: ${origin}/.well-known/jwks.json`,
  ].join('\n');
}

/** A document for any URL, as a server reachable at any address would serve it. */
function stubResponse(input: string | URL | Request): Response {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
  if (url.hostname === 'big.test') {
    const chunk = new Uint8Array(16 * 1024).fill(0x20);
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        controller.enqueue(chunk);
      },
    });
    return new Response(body, { status: 200 });
  }
  if (url.pathname.endsWith('peac-issuer.json')) {
    return new Response(issuerConfig(url.origin), { status: 200 });
  }
  if (url.hostname === 'legacy.test') {
    return new Response(legacyDiscovery(url.origin), { status: 200 });
  }
  return new Response(POLICY_TEXT, { status: 200, headers: { 'content-type': 'text/plain' } });
}

describe('discovery fetches under the verifier network policy', () => {
  let server: https.Server;
  let port = 0;
  let connections = 0;
  const requests: Array<{ host: string; servername: string | false; url?: string }> = [];
  const fetchStub = vi.fn(async (input: string | URL | Request) => stubResponse(input));
  const spy = vi.mocked(ssrfSafeFetch);

  beforeAll(async () => {
    const { key, cert } = makeCertificate(HOSTS);
    state.ca = cert;
    server = https.createServer({ key, cert }, (req, res) => {
      const host = (req.headers.host ?? '').replace(/:\d+$/, '');
      const origin = `https://${host}:${port}`;
      requests.push({ host, servername: (req.socket as TLSSocket).servername, url: req.url });

      const redirect = (location: string): void => {
        res.writeHead(302, { location });
        res.end('moved');
      };
      if (host === 'redirect.test') {
        redirect(`https://issuer.test:${port}${req.url}`);
        return;
      }
      if (host === 'legacy-moved.test') {
        redirect(`https://legacy.test:${port}${req.url}`);
        return;
      }
      if (host === 'hop-same.test') {
        // Same-origin hop to the config at another path
        if (req.url === '/.well-known/peac-issuer.json') redirect('/moved/peac-issuer.json');
        else {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(issuerConfig(origin));
        }
        return;
      }
      if (host === 'hop-cross.test') {
        // Cross-origin hop to a config served by another host
        redirect(`https://cdn.test:${port}/configs/hop-cross.json`);
        return;
      }
      if (host === 'cdn.test') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(issuerConfig(`https://hop-cross.test:${port}`));
        return;
      }
      if (host === 'hop-three.test' || host === 'hop-four.test') {
        // /.well-known/peac-issuer.json -> /r1 -> /r2 -> /r3, then the config
        // (three hops) or a fourth redirect
        const step = /^\/r(\d)$/.exec(req.url ?? '');
        const n = step ? Number(step[1]) : 0;
        if (n < 3 || (host === 'hop-four.test' && n === 3)) {
          redirect(`/r${n + 1}`);
        } else {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(issuerConfig(origin));
        }
        return;
      }
      if (host === 'hop-private.test') {
        redirect(`https://internal.test:${port}/.well-known/peac-issuer.json`);
        return;
      }
      if (host === 'hop-downgrade.test') {
        redirect(`http://hop-downgrade.test:${port}/.well-known/peac-issuer.json`);
        return;
      }
      if (host === 'hop-badport.test') {
        redirect('https://cdn.test:25/configs/hop-badport.json');
        return;
      }
      if (host === 'hop-credentials.test') {
        redirect(`https://user:secret@cdn.test:${port}/configs/hop-credentials.json`);
        return;
      }
      if (host === 'compress.test') {
        // Compresses unless the client asks for the plain body
        const plain = req.headers['accept-encoding'] === 'identity';
        res.writeHead(200, {
          'content-type': 'application/json',
          ...(plain ? {} : { 'content-encoding': 'gzip' }),
        });
        res.end(plain ? issuerConfig(origin) : gzipSync(issuerConfig(origin)));
        return;
      }
      if (host === 'big.test') {
        // An endless body: 16 KiB chunks until the client goes away
        res.writeHead(200, { 'content-type': 'text/plain' });
        const chunk = Buffer.alloc(16 * 1024, 0x20);
        let open = true;
        res.on('close', () => {
          open = false;
        });
        const pump = (): void => {
          while (open && res.write(chunk)) {
            // keep writing until the socket applies backpressure
          }
          if (open) res.once('drain', pump);
        };
        pump();
        return;
      }
      if (host === 'issuer.test' && req.url === '/.well-known/peac-issuer.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(issuerConfig(origin));
        return;
      }
      if (host === 'legacy.test' && req.url === '/.well-known/peac.txt') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(legacyDiscovery(origin));
        return;
      }
      if (host.startsWith('policy') && req.url === '/.well-known/peac.txt') {
        if (host === 'policy-redirect.test') {
          res.writeHead(302, { location: `https://policy.test:${port}/peac.txt` });
          res.end('moved');
          return;
        }
        res.writeHead(404);
        res.end('not found');
        return;
      }
      if (host.startsWith('policy') && req.url === '/peac.txt') {
        if (host === 'policy-fallback-redirect.test') {
          res.writeHead(302, { location: `https://policy.test:${port}/peac.txt` });
          res.end('moved');
          return;
        }
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(POLICY_TEXT);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    server.on('connection', () => {
      connections++;
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    state.allow = new Set(['127.0.0.1']);
    state.answers = new Map(HOSTS.map((host) => [host, ['127.0.0.1']]));
    state.answers.set('internal.test', ['10.0.0.1']);
    state.resolveCalls = [];
    connections = 0;
    requests.length = 0;
    spy.mockClear();
    fetchStub.mockClear();
    vi.stubGlobal('fetch', fetchStub);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('fetchIssuerConfig', () => {
    it('reads the config from the checked address, with the URL host as server name', async () => {
      const origin = `https://issuer.test:${port}`;
      const config = await fetchIssuerConfig(origin);

      expect(config.issuer).toBe(origin);
      expect(requests).toEqual([
        { host: 'issuer.test', servername: 'issuer.test', url: '/.well-known/peac-issuer.json' },
      ]);
      expect(state.resolveCalls).toEqual(['issuer.test']);
      expect(fetchStub).not.toHaveBeenCalled();
    });

    it('applies the issuer-config size cap, total timeout and redirect limit', async () => {
      await fetchIssuerConfig(`https://issuer.test:${port}`);

      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0][0]).toBe(`https://issuer.test:${port}/.well-known/peac-issuer.json`);
      const options = spy.mock.calls[0][1] as object;
      expect(options).toMatchObject({
        maxBytes: PEAC_ISSUER_CONFIG_MAX_BYTES,
        timeoutMs: ISSUER_CONFIG.fetchTimeoutMs,
        allowRedirects: true,
        maxRedirects: VERIFIER_LIMITS.maxRedirects,
        allowCrossOriginRedirects: true,
      });
      expect(fetchDeadlinesFor(options)).toMatchObject({
        totalTimeoutMs: ISSUER_CONFIG.fetchTimeoutMs,
      });
      expect(PEAC_ISSUER_CONFIG_MAX_BYTES).toBe(65536);
      expect(ISSUER_CONFIG.fetchTimeoutMs).toBe(10000);
      expect(VERIFIER_LIMITS.maxRedirects).toBe(3);
    });

    it('refuses a host that resolves to a private address, without connecting', async () => {
      await expect(fetchIssuerConfig(`https://internal.test:${port}`)).rejects.toThrow(
        /Failed to fetch issuer config from .*\(private_ip\)/
      );
      expect(connections).toBe(0);
      expect(fetchStub).not.toHaveBeenCalled();
    });

    it('refuses a private IP-literal host without a lookup or connection', async () => {
      await expect(fetchIssuerConfig(`https://10.0.0.1:${port}`)).rejects.toThrow(/private_ip/);
      expect(state.resolveCalls).toEqual([]);
      expect(connections).toBe(0);
      expect(fetchStub).not.toHaveBeenCalled();
    });

    it('applies a 5,000 ms connection deadline (PEAC-ISSUER.md section 6.2)', async () => {
      await fetchIssuerConfig(`https://issuer.test:${port}`);

      expect(fetchDeadlinesFor(spy.mock.calls[0][1] as object)).toEqual({
        totalTimeoutMs: 10000,
        connectTimeoutMs: 5000,
      });
    });

    it('follows a same-origin redirect, resolving and checking the target again', async () => {
      const origin = `https://hop-same.test:${port}`;
      const config = await fetchIssuerConfig(origin);

      expect(config.issuer).toBe(origin);
      expect(requests.map((r) => `${r.host}${r.url}`)).toEqual([
        'hop-same.test/.well-known/peac-issuer.json',
        'hop-same.test/moved/peac-issuer.json',
      ]);
      expect(state.resolveCalls).toEqual(['hop-same.test', 'hop-same.test']);
      expect(fetchStub).not.toHaveBeenCalled();
    });

    it('follows a cross-origin redirect to a host that passes the checks', async () => {
      const origin = `https://hop-cross.test:${port}`;
      const config = await fetchIssuerConfig(origin);

      expect(config.issuer).toBe(origin);
      expect(requests.map((r) => r.servername)).toEqual(['hop-cross.test', 'cdn.test']);
      expect(state.resolveCalls).toEqual(['hop-cross.test', 'cdn.test']);
      expect(fetchStub).not.toHaveBeenCalled();
    });

    it('refuses a config whose issuer differs after a cross-origin redirect', async () => {
      // redirect.test sends the request on to issuer.test, which serves its own config
      await expect(fetchIssuerConfig(`https://redirect.test:${port}`)).rejects.toThrow(
        /Issuer mismatch: expected https:\/\/redirect\.test:\d+, got https:\/\/issuer\.test:\d+/
      );
      expect(requests.map((r) => r.host)).toEqual(['redirect.test', 'issuer.test']);
      expect(fetchStub).not.toHaveBeenCalled();
    });

    it('follows three redirects', async () => {
      const origin = `https://hop-three.test:${port}`;
      const config = await fetchIssuerConfig(origin);

      expect(config.issuer).toBe(origin);
      expect(requests.map((r) => r.url)).toEqual([
        '/.well-known/peac-issuer.json',
        '/r1',
        '/r2',
        '/r3',
      ]);
    });

    it('refuses a fourth redirect', async () => {
      await expect(fetchIssuerConfig(`https://hop-four.test:${port}`)).rejects.toThrow(
        /too_many_redirects/
      );
      expect(requests.map((r) => r.url)).toEqual([
        '/.well-known/peac-issuer.json',
        '/r1',
        '/r2',
        '/r3',
      ]);
      expect(fetchStub).not.toHaveBeenCalled();
    });

    it('refuses a redirect to a host that resolves to a private address, without connecting to it', async () => {
      await expect(fetchIssuerConfig(`https://hop-private.test:${port}`)).rejects.toThrow(
        /private_ip/
      );
      expect(state.resolveCalls).toEqual(['hop-private.test', 'internal.test']);
      expect(connections).toBe(1);
      expect(fetchStub).not.toHaveBeenCalled();
    });

    it('refuses a redirect from https to http', async () => {
      await expect(fetchIssuerConfig(`https://hop-downgrade.test:${port}`)).rejects.toThrow(
        /scheme_downgrade/
      );
      expect(connections).toBe(1);
      expect(fetchStub).not.toHaveBeenCalled();
    });

    it('refuses a redirect to a bad port before resolving the target', async () => {
      await expect(fetchIssuerConfig(`https://hop-badport.test:${port}`)).rejects.toThrow(
        /invalid_url/
      );
      expect(state.resolveCalls).toEqual(['hop-badport.test']);
      expect(fetchStub).not.toHaveBeenCalled();
    });

    it('refuses a redirect to a URL with credentials before resolving the target', async () => {
      const error = await fetchIssuerConfig(`https://hop-credentials.test:${port}`).catch(
        (reason: Error) => reason
      );
      expect(String(error)).toMatch(/invalid_url/);
      expect(String(error)).not.toContain('secret');
      expect(state.resolveCalls).toEqual(['hop-credentials.test']);
      expect(connections).toBe(1);
      expect(fetchStub).not.toHaveBeenCalled();
    });

    it.each(['user:secret@', 'user@', ':secret@'])(
      'refuses an issuer URL with credentials (%s) before any lookup',
      async (credentials) => {
        await expect(
          fetchIssuerConfig(`https://${credentials}issuer.test:${port}`)
        ).rejects.toThrow(/invalid_url/);
        expect(state.resolveCalls).toEqual([]);
        expect(connections).toBe(0);
        expect(fetchStub).not.toHaveBeenCalled();
      }
    );

    it('asks for an uncompressed response', async () => {
      const origin = `https://compress.test:${port}`;
      expect((await fetchIssuerConfig(origin)).issuer).toBe(origin);
    });

    it('stops reading a body larger than the size cap', async () => {
      const started = Date.now();
      await expect(fetchIssuerConfig(`https://big.test:${port}`)).rejects.toThrow(
        /response_too_large/
      );
      expect(Date.now() - started).toBeLessThan(3000);
      expect(fetchStub).not.toHaveBeenCalled();
    });

    it('refuses a bad port before any lookup or connection', async () => {
      await expect(fetchIssuerConfig('https://issuer.test:25')).rejects.toThrow(/invalid_url/);
      expect(state.resolveCalls).toEqual([]);
      expect(connections).toBe(0);
      expect(fetchStub).not.toHaveBeenCalled();
    });

    it('still refuses plain HTTP before any fetch', async () => {
      await expect(fetchIssuerConfig(`http://issuer.test:${port}`)).rejects.toThrow(
        'Issuer URL must be https://'
      );
      expect(spy).not.toHaveBeenCalled();
    });
  });

  describe('fetchPolicyManifest', () => {
    it('falls back to /peac.txt on a 404, with the peac.txt limits on both fetches', async () => {
      const manifest = await fetchPolicyManifest(`https://policy.test:${port}`);

      expect(manifest).toMatchObject({ version: 'peac-policy/0.1', usage: 'open' });
      expect(requests.map((r) => r.url)).toEqual(['/.well-known/peac.txt', '/peac.txt']);
      expect(spy).toHaveBeenCalledTimes(2);
      for (const [, options] of spy.mock.calls) {
        expect(options).toMatchObject({
          maxBytes: PEAC_POLICY_MAX_BYTES,
          timeoutMs: VERIFIER_LIMITS.fetchTimeoutMs,
          allowRedirects: true,
          maxRedirects: VERIFIER_LIMITS.maxRedirects,
          allowCrossOriginRedirects: true,
        });
        expect(fetchDeadlinesFor(options as object)).toMatchObject({
          totalTimeoutMs: VERIFIER_LIMITS.fetchTimeoutMs,
        });
      }
      expect(PEAC_POLICY_MAX_BYTES).toBe(262144);
      expect(VERIFIER_LIMITS.fetchTimeoutMs).toBe(5000);
      expect(fetchStub).not.toHaveBeenCalled();
    });

    it('refuses a host that resolves to a private address, without connecting', async () => {
      await expect(fetchPolicyManifest(`https://internal.test:${port}`)).rejects.toThrow(
        /Failed to fetch policy manifest from .*\(private_ip\)/
      );
      expect(connections).toBe(0);
      expect(fetchStub).not.toHaveBeenCalled();
    });

    it('follows a cross-origin redirect at the primary location', async () => {
      const manifest = await fetchPolicyManifest(`https://policy-redirect.test:${port}`);

      expect(manifest).toMatchObject({ version: 'peac-policy/0.1', usage: 'open' });
      expect(requests.map((r) => `${r.host}${r.url}`)).toEqual([
        'policy-redirect.test/.well-known/peac.txt',
        'policy.test/peac.txt',
      ]);
      expect(state.resolveCalls).toEqual(['policy-redirect.test', 'policy.test']);
      expect(fetchStub).not.toHaveBeenCalled();
    });

    it('follows a cross-origin redirect at the fallback location', async () => {
      const manifest = await fetchPolicyManifest(`https://policy-fallback-redirect.test:${port}`);

      expect(manifest).toMatchObject({ version: 'peac-policy/0.1', usage: 'open' });
      expect(requests.map((r) => `${r.host}${r.url}`)).toEqual([
        'policy-fallback-redirect.test/.well-known/peac.txt',
        'policy-fallback-redirect.test/peac.txt',
        'policy.test/peac.txt',
      ]);
      expect(fetchStub).not.toHaveBeenCalled();
    });

    it('refuses a redirect to a host that resolves to a private address', async () => {
      // hop-private.test answers every path with a redirect to internal.test
      await expect(fetchPolicyManifest(`https://hop-private.test:${port}`)).rejects.toThrow(
        /private_ip/
      );
      expect(connections).toBe(1);
      expect(fetchStub).not.toHaveBeenCalled();
    });

    it('stops reading a body larger than the size cap', async () => {
      const started = Date.now();
      await expect(fetchPolicyManifest(`https://big.test:${port}`)).rejects.toThrow(
        /response_too_large/
      );
      expect(Date.now() - started).toBeLessThan(3000);
      expect(fetchStub).not.toHaveBeenCalled();
    });

    it('refuses plain HTTP, localhost included, before any fetch', async () => {
      await expect(fetchPolicyManifest('http://localhost:8080')).rejects.toThrow(
        'Base URL must be https://'
      );
      expect(spy).not.toHaveBeenCalled();
      expect(fetchStub).not.toHaveBeenCalled();
    });
  });

  describe('fetchDiscovery (deprecated)', () => {
    it('reads the manifest from the checked address with the peac.txt limits', async () => {
      const origin = `https://legacy.test:${port}`;
      const discovery = await fetchDiscovery(origin);

      expect(discovery.issuer).toBe(origin);
      expect(requests).toEqual([
        { host: 'legacy.test', servername: 'legacy.test', url: '/.well-known/peac.txt' },
      ]);
      expect(spy.mock.calls[0][1]).toMatchObject({
        maxBytes: PEAC_POLICY_MAX_BYTES,
        timeoutMs: VERIFIER_LIMITS.fetchTimeoutMs,
        allowRedirects: true,
        maxRedirects: VERIFIER_LIMITS.maxRedirects,
        allowCrossOriginRedirects: true,
      });
      expect(fetchDeadlinesFor(spy.mock.calls[0][1] as object)).toMatchObject({
        totalTimeoutMs: VERIFIER_LIMITS.fetchTimeoutMs,
      });
      expect(fetchStub).not.toHaveBeenCalled();
    });

    it('refuses a host that resolves to a private address, without connecting', async () => {
      await expect(fetchDiscovery(`https://internal.test:${port}`)).rejects.toThrow(
        /Failed to fetch discovery from .*\(private_ip\)/
      );
      expect(connections).toBe(0);
      expect(fetchStub).not.toHaveBeenCalled();
    });

    it('follows a redirect to the manifest, checking the target', async () => {
      const discovery = await fetchDiscovery(`https://legacy-moved.test:${port}`);

      expect(discovery.issuer).toBe(`https://legacy.test:${port}`);
      expect(requests.map((r) => r.host)).toEqual(['legacy-moved.test', 'legacy.test']);
      expect(state.resolveCalls).toEqual(['legacy-moved.test', 'legacy.test']);
      expect(fetchStub).not.toHaveBeenCalled();
    });

    it('refuses a redirect from https to http', async () => {
      await expect(fetchDiscovery(`https://hop-downgrade.test:${port}`)).rejects.toThrow(
        /scheme_downgrade/
      );
      expect(fetchStub).not.toHaveBeenCalled();
    });
  });
});
