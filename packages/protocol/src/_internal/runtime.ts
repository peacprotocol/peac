/**
 * Runtime detection for outbound fetches.
 *
 * Decides whether a fetch resolves and checks addresses itself (the Node.js
 * `dns` and `https` modules) or goes through the runtime's fetch(). The order
 * matches @peac/jwks-cache selectTransport (src/fetch.ts); both are checked
 * against tests/fixtures/address-policy/runtime-transport.json:
 *
 * 1. Bun: address checks. Checked first because Bun also defines
 *    Workers-style globals such as HTMLRewriter.
 * 2. Cloudflare Workers (navigator.userAgent `Cloudflare-Workers`): fetch(),
 *    also with nodejs_compat, whose Node.js-style http modules do not connect
 *    through a caller-supplied address lookup.
 * 3. A Node.js-compatible runtime with the Node.js built-ins
 *    (process.versions.node and process.getBuiltinModule; Node.js and Deno 2):
 *    address checks. This comes before the `Deno` and `EdgeRuntime` checks,
 *    so a global that other code defines does not switch the checks off.
 * 4. Vercel Edge (`EdgeRuntime`) and Deno without the Node.js built-ins:
 *    fetch().
 * 5. Node.js without process.getBuiltinModule (before 20.16 and 22.3):
 *    address checks. If the Node.js built-ins turn out to be missing, the
 *    fetch fails rather than falling back to fetch().
 * 6. Everything else (other Workers configurations, browsers): fetch().
 *
 * Pure function of the globals it is given; no I/O.
 */

/** Runtime as reported by getSSRFCapabilities() */
export type RuntimeKind =
  | 'node'
  | 'bun'
  | 'deno'
  | 'browser'
  | 'cloudflare-workers'
  | 'edge-generic';

/** The globals detection looks at (structural, so tests can pass their own). */
export interface RuntimeGlobals {
  process?: { versions?: { node?: unknown; bun?: unknown }; getBuiltinModule?: unknown };
  EdgeRuntime?: unknown;
  Deno?: unknown;
  navigator?: { userAgent?: unknown };
  caches?: unknown;
  HTMLRewriter?: unknown;
  window?: unknown;
  document?: unknown;
}

/** Detect the current runtime. */
export function detectRuntime(g: RuntimeGlobals = globalThis as RuntimeGlobals): RuntimeKind {
  const proc = g.process;
  const versions = proc?.versions;
  const reportsNode = typeof versions?.node === 'string';
  if (typeof versions?.bun === 'string') return 'bun';
  if (g.navigator?.userAgent === 'Cloudflare-Workers') return 'cloudflare-workers';
  if (reportsNode && typeof proc?.getBuiltinModule === 'function') return 'node';
  if (typeof g.EdgeRuntime === 'string') return 'edge-generic';
  if (g.Deno !== undefined) return 'deno';
  if (reportsNode) return 'node';
  if (g.caches !== undefined && g.HTMLRewriter !== undefined) return 'cloudflare-workers';
  if (g.window !== undefined || g.document !== undefined) return 'browser';
  return 'edge-generic';
}

/** True when fetches on this runtime resolve and check addresses before connecting. */
export function usesAddressChecks(kind: RuntimeKind): boolean {
  return kind === 'node' || kind === 'bun';
}
