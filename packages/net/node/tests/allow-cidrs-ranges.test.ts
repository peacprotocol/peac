/**
 * allowCidrs acknowledgement check: whole ranges and the special-purpose lists.
 *
 * Each entry is judged by every address it matches (host bits cleared). The
 * IPv4 blocks and the IPv6 blocks inside 2000::/3 are the IANA special-purpose
 * lists used by the shared address policy in
 * packages/protocol/src/_internal/address-policy.ts, whose test vectors live in
 * tests/fixtures/address-policy/vectors.json.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ipaddr from 'ipaddr.js';
import { describe, it, expect, vi } from 'vitest';
import { safeFetch, SAFE_FETCH_ERROR_CODES, type DnsResolver, type HttpClient } from '../src/index';
import {
  cidrOverlapsDangerousRanges,
  isPrivateIP,
  validateAllowCidrsAck,
  SPECIAL_PURPOSE_CIDRS_V4,
  SPECIAL_PURPOSE_CIDRS_V6_IN_GLOBAL,
} from '../src/impl';
import { ALLOW_DANGEROUS_CIDRS_ACK } from '../src/ssrf';

const ACK = { ack_allow_dangerous_cidrs: ALLOW_DANGEROUS_CIDRS_ACK };

const PROTOCOL_ADDRESS_POLICY = readFileSync(
  join(__dirname, '../../../protocol/src/_internal/address-policy.ts'),
  'utf8'
);

const ADDRESS_POLICY_VECTORS = JSON.parse(
  readFileSync(join(__dirname, '../../../../tests/fixtures/address-policy/vectors.json'), 'utf8')
) as { blocked: Array<{ ip: string; note: string }>; allowed: Array<{ ip: string; note: string }> };

const IPV4_ENTRY = /\['(\d{1,3}(?:\.\d{1,3}){3})', (\d{1,2}), '[a-z_]+'\]/g;
const IPV6_ENTRY = /\[v6\('([0-9a-fA-F:]+)'\), (\d{1,3})\]/g;

/** Single-address CIDR for an address string (unparseable text stays unparseable). */
function hostCidr(ip: string): string {
  return `${ip}/${ipaddr.IPv4.isValid(ip) ? 32 : 128}`;
}

/** CIDRs listed in one array constant of the protocol address policy source. */
function protocolList(name: string, entry: RegExp): string[] {
  const start = PROTOCOL_ADDRESS_POLICY.indexOf(`const ${name}`);
  const end = PROTOCOL_ADDRESS_POLICY.indexOf('];', start);
  if (start === -1 || end === -1) {
    throw new Error(`${name} not found in the protocol address policy`);
  }
  return [...PROTOCOL_ADDRESS_POLICY.slice(start, end).matchAll(entry)].map(
    (m) => `${m[1]}/${m[2]}`
  );
}

/** Canonical CIDR text, so that formatting differences do not matter. */
function canonical(cidr: string): string {
  const [address, prefix] = ipaddr.parseCIDR(cidr);
  return `${address.toNormalizedString()}/${prefix}`;
}

/** Named special ranges of ipaddr.js, which isPrivateIP blocks by default. */
function ipaddrSpecialRanges(kind: 'IPv4' | 'IPv6'): Array<[string, string]> {
  const table = (ipaddr[kind].prototype as unknown as { SpecialRanges?: Record<string, unknown> })
    .SpecialRanges;
  if (!table) {
    throw new Error(`ipaddr.js ${kind} special ranges not found`);
  }
  const out: Array<[string, string]> = [];
  for (const [name, value] of Object.entries(table)) {
    const list = (Array.isArray((value as unknown[])[0]) ? value : [value]) as Array<
      [{ toString(): string }, number]
    >;
    for (const [address, prefix] of list) {
      out.push([name, `${address.toString()}/${prefix}`]);
    }
  }
  return out;
}

function createMockDnsResolver(ipv4: string[] = [], ipv6: string[] = []): DnsResolver {
  return {
    resolveAll: vi.fn().mockResolvedValue({ ipv4, ipv6 }),
  };
}

