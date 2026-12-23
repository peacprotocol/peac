/**
 * Offline tests for scripts/verify-ucp-drift-snapshot.mjs and its fetch helper.
 *
 * The live lanes run against a synthetic upstream. No test reads the network.
 */

import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { fetchUpstream } from '../../scripts/lib/fetch-upstream.mjs';
import { checkLive, validateExpectedSource } from '../../scripts/verify-ucp-drift-snapshot.mjs';
import { ROOT, runLive, runScript } from './lib/drift-check';

const SCRIPT = join(ROOT, 'scripts', 'verify-ucp-drift-snapshot.mjs');
const vendored = JSON.parse(
  readFileSync(join(ROOT, 'specs/upstream/ucp/signatures-snapshot.json'), 'utf8')
);

const TAG: string = vendored.source.version_tag;
const PINNED: string = vendored.source.release_commit;
const MOVED = 'b'.repeat(40);
const TOKENS = Object.values(vendored.invariants as Record<string, string[]>).flat();
const TEXT = `# Message Signatures\n\n${TOKENS.join('\n')}\n`;

function upstream({
  tagCommit = PINNED as string | null,
  latest = TAG,
  texts = {} as Record<string, string>,
} = {}) {
  return {
    tagCommit: vi.fn(() => tagCommit),
    latestVersionTag: vi.fn(() => latest),
    readCommit: vi.fn(async (commit: string) => {
      const text = { [PINNED]: TEXT, ...texts }[commit];
      if (text === undefined) throw new Error(`HTTP 404 for ${commit}`);
      return text;
    }),
  };
}

describe('checkLive', () => {
  it('passes when the tag, the text and the latest release match', async () => {
    const reader = upstream();
    const result = await checkLive(vendored, reader);
    expect(result.ok).toHaveLength(2);
    expect([...result.notices, ...result.drift, ...result.errors]).toEqual([]);
    expect(reader.readCommit.mock.calls).toEqual([[PINNED]]);
  });

  it('gives a notice when a moved tag points to the same text', async () => {
    const reader = upstream({ tagCommit: MOVED, texts: { [MOVED]: TEXT } });
    const result = await checkLive(vendored, reader);
    expect(result.notices).toEqual([
      `tag ${TAG} moved from ${PINNED} to ${MOVED}; the signing text is the same`,
    ]);
    expect([...result.drift, ...result.errors]).toEqual([]);
  });

  it('fails when a moved tag points to different text, even if every invariant remains', async () => {
    const reader = upstream({ tagCommit: MOVED, texts: { [MOVED]: `${TEXT}One new rule.\n` } });
    const result = await checkLive(vendored, reader);
    expect(result.notices).toEqual([]);
    expect(result.drift).toHaveLength(1);
    expect(result.drift[0]).toContain(
      `tag ${TAG} was moved and now points to different signing text`
    );
    expect(result.drift[0]).toContain(`${PINNED} (${TOKENS.length + 2} lines)`);
    expect(result.drift[0]).toContain(`${MOVED} (${TOKENS.length + 3} lines)`);
  });

  it('fails when the text behind a moved tag cannot be read', async () => {
    const result = await checkLive(vendored, upstream({ tagCommit: MOVED }));
    expect(result.errors).toEqual([`Lane 1: could not compare tag ${TAG}: HTTP 404 for ${MOVED}`]);
  });

  it('fails when the tag no longer exists', async () => {
    const result = await checkLive(vendored, upstream({ tagCommit: null }));
    expect(result.drift).toEqual([`Lane 1: tag ${TAG} no longer exists upstream`]);
  });

  it('fails when a newer release exists', async () => {
    const result = await checkLive(vendored, upstream({ latest: 'v2099-01-01' }));
    expect(result.drift).toEqual([
      `Lane 2: a newer release exists: v2099-01-01 (the snapshot records ${TAG})`,
    ]);
  });

  it('fails when the pinned text lacks a recorded invariant', async () => {
    const texts = { [PINNED]: TEXT.replace('No JSON canonicalization is required.', '') };
    const result = await checkLive(vendored, upstream({ texts }));
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain('No JSON canonicalization is required.');
  });
});

describe('vendored snapshot', () => {
  it('is pinned by commit', () => {
    expect(() => validateExpectedSource(vendored)).not.toThrow();
    expect(vendored.source.raw_url).toContain(`/${PINNED}/`);
  });

  it.each([
    ['raw_url', vendored.source.raw_url.replace(PINNED, TAG)],
    ['release_commit', PINNED.slice(0, 12)],
    ['repo', 'example/ucp'],
  ])('is rejected when source.%s is %s', (field, value) => {
    const source = { ...vendored.source, [field]: value };
    expect(() => validateExpectedSource({ ...vendored, source })).toThrow();
  });
});

