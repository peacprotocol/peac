/**
 * Shared JWKS Resolver
 *
 * Centralizes JWKS resolution for both verify.ts and verifier-core.ts:
 * 1. Fetch peac-issuer.json from issuer origin (SSRF-safe; a non-2xx status fails)
 * 2. Validate issuer config (schema, issuer match)
 * 3. Validate jwks_uri is HTTPS (protocol-level enforcement)
 * 4. Fetch JWKS from jwks_uri (SSRF-safe, 64KB cap; a non-2xx status fails)
 * 5. Validate JWKS shape; skip entries that are not Ed25519 public verification keys
 *
 * No fallback paths: peac-issuer.json with jwks_uri is the only
 * supported key discovery mechanism.
 *
 * @packageDocumentation
 */

import { VERIFIER_LIMITS } from '@peac/kernel';
import { PEAC_ISSUER_CONFIG_MAX_BYTES } from '@peac/schema';
import { parseIssuerConfig } from './discovery.js';
import type { SSRFFetchError } from './ssrf-safe-fetch.js';
import { fetchJWKSSafe, ssrfSafeFetch } from './ssrf-safe-fetch.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * JWK structure for Ed25519 keys
 */
export interface JWK {
  kty: string;
  crv: string;
  x: string;
  kid: string;
}

/**
 * JWKS document
 */
export interface JWKS {
  keys: JWK[];
}

/**
 * Revoked key entry from issuer configuration
 */
export interface RevokedKeyInfo {
  kid: string;
  revoked_at: string;
  reason?: string;
}

/**
 * Successful JWKS resolution
 */
export interface JWKSResolveSuccess {
  ok: true;
  jwks: JWKS;
  fromCache: boolean;
  /** Raw JWKS bytes for digest computation (only present when not from cache) */
  rawBytes?: Uint8Array;
  /** Revoked keys from issuer configuration (v0.11.3+) */
  revokedKeys?: RevokedKeyInfo[];
}

/**
 * JWKS resolution error
 */
export interface JWKSResolveError {
  ok: false;
  /** Kernel error code */
  code: string;
  /** Human-readable message */
  message: string;
  /** Original SSRF reason (preserved for diagnostic fidelity) */
  reason?: SSRFFetchError['reason'];
  /** Blocked URL (if applicable) */
  blockedUrl?: string;
}

export type JWKSResolveResult = JWKSResolveSuccess | JWKSResolveError;

/**
 * Options for JWKS resolution
 */
export interface ResolveJWKSOptions {
  /** Cache TTL in milliseconds (default: 300000 = 5 minutes) */
  cacheTtlMs?: number;
  /** Maximum cache entries before LRU eviction (default: 1000) */
  maxCacheEntries?: number;
  /** Bypass cache entirely (default: false) */
  noCache?: boolean;
}

// ---------------------------------------------------------------------------
// Cache (LRU via Map insertion order)
// ---------------------------------------------------------------------------

interface JWKSCacheEntry {
  jwks: JWKS;
  expiresAt: number;
  revokedKeys?: RevokedKeyInfo[];
}

const HARD_CACHE_TTL_MS_BUILTIN = 5 * 60 * 1000;
const HARD_MAX_CACHE_ENTRIES_BUILTIN = 1000;

/**
 * Read a positive integer from an environment variable. Returns the
 * fallback when the variable is unset, empty, or not a positive
 * integer. Defensive against operator typos: a malformed value never
 * silently uncaches the resolver. Pure function; the env source is
 * a parameter so tests do not have to mutate process.env.
 *
 * Accepts canonical decimal positive integers only (e.g. `300000`).
 * Rejects scientific notation (`1e3`), floats, zero, negatives, and
 * any non-decimal string. Malformed values fall back to the built-in
 * default so operator typos never silently disable the cache.
 */
export function __parseEnvPositiveInt(
  name: string,
  fallback: number,
  env: Record<string, string | undefined> = typeof process !== 'undefined'
    ? (process.env as Record<string, string | undefined>)
    : {}
): number {
  const raw = env[name];
  if (!raw) return fallback;
  if (!/^[1-9][0-9]*$/.test(raw)) return fallback;
  const parsed = parseInt(raw, 10);
  return parsed > 0 ? parsed : fallback;
}

