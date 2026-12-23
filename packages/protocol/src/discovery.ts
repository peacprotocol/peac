/**
 * PEAC Discovery - Issuer Configuration and Policy Manifest
 *
 * This module provides functions for:
 * - Issuer configuration discovery (/.well-known/peac-issuer.json)
 * - Policy manifest parsing (/.well-known/peac.txt)
 *
 * Every fetch goes through ssrfSafeFetch under the verifier network policy
 * (docs/specs/RESOURCE-LIMITS.md): HTTPS only, ports on the WHATWG Fetch
 * bad-port list refused, resolved addresses checked where the runtime allows
 * it (Node.js, Bun, Deno 2), and a size cap. Up to three redirects are followed
 * (PEAC-ISSUER.md section 9.2); each hop gets the same checks as the first
 * request, an https-to-http hop is refused, and one deadline covers the whole
 * fetch: lookups, every hop and the body.
 *
 * @see docs/specs/PEAC-ISSUER.md
 * @see docs/specs/PEAC-TXT.md
 */

import { ISSUER_CONFIG, VERIFIER_LIMITS } from '@peac/kernel';
import {
  PEACIssuerConfig,
  PEACPolicyManifest,
  PEACDiscovery,
  PEAC_ISSUER_CONFIG_PATH,
  PEAC_ISSUER_CONFIG_MAX_BYTES,
  PEAC_POLICY_PATH,
  PEAC_POLICY_FALLBACK_PATH,
  PEAC_POLICY_MAX_BYTES,
  validateRevokedKeys,
} from '@peac/schema';
import { withFetchDeadlines } from './_internal/fetch-deadlines.js';
import { ssrfSafeFetch, type SSRFFetchResult } from './ssrf-safe-fetch.js';

// ============================================================================
// Network fetch
// ============================================================================

/** Limits for one discovery-document fetch. */
interface DocumentFetchLimits {
  /** Largest accepted response body, in bytes */
  maxBytes: number;
  /** Deadline for the whole fetch (lookups, every redirect hop, body), in ms */
  timeoutMs: number;
  /**
   * Deadline for each connection (until the TLS handshake is done), in ms.
   * Applies where the fetch connects by itself (Node.js, Bun, Deno 2).
   */
  connectTimeoutMs?: number;
  /** Accept header value */
  accept: string;
}

/** PEAC-ISSUER.md section 6.2: connection timeout for the issuer configuration. */
const ISSUER_CONFIG_CONNECT_TIMEOUT_MS = 5000;

/**
 * Fetch a discovery document under the verifier network policy.
 *
 * Follows up to three redirects (PEAC-ISSUER.md section 9.2). Every hop is
 * checked like the first request (scheme, port, resolved addresses), an
 * https-to-http hop is refused, and cross-origin hops are allowed: callers
 * check what the document says (fetchIssuerConfig requires its `issuer` to
 * be the requested issuer).
 *
 * Returns the response whatever its HTTP status; the caller decides what a
 * status means. A refused or failed fetch throws an Error that names the
 * refusal reason (for example `private_ip`, `too_many_redirects`,
 * `scheme_downgrade`, `timeout` or `response_too_large`).
 */
async function fetchDocument(
  url: string,
  label: string,
  limits: DocumentFetchLimits
): Promise<SSRFFetchResult> {
  const options = withFetchDeadlines(
    {
      timeoutMs: limits.timeoutMs,
      maxBytes: limits.maxBytes,
      allowRedirects: true,
      maxRedirects: VERIFIER_LIMITS.maxRedirects,
      allowCrossOriginRedirects: true,
      headers: { Accept: limits.accept },
    },
    limits.connectTimeoutMs === undefined
      ? { totalTimeoutMs: limits.timeoutMs }
      : { totalTimeoutMs: limits.timeoutMs, connectTimeoutMs: limits.connectTimeoutMs }
  );
  const result = await ssrfSafeFetch(url, options);
  if (!result.ok) {
    throw new Error(`${label} fetch failed (${result.reason}): ${result.message}`);
  }
  return result;
}

function isSuccessStatus(status: number): boolean {
  return status >= 200 && status < 300;
}

// ============================================================================
// Issuer Configuration (/.well-known/peac-issuer.json)
// ============================================================================

