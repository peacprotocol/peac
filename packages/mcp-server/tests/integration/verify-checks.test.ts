/**
 * peac_verify check reporting, exercised through an MCP client: a check is
 * reported only for a verification stage that ran, and a supplied input that
 * verification does not use is reported as not evaluated.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { generateKeyPairSync, sign as nodeSign, type KeyObject } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { base64urlDecode } from '@peac/crypto';
import { verifyLocal } from '@peac/protocol';
import { createPeacMcpServer } from '../../src/server.js';
import { getDefaultPolicy, computePolicyHash } from '../../src/infra/policy.js';
import { SERVER_VERSION, MCP_PROTOCOL_VERSION } from '../../src/infra/constants.js';

const ISSUER = 'https://api.example.com';
const OTHER_ISSUER = 'https://other.example.com';
const AUDIENCE = 'https://client.example.com';
const AUDIENCE_REASON = 'the supported record format (Wire 0.2) has no audience claim';

interface Check {
  name: string;
  passed: boolean;
  message?: string;
}

interface VerifyResponse {
  text: string;
  isError?: boolean;
  structured: {
    ok: boolean;
    code?: string;
    message?: string;
    checks: Check[];
    not_evaluated?: Array<{ name: string; reason: string }>;
  };
}

interface TestKey {
  privateKey: KeyObject;
  publicKey: string;
}

function makeKey(): TestKey {
  const pair = generateKeyPairSync('ed25519');
  return {
    privateKey: pair.privateKey,
    publicKey: pair.publicKey.export({ format: 'jwk' }).x as string,
  };
}

const key = makeKey();
const otherKey = makeKey();

const HEADER = { typ: 'interaction-record+jwt', alg: 'EdDSA', kid: 'test-key' };

function claims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    peac_version: '0.2',
    kind: 'evidence',
    type: 'com.example/check',
    iss: ISSUER,
    iat: Math.floor(Date.now() / 1000),
    jti: 'check-reporting',
    ...overrides,
  };
}

function segment(value: unknown): string {
  const json = typeof value === 'string' ? value : JSON.stringify(value);
  return Buffer.from(json, 'utf8').toString('base64url');
}

/** Sign any header and payload; a string is used as raw JSON text. */
function signToken(header: unknown, payload: unknown): string {
  const signingInput = `${segment(header)}.${segment(payload)}`;
  const signature = nodeSign(null, Buffer.from(signingInput, 'ascii'), key.privateKey);
  return `${signingInput}.${signature.toString('base64url')}`;
}

function nested(depth: number): unknown {
  let value: unknown = 1;
  for (let i = 0; i < depth; i++) value = [value];
  return value;
}

function tamper(jws: string): string {
  const [header, , signature] = jws.split('.');
  return `${header}.${segment(claims({ jti: 'changed-after-signing' }))}.${signature}`;
}

function withoutTyp(header: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(header).filter(([name]) => name !== 'typ'));
}

/** Stages that `verifyLocal` completes for a token, observed from its own results. */
async function completedStages(jws: string, issuer?: string): Promise<Set<string>> {
  const publicKey = base64urlDecode(key.publicKey);
  const outcome = async (k: Uint8Array, iss?: string): Promise<string> => {
    const result = await verifyLocal(jws, k, { issuer: iss });
    return result.valid ? 'valid' : result.code;
  };

  const completed = new Set<string>();
  const code = await outcome(publicKey, issuer);

  // With another key, a token that reaches the signature stage stops there.
  const codeWithOtherKey = await outcome(base64urlDecode(otherKey.publicKey), issuer);
  if (codeWithOtherKey === 'E_INVALID_SIGNATURE' && code !== 'E_INVALID_SIGNATURE') {
    completed.add('signature');
  }

  // The issuer stage follows the schema stage, so a mismatch is returned only
  // for a token whose schema stage passed.
  if ((await outcome(publicKey, 'https://mismatch.example.com')) === 'E_INVALID_ISSUER') {
    completed.add('schema');
    if (issuer !== undefined && code !== 'E_INVALID_ISSUER') completed.add('issuer_binding');
  }
  return completed;
}

interface Scenario {
  title: string;
  jws: () => string;
  issuer?: string;
  code: string | undefined;
  /** Expected entries, `+name` for passed and `-name` for failed. */
  checks: string[];
}

const now = Math.floor(Date.now() / 1000);

