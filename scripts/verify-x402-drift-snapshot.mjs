#!/usr/bin/env node
/**
 * x402 specification drift verifier.
 *
 * Compares the vendored snapshot (specs/upstream/x402/type-snapshot.json) with
 * the upstream x402 specification: the signed artifact envelope and its place in
 * extensions, offer and receipt payload fields, JWS header fields, settlement
 * response fields, error codes and scheme directories. Scheduled drift guard (see
 * .github/workflows/x402-drift.yml), not a required PR check; it makes no claim
 * of x402 conformance.
 *
 * Two lanes (both hard failures in --live):
 *   Lane 1 - pinned snapshot integrity: the snapshot matches the upstream text
 *            at upstream.commit.
 *   Lane 2 - drift: the snapshot matches the upstream text at the head of main.
 *
 * A table, list or directory that yields no entries is a failure, never a pass.
 * So is a table row or list item that is found but cannot be read.
 *
 * Not compared: specs/transports-v2/http.md is only checked for being present
 * and not empty, and the required flags of extension_nesting are not checked.
 *
 * Modes:
 *   --snapshot-only       Parse + validate the snapshot JSON only (offline).
 *   --source <directory>  Compare against a local copy of the upstream tree
 *                         (offline; the directory that contains specs/).
 *   --live                Lane 1 + Lane 2.
 *   --snapshot <path>     Override snapshot path (default below).
 *
 * Node built-ins only; read-only (never writes files, never opens issues).
 */

import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fetchUpstream } from './lib/fetch-upstream.mjs';

const DEFAULT_SNAPSHOT = 'specs/upstream/x402/type-snapshot.json';
const GIT_TIMEOUT_MS = 20_000;
const COMMIT = /^[0-9a-f]{40}$/;

// Outbound requests are built from these constants plus a commit that must match
// 40 hex digits.
const RAW_ORIGIN = 'https://raw.githubusercontent.com';
const API_ORIGIN = 'https://api.github.com';
const GIT_ORIGIN = 'https://github.com';
const EXPECTED_REPO = 'x402-foundation/x402';
const OFFER_RECEIPT_PATH = 'specs/extensions/extension-offer-and-receipt.md';
const CORE_PATH = 'specs/x402-specification-v2.md';
const HTTP_TRANSPORT_PATH = 'specs/transports-v2/http.md';
const SCHEMES_PATH = 'specs/schemes';

// Snapshot group -> the upstream document and section that holds its table.
const FIELD_GROUPS = {
  signed_artifact: { document: 'offerReceipt', section: 'Common Object Shape' },
  offer_payload: { document: 'offerReceipt', section: 'Offer Payload Fields' },
  receipt_payload: { document: 'offerReceipt', section: 'Receipt Payload Fields' },
  jws_header: { document: 'offerReceipt', section: 'JWS Header Requirements' },
  settlement_response: { document: 'core', section: 'SettlementResponse Schema' },
};
const ERROR_SECTION = 'Error Handling';

const REQUIRED_WORDS = new Map([
  ['yes', true],
  ['required', true],
  ['no', false],
  ['optional', false],
  ['eip-712 only', 'eip712_only'],
]);
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s/;

// ---------------------------------------------------------------------------
// Upstream text -> entries
// ---------------------------------------------------------------------------

