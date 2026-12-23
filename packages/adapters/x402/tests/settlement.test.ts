/**
 * Integration tests for x402 settlement-proof extraction and observation.
 *
 * Covers:
 *   - dual-header extraction precedence (PEAC-Receipt -> PAYMENT-RESPONSE
 *     v2 -> X-PAYMENT-RESPONSE v1)
 *   - duplicate-proof handling (multiple headers present)
 *   - offer-only rejection (no settlement proof)
 *   - empty-proof rejection
 *   - strict-mode currency / env enforcement
 *   - mapper-boundary code + pointer on thrown errors
 *   - amount semantics (minor units, no currency-aware scaling)
 *   - case-insensitive header matching + multi-value header join
 *   - settlement responses that do not report a completed settlement
 */

import { describe, it, expect, vi } from 'vitest';
import { MapperBoundaryError, COMMERCE_FINALITY_SYNTHESIS_CODE } from '@peac/adapter-core';
import {
  extractSettlementProofFromHeaders,
  fromX402SettlementObservation,
  type ExtractedSettlementProof,
  type X402SettlementObservationInput,
} from '../src/index.js';

function input(
  overrides: Partial<X402SettlementObservationInput> = {}
): X402SettlementObservationInput {
  return {
    proof: { source: 'PEAC-Receipt', wire_version: 'peac', raw_value: 'eyJraWQ.opaque' },
    scheme: 'exact',
    network: 'base-sepolia',
    asset: '0xUSDC',
    currency: 'USD',
    amount_minor: '1500',
    env: 'live',
    pay_to: '0xRecipient',
    facilitator: 'fac.example',
    offer_reference: 'offer_001',
    ...overrides,
  };
}

describe('extractSettlementProofFromHeaders: precedence + multi-source', () => {
  it('PEAC-Receipt only', () => {
    const out = extractSettlementProofFromHeaders({ 'PEAC-Receipt': 'eyJ.peac' });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ source: 'PEAC-Receipt', wire_version: 'peac' });
  });

  it('PAYMENT-RESPONSE (v2) only', () => {
    const out = extractSettlementProofFromHeaders({ 'PAYMENT-RESPONSE': 'v2-bytes' });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ source: 'PAYMENT-RESPONSE', wire_version: 'v2' });
  });

  it('X-PAYMENT-RESPONSE (v1) only', () => {
    const out = extractSettlementProofFromHeaders({ 'X-PAYMENT-RESPONSE': 'v1-bytes' });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ source: 'X-PAYMENT-RESPONSE', wire_version: 'v1' });
  });

  it('returns all three in precedence order when all present', () => {
    const out = extractSettlementProofFromHeaders({
      'PEAC-Receipt': 'a',
      'PAYMENT-RESPONSE': 'b',
      'X-PAYMENT-RESPONSE': 'c',
    });
    expect(out.map((p) => p.source)).toEqual([
      'PEAC-Receipt',
      'PAYMENT-RESPONSE',
      'X-PAYMENT-RESPONSE',
    ]);
  });

  it('empty bag produces empty array (no synthesis)', () => {
    expect(extractSettlementProofFromHeaders({})).toEqual([]);
  });

  it('case-insensitive header matching', () => {
    const out = extractSettlementProofFromHeaders({ 'peac-receipt': 'lower' });
    expect(out).toHaveLength(1);
    expect(out[0]?.raw_value).toBe('lower');
  });

  it('multi-value header is joined preserving content', () => {
    const out = extractSettlementProofFromHeaders({ 'PAYMENT-RESPONSE': ['part1', 'part2'] });
    expect(out[0]?.raw_value).toBe('part1, part2');
  });
});