const DEFAULT_CACHE_TTL_MS = __parseEnvPositiveInt(
  'PEAC_JWKS_CACHE_TTL_MS',
  HARD_CACHE_TTL_MS_BUILTIN
);
const DEFAULT_MAX_CACHE_ENTRIES = __parseEnvPositiveInt(
  'PEAC_JWKS_CACHE_MAX_ENTRIES',
  HARD_MAX_CACHE_ENTRIES_BUILTIN
);

/** Exposes the module-load defaults for testing without mutating process.env. */
export function __getJwksCacheDefaults(): { ttlMs: number; maxEntries: number } {
  return { ttlMs: DEFAULT_CACHE_TTL_MS, maxEntries: DEFAULT_MAX_CACHE_ENTRIES };
}
const jwksCache = new Map<string, JWKSCacheEntry>();

// ---------------------------------------------------------------------------
// Kid-to-Thumbprint Tracking (kid reuse detection)
// ---------------------------------------------------------------------------

interface KidThumbprintEntry {
  /** Base64url-encoded x coordinate (canonical key material identifier) */
  thumbprint: string;
  /** Timestamp when first observed */
  firstSeen: number;
}

/**
 * Retention window for kid-to-thumbprint mappings.
 * Matches the normative overlap period (30 days).
 */
const KID_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Maximum number of kid-to-thumbprint entries to prevent unbounded memory growth.
 * Evicts oldest entries (by firstSeen) when exceeded.
 */
const MAX_KID_THUMBPRINT_ENTRIES = 10_000;

const kidThumbprints = new Map<string, KidThumbprintEntry>();

/**
 * Prune expired entries from the kid-to-thumbprint map.
 * Runs during checkKidReuse to bound memory growth.
 */
function pruneExpiredKidEntries(now: number): void {
  for (const [key, entry] of kidThumbprints) {
    if (now - entry.firstSeen >= KID_RETENTION_MS) {
      kidThumbprints.delete(key);
    }
  }
}

/**
 * Evict oldest entries when the map exceeds the maximum size.
 * Uses firstSeen as the eviction criterion (oldest first).
 */
function evictOldestKidEntries(): void {
  if (kidThumbprints.size <= MAX_KID_THUMBPRINT_ENTRIES) return;

  // Collect entries sorted by firstSeen (oldest first)
  const entries = Array.from(kidThumbprints.entries()).sort(
    (a, b) => a[1].firstSeen - b[1].firstSeen
  );

  // Remove oldest entries until within limit
  const toRemove = kidThumbprints.size - MAX_KID_THUMBPRINT_ENTRIES;
  for (let i = 0; i < toRemove; i++) {
    kidThumbprints.delete(entries[i][0]);
  }
}

/**
 * Check for kid reuse: same (iss, kid) mapping to different key material.
 * Returns error code string if reuse detected, null otherwise.
 *
 * Also prunes expired entries and enforces max size to prevent
 * unbounded memory growth in long-running processes.
 *
 * Stateful resolvers MUST reject (tiered enforcement).
 */
function checkKidReuse(issuer: string, jwks: JWKS, now: number): string | null {
  // Prune expired entries first (bounded memory)
  pruneExpiredKidEntries(now);

  for (const key of jwks.keys) {
    if (!key.kid || !key.x) continue;
    const mapKey = `${issuer}|${key.kid}`;
    const existing = kidThumbprints.get(mapKey);

    if (existing) {
      // Check if within retention window
      if (now - existing.firstSeen < KID_RETENTION_MS) {
        if (existing.thumbprint !== key.x) {
          return `Kid reuse detected: kid=${key.kid} for issuer ${issuer} maps to different key material`;
        }
      } else {
        // Expired: update with new mapping
        kidThumbprints.set(mapKey, { thumbprint: key.x, firstSeen: now });
      }
    } else {
      // First time seeing this (iss, kid): record it
      kidThumbprints.set(mapKey, { thumbprint: key.x, firstSeen: now });
    }
  }

  // Enforce max size after insertions
  evictOldestKidEntries();

  return null;
}

/**
 * Clear kid-to-thumbprint tracking (for testing)
 * @internal
 */
export function clearKidThumbprints(): void {
  kidThumbprints.clear();
}

