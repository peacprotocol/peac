/**
 * Offline tests for scripts/verify-x402-drift-snapshot.mjs.
 *
 * A small synthetic copy of the upstream text is changed one way at a time; each
 * change must be reported. No test reads the network.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  checkLive,
  compareSnapshot,
  validateSnapshot,
} from '../../scripts/verify-x402-drift-snapshot.mjs';
import { ROOT, runLive, runScript } from './lib/drift-check';

const SCRIPT = join(ROOT, 'scripts', 'verify-x402-drift-snapshot.mjs');
const PINNED = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);

const OFFER_RECEIPT = `# Offer and Receipt Extension

**3.1 Common Object Shape**

| Field         | Type    | Required     | Description                 |
| ------------- | ------- | ------------ | --------------------------- |
| \`format\`      | string  | Yes          | \`"eip712"\` or \`"jws"\`     |
| \`payload\`     | object  | EIP-712 only | Payload                     |
| \`acceptIndex\` | integer | No           | Index into \`accepts[]\`     |

**3.3 JWS Header Requirements**

For JWS format, the header MUST include:

| Field | Type   | Required | Description |
| ----- | ------ | -------- | ----------- |
| \`alg\` | string | Yes      | Algorithm   |
| \`jwk\` | object | No       | Public key  |

**4. Signed Offer**

**4.1 Placement**

\`\`\`
extensions["offer-receipt"].info.offers[]
\`\`\`

**4.2 Offer Payload Fields**

Each element contains the following fields:

| Field        | Type   | Required | Description |
| ------------ | ------ | -------- | ----------- |
| \`scheme\`     | string | Yes      | Scheme      |
| \`validUntil\` | number | Optional | Expiry      |

**5. Receipt**

**5.1 Placement**

\`\`\`
extensions["offer-receipt"].info.receipt
\`\`\`

**5.2 Receipt Payload Fields**

| Field      | Type   | Required | Description |
| ---------- | ------ | -------- | ----------- |
| \`payer\`    | string | Yes      | Payer       |
| \`issuedAt\` | number | Yes      | Issue time  |

**5.3 EIP-712 Types**
`;

const CORE = `# Protocol

## 5. Types

### 5.3 SettlementResponse Schema

### 5.3.1 JSON Structure

\`\`\`json
{ "success": true }
\`\`\`

### 5.3.2 Field Descriptions

| Field Name    | Type      | Required | Description |
| ------------- | --------- | -------- | ----------- |
| \`success\`     | \`boolean\` | Required | Outcome     |
| \`transaction\` | \`string\`  | Required | Hash (empty string if nothing was broadcast) |

### 5.4 VerifyResponse Schema

| Field Name | Type      | Required | Description |
| ---------- | --------- | -------- | ----------- |
| \`isValid\`  | \`boolean\` | Required | Validity    |

## 9. Error Handling

- **\`invalid_network\`**: Network is not supported
- **\`settlement_pending\`**: Broadcast but not confirmed.
  Facilitators MAY return this **non-terminal** code.

## 10. Security Considerations
`;

const SNAPSHOT = {
  upstream: {
    repository: 'x402-foundation/x402',
    commit: PINNED,
    spec: 'specs/extensions/extension-offer-and-receipt.md',
  },
  signed_artifact: {
    fields: {
      format: { type: 'string', required: true },
      payload: { type: 'object', required: 'eip712_only' },
      acceptIndex: { type: 'integer', required: false },
    },
    definitions: { format: ['`"eip712"` or `"jws"`'] },
  },
  extension_nesting: {
    path: 'extensions["offer-receipt"].info',
    fields: {
      offers: { type: 'array', required: true },
      receipt: { type: 'object', required: false },
    },
  },
  offer_payload: {
    fields: {
      scheme: { type: 'string', required: true },
      validUntil: { type: 'number', required: false },
    },
  },
  receipt_payload: {
    fields: {
      payer: { type: 'string', required: true },
      issuedAt: { type: 'number', required: true },
    },
  },
  jws_header: {
    fields: {
      alg: { type: 'string', required: true },
      jwk: { type: 'object', required: false },
    },
  },
  settlement_response: {
    fields: {
      success: { type: 'boolean', required: true },
      transaction: { type: 'string', required: true },
    },
    definitions: { transaction: ['empty string if nothing was broadcast'] },
  },
  settlement_error_codes: {
    codes: ['invalid_network', 'settlement_pending'],
    definitions: { settlement_pending: ['**non-terminal**'] },
  },
  schemes: { names: ['exact', 'upto'] },
};

type Source = { offerReceipt: string; core: string; httpTransport: string; schemes: string[] };

const upstream = (): Source => ({
  offerReceipt: OFFER_RECEIPT,
  core: CORE,
  httpTransport: '# HTTP Transport\n',
  schemes: ['exact', 'upto'],
});

/** Replace text that must occur exactly once, so a probe can never be a no-op. */
function swap(text: string, from: string | RegExp, to: string): string {
  const pattern = typeof from === 'string' ? from : new RegExp(from, 'g');
  expect(text.split(pattern)).toHaveLength(2);
  return text.replace(from, to);
}