describe('fromX402SettlementObservation: positive path', () => {
  it('emits commerce.event=settlement with the supplied proof preserved', () => {
    const proof: ExtractedSettlementProof = {
      source: 'PAYMENT-RESPONSE',
      wire_version: 'v2',
      raw_value: 'v2-bytes',
    };
    const out = fromX402SettlementObservation(input({ proof }));
    expect(out.rail).toBe('x402');
    expect(out.evidence.commerce_event).toBe('settlement');
    expect(out.evidence.proofs.x402.settlement.raw_value).toBe('v2-bytes');
    expect(out.evidence.proofs.x402.settlement.source).toBe('PAYMENT-RESPONSE');
    expect(out.evidence.proofs.x402.settlement.wire_version).toBe('v2');
  });

  it('preserves scheme, network, pay_to, facilitator, offer_reference verbatim', () => {
    const out = fromX402SettlementObservation(
      input({ scheme: 'upto', network: 'base', pay_to: '0xX', facilitator: 'cdp.coinbase' })
    );
    expect(out.evidence.x402_scheme).toBe('upto');
    expect(out.evidence.x402_network).toBe('base');
    expect(out.evidence.x402_pay_to).toBe('0xX');
    expect(out.evidence.x402_facilitator).toBe('cdp.coinbase');
    expect(out.evidence.x402_offer_reference).toBe('offer_001');
  });
});

describe('fromX402SettlementObservation: rejection paths', () => {
  it('rejects offer-only data (empty raw_value) in ALL modes', () => {
    const offerOnly: ExtractedSettlementProof = {
      source: 'PAYMENT-RESPONSE',
      wire_version: 'v2',
      raw_value: '',
    };
    for (const mode of ['strict', 'interop', 'legacy'] as const) {
      expect(() => fromX402SettlementObservation(input({ proof: offerOnly }), { mode })).toThrow(
        MapperBoundaryError
      );
    }
  });

  it('strict rejects UNKNOWN currency', () => {
    expect(() =>
      fromX402SettlementObservation(input({ currency: 'UNKNOWN' }), { mode: 'strict' })
    ).toThrow(MapperBoundaryError);
  });

  it('strict rejects out-of-enum env', () => {
    expect(() =>
      fromX402SettlementObservation(input({ env: 'production' as 'live' | 'test' }), {
        mode: 'strict',
      })
    ).toThrow(MapperBoundaryError);
  });

  it('thrown error carries stable code and pointer', () => {
    const offerOnly: ExtractedSettlementProof = {
      source: 'PEAC-Receipt',
      wire_version: 'peac',
      raw_value: '',
    };
    try {
      fromX402SettlementObservation(input({ proof: offerOnly }));
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(MapperBoundaryError);
      expect((err as MapperBoundaryError).code).toBe(COMMERCE_FINALITY_SYNTHESIS_CODE);
      expect((err as MapperBoundaryError).pointer).toBe('/proofs/x402/settlement');
    }
  });

  it('interop warns on UNKNOWN currency without throwing', () => {
    const warn = vi.fn();
    fromX402SettlementObservation(input({ currency: 'UNKNOWN' }), { mode: 'interop', warn });
    expect(warn).toHaveBeenCalled();
  });
});

describe('fromX402SettlementObservation: settlement-extensions regression (finality guard untouched)', () => {
  it('produces identical output whether or not an extensions-shaped field is present on the input', () => {
    const base = input();
    const withExtras = {
      ...base,
      extensions: { 'offer-receipt': { info: { offers: [] } } },
    } as X402SettlementObservationInput;

    const outBase = fromX402SettlementObservation(base);
    const outWithExtras = fromX402SettlementObservation(withExtras);

    expect(outWithExtras).toEqual(outBase);
  });
});

describe('fromX402SettlementObservation: amount semantics (minor units)', () => {
  it('payment.amount is integer minor-unit value', () => {
    const out = fromX402SettlementObservation(input({ amount_minor: '99999' }));
    expect(out.amount).toBe(99999);
  });

  it('does not apply currency-aware scaling', () => {
    const usd = fromX402SettlementObservation(input({ currency: 'USD', amount_minor: '1000' }));
    const jpy = fromX402SettlementObservation(input({ currency: 'JPY', amount_minor: '1000' }));
    expect(usd.amount).toBe(1000);
    expect(jpy.amount).toBe(1000);
  });
});

