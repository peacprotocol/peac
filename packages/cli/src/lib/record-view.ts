/**
 * Terminal output for decoded, unverified records.
 */

import { WIRE_02_JWS_TYP } from '@peac/kernel';
import type { JWSHeader } from '@peac/crypto';
import { detectWireVersion, type PEACReceiptClaims } from '@peac/schema';

/** True for a record in the current format; false for a legacy receipt. */
export function isCurrentRecord(header: JWSHeader, payload: unknown): boolean {
  return header.typ === WIRE_02_JWS_TYP || detectWireVersion(payload) === '0.2';
}

/** Escape control and formatting characters, so that a value cannot add or rewrite output lines. */
export function printable(value: unknown): string {
  return String(value).replace(
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
    (char) => `\\u{${char.codePointAt(0)?.toString(16)}}`
  );
}

function isoTime(seconds: unknown): string {
  const date = new Date(typeof seconds === 'number' ? seconds * 1000 : NaN);
  return Number.isNaN(date.getTime()) ? 'invalid time' : date.toISOString();
}

function valueLines(value: unknown): string[] {
  if (typeof value !== 'object' || value === null) return [printable(value)];
  const flat = Array.isArray(value) && value.every((v) => typeof v !== 'object' || v === null);
  return JSON.stringify(value, null, flat ? undefined : 2)
    .split('\n')
    .map(printable);
}

/** The claims of a current-format record, one entry per claim that is present. */
export function claimLines(payload: unknown): string[] {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return valueLines(payload).map((line) => `   ${line}`);
  }
  return Object.entries(payload).flatMap(([name, value]) => {
    const [first, ...rest] =
      name === 'iat' ? [`${printable(value)} (${isoTime(value)})`] : valueLines(value);
    return [`   ${printable(name)}: ${first}`, ...rest.map((line) => `   ${line}`)];
  });
}

function present(lines: [label: string, value: unknown][]): string[] {
  return lines
    .filter(([, value]) => value !== undefined)
    .map(([label, value]) => `   ${label} ${printable(value)}`);
}

/** The claims of a legacy receipt, as printed by `peac decode`. */
export function legacyClaimLines(payload: Partial<PEACReceiptClaims>): string[] {
  const { payment, subject, ext } = payload;
  const lines = present([
    ['iss:', payload.iss],
    ['aud:', payload.aud],
    ['iat:', `${payload.iat} (${isoTime(payload.iat)})`],
    ['exp:', payload.exp ? `${payload.exp} (${isoTime(payload.exp)})` : undefined],
    ['rid:', payload.rid],
    ['amt:', payload.amt],
    ['cur:', payload.cur],
  ]);
  if (payment) {
    lines.push(
      '',
      'Payment:',
      ...present([
        ['rail:     ', payment.rail],
        ['reference:', payment.reference],
        ['amount:   ', payment.amount],
        ['currency: ', payment.currency],
      ])
    );
  }
  if (subject) lines.push('', 'Subject:', ...present([['uri:', subject.uri]]));
  if (ext) lines.push('', 'Extensions:', ...valueLines(ext));
  return lines;
}

/** The claims of a legacy receipt, as printed by `peac verify`. */
export function legacySummaryLines(payload: Partial<PEACReceiptClaims>): string[] {
  const { payment } = payload;
  return present([
    ['Receipt ID:', payload.rid],
    ['Issuer:    ', payload.iss],
    ['Audience:  ', payload.aud],
    ['Amount:    ', payload.amt === undefined ? undefined : `${payload.amt} ${payload.cur}`],
    ['Payment:   ', payment && `${payment.rail} (${payment.reference})`],
    ['Issued:    ', isoTime(payload.iat)],
    ['Expires:   ', payload.exp ? isoTime(payload.exp) : undefined],
  ]);
}
