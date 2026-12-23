/**
 * Key entry check for Ed25519 public verification keys.
 *
 * Same rule as jwkEntryProblem() in @peac/protocol
 * (packages/protocol/src/jwks-resolver.ts). The rule is copied rather than
 * imported so this package does not depend on @peac/protocol and stays usable
 * in edge bundles. Keep the two copies in step.
 */

/** Unpadded base64url of exactly 32 bytes with zero trailing bits (canonical form). */
const CANONICAL_ED25519_X = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Check one key entry against the Ed25519 public verification key profile.
 * Returns a short description of the first problem, or null if the entry is usable.
 */
export function jwkEntryProblem(entry: unknown): string | null {
  if (!isPlainObject(entry)) return 'not an object';
  if (entry.kty !== 'OKP') return 'kty must be OKP';
  if (entry.crv !== 'Ed25519') return 'crv must be Ed25519';
  if (typeof entry.x !== 'string' || !CANONICAL_ED25519_X.test(entry.x)) {
    return 'x must be a canonical base64url 32-byte value';
  }
  if (Object.prototype.hasOwnProperty.call(entry, 'd')) return 'private key member d present';
  if (entry.kid !== undefined && typeof entry.kid !== 'string') return 'kid must be a string';
  if (entry.use !== undefined && entry.use !== 'sig') return 'use must be sig';
  if (entry.alg !== undefined && entry.alg !== 'EdDSA' && entry.alg !== 'Ed25519') {
    return 'alg must be EdDSA or Ed25519';
  }
  return null;
}