/**
 * Parse PEAC issuer configuration from JSON
 *
 * @param json - JSON string or object
 * @returns Parsed issuer configuration
 * @throws Error if validation fails
 */
export function parseIssuerConfig(json: string | object): PEACIssuerConfig {
  let config: unknown;

  if (typeof json === 'string') {
    const bytes = new TextEncoder().encode(json).length;
    if (bytes > PEAC_ISSUER_CONFIG_MAX_BYTES) {
      throw new Error(`Issuer config exceeds ${PEAC_ISSUER_CONFIG_MAX_BYTES} bytes (got ${bytes})`);
    }

    try {
      config = JSON.parse(json);
    } catch (err) {
      throw new Error('Issuer config is not valid JSON', { cause: err });
    }
  } else {
    config = json;
  }

  if (typeof config !== 'object' || config === null) {
    throw new Error('Issuer config must be an object');
  }

  const obj = config as Record<string, unknown>;

  // Validate required fields
  if (typeof obj.version !== 'string' || !obj.version) {
    throw new Error('Missing required field: version');
  }
  if (typeof obj.issuer !== 'string' || !obj.issuer) {
    throw new Error('Missing required field: issuer');
  }
  if (typeof obj.jwks_uri !== 'string' || !obj.jwks_uri) {
    throw new Error('Missing required field: jwks_uri');
  }

  // Validate URL fields
  if (!obj.issuer.startsWith('https://')) {
    throw new Error('issuer must be an HTTPS URL');
  }
  // jwks_uri: validate URL syntax only. HTTPS enforcement is the resolver's
  // responsibility (jwks-resolver.ts), keeping parser and protocol concerns
  // separated. This makes E_VERIFY_JWKS_URI_INVALID a reachable error code.
  try {
    new URL(obj.jwks_uri);
  } catch (err) {
    throw new Error('jwks_uri must be a valid URL', { cause: err });
  }

  // Validate optional fields
  if (obj.verify_endpoint !== undefined) {
    if (typeof obj.verify_endpoint !== 'string') {
      throw new Error('verify_endpoint must be a string');
    }
    if (!obj.verify_endpoint.startsWith('https://')) {
      throw new Error('verify_endpoint must be an HTTPS URL');
    }
  }

  if (obj.receipt_versions !== undefined) {
    if (!Array.isArray(obj.receipt_versions)) {
      throw new Error('receipt_versions must be an array');
    }
  }

  if (obj.algorithms !== undefined) {
    if (!Array.isArray(obj.algorithms)) {
      throw new Error('algorithms must be an array');
    }
  }

  if (obj.payment_rails !== undefined) {
    if (!Array.isArray(obj.payment_rails)) {
      throw new Error('payment_rails must be an array');
    }
  }

  // Validate revoked_keys (v0.11.3+)
  let revokedKeys: PEACIssuerConfig['revoked_keys'];
  if (obj.revoked_keys !== undefined) {
    if (!Array.isArray(obj.revoked_keys)) {
      throw new Error('revoked_keys must be an array');
    }
    const result = validateRevokedKeys(obj.revoked_keys);
    if (!result.ok) {
      throw new Error(`Invalid revoked_keys: ${result.error}`);
    }
    revokedKeys = result.value;
  }

  return {
    version: obj.version,
    issuer: obj.issuer,
    jwks_uri: obj.jwks_uri,
    verify_endpoint: obj.verify_endpoint as string | undefined,
    receipt_versions: obj.receipt_versions as string[] | undefined,
    algorithms: obj.algorithms as string[] | undefined,
    payment_rails: obj.payment_rails as string[] | undefined,
    security_contact: obj.security_contact as string | undefined,
    revoked_keys: revokedKeys,
  };
}

/**
 * Fetch PEAC issuer configuration from an issuer URL
 *
 * The fetch applies the verifier network policy (see the module comment),
 * with the issuer-config limits: 64 KiB (`ISSUER_CONFIG.maxBytes`) and
 * 10,000 ms (`ISSUER_CONFIG.fetchTimeoutMs`) for the whole fetch, redirects
 * included, and 5,000 ms to establish each connection on Node.js, Bun and Deno 2
 * (PEAC-ISSUER.md section 6.2). After any redirect, the config's `issuer`
 * must still be the requested issuer.
 *
 * @param issuerUrl - Issuer URL (https://)
 * @returns Parsed issuer configuration
 * @throws Error if fetch or validation fails
 */
