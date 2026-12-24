/**
 * Address policy vectors, shared with @peac/protocol and @peac/net-node so
 * every key-fetch path applies the same policy.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { classifyAddress, hostIpLiteral } from '../src/address-policy.js';

interface Vector {
  ip: string;
  note: string;
}

const vectors = JSON.parse(
  readFileSync(join(__dirname, '../../../tests/fixtures/address-policy/vectors.json'), 'utf8')
) as { blocked: Vector[]; allowed: Vector[] };

describe('classifyAddress vectors', () => {
  it('has vectors to check', () => {
    expect(vectors.blocked.length).toBeGreaterThan(0);
    expect(vectors.allowed.length).toBeGreaterThan(0);
  });

  it.each(vectors.blocked)('blocks $ip ($note)', ({ ip }) => {
    expect(classifyAddress(ip).allowed).toBe(false);
  });

  it.each(vectors.allowed)('allows $ip ($note)', ({ ip }) => {
    expect(classifyAddress(ip).allowed).toBe(true);
  });

  it('refuses input that is not an address', () => {
    expect(classifyAddress('metadata.google.internal')).toEqual({
      allowed: false,
      reason: 'private_ip',
    });
    expect(classifyAddress('')).toEqual({ allowed: false, reason: 'private_ip' });
  });

  it('gives the loopback and link-local reasons', () => {
    expect(classifyAddress('127.0.0.1')).toEqual({ allowed: false, reason: 'loopback' });
    expect(classifyAddress('::1')).toEqual({ allowed: false, reason: 'loopback' });
    expect(classifyAddress('169.254.169.254')).toEqual({ allowed: false, reason: 'link_local' });
    expect(classifyAddress('fe80::1')).toEqual({ allowed: false, reason: 'link_local' });
  });
});

describe('hostIpLiteral', () => {
  it('returns IP literals without brackets and null for names', () => {
    expect(hostIpLiteral('[fd00::1]')).toBe('fd00::1');
    expect(hostIpLiteral('10.0.0.5')).toBe('10.0.0.5');
    expect(hostIpLiteral('issuer.example')).toBeNull();
  });
});
