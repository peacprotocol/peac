# Commerce evidence bundle

> **Outcome:** Build a portable, signed bundle of commerce observations across x402, ACP, and paymentauth / MPP so auditors, counterparties, or downstream settlement systems can verify what each rail attested — without PEAC synthesizing payment finality.
>
> **Audience:** Agentic commerce operator.
>
> **Time:** About 10 minutes from a clean clone.

## The problem

A single agentic commerce flow may cross several systems: an x402 offer and settlement proof, an ACP delegated-payment session, a paymentauth / MPP payment-attempt and settlement, maybe a Stripe SPT observation. Each system emits its own attestation. An auditor, counterparty, or downstream reconciler needs the **observations** in a portable, signed, verifiable form — and specifically does **not** want a PEAC record that claims finality the upstream never attested.

PEAC adapters carry each rail's attestations verbatim. A bundle composes the observations into a portable audit package. A mapper-boundary guard (`assertExplicitFinality`) refuses to emit commerce records that would synthesize payment finality from non-payment artifacts.

## What you'll use

PEAC packages:

- `@peac/adapter-core` — mapper-boundary finality guard (`assertExplicitFinality`, `MapperBoundaryError`).
- `@peac/adapter-x402` — x402 v1 and v2 settlement-proof extractor (dual-header precedence `PEAC-Receipt` > `PAYMENT-RESPONSE` > `X-PAYMENT-RESPONSE`).
- `@peac/mappings-acp` — ACP delegated-payment observation mapper (`artifact_kind` discriminator).
- `@peac/mappings-paymentauth` — paymentauth / MPP payment-attempt and settlement mappers.
- `@peac/protocol` — record issuance.
- `@peac/crypto` — key generation and the public-key JWKS the bundle travels with.
- `@peac/audit` — signed dispute-bundle builder and offline bundle verifier.

Prerequisites: Node 22+, pnpm 8+. The shipped conformance fixtures cover positive and negative vectors for each rail; no external rail is required to exercise this recipe.

## Step-by-step

1. Install dependencies:

   ```bash
   pnpm add @peac/adapter-core @peac/adapter-x402 @peac/mappings-acp @peac/mappings-paymentauth @peac/protocol @peac/crypto @peac/audit
   ```

