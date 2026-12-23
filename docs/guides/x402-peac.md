# x402 + PEAC Integration Guide

This guide explains how to integrate PEAC receipts with x402 HTTP 402 payment flows.

**Live demo:** [x402.peacprotocol.org](https://x402.peacprotocol.org) | [Visual demo repo](https://github.com/peacprotocol/peac-x402-receipts-demo)

## Overview

[x402](https://x402.org) is an open standard for HTTP 402 payments; its Signed Offers and Receipts extension defines payment-native signed artifacts. PEAC signs portable, offline-verifiable interaction records that reference the payment:

| Layer    | What It Does                                                            |
| -------- | ----------------------------------------------------------------------- |
| **x402** | Defines the payment flow and payment-native signed offers/receipts      |
| **PEAC** | References the payment in a portable, offline-verifiable, signed record |

Together they enable:

- Instant payments via crypto rails
- Offline-verifiable payment and delivery artifacts
- Audit trail with payment evidence

## Quick Start

### 1. Install

```bash
pnpm add @peac/protocol @peac/crypto @peac/rails-x402
```

### 2. Issue a Receipt After Payment

Check that the settlement response says `success: true` and names a transaction before you record a settlement. With the `auth-capture` scheme and deferred capture, a success reports held funds, not a charge. With the `clearing` scheme, it reports an offchain preconfirmation, not ledger finality.

```typescript
import { issue } from '@peac/protocol';

const { jws } = await issue({
  iss: 'https://your-api.com',
  kind: 'evidence',
  type: 'org.peacprotocol/payment',
  pillars: ['commerce'],
  extensions: {
    'org.peacprotocol/commerce': {
      payment_rail: 'x402',
      amount_minor: '10000', // 0.01 USDC (6 decimals)
      currency: 'USDC',
      asset: 'USDC',
      env: 'live',
      event: 'settlement',
      reference: `x402_${txHash}`, // caller-assigned reference; e.g. bind the x402 transaction hash
    },
  },
  privateKey,
  kid: 'your-key-id',
});

// Set the PEAC-Receipt header in your response
response.setHeader('PEAC-Receipt', jws);
```

> The `org.peacprotocol/commerce` extension is strict: it carries only `payment_rail`, `amount_minor`,
> `currency`, `asset`, `reference`, `env`, and `event`. x402-specific transaction details such as `network`,
> transaction hash, and recipient are not commerce fields. Preserve them through the x402 mapping path, for
> example `@peac/adapter-x402`'s record-mapping helpers (`toPeacRecord`), which normalize x402-specific fields
> into the record evidence instead of adding them to the commerce extension. `toPeacRecord` returns an unsigned
> object that keeps the native artifacts unchanged; `issue()` signs a record.

### 3. Verify a Receipt

```typescript
import { verifyLocal } from '@peac/protocol';

// issuerPublicKey: the issuer's Ed25519 public key (32 bytes)
const result = await verifyLocal(receiptJws, issuerPublicKey, {
  issuer: 'https://your-api.com',
});

if (result.valid) {
  console.log('Record verified:', result.claims.extensions?.['org.peacprotocol/commerce']);
} else {
  console.error('Invalid receipt:', result.code, result.message);
}
```

## HTTP Flow

```
Client                              Server
  |                                    |
  | 1. GET /resource                   |
  |----------------------------------->|
  |                                    |
  | 2. 402 Payment Required            |
  |    PAYMENT-REQUIRED: eyJ4NDAy...   |
  |    PEAC-Issuer: https://...        |
  |<-----------------------------------|
  |                                    |
  | 3. Pay via x402 SDK                |
  |----------------------------------->|
  |                                    |
  | 4. 200 OK                          |
  |    PEAC-Receipt: eyJ0eXAi...       |
  |<-----------------------------------|
  |                                    |
  | 5. Verify receipt offline          |
```

### 402 Response Headers (x402 v2)

```http
HTTP/1.1 402 Payment Required
Content-Type: application/problem+json
PAYMENT-REQUIRED: eyJ4NDAyVmVyc2lvbiI6MiwiZXJyb3IiOiJQQVlNRU5ULVNJR05BVFVSRSBoZWFkZXIgaXMgcmVxdWlyZWQiLCJyZXNvdXJjZSI6eyJ1cmwiOiJodHRwczovL2FwaS5leGFtcGxlLmNvbS9wcmVtaXVtLWRhdGEiLCJkZXNjcmlwdGlvbiI6IkFjY2VzcyB0byBwcmVtaXVtIG1hcmtldCBkYXRhIiwibWltZVR5cGUiOiJhcHBsaWNhdGlvbi9qc29uIn0sImFjY2VwdHMiOlt7InNjaGVtZSI6ImV4YWN0IiwibmV0d29yayI6ImVpcDE1NTo4NDUzMiIsImFtb3VudCI6IjEwMDAwIiwiYXNzZXQiOiIweDAzNkNiRDUzODQyYzU0MjY2MzRlNzkyOTU0MWVDMjMxOGYzZENGN2UiLCJwYXlUbyI6IjB4MjA5NjkzQmM2YWZjMEM1MzI4YkEzNkZhRjAzQzUxNEVGMzEyMjg3QyIsIm1heFRpbWVvdXRTZWNvbmRzIjo2MCwiZXh0cmEiOnsibmFtZSI6IlVTREMiLCJ2ZXJzaW9uIjoiMiJ9fV19
PEAC-Issuer: https://your-api.com
```

The `PAYMENT-REQUIRED` value is Base64-encoded JSON. It decodes to an object with an `accepts` list:

```json
{
  "x402Version": 2,
  "error": "PAYMENT-SIGNATURE header is required",
  "resource": {
    "url": "https://api.example.com/premium-data",
    "description": "Access to premium market data",
    "mimeType": "application/json"
  },
  "accepts": [
    {
      "scheme": "exact",
      "network": "eip155:84532",
      "amount": "10000",
      "asset": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
      "maxTimeoutSeconds": 60,
      "extra": { "name": "USDC", "version": "2" }
    }
  ]
}
```

### 200 Response with Receipt

```http
HTTP/1.1 200 OK
Content-Type: application/json
PEAC-Receipt: eyJ0eXAiOiJpbnRlcmFjdGlvbi1yZWNvcmQrand0IiwiYWxnIjoiRWREU0EiLCJraWQiOiJ5b3VyLWtleS1pZCJ9...
```

## x402 v2 Dialect

The `@peac/rails-x402` package detects x402 v1 or v2 from the headers:

```typescript
import { detectDialect } from '@peac/rails-x402';

// 'v2' when any v2 header is present, otherwise 'v1'
const dialect = detectDialect(responseHeaders);
```

### Header Differences

| v1                       | v2 Header           |
| ------------------------ | ------------------- |
| 402 response body (JSON) | `PAYMENT-REQUIRED`  |
| `X-PAYMENT`              | `PAYMENT-SIGNATURE` |
| `X-PAYMENT-RESPONSE`     | `PAYMENT-RESPONSE`  |

The value of each header in this table is Base64-encoded JSON.

## Common CAIP-2 identifiers

These are the CAIP-2 network identifiers commonly seen in x402 offers. PEAC
term-matches `network` as an opaque string and does not maintain a closed
allowlist of networks.

| Network           | CAIP-2 ID                                 |
| ----------------- | ----------------------------------------- |
| Base Mainnet      | `eip155:8453`                             |
| Base Sepolia      | `eip155:84532`                            |
| Polygon Mainnet   | `eip155:137`                              |
| Avalanche Mainnet | `eip155:43114`                            |
| Avalanche Fuji    | `eip155:43113`                            |
| Solana Mainnet    | `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp` |
| Solana Devnet     | `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1` |

Solana CAIP-2 identifiers use the genesis-block hash prefix per
[CAIP-2](https://chainagnostic.org/CAIPs/caip-2); the plain-label forms
`solana:mainnet` and `solana:devnet` are not canonical.

## Payment schemes

Upstream x402 specifies five payment schemes as of December 22, 2026: `exact`
(single-shot fixed amount), `upto` (usage-based with an authorized maximum),
`batch-settlement`, `auth-capture`, and `clearing`. PEAC has fixtures for
`exact` and `upto` only. PEAC is scheme-agnostic: the adapter preserves the `scheme` identifier verbatim and
term-matches it alongside `network`, `asset`, `payTo`, and `amount` without
interpreting scheme-specific semantics.

PEAC's role for any x402 scheme, stated precisely:

- **Preserves and surfaces** the `scheme` string identifier in the
  interaction record (available at `proofs.x402.offer` for both v1 and v2, and
  at `evidence.scheme` for v2)
- **Term-matches** required fields already present in the signed artifact
- **Does NOT enforce** scheme-specific invariants such as single-use
  authorization, time bounds, recipient binding, facilitator binding, or
  max-vs-actual settlement correctness

Those invariants are the x402 scheme layer's responsibility and are enforced
on-chain or by the facilitator, not by PEAC.

For the authoritative compatibility matrix that distinguishes three truth
surfaces — upstream x402 protocol, upstream facilitator and SDK state, and
PEAC-tested behavior — see
[`docs/compatibility/x402-scheme-coverage.md`](../compatibility/x402-scheme-coverage.md).
The normative specification is
[`docs/specs/X402-PROFILE.md § 3.0`](../specs/X402-PROFILE.md).

## Discovery with peac.txt

Publish payment terms at `/.well-known/peac.txt`:

```yaml
version: 'peac-policy/0.1'
usage: conditional

receipts: required
rate_limit: 1000/hour

# minor units: 0.50 USD
price: 50
currency: USD
payment_methods: [x402]
payment_networks: [eip155:8453, solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp]

negotiate: https://your-api.com/negotiate
```

## Receipt Structure

Decoded payload of the record issued in the quick start (its JWS header carries `"typ": "interaction-record+jwt"`):

```json
{
  "peac_version": "0.2",
  "kind": "evidence",
  "type": "org.peacprotocol/payment",
  "iss": "https://your-api.com",
  "iat": 1703001234,
  "jti": "018c7c5e-1c4e-7d6b-9a52-3f1f0c2b7a10",
  "pillars": ["commerce"],
  "extensions": {
    "org.peacprotocol/commerce": {
      "payment_rail": "x402",
      "amount_minor": "10000",
      "currency": "USDC",
      "asset": "USDC",
      "env": "live",
      "event": "settlement",
      "reference": "x402_0xabc..."
    }
  }
}
```

## Verification Strategies

### At Request Time (Server)

```typescript
app.use(async (req, res, next) => {
  const receipt = req.get('PEAC-Receipt');

  if (!receipt) {
    return res.status(402).json({
      type: 'https://www.peacprotocol.org/errors/payment-required',
      title: 'Payment Required',
      status: 402,
    });
  }

  const result = await verifyLocal(receipt, issuerPublicKey, { issuer: 'https://your-api.com' });
  if (!result.valid) {
    return res.status(401).json({
      type: 'https://www.peacprotocol.org/errors/invalid-receipt',
      title: 'Invalid Receipt',
      status: 401,
    });
  }

  res.locals.receipt = result.claims;
  next();
});
```

### Offline (Client)

```typescript
import { verify } from '@peac/crypto';

// Client can verify without network calls
const { valid, payload } = await verify<any>(receiptJws, issuerPublicKey);

if (valid) {
  console.log('Receipt is valid');
  const commerce = payload.extensions['org.peacprotocol/commerce'];
  console.log('Amount:', commerce.amount_minor, commerce.currency);
  console.log('Issued:', new Date(payload.iat * 1000));
}
```

### Audit (Later)

Receipts can be stored and verified later for audit purposes:

```typescript
// Store receipt with request log
await db.insert('audit_log', {
  request_id: requestId,
  receipt_jws: receiptJws,
  timestamp: new Date(),
});

// Verify during audit
const receipts = await db.query('SELECT receipt_jws FROM audit_log WHERE ...');
for (const { receipt_jws } of receipts) {
  const result = await verifyLocal(receipt_jws, issuerPublicKey, {
    issuer: 'https://your-api.com',
  });
  // Check validity, amounts, timing, etc.
}
```

## Example: Express Server

```typescript
import express from 'express';
import { issue } from '@peac/protocol';
import { generateKeypair } from '@peac/crypto';

const app = express();
const { privateKey } = await generateKeypair();

// Your x402 facilitator, for example https://x402.org/facilitator (testnet)
const facilitatorUrl = process.env.FACILITATOR_URL;

const paymentRequirements = {
  scheme: 'exact',
  network: 'eip155:84532', // Base Sepolia
  amount: '10000', // 0.01 USDC (6 decimals)
  asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', // USDC on Base Sepolia
  payTo: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C', // your receiving address
  maxTimeoutSeconds: 60,
  extra: { name: 'USDC', version: '2' },
};

const toHeader = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64');

// `/verify` and `/settle` take the same request body
const callFacilitator = async (path: '/verify' | '/settle', paymentPayload: unknown) => {
  const response = await fetch(`${facilitatorUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      x402Version: 2,
      paymentPayload,
      paymentRequirements,
    }),
  });
  return response.json();
};

