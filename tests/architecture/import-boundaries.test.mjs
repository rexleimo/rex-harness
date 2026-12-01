import assert from 'node:assert/strict';
import { access, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// 中文注释：锈定到自己的仓库根，不用 process.cwd()。从宿主仓库根跑时 cwd 会指错仓库，
// 于是这个实子模块结构的规定会去量宿主：要么 ENOENT，要么更糟——对别人的仓库报一依假违规。
const REPO_ROOT = path.resolve(fileURLToPath(import.meta.url), '..', '..', '..');
const SRC_ROOT = path.join(REPO_ROOT, 'src');

async function sourceFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await sourceFiles(target));
    if (entry.isFile() && entry.name.endsWith('.mjs')) files.push(target);
  }
  return files;
}

test('domain and capability modules do not depend on providers or CLI', async () => {
  const files = await sourceFiles(SRC_ROOT);
  assert.ok(files.length > 0, 'expected source modules');

  for (const file of files) {
    const relative = path.relative(SRC_ROOT, file).replaceAll('\\', '/');
    if (!relative.startsWith('domain/') && !relative.startsWith('capabilities/')) continue;

    const source = await readFile(file, 'utf8');
    assert.doesNotMatch(source, /from\s+['"][^'"]*providers\//u, `${relative} imports a provider`);
    assert.doesNotMatch(source, /from\s+['"][^'"]*cli\//u, `${relative} imports the CLI`);
    assert.doesNotMatch(source, /scripts\/lib\//u, `${relative} imports AIOS internals`);
  }
});

test('catch-all utility directories are not introduced', async () => {
  const entries = await readdir(SRC_ROOT, { withFileTypes: true });
  const directories = new Set(entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name));

  for (const forbidden of ['common', 'helpers', 'misc', 'services', 'shared', 'utils']) {
    assert.equal(directories.has(forbidden), false, `forbidden catch-all directory: ${forbidden}`);
  }
});

test('the capability pack belongs to the standalone kernel, not the AIOS projection', async () => {
  await access(path.join(SRC_ROOT, 'kernel', 'capability-pack.mjs'));
  await assert.rejects(
    () => access(path.join(SRC_ROOT, 'aios', 'capability-pack.mjs')),
    /ENOENT/u,
  );

  const publicIndex = await readFile(path.join(SRC_ROOT, 'index.mjs'), 'utf8');
  assert.match(publicIndex, /kernel\/capability-pack\.mjs/u);

  const manifest = await readFile(path.join(SRC_ROOT, 'aios', 'manifest.mjs'), 'utf8');
  assert.doesNotMatch(manifest, /capabilities\/|providers\//u);
});

test('JSON transport uses only public JS operations and stays outside the public export graph', async () => {
  const apiRoot = path.join(SRC_ROOT, 'api');
  const entries = await readdir(apiRoot);
  assert.ok(entries.length <= 8);
  for (const file of await sourceFiles(apiRoot)) {
    const source = await readFile(file, 'utf8');
    assert.ok(source.split('\n').length <= 400, path.basename(file));
    const imports = [...source.matchAll(/from\s+['"]([^'"]+)['"]/gu)].map((match) => match[1]);
    for (const specifier of imports) {
      assert.ok(specifier.startsWith('./') || specifier === '../index.mjs', `${file}: ${specifier}`);
    }
    assert.doesNotMatch(source, /\.aios\/|scripts\/lib\/|modelcontextprotocol|child_process/u);
  }
  const index = await readFile(path.join(SRC_ROOT, 'index.mjs'), 'utf8');
  assert.doesNotMatch(index, /['"]\.\/api\//u, 'transport must not create an index import cycle');
  const dispatch = await readFile(path.join(apiRoot, 'dispatch.mjs'), 'utf8');
  assert.doesNotMatch(dispatch, /import\s*\(|\beval\s*\(|new Function/u);
});

test('workflow reconciliation shares the single continuation owner and standalone owns all state paths', async () => {
  for (const directory of ['workflows', 'standalone']) {
    assert.ok((await readdir(path.join(SRC_ROOT, directory))).length <= 8, directory);
    for (const file of await sourceFiles(path.join(SRC_ROOT, directory))) {
      assert.ok((await readFile(file, 'utf8')).split('\n').length <= 400, path.basename(file));
    }
  }
  const runtime = await readFile(path.join(SRC_ROOT, 'workflows/software-workflow-runtime.mjs'), 'utf8');
  assert.equal([...runtime.matchAll(/function selectNextWorkflow\(/gu)].length, 1);
  assert.match(runtime, /selectNextWorkflow\(workflow, options\)/u);
  assert.match(runtime, /selectNextWorkflow\(completedWorkflow,/u);
  const recovery = await readFile(path.join(SRC_ROOT, 'workflows/workflow-reconciliation.mjs'), 'utf8');
  assert.doesNotMatch(recovery, /evaluateSoftwareRequest|startActivation|createWorkflowState|\.rex-harness/u);
  const standalone = await readFile(path.join(SRC_ROOT, 'standalone/store.mjs'), 'utf8');
  assert.doesNotMatch(standalone, /from ['"]\.\.\/index\.mjs|path\.join|\.rex-harness/u);
  const dispatch = await readFile(path.join(SRC_ROOT, 'api/dispatch.mjs'), 'utf8');
  assert.match(dispatch, /'workflow.reconcile'/u);
  assert.doesNotMatch(dispatch, /\.rex-harness|sealCurrentCommand|evaluateNext|startCapability/u);
});