const row = (name: string) => new RegExp(`\\| \`${name}\` .*\\n`);
const inOffers = (from: string | RegExp, to: string) => (s: Source) => {
  s.offerReceipt = swap(s.offerReceipt, from, to);
};
const inCore = (from: string | RegExp, to: string) => (s: Source) => {
  s.core = swap(s.core, from, to);
};

const LAST_OFFER_ROW = /\| `validUntil` .*\n/;
const lastOfferRow = '| `validUntil` | number | Optional | Expiry      |\n';
const unreadableTable = (line: string) =>
  `offer_payload: could not be read from the upstream text: unexpected table row in "Offer Payload Fields": ${line}`;
const unreadableCode = (line: string) =>
  `settlement_error_codes: could not be read from the upstream text: unreadable line in "Error Handling": ${line}`;

const PROBES: Array<[string, (s: Source) => void, string]> = [
  [
    'an added envelope field',
    inOffers(/\| `acceptIndex`/, '| `nonce` | string | Yes | Nonce |\n| `acceptIndex`'),
    'signed_artifact: upstream added field "nonce"',
  ],
  [
    'a changed envelope field type',
    inOffers('| `acceptIndex` | integer |', '| `acceptIndex` | string |'),
    'signed_artifact: field "acceptIndex" type changed from "integer" to "string"',
  ],
  [
    'an envelope field that became required for every format',
    inOffers('| EIP-712 only |', '| Yes |'),
    'signed_artifact: field "payload" required changed from "eip712_only" to "true"',
  ],
  [
    'a changed set of formats',
    inOffers('`"eip712"` or `"jws"`', '`"eip712"`, `"jws"` or `"cose"`'),
    'signed_artifact: the definition of "format" no longer says "`"eip712"` or `"jws"`"',
  ],
  [
    'an added extension member',
    inOffers(
      'extensions["offer-receipt"].info.receipt\n',
      'extensions["offer-receipt"].info.receipt\nextensions["offer-receipt"].info.refund\n'
    ),
    'extension_nesting: upstream added placement "extensions["offer-receipt"].info.refund"',
  ],
  [
    'an extension section without placements',
    (s) => {
      s.offerReceipt = s.offerReceipt.replaceAll('\nextensions[', '\n- extensions[');
    },
    'extension_nesting: could not be read from the upstream text: no placements found',
  ],
  [
    'a type with an escaped pipe',
    inOffers('| `validUntil` | number |', '| `validUntil` | number \\| string |'),
    'offer_payload: field "validUntil" type changed from "number" to "number \\| string"',
  ],
  [
    'a field listed twice',
    inOffers(LAST_OFFER_ROW, lastOfferRow.repeat(2)),
    'offer_payload: could not be read from the upstream text: duplicate field "validUntil" in "Offer Payload Fields"',
  ],
  [
    'a section that occurs twice',
    inOffers('**5. Receipt**\n', '**4.9 Offer Payload Fields**\n\n**5. Receipt**\n'),
    'offer_payload: could not be read from the upstream text: expected one section "Offer Payload Fields", found 2',
  ],
  [
    'a placement inside an HTML comment',
    inOffers(
      'extensions["offer-receipt"].info.receipt',
      '<!--\nextensions["offer-receipt"].info.receipt\n-->'
    ),
    'extension_nesting: upstream removed placement "extensions["offer-receipt"].info.receipt"',
  ],
  [
    'a second table with the same columns',
    inOffers(
      LAST_OFFER_ROW,
      `${lastOfferRow}\n| Field | Type | Required |\n| - | - | - |\n| \`nonce\` | string | Yes |\n`
    ),
    'offer_payload: could not be read from the upstream text: expected one field table in "Offer Payload Fields", found 2',
  ],
  [
    'a second table with other columns',
    inOffers(
      LAST_OFFER_ROW,
      `${lastOfferRow}\n| Name | Type | Required |\n| - | - | - |\n| \`nonce\` | string | Yes |\n`
    ),
    unreadableTable('| Name | Type | Required |'),
  ],
  [
    'a last row without a leading pipe',
    inOffers(LAST_OFFER_ROW, `${lastOfferRow}\`nonce\` | string | Yes | Nonce |\n`),
    unreadableTable('`nonce` | string | Yes | Nonce |'),
  ],
  [
    'text joined to the end of a table',
    inOffers(LAST_OFFER_ROW, `${lastOfferRow}\`nonce\`\n`),
    unreadableTable('`nonce`'),
  ],
  [
    'rows cut off from their table',
    inOffers(LAST_OFFER_ROW, `\n${lastOfferRow}`),
    unreadableTable(lastOfferRow.trim()),
  ],
  [
    'a table without a delimiter row',
    inOffers('| ------------ | ------ | -------- | ----------- |\n| `scheme`', '| `scheme`'),
    'offer_payload: could not be read from the upstream text: the field table in "Offer Payload Fields" has no delimiter row',
  ],
  [
    'a table inside an HTML comment',
    (s) => {
      s.offerReceipt = swap(
        s.offerReceipt,
        '| Field        | Type ',
        '<!--\n| Field        | Type '
      );
      s.offerReceipt = swap(s.offerReceipt, LAST_OFFER_ROW, `${lastOfferRow}-->\n`);
    },
    'offer_payload: could not be read from the upstream text: expected one field table in "Offer Payload Fields", found 0',
  ],
  [
    'a removed offer field',
    inOffers(row('scheme'), ''),
    'offer_payload: upstream removed field "scheme"',
  ],
  [
    'an added offer field',
    inOffers(/\| `validUntil`/, '| `nonce` | string | Yes | Nonce |\n| `validUntil`'),
    'offer_payload: upstream added field "nonce"',
  ],
  [
    'a changed offer field type',
    inOffers('| `validUntil` | number |', '| `validUntil` | string |'),
    'offer_payload: field "validUntil" type changed from "number" to "string"',
  ],
  [
    'an optional field that became required',
    inOffers('| `validUntil` | number | Optional |', '| `validUntil` | number | Yes |'),
    'offer_payload: field "validUntil" required changed from "false" to "true"',
  ],
  [
    'a removed receipt field',
    inOffers(row('issuedAt'), ''),
    'receipt_payload: upstream removed field "issuedAt"',
  ],
  [
    'an added JWS header field',
    inOffers(/\| `jwk`/, '| `x5c` | array | No | Chain |\n| `jwk`'),
    'jws_header: upstream added field "x5c"',
  ],
  [
    'an empty table',
    (s) => {
      s.offerReceipt = swap(swap(s.offerReceipt, row('payer'), ''), row('issuedAt'), '');
    },
    'receipt_payload: could not be read from the upstream text: the field table in "Receipt Payload Fields" has no rows',
  ],
  [
    'a table whose columns changed',
    inOffers('| Field        | Type ', '| Name | Kind '),
    'offer_payload: could not be read from the upstream text: expected one field table in "Offer Payload Fields", found 0',
  ],
  [
    'a renamed section',
    inOffers('**4.2 Offer Payload Fields**', '**4.2 Offer Fields**'),
    'offer_payload: could not be read from the upstream text: expected one section "Offer Payload Fields", found 0',
  ],
  [
    'a required column with an unknown value',
    inOffers('| `validUntil` | number | Optional |', '| `validUntil` | number | Maybe |'),
    'offer_payload: could not be read from the upstream text: unreadable row in "Offer Payload Fields": | `validUntil` | number | Maybe | Expiry      |',
  ],
  [
    'an added settlement field',
    inCore(/\| `transaction`/, '| `amount` | `string` | Optional | Amount |\n| `transaction`'),
    'settlement_response: upstream added field "amount"',
  ],
  [
    'a changed meaning of an empty transaction',
    inCore('empty string if nothing was broadcast', 'empty string if settlement failed'),
    'settlement_response: the definition of "transaction" no longer says "empty string if nothing was broadcast"',
  ],
  [
    'a removed error code',
    inCore(/- \*\*`settlement_pending`\*\*[^]*?code\.\n/, ''),
    'settlement_error_codes: upstream removed error code "settlement_pending"',
  ],
  [
    'an added error code',
    inCore(
      '- **`settlement_pending`**',
      '- **`settlement_partial`**: Partial\n- **`settlement_pending`**'
    ),
    'settlement_error_codes: upstream added error code "settlement_partial"',
  ],
  ...[
    '- `settlement_partial`: Partial',
    '- **settlement_partial**: Partial',
    '- **`settlement_partial`:** Partial',
    '- **`settlement_partial`** (deprecated): Partial',
    '- **`settlement_partial`** - Partial',
    '  - **`settlement_partial`**: Partial',
    '+ **`settlement_partial`**: Partial',
    '1. **`settlement_partial`**: Partial',
    '| `settlement_partial` | Partial |',
  ].map((line): (typeof PROBES)[number] => [
    `an error code written as "${line}"`,
    inCore('- **`settlement_pending`**', `${line}\n- **\`settlement_pending\`**`),
    unreadableCode(line.trim()),
  ]),
  [
    'an error code listed twice',
    inCore(
      '- **`settlement_pending`**',
      '- **`invalid_network`**: Again\n- **`settlement_pending`**'
    ),
    'settlement_error_codes: could not be read from the upstream text: duplicate error code "invalid_network"',
  ],
  [
    'an error code whose meaning changed',
    inCore('**non-terminal**', 'terminal'),
    'settlement_error_codes: the definition of "settlement_pending" no longer says "**non-terminal**"',
  ],
  [
    'an error section without codes',
    (s) => {
      s.core = swap(s.core, /## 9\. Error Handling[^]*## 10\./, '## 9. Error Handling\n\n## 10.');
    },
    'settlement_error_codes: could not be read from the upstream text: no error codes found in "Error Handling"',
  ],
  [
    'a missing scheme',
    (s) => {
      s.schemes = ['exact'];
    },
    'schemes: upstream removed scheme "upto"',
  ],
  [
    'a new scheme',
    (s) => {
      s.schemes = ['exact', 'stream', 'upto'];
    },
    'schemes: upstream added scheme "stream"',
  ],
  [
    'an empty scheme directory',
    (s) => {
      s.schemes = [];
    },
    'schemes: could not be read from the upstream text: no directories in specs/schemes',
  ],
  [
    'an empty HTTP transport document',
    (s) => {
      s.httpTransport = '\n';
    },
    'http_transport: could not be read from the upstream text: specs/transports-v2/http.md is empty',
  ],
];

describe('compareSnapshot', () => {
  it('reports nothing when the upstream text matches', () => {
    expect(compareSnapshot(SNAPSHOT, upstream())).toEqual([]);
  });

  it.each(PROBES)('reports %s', (_name, change, message) => {
    const source = upstream();
    change(source);
    expect(compareSnapshot(SNAPSHOT, source)).toEqual([message]);
  });

  it('does not take a pipe in a code span or an escaped pipe for a table row', () => {
    const source = upstream();
    inOffers(LAST_OFFER_ROW, `${lastOfferRow}\nUse \`a | b\` or a \\| b.\n`)(source);
    expect(compareSnapshot(SNAPSHOT, source)).toEqual([]);
  });

  it('ignores tables and headings inside fenced code', () => {
    const source = upstream();
    source.offerReceipt +=
      '\n```text\n**4.2 Offer Payload Fields**\n| Field | Type | Required |\n```\n';
    expect(compareSnapshot(SNAPSHOT, source)).toEqual([]);
  });
});

describe('checkLive', () => {
  const reader = (byCommit: Record<string, Source>) => ({
    headCommit: () => HEAD,
    readCommit: async (commit: string) => {
      if (!byCommit[commit]) throw new Error(`HTTP 404 for ${commit}`);
      return byCommit[commit];
    },
  });

  it('passes when the pinned commit and the head of main both match', async () => {
    const result = await checkLive(SNAPSHOT, reader({ [PINNED]: upstream(), [HEAD]: upstream() }));
    expect(result.ok).toHaveLength(2);
    expect([...result.drift, ...result.errors]).toEqual([]);
  });

  it('reports a change at the head of main', async () => {
    const changed = { ...upstream(), schemes: ['exact', 'stream', 'upto'] };
    const result = await checkLive(SNAPSHOT, reader({ [PINNED]: upstream(), [HEAD]: changed }));
    expect(result.ok).toHaveLength(1);
    expect(result.drift).toEqual([
      `Lane 2 (head of main), ${HEAD.slice(0, 12)}: schemes: upstream added scheme "stream"`,
    ]);
  });

  it('reports upstream text that cannot be read', async () => {
    const result = await checkLive(SNAPSHOT, reader({ [PINNED]: upstream() }));
    expect(result.errors).toEqual([`Lane 2 (head of main): HTTP 404 for ${HEAD}`]);
  });
});

describe('command line', () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'x402-drift-'));
    writeFileSync(join(dir, 'snapshot.json'), JSON.stringify(SNAPSHOT));
    symlinkSync(SCRIPT, join(dir, 'link.mjs'));
    const files: Record<string, string> = {
      'specs/extensions/extension-offer-and-receipt.md': OFFER_RECEIPT,
      'specs/x402-specification-v2.md': CORE,
      'specs/transports-v2/http.md': '# HTTP Transport\n',
      'specs/schemes/README.md': 'not a scheme\n',
      'specs/schemes/exact/scheme_exact.md': '# Exact\n',
      'specs/schemes/upto/scheme_upto.md': '# Upto\n',
    };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const run = (...args: string[]) =>
    runScript(SCRIPT, ['--snapshot', join(dir, 'snapshot.json'), ...args]);

  it('exits 0 for a matching local copy', () => {
    const result = run('--source', dir);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('specs/transports-v2/http.md is only checked');
  });

  it('exits 1 and names the difference for a changed local copy', () => {
    mkdirSync(join(dir, 'specs/schemes/stream'));
    const result = run('--source', dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('X402 DRIFT DETECTED');
    expect(result.stderr).toContain('upstream added scheme "stream"');
    expect(result.stdout).toBe('');
  });

  it.each([[[]], [['--source']], [['--unknown']]])('exits 2 for arguments %j', (args) => {
    expect(run(...args).status).toBe(2);
  });

  it('runs when it is started through a symbolic link', () => {
    const result = runScript(join(dir, 'link.mjs'), ['--snapshot-only']);
    expect(result.stdout).toContain('OK: snapshot valid');
    expect(result.status).toBe(0);
  });
});

