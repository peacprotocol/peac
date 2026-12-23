/**
 * Bad ports (WHATWG Fetch Standard, section 2.9): ssrfSafeFetch refuses a URL
 * whose port is on the list before any name lookup or connection. The list is
 * shared with @peac/jwks-cache through
 * tests/fixtures/address-policy/bad-ports.json.
 *
 * Name resolution and connections are recorded and refused, and the global
 * fetch() is a stub; nothing leaves the process.
 */

import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BAD_PORTS, hasBadPort } from '../src/_internal/bad-ports';
import { ssrfSafeFetch } from '../src/ssrf-safe-fetch';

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

const recorded = vi.hoisted(() => ({ lookups: [] as string[], requests: [] as string[] }));

vi.mock('dns', async (importOriginal) => {
  const actual = await importOriginal<typeof import('dns')>();
  const resolve4 = (
    hostname: string,
    callback: (err: NodeJS.ErrnoException | null, addresses: string[]) => void
  ): void => {
    recorded.lookups.push(hostname);
    callback(null, ['93.184.216.34']);
  };
  const resolve6 = (
    _hostname: string,
    callback: (err: NodeJS.ErrnoException | null, addresses: string[]) => void
  ): void => {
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

const fetchStub = vi.fn(async () => {
  throw new Error('fetch() is refused in this test');
});

beforeEach(() => {
  recorded.lookups = [];
  recorded.requests = [];
  fetchStub.mockClear();
  vi.stubGlobal('fetch', fetchStub);
});

afterEach(() => {
  vi.unstubAllGlobals();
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

describe('ssrfSafeFetch and bad ports', () => {
  it.each(LISTED)('refuses port %i before any lookup or connection', async (port) => {
    const url = `https://keys.example:${port}/jwks.json`;
    const result = await ssrfSafeFetch(url);

    expect(result).toMatchObject({ ok: false, reason: 'invalid_url', blockedUrl: url });
    expect(recorded.lookups).toEqual([]);
    expect(recorded.requests).toEqual([]);
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('refuses a bad port on an IP-literal host before the address is used', async () => {
    const result = await ssrfSafeFetch('https://93.184.216.34:25/jwks.json');

    expect(result).toMatchObject({ ok: false, reason: 'invalid_url' });
    expect(recorded.requests).toEqual([]);
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it.each(NOT_LISTED)('lets port %i through to the lookup and connection', async (port) => {
    const result = await ssrfSafeFetch(`https://keys.example:${port}/jwks.json`);

    // The connection itself is refused by this test
    expect(result).toMatchObject({ ok: false, reason: 'network_error' });
    expect(recorded.lookups).toEqual(['keys.example']);
    expect(recorded.requests).toEqual([`https://keys.example:${port}/jwks.json`]);
  });

  it('lets the default port through to the lookup and connection', async () => {
    const result = await ssrfSafeFetch('https://keys.example/jwks.json');

    expect(result).toMatchObject({ ok: false, reason: 'network_error' });
    expect(recorded.lookups).toEqual(['keys.example']);
    expect(recorded.requests).toEqual(['https://keys.example/jwks.json']);
  });
});