// Header values printed in the x402 v2 HTTP transport specification
// (specs/transports-v2/http.md, "Settlement Response Delivery").
const UPSTREAM_SUCCESS_HEADER =
  'eyJzdWNjZXNzIjp0cnVlLCJ0cmFuc2FjdGlvbiI6IjB4MTIzNDU2Nzg5MGFiY2RlZjEyMzQ1Njc4OTBhYmNkZWYxMjM0NTY3ODkwYWJjZGVmMTIzNDU2Nzg5MGFiY2RlZiIsIm5ldHdvcmsiOiJlaXAxNTU6ODQ1MzIiLCJwYXllciI6IjB4ODU3YjA2NTE5RTkxZTNBNTQ1Mzg3OTFiRGJiMEUyMjM3M2UzNmI2NiJ9';
const UPSTREAM_FAILURE_HEADER =
  'eyJzdWNjZXNzIjpmYWxzZSwiZXJyb3JSZWFzb24iOiJpbnN1ZmZpY2llbnRfZnVuZHMiLCJ0cmFuc2FjdGlvbiI6IiIsIm5ldHdvcmsiOiJlaXAxNTU6ODQ1MzIiLCJwYXllciI6IjB4ODU3YjA2NTE5RTkxZTNBNTQ1Mzg3OTFiRGJiMEUyMjM3M2UzNmI2NiJ9';

const TX = `0x${'ab'.repeat(32)}`;
const NETWORK = 'eip155:84532';
const PAYER = '0x857b06519E91e3A54538791bDbb0E22373e36b66';
const MODES = ['strict', 'interop', 'legacy'] as const;

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
}

function v2(raw_value: string): ExtractedSettlementProof {
  return { source: 'PAYMENT-RESPONSE', wire_version: 'v2', raw_value };
}

function v1(raw_value: string): ExtractedSettlementProof {
  return { source: 'X-PAYMENT-RESPONSE', wire_version: 'v1', raw_value };
}