describe('--live against a stubbed upstream', () => {
  const RAW = 'https://raw.githubusercontent.com/x402-foundation/x402';
  const API = 'https://api.github.com/repos/x402-foundation/x402/contents/specs/schemes';
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'x402-live-'));
    writeFileSync(join(dir, 'snapshot.json'), JSON.stringify(SNAPSHOT));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const urlsAt = (commit: string, schemes: string[]) => ({
    [`${RAW}/${commit}/specs/extensions/extension-offer-and-receipt.md`]: OFFER_RECEIPT,
    [`${RAW}/${commit}/specs/x402-specification-v2.md`]: CORE,
    [`${RAW}/${commit}/specs/transports-v2/http.md`]: '# HTTP Transport\n',
    [`${API}?ref=${commit}`]: JSON.stringify([
      { type: 'file', name: 'README.md' },
      ...schemes.map((name) => ({ type: 'dir', name })),
    ]),
  });
  const live = (urls: Record<string, string>) =>
    runLive(SCRIPT, ['--snapshot', join(dir, 'snapshot.json')], {
      git: { 'refs/heads/main': `${HEAD}\trefs/heads/main\n` },
      urls,
    });
  const matching = {
    ...urlsAt(PINNED, ['exact', 'upto']),
    ...urlsAt(HEAD, ['exact', 'upto']),
  };

  it('exits 0 when both commits match, and reads exactly the pinned commit and main', () => {
    const result = live(matching);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.requests.map((r) => r.url).sort()).toEqual(Object.keys(matching).sort());
  });

  it('refuses redirects and sends the token to the API host only', () => {
    const { requests } = live(matching);
    expect(requests).toHaveLength(8);
    for (const { url, redirect, authorization } of requests) {
      expect(redirect).toBe('error');
      expect([url, authorization]).toEqual([
        url,
        new URL(url).origin === 'https://api.github.com' ? 'Bearer test-token' : undefined,
      ]);
    }
  });

  it('exits 1 when only the head of main has changed', () => {
    const result = live({ ...matching, ...urlsAt(HEAD, ['exact', 'stream', 'upto']) });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('Lane 1 (pinned commit) OK');
    expect(result.stderr).toContain(
      `Lane 2 (head of main), ${HEAD.slice(0, 12)}: schemes: upstream added scheme "stream"`
    );
  });

  it('exits 1 when upstream cannot be read', () => {
    const result = live(urlsAt(PINNED, ['exact', 'upto']));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('CHECK FAILED');
    expect(result.stderr).toContain('HTTP 404');
  });
});

