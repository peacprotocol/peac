# @peac/jwks-cache

JWKS key resolution and caching for PEAC receipt verification, with URL checks and address, size and time limits on key fetches.

## Installation

```bash
pnpm add @peac/jwks-cache
```

## What It Does

`@peac/jwks-cache` resolves Ed25519 public keys from an issuer's key endpoints (`/.well-known/jwks`, then `/keys?keyID=<kid>`, then `/.well-known/jwks.json`), caches them with Cache-Control awareness, and imports them for signature verification.

### What each key fetch checks

- **URL:** HTTPS only; `localhost` names refused unless `allowLocalhost` is set (development only: it permits plain HTTP and loopback answers for those names, and nothing else); IP-literal hosts refused; the optional `isAllowedHost` allowlist.
- **Port:** a URL whose port is on the WHATWG Fetch [bad-port list](https://fetch.spec.whatwg.org/#port-blocking) is refused before any name lookup, on every runtime (`E_SSRF_BLOCKED`). This is the list browsers and other Fetch Standard runtimes refuse; `@peac/protocol` applies the same list.
- **Resolved address (Node.js 20.16+ or 22.3+, Bun, and Deno 2 with `process.getBuiltinModule`):** the host name is resolved once, and every address in the answer must be a global unicast address. Private, loopback, link-local (including cloud metadata at `169.254.169.254`), shared (CGNAT), multicast, documentation, IPv6 unique-local and other special-purpose addresses are refused, including their IPv4-mapped forms and NAT64 forms under the well-known prefix `64:ff9b::/96`. An empty answer is refused. The connection is made only to the checked addresses, so the name is not resolved again before connecting. This is the same address policy as `@peac/protocol` and `@peac/net-node`.
- **Redirects:** not followed.
- **Size:** the body is read as a stream and the fetch stops as soon as it passes `maxResponseBytes` (default 1 MB). A larger declared `Content-Length` is refused before the body is read.
- **Time:** `timeoutMs` (default 5000) bounds each fetch: name resolution, connection, response headers and the full body. A key lookup can try up to three discovery locations, each with its own `timeoutMs`.

Refusals and failures are reported as `JwksError` with a `code`: `E_SSRF_BLOCKED` (URL or address refused), `E_JWKS_TOO_LARGE`, `E_JWKS_TIMEOUT` or `E_JWKS_FETCH_FAILED`.

### Limits of these checks

- **Edge runtimes** (Cloudflare Workers, also with `nodejs_compat`, Vercel and Next.js Edge, Fastly Compute, Akamai EdgeWorkers, browsers, and Deno without `process.getBuiltinModule`) resolve host names inside `fetch()`, so this package cannot check the resolved address there. The URL and port checks, redirect refusal, size limit and timeout still apply. On these runtimes, restrict key fetches to known issuer hosts with `isAllowedHost` and use the platform's egress controls.
- **Older Node.js** without `process.getBuiltinModule` (before 20.16 and 22.3): key fetches are refused rather than made without the address check. If other code in such a process defines a `Deno` or `EdgeRuntime` global, the package takes the process for that runtime and uses `fetch()`.
- **Deno permissions:** on Deno 2, key fetches resolve the host name and then connect to the checked IP address, and Deno applies `--allow-net` to that address. List the issuers' IP addresses as well as their host names; host names alone are not enough.
- **Cloudflare Workers user agent:** a Node.js process whose `navigator.userAgent` is set to `Cloudflare-Workers` is taken for Cloudflare Workers, so its key fetches use `fetch()` without the resolved-address check.
- **Proxies and custom dispatchers (Node.js):** key fetches connect directly to the checked addresses. They do not use `HTTP_PROXY`, `HTTPS_PROXY` or `NODE_USE_ENV_PROXY`, an undici global dispatcher, or a replaced `globalThis.fetch`. Hosts that can only reach issuers through a proxy cannot fetch keys with this package.
- **Operator NAT64 prefixes:** an address under a network-specific NAT64 prefix (other than `64:ff9b::/96`) is treated as a global IPv6 address, even when it embeds a private IPv4 address.
- **Name resolution:** a DNS lookup cannot be cancelled once started. If `timeoutMs` passes during a lookup, the fetch fails at the deadline and the lookup runs to completion on its own.
- **Revocation:** this package fetches, caches and imports keys; it does not read issuer revocation data. Use `@peac/protocol` for complete receipt verification.

## How Do I Use It?

### Create a key resolver

```typescript
import { createResolver } from '@peac/jwks-cache';

const resolveVerifier = createResolver({
  // Recommended: only fetch keys from issuers you expect
  isAllowedHost: (host) => host === 'issuer.example.com',
  timeoutMs: 5000,
  maxResponseBytes: 1024 * 1024,
});

// A signature verifier for the key, or null when no matching key is found
const verify = await resolveVerifier('https://issuer.example.com', 'key-2026-03');
```

### Check a URL before using it

`validateUrl` checks the URL only. Resolved addresses are checked when keys are fetched.

```typescript
import { validateUrl } from '@peac/jwks-cache';

validateUrl('https://issuer.example.com/.well-known/jwks.json'); // passes
validateUrl('https://169.254.169.254/latest/meta-data'); // throws: IP-literal host
validateUrl('http://issuer.example.com/.well-known/jwks.json'); // throws: HTTPS required
```

### Use the in-memory cache directly

```typescript
import { InMemoryCache, buildCacheKey } from '@peac/jwks-cache';

const cache = new InMemoryCache({ maxEntries: 100 });

const cacheKey = buildCacheKey('https://issuer.example.com', 'key-1');
// expiresAt is a Unix timestamp in seconds
await cache.set(cacheKey, { jwk, expiresAt: Math.floor(Date.now() / 1000) + 300 });
```

## Integrates With

- `@peac/http-signatures`: the resolver returns its `SignatureVerifier` for RFC 9421 signature verification
- `@peac/protocol` (Layer 3): receipt verification uses its own key fetch with the same address policy

## For Agent Developers

If you are building an AI agent or MCP server that needs evidence receipts:

- Start with [`@peac/mcp-server`](https://www.npmjs.com/package/@peac/mcp-server) for a ready-to-use MCP tool server
- Use `@peac/protocol` for programmatic receipt issuance and verification
- See the [llms.txt](https://github.com/peacprotocol/peac/blob/main/llms.txt) for a concise overview

## License

Apache-2.0

---

PEAC Protocol is an open source project stewarded by Originary and community contributors.

[Docs](https://www.peacprotocol.org) | [GitHub](https://github.com/peacprotocol/peac) | [Originary](https://www.originary.xyz)
