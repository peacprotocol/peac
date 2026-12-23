/**
 * Preload for the drift-check tests (`node --import`). Answers fetch and git from
 * STUB_UPSTREAM/replies.json and logs every request, so --live runs offline.
 */
import childProcess from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';

const dir = process.env.STUB_UPSTREAM;
const { git, urls } = JSON.parse(readFileSync(join(dir, 'replies.json'), 'utf8'));
const log = (entry) => appendFileSync(join(dir, 'requests.jsonl'), `${JSON.stringify(entry)}\n`);

childProcess.execFileSync = (command, args) => {
  log({ git: args });
  return git[args.at(-1)] ?? '';
};
syncBuiltinESMExports();

globalThis.fetch = async (url, options = {}) => {
  log({ url, redirect: options.redirect, authorization: options.headers?.authorization });
  return url in urls ? new Response(urls[url]) : new Response('', { status: 404 });
};
