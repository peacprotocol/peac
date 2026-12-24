/**
 * allowCidrs entries and the dangerous-range acknowledgement.
 *
 * An IPv6 entry can be used without ack_allow_dangerous_cidrs only when it
 * lies wholly inside global unicast space (2000::/3); IPv6 addresses outside
 * that space are blocked by default.
 */

import { describe, it, expect, vi } from 'vitest';
import { safeFetch, SAFE_FETCH_ERROR_CODES, type DnsResolver, type HttpClient } from '../src/index';
import { cidrOverlapsDangerousRanges, isPrivateIP, validateAllowCidrsAck } from '../src/impl';
import { ALLOW_DANGEROUS_CIDRS_ACK } from '../src/ssrf';

function createMockDnsResolver(ipv4: string[] = [], ipv6: string[] = []): DnsResolver {
  return {
    resolveAll: vi.fn().mockResolvedValue({ ipv4, ipv6 }),
  };
}

function createMockBody(data: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(data);
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function createMockHttpClient(): HttpClient {
  const response = {
    status: 200,
    headers: new Headers(),
    body: createMockBody('{}'),
  } as Response;
  return {
    fetch: vi.fn().mockResolvedValue({ response, close: vi.fn() }),
  };
}

/** Wholly inside 2000::/3 and clear of the extra blocked prefixes. */
const INSIDE = [
  '2001:4860::/32',
  '2606:4700::/32',
  '2a03:2880::/32',
  '2600::/12',
  '2c0f:f000::/20',
  '2606:4700:4700::1111/128',
];

/** Wholly outside 2000::/3. */
const OUTSIDE = [
  '4000::/3',
  '6000::/3',
  '8000::/1',
  '1000::/4',
  'e000::/4',
  'f000::/4',
  '4000::1/128',
  '64:ff9b:1::/48',
  '::ffff:0:0:0/96',
  '::ffff:10.0.0.0/104',
  'fc00::/7',
  'fe80::/10',
  'ff00::/8',
  '::1/128',
  '64:ff9b::/96',
  '100::/64',
];

/** Shorter than /3: covers part of 2000::/3 and space outside it. */
const STRADDLING = ['::/0', '4000::/0', '::/1', '7fff::/1', '::/2', '2000::/2', '3fff:ffff::/2'];

describe('cidrOverlapsDangerousRanges: IPv6 global unicast space', () => {
  it.each(INSIDE)('does not flag %s (inside 2000::/3)', (cidr) => {
    expect(cidrOverlapsDangerousRanges(cidr)).toBe(false);
  });

  it.each(OUTSIDE)('flags %s (outside 2000::/3)', (cidr) => {
    expect(cidrOverlapsDangerousRanges(cidr)).toBe(true);
  });

  it.each(STRADDLING)('flags %s (straddles 2000::/3)', (cidr) => {
    expect(cidrOverlapsDangerousRanges(cidr)).toBe(true);
  });

  it('still flags blocked prefixes inside 2000::/3', () => {
    for (const cidr of ['2000::/3', '2001:db8::/32', '2001::/23', '2002::/16', '3fff::/20']) {
      expect(cidrOverlapsDangerousRanges(cidr)).toBe(true);
    }
  });
});

describe('validateAllowCidrsAck: IPv6 entries', () => {
  it.each(INSIDE)('accepts %s without the acknowledgement', (cidr) => {
    expect(validateAllowCidrsAck({ allowCidrs: [cidr] })).toEqual({ valid: true });
  });

  it.each([...OUTSIDE, ...STRADDLING])('requires the acknowledgement for %s', (cidr) => {
    const result = validateAllowCidrsAck({ allowCidrs: [cidr] });
    expect(result.valid).toBe(false);
    expect(result.error).toContain('ack_allow_dangerous_cidrs');

    expect(
      validateAllowCidrsAck({
        allowCidrs: [cidr],
        ack_allow_dangerous_cidrs: ALLOW_DANGEROUS_CIDRS_ACK,
      })
    ).toEqual({ valid: true });
  });

  it('requires the acknowledgement when one entry of several is outside', () => {
    const result = validateAllowCidrsAck({ allowCidrs: ['2001:4860::/32', '4000::/3'] });
    expect(result.valid).toBe(false);
  });
});

describe('isPrivateIP: allowCidrs outside 2000::/3', () => {
  it.each([
    ['4000::1', '4000::/3'],
    ['fd00::1', 'f000::/4'],
    ['fe80::1', '8000::/1'],
    ['::1', '7fff::/1'],
    ['::1', '3fff:ffff::/2'],
    ['::ffff:0:a00:1', '::ffff:0:0:0/96'],
    ['64:ff9b:1::a00:1', '64:ff9b:1::/48'],
  ])('keeps %s blocked when %s has no acknowledgement', (ip, cidr) => {
    expect(isPrivateIP(ip)).toBe(true);
    expect(isPrivateIP(ip, { allowCidrs: [cidr] })).toBe(true);
  });

  it('allows an address in an acknowledged entry outside 2000::/3', () => {
    expect(
      isPrivateIP('4000::1', {
        allowCidrs: ['4000::/3'],
        ack_allow_dangerous_cidrs: ALLOW_DANGEROUS_CIDRS_ACK,
      })
    ).toBe(false);
  });
});

describe('safeFetch: allowCidrs outside 2000::/3', () => {
  it('fails with E_SSRF_ALLOWCIDRS_ACK_REQUIRED without the acknowledgement', async () => {
    const httpClient = createMockHttpClient();
    const result = await safeFetch('https://example.com/api', {
      _dnsResolver: createMockDnsResolver([], ['4000::1']),
      _httpClient: httpClient,
      ssrfPolicy: { allowCidrs: ['4000::/3'] },
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe(SAFE_FETCH_ERROR_CODES.E_SSRF_ALLOWCIDRS_ACK_REQUIRED);
    }
    expect(httpClient.fetch).not.toHaveBeenCalled();
  });

  it('connects to an address in the entry with the acknowledgement', async () => {
    const result = await safeFetch('https://example.com/api', {
      _dnsResolver: createMockDnsResolver([], ['4000::1']),
      _httpClient: createMockHttpClient(),
      ssrfPolicy: {
        allowCidrs: ['4000::/3'],
        ack_allow_dangerous_cidrs: ALLOW_DANGEROUS_CIDRS_ACK,
      },
    });

    expect(result.ok).toBe(true);
  });

  it('connects through an entry inside 2000::/3 without the acknowledgement', async () => {
    const result = await safeFetch('https://example.com/api', {
      _dnsResolver: createMockDnsResolver([], ['2606:4700:4700::1111']),
      _httpClient: createMockHttpClient(),
      ssrfPolicy: { allowCidrs: ['2606:4700::/32'] },
    });

    expect(result.ok).toBe(true);
  });
});