export async function fetchIssuerConfig(issuerUrl: string): Promise<PEACIssuerConfig> {
  if (!issuerUrl.startsWith('https://')) {
    throw new Error('Issuer URL must be https://');
  }

  // Remove trailing slash for consistent URL construction
  const baseUrl = issuerUrl.replace(/\/$/, '');
  const configUrl = `${baseUrl}${PEAC_ISSUER_CONFIG_PATH}`;

  try {
    const resp = await fetchDocument(configUrl, 'Issuer config', {
      maxBytes: PEAC_ISSUER_CONFIG_MAX_BYTES,
      timeoutMs: ISSUER_CONFIG.fetchTimeoutMs,
      connectTimeoutMs: ISSUER_CONFIG_CONNECT_TIMEOUT_MS,
      accept: 'application/json',
    });

    if (!isSuccessStatus(resp.status)) {
      throw new Error(`Issuer config fetch failed: ${resp.status}`);
    }

    const config = parseIssuerConfig(resp.body);

    // Verify issuer matches
    const normalizedExpected = baseUrl.replace(/\/$/, '');
    const normalizedActual = config.issuer.replace(/\/$/, '');
    if (normalizedActual !== normalizedExpected) {
      throw new Error(`Issuer mismatch: expected ${normalizedExpected}, got ${normalizedActual}`);
    }

    return config;
  } catch (err) {
    throw new Error(
      `Failed to fetch issuer config from ${issuerUrl}: ${
        err instanceof Error ? err.message : String(err)
      }`,
      { cause: err }
    );
  }
}

// ============================================================================
// Policy Manifest (/.well-known/peac.txt)
// ============================================================================

/**
 * Detect if content is JSON or YAML
 */
function isJsonContent(text: string, contentType?: string): boolean {
  if (contentType?.includes('application/json')) {
    return true;
  }
  const firstChar = text.trimStart()[0];
  return firstChar === '{';
}

/**
 * Parse PEAC policy manifest from YAML or JSON
 *
 * @param text - Policy manifest text (YAML or JSON)
 * @param contentType - Optional Content-Type header value
 * @returns Parsed policy manifest
 * @throws Error if validation fails
 */
export function parsePolicyManifest(text: string, contentType?: string): PEACPolicyManifest {
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > PEAC_POLICY_MAX_BYTES) {
    throw new Error(`Policy manifest exceeds ${PEAC_POLICY_MAX_BYTES} bytes (got ${bytes})`);
  }

  let manifest: Record<string, unknown>;

  if (isJsonContent(text, contentType)) {
    // Parse as JSON
    try {
      manifest = JSON.parse(text);
    } catch (err) {
      throw new Error('Policy manifest is not valid JSON', { cause: err });
    }
  } else {
    // Parse as simple YAML (key: value format)
    manifest = parseSimpleYaml(text);
  }

  // Validate required fields
  if (typeof manifest.version !== 'string' || !manifest.version) {
    throw new Error('Missing required field: version');
  }

  // Validate version format: must be peac-policy/<major>.<minor>
  if (!manifest.version.startsWith('peac-policy/')) {
    throw new Error(
      `Invalid version format: "${manifest.version}". Must start with "peac-policy/" (e.g., "peac-policy/0.1")`
    );
  }

  if (manifest.usage !== 'open' && manifest.usage !== 'conditional') {
    throw new Error('Missing or invalid field: usage (must be "open" or "conditional")');
  }

  return {
    version: manifest.version,
    usage: manifest.usage as 'open' | 'conditional',
    purposes: manifest.purposes as string[] | undefined,
    receipts: manifest.receipts as 'required' | 'optional' | 'omit' | undefined,
    attribution: manifest.attribution as 'required' | 'optional' | 'none' | undefined,
    rate_limit: manifest.rate_limit as string | undefined,
    daily_limit: manifest.daily_limit as number | undefined,
    negotiate: manifest.negotiate as string | undefined,
    contact: manifest.contact as string | undefined,
    license: manifest.license as string | undefined,
    price: manifest.price as number | undefined,
    currency: manifest.currency as string | undefined,
    payment_methods: manifest.payment_methods as string[] | undefined,
    payment_endpoint: manifest.payment_endpoint as string | undefined,
  };
}