function createMockHttpClient(): HttpClient {
  const bytes = new TextEncoder().encode('{}');
  const response = {
    status: 200,
    headers: new Headers(),
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
  } as Response;
  return {
    fetch: vi.fn().mockResolvedValue({ response, close: vi.fn() }),
  };
}

describe('cidrOverlapsDangerousRanges: whole range of each entry', () => {
  it.each([
    ['8.0.0.0/5', '10.0.0.1'],
    ['160.0.0.0/3', '172.16.0.1'],
    ['128.0.0.0/1', '192.168.1.1'],
    ['11.0.0.0/7', '10.0.0.1'],
    ['2001:db9::/31', '2001:db8::1'],
    ['2003::/15', '2002::1'],
    ['3fff:1000::/19', '3fff::1'],
  ])('flags %s, which matches the blocked address %s', (cidr, blockedIp) => {
    expect(isPrivateIP(blockedIp)).toBe(true);
    expect(cidrOverlapsDangerousRanges(cidr)).toBe(true);
    expect(validateAllowCidrsAck({ allowCidrs: [cidr] }).valid).toBe(false);
    expect(isPrivateIP(blockedIp, { allowCidrs: [cidr] })).toBe(true);
    expect(isPrivateIP(blockedIp, { allowCidrs: [cidr], ...ACK })).toBe(false);
  });

  it.each([
    '8.8.8.0/24',
    '1.0.0.0/8',
    '11.0.0.0/8',
    '64.0.0.0/3',
    '100.0.0.0/10',
    '100.128.0.0/9',
    '172.32.0.0/11',
    '198.20.0.0/14',
    '223.0.0.0/8',
    '2001:200::/23',
    '2001:4860::/32',
    '2a00::/12',
    '3fff:1000::/20',
  ])('does not flag the public range %s', (cidr) => {
    expect(cidrOverlapsDangerousRanges(cidr)).toBe(false);
    expect(validateAllowCidrsAck({ allowCidrs: [cidr] })).toEqual({ valid: true });
  });

  it('flags the whole IPv4 space', () => {
    expect(cidrOverlapsDangerousRanges('0.0.0.0/0')).toBe(true);
    expect(cidrOverlapsDangerousRanges('64.0.0.0/0')).toBe(true);
  });

  it('flags an entry that does not parse', () => {
    for (const cidr of [
      '',
      'not-a-cidr',
      '10.0.0.0',
      '10.0.0.0/33',
      '2001:db8::/129',
      '8.8.8.8/',
    ]) {
      expect(cidrOverlapsDangerousRanges(cidr)).toBe(true);
    }
  });
});