describe('command line', () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'ucp-drift-'));
    writeFileSync(join(dir, 'same.md'), TEXT);
    writeFileSync(join(dir, 'changed.md'), TEXT.replaceAll('sha-256', 'sha-512'));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ['same.md', 0, ''],
    ['changed.md', 1, 'missing 1 signing invariant(s)'],
  ])('--source %s exits %i', (file, status, message) => {
    const result = runScript(SCRIPT, ['--source', join(dir, file)]);
    expect(result.status).toBe(status);
    expect(result.stderr).toContain(message);
  });

  it('runs when it is started through a symbolic link', () => {
    symlinkSync(SCRIPT, join(dir, 'link.mjs'));
    const result = runScript(join(dir, 'link.mjs'), ['--snapshot-only']);
    expect(result.stdout).toContain('OK: snapshot valid');
    expect(result.status).toBe(0);
  });
});

describe('--live against a stubbed upstream', () => {
  const url = (commit: string) =>
    `https://raw.githubusercontent.com/${vendored.source.repo}/${commit}/${vendored.source.path}`;
  const tagObject = 'c'.repeat(40);
  const live = (tagCommit: string, tags: string[], texts: Record<string, string>) =>
    runLive(SCRIPT, [], {
      git: {
        [`refs/tags/${TAG}^{}`]: `${tagObject}\trefs/tags/${TAG}\n${tagCommit}\trefs/tags/${TAG}^{}\n`,
        'refs/tags/v*': tags.map((tag) => `${tagObject}\trefs/tags/${tag}\n`).join(''),
      },
      urls: Object.fromEntries(Object.entries(texts).map(([c, text]) => [url(c), text])),
    });

  it('exits 0 when nothing has changed; reads one commit, without a token or redirects', () => {
    const result = live(PINNED, ['v2026-01-11', TAG, 'vnext'], { [PINNED]: TEXT });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.requests).toEqual([{ url: url(PINNED), redirect: 'error' }]);
  });

  it('exits 0 with a notice when a moved tag has the same text', () => {
    const result = live(MOVED, [TAG], { [PINNED]: TEXT, [MOVED]: TEXT });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`NOTICE: tag ${TAG} moved`);
  });

  it('exits 1 when a moved tag has different text', () => {
    const result = live(MOVED, [TAG], { [PINNED]: TEXT, [MOVED]: `${TEXT}One new rule.\n` });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('now points to different signing text');
  });

  it('exits 1 when a newer release exists', () => {
    const result = live(PINNED, ['v2099-01-01', TAG], { [PINNED]: TEXT });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('a newer release exists: v2099-01-01');
  });

  it('exits 1 when the pinned text cannot be read', () => {
    const result = live(PINNED, [TAG], {});
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('CHECK FAILED');
  });
});

describe('workflow', () => {
  it('runs the live check with read-only access and stores no credentials', () => {
    const workflow = readFileSync(join(ROOT, '.github/workflows/ucp-drift.yml'), 'utf8');
    expect(workflow).toContain('run: node scripts/verify-ucp-drift-snapshot.mjs --live');
    expect(workflow).toMatch(/^permissions:\n {2}contents: read\n\n/m);
    expect(workflow).toContain('persist-credentials: false');
  });
});

describe('fetchUpstream', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('retries a connection failure', async () => {
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValue(new Response('text'));
    vi.stubGlobal('fetch', fetch);
    const res = await fetchUpstream('https://example.com/a', { retryDelayMs: 0 });
    expect(await res.text()).toBe('text');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('gives up after three connection failures', async () => {
    const fetch = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
    vi.stubGlobal('fetch', fetch);
    await expect(fetchUpstream('https://example.com/a', { retryDelayMs: 0 })).rejects.toThrow(
      'https://example.com/a'
    );
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('refuses a redirect', async () => {
    const fetch = vi.fn(async (_url: string, options: RequestInit) => {
      if (options.redirect === 'error') throw new TypeError('unexpected redirect');
      return new Response('another page');
    });
    vi.stubGlobal('fetch', fetch);
    await expect(fetchUpstream('https://example.com/a', { retryDelayMs: 0 })).rejects.toThrow(
      'unexpected redirect'
    );
  });

  it('does not retry or accept an HTTP error', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response('', { status: 404 }));
    vi.stubGlobal('fetch', fetch);
    await expect(fetchUpstream('https://example.com/a')).rejects.toThrow('HTTP 404');
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