/**
 * Parse simple YAML (key: value format, no complex features)
 * Rejects YAML features that are security risks (anchors, aliases, tags)
 */
function parseSimpleYaml(text: string): Record<string, unknown> {
  const lines = text.split('\n');
  const result: Record<string, unknown> = {};

  // Security: reject YAML features that are dangerous
  // Check merge keys first (they contain * which would trigger anchor check)
  if (text.includes('<<:')) {
    throw new Error('YAML merge keys are not allowed');
  }
  if (text.includes('&') || text.includes('*')) {
    throw new Error('YAML anchors and aliases are not allowed');
  }
  if (/!\w+/.test(text)) {
    throw new Error('YAML custom tags are not allowed');
  }

  // Count document separators
  const docSeparators = text.match(/^---$/gm);
  if (docSeparators && docSeparators.length > 1) {
    throw new Error('Multi-document YAML is not allowed');
  }

  for (const line of lines) {
    const trimmed = line.trim();

    // Skip empty lines, comments, and document markers
    if (!trimmed || trimmed.startsWith('#') || trimmed === '---') {
      continue;
    }

    // Parse key: value
    const colonIndex = trimmed.indexOf(':');
    if (colonIndex === -1) continue;

    const key = trimmed.slice(0, colonIndex).trim();
    let value: unknown = trimmed.slice(colonIndex + 1).trim();

    // Parse value types
    if (value === '') {
      value = undefined;
    } else if (typeof value === 'string') {
      // Remove quotes if present
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      // Parse arrays [a, b, c]
      else if (value.startsWith('[') && value.endsWith(']')) {
        const inner = value.slice(1, -1);
        value = inner
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s.length > 0);
      }
      // Parse numbers
      else if (/^-?\d+(\.\d+)?$/.test(value)) {
        value = parseFloat(value);
      }
      // Parse booleans
      else if (value === 'true') {
        value = true;
      } else if (value === 'false') {
        value = false;
      }
    }

    if (value !== undefined) {
      result[key] = value;
    }
  }

  return result;
}

/** Limits for a peac.txt fetch: 256 KiB (`POLICY.maxBytes`) and 5,000 ms. */
const POLICY_FETCH_LIMITS: DocumentFetchLimits = {
  maxBytes: PEAC_POLICY_MAX_BYTES,
  timeoutMs: VERIFIER_LIMITS.fetchTimeoutMs,
  accept: 'text/plain, application/json',
};

/**
 * Fetch PEAC policy manifest from a domain
 *
 * Each fetch (primary location, then the fallback on a 404) applies the
 * verifier network policy (see the module comment), with the peac.txt limits:
 * 256 KiB (`POLICY.maxBytes`) and 5,000 ms (`VERIFIER_LIMITS.fetchTimeoutMs`)
 * for the whole fetch, redirects included.
 *
 * @param baseUrl - Base URL (https://example.com)
 * @returns Parsed policy manifest
 * @throws Error if fetch or validation fails
 */
export async function fetchPolicyManifest(baseUrl: string): Promise<PEACPolicyManifest> {
  if (!baseUrl.startsWith('https://')) {
    throw new Error('Base URL must be https://');
  }

  const normalizedBase = baseUrl.replace(/\/$/, '');
  const primaryUrl = `${normalizedBase}${PEAC_POLICY_PATH}`;
  const fallbackUrl = `${normalizedBase}${PEAC_POLICY_FALLBACK_PATH}`;

  // Try primary location first
  try {
    const resp = await fetchDocument(primaryUrl, 'Policy manifest', POLICY_FETCH_LIMITS);

    if (isSuccessStatus(resp.status)) {
      return parsePolicyManifest(resp.body, resp.contentType || undefined);
    }

    // If 404, try fallback
    if (resp.status === 404) {
      const fallbackResp = await fetchDocument(fallbackUrl, 'Policy manifest', POLICY_FETCH_LIMITS);

      if (isSuccessStatus(fallbackResp.status)) {
        return parsePolicyManifest(fallbackResp.body, fallbackResp.contentType || undefined);
      }

      throw new Error('Policy manifest not found at primary or fallback location');
    }

    throw new Error(`Policy manifest fetch failed: ${resp.status}`);
  } catch (err) {
    throw new Error(
      `Failed to fetch policy manifest from ${baseUrl}: ${
        err instanceof Error ? err.message : String(err)
      }`,
      { cause: err }
    );
  }
}

