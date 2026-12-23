#!/usr/bin/env node
/**
 * UCP signing-spec drift verifier.
 *
 * Compares a vendored snapshot of signing-critical UCP invariants
 * (specs/upstream/ucp/signatures-snapshot.json) against the pinned upstream
 * signing specification, and detects when a newer upstream release appears.
 * This is a scheduled drift guard (see .github/workflows/ucp-drift.yml), not a
 * required PR check, and it makes no claim of official UCP conformance.
 *
 * Two lanes (both hard failures in --live):
 *   Lane 1 - pinned snapshot integrity: fetch the raw markdown at
 *            source.release_commit and assert every invariant token is in it.
 *            Upstream may move a release tag. If source.version_tag points to
 *            another commit, the signing text at both commits is compared: the
 *            same text is a notice, different text is a failure.
 *   Lane 2 - latest-release detection: discover the latest upstream v* tag via
 *            `git ls-remote --tags` and fail if it differs from
 *            source.version_tag (the real upstream-change signal).
 *
 * Modes:
 *   --snapshot-only          Parse + validate the snapshot JSON only (offline).
 *   --source <markdown-file> Compare invariants against a local markdown file
 *                            (offline; used for synthetic-drift self-tests).
 *   --live                   Lane 1 (fetch pinned markdown) + Lane 2 (latest tag).
 *   --snapshot <path>        Override snapshot path (default below).
 *
 * Node built-ins only; read-only (never writes files, never opens issues).
 */

import { readFileSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { fetchUpstream } from './lib/fetch-upstream.mjs';

const DEFAULT_SNAPSHOT = 'specs/upstream/ucp/signatures-snapshot.json';
const GIT_TIMEOUT_MS = 20_000;
// Only real UCP release tags (vYYYY-MM-DD); ignore any non-release v* tags
// (e.g. vnext, v2026-04-08-rc1) so Lane 2 never false-fails on those.
const VERSION_TAG = /^v\d{4}-\d{2}-\d{2}$/;
const COMMIT = /^[0-9a-f]{40}$/;

// Allowlisted upstream identity. Outbound requests are built from these constants
// plus a commit that must match 40 hex digits or a tag that must match vYYYY-MM-DD.
const EXPECTED_REPO = 'Universal-Commerce-Protocol/ucp';
const EXPECTED_PATH = 'docs/specification/signatures.md';
const EXPECTED_SPEC_URL = 'https://ucp.dev/specification/signatures/';

const REQUIRED_SOURCE_FIELDS = [
  'spec_url',
  'repo',
  'path',
  'version_tag',
  'release_published_at',
  'release_commit',
  'raw_url',
];
const REQUIRED_INVARIANT_GROUPS = [
  'standards',
  'required_signature_algorithms',
  'optional_signature_algorithms',
  'required_curves',
  'optional_curves',
  'required_digest_algorithms',
  'required_headers',
  'conditional_headers',
  'key_discovery',
  'content_digest_semantics',
];

function parseArgs(argv) {
  const args = { mode: null, source: null, snapshot: DEFAULT_SNAPSHOT };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--snapshot-only') {
      args.mode = 'snapshot-only';
    } else if (a === '--live') {
      args.mode = 'live';
    } else if (a === '--source') {
      args.mode = 'source';
      args.source = argv[++i];
    } else if (a === '--snapshot') {
      args.snapshot = argv[++i];
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  return args;
}

function loadSnapshot(path) {
  const snapshot = JSON.parse(readFileSync(path, 'utf8'));
  const errors = [];
  if (!snapshot.source || typeof snapshot.source !== 'object') errors.push('missing source object');
  else {
    for (const f of REQUIRED_SOURCE_FIELDS) {
      if (typeof snapshot.source[f] !== 'string' || !snapshot.source[f]) {
        errors.push(`missing source.${f}`);
      }
    }
  }
  if (!snapshot.invariants || typeof snapshot.invariants !== 'object') {
    errors.push('missing invariants object');
  } else {
    for (const g of REQUIRED_INVARIANT_GROUPS) {
      const v = snapshot.invariants[g];
      if (!Array.isArray(v) || v.length === 0 || !v.every((s) => typeof s === 'string' && s)) {
        errors.push(`invariants.${g} must be a non-empty array of strings`);
      }
    }
  }
  if (errors.length) {
    throw new Error(`invalid snapshot ${path}:\n  - ${errors.join('\n  - ')}`);
  }
  return snapshot;
}

function invariantTokens(snapshot) {
  return Object.values(snapshot.invariants).flat();
}

function missingTokens(text, snapshot) {
  return invariantTokens(snapshot).filter((t) => !text.includes(t));
}

// The text is read by commit, not by tag: a tag can be moved, a commit cannot.
function derivedRawUrl(commit) {
  if (!COMMIT.test(commit)) {
    throw new Error(`invalid commit: ${commit}`);
  }
  return `https://raw.githubusercontent.com/${EXPECTED_REPO}/${commit}/${EXPECTED_PATH}`;
}

// The snapshot is repo-controlled, but pin its identity to the allowlist so a
// stray edit cannot redirect the network request to an arbitrary host.
export function validateExpectedSource(snapshot) {
  const { source } = snapshot;
  if (source.repo !== EXPECTED_REPO) throw new Error(`unexpected source.repo: ${source.repo}`);
  if (source.path !== EXPECTED_PATH) throw new Error(`unexpected source.path: ${source.path}`);
  if (source.spec_url !== EXPECTED_SPEC_URL) {
    throw new Error(`unexpected source.spec_url: ${source.spec_url}`);
  }
  if (!VERSION_TAG.test(source.version_tag)) {
    throw new Error(`invalid source.version_tag: ${source.version_tag}`);
  }
  const expectedRawUrl = derivedRawUrl(source.release_commit);
  if (source.raw_url !== expectedRawUrl) {
    throw new Error(`unexpected source.raw_url: ${source.raw_url} (expected ${expectedRawUrl})`);
  }
}

// Resolve the commit a pinned tag points to (deref annotated tags via ^{}).
function tagCommit(tag) {
  if (!VERSION_TAG.test(tag)) throw new Error(`invalid tag: ${tag}`);
  const out = execFileSync(
    'git',
    [
      'ls-remote',
      '--tags',
      `https://github.com/${EXPECTED_REPO}.git`,
      `refs/tags/${tag}`,
      `refs/tags/${tag}^{}`,
    ],
    { encoding: 'utf8', timeout: GIT_TIMEOUT_MS }
  );
  const lines = out.trim().split('\n').filter(Boolean);
  const deref = lines.find((line) => line.endsWith(`refs/tags/${tag}^{}`));
  const direct = lines.find((line) => line.endsWith(`refs/tags/${tag}`));
  const selected = deref || direct;
  return selected ? selected.split('\t')[0] : null;
}

function latestVersionTag() {
  const out = execFileSync(
    'git',
    ['ls-remote', '--tags', `https://github.com/${EXPECTED_REPO}.git`, 'refs/tags/v*'],
    { encoding: 'utf8', timeout: GIT_TIMEOUT_MS }
  );
  const tags = out
    .split('\n')
    .map((line) => line.split('\t')[1])
    .filter((ref) => ref && ref.startsWith('refs/tags/') && !ref.endsWith('^{}'))
    .map((ref) => ref.slice('refs/tags/'.length))
    .filter((tag) => VERSION_TAG.test(tag));
  if (tags.length === 0) return null;
  // The vYYYY-MM-DD scheme sorts lexically; pick the greatest.
  return [...new Set(tags)].sort().at(-1);
}

const liveReader = {
  tagCommit,
  latestVersionTag,
  readCommit: async (commit) => (await fetchUpstream(derivedRawUrl(commit))).text(),
};

const lineCount = (text) => text.split('\n').length - (text.endsWith('\n') ? 1 : 0);

/** Run both live lanes. `reader` is replaceable so the lanes can be tested offline. */
export async function checkLive(snapshot, reader = liveReader) {
  const { version_tag: tag, release_commit: pinned } = snapshot.source;
  const result = { ok: [], notices: [], drift: [], errors: [] };

  // Lane 1: pinned snapshot integrity, read by commit.
  let pinnedText = null;
  try {
    pinnedText = await reader.readCommit(pinned);
    const missing = missingTokens(pinnedText, snapshot);
    if (missing.length) {
      result.errors.push(
        `Lane 1: the text at the pinned commit ${pinned} lacks recorded invariant(s); ` +
          `the snapshot is wrong:\n  - ${missing.join('\n  - ')}`
      );
    } else {
      result.ok.push(
        `Lane 1 OK: pinned ${tag} (${pinned.slice(0, 12)}) contains all ${invariantTokens(snapshot).length} invariants`
      );
    }
  } catch (err) {
    result.errors.push(`Lane 1: could not read the pinned commit: ${err.message}`);
  }

  // Lane 1, tag: does the tag still name the pinned commit, or at least the same text?
  try {
    const current = await reader.tagCommit(tag);
    if (!current) {
      result.drift.push(`Lane 1: tag ${tag} no longer exists upstream`);
    } else if (current !== pinned && pinnedText !== null) {
      const currentText = await reader.readCommit(current);
      if (currentText === pinnedText) {
        result.notices.push(
          `tag ${tag} moved from ${pinned} to ${current}; the signing text is the same`
        );
      } else {
        result.drift.push(
          `Lane 1: tag ${tag} was moved and now points to different signing text\n` +
            `    recorded: ${pinned} (${lineCount(pinnedText)} lines)\n` +
            `    now:      ${current} (${lineCount(currentText)} lines)`
        );
      }
    }
  } catch (err) {
    result.errors.push(`Lane 1: could not compare tag ${tag}: ${err.message}`);
  }

  // Lane 2: latest-release detection.
  try {
    const latest = await reader.latestVersionTag();
    if (!latest) {
      result.errors.push(`Lane 2: no v* tags found for ${EXPECTED_REPO}`);
    } else if (latest !== tag) {
      result.drift.push(`Lane 2: a newer release exists: ${latest} (the snapshot records ${tag})`);
    } else {
      result.ok.push(`Lane 2 OK: latest upstream tag is the pinned ${latest}`);
    }
  } catch (err) {
    result.errors.push(`Lane 2: could not discover latest tag: ${err.message}`);
  }

  return result;
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    usage();
    process.exit(2);
  }
  if (!args.mode) {
    usage();
    process.exit(2);
  }

  const snapshot = loadSnapshot(args.snapshot);
  validateExpectedSource(snapshot);

  if (args.mode === 'snapshot-only') {
    process.stdout.write(
      `OK: snapshot valid (${args.snapshot}); pinned ${snapshot.source.repo}@${snapshot.source.version_tag}\n`
    );
    return;
  }

  if (args.mode === 'source') {
    if (!args.source) throw new Error('--source requires a markdown file path');
    const text = readFileSync(args.source, 'utf8');
    const missing = missingTokens(text, snapshot);
    if (missing.length) {
      process.stderr.write(
        `DRIFT: ${args.source} is missing ${missing.length} signing invariant(s):\n  - ${missing.join('\n  - ')}\n`
      );
      process.exit(1);
    }
    process.stdout.write(
      `OK: ${args.source} contains all ${invariantTokens(snapshot).length} invariants\n`
    );
    return;
  }

  // --live
  const { ok, notices, drift, errors } = await checkLive(snapshot);
  for (const line of ok) process.stdout.write(`${line}\n`);
  for (const line of notices) process.stdout.write(`NOTICE: ${line}\n`);
  if (drift.length) {
    process.stderr.write(
      `\nUCP SIGNING-SPEC DRIFT DETECTED: upstream has changed since the snapshot was taken\n- ${drift.join('\n- ')}\n\n` +
        'These are upstream changes, not a fault in this check. Review them against\n' +
        `packages/mappings/ucp before updating ${args.snapshot}.\n`
    );
  }
  if (errors.length) {
    process.stderr.write(
      `\nCHECK FAILED: the snapshot or the upstream text could not be used\n- ${errors.join('\n- ')}\n`
    );
  }
  if (drift.length + errors.length > 0) process.exit(1);
  process.stdout.write('OK: UCP signing-spec snapshot matches the pinned upstream release.\n');
}

function usage() {
  process.stderr.write(
    'usage: verify-ucp-drift-snapshot.mjs (--snapshot-only | --source <md> | --live) [--snapshot <path>]\n'
  );
}

const invokedDirectly =
  Boolean(process.argv[1]) && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  main().catch((err) => {
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  });
}