// Numbered headings are written either as "### 5.3 Title" or "**4.2 Title**".
const HEADING = /^(?:#{1,6}\s+|\*\*)(\d+(?:\.\d+)*)\.?\s+(.+?)\s*(?:\*\*)?\s*$/;

/** Blank out HTML comments but keep the line breaks. */
function withoutComments(text) {
  return text.replace(/<!--[^]*?(?:-->|$)/g, (comment) => comment.replace(/[^\n]/g, ''));
}

/**
 * The lines of one numbered section, including its subsections. HTML comments and
 * fenced code are blanked.
 */
export function sectionLines(text, title) {
  let fenced = false;
  const lines = withoutComments(text)
    .split(/\r?\n/)
    .map((line) => {
      if (/^\s*(?:```|~~~)/.test(line)) {
        fenced = !fenced;
        return '';
      }
      return fenced ? '' : line;
    });
  const headings = lines.flatMap((line, index) => {
    const match = HEADING.exec(line);
    return match ? [{ index, number: match[1], title: match[2] }] : [];
  });
  const matches = headings.filter((h) => h.title === title);
  if (matches.length !== 1) {
    throw new Error(`expected one section "${title}", found ${matches.length}`);
  }
  const [start] = matches;
  const end = headings.find(
    (h) => h.index > start.index && !h.number.startsWith(`${start.number}.`)
  );
  return lines.slice(start.index + 1, end ? end.index : lines.length);
}

function tableCells(line) {
  return line
    .trim()
    .replace(/^\||\|$/g, '')
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim());
}

/** Whether a line has a column separator outside code spans. */
function isTableRow(line) {
  return /(?<!\\)\|/.test(line.replace(/`[^`]*`/g, ''));
}

/**
 * The Field / Type / Required table of a section, as name -> { type, required, text }.
 * The section must hold that one table and no other table row.
 */
export function extractFields(text, title) {
  const lines = sectionLines(text, title);
  const headers = lines.flatMap((line, index) => {
    if (!line.trim().startsWith('|')) return [];
    const [name, type, required] = tableCells(line).map((cell) => cell.toLowerCase());
    const isHeader = /^field(?: name)?$/.test(name) && type === 'type' && required === 'required';
    return isHeader ? [index] : [];
  });
  if (headers.length !== 1) {
    throw new Error(`expected one field table in "${title}", found ${headers.length}`);
  }
  const [header] = headers;
  if (!/^[\s|:-]*-[\s|:-]*$/.test(lines[header + 1] ?? '')) {
    throw new Error(`the field table in "${title}" has no delimiter row`);
  }
  // A Markdown table runs to the next blank line, with or without leading pipes.
  const blank = lines.findIndex((line, index) => index > header && line.trim() === '');
  const end = blank === -1 ? lines.length : blank;
  const unexpected = lines.find((line, index) =>
    index < header || index >= end ? isTableRow(line) : !line.trim().startsWith('|')
  );
  if (unexpected !== undefined) {
    throw new Error(`unexpected table row in "${title}": ${unexpected.trim()}`);
  }

  const fields = new Map();
  for (const line of lines.slice(header + 2, end)) {
    const [name, type, required, ...rest] = tableCells(line);
    const field = name.replace(/`/g, '');
    const isRequired = REQUIRED_WORDS.get((required ?? '').toLowerCase());
    if (!field || !type || isRequired === undefined) {
      throw new Error(`unreadable row in "${title}": ${line.trim()}`);
    }
    if (fields.has(field)) throw new Error(`duplicate field "${field}" in "${title}"`);
    fields.set(field, {
      type: type.replace(/`/g, '').toLowerCase(),
      required: isRequired,
      text: rest.join(' | '),
    });
  }
  if (fields.size === 0) throw new Error(`the field table in "${title}" has no rows`);
  return fields;
}

/** The error codes of the core specification, as code -> definition text. */
export function extractErrorCodes(text) {
  const codes = new Map();
  let current = null;
  for (const line of sectionLines(text, ERROR_SECTION)) {
    const match = /^[-*] \*\*`([^`]+)`\*\*:\s*(.*)$/.exec(line);
    if (match) {
      current = match[1];
      if (codes.has(current)) throw new Error(`duplicate error code "${current}"`);
      codes.set(current, match[2]);
    } else if (line.trim() === '') {
      current = null;
    } else if (LIST_ITEM.test(line) || isTableRow(line)) {
      throw new Error(`unreadable line in "${ERROR_SECTION}": ${line.trim()}`);
    } else if (current) {
      codes.set(current, `${codes.get(current)} ${line.trim()}`);
    }
  }
  if (codes.size === 0) throw new Error(`no error codes found in "${ERROR_SECTION}"`);
  return codes;
}

/** The extension paths the specification states on a line of their own. */
export function extractPlacements(text) {
  const lines = withoutComments(text).match(/^extensions\[.*$/gm) ?? [];
  if (lines.length === 0) throw new Error('no placements found');
  return [...new Set(lines.map((line) => line.trim()))];
}

// ---------------------------------------------------------------------------
// Comparison
// ---------------------------------------------------------------------------

function compareNames(kind, recorded, upstream) {
  return [
    ...upstream.filter((n) => !recorded.includes(n)).map((n) => `upstream added ${kind} "${n}"`),
    ...recorded.filter((n) => !upstream.includes(n)).map((n) => `upstream removed ${kind} "${n}"`),
  ];
}

function compareDefinitions(definitions, textOf) {
  return Object.entries(definitions ?? {}).flatMap(([name, phrases]) => {
    const text = textOf(name);
    if (text === undefined) return []; // already reported as removed
    return phrases
      .filter((phrase) => !text.includes(phrase))
      .map((phrase) => `the definition of "${name}" no longer says "${phrase}"`);
  });
}

function compareFieldGroup(group, upstream) {
  const errors = compareNames('field', Object.keys(group.fields), [...upstream.keys()]);
  for (const [name, recorded] of Object.entries(group.fields)) {
    const found = upstream.get(name);
    if (!found) continue;
    for (const key of ['type', 'required']) {
      if (found[key] !== recorded[key]) {
        errors.push(`field "${name}" ${key} changed from "${recorded[key]}" to "${found[key]}"`);
      }
    }
  }
  return [...errors, ...compareDefinitions(group.definitions, (n) => upstream.get(n)?.text)];
}

/**
 * Compare the snapshot with one version of the upstream text.
 *
 * @param source { offerReceipt, core, httpTransport } as text and { schemes } as names
 * @returns one message per difference; empty when everything matches
 */
export function compareSnapshot(snapshot, source) {
  const errors = [];
  const check = (label, run) => {
    try {
      errors.push(...run().map((message) => `${label}: ${message}`));
    } catch (err) {
      errors.push(`${label}: could not be read from the upstream text: ${err.message}`);
    }
  };

  for (const [name, { document, section }] of Object.entries(FIELD_GROUPS)) {
    check(name, () => compareFieldGroup(snapshot[name], extractFields(source[document], section)));
  }
  check('extension_nesting', () => {
    const { path, fields } = snapshot.extension_nesting;
    const recorded = Object.entries(fields).map(
      ([name, { type }]) => `${path}.${name}${type === 'array' ? '[]' : ''}`
    );
    return compareNames('placement', recorded, extractPlacements(source.offerReceipt));
  });
  check('settlement_error_codes', () => {
    const { codes, definitions } = snapshot.settlement_error_codes;
    const upstream = extractErrorCodes(source.core);
    return [
      ...compareNames('error code', codes, [...upstream.keys()]),
      ...compareDefinitions(definitions, (code) => upstream.get(code)),
    ];
  });
  check('schemes', () => {
    if (source.schemes.length === 0) throw new Error(`no directories in ${SCHEMES_PATH}`);
    return compareNames('scheme', snapshot.schemes.names, source.schemes);
  });
  check('http_transport', () => {
    if (!source.httpTransport.trim()) throw new Error(`${HTTP_TRANSPORT_PATH} is empty`);
    return [];
  });
  return errors;
}

// ---------------------------------------------------------------------------
// Snapshot
// ---------------------------------------------------------------------------

const isNamed = (v) =>
  Array.isArray(v) && v.length > 0 && v.every((s) => s && typeof s === 'string');

export function validateSnapshot(snapshot) {
  const errors = [];
  const { upstream } = snapshot;
  if (upstream?.repository !== EXPECTED_REPO) {
    errors.push(`upstream.repository must be ${EXPECTED_REPO}`);
  }
  if (upstream?.spec !== OFFER_RECEIPT_PATH) {
    errors.push(`upstream.spec must be ${OFFER_RECEIPT_PATH}`);
  }
  if (!COMMIT.test(upstream?.commit ?? '')) {
    errors.push('upstream.commit must be a full 40-character commit');
  }
  for (const name of Object.keys(FIELD_GROUPS)) {
    const fields = Object.values(snapshot[name]?.fields ?? {});
    const valid = fields.every(
      (f) => typeof f?.type === 'string' && [true, false, 'eip712_only'].includes(f?.required)
    );
    if (fields.length === 0 || !valid) {
      errors.push(`${name}.fields must be a non-empty map of { type, required }`);
    }
  }
  const { path, fields: members } = snapshot.extension_nesting ?? {};
  if (!path || Object.keys(members ?? {}).length === 0) {
    errors.push('extension_nesting must have a path and a non-empty map of fields');
  }
  if (!isNamed(snapshot.settlement_error_codes?.codes)) {
    errors.push('settlement_error_codes.codes must be a non-empty array of strings');
  }
  if (!isNamed(snapshot.schemes?.names)) {
    errors.push('schemes.names must be a non-empty array of strings');
  }
  for (const name of [...Object.keys(FIELD_GROUPS), 'settlement_error_codes']) {
    const { fields, codes, definitions } = snapshot[name] ?? {};
    const known = codes ?? Object.keys(fields ?? {});
    const valid = Object.entries(definitions ?? {}).every(
      ([entry, phrases]) => known.includes(entry) && isNamed(phrases)
    );
    if (!valid) {
      errors.push(`${name}.definitions must map recorded names to non-empty arrays of strings`);
    }
  }
  if (errors.length) throw new Error(`invalid snapshot:\n  - ${errors.join('\n  - ')}`);
  return snapshot;
}

// ---------------------------------------------------------------------------
// Reading upstream
// ---------------------------------------------------------------------------

/** Read a local copy of the upstream tree. */
export function readLocal(root) {
  const read = (path) => readFileSync(join(root, path), 'utf8');
  return {
    offerReceipt: read(OFFER_RECEIPT_PATH),
    core: read(CORE_PATH),
    httpTransport: read(HTTP_TRANSPORT_PATH),
    schemes: readdirSync(join(root, SCHEMES_PATH), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name),
  };
}

const liveReader = {
  headCommit() {
    const out = execFileSync(
      'git',
      ['ls-remote', `${GIT_ORIGIN}/${EXPECTED_REPO}.git`, 'refs/heads/main'],
      { encoding: 'utf8', timeout: GIT_TIMEOUT_MS }
    );
    return out.split('\t')[0];
  },
  async readCommit(commit) {
    if (!COMMIT.test(commit)) throw new Error(`invalid commit: ${commit}`);
    const text = async (path) =>
      (await fetchUpstream(`${RAW_ORIGIN}/${EXPECTED_REPO}/${commit}/${path}`)).text();
    const token = process.env.GITHUB_TOKEN;
    const listing = await fetchUpstream(
      `${API_ORIGIN}/repos/${EXPECTED_REPO}/contents/${SCHEMES_PATH}?ref=${commit}`,
      { headers: token ? { authorization: `Bearer ${token}` } : {} }
    );
    return {
      offerReceipt: await text(OFFER_RECEIPT_PATH),
      core: await text(CORE_PATH),
      httpTransport: await text(HTTP_TRANSPORT_PATH),
      schemes: (await listing.json()).filter((e) => e.type === 'dir').map((e) => e.name),
    };
  },
};

/** Run both live lanes. `reader` is replaceable so the lanes can be tested offline. */
export async function checkLive(snapshot, reader = liveReader) {
  const result = { ok: [], drift: [], errors: [] };
  const lanes = [
    ['Lane 1 (pinned commit)', () => snapshot.upstream.commit],
    ['Lane 2 (head of main)', () => reader.headCommit()],
  ];
  for (const [lane, resolveCommit] of lanes) {
    try {
      const commit = await resolveCommit();
      const differences = compareSnapshot(snapshot, await reader.readCommit(commit));
      if (differences.length === 0) {
        result.ok.push(`${lane} OK: the snapshot matches ${EXPECTED_REPO}@${commit}`);
      }
      result.drift.push(...differences.map((d) => `${lane}, ${commit.slice(0, 12)}: ${d}`));
    } catch (err) {
      result.errors.push(`${lane}: ${err.message}`);
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Command line
// ---------------------------------------------------------------------------

function usage() {
  process.stderr.write(
    'usage: verify-x402-drift-snapshot.mjs (--snapshot-only | --source <directory> | --live) [--snapshot <path>]\n'
  );
}

function parseArgs(argv) {
  const args = { mode: null, source: null, snapshot: DEFAULT_SNAPSHOT };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--snapshot-only') {
      args.mode = 'snapshot-only';
    } else if (a === '--live') {
      args.mode = 'live';
    } else if (a === '--source' || a === '--snapshot') {
      const value = argv[++i];
      if (!value) throw new Error(`${a} requires a path`);
      if (a === '--source') args.mode = 'source';
      args[a.slice(2)] = value;
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  if (!args.mode) throw new Error('no mode given');
  return args;
}

function report({ ok, drift, errors }, snapshotPath) {
  for (const line of ok) process.stdout.write(`${line}\n`);
  if (drift.length) {
    process.stderr.write(
      `\nX402 DRIFT DETECTED: the upstream text differs from ${snapshotPath}\n- ${drift.join('\n- ')}\n\n` +
        'Review the upstream changes against packages/adapters/x402 before updating the snapshot.\n'
    );
  }
  if (errors.length) {
    process.stderr.write(
      `\nCHECK FAILED: the upstream text could not be read\n- ${errors.join('\n- ')}\n`
    );
  }
  if (drift.length + errors.length > 0) return 1;
  process.stdout.write(
    `Not compared: ${HTTP_TRANSPORT_PATH} is only checked for being present and not empty; ` +
      'the required flags of extension_nesting are not checked.\n'
  );
  return 0;
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    usage();
    return 2;
  }

  const snapshot = validateSnapshot(JSON.parse(readFileSync(args.snapshot, 'utf8')));
  if (args.mode === 'snapshot-only') {
    const { repository, commit } = snapshot.upstream;
    process.stdout.write(`OK: snapshot valid (${args.snapshot}); pinned ${repository}@${commit}\n`);
    return 0;
  }
  if (args.mode === 'source') {
    const drift = compareSnapshot(snapshot, readLocal(args.source));
    const ok = drift.length ? [] : [`OK: ${args.source} matches ${args.snapshot}`];
    return report({ ok, drift, errors: [] }, args.snapshot);
  }
  return report(await checkLive(snapshot), args.snapshot);
}

const invokedDirectly =
  Boolean(process.argv[1]) && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`${err.message}\n`);
      process.exitCode = 1;
    }
  );
}
