# Regulatory audit trail

> **Outcome:** Build a portable, signed audit trail that a reviewer can verify offline. Each record carries the decision that the runtime reported, with digests of the policy and the configuration in force. The trail can support work on EU AI Act Annex IV, the NIST AI RMF, and ISO/IEC 42001.
>
> **Audience:** Compliance / audit lead, or platform operator preparing for audit.
>
> **Time:** About 15 minutes.

## The problem

A reviewer of an AI system may need to know what the system did, which policy was in force at the time, and whether the records can still be checked when the original runtime is offline. These questions can come up in technical documentation under EU AI Act Annex IV, in risk management that follows the NIST AI RMF, and in an AI management system under ISO/IEC 42001. How far a log answers them depends on the logging system.

A PEAC record carries the reported decision, a policy digest, and a configuration digest in one signed artifact. A bundle keeps the records together with the public keys and the policy, so they can be verified later without the runtime.

The records can be one input to that work. Your organization is responsible for determining which framework applies and what evidence it calls for.

## What you'll use

PEAC packages:

- `@peac/protocol`: issuance, policy digests, and offline verification.
- `@peac/audit`: bundle creation and verification.
- `@peac/cli`: `peac reconcile`.

Optional adjacent systems: a policy store (URI + version + digest), a config store (URI + digest), an identity layer (DID or HTTPS issuer).

Prerequisites: Node 22.13+, pnpm 8+.

## Step-by-step

The code blocks in steps 2 to 6 form one ES module. Copy them in order into `audit-trail.mjs`, then run `node audit-trail.mjs`.

1. Install the packages in a new folder:

   ```bash
   pnpm add @peac/protocol @peac/audit @peac/cli
   ```

2. Issue one record per decision, bound to the policy and the configuration in force. `org.peacprotocol/access-decision` is a registered type, and its `org.peacprotocol/access` extension holds the resource, the action, and the decision. The configuration digest goes into an extension group under a domain you control. The values below are examples:

   ```typescript
   import {
     computeJsonDocumentDigestJcs,
     computePolicyDigestJcs,
     generateKeypair,
     issue,
   } from '@peac/protocol';

   // The policy and the configuration in force, as JSON documents.
   const policy = {
     version: '2026-12-01',
     rules: [
       { resource: 'crm/contacts', action: 'read', decision: 'allow' },
       { resource: 'payments/transfers', action: 'create', decision: 'deny' },
     ],
   };
   const config = { model: 'example-model', max_tool_calls: 5 };

   const policyDigest = await computePolicyDigestJcs(policy);
   const configDigest = await computeJsonDocumentDigestJcs(config);

   // The decisions that the runtime reported.
   const decisions = [
     {
       occurred_at: '2026-12-23T09:30:00Z',
       access: { resource: 'crm/contacts', action: 'read', decision: 'allow' },
     },
     {
       occurred_at: '2026-12-23T09:31:00Z',
       access: { resource: 'payments/transfers', action: 'create', decision: 'deny' },
     },
   ];

   // In production, load the signing key from your key store.
   const { privateKey, publicKey } = await generateKeypair();
   const kid = 'runtime-key-2026';
   const issuer = 'https://runtime.example.com';

   const records = [];
   for (const { occurred_at, access } of decisions) {
     const { jws } = await issue({
       iss: issuer,
       kind: 'evidence',
       type: 'org.peacprotocol/access-decision',
       pillars: ['access'],
       occurred_at,
       policy: {
         uri: 'https://runtime.example.com/policies/enterprise',
         version: policy.version,
         digest: policyDigest,
       },
       extensions: {
         'org.peacprotocol/access': access,
         'com.example/runtime-config': { config_digest: configDigest },
       },
       privateKey,
       kid,
     });
     records.push(jws);
   }
   ```

3. Verify a record against the policy document you expect:

   ```typescript
   import { verifyLocal } from '@peac/protocol';

   const result = await verifyLocal(records[0], publicKey, { issuer, policyDigest });
   if (!result.valid) throw new Error(result.code);
   console.log('policy binding:', result.policy_binding);
   console.log('warnings:', result.warnings.map((w) => w.code).join(', '));

   // The same record against another version of the policy.
   const otherDigest = await computePolicyDigestJcs({ ...policy, version: '2026-12-15' });
   const other = await verifyLocal(records[0], publicKey, { issuer, policyDigest: otherDigest });
   console.log('other policy version:', other.valid ? 'accepted' : other.code);
   ```

   `policy_binding` is `verified` when the two digests match, and `unavailable` when the record or the call has no policy digest. When the digests differ, verification fails with `E_POLICY_BINDING_FAILED`. The warning `unknown_extension_preserved` points to the `com.example/runtime-config` group: it is covered by the signature, and its content is yours to define.

4. Build a signed audit bundle with the records, the public keys, and the policy:

   ```typescript
   import { createDisputeBundle } from '@peac/audit';
   import { base64urlEncode } from '@peac/protocol';
   import { writeFile } from 'node:fs/promises';

   const jwks = {
     keys: [
       { kty: 'OKP', crv: 'Ed25519', alg: 'EdDSA', use: 'sig', kid, x: base64urlEncode(publicKey) },
     ],
   };
   const bundle = await createDisputeBundle({
     kind: 'audit',
     refs: [{ type: 'audit_case', id: 'audit-2026-q4' }],
     created_by: issuer,
     receipts: records,
     keys: jwks,
     policy: JSON.stringify(policy, null, 2),
     signing_key: privateKey,
     signing_kid: kid,
   });
   if (!bundle.ok) throw new Error(bundle.error.code);
   await writeFile('runtime.peac-bundle', bundle.value);
   ```

   Archive the configuration document with the bundle, so a reviewer can recompute its digest.

