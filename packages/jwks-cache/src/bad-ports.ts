/**
 * Ports that key fetches refuse.
 *
 * This is the "bad port" list of the WHATWG Fetch Standard, section 2.9
 * "Port blocking" (https://fetch.spec.whatwg.org/#port-blocking), copied from
 * the Living Standard of 19 October 2026. Runtimes that implement the Fetch
 * Standard refuse these ports inside fetch(); checking the URL before any name
 * lookup gives the same result on every runtime and transport, including the
 * Node.js transport, which does not go through fetch().
 *
 * @peac/protocol keeps an identical copy (src/_internal/bad-ports.ts). Both are
 * tested against tests/fixtures/address-policy/bad-ports.json, and
 * tests/security/bad-ports-parity.test.ts checks that the two agree. This
 * package keeps its own copy because it does not depend on @peac/protocol.
 *
 * Pure function: no I/O, runtime-neutral.
 */

export const BAD_PORTS: ReadonlySet<number> = new Set([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
  995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668,
  6669, 6679, 6697, 10080,
]);

/**
 * True when the URL is HTTP(S) and the port it connects to (its explicit port,
 * or 443 / 80 by default) is on the bad-port list.
 */
export function hasBadPort(url: URL): boolean {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  const port = url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port);
  return BAD_PORTS.has(port);
}
