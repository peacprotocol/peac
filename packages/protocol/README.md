# @peac/protocol

Receipt issuance and verification for the PEAC protocol.

## Installation

```bash
pnpm add @peac/protocol
```

## What It Does

`@peac/protocol` is Layer 3 of the PEAC protocol stack. It provides the high-level `issue()` and `verifyLocal()` APIs for creating and verifying signed interaction receipts in the Interaction Record format. It handles schema validation, kernel constraint enforcement, JOSE hardening, strictness profiles, policy binding, and structured error reporting.

## How Do I Use It?

### Issue a signed receipt

```typescript
import { issue, generateKeypair } from '@peac/protocol';

const { privateKey, publicKey } = await generateKeypair();

const result = await issue({
  iss: 'https://example.com',
  kind: 'evidence',
  type: 'org.peacprotocol/commerce',
  privateKey,
  kid: 'key-1',
  pillars: ['commerce'],
  extensions: {
    'org.peacprotocol/commerce': {
      rail: 'stripe',
      amount_minor: '1000',
      currency: 'USD',
      event: 'authorization',
    },
  },
});

console.log(result.jws); // compact JWS string
```

The optional `actor` and `representation` claims are options of the same name. `issue()` validates their shape before signing, and `verifyLocal()` validates it again. Neither evaluates the proof that `actor.proof_ref` points to.

### Verify a receipt locally

```typescript
import { verifyLocal } from '@peac/protocol';

const result = await verifyLocal(jws, publicKey, {
  issuer: 'https://example.com',
  strictness: 'strict',
});

if (result.valid) {
  console.log(result.claims.type); // 'org.peacprotocol/commerce'
  console.log(result.claims.kind); // 'evidence'
  console.log(result.kid); // 'key-1'
  console.log(result.warnings); // VerificationWarning[]
  console.log(result.policy_binding); // 'unavailable' | 'verified'
} else {
  console.log(result.code); // e.g., 'E_INVALID_SIGNATURE'
  console.log(result.message);
}
```

### Verify with policy binding

```typescript
import { verifyLocal, computePolicyDigestJcs } from '@peac/protocol';

const policyDoc = { rules: [{ action: 'allow', resource: '/api/*' }] };
const digest = await computePolicyDigestJcs(policyDoc);

const result = await verifyLocal(jws, publicKey, {
  policyDigest: digest,
});

if (result.valid) {
  console.log(result.policy_binding); // 'verified' if receipt policy matches
}
```

### Verify with JWKS discovery

```typescript
import { verifyLocal } from '@peac/protocol';

// 1. Resolve issuer's /.well-known/peac-issuer.json -> jwks_uri -> public key
// 2. Pass the resolved key to verifyLocal()
const result = await verifyLocal(jws, resolvedPublicKey, {
  issuer: 'https://api.example.com',
});

if (result.valid) {
  console.log(result.claims.iss);
}
```

## Network Fetches

`verifyLocal()` makes no network calls. The functions that do fetch (key resolution, pointer fetch, `ssrfSafeFetch`, and the discovery helpers `fetchIssuerConfig` and `fetchPolicyManifest`) go through `ssrfSafeFetch`, which applies these checks:

- **URL:** HTTPS only. A URL whose port is on the WHATWG Fetch [bad-port list](https://fetch.spec.whatwg.org/#port-blocking) is refused before any name lookup, on every runtime.
- **Resolved address (Node.js, Bun and Deno 2):** the host name is resolved once, every address in the answer must be a global unicast address, and the connection is made only to those addresses. Where the runtime's `fetch()` resolves the name (browsers, edge runtimes such as Cloudflare Workers and Vercel Edge, also when they expose Node.js compatibility, and Deno without `process.getBuiltinModule`), only the URL is checked, including IP-literal hosts. A Node.js process whose `navigator.userAgent` is set to `Cloudflare-Workers` is taken for Cloudflare Workers and gets only the URL check. An address under a network-specific NAT64 prefix (other than `64:ff9b::/96`) is treated as a global IPv6 address, even when it embeds a private IPv4 address.
- **Redirects:** key resolution and pointer fetch follow none (`ssrfSafeFetch` follows redirects only when a caller passes `allowRedirects: true`; the default is `VERIFIER_NETWORK.allowRedirects`, which is `false`). The discovery helpers follow up to three redirects, as `docs/specs/PEAC-ISSUER.md` section 9.2 describes: every hop gets the same checks as the first request, https-to-http is refused, and `fetchIssuerConfig` still requires the config's `issuer` to be the requested issuer.
- **Size and time:** a size cap and a deadline cover the whole response body. `fetchIssuerConfig` uses 64 KiB, 10,000 ms for the whole fetch (lookups, every redirect hop and the body) and 5,000 ms to establish each connection on Node.js, Bun and Deno 2; `fetchPolicyManifest` uses 256 KiB and 5,000 ms for the whole of each of its two fetches; key resolution uses 64 KiB and 5,000 ms per request and refuses a response whose HTTP status is not 2xx.

On Deno 2, these fetches query the DNS resolver and then connect to the checked IP address, and Deno applies `--allow-net` to both. List the resolver's address and the issuers' IP addresses; host names alone are not enough.

A refused discovery fetch throws an `Error` whose message names the reason, for example `private_ip`, `too_many_redirects`, `scheme_downgrade`, `response_too_large` or `timeout`. On Node.js these fetches connect directly to the checked addresses; they do not use `HTTP_PROXY` / `HTTPS_PROXY`, an undici global dispatcher, or a replaced `globalThis.fetch`. See [Resource limits](https://github.com/peacprotocol/peac/blob/main/docs/specs/RESOURCE-LIMITS.md) for how this compares with `@peac/jwks-cache` and `@peac/net-node`.

## Integrates With

- `@peac/kernel` (Layer 0): Constants, types, and error codes
- `@peac/schema` (Layer 1): Zod schemas and claim validation
- `@peac/crypto` (Layer 2): Ed25519 signing and JWS creation (re-exported for convenience)
- `@peac/mcp-server` (Layer 5): MCP tool server built on this package
- All `@peac/adapter-*` and `@peac/mappings-*` packages (Layer 4)

## For Agent Developers

If you are building an AI agent or MCP server that needs signed interaction receipts:

- Start with [`@peac/mcp-server`](https://www.npmjs.com/package/@peac/mcp-server) for a ready-to-use MCP tool server
- Use `issue()` to create receipts and `verifyLocal()` to verify them when you have the public key
- Common crypto utilities (`generateKeypair`, `base64urlEncode`, `sha256Hex`, `verify`) are re-exported from `@peac/crypto` so a single import is sufficient for most workflows
- See the [llms.txt](https://github.com/peacprotocol/peac/blob/main/llms.txt) for a concise overview

## License

Apache-2.0

---

PEAC Protocol is an open source project stewarded by Originary and community contributors.

[Docs](https://www.peacprotocol.org) | [GitHub](https://github.com/peacprotocol/peac) | [Originary](https://www.originary.xyz)