app.get('/premium', async (req, res) => {
  const payment = req.get('PAYMENT-SIGNATURE');

  if (!payment) {
    const paymentRequired = {
      x402Version: 2,
      error: 'PAYMENT-SIGNATURE header is required',
      resource: { url: 'https://your-api.com/premium' },
      accepts: [paymentRequirements],
    };
    return res.status(402).set('PAYMENT-REQUIRED', toHeader(paymentRequired)).json({
      type: 'https://www.peacprotocol.org/errors/payment-required',
      title: 'Payment Required',
    });
  }

  let paymentPayload: unknown;
  try {
    paymentPayload = JSON.parse(Buffer.from(payment, 'base64').toString('utf8'));
  } catch {
    return res.status(400).json({ error: 'PAYMENT-SIGNATURE is not Base64-encoded JSON' });
  }

  // Default flow of `exact`: verify, run the resource, settle, respond
  const verification = (await callFacilitator('/verify', paymentPayload)) as { isValid: boolean };
  if (verification.isValid !== true) {
    return res.status(402).json({ error: 'Payment not valid' });
  }

  const content = { data: 'Premium content' };

  // Settle the payment and read the settlement response
  const settlement = (await callFacilitator('/settle', paymentPayload)) as {
    success: boolean;
    transaction: string;
  };
  res.set('PAYMENT-RESPONSE', toHeader(settlement));

  // Issue after settlement is confirmed
  if (settlement.success !== true || !settlement.transaction) {
    return res.status(402).json({ error: 'Payment not settled' });
  }

  const { jws } = await issue({
    iss: 'https://your-api.com',
    kind: 'evidence',
    type: 'org.peacprotocol/payment',
    pillars: ['commerce'],
    extensions: {
      'org.peacprotocol/commerce': {
        payment_rail: 'x402',
        amount_minor: paymentRequirements.amount,
        currency: 'USDC',
        asset: 'USDC',
        env: 'test',
        event: 'settlement',
        reference: `x402_${settlement.transaction}`,
      },
    },
    privateKey,
    kid: 'your-key-id',
  });

  res.set('PEAC-Receipt', jws).json(content);
});
```

## Resources

- **Live demo:** [x402.peacprotocol.org](https://x402.peacprotocol.org)
- **x402 spec:** [x402.org](https://x402.org)
- **Example code:** [examples/x402-node-server](../../examples/x402-node-server)
- **Stripe x402 crypto demo:** `pnpm --filter @peac/example-stripe-x402-crypto demo` ([source](../../examples/stripe-x402-crypto/demo.ts) | [profile](../profiles/stripe-x402-machine-payments.md))
- **Package (x402):** [@peac/rails-x402](../../packages/rails/x402)
- **Package (Stripe):** [@peac/rails-stripe](../../packages/rails/stripe)
