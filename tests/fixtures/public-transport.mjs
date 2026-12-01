import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const cli = path.resolve(import.meta.dirname, '../../bin/rex-harness.mjs');
export const date = (value) => ({ schemaVersion: 1, kind: 'rex.api-date.v1', value });
export const map = (entries) => ({ schemaVersion: 1, kind: 'rex.api-map.v1', entries: [...entries] });
export const json = (value) => JSON.parse(JSON.stringify(value));

export function workspace(t) {
  const temporary = process.platform === 'win32' ? path.join(os.tmpdir(), 'opencode') : os.tmpdir();
  mkdirSync(temporary, { recursive: true });
  const root = mkdtempSync(path.join(temporary, 'rex-api-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

export function raw(root, input, args = []) {
  const result = spawnSync(process.execPath, [cli, 'api', '--root', root, ...args], {
    input, encoding: 'utf8', maxBuffer: 17 * 1024 * 1024, timeout: 30_000,
  });
  assert.equal(result.signal, null, result.stderr);
  assert.equal(result.stderr, '', 'API errors belong in the single stdout envelope');
  const envelope = JSON.parse(result.stdout);
  assert.equal(envelope.schemaVersion, 1);
  assert.equal(envelope.kind, 'rex.api-response.v1');
  assert.equal(envelope.ok, result.status === 0);
  return { ...result, envelope };
}

export function invoke(root, operation, params = {}, ok = true) {
  const result = raw(root, JSON.stringify({ schemaVersion: 1, operation, params }));
  assert.equal(result.envelope.operation, operation);
  assert.equal(result.envelope.ok, ok, JSON.stringify(result.envelope));
  return ok ? result.envelope.result : result.envelope.error;
}
