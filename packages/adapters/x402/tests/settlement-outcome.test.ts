/**
 * Tests for readSettlementOutcome: what an x402 settlement response reports.
 *
 * Shapes follow x402 v2 Section 5.3.2 (SettlementResponse) and Section 9
 * (`settlement_pending` is non-terminal and carries a transaction and network).
 */

import { describe, it, expect } from 'vitest';
import { normalizeV2Receipt, readSettlementOutcome } from '../src/index.js';
import type { RawV2SettlementResponse } from '../src/index.js';

const TX = `0x${'ab'.repeat(32)}`;
const NETWORK = 'eip155:84532';
const PAYER = '0x857b06519E91e3A54538791bDbb0E22373e36b66';

describe('readSettlementOutcome', () => {
  it('settled: keeps transaction, network, and payer', () => {
    expect(
      readSettlementOutcome({ success: true, transaction: TX, network: NETWORK, payer: PAYER })
    ).toEqual({ status: 'settled', transaction: TX, network: NETWORK, payer: PAYER });
  });

  it('pending: keeps the transaction and network needed to reconcile', () => {
    expect(
      readSettlementOutcome({
        success: false,
        errorReason: 'settlement_pending',
        transaction: TX,
        network: NETWORK,
        payer: PAYER,
      })
    ).toEqual({ status: 'pending', transaction: TX, network: NETWORK, payer: PAYER });
  });

  it.each([
    ['empty transaction', { transaction: '', network: NETWORK }],
    ['missing transaction', { network: NETWORK }],
    ['empty network', { transaction: TX, network: '' }],
    ['missing network', { transaction: TX }],
    ['transaction of another type', { transaction: 7, network: NETWORK }],
  ])('pending with %s is malformed, not pending', (_name, fields) => {
    expect(
      readSettlementOutcome({ success: false, errorReason: 'settlement_pending', ...fields })
    ).toMatchObject({ status: 'malformed' });
  });

  it('failed: keeps the reason', () => {
    expect(
      readSettlementOutcome({
        success: false,
        errorReason: 'insufficient_funds',
        transaction: '',
        network: NETWORK,
        payer: PAYER,
      })
    ).toEqual({
      status: 'failed',
      errorReason: 'insufficient_funds',
      network: NETWORK,
      payer: PAYER,
    });
  });

  it('failed: keeps a transaction that was broadcast and then failed', () => {
    expect(
      readSettlementOutcome({
        success: false,
        errorReason: 'invalid_transaction_state',
        transaction: TX,
        network: NETWORK,
      })
    ).toEqual({
      status: 'failed',
      errorReason: 'invalid_transaction_state',
      transaction: TX,
      network: NETWORK,
    });
  });

  it('unsettled: a successful response without a transaction or without a charge', () => {
    expect(
      readSettlementOutcome({ success: true, transaction: '', network: NETWORK, amount: '0' })
    ).toMatchObject({ status: 'unsettled', detail: 'no_transaction' });
    expect(
      readSettlementOutcome({
        success: true,
        transaction: TX,
        network: NETWORK,
        amount: '50000',
        extra: { channelState: { channelId: '0x01' } },
      })
    ).toMatchObject({ status: 'unsettled', detail: 'no_charge' });
  });

  it.each([
    ['amount "0"', { amount: '0' }],
    ['amount "000"', { amount: '000' }],
    ['a zero charge in a channel deposit', { amount: '100000', extra: { chargedAmount: '0' } }],
    ['a zero charge as a number', { extra: { chargedAmount: 0 } }],
  ])('unsettled: a transaction with %s charges nothing', (_name, fields) => {
    expect(
      readSettlementOutcome({ success: true, transaction: TX, network: NETWORK, ...fields })
    ).toMatchObject({ status: 'unsettled', detail: 'no_charge', transaction: TX });
  });

  it.each([null, ''])('a blank chargedAmount (%j) counts as not stated', (chargedAmount) => {
    const base = { success: true, transaction: TX, network: NETWORK };
    const refund = { ...base, amount: '1500', extra: { chargedAmount, channelState: {} } };
    const zero = { ...base, amount: '0', extra: { chargedAmount } };
    for (const response of [refund, zero]) {
      expect(readSettlementOutcome(response)).toMatchObject({ detail: 'no_charge' });
    }
  });

  it('settled: a stated charge counts, whatever the amount field says', () => {
    expect(
      readSettlementOutcome({
        success: true,
        transaction: TX,
        network: NETWORK,
        amount: '0',
        extra: { chargedAmount: '700' },
      })
    ).toMatchObject({ status: 'settled' });
  });

  it('settled: the transaction is absent, because some schemes name it differently', () => {
    expect(readSettlementOutcome({ success: true, network: NETWORK })).toEqual({
      status: 'settled',
      network: NETWORK,
    });
  });

  it.each([[null], [7], [true], [{}], [[]]])(
    'malformed: a transaction of another type (%j)',
    (value) => {
      expect(
        readSettlementOutcome({ success: true, transaction: value, network: NETWORK })
      ).toMatchObject({ status: 'malformed' });
    }
  );

  it('malformed: a success that also carries an error reason', () => {
    expect(
      readSettlementOutcome({
        success: true,
        errorReason: 'settlement_pending',
        transaction: TX,
        network: NETWORK,
      })
    ).toMatchObject({ status: 'malformed' });
  });

  it('malformed: success is missing or is not a boolean', () => {
    for (const success of [undefined, 'true', 1, null]) {
      expect(readSettlementOutcome({ success, transaction: TX, network: NETWORK })).toMatchObject({
        status: 'malformed',
      });
    }
  });

  it('malformed: the value is not an object', () => {
    for (const value of [null, undefined, 'x', 1, true, []]) {
      expect(readSettlementOutcome(value)).toMatchObject({ status: 'malformed' });
    }
  });

  it('ignores properties inherited from the prototype chain', () => {
    const inherited = Object.create({ success: true, transaction: TX, network: NETWORK });
    expect(readSettlementOutcome(inherited)).toMatchObject({ status: 'malformed' });
  });

  it('normalizeV2Receipt still returns null for a pending response', () => {
    const pending: RawV2SettlementResponse = {
      success: false,
      errorReason: 'settlement_pending',
      transaction: TX,
      network: NETWORK,
      payer: PAYER,
    };
    expect(normalizeV2Receipt(pending, 'https://api.example.com/premium', 1711900000)).toBeNull();
  });
});