const SCENARIOS: Scenario[] = [
  {
    title: 'valid record',
    jws: () => signToken(HEADER, claims()),
    code: undefined,
    checks: ['+signature', '+schema'],
  },
  {
    title: 'valid record with a matching issuer',
    jws: () => signToken(HEADER, claims()),
    issuer: ISSUER,
    code: undefined,
    checks: ['+signature', '+schema', '+issuer_binding'],
  },
  {
    title: 'issuer mismatch',
    jws: () => signToken(HEADER, claims()),
    issuer: OTHER_ISSUER,
    code: 'E_INVALID_ISSUER',
    checks: ['+signature', '+schema', '-issuer_binding'],
  },
  {
    title: 'payload changed after signing',
    jws: () => tamper(signToken(HEADER, claims())),
    code: 'E_INVALID_SIGNATURE',
    checks: ['-signature'],
  },
  {
    title: 'truncated signature',
    jws: () => signToken(HEADER, claims()).slice(0, -8),
    code: 'E_INVALID_SIGNATURE',
    checks: ['-signature'],
  },
  {
    title: 'not a compact JWS',
    jws: () => 'not-a-valid-jws',
    code: 'E_INVALID_FORMAT',
    checks: ['-E_INVALID_FORMAT'],
  },
  {
    title: 'payload is not JSON',
    jws: () => signToken(HEADER, '{"peac_version":'),
    code: 'E_INVALID_FORMAT',
    checks: ['-E_INVALID_FORMAT'],
  },
  {
    title: 'unsupported alg',
    jws: () => signToken({ ...HEADER, alg: 'ES256' }, claims()),
    code: 'E_INVALID_FORMAT',
    checks: ['-E_INVALID_FORMAT'],
  },
  {
    title: 'unsupported typ',
    jws: () => signToken({ ...HEADER, typ: 'JWT' }, claims()),
    code: 'E_INVALID_FORMAT',
    checks: ['-E_INVALID_FORMAT'],
  },
  {
    title: 'missing typ',
    jws: () => signToken(withoutTyp(HEADER), claims()),
    code: 'E_INVALID_FORMAT',
    checks: ['-E_INVALID_FORMAT'],
  },
  {
    title: 'claims outside the schema',
    jws: () => signToken(HEADER, claims({ kind: 'unknown' })),
    code: 'E_INVALID_FORMAT',
    checks: ['-schema'],
  },
  {
    title: 'payload is null',
    jws: () => signToken(HEADER, 'null'),
    code: 'E_INTERNAL',
    checks: ['-E_INTERNAL'],
  },
  {
    title: 'payload nested beyond the kernel limit',
    jws: () => signToken(HEADER, claims({ extensions: { 'com.example/deep': nested(40) } })),
    code: 'E_CONSTRAINT_VIOLATION',
    checks: ['-E_CONSTRAINT_VIOLATION'],
  },
  {
    title: 'typ and peac_version disagree',
    jws: () => signToken(HEADER, claims({ peac_version: '0.1' })),
    code: 'E_WIRE_VERSION_MISMATCH',
    checks: ['-E_WIRE_VERSION_MISMATCH'],
  },
  {
    title: 'unsupported peac_version',
    jws: () => signToken({ ...HEADER, typ: 'peac-receipt/0.1' }, claims({ peac_version: '0.3' })),
    code: 'E_UNSUPPORTED_WIRE_VERSION',
    checks: ['-E_UNSUPPORTED_WIRE_VERSION'],
  },
  {
    title: 'issued in the future',
    jws: () => signToken(HEADER, claims({ iat: now + 86_400 })),
    code: 'E_NOT_YET_VALID',
    checks: ['-E_NOT_YET_VALID'],
  },
  {
    title: 'occurred in the future',
    jws: () =>
      signToken(
        HEADER,
        claims({ occurred_at: new Date((now + 86_400) * 1000).toISOString().replace('.000', '') })
      ),
    code: 'E_OCCURRED_AT_FUTURE',
    checks: ['-E_OCCURRED_AT_FUTURE'],
  },
  {
    title: 'registered type without its extension group',
    jws: () => signToken(HEADER, claims({ type: 'org.peacprotocol/payment' })),
    code: 'E_EXTENSION_GROUP_REQUIRED',
    checks: ['-E_EXTENSION_GROUP_REQUIRED'],
  },
  {
    title: 'missing kid',
    jws: () => signToken({ typ: HEADER.typ, alg: HEADER.alg }, claims()),
    code: 'E_JWS_MISSING_KID',
    checks: ['-E_JWS_MISSING_KID'],
  },
  {
    title: 'embedded key',
    jws: () => signToken({ ...HEADER, jwk: { kty: 'OKP' } }, claims()),
    code: 'E_JWS_EMBEDDED_KEY',
    checks: ['-E_JWS_EMBEDDED_KEY'],
  },
  {
    title: 'crit header',
    jws: () => signToken({ ...HEADER, crit: ['exp'] }, claims()),
    code: 'E_JWS_CRIT_REJECTED',
    checks: ['-E_JWS_CRIT_REJECTED'],
  },
  {
    title: 'unencoded payload header',
    jws: () => signToken({ ...HEADER, b64: false }, claims()),
    code: 'E_JWS_B64_REJECTED',
    checks: ['-E_JWS_B64_REJECTED'],
  },
  {
    title: 'compressed payload header',
    jws: () => signToken({ ...HEADER, zip: 'DEF' }, claims()),
    code: 'E_JWS_ZIP_REJECTED',
    checks: ['-E_JWS_ZIP_REJECTED'],
  },
  {
    title: 'duplicate member name',
    jws: () => signToken(HEADER, '{"peac_version":"0.2","peac_version":"0.2"}'),
    code: 'E_IJSON_DUPLICATE_MEMBER_NAME',
    checks: ['-E_IJSON_DUPLICATE_MEMBER_NAME'],
  },
  {
    title: 'number out of range',
    jws: () => signToken(HEADER, '{"peac_version":"0.2","iat":9007199254740993}'),
    code: 'E_IJSON_NUMBER_OUT_OF_RANGE',
    checks: ['-E_IJSON_NUMBER_OUT_OF_RANGE'],
  },
  {
    title: 'invalid string',
    jws: () => signToken(HEADER, '{"peac_version":"0.2","iss":"\\ud800"}'),
    code: 'E_IJSON_INVALID_STRING',
    checks: ['-E_IJSON_INVALID_STRING'],
  },
];

