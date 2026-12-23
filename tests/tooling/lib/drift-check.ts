/** Runs a drift-check script as a child process, optionally against a stubbed upstream. */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(HERE, '..', '..', '..');
const STUB = pathToFileURL(join(HERE, 'stub-upstream.mjs')).href;

export interface Replies {
  /** Output of `git ls-remote`, by its last argument. */
  git: Record<string, string>;
  /** Response body by URL; any other URL answers 404. */
  urls: Record<string, string>;
}

export interface FetchRequest {
  url: string;
  redirect?: string;
  authorization?: string;
}

export function runScript(script: string, args: string[]) {
  return spawnSync(process.execPath, [script, ...args], { cwd: ROOT, encoding: 'utf8' });
}

export function runLive(script: string, args: string[], replies: Replies) {
  const dir = mkdtempSync(join(tmpdir(), 'drift-live-'));
  try {
    writeFileSync(join(dir, 'replies.json'), JSON.stringify(replies));
    writeFileSync(join(dir, 'requests.jsonl'), '');
    const result = spawnSync(process.execPath, ['--import', STUB, script, '--live', ...args], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, STUB_UPSTREAM: dir, GITHUB_TOKEN: 'test-token' },
    });
    const requests = readFileSync(join(dir, 'requests.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.url) as FetchRequest[];
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, requests };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
