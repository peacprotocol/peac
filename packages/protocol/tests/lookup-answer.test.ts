/**
 * The address answer handed to the HTTPS request arrives asynchronously, as
 * dns.lookup's does. Deno reports a connection that --allow-net refuses by
 * throwing from inside a synchronous answer, where the request cannot catch
 * it; with a later answer the refusal is reported on the request.
 *
 * Name resolution answers from a stub and the request is a fake that never
 * opens a socket; nothing leaves the process.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetSSRFCapabilitiesCache, ssrfSafeFetch } from '../src/ssrf-safe-fetch';

const recorded = vi.hoisted(() => ({ escaped: [] as unknown[] }));

vi.mock('dns', async (importOriginal) => {
  const actual = await importOriginal<typeof import('dns')>();
  const resolve4 = (
    _hostname: string,
    callback: (err: NodeJS.ErrnoException | null, addresses: string[]) => void
  ): void => callback(null, ['93.184.216.34']);
  const resolve6 = (
    _hostname: string,
    callback: (err: NodeJS.ErrnoException | null, addresses: string[]) => void
  ): void => callback(Object.assign(new Error('no data'), { code: 'ENODATA' }), []);
  return { ...actual, default: { ...actual, resolve4, resolve6 }, resolve4, resolve6 };
});

type Lookup = (hostname: string, options: { all: boolean }, callback: () => void) => void;

vi.mock('https', async (importOriginal) => {
  const actual = await importOriginal<typeof import('https')>();
  const { EventEmitter } = await import('node:events');
  const request = ((url: URL, options: { lookup: Lookup; signal?: AbortSignal }) => {
    const req = new EventEmitter() as InstanceType<typeof EventEmitter> & {
      end(): void;
      destroy(): void;
    };
    req.destroy = () => undefined;
    options.signal?.addEventListener('abort', () => req.emit('close'), { once: true });
    req.end = () => {
      setTimeout(() => {
        let answering = true;
        try {
          options.lookup(url.hostname, { all: true }, () => {
            const denied = new Error('Requires net access to "93.184.216.34:443"');
            if (answering) throw denied;
            req.emit('error', denied);
            req.emit('close');
          });
        } catch (error) {
          recorded.escaped.push(error);
        }
        answering = false;
      }, 0);
    };
    return req;
  }) as unknown as typeof actual.request;
  return { ...actual, default: { ...actual, request }, request };
});

beforeEach(() => {
  recorded.escaped = [];
  resetSSRFCapabilitiesCache();
});

afterEach(() => {
  resetSSRFCapabilitiesCache();
});

describe('address answer for the request', () => {
  it('reports a connection refused inside the answer as a network error', async () => {
    const result = await ssrfSafeFetch('https://keys.example/jwks.json', { timeoutMs: 1000 });

    expect(result).toMatchObject({ ok: false, reason: 'network_error' });
    expect(recorded.escaped).toEqual([]);
  });
});
