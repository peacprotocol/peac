/**
 * @peac/jwks-cache
 *
 * JWKS key resolution and caching. Key fetches apply URL checks, a
 * resolved-address check where the runtime allows it (Node.js, Bun, Deno 2), a
 * streamed size limit and a deadline that covers the whole response.
 */

// Types
export type {
  JWK,
  JWKS,
  CacheBackend,
  CacheEntry,
  ResolverOptions,
  ResolvedKey,
  JwksKeyResolver,
} from './types.js';

// Cache
export type { InMemoryCacheOptions } from './cache.js';
export {
  InMemoryCache,
  buildCacheKey,
  buildJwksCacheKey,
  parseCacheControlMaxAge,
} from './cache.js';

// Security
export { validateUrl, isMetadataIp } from './security.js';

// Resolver
export { createResolver, resolveKey, importJwkAsEd25519, createJwkVerifier } from './resolver.js';

// Errors
export { ErrorCodes, ErrorHttpStatus, JwksError } from './errors.js';
export type { ErrorCode } from './errors.js';
