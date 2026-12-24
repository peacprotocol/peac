/**
 * Verification of a current-format record with the keys its issuer publishes.
 * Key discovery is replaced by a fixed result; nothing is fetched.
 */

import { beforeAll, describe, expect, it, vi } from 'vitest';
import { base64urlEncode, generateKeypair, sign, signWire02 } from '@peac/crypto';
import { issue, type JWKSResolveResult } from '@peac/protocol';
import { verifyWithIssuerKeys } from '../src/lib/issuer-verify.js';

const ISSUER = 'https://issuer.example';

let privateKey: Uint8Array;
let jws: string;
let keys: { kty: string; crv: string; x: string; kid: string }[];

beforeAll(async () => {
  const pair = await generateKeypair();
  privateKey = pair.privateKey;
  keys = [{ kty: 'OKP', crv: 'Ed25519', x: base64urlEncode(pair.publicKey), kid: 'k-1' }];
  ({ jws } = await issue({
    iss: ISSUER,
    kind: 'evidence',
    type: 'org.example/x',
    privateKey,
    kid: 'k-1',
  }));
});

function resolver(result: Partial<JWKSResolveResult> = {}) {
  return vi.fn(async () => ({ ok: true, jwks: { keys }, ...result }) as JWKSResolveResult);
}

describe('verifyWithIssuerKeys()', () => {
  it('passes for a record signed with a published key', async () => {
    const resolve = resolver();
    expect(await verifyWithIssuerKeys(jws, resolve)).toEqual({ ok: true });
    expect(resolve).toHaveBeenCalledWith(ISSUER);
  });

  it('fails when the signature does not match the published key', async () => {
    const other = await generateKeypair();
    const jwks = { keys: [{ ...keys[0], x: base64urlEncode(other.publicKey) }] };
    expect(await verifyWithIssuerKeys(jws, resolver({ jwks }))).toMatchObject({
      ok: false,
      reason: 'E_INVALID_SIGNATURE',
    });
  });

  it('fails when the issuer does not publish the key', async () => {
    const jwks = { keys: [{ ...keys[0], kid: 'k-2' }] };
    expect(await verifyWithIssuerKeys(jws, resolver({ jwks }))).toMatchObject({
      ok: false,
      reason: 'unknown_key',
    });
  });

  it('fails when the issuer lists the key as revoked', async () => {
    const revokedKeys = [{ kid: 'k-1', revoked_at: '2026-01-01T00:00:00Z' }];
    expect(await verifyWithIssuerKeys(jws, resolver({ revokedKeys }))).toMatchObject({
      ok: false,
      reason: 'key_revoked',
    });
  });

  it('reports a failed key discovery', async () => {
    const failed = { ok: false, code: 'E_VERIFY_JWKS_INVALID', message: 'no keys' } as const;
    expect(await verifyWithIssuerKeys(jws, resolver(failed))).toEqual({
      ok: false,
      reason: 'E_VERIFY_JWKS_INVALID',
      details: 'no keys',
    });
  });

  it('fails for a record dated in the future', async () => {
    const claims = {
      peac_version: '0.2',
      kind: 'evidence',
      type: 'org.example/x',
      iss: ISSUER,
      iat: Math.floor(Date.now() / 1000) + 3600,
      jti: 'j-1',
    };
    expect(
      await verifyWithIssuerKeys(await signWire02(claims, privateKey, 'k-1'), resolver())
    ).toMatchObject({ ok: false, reason: 'E_NOT_YET_VALID' });
  });

  it.each([
    ['a payload that is not an object', null],
    ['a missing issuer', { peac_version: '0.2', kind: 'evidence', type: 'org.example/x' }],
  ])('refuses %s without looking up any key', async (_name, payload) => {
    const resolve = resolver();
    const token = `${jws.split('.')[0]}.${base64urlEncode(
      new TextEncoder().encode(JSON.stringify(payload))
    )}.${jws.split('.')[2]}`;
    expect(await verifyWithIssuerKeys(token, resolve)).toMatchObject({ ok: false });
    expect(resolve).not.toHaveBeenCalled();
  });

  it('refuses a record over the nesting limit without looking up any key', async () => {
    const resolve = resolver();
    let value: unknown = 1;
    for (let i = 0; i < 60; i++) value = { value };
    const claims = {
      peac_version: '0.2',
      kind: 'evidence',
      type: 'org.example/x',
      iss: ISSUER,
      iat: Math.floor(Date.now() / 1000),
      jti: 'j-1',
      extensions: { 'org.example/x': value },
    };
    expect(
      await verifyWithIssuerKeys(await signWire02(claims, privateKey, 'k-1'), resolve)
    ).toMatchObject({ ok: false, reason: 'E_CONSTRAINT_VIOLATION' });
    expect(resolve).not.toHaveBeenCalled();
  });

  it('refuses a legacy receipt', async () => {
    const legacy = await sign({ iss: ISSUER, iat: 1, rid: 'r' }, privateKey, 'k-1');
    expect(await verifyWithIssuerKeys(legacy, resolver())).toMatchObject({ ok: false });
  });
});
