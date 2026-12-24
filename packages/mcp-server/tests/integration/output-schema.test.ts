/**
 * Tool results against the published output schemas, checked by the MCP client:
 * after `listTools()` the client validates the structured content of every
 * result, including error results, and rejects members the schema does not
 * declare.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { base64urlEncode, generateKeypair } from '@peac/crypto';
import { issue } from '@peac/protocol';
import { createPeacMcpServer } from '../../src/server.js';
import type { ServerContext } from '../../src/handlers/types.js';
import type { LoadedKey } from '../../src/infra/key-loader.js';
import { getDefaultPolicy, computePolicyHash } from '../../src/infra/policy.js';
import type { PolicyConfig } from '../../src/infra/policy.js';
import { SERVER_VERSION, MCP_PROTOCOL_VERSION } from '../../src/infra/constants.js';
import { toolResultSchema } from '../../src/schemas/result.js';
import { VerifyOutputSchema } from '../../src/schemas/verify.js';
import { InspectOutputSchema } from '../../src/schemas/inspect.js';
import { DecodeOutputSchema } from '../../src/schemas/decode.js';
import { IssueOutputSchema } from '../../src/schemas/issue.js';
import { BundleOutputSchema } from '../../src/schemas/bundle.js';

const ISSUER = 'https://api.example.com';
const TOOLS = [
  'peac_verify',
  'peac_inspect',
  'peac_decode',
  'peac_issue',
  'peac_create_bundle',
] as const;
type Tool = (typeof TOOLS)[number];

let bundleDir: string;
let issuerKey: LoadedKey;
let publicKey: string;
let jws: string;
const open: Client[] = [];

/** A client that has listed the tools, so that it validates every result. */
async function connect(change?: (policy: PolicyConfig) => void): Promise<Client> {
  const policy = structuredClone(getDefaultPolicy());
  change?.(policy);
  const policyHash = await computePolicyHash(policy);
  const context: ServerContext = {
    version: SERVER_VERSION,
    policyHash,
    protocolVersion: MCP_PROTOCOL_VERSION,
    issuerKey,
    issuerId: ISSUER,
    bundleDir,
  };
  const server = createPeacMcpServer({
    version: SERVER_VERSION,
    policy,
    policyHash,
    protocolVersion: MCP_PROTOCOL_VERSION,
    context,
  });
  const client = new Client({ name: 'output-schema-test', version: '1.0.0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  const { tools } = await client.listTools();
  expect(tools.map((tool) => tool.name).sort()).toEqual([...TOOLS].sort());
  open.push(client);
  return client;
}

async function call(
  client: Client,
  name: Tool,
  args: Record<string, unknown>
): Promise<CallToolResult & { structuredContent: Record<string, unknown> }> {
  const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
  expect(result.structuredContent).toBeDefined();
  return result as CallToolResult & { structuredContent: Record<string, unknown> };
}

/** Arguments with which each tool succeeds. */
const validArgs: Record<Tool, () => Record<string, unknown>> = {
  peac_verify: () => ({ jws, public_key_base64url: publicKey }),
  peac_inspect: () => ({ jws }),
  peac_decode: () => ({ jws }),
  peac_issue: () => ({ kind: 'evidence', type: 'com.example/check', pillars: ['access'] }),
  peac_create_bundle: () => ({ receipts: [jws] }),
};

/** Form of a successful result; the published schema does not require its members. */
const successSchemas = {
  peac_verify: VerifyOutputSchema,
  peac_inspect: InspectOutputSchema,
  peac_decode: DecodeOutputSchema,
  peac_issue: IssueOutputSchema,
  peac_create_bundle: BundleOutputSchema,
};

beforeAll(async () => {
  bundleDir = await mkdtemp(join(tmpdir(), 'peac-output-schema-'));
  const pair = await generateKeypair();
  issuerKey = { privateKey: pair.privateKey, publicKey: pair.publicKey, kid: 'test-key' };
  publicKey = base64urlEncode(pair.publicKey);
  ({ jws } = await issue({
    iss: ISSUER,
    kind: 'evidence',
    type: 'com.example/check',
    privateKey: pair.privateKey,
    kid: 'test-key',
  }));
});

afterAll(async () => {
  await Promise.all(open.map((client) => client.close()));
  await rm(bundleDir, { recursive: true, force: true });
});

describe('results match the published output schema', () => {
  it.each(TOOLS)('%s: success', async (name) => {
    const result = await call(await connect(), name, validArgs[name]());
    expect(result.isError).not.toBe(true);
    expect(successSchemas[name].safeParse(result.structuredContent).error).toBeUndefined();
    expect(result.structuredContent._meta).toMatchObject({
      serverName: 'peac-mcp-server',
      wireFormatVersion: '0.2',
      registeredTools: [...TOOLS],
    });
  });

  it('peac_verify: failed verification', async () => {
    const other = base64urlEncode((await generateKeypair()).publicKey);
    const { structuredContent } = await call(await connect(), 'peac_verify', {
      jws,
      public_key_base64url: other,
    });
    expect(structuredContent).toMatchObject({ ok: false, code: 'E_INVALID_SIGNATURE' });
  });

  it('peac_inspect: full claims', async () => {
    const client = await connect((policy) => {
      policy.redaction.inspect_full_claims = true;
    });
    const { structuredContent } = await call(client, 'peac_inspect', { jws, full_claims: true });
    expect(structuredContent.fullPayload).toBeDefined();
  });
});

describe('incomplete results', () => {
  const missing: Record<Tool, string> = {
    peac_verify: 'checks',
    peac_inspect: 'payloadMeta',
    peac_decode: 'payload',
    peac_issue: 'claimsSummary',
    peac_create_bundle: 'fileCount',
  };

  it.each(TOOLS)('%s: a success without a required member fails the server check', async (name) => {
    const result = await call(await connect(), name, validArgs[name]());
    const schema = toolResultSchema(successSchemas[name]);
    expect(schema.safeParse(result.structuredContent).success).toBe(true);
    const { [missing[name]]: removed, ...rest } = result.structuredContent;
    expect(removed).toBeDefined();
    expect(schema.safeParse(rest).success).toBe(false);
  });

  it('ok stays required where every result carries it', async () => {
    const { tools } = await (await connect()).listTools();
    const required = tools.filter((tool) => tool.outputSchema?.required?.includes('ok'));
    expect(required.map((tool) => tool.name).sort()).toEqual([
      'peac_create_bundle',
      'peac_issue',
      'peac_verify',
    ]);
  });
});

describe('error results reach the client with their code', () => {
  const malformed: Record<Tool, Record<string, unknown>> = {
    peac_verify: { jws: 'not-a-jws' },
    peac_inspect: { jws: 'not-a-jws' },
    peac_decode: { jws: 'not-a-jws' },
    peac_issue: { kind: 'evidence', type: 'com.example/check', policy: { uri: `${ISSUER}/p` } },
    peac_create_bundle: { receipts: ['not-a-jws'], output_path: '../outside' },
  };

  it.each(TOOLS)('%s: refused input', async (name) => {
    const result = await call(await connect(), name, malformed[name]);
    expect(result.isError).toBe(true);
    expect(result.structuredContent.code).toMatch(/^E_/);
  });

  it.each(TOOLS)('%s: disabled by policy', async (name) => {
    const client = await connect((policy) => {
      policy.tools[name] = { enabled: false };
    });
    const result = await call(client, name, validArgs[name]());
    expect(result.isError).toBe(true);
    expect(result.structuredContent.code).toBe('E_MCP_TOOL_DISABLED');
  });

  it('input nested too deep', async () => {
    let value: unknown = 1;
    for (let i = 0; i < 20; i++) value = { value };
    const result = await call(await connect(), 'peac_issue', {
      kind: 'evidence',
      type: 'com.example/check',
      extensions: { 'com.example/data': value },
    });
    expect(result.structuredContent.code).toBe('E_MCP_INPUT_TOO_DEEP');
  });

  it('server at capacity', async () => {
    const client = await connect((policy) => {
      policy.limits.max_concurrency = 1;
    });
    const results = await Promise.all(
      Array.from({ length: 5 }, () => call(client, 'peac_verify', validArgs.peac_verify()))
    );
    const codes = results.map((result) => result.structuredContent.code);
    expect(codes).toContain('E_MCP_CONCURRENCY_LIMIT');
  });

  it.each(TOOLS)('%s: response over the size limit', async (name) => {
    const client = await connect((policy) => {
      policy.limits.max_response_bytes = 200;
    });
    const result = await call(client, name, validArgs[name]());
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      code: 'E_MCP_OUTPUT_TOO_LARGE',
      retryable: expect.any(Boolean),
      next_action: expect.any(String),
    });
  });
});