2. Map each rail's observation, then issue one signed record per observation. The ACP and MPP mappers keep the upstream artifact verbatim under `upstream_artifact`; the x402 mapper keeps the header value under `raw_value`. The inputs below are example values. The blocks on this page run in order as one TypeScript module:

   ```typescript
   import {
     extractSettlementProofFromHeaders,
     fromX402SettlementObservation,
   } from '@peac/adapter-x402';
   import { generateKeypair } from '@peac/crypto';
   import {
     fromACPDelegatedPaymentObservation,
     type ACPDelegatedPaymentObservation,
   } from '@peac/mappings-acp';
   import { fromMPPSettlement, type MPPSettlementInput } from '@peac/mappings-paymentauth';
   import { issue } from '@peac/protocol';

   // x402: the response headers, and the entry of the `accepts` list that was paid.
   const x402ResponseHeaders = {
     'PAYMENT-RESPONSE':
       'eyJzdWNjZXNzIjp0cnVlLCJ0cmFuc2FjdGlvbiI6IjB4MTIzNDU2Nzg5MGFiY2RlZjEyMzQ1Njc4OTBhYmNkZWYxMjM0NTY3ODkwYWJjZGVmMTIzNDU2Nzg5MGFiY2RlZiIsIm5ldHdvcmsiOiJlaXAxNTU6ODQ1MzIiLCJwYXllciI6IjB4ODU3YjA2NTE5RTkxZTNBNTQ1Mzg3OTFiRGJiMEUyMjM3M2UzNmI2NiJ9',
   };
   const accepted = {
     scheme: 'exact',
     network: 'eip155:84532',
     asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
     amount: '10000', // 0.01 USDC (6 decimals)
   };

   // `PAYMENT-RESPONSE` is Base64-encoded JSON. Check that it says `success: true`
   // and names a transaction before you record a settlement.
   const proof = extractSettlementProofFromHeaders(x402ResponseHeaders).find(
     (p) => p.source === 'PAYMENT-RESPONSE'
   );
   if (!proof) throw new Error('no x402 settlement response');
   const settlement = JSON.parse(Buffer.from(proof.raw_value, 'base64').toString('utf8'));
   if (settlement.success !== true || !settlement.transaction) {
     throw new Error('x402 payment is not settled');
   }

   const x402Payment = fromX402SettlementObservation({
     proof,
     scheme: accepted.scheme,
     network: accepted.network,
     asset: accepted.asset,
     currency: 'USDC',
     amount_minor: accepted.amount,
     env: 'test',
   });

   // ACP: the upstream artifact attests an authorization, not a settlement.
   const acpObservation: ACPDelegatedPaymentObservation = {
     delegation_id: 'delegation_001',
     resource_uri: 'https://merchant.example.com/orders/42',
     principal: 'user_123',
     delegate: 'agent_456',
     payment_method_token_ref: 'token_ref_789',
     authorized_amount_minor: '2500',
     currency: 'USD',
     env: 'test',
     observed_payment_state: 'authorized',
     artifact_kind: 'authorization',
     upstream_artifact: { id: 'delegation_001', status: 'authorized' },
   };
   const acpPayment = fromACPDelegatedPaymentObservation(acpObservation).payment;

   // MPP: the upstream artifact attests a settlement.
   const mppSettlement: MPPSettlementInput = {
     settlement_id: 'settlement_001',
     currency: 'USD',
     amount_minor: '2500',
     env: 'test',
     artifact_kind: 'settlement',
     upstream_artifact: { id: 'settlement_001', status: 'settled' },
   };
   const mppPayment = fromMPPSettlement(mppSettlement);

   const { privateKey, publicKey } = await generateKeypair();
   const kid = 'commerce-evidence-key-2026';

   // `payment.amount` is a number and is exact only up to 2^53 - 1, so the record
   // takes the amount from the source string.
   const issueRecord = async (
     payment: ReturnType<typeof fromMPPSettlement>,
     amountMinor: string
   ) => {
     const { commerce_event } = payment.evidence as { commerce_event: string };
     const { jws } = await issue({
       iss: 'https://commerce.example.com',
       kind: 'evidence',
       type: 'org.peacprotocol/payment',
       pillars: ['commerce'],
       extensions: {
         'org.peacprotocol/commerce': {
           payment_rail: payment.rail,
           amount_minor: amountMinor,
           currency: payment.currency,
           asset: payment.asset,
           reference: payment.reference,
           env: payment.env,
           event: commerce_event,
         },
       },
       privateKey,
       kid,
     });
     return jws;
   };

   const x402Jws = await issueRecord(
     { ...x402Payment, reference: settlement.transaction },
     accepted.amount
   );
   const acpJws = await issueRecord(acpPayment, acpObservation.authorized_amount_minor);
   const mppJws = await issueRecord(mppPayment, mppSettlement.amount_minor);
   ```

3. Attempt a finality synthesis and watch the guard refuse it:

   ```typescript
   import { COMMERCE_FINALITY_SYNTHESIS_CODE } from '@peac/adapter-core';

   try {
     // The artifact attests an authorization. It does not support a settled state.
     fromACPDelegatedPaymentObservation({ ...acpObservation, observed_payment_state: 'settled' });
   } catch (err) {
     const { code } = err as { code?: string };
     if (code !== COMMERCE_FINALITY_SYNTHESIS_CODE) throw err;
     console.log('refused:', code);
   }
   ```

4. Build a signed dispute bundle from the three records. The bundle travels with the
   public-key JWKS, so a counterparty can verify it offline without contacting the issuer:

   ```typescript
   import { createDisputeBundle, type JsonWebKeySet } from '@peac/audit';
   import { base64urlEncode } from '@peac/crypto';
   import { writeFile } from 'node:fs/promises';

   // The public half of the issuing key.
   const jwks: JsonWebKeySet = {
     keys: [
       { kty: 'OKP', crv: 'Ed25519', alg: 'EdDSA', use: 'sig', kid, x: base64urlEncode(publicKey) },
     ],
   };
   const bundleResult = await createDisputeBundle({
     refs: [{ type: 'dispute', id: 'dispute_cross_ecosystem_demo' }],
     created_by: 'https://commerce.example.com',
     receipts: [x402Jws, acpJws, mppJws],
     keys: jwks,
     // Sign the bundle itself so the counterparty can confirm its integrity offline.
     signing_key: privateKey,
     signing_kid: kid,
   });

   if (!bundleResult.ok) throw new Error(bundleResult.error.code);

   // Write the portable, signed audit package.
   await writeFile('commerce-evidence.peac-bundle', bundleResult.value);
   ```

