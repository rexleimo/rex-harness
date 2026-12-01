import assert from 'node:assert/strict';
import { access, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { reconcileSoftwareWorkflow, reconcileStandaloneWorkflow } from '../../src/index.mjs';

// 中文注释：包边界测的是本包，不是“调用者所在的仓库”；从宿主根跑时 process.cwd() 会指错。
const PACKAGE_ROOT = path.resolve(fileURLToPath(import.meta.url), '..', '..', '..');

test('core package exposes CLI and JS API without bundling an MCP server', async () => {
  const packageRoot = PACKAGE_ROOT;
  const manifest = JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8'));
  const publicIndex = await readFile(path.join(packageRoot, 'src', 'index.mjs'), 'utf8');
  const cli = await readFile(path.join(packageRoot, 'bin', 'rex-harness.mjs'), 'utf8');

  assert.equal(manifest.dependencies?.['@modelcontextprotocol/sdk'], undefined);
  assert.equal(manifest.scripts?.mcp, undefined);
  assert.doesNotMatch(publicIndex, /callRexTool|listRexTools|\.\/mcp\//u);
  assert.doesNotMatch(cli, /runMcp|command === 'mcp'|\|mcp\|/u);

  const mcpSourceFiles = await readdir(path.join(packageRoot, 'src', 'mcp')).catch((error) => {
    if (error?.code === 'ENOENT') return [];
    throw error;
  });
  assert.deepEqual(mcpSourceFiles, []);
  await assert.rejects(access(path.join(packageRoot, 'src', 'cli', 'mcp.mjs')));
  assert.ok(manifest.files.includes('src/'), 'published CLI must include its transport adapter');
  assert.match(cli, /runApi/u);
  await access(path.join(packageRoot, 'src', 'cli', 'api.mjs'));
  await access(path.join(packageRoot, 'src', 'api', 'transport.mjs'));
  assert.equal(typeof reconcileSoftwareWorkflow, 'function');
  assert.equal(typeof reconcileStandaloneWorkflow, 'function');
});
