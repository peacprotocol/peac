/**
 * What an x402 settlement response reports.
 *
 * x402 uses one response shape for a completed settlement, a failure, and a
 * settlement that is still pending (x402 v2 Sections 5.3.2 and 9). Reading
 * only the presence of the response cannot tell them apart.
 *
 * Observation only: this reports what the response says. It does not check a
 * signature, a chain, or a scheme-specific rule.
 */

import { isJsonObject } from './header-json.js';

/** x402 error code for a broadcast transaction whose confirmation is unknown. */
const SETTLEMENT_PENDING = 'settlement_pending';

/** Fields copied from the response when it carries them as non-empty strings. */
interface ReportedSettlementFields {
  /**
   * Transaction identifier as reported by upstream. Its meaning depends on the
   * scheme; it is not always an onchain transaction hash.
   */
  transaction?: string;
  /** Network identifier as reported by upstream. */
  network?: string;
  /** Payer as reported by upstream. */
  payer?: string;
}

/** Outcome reported by an x402 settlement response. */
export type X402SettlementOutcome =
  /** The response reports success, without an empty transaction or a zero charge. */
  | ({ status: 'settled' } & ReportedSettlementFields)
  /**
   * The transaction was broadcast and is not confirmed. This is not final:
   * use `transaction` and `network` to find out what happened.
   */
  | ({ status: 'pending'; transaction: string; network: string } & ReportedSettlementFields)
  /** The response reports a failure. */
  | ({ status: 'failed'; errorReason?: string } & ReportedSettlementFields)
  /**
   * The response reports success but no settled payment for the request:
   * - `no_transaction`: `transaction` is empty, so nothing was broadcast (for
   *   example an accepted voucher, a deferred charge, or a zero charge).
   * - `no_charge`: the reported charge or settled amount is zero, or a
   *   payment-channel response names no charge (for example a refund).
   */
  | ({ status: 'unsettled'; detail: 'no_transaction' | 'no_charge' } & ReportedSettlementFields)
  /** The value is not a well-formed settlement response. */
  | { status: 'malformed'; reason: string };

function own(value: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(value, key) ? value[key] : undefined;
}

function reportedFields(response: Record<string, unknown>): ReportedSettlementFields {
  const out: ReportedSettlementFields = {};
  for (const key of ['transaction', 'network', 'payer'] as const) {
    const value = own(response, key);
    if (typeof value === 'string' && value.length > 0) out[key] = value;
  }
  return out;
}

function isZero(value: unknown): boolean {
  return value === 0 || (typeof value === 'string' && /^0+$/.test(value));
}

/**
 * Whether the response reports that the request was not charged. A stated
 * `extra.chargedAmount` decides; without one, a payment-channel response names
 * no charge, and any other response is read by its settled `amount`.
 */
function reportsNoCharge(response: Record<string, unknown>): boolean {
  const extra = own(response, 'extra');
  if (isJsonObject(extra)) {
    const charged = own(extra, 'chargedAmount');
    if (charged !== undefined && charged !== null && charged !== '') return isZero(charged);
    if (isJsonObject(own(extra, 'channelState'))) return true;
  }
  return isZero(own(response, 'amount'));
}

/**
 * Read the outcome that a decoded x402 settlement response reports.
 *
 * Only `success: true` counts as success. A pending response without a
 * transaction or network is malformed, because x402 requires both. So is a
 * success that carries an error reason. A success that omits `transaction` is
 * settled, because some schemes name the transaction in another field.
 *
 * This reads the response that a resource server sends in `PAYMENT-RESPONSE`.
 * A facilitator's own `/settle` response can omit `extra.chargedAmount` for a
 * payment that was charged, and is then reported as `no_charge`.
 *
 * In the `auth-capture` scheme with deferred capture, a success reports funds
 * that are held and not yet captured. It has the same form as a charge and is
 * reported as `settled`; the caller knows the capture mode from the offer. In
 * the `clearing` scheme, a success is an offchain preconfirmation, and
 * `transaction` is an offchain digest; it is reported as `settled` too.
 *
 * @param response - The decoded settlement response (untrusted)
 */
export function readSettlementOutcome(response: unknown): X402SettlementOutcome {
  if (!isJsonObject(response)) {
    return { status: 'malformed', reason: 'settlement response is not an object' };
  }

  const success = own(response, 'success');
  if (typeof success !== 'boolean') {
    return { status: 'malformed', reason: 'settlement response success is not a boolean' };
  }

  const fields = reportedFields(response);
  const reason = own(response, 'errorReason');
  const errorReason = typeof reason === 'string' && reason.length > 0 ? reason : undefined;

  if (!success) {
    if (errorReason === SETTLEMENT_PENDING) {
      const { transaction, network } = fields;
      if (transaction === undefined || network === undefined) {
        return {
          status: 'malformed',
          reason: 'pending settlement response lacks a transaction or network',
        };
      }
      return { status: 'pending', ...fields, transaction, network };
    }
    return {
      status: 'failed',
      ...(errorReason !== undefined ? { errorReason } : {}),
      ...fields,
    };
  }

  if (errorReason !== undefined) {
    return { status: 'malformed', reason: 'successful settlement response has an error reason' };
  }
  const transaction = own(response, 'transaction');
  if (transaction !== undefined && typeof transaction !== 'string') {
    return { status: 'malformed', reason: 'settlement response transaction is not a string' };
  }
  if (transaction === '') {
    return { status: 'unsettled', detail: 'no_transaction', ...fields };
  }
  if (reportsNoCharge(response)) {
    return { status: 'unsettled', detail: 'no_charge', ...fields };
  }
  return { status: 'settled', ...fields };
}

/** Whether a decoded header object has the shape of a settlement response. */
export function isSettlementResponse(value: Record<string, unknown>): boolean {
  return own(value, 'success') !== undefined || own(value, 'errorReason') !== undefined;
}