5. Verify the bundle offline with only the bundled public key:

   ```typescript
   import { verifyBundle } from '@peac/audit';

   const report = await verifyBundle(bundleResult.value, { offline: true });
   if (!report.ok) throw new Error(report.error.code);

   const { summary } = report.value;
   console.log(`${summary.valid}/${summary.total_receipts} receipts valid`);
   console.log('recommendation:', report.value.auditor_summary.recommendation);
   ```

   To inspect the bundle's manifest and receipts without verifying them, import
   `readDisputeBundle` from `@peac/audit`.

## Evidence of output

Steps 3 and 5 print:

```text
refused: commerce.finality_synthesis_blocked
3/3 receipts valid
recommendation: valid
```

Decode `x402Jws` to see the signed payload:

```typescript
import { decode } from '@peac/crypto';

console.log(JSON.stringify(decode(x402Jws).payload, null, 2));
```

```json
{
  "peac_version": "0.2",
  "kind": "evidence",
  "type": "org.peacprotocol/payment",
  "iss": "https://commerce.example.com",
  "iat": 1797980259,
  "jti": "01a29ff9-8571-7413-85f6-3330dd0b9fb8",
  "pillars": ["commerce"],
  "extensions": {
    "org.peacprotocol/commerce": {
      "payment_rail": "x402",
      "amount_minor": "10000",
      "currency": "USDC",
      "asset": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      "reference": "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
      "env": "test",
      "event": "settlement"
    }
  }
}
```

The x402 record carries the normalized commerce fields and the transaction as its `reference`. The header value itself is not in the record: it stays in the mapper output (`x402Payment`), so keep it with the bundle if a reviewer needs the native artifact.

The ACP record carries `event: "authorization"`, because its upstream artifact attests an authorization. It does not say `settlement` unless the upstream ACP artifact attests a settlement. An attempted finality synthesis raises `MapperBoundaryError` with code `commerce.finality_synthesis_blocked`.

## Validated with

```bash
pnpm install && pnpm build
pnpm verify:examples-commerce
pnpm --filter @peac/adapter-core test
pnpm --filter @peac/adapter-x402 test
pnpm --filter @peac/mappings-acp test
pnpm --filter @peac/mappings-paymentauth test
```

The `verify:examples-commerce` workspace script runs the shipped commerce examples (`paymentauth-evidence`, `paymentauth-jsonrpc`, `acp-session-lifecycle`, `stripe-spt-evidence`, `commerce-evidence-bundle`, `x402-dual-header-read`) build-and-demo. The `@peac/adapter-core` test suite exercises `assertExplicitFinality` / `MapperBoundaryError` with representative synthesis-blocking vectors.

## Where to go from here

- [`docs/compatibility/commerce-protocol-coverage.md`](../compatibility/commerce-protocol-coverage.md) — x402 v1 / v2 Stable, MPP Experimental, ACP Beta.
- [`docs/profiles/acp-delegated-payment.md`](../profiles/acp-delegated-payment.md) — ACP profile.
- [`docs/profiles/mpp-payment-evidence.md`](../profiles/mpp-payment-evidence.md) — MPP profile.
- [`docs/specs/X402-V2-PROFILE.md`](../specs/X402-V2-PROFILE.md) — x402 v2 profile (see §8 dual-header precedence).
- [`docs/WHERE-IT-FITS.md`](../WHERE-IT-FITS.md) — PEAC vs payment rails boundary.
- [Examples `commerce-evidence-bundle`, `acp-delegated-checkout`, `mpp-payment-attempt`, `x402-upto-evidence`](../../examples/) — runnable per-rail demos.