// ============================================================================
// Deprecated Legacy API (for backward compatibility)
// ============================================================================

/**
 * @deprecated Parses a legacy dual-purpose `peac.txt` manifest that carried
 * both policy hints and key-discovery fields (`verify`, `jwks`). This shape
 * is retired: `peac.txt` is a policy-document surface per
 * `docs/specs/PEAC-TXT.md`, and the normative key-discovery chain is
 * `iss` -> /.well-known/peac-issuer.json -> `jwks_uri` -> JWKS
 * (see `docs/specs/PEAC-ISSUER.md`). Use `parseIssuerConfig` for issuer
 * metadata, and `@peac/policy-kit.parsePolicyDocument` for `peac-policy/0.1`
 * documents referenced from `peac.txt`. Removal target: next cleanup release.
 *
 * Parse a PEAC discovery manifest from YAML-like text. Retained only for
 * backward compatibility with callers that have not yet migrated.
 */
export function parseDiscovery(text: string): PEACDiscovery {
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > 2000) {
    throw new Error(`Discovery manifest exceeds 2000 bytes (got ${bytes})`);
  }

  const lines = text.trim().split('\n');
  if (lines.length > 20) {
    throw new Error(`Discovery manifest exceeds 20 lines (got ${lines.length})`);
  }

  const discovery: Partial<PEACIssuerConfig> = {};

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }

    if (trimmed.includes(':')) {
      const [key, ...valueParts] = trimmed.split(':');
      const value = valueParts.join(':').trim();

      switch (key.trim()) {
        case 'version':
          discovery.version = value;
          break;
        case 'issuer':
          discovery.issuer = value;
          break;
        case 'verify':
          discovery.verify_endpoint = value;
          break;
        case 'jwks':
          discovery.jwks_uri = value;
          break;
        case 'security':
          discovery.security_contact = value;
          break;
      }
    }
  }

  // Validate required fields
  if (!discovery.version) throw new Error('Missing required field: version');
  if (!discovery.issuer) throw new Error('Missing required field: issuer');
  if (!discovery.verify_endpoint) throw new Error('Missing required field: verify');
  if (!discovery.jwks_uri) throw new Error('Missing required field: jwks');

  return discovery as PEACDiscovery;
}

/**
 * @deprecated Fetches /.well-known/peac.txt and parses it as a legacy
 * dual-purpose manifest. This shape is retired: `peac.txt` is a policy
 * document (see `docs/specs/PEAC-TXT.md`) and key discovery flows through
 * `iss` -> /.well-known/peac-issuer.json -> `jwks_uri` -> JWKS
 * (see `docs/specs/PEAC-ISSUER.md`). Use `fetchIssuerConfig` for issuer
 * metadata. To parse the `peac-policy/0.1` document referenced from
 * `peac.txt`, fetch its bytes and call
 * `@peac/policy-kit.parsePolicyDocument`. Removal target: next cleanup
 * release.
 *
 * Fetch and parse PEAC discovery from an issuer URL. Retained only for
 * backward compatibility with callers that have not yet migrated. The fetch
 * applies the verifier network policy with the peac.txt limits, as
 * `fetchPolicyManifest` does.
 */
export async function fetchDiscovery(issuerUrl: string): Promise<PEACDiscovery> {
  if (!issuerUrl.startsWith('https://')) {
    throw new Error('Issuer URL must be https://');
  }

  const discoveryUrl = `${issuerUrl}/.well-known/peac.txt`;

  try {
    const resp = await fetchDocument(discoveryUrl, 'Discovery', {
      ...POLICY_FETCH_LIMITS,
      accept: 'text/plain',
    });

    if (!isSuccessStatus(resp.status)) {
      throw new Error(`Discovery fetch failed: ${resp.status}`);
    }

    return parseDiscovery(resp.body);
  } catch (err) {
    throw new Error(
      `Failed to fetch discovery from ${issuerUrl}: ${
        err instanceof Error ? err.message : String(err)
      }`,
      { cause: err }
    );
  }
}
