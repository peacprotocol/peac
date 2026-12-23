/**
 * x402 header value decoding.
 *
 * x402 v2 sends its headers as Base64-encoded JSON (specs/transports-v2/http.md);
 * v1 does the same for X-PAYMENT-RESPONSE. Some deployments send plain JSON.
 * These helpers read both forms. They never throw and never change the raw
 * value: a value that cannot be read yields `undefined` or an empty list.
 */

import { base64urlDecodeString } from '@peac/crypto';

/** Base64 or base64url text, with optional padding. */
const BASE64_TEXT = /^[A-Za-z0-9+/_-]+={0,2}$/;

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  // Checked first, so that other text does not cost a thrown error per part.
  if (!/^\s*\{/.test(text)) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return isJsonObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Decode a Base64-encoded JSON object, or return undefined. */
export function decodeBase64JsonObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!BASE64_TEXT.test(text)) return undefined;
  return parseJsonObject(base64urlDecodeString(text));
}

/** Read a header value as a JSON object, in plain or Base64 form. */
export function readHeaderJsonObject(value: string): Record<string, unknown> | undefined {
  return parseJsonObject(value) ?? decodeBase64JsonObject(value);
}

/**
 * Split a value at the commas that are outside JSON brackets. The rest of the
 * value after an unclosed bracket is split at every comma.
 */
function splitFieldValues(value: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (quoted) {
      if (char === '\\') i++;
      else if (char === '"') quoted = false;
    } else if (char === '"') {
      quoted = depth > 0;
    } else if (char === '{' || char === '[') {
      depth++;
    } else if (char === '}' || char === ']') {
      if (depth > 0) depth--;
    } else if (char === ',' && depth === 0) {
      parts.push(value.slice(start, i));
      start = i + 1;
    }
  }
  const rest = value.slice(start);
  return parts.concat(depth > 0 ? rest.split(',') : rest);
}

/**
 * Read the JSON objects in a header value that may be several field values
 * joined with commas (RFC 9110 Section 5.3), and count the parts that cannot
 * be read. Empty parts are ignored.
 */
export function readHeaderJsonObjects(value: string): {
  objects: Record<string, unknown>[];
  unreadable: number;
} {
  const objects: Record<string, unknown>[] = [];
  let unreadable = 0;
  for (const part of splitFieldValues(value)) {
    if (part.trim() === '') continue;
    const parsed = readHeaderJsonObject(part);
    if (parsed) objects.push(parsed);
    else unreadable++;
  }
  return { objects, unreadable };
}