5. Verify the bundle later, with the runtime offline:

   ```typescript
   import { readDisputeBundle, verifyBundle } from '@peac/audit';
   import { readFile } from 'node:fs/promises';

   const file = await readFile('runtime.peac-bundle');

   // Checks the file hashes, the bundle signature, and each record signature
   // with the keys in the bundle.
   const report = await verifyBundle(file, { offline: true });
   if (!report.ok) throw new Error(report.error.code);
   console.log(report.value.auditor_summary.headline);
   console.log('bundle signature valid:', report.value.bundle_signature.valid);
   if (report.value.summary.invalid > 0 || !report.value.bundle_signature.valid) {
     throw new Error('bundle check failed');
   }

   const opened = await readDisputeBundle(file);
   if (!opened.ok) throw new Error(opened.error.code);

   // The key and the policy that the reviewer obtained from the issuer directly.
   // This example reuses the values from step 2.
   const issuerKey = publicKey;
   const expectedPolicyDigest = await computePolicyDigestJcs(policy);

   for (const jws of opened.value.receipts.values()) {
     const checked = await verifyLocal(jws, issuerKey, {
       issuer,
       policyDigest: expectedPolicyDigest,
     });
     if (!checked.valid) throw new Error(checked.code);
     console.log(checked.claims.occurred_at, 'policy binding:', checked.policy_binding);
   }
   ```

   `verifyBundle` uses the keys in the bundle. To confirm the issuer, verify the records with a key obtained from the issuer directly, as the loop does. Neither check shows that the bundle holds every record.

6. Reconcile two bundles, for example the runtime's bundle and a reviewer's own copy. This block writes the second bundle, with only the first record in it:

   ```typescript
   const reviewerCopy = await createDisputeBundle({
     kind: 'audit',
     created_by: 'https://reviewer.example.com',
     receipts: [records[0]],
     keys: jwks,
   });
   if (!reviewerCopy.ok) throw new Error(reviewerCopy.error.code);
   await writeFile('reviewer.peac-bundle', reviewerCopy.value);
   ```

   After the module has run, compare the two files:

   ```bash
   pnpm exec peac reconcile runtime.peac-bundle reviewer.peac-bundle
   ```

   The command compares records; step 5 verifies them.

## Evidence of output

The module prints:

```text
policy binding: verified
warnings: unknown_extension_preserved
other policy version: E_POLICY_BINDING_FAILED
2/2 receipts valid
bundle signature valid: true
2026-12-23T09:30:00Z policy binding: verified
2026-12-23T09:31:00Z policy binding: verified
```

`peac reconcile` prints:

```text
PEAC Reconciliation Report
==========================

Generated: 2026-12-23T09:37:53.792Z
Bundles: runtime.peac-bundle, reviewer.peac-bundle
Total receipts: 3
Merged receipts: 2
Conflicts: 0

No conflicts detected. Bundles merge cleanly.
```

`Total receipts` counts the records in both files, and `Merged receipts` counts the distinct ones. Here the second record is only in the runtime's bundle. A conflict is one record ID from one issuer with different content.

To see the signed claims of the first record, add this line to the module:

```typescript
console.log(JSON.stringify(result.claims, null, 2));
```

```json
{
  "peac_version": "0.2",
  "kind": "evidence",
  "type": "org.peacprotocol/access-decision",
  "iss": "https://runtime.example.com",
  "iat": 1798018673,
  "jti": "01a2a243-ab1f-7a66-b025-4380ccb5760d",
  "pillars": ["access"],
  "policy": {
    "digest": "sha256:a764231c0d0f7da520e740e925cffc4df029f59f002ed3ab62467319eb9dac7e",
    "uri": "https://runtime.example.com/policies/enterprise",
    "version": "2026-12-01"
  },
  "occurred_at": "2026-12-23T09:30:00Z",
  "extensions": {
    "org.peacprotocol/access": {
      "resource": "crm/contacts",
      "action": "read",
      "decision": "allow"
    },
    "com.example/runtime-config": {
      "config_digest": "sha256:6df27133b75023b823666ddc9375dc55c465f91185b687cea261245be1c87509"
    }
  }
}
```

A `verified` policy binding shows that the issuer bound the record to that exact policy document. How the runtime applied the policy is outside what the record states.

## Validated with

From a clone of the repository:

```bash
pnpm install && pnpm build
pnpm --filter @peac/protocol test
pnpm --filter @peac/audit test
pnpm --filter @peac/cli test
```

The `@peac/protocol` test suite covers the policy-binding result, the `@peac/audit` test suite covers bundle creation, reading, and verification, and the `@peac/cli` test suite covers `peac reconcile`.

## Where to go from here

- [`docs/compliance/`](../compliance/README.md): mappings from PEAC artifacts to EU AI Act Annex IV and ISO/IEC 42001 Clause 8.
- [`docs/governance/`](../governance/): mappings to the NIST AI RMF and other frameworks.
- [`docs/ARTIFACTS.md`](../ARTIFACTS.md#bundle): what a bundle contains.
- [`docs/specs/WIRE-0.2.md`](../specs/WIRE-0.2.md#11-policy-binding): policy digest and policy-binding result.
- [`docs/KEY-CUSTODY-AND-TENANCY.md`](../KEY-CUSTODY-AND-TENANCY.md): key custody, tenancy, and procurement detail.
- [`packages/adapters/runtime-governance/`](../../packages/adapters/runtime-governance/): records for events reported by a governance runtime.
- [`packages/cli/`](../../packages/cli/): `peac reconcile` and `peac policy`.
