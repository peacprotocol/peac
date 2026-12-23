# x402 Scheme Coverage in PEAC

**Snapshot date:** December 22, 2026 (upstream commit `f465cd83`), for the x402 schemes and for the Signed Offers and Receipts extension (spec version 0.6). For current
upstream status, see
[x402-foundation/x402](https://github.com/x402-foundation/x402) and the
per-facilitator docs linked below.

This document distinguishes three truth surfaces so readers can reason about
where a given capability lives.

1. **Upstream x402 protocol truth** — what the x402 specification documents
   as stable across schemes and SDKs.
2. **Upstream facilitator surfaces** — what individual facilitators document
   as supported in their own docs. Narrower than upstream protocol truth and
   varies per operator (for example, Coinbase Developer Platform's production
   facilitator, the community testnet facilitator at x402.org, and others).
3. **PEAC-tested truth** — what PEAC verifies and documents end-to-end in
   this repo. Narrower than both.

Collapsing these into one blended "supported" statement leads to drift and
overclaim. PEAC deliberately keeps them separate.

## Payment schemes (upstream protocol truth)

| Scheme             | Upstream protocol status                                                                    | PEAC-tested (this repo)                                                                                       |
| ------------------ | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `exact`            | Stable; multiple networks (see upstream spec folder)                                        | Structure, term matching, and offer-receipt consistency are tested. Signatures are not checked by the adapter |
| `upto`             | Specified on EVM, SVM (since July 22, 2026, [#2697][pr-2697]), Casper, and XRPL             | Scheme-agnostic pass-through; fixture-backed on EVM (overclaim-guard test). Not tested on Solana              |
| `batch-settlement` | Specified on EVM, SVM, and Cloudflare                                                       | Not mapped; no fixture                                                                                        |
| `auth-capture`     | Specified on EVM                                                                            | Not mapped; no fixture                                                                                        |
| `clearing`         | Specified on Base. The operator receipt is an offchain preconfirmation, not ledger finality | Not mapped; no fixture                                                                                        |

[pr-2697]: https://github.com/x402-foundation/x402/pull/2697

For `batch-settlement`, `auth-capture`, and `clearing`, the adapter carries a
signed offer that names the scheme like any other offer: the `scheme` string
passes through. Nothing specific to these schemes is mapped: not the
commitment identifier or later redemption of `batch-settlement`, not the
capture, void, and refund steps of `auth-capture`, and not the operator
receipt of `clearing`.

PEAC does not publish a blanket "supported networks" claim for `exact` or
`upto`. The adapter is scheme-agnostic: networks whose identifier passes the
adapter's network check work, provided the signed artifacts carry valid
`network`, `asset`, `payTo`, `amount`, and `scheme` values. The default check
does not accept every identifier used upstream; for example, `tvm:-239` does
not pass it.

## SDK coverage (upstream protocol truth)

| SDK        | `exact` | `upto`   | `batch-settlement` | `auth-capture` | `clearing` |
| ---------- | ------- | -------- | ------------------ | -------------- | ---------- |
| TypeScript | Yes     | EVM, SVM | EVM, SVM           | EVM            | Base       |
| Go         | Yes     | EVM, SVM | EVM, SVM           | EVM            | No         |
| Python     | Yes     | EVM      | EVM                | No             | No         |

**Note on upstream import paths:** the canonical upstream repository has
migrated to `github.com/x402-foundation/x402`. Some external code snippets
still reference the older `github.com/coinbase/x402` path. PEAC docs use the
current canonical path.

## Facilitator surfaces (per-operator, check upstream sources)

Facilitator support is per-operator and changes outside PEAC's release
cadence. PEAC does not republish a live facilitator matrix because it would
drift fast and is not PEAC's source of truth. For current facilitator
support — scheme, network, asset, and operational constraints — consult the
relevant operator directly. Examples at the snapshot date above:

- **Coinbase Developer Platform production facilitator** —
  [docs.cdp.coinbase.com/x402/network-support](https://docs.cdp.coinbase.com/x402/network-support)
  (check this page for current EVM network list, Solana status, and whether
  `upto` is exposed on a given network).
- **x402.org testnet facilitator** — [x402.org](https://x402.org) for the
  community testnet endpoints.
- **Any self-hosted facilitator** — operator documentation.

PEAC's scheme-agnostic pass-through works with any operator that emits valid
x402 signed offers and receipts whose network identifier passes the adapter's
network check, independent of which schemes that operator exposes at a given
moment.

## PEAC's role, stated precisely

PEAC records reference x402's native artifacts, which stay authoritative.
PEAC is not a payment rail and not a scheme enforcer.

**PEAC does:**

- Preserve the `scheme` string identifier verbatim in the raw artifact at
  `proofs.x402.offer` (and in the V2 `evidence.scheme` field)
- Term-match required fields already present in x402 artifacts: `network`,
  `asset`, `payTo`, `amount`, `scheme`
- Validate wire shape, required fields, and offer-receipt consistency
- Record the result of a signature check that the caller ran, when the caller
  passes it in (`cryptoVerified`, `cryptoResult`)
- Preserve the full raw offer and receipt for downstream auditors and
  dispute review

**PEAC does NOT:**

- Check the signatures on offers and receipts. Check them with x402's own
  package (`@x402/extensions`) and pass the result in
- Enforce scheme-specific invariants such as `upto` single-use authorization,
  time bounds, recipient binding, facilitator binding, or max-amount
  enforcement
- Audit max-vs-actual settlement correctness for `upto` flows
- Participate in on-chain settlement or finality
- Select or validate facilitators
- Interpret scheme-specific `extra` fields. An offer's `extra` is kept only in
  the normalized V2 offer; the record does not carry it, and it does not carry
  the `extra` or `amount` of a settlement response
- Claim `upto` support on Solana. It is specified upstream and is not tested
  here

Those properties are the x402 scheme layer's responsibility and are enforced
on-chain or by the facilitator, not by PEAC.

## Not covered by the current mapping

This document records the current PEAC position on upstream features that are
not in scope for the current mapping. Each row is an explicit gap, not a silent omission.

| Feature                                              | Upstream status                                                                  | PEAC position                                                                                            |
| ---------------------------------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `upto` on Solana                                     | Specified since July 22, 2026 ([#2697][pr-2697])                                 | Not claimed; not tested here                                                                             |
| `batch-settlement` scheme                            | Specified                                                                        | Not mapped                                                                                               |
| `auth-capture` scheme                                | Specified                                                                        | Not mapped                                                                                               |
| `clearing` scheme                                    | Specified on Base; `transaction` carries an offchain digest, not an onchain hash | Not mapped                                                                                               |
| `transaction-proof` asset transfer method of `exact` | Specified                                                                        | Not mapped                                                                                               |
| `upfront` payment flow                               | Specified; settlement runs before the resource handler                           | Not interpreted; a settlement under this flow does not show that the resource was delivered              |
| `settlement_pending` error reason                    | Specified; not a terminal state                                                  | Not a settlement: reconcile it first, and record a settlement only after a response says `success: true` |
| `jwk` header in JWS offers and receipts              | Specified as optional since December 17, 2026                                    | Not used by the adapter                                                                                  |
| Payment Identifier extension                         | Stable                                                                           | Not mapped                                                                                               |
| Gas sponsoring (EIP-2612, ERC-20)                    | Stable                                                                           | Out of scope for the current mapping                                                                     |
| Bazaar discovery                                     | Stable                                                                           | Out of scope for the current mapping                                                                     |
| Sign-in-with-X                                       | Stable                                                                           | Out of scope for the current mapping                                                                     |
| Facilitator attestation                              | [#1921][rfc-1921] open                                                           | Watch upstream                                                                                           |
| Negotiated BCP                                       | [#1960][rfc-1960] open                                                           | Watch upstream                                                                                           |
| State channels                                       | [#1909][rfc-1909] open                                                           | Watch upstream                                                                                           |
| Commerce lifecycle (authorize / settle phases)       | Scheme layer                                                                     | Not mapped                                                                                               |

[rfc-1921]: https://github.com/x402-foundation/x402/issues/1921
[rfc-1960]: https://github.com/x402-foundation/x402/issues/1960
[rfc-1909]: https://github.com/x402-foundation/x402/issues/1909

## Upstream references

- `specs/schemes/exact/scheme_exact.md` in
  [x402-foundation/x402](https://github.com/x402-foundation/x402)
- `specs/schemes/upto/scheme_upto.md` in
  [x402-foundation/x402](https://github.com/x402-foundation/x402)
- [`docs/specs/X402-PROFILE.md § 3.0`](../specs/X402-PROFILE.md) — PEAC
  normative statement
- [`docs/adapters/x402.md`](../adapters/x402.md) — adapter enforcement
  boundary
- [`docs/guides/x402-peac.md`](../guides/x402-peac.md) — integration guide
