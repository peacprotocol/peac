# x402 + PEAC Integration Example

Demonstrates how PEAC receipts work with x402 HTTP 402 payment flows.

**Live demo:** [x402.peacprotocol.org](https://x402.peacprotocol.org) | [Visual demo repo](https://github.com/peacprotocol/peac-x402-receipts-demo)

## What This Shows

1. **Client requests** a protected resource (no receipt)
2. **Server returns 402** with simplified payment requirements
3. **Client pays** via x402 (simulated)
4. **Server issues** a signed PEAC record that names the payment
5. **Client retries** with the record in the `PEAC-Receipt` header
6. **Client verifies** the record offline

## The x402 + PEAC Stack

```
+------------------+     +------------------+
|     Client       |     |     Server       |
+------------------+     +------------------+
         |                        |
         | 1. GET /resource       |
         |----------------------->|
         |                        |
         | 2. 402 Payment-Required|
         |   (simplified header)  |
         |<-----------------------|
         |                        |
         | 3. Pay via x402        |
         |   (simulated)          |
         |----------------------->|
         |                        |
         | 4. PEAC record <jws>   |
         |<-----------------------|
         |                        |
         | 5. GET /resource       |
         |   PEAC-Receipt: <jws>  |
         |----------------------->|
         |                        |
         | 200 OK                 |
         |<-----------------------|
         |                        |
         | 6. Verify offline      |
         |   (Ed25519 JWS)        |
+------------------+     +------------------+
```

## The 402 Response in This Example

This example runs in one process and sends a simplified header, as plain JSON:

```http
HTTP/1.1 402 Payment Required
Content-Type: application/problem+json
Payment-Required: {"network":"eip155:8453","asset":"USDC","amount":"50","recipient":"0x1234567890abcdef1234567890abcdef12345678","resource":"https://api.example.com/premium/data"}
PEAC-Issuer: https://payment.example.com
```

Here `amount` is in US cents (`50` is $0.50).

This is not the x402 v2 wire format. In x402 v2, the `PAYMENT-REQUIRED` header is Base64-encoded JSON with an `accepts` list and `payTo`, and `amount` is in the smallest unit of the asset. See the [integration guide](../../docs/guides/x402-peac.md) for the x402 v2 headers.

## The PEAC Record in This Example

Decoded payload of the record that the demo issues (its JWS header carries `"typ": "interaction-record+jwt"`):

```json
{
  "peac_version": "0.2",
  "kind": "evidence",
  "type": "org.peacprotocol/payment",
  "iss": "https://payment.example.com",
  "iat": 1797980225,
  "jti": "01a29ff8-feb7-755f-b067-5ef8720fb3c4",
  "sub": "https://api.example.com/premium/data",
  "pillars": ["commerce"],
  "extensions": {
    "org.peacprotocol/commerce": {
      "payment_rail": "x402",
      "amount_minor": "50",
      "currency": "USD",
      "reference": "x402_1797980225207",
      "asset": "USDC",
      "env": "live"
    }
  }
}
```

The record carries the normalized commerce fields. The network, transaction hash, and recipient are not in it. It has no `event`: the payment is simulated, and nothing was settled.

## Prerequisites

From the repository root:

```bash
pnpm install
pnpm build
```

## Running the Demo

```bash
cd examples/x402-node-server
pnpm demo
```

Expected output:

```
=== x402 + PEAC Integration Demo ===

Resource: https://api.example.com/premium/data
Network:  eip155:8453
Price:    $0.50 USDC

1. Client requests protected resource...
   -> 402 Payment Required
   -> Network: eip155:8453
   -> Asset: USDC
   -> Amount: 50

2. Client pays via x402...
   -> Payment confirmed
   -> PEAC receipt issued (xxx chars)

3. Client retries with PEAC-Receipt header...
   -> 200 OK - Access granted!
   -> Data: {"data":"Premium content unlocked via x402 payment","accessedAt":"..."}

4. Verify record offline...
   -> Verified claims:
      iss: https://payment.example.com
      sub: https://api.example.com/premium/data
      amount_minor: 50 USD
      payment_rail: x402
      asset: USDC
   -> x402 chain context (network, tx_hash, recipient) lives upstream.

=== Demo Complete ===
```

## Key Concepts

### x402 and PEAC

- **x402** handles the payment (Base/USDC, Solana, etc.). Its signed offers and receipts are the native payment artifacts and stay authoritative.
- **PEAC** records refer to those artifacts. PEAC is not a payment rail. This demo has no real payment, so its record carries only a generated `reference`.

Together they provide:

- Instant payments via crypto rails
- Offline-verifiable receipts
- Audit trail with payment evidence

### Supported Networks (CAIP-2)

| Network        | CAIP-2 ID                                 |
| -------------- | ----------------------------------------- |
| Base Mainnet   | `eip155:8453`                             |
| Base Sepolia   | `eip155:84532`                            |
| Solana Mainnet | `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp` |
| Solana Devnet  | `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1` |

### Receipt Verification

Clients can verify receipts:

1. **At request time** - Server verifies before granting access
2. **Offline** - Client verifies signature without network calls
3. **Later** - Audit systems can verify historical receipts

## Production Integration

For production x402 + PEAC integration:

1. **Server-side:** Use `@peac/rails-x402` adapter
2. **Discovery:** Publish `/.well-known/peac.txt` with payment terms
3. **x402 SDK:** Use Coinbase x402 SDK for payment handling

See [x402.org](https://x402.org) for compatible tools and services.

## No External Dependencies

This example simulates:

- x402 payment confirmation
- PEAC receipt issuance
- Offline verification

No network calls or secrets required.