function expectRefused(proof: ExtractedSettlementProof): void {
  for (const mode of MODES) {
    let thrown: unknown;
    try {
      fromX402SettlementObservation(input({ proof }), { mode });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(MapperBoundaryError);
    expect((thrown as MapperBoundaryError).code).toBe(COMMERCE_FINALITY_SYNTHESIS_CODE);
    expect((thrown as MapperBoundaryError).pointer).toBe('/proofs/x402/settlement');
  }
}

describe('fromX402SettlementObservation: reported settlement outcome', () => {
  const pending = {
    success: false,
    errorReason: 'settlement_pending',
    transaction: TX,
    network: NETWORK,
    payer: PAYER,
  };
  const channelState = {
    channelId: `0x${'cd'.repeat(32)}`,
    balance: '100000',
    totalClaimed: '3200',
    withdrawRequestedAt: 0,
    refundNonce: '1',
    chargedCumulativeAmount: '3900',
  };

  it('refuses the failure example of the v2 transport specification', () => {
    expectRefused(v2(UPSTREAM_FAILURE_HEADER));
  });

  it('refuses a failed response sent in the v1 header', () => {
    expectRefused(v1(UPSTREAM_FAILURE_HEADER));
  });

  it('refuses a failed response sent as plain JSON', () => {
    expectRefused(
      v2(JSON.stringify({ success: false, errorReason: 'insufficient_funds', transaction: '' }))
    );
  });

  it('refuses a pending response, with or without a transaction', () => {
    expectRefused(v2(b64(pending)));
    expectRefused(v2(b64({ ...pending, transaction: '' })));
  });

  it('refuses a response that omits success or reports it as another type', () => {
    expectRefused(v2(b64({ errorReason: 'unexpected_settle_error', transaction: TX })));
    expectRefused(v2(b64({ success: 'true', transaction: TX, network: NETWORK })));
    expectRefused(v2(b64({ success: 1, transaction: TX, network: NETWORK })));
    expectRefused(v2(b64({ success: null, transaction: TX, network: NETWORK })));
  });

  it('refuses a successful response that reports no transaction', () => {
    expectRefused(
      v2(
        b64({
          success: true,
          transaction: '',
          network: NETWORK,
          payer: PAYER,
          amount: '',
          extra: { chargedAmount: '700', channelState },
        })
      )
    );
  });

  it('refuses a channel response that reports no charge (refund)', () => {
    expectRefused(
      v2(
        b64({
          success: true,
          transaction: TX,
          network: NETWORK,
          payer: PAYER,
          amount: '50000',
          extra: { channelState },
        })
      )
    );
  });

  it('refuses a joined header value when any readable part is not settled', () => {
    expectRefused(v2(`${UPSTREAM_SUCCESS_HEADER}, ${UPSTREAM_FAILURE_HEADER}`));
    expectRefused(v2('{"success":true,"transaction":"0x1"}, {"success":false,"transaction":""}'));
  });

  it('refuses a joined header value that can be read only in part', () => {
    const failure = '{"success":false,"errorReason":"insufficient_funds","transaction":""}';
    expectRefused(v2(`${UPSTREAM_SUCCESS_HEADER}, ${failure}`));
    expectRefused(v2(`${failure}, ${UPSTREAM_SUCCESS_HEADER}`));
    expectRefused(v2(`${failure}, opaque-token`));
    expectRefused(v2(`${failure}, {`));
    expectRefused(v2(`${UPSTREAM_SUCCESS_HEADER}, opaque-token`));
  });

  it('refuses a transaction that charged nothing', () => {
    expectRefused(v2(b64({ success: true, transaction: TX, network: NETWORK, amount: '0' })));
    expectRefused(
      v2(
        b64({
          success: true,
          transaction: TX,
          network: NETWORK,
          amount: '100000',
          extra: { chargedAmount: '0', channelState },
        })
      )
    );
  });

  it('accepts a joined header value in which every part reports a settlement', () => {
    const plain = JSON.stringify({ success: true, transaction: TX, note: 'a, "b}", c' });
    const raw = `${UPSTREAM_SUCCESS_HEADER},, ${plain},`;
    const out = fromX402SettlementObservation(input({ proof: v2(raw) }));
    expect(out.evidence.proofs.x402.settlement.raw_value).toBe(raw);
  });

  it('accepts the success example of the v2 transport specification and keeps it verbatim', () => {
    for (const mode of MODES) {
      const out = fromX402SettlementObservation(input({ proof: v2(UPSTREAM_SUCCESS_HEADER) }), {
        mode,
      });
      expect(out.evidence.commerce_event).toBe('settlement');
      expect(out.evidence.proofs.x402.settlement.raw_value).toBe(UPSTREAM_SUCCESS_HEADER);
    }
  });

  it('accepts a successful response as unpadded base64url, plain JSON, and in the v1 header', () => {
    const ok = { success: true, transaction: TX, network: NETWORK, payer: PAYER };
    const url = Buffer.from(JSON.stringify(ok), 'utf8').toString('base64url');
    for (const proof of [v2(url), v2(JSON.stringify(ok)), v1(b64(ok))]) {
      expect(fromX402SettlementObservation(input({ proof })).evidence.commerce_event).toBe(
        'settlement'
      );
    }
  });

  it('accepts a channel deposit that reports the charge', () => {
    const deposit = {
      success: true,
      transaction: TX,
      network: NETWORK,
      amount: '100000',
      extra: { chargedAmount: '700', channelState },
    };
    expect(
      fromX402SettlementObservation(input({ proof: v2(b64(deposit)) })).evidence.commerce_event
    ).toBe('settlement');
  });

  it('leaves values it cannot read, and values that are not settlement responses, unchanged', () => {
    const values = [
      'v2-bytes',
      'eyJvcGFxdWUudjI.settlement-bytes',
      '1234',
      'true',
      '[]',
      b64(['success', false]),
      b64({ format: 'jws', signature: 'a.b.c' }),
    ];
    for (const raw of values) {
      const out = fromX402SettlementObservation(input({ proof: v2(raw) }));
      expect(out.evidence.proofs.x402.settlement.raw_value).toBe(raw);
    }
  });

  it('does not interpret a PEAC-Receipt value', () => {
    const proof: ExtractedSettlementProof = {
      source: 'PEAC-Receipt',
      wire_version: 'peac',
      raw_value: UPSTREAM_FAILURE_HEADER,
    };
    expect(fromX402SettlementObservation(input({ proof })).evidence.commerce_event).toBe(
      'settlement'
    );
  });
});
