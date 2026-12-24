/**
 * Verification of a current-format record with the keys its issuer publishes
 * (peac-issuer.json -> jwks_uri -> JWKS).
 */

import { decode } from '@peac/crypto';
import { jwkToPublicKeyBytes, resolveJWKS, verifyLocal } from '@peac/protocol';
import { parseReceiptClaims, validateKernelConstraints } from '@peac/schema';

export type IssuerVerifyResult = { ok: true } | { ok: false; reason: string; details: string };

/**
 * Resolve the issuer's keys, select the key named by `kid`, and verify the
 * record with it. Claims over the kernel limits or outside the format are
 * refused before any request.
 */
export async function verifyWithIssuerKeys(
  jws: string,
  resolveKeys: (issuer: string) => ReturnType<typeof resolveJWKS> = resolveJWKS
): Promise<IssuerVerifyResult> {
  const { header, payload } = decode(jws);
  const constraints = validateKernelConstraints(payload);
  if (!constraints.valid) {
    const { constraint, actual, limit } = constraints.violations[0];
    return {
      ok: false,
      reason: 'E_CONSTRAINT_VIOLATION',
      details: `Kernel constraint violated: ${constraint} (actual: ${actual}, limit: ${limit})`,
    };
  }
  const parsed = parseReceiptClaims(payload);
  if (!parsed.ok) {
    return { ok: false, reason: 'E_INVALID_FORMAT', details: parsed.error.message };
  }

  const resolved = await resolveKeys(parsed.claims.iss);
  if (!resolved.ok) {
    return { ok: false, reason: resolved.code, details: resolved.message };
  }

  const { kid } = header;
  const revoked = resolved.revokedKeys?.find((key) => key.kid === kid);
  if (revoked) {
    return {
      ok: false,
      reason: 'key_revoked',
      details: `Key kid=${kid} was revoked at ${revoked.revoked_at}`,
    };
  }
  const jwk = resolved.jwks.keys.find((key) => key.kid === kid);
  if (!jwk) {
    return { ok: false, reason: 'unknown_key', details: `No key found with kid=${kid}` };
  }

  const result = await verifyLocal(jws, jwkToPublicKeyBytes(jwk));
  return result.valid ? { ok: true } : { ok: false, reason: result.code, details: result.message };
}
