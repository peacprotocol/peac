// JWKS key entry checks.
//
// The vector tables are copied from the "resolveJWKS (key entry validation)"
// tests in packages/protocol/tests/jwks-resolver.test.ts, which cover
// jwkEntryProblem() in packages/protocol/src/jwks-resolver.ts. This package
// copies that rule (src/key-entry.ts); keep the tables in step with the
// protocol tests. The last test checks that the copied rule still matches the
// protocol source.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { vi, describe, it, expect, beforeEach } from 'vitest';

import {
  mockSafeFetchJson,
  mockSafeFetchJWKS,
  mockSafeFetchRaw,
  enqueue,
  resetMock,
} from './_helpers/mock-net-node.js';

vi.mock('@peac/net-node', async () => {
  const actual = await vi.importActual<typeof import('@peac/net-node')>('@peac/net-node');
  return {
    ...actual,
    safeFetchJson: mockSafeFetchJson,
    safeFetchJWKS: mockSafeFetchJWKS,
    safeFetchRaw: mockSafeFetchRaw,
  };
});

import { IssuerJwksResolver, validateJwksShape } from '../src/jwks-resolver.js';
import { jwkEntryProblem } from '../src/key-entry.js';

const here = dirname(fileURLToPath(import.meta.url));

const VALID_X = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const SECRET_D = 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCA';
const VALID_KEY = { kty: 'OKP', crv: 'Ed25519', x: VALID_X, kid: 'valid-key' };

const INVALID_ENTRIES: Array<[string, unknown]> = [
  ['null entry', null],
  ['string entry', 'key'],
  ['array entry', [VALID_KEY]],
  ['wrong kty', { ...VALID_KEY, kty: 'EC' }],
  ['lowercase kty', { ...VALID_KEY, kty: 'okp' }],
  ['array kty', { ...VALID_KEY, kty: ['OKP'] }],
  ['missing kty', { crv: 'Ed25519', x: VALID_X, kid: 'k' }],
  ['wrong crv', { ...VALID_KEY, crv: 'X25519' }],
  ['lowercase crv', { ...VALID_KEY, crv: 'ed25519' }],
  ['array crv', { ...VALID_KEY, crv: ['Ed25519'] }],
  ['missing x', { kty: 'OKP', crv: 'Ed25519', kid: 'k' }],
  ['non-string x', { ...VALID_KEY, x: 12345 }],
  ['array x', { ...VALID_KEY, x: [VALID_X] }],
  ['x with trailing newline', { ...VALID_KEY, x: `${VALID_X}\n` }],
  ['x with leading space', { ...VALID_KEY, x: ` ${VALID_X.slice(1)}` }],
  ['x with full-width character', { ...VALID_KEY, x: `${VALID_X.slice(1)}Ａ` }],
  ['short x', { ...VALID_KEY, x: VALID_X.slice(1) }],
  ['long x', { ...VALID_KEY, x: `${VALID_X}A` }],
  ['padded x', { ...VALID_KEY, x: `${VALID_X}=` }],
  ['x with standard base64 characters', { ...VALID_KEY, x: `+/${VALID_X.slice(2)}` }],
  ['x with non-zero trailing bits', { ...VALID_KEY, x: `${VALID_X.slice(0, 42)}B` }],
  ['private key member d', { ...VALID_KEY, d: VALID_X }],
  ['null private key member d', { ...VALID_KEY, d: null }],
  ['empty private key member d', { ...VALID_KEY, d: '' }],
  ['false private key member d', { ...VALID_KEY, d: false }],
  ['use other than sig', { ...VALID_KEY, use: 'enc' }],
  ['non-string use', { ...VALID_KEY, use: 1 }],
  ['uppercase use', { ...VALID_KEY, use: 'SIG' }],
  ['null use', { ...VALID_KEY, use: null }],
  ['array use', { ...VALID_KEY, use: ['sig'] }],
  ['unsupported alg', { ...VALID_KEY, alg: 'RS256' }],
  ['non-string alg', { ...VALID_KEY, alg: null }],
  ['lowercase alg', { ...VALID_KEY, alg: 'eddsa' }],
  ['array alg', { ...VALID_KEY, alg: ['EdDSA'] }],
  ['array kid', { ...VALID_KEY, kid: ['k'] }],
  ['object kid', { ...VALID_KEY, kid: { a: 1 } }],
  ['number kid', { ...VALID_KEY, kid: 7 }],
];

