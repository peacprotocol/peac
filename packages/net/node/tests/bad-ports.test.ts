/**
 * WHATWG Fetch bad ports (Fetch Standard, section 2.9 "Port blocking").
 *
 * safeFetch refuses every port on the list before any name lookup, in the same
 * check as DANGEROUS_PORTS: listing the port in allowPorts is not enough, and
 * the dangerous-port acknowledgement unlocks it. The list is shared with other
 * packages through tests/fixtures/address-policy/bad-ports.json.
 *
 * DNS and HTTP are injected mocks; nothing leaves the process.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import {
  safeFetch,
  SAFE_FETCH_ERROR_CODES,
  ALLOW_DANGEROUS_PORTS_ACK,
  DANGEROUS_PORTS,
  type DnsResolver,
  type HttpClient,
} from '../src/index';
import { FETCH_BAD_PORTS } from '../src/bad-ports';

interface BadPortFixture {
  source: string;
  source_date: string;
  ports: Array<{ port: number; service: string }>;
}

const fixture = JSON.parse(
  readFileSync(join(__dirname, '../../../../tests/fixtures/address-policy/bad-ports.json'), 'utf8')
) as BadPortFixture;
const LISTED = fixture.ports.map((entry) => entry.port);

// Ports next to listed ones, the top of the range and common alternates
const NOT_LISTED = [2, 24, 26, 444, 1024, 8080, 8443, 10079, 10081, 65535];

function createMockDnsResolver(): DnsResolver {
  return {
    resolveAll: vi.fn().mockResolvedValue({ ipv4: ['93.184.216.34'], ipv6: [] }),
  };
}

function okResponse(): Response {
  const bytes = new TextEncoder().encode('{}');
  return {
    status: 200,
    headers: new Headers(),
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
  } as unknown as Response;
}

function createMockHttpClient(): HttpClient {
  return {
    fetch: vi.fn().mockImplementation(async () => ({ response: okResponse(), close: vi.fn() })),
  };
}

const url = (port: number) => `https://keys.example.com:${port}/jwks`;

describe('bad-port list', () => {
  it('matches the shared fixture', () => {
    expect(fixture.source).toBe('https://fetch.spec.whatwg.org/#port-blocking');
    expect(LISTED.length).toBeGreaterThan(0);
    expect(new Set(LISTED).size).toBe(LISTED.length);
    const sorted = (ports: Iterable<number>) => [...ports].sort((a, b) => a - b);
    expect(sorted(FETCH_BAD_PORTS)).toEqual(sorted(LISTED));
  });

  it('leaves the default web ports and the unlisted neighbours off the list', () => {
    for (const port of [80, 443, ...NOT_LISTED]) {
      expect(FETCH_BAD_PORTS.has(port), String(port)).toBe(false);
    }
  });
});

describe('safeFetch: bad ports', () => {
  it.each(LISTED)(
    'refuses port %i before name lookup even when allowPorts lists it',
    async (port) => {
      const dns = createMockDnsResolver();
      const http = createMockHttpClient();

      const result = await safeFetch(url(port), {
        _dnsResolver: dns,
        _httpClient: http,
        ssrfPolicy: { allowPorts: [port] },
      });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe(SAFE_FETCH_ERROR_CODES.E_SSRF_DANGEROUS_PORT);
      }
      expect(dns.resolveAll).not.toHaveBeenCalled();
      expect(http.fetch).not.toHaveBeenCalled();
    }
  );

  it('refuses every listed port before name lookup under the default policy', async () => {
    for (const port of LISTED) {
      const dns = createMockDnsResolver();
      const result = await safeFetch(url(port), {
        _dnsResolver: dns,
        _httpClient: createMockHttpClient(),
      });
      expect(result.ok, String(port)).toBe(false);
      expect(dns.resolveAll).not.toHaveBeenCalled();
    }
  });

  it('asks for the acknowledgement when allowDangerousPorts is set without it', async () => {
    for (const port of LISTED) {
      const dns = createMockDnsResolver();
      const result = await safeFetch(url(port), {
        _dnsResolver: dns,
        _httpClient: createMockHttpClient(),
        ssrfPolicy: { allowPorts: [port] },
        allowDangerousPorts: true,
      });
      expect(result.ok, String(port)).toBe(false);
      if (!result.ok) {
        expect(result.code, String(port)).toBe(
          SAFE_FETCH_ERROR_CODES.E_SSRF_DANGEROUS_PORT_ACK_MISSING
        );
      }
      expect(dns.resolveAll).not.toHaveBeenCalled();
    }
  });

  it('connects to a listed port with the dangerous-port acknowledgement', async () => {
    for (const port of LISTED) {
      const result = await safeFetch(url(port), {
        _dnsResolver: createMockDnsResolver(),
        _httpClient: createMockHttpClient(),
        ssrfPolicy: { allowPorts: [port] },
        allowDangerousPorts: true,
        ack_allow_dangerous_ports: ALLOW_DANGEROUS_PORTS_ACK,
      });
      expect(result.ok, String(port)).toBe(true);
      if (result.ok) {
        expect(result.warnings).toContain(
          `Dangerous port ${port} allowed via explicit acknowledgment`
        );
      }
    }
  });

  it('connects to an unlisted port in allowPorts without the acknowledgement', async () => {
    for (const port of NOT_LISTED) {
      expect(DANGEROUS_PORTS.has(port), String(port)).toBe(false);
      const result = await safeFetch(url(port), {
        _dnsResolver: createMockDnsResolver(),
        _httpClient: createMockHttpClient(),
        ssrfPolicy: { allowPorts: [port] },
      });
      expect(result.ok, String(port)).toBe(true);
    }
  });

  it('refuses a redirect to a listed port before following it', async () => {
    const dns = createMockDnsResolver();
    const http: HttpClient = {
      fetch: vi.fn().mockImplementation(async () => ({
        response: {
          status: 302,
          headers: new Headers({ Location: 'https://keys.example.com:6000/jwks' }),
          body: null,
        } as unknown as Response,
        close: vi.fn(),
      })),
    };

    const result = await safeFetch('https://keys.example.com/jwks', {
      _dnsResolver: dns,
      _httpClient: http,
      redirectPolicy: 'same-registrable-domain',
      maxRedirects: 5,
      ssrfPolicy: { allowPorts: [6000] },
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe(SAFE_FETCH_ERROR_CODES.E_SSRF_DANGEROUS_PORT);
    }
    expect(http.fetch).toHaveBeenCalledTimes(1);
    expect(dns.resolveAll).toHaveBeenCalledTimes(1);
  });
});
