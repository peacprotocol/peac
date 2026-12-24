# PEAC Protocol Quickstart

## Issue and Verify a Receipt

```typescript
import { generateKeypair } from '@peac/crypto';
import { issue, verifyLocal } from '@peac/protocol';

// 1. Generate Ed25519 keypair
const { publicKey, privateKey } = await generateKeypair();

// 2. Issue a signed receipt (Interaction Record format)
const { jws } = await issue({
  iss: 'https://api.example.com',
  kind: 'evidence',
  type: 'org.peacprotocol/payment',
  extensions: {
    'org.peacprotocol/commerce': {
      payment_rail: 'stripe',
      amount_minor: '1000',
      currency: 'USD',
    },
  },
  privateKey,
  kid: 'demo-key',
});

// 3. Verify the receipt offline (no network calls)
const result = await verifyLocal(jws, publicKey);
console.log('Valid:', result.valid);
```

## Run the Hello-World Example

```bash
git clone https://github.com/peacprotocol/peac.git
cd peac && pnpm install && pnpm build
cd examples/hello-world
pnpm exec tsx demo.ts
```

Expected output:

```text
Receipt JWS: eyJhbGciOiJFZERTQSIsInR5cCI6ImludGVyYWN0aW9uLXJl...
Valid: true
Issuer: https://api.example.com
Kind: evidence
Type: org.peacprotocol/payment
```

## MCP Server

Run the MCP server to verify, inspect, decode, issue, and bundle receipts:

```bash
npx -y @peac/mcp-server --help
```

Read-only operations (verify, inspect, decode) require no configuration. Issuance requires an Ed25519 key via `--issuer-key`.

## Installation

```bash
# Install core packages
pnpm add @peac/crypto @peac/protocol

# Or clone the monorepo for all examples
git clone https://github.com/peacprotocol/peac.git
cd peac
pnpm install && pnpm build
```

## Key Concepts

- **Receipt:** A signed JWS (`interaction-record+jwt`) proving what terms applied and what happened
- **Kind:** `evidence` (records what happened) or `challenge` (requests proof from a peer)
- **Type:** Reverse-DNS identifier for what the receipt represents (e.g., `org.peacprotocol/payment`)
- **Extensions:** Typed data groups (commerce, access, identity, etc.) carrying domain-specific evidence
- **Offline verification:** Receipts verify with just the public key; no network calls required

## SSRF Protection

The verifier and networking layer include SSRF protection by default:

- **HTTPS only** (`@peac/jwks-cache` permits plain HTTP for `localhost` names only with its development `allowLocalhost` option)
- **Private and special-purpose address blocking**: on Node.js, Bun and Deno 2 every address a host name resolves to is checked before connecting; where the runtime's `fetch()` resolves names (edge runtimes, browsers), only the URL is checked
- **Bad ports refused**: ports on the WHATWG Fetch bad-port list (`@peac/protocol`, `@peac/jwks-cache`)
- **Size limits** on every response body (for example 64 KiB for issuer configuration, 256 KiB for `peac.txt`)
- **Timeout limits** covering the whole response (5,000 ms for verifier fetches, 10,000 ms for `fetchIssuerConfig`)
- **Redirects**: none for key and pointer fetches in `@peac/protocol` and `@peac/jwks-cache`; up to three, each checked like the first request, for the `@peac/protocol` discovery helpers

See [Resource limits](specs/RESOURCE-LIMITS.md) for the detail per package and runtime.

## Next Steps

- See [examples/](https://github.com/peacprotocol/peac/tree/main/examples) for 30 runnable examples
- Read [PROTOCOL-BEHAVIOR.md](specs/PROTOCOL-BEHAVIOR.md) for normative protocol specification
- Read [WIRE-0.2.md](specs/WIRE-0.2.md) for the current Interaction Record format specification
- See [Error Handling](errors.md) for RFC 9457 Problem Details
- Review [Architecture](ARCHITECTURE.md) for package layering
