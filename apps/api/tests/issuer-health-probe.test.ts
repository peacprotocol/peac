/**
 * Issuer-health probe fetches go through the vetted fetch of @peac/protocol.
 *
 * Name resolution answers from a fixed table and every HTTPS request is
 * answered in-process from a route table; no socket is opened. The global
 * fetch() is a stub that serves the same routes, so a probe that bypassed the
 * vetted fetch would see healthy answers where these tests expect failures.
 */

import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { Hono } from 'hono';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createIssuerHealthHandler } from '../src/issuer-health';

interface Route {
  status: number;
  headers?: Record<string, string>;
  /** Body text, or a body that never ends */
  body: string | 'endless';
}

const net = vi.hoisted(() => ({
  answers: new Map<string, string[]>(),
  lookups: [] as string[],
  requests: [] as string[],
  routes: new Map<string, unknown>(),
}));

vi.mock('dns', async (importOriginal) => {
  const actual = await importOriginal<typeof import('dns')>();
  const noData = (): NodeJS.ErrnoException =>
    Object.assign(new Error('no data'), { code: 'ENODATA' });
  const resolve4 = (
    hostname: string,
    callback: (err: NodeJS.ErrnoException | null, addresses: string[]) => void
  ): void => {
    net.lookups.push(hostname);
    const answer = net.answers.get(hostname);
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

function routeBody(route: Route): Readable {
  if (route.body === 'endless') {
    const chunk = Buffer.alloc(16 * 1024, 0x20);
    return new Readable({
      read() {
        this.push(chunk);
      },
    });
  }
  return Readable.from([Buffer.from(route.body)]);
}

// Every HTTPS request is answered from the route table; no socket is opened
vi.mock('https', async (importOriginal) => {
  const actual = await importOriginal<typeof import('https')>();
  const request = ((url: URL, _options: unknown, callback: (res: unknown) => void) => {
    net.requests.push(url.href);
    const req = new EventEmitter() as EventEmitter & { end(): void };
    req.end = () => {
      process.nextTick(() => {
        const route = (net.routes.get(url.href) as Route | undefined) ?? {
          status: 404,
          body: 'not found',
        };
        const res = Object.assign(routeBody(route), {
          statusCode: route.status,
          headers: route.headers ?? {},
        });
        callback(res);
      });
    };
    return req;
  }) as unknown as typeof actual.request;
  return { ...actual, default: { ...actual, request }, request };
});

// A fetch() that serves the same routes, as an unchecked fetch would see them
const fetchStub = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
  const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const route = (net.routes.get(href) as Route | undefined) ?? { status: 404, body: 'not found' };
  if (route.status >= 300 && route.status < 400 && init?.redirect === 'error') {
    throw new TypeError('redirect');
  }
  const body = route.body === 'endless' ? 'x'.repeat(1024 * 1024) : route.body;
  return new Response(body, { status: route.status, headers: route.headers });
});

// Safety net: if the stubs above were not in effect, lookups go nowhere
let savedServers: string[] = [];
beforeAll(async () => {
  const realDns = await vi.importActual<typeof import('dns')>('dns');
  savedServers = realDns.getServers();
  realDns.setServers(['127.0.0.1:9']);
});
afterAll(async () => {
  const realDns = await vi.importActual<typeof import('dns')>('dns');
  if (savedServers.length > 0) realDns.setServers(savedServers);
});

const ED25519_JWKS = JSON.stringify({
  keys: [
    { kty: 'OKP', crv: 'Ed25519', x: '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo', kid: 'k1' },
  ],
});

function issuerConfig(issuer: string, jwksUri: string, padding = ''): string {
  return JSON.stringify({
    version: 'peac-issuer/0.1',
    issuer,
    jwks_uri: jwksUri,
    ...(padding ? { padding } : {}),
  });
}

function route(url: string, value: Route): void {
  net.routes.set(url, value);
}

async function probe(issuer: string): Promise<{
  healthy: boolean;
  checks: { discovery: string; jwks: string; ed25519_keys: number };
}> {
  const app = new Hono();
  app.get('/v1/issuer-health', createIssuerHealthHandler());
  const res = await app.request(`/v1/issuer-health?issuer=${encodeURIComponent(issuer)}`);
  expect(res.status).toBe(200);
  return res.json();
}

beforeEach(() => {
  net.answers = new Map([
    ['healthy.example', ['93.184.216.34']],
    ['keys.example', ['93.184.216.34']],
    ['internal.example', ['10.0.0.1']],
    ['keys-internal.example', ['10.0.0.2']],
    ['moved.example', ['93.184.216.34']],
    ['big.example', ['93.184.216.34']],
    ['bigkeys.example', ['93.184.216.34']],
    ['badport.example', ['93.184.216.34']],
    ['literal.example', ['93.184.216.34']],
    ['missing.example', ['93.184.216.34']],
  ]);
  net.lookups = [];
  net.requests = [];
  net.routes = new Map();
  fetchStub.mockClear();
  vi.stubGlobal('fetch', fetchStub);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('issuer-health probe fetches', () => {
  it('reports a healthy issuer, fetched through the checked addresses', async () => {
    route('https://healthy.example/.well-known/peac-issuer.json', {
      status: 200,
      body: issuerConfig('https://healthy.example', 'https://keys.example/jwks.json'),
    });
    route('https://keys.example/jwks.json', { status: 200, body: ED25519_JWKS });

    const result = await probe('https://healthy.example');

    expect(result.checks).toEqual({ discovery: 'ok', jwks: 'ok', ed25519_keys: 1 });
    expect(result.healthy).toBe(true);
    expect(net.lookups).toEqual(['healthy.example', 'keys.example']);
    expect(net.requests).toEqual([
      'https://healthy.example/.well-known/peac-issuer.json',
      'https://keys.example/jwks.json',
    ]);
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('fails discovery for an issuer host that resolves to a private address, without a request', async () => {
    route('https://internal.example/.well-known/peac-issuer.json', {
      status: 200,
      body: issuerConfig('https://internal.example', 'https://keys.example/jwks.json'),
    });
    route('https://keys.example/jwks.json', { status: 200, body: ED25519_JWKS });

    const result = await probe('https://internal.example');

    expect(result.checks).toEqual({ discovery: 'fail', jwks: 'not_found', ed25519_keys: 0 });
    expect(net.requests).toEqual([]);
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('fails the JWKS check for a jwks_uri host that resolves to a private address', async () => {
    route('https://moved.example/.well-known/peac-issuer.json', {
      status: 200,
      body: issuerConfig('https://moved.example', 'https://keys-internal.example/jwks.json'),
    });
    route('https://keys-internal.example/jwks.json', { status: 200, body: ED25519_JWKS });

    const result = await probe('https://moved.example');

    expect(result.checks).toEqual({ discovery: 'ok', jwks: 'fail', ed25519_keys: 0 });
    expect(net.requests).toEqual(['https://moved.example/.well-known/peac-issuer.json']);
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('does not follow a redirect', async () => {
    route('https://literal.example/.well-known/peac-issuer.json', {
      status: 302,
      headers: { location: 'https://healthy.example/.well-known/peac-issuer.json' },
      body: 'moved',
    });
    route('https://healthy.example/.well-known/peac-issuer.json', {
      status: 200,
      body: issuerConfig('https://healthy.example', 'https://keys.example/jwks.json'),
    });

    const result = await probe('https://literal.example');

    expect(result.checks.discovery).toBe('fail');
    expect(net.requests).toEqual(['https://literal.example/.well-known/peac-issuer.json']);
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('fails discovery for an issuer config larger than 64 KiB, without reading it all', async () => {
    route('https://big.example/.well-known/peac-issuer.json', {
      status: 200,
      body: issuerConfig(
        'https://big.example',
        'https://keys.example/jwks.json',
        'x'.repeat(70 * 1024)
      ),
    });
    route('https://keys.example/jwks.json', { status: 200, body: ED25519_JWKS });

    const result = await probe('https://big.example');

    expect(result.checks.discovery).toBe('fail');
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('fails the JWKS check for a body that never ends', async () => {
    route('https://bigkeys.example/.well-known/peac-issuer.json', {
      status: 200,
      body: issuerConfig('https://bigkeys.example', 'https://keys.example/endless.json'),
    });
    route('https://keys.example/endless.json', { status: 200, body: 'endless' });

    const started = Date.now();
    const result = await probe('https://bigkeys.example');

    expect(result.checks).toEqual({ discovery: 'ok', jwks: 'fail', ed25519_keys: 0 });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('fails the JWKS check for a jwks_uri on a bad port, without a lookup', async () => {
    route('https://badport.example/.well-known/peac-issuer.json', {
      status: 200,
      body: issuerConfig('https://badport.example', 'https://keys.example:25/jwks.json'),
    });
    route('https://keys.example:25/jwks.json', { status: 200, body: ED25519_JWKS });

    const result = await probe('https://badport.example');

    expect(result.checks).toEqual({ discovery: 'ok', jwks: 'fail', ed25519_keys: 0 });
    expect(net.lookups).toEqual(['badport.example']);
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('still refuses an IP-literal jwks_uri before any request', async () => {
    route('https://missing.example/.well-known/peac-issuer.json', {
      status: 200,
      body: issuerConfig('https://missing.example', 'https://93.184.216.34/jwks.json'),
    });

    const result = await probe('https://missing.example');

    expect(result.checks).toEqual({ discovery: 'ok', jwks: 'fail', ed25519_keys: 0 });
    expect(net.requests).toEqual(['https://missing.example/.well-known/peac-issuer.json']);
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('keeps reporting a missing issuer config as not_found', async () => {
    const result = await probe('https://keys.example');

    expect(result.checks).toEqual({ discovery: 'not_found', jwks: 'not_found', ed25519_keys: 0 });
    expect(net.requests).toEqual(['https://keys.example/.well-known/peac-issuer.json']);
  });
});