describe('vendored snapshot and workflow', () => {
  const vendored = JSON.parse(
    readFileSync(join(ROOT, 'specs/upstream/x402/type-snapshot.json'), 'utf8')
  );

  it('the vendored snapshot is valid', () => {
    expect(() => validateSnapshot(vendored)).not.toThrow();
  });

  it.each([
    'signed_artifact',
    'extension_nesting',
    'offer_payload',
    'jws_header',
    'settlement_response',
    'settlement_error_codes',
    'schemes',
  ])('a snapshot without %s is rejected', (group) => {
    expect(() => validateSnapshot({ ...vendored, [group]: undefined })).toThrow(group);
  });

  it.each([
    [
      'a short commit',
      { upstream: { ...vendored.upstream, commit: 'f465cd83' } },
      'upstream.commit',
    ],
    [
      'another repository',
      { upstream: { ...vendored.upstream, repository: 'example/x402' } },
      'upstream.repository',
    ],
    [
      'a definition for a field that is not recorded',
      { jws_header: { ...vendored.jws_header, definitions: { typ: ['JWS'] } } },
      'jws_header.definitions',
    ],
  ])('a snapshot with %s is rejected', (_name, change, message) => {
    expect(() => validateSnapshot({ ...vendored, ...change })).toThrow(message);
  });

  it('the scheduled workflow runs the live check with read-only permissions', () => {
    const workflow = readFileSync(join(ROOT, '.github/workflows/x402-drift.yml'), 'utf8');
    expect(workflow).toContain('run: node scripts/verify-x402-drift-snapshot.mjs --live');
    expect(workflow).toMatch(/^permissions:\n {2}contents: read\n\n/m);
    expect(workflow).toContain('persist-credentials: false');
  });
});
