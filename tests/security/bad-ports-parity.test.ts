/**
 * @peac/protocol and @peac/jwks-cache each keep a copy of the WHATWG Fetch
 * bad-port list (jwks-cache does not depend on protocol). The two lists, and
 * the checks built on them, must agree on every port and scheme.
 */

import { describe, expect, it } from 'vitest';
import * as protocolPorts from '../../packages/protocol/src/_internal/bad-ports';
import * as jwksCachePorts from '../../packages/jwks-cache/src/bad-ports';

const sorted = (ports: ReadonlySet<number>): number[] => [...ports].sort((a, b) => a - b);

describe('bad-port list parity', () => {
  it('lists the same ports in @peac/protocol and @peac/jwks-cache', () => {
    expect(protocolPorts.BAD_PORTS.size).toBeGreaterThan(0);
    expect(sorted(protocolPorts.BAD_PORTS)).toEqual(sorted(jwksCachePorts.BAD_PORTS));
  });

  it('gives the same answer in both packages for every port and scheme', () => {
    const disagreements: string[] = [];
    for (const scheme of ['https', 'http', 'ftp', 'wss']) {
      for (let port = 0; port <= 65535; port++) {
        const url = new URL(`${scheme}://keys.example:${port}/`);
        if (protocolPorts.hasBadPort(url) !== jwksCachePorts.hasBadPort(url)) {
          disagreements.push(url.href);
        }
      }
    }
    expect(disagreements).toEqual([]);
  });
});
