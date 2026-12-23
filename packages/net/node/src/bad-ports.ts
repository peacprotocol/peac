/**
 * WHATWG Fetch bad ports.
 *
 * This is the "bad port" list of the WHATWG Fetch Standard, section 2.9
 * "Port blocking" (https://fetch.spec.whatwg.org/#port-blocking), as recorded
 * in tests/fixtures/address-policy/bad-ports.json; a test checks that the two
 * agree. Runtimes that implement the Fetch Standard refuse these ports inside
 * fetch(). safeFetch refuses them before any name lookup, in the same check as
 * DANGEROUS_PORTS: listing a port in allowPorts is not enough, and only the
 * dangerous-port acknowledgement lifts the check. undici, the built-in client,
 * refuses these ports as well, with or without the acknowledgement.
 *
 * @internal
 */
export const FETCH_BAD_PORTS: ReadonlySet<number> = new Set([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
  995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668,
  6669, 6679, 6697, 10080,
]);