describe('special-purpose list', () => {
  it('matches the IPv4 blocks of the shared address policy', () => {
    const fromProtocol = protocolList('IPV4_BLOCKS', IPV4_ENTRY).map(canonical).sort();
    expect(fromProtocol.length).toBeGreaterThan(0);
    expect(SPECIAL_PURPOSE_CIDRS_V4.map(canonical).sort()).toEqual(fromProtocol);
  });

  it('covers only addresses that isPrivateIP blocks by default', () => {
    for (const cidr of SPECIAL_PURPOSE_CIDRS_V4) {
      const [address, prefix] = ipaddr.parseCIDR(cidr);
      const first = ipaddr.IPv4.networkAddressFromCIDR(cidr).toString();
      const last = ipaddr.IPv4.broadcastAddressFromCIDR(cidr).toString();
      expect(address.kind()).toBe('ipv4');
      expect(prefix).toBeGreaterThan(0);
      expect(isPrivateIP(first), cidr).toBe(true);
      expect(isPrivateIP(last), cidr).toBe(true);
    }
  });

  it.each(ipaddrSpecialRanges('IPv4'))('flags the ipaddr.js %s range %s', (_name, cidr) => {
    expect(cidrOverlapsDangerousRanges(cidr)).toBe(true);
  });

  it('matches the IPv6 blocks inside 2000::/3 of the shared address policy', () => {
    const fromProtocol = protocolList('IPV6_BLOCKS_IN_GLOBAL', IPV6_ENTRY).map(canonical).sort();
    expect(fromProtocol.length).toBeGreaterThan(0);
    expect(SPECIAL_PURPOSE_CIDRS_V6_IN_GLOBAL.map(canonical).sort()).toEqual(fromProtocol);
  });

  it('keeps the IPv6 blocks inside 2000::/3 and blocked by isPrivateIP', () => {
    for (const cidr of SPECIAL_PURPOSE_CIDRS_V6_IN_GLOBAL) {
      const first = ipaddr.IPv6.networkAddressFromCIDR(cidr);
      const last = ipaddr.IPv6.broadcastAddressFromCIDR(cidr);
      for (const address of [first, last]) {
        expect(address.match(ipaddr.IPv6.parse('2000::'), 3), cidr).toBe(true);
        expect(isPrivateIP(address.toString()), cidr).toBe(true);
      }
    }
  });

  it.each(ipaddrSpecialRanges('IPv6'))('flags the ipaddr.js %s range %s', (_name, cidr) => {
    expect(cidrOverlapsDangerousRanges(cidr)).toBe(true);
  });

  it.each([
    ['2620:4f:8000::/48', '2620:4f:8000::1'],
    ['2620::/16', '2620:4f:8000::1'],
    ['2001:4::/32', '2001:4:112::1'],
  ])('flags %s, which matches the blocked address %s', (cidr, blockedIp) => {
    expect(isPrivateIP(blockedIp)).toBe(true);
    expect(cidrOverlapsDangerousRanges(cidr)).toBe(true);
    expect(isPrivateIP(blockedIp, { allowCidrs: [cidr] })).toBe(true);
    expect(isPrivateIP(blockedIp, { allowCidrs: [cidr], ...ACK })).toBe(false);
  });

  it.each(['2620:4f:8001::/48', '2620:4f:7fff::/48', '2620:0:2d0::/48'])(
    'does not flag the public range %s next to a special-purpose block',
    (cidr) => {
      expect(cidrOverlapsDangerousRanges(cidr)).toBe(false);
    }
  );
});

describe('shared address policy vectors', () => {
  it.each(ADDRESS_POLICY_VECTORS.blocked)('flags the host entry for $ip ($note)', ({ ip }) => {
    expect(cidrOverlapsDangerousRanges(hostCidr(ip))).toBe(true);
  });

  it.each(
    ADDRESS_POLICY_VECTORS.allowed.filter(
      ({ ip }) =>
        ipaddr.IPv4.isValid(ip) || ipaddr.IPv6.parse(ip).match(ipaddr.IPv6.parse('2000::'), 3)
    )
  )('does not flag the host entry for $ip ($note)', ({ ip }) => {
    expect(cidrOverlapsDangerousRanges(hostCidr(ip))).toBe(false);
  });

  it.each(
    ADDRESS_POLICY_VECTORS.allowed.filter(
      ({ ip }) =>
        !ipaddr.IPv4.isValid(ip) && !ipaddr.IPv6.parse(ip).match(ipaddr.IPv6.parse('2000::'), 3)
    )
  )('flags the IPv6 host entry for $ip ($note), which is outside 2000::/3', ({ ip }) => {
    expect(cidrOverlapsDangerousRanges(hostCidr(ip))).toBe(true);
  });
});

describe('safeFetch: IPv4 entry that reaches a blocked range', () => {
  it('fails with E_SSRF_ALLOWCIDRS_ACK_REQUIRED without the acknowledgement', async () => {
    const httpClient = createMockHttpClient();
    const result = await safeFetch('https://example.com/api', {
      _dnsResolver: createMockDnsResolver(['10.0.0.1']),
      _httpClient: httpClient,
      ssrfPolicy: { allowCidrs: ['8.0.0.0/5'] },
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe(SAFE_FETCH_ERROR_CODES.E_SSRF_ALLOWCIDRS_ACK_REQUIRED);
    }
    expect(httpClient.fetch).not.toHaveBeenCalled();
  });

  it('connects through a public IPv4 entry without the acknowledgement', async () => {
    const result = await safeFetch('https://example.com/api', {
      _dnsResolver: createMockDnsResolver(['8.8.8.8']),
      _httpClient: createMockHttpClient(),
      ssrfPolicy: { allowCidrs: ['8.8.8.0/24'] },
    });

    expect(result.ok).toBe(true);
  });
});