/**
 * Get kid-to-thumbprint map size (for testing bounded growth)
 * @internal
 */
export function getKidThumbprintSize(): number {
  return kidThumbprints.size;
}

/**
 * LRU cache get: promotes entry to most-recently-used position.
 * Returns undefined if expired or missing.
 */
function cacheGet(key: string, now: number): JWKSCacheEntry | undefined {
  const entry = jwksCache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    jwksCache.delete(key);
    return undefined;
  }
  // LRU promote: delete and re-insert to move to end (most recent)
  jwksCache.delete(key);
  jwksCache.set(key, entry);
  return entry;
}

/**
 * LRU cache set: inserts entry and evicts oldest if over capacity.
 */
function cacheSet(key: string, entry: JWKSCacheEntry, maxEntries: number): void {
  if (jwksCache.has(key)) jwksCache.delete(key);
  jwksCache.set(key, entry);
  // Evict oldest entries (Map iteration order = insertion order)
  while (jwksCache.size > maxEntries) {
    const oldestKey = jwksCache.keys().next().value;
    if (oldestKey !== undefined) jwksCache.delete(oldestKey);
  }
}

/**
 * Clear the shared JWKS cache
 */
export function clearJWKSCache(): void {
  jwksCache.clear();
}

/**
 * Get JWKS cache size (for testing)
 * @internal
 */
export function getJWKSCacheSize(): number {
  return jwksCache.size;
}

// ---------------------------------------------------------------------------
// Issuer Normalization
// ---------------------------------------------------------------------------

/**
 * Canonicalize an issuer URL to its origin (scheme + host + port).
 * Uses URL parsing for interop correctness: handles trailing slashes,
 * paths, default port elision, and IDN normalization.
 *
 * Returns a discriminated result so callers can distinguish malformed URLs
 * from valid non-HTTPS URLs (different error codes).
 *
 * Examples:
 *   "https://api.example.com/"      -> ok: "https://api.example.com"
 *   "https://api.example.com/v1"    -> ok: "https://api.example.com"
 *   "https://api.example.com:443"   -> ok: "https://api.example.com"
 *   "https://api.example.com:8443"  -> ok: "https://api.example.com:8443"
 *   "not-a-url"                     -> error
 */
function canonicalizeIssuerOrigin(
  issuerUrl: string
): { ok: true; origin: string } | { ok: false; message: string } {
  try {
    const origin = new URL(issuerUrl).origin;
    // Non-hierarchical URIs (data:, blob:) return "null" as origin
    if (origin === 'null') {
      return { ok: false, message: `Issuer URL has no valid origin: ${issuerUrl}` };
    }
    return { ok: true, origin };
  } catch {
    return { ok: false, message: `Issuer URL is not a valid URL: ${issuerUrl}` };
  }
}

// ---------------------------------------------------------------------------
// SSRF Error Mapping
// ---------------------------------------------------------------------------

/** True for a 2xx HTTP status. */
function isSuccessStatus(status: number): boolean {
  return status >= 200 && status < 300;
}

/**
 * Map SSRFFetchError to kernel error code while preserving the original reason.
 * Returns both the kernel code and the original SSRF reason for diagnostic fidelity.
 */
function mapSSRFError(
  reason: SSRFFetchError['reason'],
  context: 'issuer_config' | 'jwks'
): { code: string; reason: SSRFFetchError['reason'] } {
  let code: string;
  switch (reason) {
    case 'not_https':
      code = 'E_VERIFY_INSECURE_SCHEME_BLOCKED';
      break;
    case 'private_ip':
    case 'loopback':
    case 'link_local':
      code = 'E_VERIFY_KEY_FETCH_BLOCKED';
      break;
    case 'timeout':
      code = 'E_VERIFY_KEY_FETCH_TIMEOUT';
      break;
    case 'response_too_large':
      code = context === 'jwks' ? 'E_VERIFY_JWKS_TOO_LARGE' : 'E_VERIFY_KEY_FETCH_FAILED';
      break;
    case 'dns_failure':
    case 'network_error':
    case 'too_many_redirects':
    case 'scheme_downgrade':
    case 'cross_origin_redirect':
    case 'invalid_url':
      code =
        context === 'issuer_config'
          ? 'E_VERIFY_ISSUER_CONFIG_MISSING'
          : 'E_VERIFY_KEY_FETCH_FAILED';
      break;
    case 'jwks_too_many_keys':
      code = 'E_VERIFY_JWKS_TOO_MANY_KEYS';
      break;
    default:
      code = 'E_VERIFY_KEY_FETCH_FAILED';
      break;
  }
  return { code, reason };
}

