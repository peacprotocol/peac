/**
 * Issuance of the optional `actor` and `representation` claims (WIRE-0.2 sections 3.3 and 3.4).
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateKeypairFromSeed } from '@peac/crypto/testkit';
import { Wire02ClaimsSchema } from '@peac/schema';
import { defaultCodec } from '../src/_internal/record-core/codec/jws-jwt.js';
import {
  issue,
  issueWire02,
  IssueError,
  verifyLocal,
  type IssueWire02Options,
} from '../src/index.js';

const SEED = new Uint8Array(32).map((_, i) => (i * 7 + 3) & 0xff);
const { privateKey, publicKey } = await generateKeypairFromSeed(SEED);

const BASE: IssueWire02Options = {
  iss: 'https://issuer.example',
  kind: 'evidence',
  type: 'org.example/regression',
  privateKey,
  kid: 'k-1',
  jti: '01940000-0000-7000-8000-0000000000aa',
};

const ACTOR = {
  id: 'agent:crawler-prod-001',
  proof_type: 'spiffe' as const,
  proof_ref: 'spiffe://crawler.example/prod/001',
  origin: 'https://crawler.example',
  intent_hash: `sha256:${'0a'.repeat(32)}`,
};

const REPRESENTATION = {
  content_hash: `sha256:${'0b'.repeat(32)}`,
  content_type: 'application/json; charset=utf-8',
  content_length: 1024,
};

function payloadText(jws: string): string {
  return Buffer.from(jws.split('.')[1], 'base64url').toString('utf8');
}

function payloadOf(jws: string): Record<string, unknown> {
  return JSON.parse(payloadText(jws)) as Record<string, unknown>;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('issue(): actor and representation claims', () => {
  it.each([
    ['actor', ACTOR],
    ['actor', { id: 'agent:1', proof_type: 'did', origin: 'https://a.example:8443' }],
    ['representation', REPRESENTATION],
    ['representation', {}],
  ])('signs a supplied %s unchanged and verifyLocal() returns it (%j)', async (claim, value) => {
    const { jws } = await issue({ ...BASE, [claim]: value });
    expect(payloadOf(jws)[claim]).toEqual(value);

    const result = await verifyLocal(jws, publicKey, { issuer: BASE.iss });
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect((result.claims as Record<string, unknown>)[claim]).toEqual(value);
    }
  });

  it('carries both claims through issueWire02() on a challenge record', async () => {
    const { jws } = await issueWire02({
      ...BASE,
      kind: 'challenge',
      actor: ACTOR,
      representation: REPRESENTATION,
    });
    expect(payloadOf(jws)).toMatchObject({ actor: ACTOR, representation: REPRESENTATION });
    expect((await verifyLocal(jws, publicKey)).valid).toBe(true);
  });

  const { origin: _origin, ...ACTOR_WITHOUT_ORIGIN } = ACTOR;
  const MALFORMED: ReadonlyArray<[string, Record<string, unknown>]> = [
    ['actor without origin', { actor: ACTOR_WITHOUT_ORIGIN }],
    ['actor with an unknown member', { actor: { ...ACTOR, role: 'admin' } }],
    ['actor proof type outside the vocabulary', { actor: { ...ACTOR, proof_type: 'password' } }],
    ['actor origin with a path', { actor: { ...ACTOR, origin: 'https://crawler.example/v1' } }],
    ['actor null', { actor: null }],
    [
      'representation content hash that is not sha256',
      { representation: { content_hash: `hmac-sha256:${'0b'.repeat(32)}` } },
    ],
    ['representation with an unknown member', { representation: { ...REPRESENTATION, etag: 'x' } }],
    ['representation with a negative length', { representation: { content_length: -1 } }],
    ['representation null', { representation: null }],
  ];

  describe.each([
    ['default', {}],
    ['rollback', { _internal: { legacyPath: true } }],
  ])('%s validation path', (_path, flag) => {
    it.each(MALFORMED)('refuses %s before signing', async (_name, claim) => {
      const encode = vi.spyOn(defaultCodec, 'encode');
      const error = await issue({
        ...BASE,
        ...flag,
        ...claim,
      } as unknown as IssueWire02Options).then(
        () => undefined,
        (err: unknown) => err
      );
      expect(error).toBeInstanceOf(IssueError);
      expect((error as IssueError).peacError.code).toBe('E_INVALID_FORMAT');
      expect(encode).not.toHaveBeenCalled();
    });
  });

  it('issues and verifies the conformance fixtures that carry the claims', async () => {
    const fixtures = JSON.parse(
      readFileSync(
        join(__dirname, '../../../specs/conformance/fixtures/wire-02/valid.json'),
        'utf8'
      )
    ) as { fixtures: { name: string; input: { claims: Record<string, unknown> } }[] };

    for (const name of ['evidence-with-actor', 'evidence-with-representation']) {
      const fixture = fixtures.fixtures.find((f) => f.name === name);
      expect(fixture, name).toBeDefined();
      const { peac_version: _version, iat, ...claims } = fixture!.input.claims;

      vi.useFakeTimers({ toFake: ['Date'], now: (iat as number) * 1000 });
      const { jws } = await issue({
        ...claims,
        privateKey,
        kid: BASE.kid,
      } as unknown as IssueWire02Options);
      expect(payloadOf(jws), name).toEqual(fixture!.input.claims);

      const result = await verifyLocal(jws, publicKey, { issuer: claims.iss as string });
      expect(result.valid, name).toBe(true);
    }
  });
});

describe('issue(): claim coverage', () => {
  // One value for every claim that is not set by the issuer itself. A claim added to the
  // schema fails this test until issue() accepts it and a value is listed here.
  const OPTIONS: IssueWire02Options = {
    ...BASE,
    sub: 'agent:42',
    pillars: ['access'],
    actor: ACTOR,
    policy: { digest: `sha256:${'ab'.repeat(32)}` },
    representation: REPRESENTATION,
    occurred_at: '2025-12-31T23:59:59Z',
    purpose_declared: 'test',
    extensions: { 'com.example/x': { n: 1 } },
  };

  it('emits every top-level claim the schema defines', async () => {
    const { jws } = await issue(OPTIONS);
    expect(Object.keys(payloadOf(jws)).sort()).toEqual(
      Object.keys(Wire02ClaimsSchema.shape).sort()
    );
  });
});

describe('issue(): signed payload without the two claims', () => {
  // Payloads produced by @peac/protocol 0.16.5 for the same options and clock.
  const HEAD =
    '{"peac_version":"0.2","kind":"evidence","type":"org.example/regression",' +
    '"iss":"https://issuer.example","iat":1767225600,' +
    '"jti":"01940000-0000-7000-8000-0000000000aa"';

  it.each([
    ['required options only', {}, `${HEAD}}`],
    ['claims set to undefined', { actor: undefined, representation: undefined }, `${HEAD}}`],
    [
      'every other option',
      {
        sub: 's',
        pillars: ['commerce'],
        occurred_at: '2025-12-31T23:59:59Z',
        purpose_declared: 'p',
        policy: { version: '3', digest: `sha256:${'ab'.repeat(32)}` },
        extensions: { 'com.example/x': { z: 1, a: [true, null, 1.5] } },
      },
      `${HEAD},"sub":"s","pillars":["commerce"],"occurred_at":"2025-12-31T23:59:59Z",` +
        `"purpose_declared":"p","policy":{"version":"3","digest":"sha256:${'ab'.repeat(32)}"},` +
        '"extensions":{"com.example/x":{"z":1,"a":[true,null,1.5]}}}',
    ],
  ])('is unchanged for %s', async (_name, options, expected) => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1767225600123 });
    const { jws } = await issue({ ...BASE, ...options } as IssueWire02Options);
    expect(payloadText(jws)).toBe(expected);
  });
});
