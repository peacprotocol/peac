/**
 * Tests for reading x402 settlement response headers in their transport form.
 *
 * x402 v2 sends PAYMENT-RESPONSE as Base64-encoded JSON
 * (specs/transports-v2/http.md) with the signed receipt at
 * extensions["offer-receipt"].info.receipt
 * (specs/extensions/extension-offer-and-receipt.md Section 5.1).
 */

import { describe, it, expect } from 'vitest';
import {
  extractReceiptArtifactFromHeaders,
  extractReceiptFromHeaders,
  fromSettlementResponse,
} from '../src/index.js';

const TX = `0x${'ab'.repeat(32)}`;
const NETWORK = 'eip155:84532';
const PAYER = '0x857b06519E91e3A54538791bDbb0E22373e36b66';

const JWS_RECEIPT = { format: 'jws', signature: 'aGVhZGVy.cGF5bG9hZA.c2lnbmF0dXJl' };
const EIP712_RECEIPT = {
  format: 'eip712',
  payload: {
    version: 1,
    network: NETWORK,
    resourceUrl: 'https://api.example.com/premium',
    payer: PAYER,
    issuedAt: 1703123456,
    transaction: TX,
  },
  signature: `0x${'11'.repeat(65)}`,
};

function settlement(receipt: unknown, overrides: Record<string, unknown> = {}) {
  return {
    success: true,
    transaction: TX,
    network: NETWORK,
    payer: PAYER,
    extensions: { 'offer-receipt': { info: { receipt }, schema: {} } },
    ...overrides,
  };
}

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
}

describe('extractReceiptFromHeaders: settlement response header', () => {
  it.each([
    ['JWS', JWS_RECEIPT],
    ['EIP-712', EIP712_RECEIPT],
  ])('returns the %s receipt from a Base64 v2 header', (_name, receipt) => {
    expect(extractReceiptFromHeaders({ 'PAYMENT-RESPONSE': b64(settlement(receipt)) })).toEqual(
      receipt
    );
  });

  it('returns the receipt from a Base64 v1 header and from plain JSON', () => {
    expect(
      extractReceiptFromHeaders({ 'X-PAYMENT-RESPONSE': b64(settlement(JWS_RECEIPT)) })
    ).toEqual(JWS_RECEIPT);
    expect(
      extractReceiptFromHeaders({ 'PAYMENT-RESPONSE': JSON.stringify(settlement(JWS_RECEIPT)) })
    ).toEqual(JWS_RECEIPT);
  });

  it('keeps reading a header that carries only the signed receipt', () => {
    expect(extractReceiptFromHeaders({ 'PAYMENT-RESPONSE': JSON.stringify(JWS_RECEIPT) })).toEqual(
      JWS_RECEIPT
    );
    expect(extractReceiptFromHeaders({ 'PAYMENT-RESPONSE': b64(JWS_RECEIPT) })).toEqual(
      JWS_RECEIPT
    );
  });

  it('returns null when the response failed, carries no receipt, or is malformed', () => {
    const cases: unknown[] = [
      settlement(JWS_RECEIPT, { success: false, errorReason: 'insufficient_funds' }),
      settlement(JWS_RECEIPT, { success: 'true' }),
      settlement(undefined),
      settlement({ format: 'other', signature: 'x' }),
      settlement({ format: 'jws' }),
      settlement('receipt'),
      settlement(JWS_RECEIPT, { extensions: [] }),
      settlement(JWS_RECEIPT, { extensions: { 'offer-receipt': { info: null } } }),
      { success: true, transaction: TX, network: NETWORK },
      [JWS_RECEIPT],
    ];
    for (const value of cases) {
      expect(extractReceiptFromHeaders({ 'PAYMENT-RESPONSE': b64(value) })).toBeNull();
    }
    for (const raw of ['', 'not-base64!', 'v2-bytes', '1234', 'null']) {
      expect(extractReceiptFromHeaders({ 'PAYMENT-RESPONSE': raw })).toBeNull();
    }
  });

  it('reads the v2 header before the v1 header', () => {
    const older = { format: 'jws', signature: 'djE.djE.djE' };
    expect(
      extractReceiptFromHeaders({
        'X-PAYMENT-RESPONSE': b64(settlement(older)),
        'PAYMENT-RESPONSE': b64(settlement(JWS_RECEIPT)),
      })
    ).toEqual(JWS_RECEIPT);
  });

  it('does not fall back to a v1 success when the v2 header reports a pending settlement', () => {
    const pending = settlement(JWS_RECEIPT, {
      success: false,
      errorReason: 'settlement_pending',
    });
    expect(
      extractReceiptFromHeaders({
        'X-PAYMENT-RESPONSE': b64(settlement(JWS_RECEIPT)),
        'PAYMENT-RESPONSE': b64(pending),
      })
    ).toBeNull();
  });
});

describe('extractReceiptArtifactFromHeaders: settlement response header', () => {
  it.each([
    ['PAYMENT-RESPONSE', 'x402_v2', 2],
    ['X-PAYMENT-RESPONSE', 'x402_v1', 1],
  ] as const)('decodes a Base64 %s and keeps the raw value', (name, source, wireVersion) => {
    const value = settlement(JWS_RECEIPT);
    const raw = b64(value);
    expect(extractReceiptArtifactFromHeaders({ [name]: raw })).toMatchObject({
      source,
      wireVersion,
      rawArtifact: raw,
      parsedForm: value,
      artifactFormat: 'json',
      isPeacReceipt: false,
    });
  });

  it('reports unknown for a value that is neither JSON nor Base64 JSON', () => {
    const result = extractReceiptArtifactFromHeaders({ 'PAYMENT-RESPONSE': 'v2-bytes' });
    expect(result).toMatchObject({ rawArtifact: 'v2-bytes', artifactFormat: 'unknown' });
    expect(result!.parsedForm).toBeUndefined();
  });

  it('does not throw when a header value is an array', () => {
    const headers = { 'PAYMENT-RESPONSE': ['eyJh'] } as unknown as Record<string, string>;
    expect(extractReceiptArtifactFromHeaders(headers)).toMatchObject({ artifactFormat: 'unknown' });
  });

  it('never places the upstream value in receipt_jws', () => {
    const raw = b64(settlement(JWS_RECEIPT));
    const result = fromSettlementResponse({ 'PAYMENT-RESPONSE': raw });
    expect(result!.receipts[0].receipt_jws).toBeUndefined();
    expect(result!.upstreamArtifact!.artifactFormat).toBe('json');
  });
});