describe('integration/verify-checks', () => {
  let client: Client;

  async function connect(): Promise<Client> {
    const policy = getDefaultPolicy();
    const policyHash = await computePolicyHash(policy);
    const server = createPeacMcpServer({
      version: SERVER_VERSION,
      policy,
      policyHash,
      protocolVersion: MCP_PROTOCOL_VERSION,
      context: { version: SERVER_VERSION, policyHash, protocolVersion: MCP_PROTOCOL_VERSION },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const connected = new Client({ name: 'verify-checks-test', version: '1.0.0' });
    await connected.connect(clientTransport);
    return connected;
  }

  beforeAll(async () => {
    client = await connect();
  });

  afterAll(async () => {
    await client?.close();
  });

  async function verify(args: Record<string, unknown>): Promise<VerifyResponse> {
    const result = await client.callTool({
      name: 'peac_verify',
      arguments: { public_key_base64url: key.publicKey, ...args },
    });
    return {
      text: (result.content as Array<{ text?: string }>).map((c) => c.text ?? '').join(''),
      isError: result.isError as boolean | undefined,
      structured: result.structuredContent as VerifyResponse['structured'],
    };
  }

  function summary(checks: Check[]): string[] {
    return checks.map((c) => `${c.passed ? '+' : '-'}${c.name}`);
  }

  describe('reported checks', () => {
    it('valid record with an audience it was not issued for', async () => {
      const { structured } = await verify({
        jws: signToken(HEADER, claims()),
        audience: 'https://unrelated.example.com',
      });

      expect(structured.ok).toBe(true);
      expect(structured.checks.map((c) => c.name)).not.toContain('audience_binding');
    });

    it('valid record without an audience', async () => {
      const { structured, text } = await verify({ jws: signToken(HEADER, claims()) });

      expect(structured.ok).toBe(true);
      expect(summary(structured.checks)).toEqual(['+signature', '+schema']);
      expect(structured).not.toHaveProperty('not_evaluated');
      expect(text).not.toContain('not evaluated');
    });

    it('issuer mismatch', async () => {
      const { structured, text } = await verify({
        jws: signToken(HEADER, claims()),
        issuer: OTHER_ISSUER,
      });

      expect(structured.ok).toBe(false);
      expect(structured.code).toBe('E_INVALID_ISSUER');
      expect(summary(structured.checks)).toEqual(['+signature', '+schema', '-issuer_binding']);
      expect(structured.checks[2].message).toBe(structured.message);
      expect(text).toBe(`Verification FAILED: E_INVALID_ISSUER -- ${structured.message}`);
    });

    it('record changed after signing', async () => {
      const { structured, text } = await verify({ jws: tamper(signToken(HEADER, claims())) });

      expect(structured.ok).toBe(false);
      expect(structured.code).toBe('E_INVALID_SIGNATURE');
      expect(summary(structured.checks)).toEqual(['-signature']);
      expect(text).toBe(`Verification FAILED: E_INVALID_SIGNATURE -- ${structured.message}`);
    });

    it('malformed input', async () => {
      const { structured } = await verify({ jws: 'not-a-valid-jws' });

      expect(structured.ok).toBe(false);
      expect(structured.code).toBe('E_INVALID_FORMAT');
      expect(structured.checks.filter((c) => c.passed)).toEqual([]);
    });

    it('unavailable key', async () => {
      const { structured, isError } = await verify({
        jws: signToken(HEADER, claims()),
        public_key_base64url: undefined,
      });

      expect(isError).toBe(true);
      expect(structured.ok).toBe(false);
      expect(structured.code).toBe('E_MCP_KEY_RESOLUTION');
      expect(structured.checks).toEqual([]);
    });
  });

  describe.each(SCENARIOS)('$title', ({ jws, issuer, code, checks }) => {
    it('reports the expected entries', async () => {
      const { structured } = await verify({ jws: jws(), issuer });

      expect(structured.code).toBe(code);
      expect(summary(structured.checks)).toEqual(checks);
    });

    it('reports as passed only stages that the verifier completed', async () => {
      const token = jws();
      const completed = await completedStages(token, issuer);

      for (const args of [
        { jws: token, issuer },
        { jws: token, issuer, audience: AUDIENCE },
      ]) {
        const { structured } = await verify(args);
        const passed = structured.checks.filter((c) => c.passed).map((c) => c.name);
        expect(passed.filter((name) => !completed.has(name))).toEqual([]);
        if (code === 'E_INVALID_FORMAT') expect(passed).toEqual([]);
      }
    });

    it('states that a supplied audience was not evaluated', async () => {
      const token = jws();
      const without = await verify({ jws: token, issuer });
      const { structured, text } = await verify({ jws: token, issuer, audience: AUDIENCE });

      expect(structured.not_evaluated).toEqual([
        { name: 'audience_binding', reason: AUDIENCE_REASON },
      ]);
      expect(text).toBe(`${without.text} [not evaluated: audience_binding (${AUDIENCE_REASON})]`);
      expect(structured.ok).toBe(without.structured.ok);
      expect(structured.code).toBe(without.structured.code);
      expect(structured.checks).toEqual(without.structured.checks);
      expect(without.structured).not.toHaveProperty('not_evaluated');
    });
  });

  it('states that a supplied audience was not evaluated when no key is available', async () => {
    const { structured, text } = await verify({
      jws: signToken(HEADER, claims()),
      public_key_base64url: undefined,
      audience: AUDIENCE,
    });

    expect(structured.code).toBe('E_MCP_KEY_RESOLUTION');
    expect(structured.checks).toEqual([]);
    expect(structured.not_evaluated).toEqual([
      { name: 'audience_binding', reason: AUDIENCE_REASON },
    ]);
    expect(text).toContain(`[not evaluated: audience_binding (${AUDIENCE_REASON})]`);
  });

  it('treats an empty audience as supplied', async () => {
    const { structured } = await verify({ jws: signToken(HEADER, claims()), audience: '' });

    expect(structured.not_evaluated?.map((entry) => entry.name)).toEqual(['audience_binding']);
  });

  it('describes the audience input and the optional output field', async () => {
    const listingClient = await connect();
    const { tools } = await listingClient.listTools();
    await listingClient.close();
    const tool = tools.find((t) => t.name === 'peac_verify');
    const input = tool?.inputSchema.properties as Record<string, { description?: string }>;

    expect(input.audience.description).toContain('Not evaluated');
    expect(input.audience.description).toContain(AUDIENCE_REASON);
    expect(tool?.outputSchema?.properties).toHaveProperty('not_evaluated');
    expect(tool?.outputSchema?.required).not.toContain('not_evaluated');
  });
});