const VALID_ENTRIES: Array<[string, Record<string, unknown>]> = [
  ['use sig', { ...VALID_KEY, use: 'sig' }],
  ['alg EdDSA', { ...VALID_KEY, alg: 'EdDSA' }],
  ['alg Ed25519', { ...VALID_KEY, alg: 'Ed25519' }],
  ['x ending in a zero-bit character', { ...VALID_KEY, x: `${VALID_X.slice(0, 42)}w` }],
];

beforeEach(() => {
  resetMock();
  mockSafeFetchJWKS.mockClear();
});

describe('jwkEntryProblem', () => {
  it.each(INVALID_ENTRIES)('reports a problem for an invalid entry (%s)', (_label, entry) => {
    expect(typeof jwkEntryProblem(entry)).toBe('string');
  });

  it.each(VALID_ENTRIES)('accepts a valid entry (%s)', (_label, entry) => {
    expect(jwkEntryProblem(entry)).toBeNull();
  });

  it('accepts an entry with only the required members', () => {
    expect(jwkEntryProblem(VALID_KEY)).toBeNull();
    expect(jwkEntryProblem({ kty: 'OKP', crv: 'Ed25519', x: VALID_X })).toBeNull();
  });
});

describe('validateJwksShape: per-entry skip', () => {
  it.each(INVALID_ENTRIES)(
    'skips an invalid entry (%s) and keeps the valid key in the same set',
    (_label, entry) => {
      expect(validateJwksShape({ keys: [entry, VALID_KEY] })).toEqual({ keys: [VALID_KEY] });
    }
  );

  it.each(VALID_ENTRIES)('keeps a valid entry (%s)', (_label, entry) => {
    expect(validateJwksShape({ keys: [entry] })).toEqual({ keys: [entry] });
  });

  it('rejects a set whose every entry fails the check, and accepts an empty set', () => {
    expect(validateJwksShape({ keys: [{ ...VALID_KEY, x: `${VALID_X}=` }, null] })).toBeNull();
    expect(validateJwksShape({ keys: [] })).toEqual({ keys: [] });
  });

  it('still counts skipped entries against the key limit', () => {
    const keys = [...Array.from({ length: 20 }, () => null), VALID_KEY];
    expect(validateJwksShape({ keys })).toBeNull();
  });
});

describe('IssuerJwksResolver: per-entry skip', () => {
  function serve(keys: unknown[]) {
    enqueue('safeFetchJWKS', {
      ok: true,
      status: 200,
      contentType: 'application/json',
      body: { keys },
    });
  }

  it('resolves the valid key when an invalid entry with the same kid comes first', async () => {
    serve([{ ...VALID_KEY, x: `${VALID_X}=` }, null, VALID_KEY]);
    const resolver = new IssuerJwksResolver();

    const result = await resolver.resolve(
      'https://issuer.example.com',
      'https://issuer.example.com/jwks',
      'valid-key'
    );

    expect(result).toEqual({ ok: true, jwk: VALID_KEY });
    expect(resolver.cacheSize).toBe(1);
  });

  it('does not resolve or cache a skipped entry', async () => {
    serve([
      { ...VALID_KEY, kid: 'k1', d: SECRET_D },
      { ...VALID_KEY, kid: 'k2' },
    ]);
    const resolver = new IssuerJwksResolver();

    const result = await resolver.resolve(
      'https://issuer.example.com',
      'https://issuer.example.com/jwks',
      'k1'
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('jwks_kid_not_found');
    expect(resolver.cacheSize).toBe(0);
  });
});

describe('copied rule', () => {
  /** Source text of one declaration, whitespace collapsed. */
  function declaration(source: string, start: string, end: string): string {
    const from = source.indexOf(start);
    const to = source.indexOf(end, from);
    if (from === -1 || to === -1) throw new Error(`declaration not found: ${start}`);
    return source
      .slice(from, to + end.length)
      .replace(/\s+/g, ' ')
      .trim();
  }

  it('matches jwkEntryProblem() in the protocol source', () => {
    const protocol = readFileSync(join(here, '../../protocol/src/jwks-resolver.ts'), 'utf8');
    const copy = readFileSync(join(here, '../src/key-entry.ts'), 'utf8').replace(
      'export function jwkEntryProblem',
      'function jwkEntryProblem'
    );
    for (const [start, end] of [
      ['const CANONICAL_ED25519_X =', ';\n'],
      ['function isPlainObject(', '\n}\n'],
      ['function jwkEntryProblem(', '\n}\n'],
    ]) {
      expect(declaration(copy, start, end)).toBe(declaration(protocol, start, end));
    }
  });
});