// ---------------------------------------------------------------------------
// Key Entry Validation
// ---------------------------------------------------------------------------

/** Unpadded base64url of exactly 32 bytes with zero trailing bits (canonical form). */
const CANONICAL_ED25519_X = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Check one JWKS entry against the Ed25519 public verification key profile.
 * Returns a short description of the first problem, or null if the entry is usable.
 */
function jwkEntryProblem(entry: unknown): string | null {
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

// ---------------------------------------------------------------------------
// Main Resolution
// ---------------------------------------------------------------------------

/**
 * Resolve JWKS for an issuer using strict discovery:
 * peac-issuer.json -> jwks_uri -> JWKS
 *
 * No fallback to direct JWKS or peac.txt key discovery.
 *
 * @param issuerUrl - Issuer origin URL (e.g. "https://api.example.com")
 * @param options - Cache and resolution options
 * @returns Resolved JWKS or error
 */
export async function resolveJWKS(
  issuerUrl: string,
  options?: ResolveJWKSOptions
): Promise<JWKSResolveResult> {
  const cacheTtlMs = options?.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const maxCacheEntries = options?.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES;
  const noCache = options?.noCache ?? false;

  // Normalize issuer to origin via URL parsing (interop-correct)
  const normalized = canonicalizeIssuerOrigin(issuerUrl);
  if (!normalized.ok) {
    return {
      ok: false,
      code: 'E_VERIFY_ISSUER_CONFIG_INVALID',
      message: normalized.message,
      blockedUrl: issuerUrl,
    };
  }
  const normalizedIssuer = normalized.origin;
  const now = Date.now();

  // Check cache first (unless bypassed)
  if (!noCache) {
    const cached = cacheGet(normalizedIssuer, now);
    if (cached) {
      return { ok: true, jwks: cached.jwks, fromCache: true, revokedKeys: cached.revokedKeys };
    }
  }

  // Step 1: Require HTTPS
  if (!normalizedIssuer.startsWith('https://')) {
    return {
      ok: false,
      code: 'E_VERIFY_INSECURE_SCHEME_BLOCKED',
      message: `Issuer URL must be HTTPS: ${normalizedIssuer}`,
      blockedUrl: normalizedIssuer,
    };
  }

  // Step 2: Fetch peac-issuer.json
  const configUrl = `${normalizedIssuer}/.well-known/peac-issuer.json`;
  const configResult = await ssrfSafeFetch(configUrl, {
    maxBytes: PEAC_ISSUER_CONFIG_MAX_BYTES,
    headers: { Accept: 'application/json' },
  });

  if (!configResult.ok) {
    const mapped = mapSSRFError(configResult.reason, 'issuer_config');
    return {
      ok: false,
      code: mapped.code,
      message: `Failed to fetch peac-issuer.json: ${configResult.message}`,
      reason: mapped.reason,
      blockedUrl: configResult.blockedUrl,
    };
  }

  // Only a 2xx response carries the issuer config; never parse an error page
  if (!isSuccessStatus(configResult.status)) {
    return {
      ok: false,
      code: 'E_VERIFY_ISSUER_CONFIG_MISSING',
      message: `Failed to fetch peac-issuer.json: HTTP ${configResult.status}`,
    };
  }

  // Step 3: Parse and validate issuer config
  let issuerConfig: ReturnType<typeof parseIssuerConfig>;
  try {
    issuerConfig = parseIssuerConfig(configResult.body);
  } catch (err) {
    return {
      ok: false,
      code: 'E_VERIFY_ISSUER_CONFIG_INVALID',
      message: `Invalid peac-issuer.json: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  // Step 4: Validate issuer match (both sides canonicalized to origin)
  const configIssuerResult = canonicalizeIssuerOrigin(issuerConfig.issuer);
  const configIssuer = configIssuerResult.ok ? configIssuerResult.origin : issuerConfig.issuer;
  if (configIssuer !== normalizedIssuer) {
    return {
      ok: false,
      code: 'E_VERIFY_ISSUER_MISMATCH',
      message: `Issuer mismatch: expected ${normalizedIssuer}, got ${configIssuer}`,
    };
  }

  // Step 5: Validate jwks_uri (HTTPS enforcement at resolver layer, not parser)
  if (!issuerConfig.jwks_uri) {
    return {
      ok: false,
      code: 'E_VERIFY_JWKS_URI_INVALID',
      message: 'peac-issuer.json missing required jwks_uri field',
    };
  }

  if (!issuerConfig.jwks_uri.startsWith('https://')) {
    return {
      ok: false,
      code: 'E_VERIFY_JWKS_URI_INVALID',
      message: `jwks_uri must be HTTPS: ${issuerConfig.jwks_uri}`,
      blockedUrl: issuerConfig.jwks_uri,
    };
  }

  // Step 6: Fetch JWKS from jwks_uri
  const jwksResult = await fetchJWKSSafe(issuerConfig.jwks_uri);

  if (!jwksResult.ok) {
    const mapped = mapSSRFError(jwksResult.reason, 'jwks');
    return {
      ok: false,
      code: mapped.code,
      message: `Failed to fetch JWKS from ${issuerConfig.jwks_uri}: ${jwksResult.message}`,
      reason: mapped.reason,
      blockedUrl: jwksResult.blockedUrl,
    };
  }

  // Only a 2xx response carries the key set, whatever the body looks like
  if (!isSuccessStatus(jwksResult.status)) {
    return {
      ok: false,
      code: 'E_VERIFY_KEY_FETCH_FAILED',
      message: `Failed to fetch JWKS from ${issuerConfig.jwks_uri}: HTTP ${jwksResult.status}`,
    };
  }

  // Step 7: Parse and validate JWKS
  let parsed: unknown;
  try {
    parsed = JSON.parse(jwksResult.body);
  } catch {
    return {
      ok: false,
      code: 'E_VERIFY_JWKS_INVALID',
      message: 'JWKS response is not valid JSON',
    };
  }

  const rawKeys = isPlainObject(parsed) ? parsed.keys : undefined;
  if (!Array.isArray(rawKeys)) {
    return {
      ok: false,
      code: 'E_VERIFY_JWKS_INVALID',
      message: 'JWKS missing required keys array',
    };
  }

  if (rawKeys.length > VERIFIER_LIMITS.maxJwksKeys) {
    return {
      ok: false,
      code: 'E_VERIFY_JWKS_TOO_MANY_KEYS',
      message: `JWKS has too many keys: ${rawKeys.length} > ${VERIFIER_LIMITS.maxJwksKeys}`,
    };
  }

  const validKeys: JWK[] = [];
  const skipped: string[] = [];
  rawKeys.forEach((entry: unknown, index: number) => {
    const problem = jwkEntryProblem(entry);
    if (problem === null) {
      validKeys.push(entry as JWK);
    } else {
      skipped.push(`#${index}: ${problem}`);
    }
  });
  if (skipped.length > 0) {
    console.warn(
      `[peac:jwks] Skipped ${skipped.length} invalid JWKS entr${skipped.length === 1 ? 'y' : 'ies'} for ${normalizedIssuer} (${skipped.join('; ')})`
    );
  }
  const jwks: JWKS = { keys: validKeys };

  // Step 8: Kid reuse detection (stateful MUST reject)
  const kidReuseError = checkKidReuse(normalizedIssuer, jwks, now);
  if (kidReuseError) {
    return {
      ok: false,
      code: 'E_KID_REUSE_DETECTED',
      message: kidReuseError,
    };
  }

  // Extract revoked_keys from issuer config
  const revokedKeys = issuerConfig.revoked_keys?.map((entry) => ({
    kid: entry.kid,
    revoked_at: entry.revoked_at,
    reason: entry.reason,
  }));

  // Cache and return (with LRU eviction)
  if (!noCache) {
    cacheSet(normalizedIssuer, { jwks, expiresAt: now + cacheTtlMs, revokedKeys }, maxCacheEntries);
  }

  return {
    ok: true,
    jwks,
    fromCache: false,
    rawBytes: jwksResult.rawBytes,
    revokedKeys,
  };
}
