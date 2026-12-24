/**
 * Built `peac` bin surface test.
 *
 * Runs the built @peac/cli bin (the file its package.json `bin.peac` entry
 * points to) from a working directory outside the repository, and checks
 * that:
 *
 *   1. `--version` prints the @peac/cli package version, so the result does
 *      not depend on where the bin is invoked from;
 *   2. `--help` lists every documented top-level command, and each command
 *      with documented subcommands lists them (scripts/lib/cli-documented-commands.mjs);
 *   3. `bundle create` and `bundle verify` run end to end offline on the
 *      committed sample records;
 *   4. `decode` and `verify` print a record's own claims in either format, and
 *      each sample under `invalid/` fails with the code it documents.
 *
 * The packed-tarball counterpart (installed bin from `pnpm pack`) runs in
 * scripts/release/pack-install-smoke.mjs.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { base64urlEncode, generateKeypair, sign, signWire02 } from '@peac/crypto';
import { issue } from '@peac/protocol';
import {
  CLI_DOCUMENTED_COMMANDS,
  findMissingDocumentedCommands,
  parseHelpCommands,
} from '../../scripts/lib/cli-documented-commands.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..', '..');
const CLI_DIR = join(REPO_ROOT, 'packages', 'cli');
const CLI_PKG = JSON.parse(readFileSync(join(CLI_DIR, 'package.json'), 'utf8')) as {
  version: string;
  bin: { peac: string };
};
const CLI_BIN = join(CLI_DIR, CLI_PKG.bin.peac);

const SPAWN_TIMEOUT_MS = 30_000;

let workDir: string;

function runCli(
  args: string[],
  env: Record<string, string> = {}
): { status: number; stdout: string; output: string } {
  try {
    const stdout = execFileSync(process.execPath, [CLI_BIN, ...args], {
      cwd: workDir,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: SPAWN_TIMEOUT_MS,
    });
    return { status: 0, stdout, output: stdout };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    const stdout = e.stdout ?? '';
    return { status: e.status ?? -1, stdout, output: `${stdout}${e.stderr ?? ''}` };
  }
}

function helpFor(path: string[]): string {
  const result = runCli([...path, '--help']);
  expect(result.status, result.output).toBe(0);
  return result.stdout;
}

beforeAll(() => {
  if (!existsSync(CLI_BIN)) {
    throw new Error('CLI not built. Run "pnpm --filter @peac/cli build" first.');
  }
  // Outside the repository, so no lookup relative to the working directory
  // can find packages/cli/package.json.
  workDir = mkdtempSync(join(tmpdir(), 'peac-cli-bin-surface-'));
});

afterAll(() => {
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

describe('help output parser', () => {
  const sample = [
    'Usage: peac [options] [command]',
    '',
    'Options:',
    '  -V, --version          output the version number',
    '',
    'Commands:',
    '  verify [options] <jws> Verify a record',
    '  emit                   Issue signed records over events emitted by',
    '                         external systems',
    '  list|ls                List entries',
    '  help [command]         display help for command',
    '',
  ].join('\n');

  it('reads command names and aliases, skipping wrapped description lines', () => {
    expect(parseHelpCommands(sample)).toEqual(['verify', 'emit', 'list', 'ls', 'help']);
  });

  it('returns no commands when there is no Commands section', () => {
    expect(parseHelpCommands('Usage: peac [options]\n')).toEqual([]);
  });

  it('reports documented commands that the help output does not list', () => {
    const missing = findMissingDocumentedCommands((path) =>
      path.length === 0 ? sample : 'Commands:\n'
    );
    expect(missing).toContain('bundle');
    expect(missing).toContain('policy');
    expect(missing).not.toContain('verify');
  });
});

describe('built peac bin', () => {
  it('--version prints the @peac/cli package version', () => {
    const result = runCli(['--version']);
    expect(result.status, result.output).toBe(0);
    expect(result.stdout.trim()).toBe(CLI_PKG.version);
  });

  it('--help lists every documented top-level command', () => {
    const listed = parseHelpCommands(helpFor([]));
    for (const command of Object.keys(CLI_DOCUMENTED_COMMANDS)) {
      expect(listed, `peac ${command}`).toContain(command);
    }
  });

  it('lists every documented subcommand', () => {
    expect(findMissingDocumentedCommands(helpFor)).toEqual([]);
  });
});

describe('peac bundle (built bin, offline)', () => {
  let samplesDir: string;

  beforeAll(() => {
    samplesDir = join(workDir, 'samples');
    const generated = runCli(['samples', 'generate', '-o', samplesDir]);
    expect(generated.status, generated.output).toBe(0);
  });

  it('creates a bundle from sample records and verifies it', () => {
    const receiptsDir = join(samplesDir, 'valid');
    const keysPath = join(samplesDir, 'bundles', 'sandbox-jwks.json');
    expect(readdirSync(receiptsDir).some((f) => f.endsWith('.jws'))).toBe(true);
    expect(existsSync(keysPath)).toBe(true);

    const bundlePath = join(workDir, 'evidence.peacbundle');
    const created = runCli([
      'bundle',
      'create',
      '--dispute',
      '01JD0000000000000000000000',
      '--receipts',
      receiptsDir,
      '--keys',
      keysPath,
      '--output',
      bundlePath,
    ]);
    expect(created.status, created.output).toBe(0);
    expect(existsSync(bundlePath)).toBe(true);

    const info = runCli(['bundle', 'info', bundlePath]);
    expect(info.status, info.output).toBe(0);

    const verified = runCli(['bundle', 'verify', bundlePath, '--format', 'json']);
    expect(verified.status, verified.output).toBe(0);
    const report = JSON.parse(verified.stdout) as {
      auditor_summary?: { recommendation?: string };
    };
    expect(report.auditor_summary?.recommendation).toBe('valid');
  });
});

describe('peac decode and verify (built bin, offline)', () => {
  // A loopback issuer: key discovery is refused before any request is made.
  const ISSUER = 'https://127.0.0.1';
  const LEGACY_LABELS =
    /undefined|Receipt ID|Audience|Amount|Payment|Expires|\b(aud|rid|amt|cur|exp):/;

  let privateKey: Uint8Array;
  let publicKey: Uint8Array;

  function writeRecord(name: string, jws: string): string {
    const file = join(workDir, name);
    writeFileSync(file, jws);
    return file;
  }

  async function currentRecord(name: string, options: Record<string, unknown> = {}) {
    const { jws } = await issue({
      iss: ISSUER,
      kind: 'evidence',
      type: 'org.example/decode-test',
      jti: 'record-1',
      sub: 'agent:42',
      pillars: ['access', 'safety'],
      policy: { digest: `sha256:${'ab'.repeat(32)}` },
      extensions: { 'com.example/x': { a: 1 } },
      ...options,
      privateKey,
      kid: 'k-1',
    } as Parameters<typeof issue>[0]);
    return writeRecord(name, jws);
  }

  beforeAll(async () => {
    ({ privateKey, publicKey } = await generateKeypair());
  });

  it('decode prints the claims of a current-format record', async () => {
    const result = runCli(['decode', await currentRecord('current.jws')]);
    expect(result.status, result.output).toBe(0);
    for (const line of [
      'PEAC Receipt (Decoded, Not Verified)',
      '   typ: interaction-record+jwt',
      '   peac_version: 0.2',
      '   kind: evidence',
      '   type: org.example/decode-test',
      `   iss: ${ISSUER}`,
      '   jti: record-1',
      '   sub: agent:42',
      '   pillars: ["access","safety"]',
      `     "digest": "sha256:${'ab'.repeat(32)}"`,
      '     "com.example/x": {',
    ]) {
      expect(result.stdout.split('\n')).toContain(line);
    }
    expect(result.stdout).toMatch(/^ {3}iat: \d+ \(\d{4}-\d\d-\d\dT[\d:.]+Z\)$/m);
    expect(result.output).not.toMatch(LEGACY_LABELS);
  });

  it('decode keeps its output for a legacy receipt', async () => {
    const claims = {
      iss: ISSUER,
      aud: 'https://aud.example',
      iat: 1767225600,
      exp: 4102444800,
      rid: '01940000-0000-7000-8000-0000000000aa',
      amt: 1000,
      cur: 'USD',
      payment: {
        rail: 'stripe',
        reference: 'pi_1',
        amount: 1000,
        currency: 'USD',
        asset: 'USD',
        env: 'test',
        evidence: {},
      },
      subject: { uri: 'https://aud.example/r' },
      ext: { 'com.example/x': { a: 1 } },
    };
    const file = writeRecord('legacy.jws', await sign(claims, privateKey, 'k-1'));
    const result = runCli(['decode', file]);
    expect(result.status, result.output).toBe(0);
    expect(result.stdout).toBe(`PEAC Receipt (Decoded, Not Verified)

Header:
   typ: peac-receipt/0.1
   alg: EdDSA
   kid: k-1

Claims:
   iss: https://127.0.0.1
   aud: https://aud.example
   iat: 1767225600 (2026-01-01T00:00:00.000Z)
   exp: 4102444800 (2100-01-01T00:00:00.000Z)
   rid: 01940000-0000-7000-8000-0000000000aa
   amt: 1000
   cur: USD

Payment:
   rail:      stripe
   reference: pi_1
   amount:    1000
   currency:  USD

Subject:
   uri: https://aud.example/r

Extensions:
{
  "com.example/x": {
    "a": 1
  }
}
`);

    const verified = runCli(['verify', file]);
    expect(verified.status).toBe(1);
    expect(verified.stdout).toContain(`Receipt Information:
   Receipt ID: 01940000-0000-7000-8000-0000000000aa
   Issuer:     https://127.0.0.1
   Audience:   https://aud.example
   Amount:     1000 USD
   Payment:    stripe (pi_1)
   Issued:     2026-01-01T00:00:00.000Z
   Expires:    2100-01-01T00:00:00.000Z
`);
    expect(verified.stdout).toContain('Verification failed: E_VERIFY_KEY_FETCH_BLOCKED');
  });

  it('decode prints a legacy receipt without a payment', async () => {
    const claims = { iss: ISSUER, aud: 'https://aud.example', iat: 1767225600, rid: 'r-1' };
    const file = writeRecord('attestation.jws', await sign(claims, privateKey, 'k-1'));
    const result = runCli(['decode', file]);
    expect(result.status, result.output).toBe(0);
    expect(result.stdout).toContain('   rid: r-1\n');
    expect(result.output).not.toMatch(/undefined|Payment/);
  });

  it.each([
    ['an issuer whose keys cannot be fetched', ISSUER, 'E_VERIFY_KEY_FETCH_BLOCKED'],
    ['an issuer without an origin', 'did:web:issuer.example', 'E_VERIFY_ISSUER_CONFIG_INVALID'],
  ])('verify without a key fails closed for %s', async (_name, iss, code) => {
    const result = runCli(['verify', await currentRecord('no-key.jws', { iss })]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('   type: org.example/decode-test\n');
    expect(result.stdout).toContain(`Verification failed: ${code}\n`);
    expect(result.output).not.toMatch(LEGACY_LABELS);
    expect(result.output).not.toMatch(/Signature valid|TypeError|Cannot read/);
  });

  it('verify without a key reports a valid signature only for the published key', async () => {
    // Replaces key discovery in the spawned process, so that nothing is fetched.
    const preload = join(workDir, 'published-keys.cjs');
    writeFileSync(
      preload,
      `const Module = require('node:module');
       const load = Module._load;
       Module._load = function (request, ...rest) {
         const loaded = load.call(this, request, ...rest);
         if (request !== '@peac/protocol') return loaded;
         const jwks = JSON.parse(process.env.TEST_JWKS);
         return { ...loaded, resolveJWKS: async () => ({ ok: true, jwks }) };
       };`
    );
    const file = await currentRecord('published.jws');
    const verifyWith = (key: Uint8Array) =>
      runCli(['verify', file], {
        NODE_OPTIONS: `--require "${preload}"`,
        TEST_JWKS: JSON.stringify({
          keys: [{ kty: 'OKP', crv: 'Ed25519', x: base64urlEncode(key), kid: 'k-1' }],
        }),
      });

    const passed = verifyWith(publicKey);
    expect(passed.status, passed.output).toBe(0);
    expect(passed.stdout).toMatch(/^Signature valid!$/m);
    expect(passed.output).not.toMatch(LEGACY_LABELS);

    const failed = verifyWith((await generateKeypair()).publicKey);
    expect(failed.status).toBe(1);
    expect(failed.stdout).toContain('Verification failed: E_INVALID_SIGNATURE\n');
    expect(failed.stdout).not.toContain('Signature valid');
  });

  it('verify without a key refuses a record outside the format', async () => {
    const claims = {
      peac_version: '0.2',
      kind: 'evidence',
      type: 'org.example/x',
      iat: 1,
      jti: 'j',
    };
    const file = writeRecord('no-iss.jws', await signWire02(claims, privateKey, 'k-1'));
    const result = runCli(['verify', file]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('Verification failed: E_INVALID_FORMAT\n');
  });

  it('a claim value cannot add a line to the output', async () => {
    const file = await currentRecord('newline.jws', {
      sub: 'a\nSignature valid!\u001b[2K\u2028b',
      extensions: { 'com.example/x': { note: '\u202eSignature valid!\u009b' } },
    });
    for (const command of ['decode', 'verify']) {
      const result = runCli([command, file]);
      expect(result.output).not.toMatch(/^Signature valid/m);
      expect(result.output).toContain('   sub: a\\u{a}Signature valid!\\u{1b}[2K\\u{2028}b\n');
      expect(result.output).not.toMatch(/[\u001b\u009b\u2028\u202e]/);
    }
  });

  it('a refused record cannot add a line to the offline verification output', async () => {
    const jwk = { kty: 'OKP', crv: 'Ed25519', x: base64urlEncode(publicKey), kid: 'k-1' };
    const keyFile = join(workDir, 'offline-key.json');
    writeFileSync(keyFile, JSON.stringify(jwk));
    const segment = (value: unknown) =>
      base64urlEncode(new TextEncoder().encode(JSON.stringify(value)));
    const text = 'x\nSignature valid (offline).\u001b[8m\u202e';
    const headers = [
      { alg: text, typ: 'interaction-record+jwt', kid: 'k-1' },
      { alg: 'EdDSA', typ: text, kid: 'k-1' },
    ];
    for (const header of headers) {
      const token = `${segment(header)}.${segment({ iss: ISSUER })}.${segment('x')}`;
      const result = runCli(['verify', writeRecord('refused.jws', token), '--public-key', keyFile]);
      expect(result.status).toBe(1);
      expect(result.output).toContain('Verification failed: ');
      expect(result.output).not.toMatch(/^Signature valid/m);
      expect(result.output).not.toMatch(/[\u001b\u202e]/);
    }
  });

  it('each sample under invalid/ fails with the code it documents', () => {
    const dir = join(workDir, 'invalid-samples');
    expect(runCli(['samples', 'generate', '-o', dir]).status).toBe(0);
    const ids = readdirSync(join(dir, 'invalid')).map((f) => f.replace(/\.jws$/, ''));
    expect(ids.sort()).toEqual(['future-iat', 'missing-iss']);
    for (const id of ids) {
      const shown = runCli(['samples', '--json', 'show', id]);
      const { expectedError } = JSON.parse(shown.stdout) as { expectedError: string };
      const result = runCli([
        'verify',
        join(dir, 'invalid', `${id}.jws`),
        '--public-key',
        join(dir, 'bundles', 'sandbox-jwks.json'),
      ]);
      expect(result.status, id).toBe(1);
      expect(result.stdout, id).toContain(`   Code: ${expectedError}\n`);
    }
  });
});
