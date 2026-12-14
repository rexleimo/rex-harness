import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { documentChecks, registrationEvidence, repositoryContracts } from '../capabilities/standards-spec-review/repository-contracts.mjs';
import { acceptanceFile } from '../capabilities/standards-spec-review/acceptance.mjs';

const MAX_BYTES = 4 * 1024 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const diffFlags = ['--no-ext-diff', '--no-textconv', '--binary', '--no-color'];
const standards = new Set(['AGENTS.md', 'CODING_STANDARDS.md', 'CONTRIBUTING.md']);
const lines = (value) => value.trim().split(/\r?\n/u);
const names = (value) => value.split('\0').filter(Boolean);

function gitReader(root, overrides = {}) {
  // 清掉会把读取重定向到另一个工作区或临时索引的环境变量。
  const env = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE',
    'GIT_ATTR_SOURCE', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT']) delete env[key];
  Object.assign(env, overrides);
  return (args, exits = [0], input, binary = false) => {
    // 即使用户允许范围外文件常驻，也要让 Git 检查实际存在的文件。
    const result = spawnSync('git', ['--no-replace-objects', '-c', 'core.fsmonitor=false',
      '-c', 'sparse.expectFilesOutsideOfPatterns=false', ...args], {
      cwd: root, env, input, maxBuffer: MAX_BYTES, timeout: 30_000, windowsHide: true,
    });
    if (result.error) throw new Error(`Cannot read review Git input: ${result.error.message}`, { cause: result.error });
    if (!exits.includes(result.status)) throw new Error(`Git ${args[0]} failed while preparing review input`);
    return binary ? result.stdout : utf8.decode(result.stdout);
  };
}

function historicalPatch(git, range) {
  // 即使指定 attr source，原库的 info/attributes 仍有更高优先级。
  // 只共享对象库，在临时空仓库读取目标树的属性，不接触原索引或工作区。
  const objects = git(['rev-parse', '--path-format=absolute', '--git-path', 'objects']).trim();
  const format = git(['rev-parse', '--show-object-format']).trim();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aios-review-git-'));
  try {
    const env = {
      GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: path.join(dir, 'no-global-config'),
    };
    gitReader(dir, env)(['init', '-q', '--template=', `--object-format=${format}`]);
    const read = gitReader(dir, { ...env, GIT_OBJECT_DIRECTORY: objects, GIT_ATTR_SOURCE: range.target });
    // 未支持 GIT_ATTR_SOURCE 的 Git 也能从独立索引读取版本化属性。
    read(['read-tree', range.target]);
    return read(['-c', 'core.attributesFile=' + path.join(dir, 'no-attributes'),
      'diff', ...diffFlags, range.mergeBase || range.base, range.target, '--']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

function commit(git, ref) {
  return git(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]).trim();
}

function reviewRange(git, { scope, target, base, parent }) {
  const end = commit(git, target);
  if (scope === 'range') {
    const from = commit(git, base);
    return { scope, base: from, target: end, mergeBase: git(['merge-base', from, end]).trim() };
  }
  const parents = git(['rev-list', '--parents', '-n', '1', end]).trim().split(' ').slice(1);
  if (!parents.length) {
    return { scope, base: emptyTree(git), target: end };
  }
  if (parents.length > 1 && !parent) throw new Error('Merge commit review requires an explicit parent');
  const from = parent ? commit(git, parent) : parents[0];
  if (!parents.includes(from)) throw new Error('Review parent must be a direct parent of the target commit');
  return { scope, base: from, target: end };
}

function emptyTree(git) {
  return git(['hash-object', '-t', 'tree', '--stdin']).trim();
}

function relativeFile(value) {
  const name = value.replaceAll('\\', '/');
  if (name.split('/').some((part) => !part || part === '.' || part === '..')
      || path.posix.isAbsolute(name) || /^[a-z]:/iu.test(name)
      || name.includes('\0') || /^(\.git|\.rex-harness)(\/|$)/iu.test(name)) {
    throw new Error('Review document path must be relative to the repository');
  }
  return name;
}

function worktreeText(root, name) {
  const file = path.join(root, relativeFile(name));
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
  if (!stat.isFile() || path.relative(file, fs.realpathSync.native(file)) || stat.size > MAX_BYTES) {
    throw new Error(`Cannot snapshot review document ${name}`);
  }
  return utf8.decode(fs.readFileSync(file));
}

function documents(git, root, { scope, target }, spec, current, omitted) {
  const working = scope === 'worktree';
  const files = current || new Map();
  if (!working) {
    for (const entry of names(git(['ls-tree', '-r', '-z', target]))) {
      files.set(entry.slice(entry.indexOf('\t') + 1), entry.slice(0, 6));
    }
  }
  const wantedSpec = spec ? relativeFile(spec) : 'SPEC.md';
  const selected = [...files.keys()].filter((name) =>
    name === wantedSpec || (working && name === acceptanceFile) || standards.has(path.posix.basename(name)));
  if (spec && !selected.includes(wantedSpec)) throw new Error('Specified review spec is absent from the selected scope');
  let bytes = 0;
  return selected.sort().flatMap((name) => {
    if ((!working || omitted?.has(name)) && !files.get(name).startsWith('100')) {
      throw new Error('Review documents must be regular files in the selected commit');
    }
    // 缩小检出范围不能移除已有的验收契约和审查规范。
    let text = working ? worktreeText(root, name) : git(['cat-file', 'blob', target + ':' + name]);
    if (text === undefined && omitted?.has(name)) text = git(['cat-file', 'blob', ':0:' + name]);
    if (name === wantedSpec && spec && text === undefined) throw new Error('Specified review spec was deleted');
    if (text === undefined) return [];
    bytes += Buffer.byteLength(text);
    if (bytes > MAX_BYTES) throw new Error('Review documents exceed the input limit');
    return [{ path: name, role: name === wantedSpec ? 'spec' : name === acceptanceFile ? 'acceptance' : 'standard', text }];
  });
}

// -v 的标志和 stage 字段由 Git 生成。路径只按 NUL 分隔，保留空格、制表符和换行。
function inventory(workspace) {
  const entries = workspace(['ls-files', '-v', '-z', '--stage', '--cached', '--others', '--exclude-standard',
    '--exclude=/.aios/', '--exclude=/.rex-harness/']);
  const files = new Map(), omitted = new Set(), assumed = [];
  for (const entry of names(entries)) {
    if (entry.startsWith('? ')) {
      const name = entry.slice(2);
      files.set(name, null);
      continue;
    }
    const tab = entry.indexOf('\t');
    if (tab < 0 || entry.slice(0, tab).split(' ').at(-1) !== '0') {
      throw new Error('Resolve unmerged paths before taking a review snapshot');
    }
    const name = entry.slice(tab + 1);
    if (entry[0] === 'S' || entry[0] === 's') omitted.add(name);
    if (entry[0] === 'h' || entry[0] === 's') assumed.push(name);
    files.set(name, entry.slice(2, 8));
  }
  return { entries, files, omitted, assumed };
}

function worktreeHead(git) {
  return git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], [0, 1]).trim();
}

// 临时索引只标记新增路径，绝不修改用户的暂存区、对象库或忽略规则。
function markAdditions(root, isolated, files, initial) {
  const added = [];
  for (const [name, mode] of files) {
    if (initial ? initial.has(name) : mode !== null) continue;
    const stat = fs.lstatSync(path.join(root, name), { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isFile() && !stat.isSymbolicLink() && mode !== '160000') {
      throw new Error('Review an untracked nested repository from its own root');
    }
    added.push(name);
  }
  if (added.length) {
    isolated(['--literal-pathspecs', 'add', '--sparse', '-N', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'],
      [0], added.join('\0') + '\0');
  }
}

function readDelta(isolated, compare = []) {
  const data = isolated(['diff', ...diffFlags, '--raw', '-z', '--patch', '--no-renames',
    '--ignore-submodules=dirty', '--submodule=short', ...compare, '--']);
  if (!data) return { patch: '', paths: [] };
  const split = data.indexOf('\0\0');
  if (split < 0) throw new Error('Incomplete Git review input');
  const records = data.slice(0, split).split('\0');
  if (records.length % 2) throw new Error('Invalid Git path records');
  return { patch: data.slice(split + 2), paths: records.filter((_, i) => i % 2) };
}

// Gitlink 只能说明提交指针。模块内容按其自己的基线冻结，不能将 -dirty 当作内容摘要。
function nestedChanges(root, files, baseline) {
  const prior = new Map((baseline?.submodules || []).map(item => [item.path, item.snapshot]));
  const modules = [];
  const checks = new Map();
  for (const [name, mode] of files) {
    if (mode !== '160000') continue;
    const dir = path.join(root, name);
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat || !fs.existsSync(path.join(dir, '.git'))) {
      if (prior.has(name) || (stat && (!stat.isDirectory() || fs.readdirSync(dir).length))) {
        throw new Error('Cannot verify submodule ' + name);
      }
      continue;
    }
    if (!stat.isDirectory() || path.relative(dir, fs.realpathSync.native(dir))) throw new Error('Invalid submodule root');
    const { input: snapshot, includesTest } = collectDeliveryInput(dir, prior.get(name));
    checks.set(name + '/', includesTest);
    if (snapshot.patch || snapshot.submodules?.length) modules.push({ path: name, snapshot });
  }
  for (const name of prior.keys()) {
    if (files.get(name) !== '160000') throw new Error('Submodule baseline no longer available: ' + name);
  }
  return { modules, checks };
}

function withReviewIndex(root, original, baseline, visit) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aios-review-index-'));
  try {
    const objects = path.join(dir, 'objects');
    fs.mkdirSync(objects);
    const isolated = gitReader(root, {
      GIT_INDEX_FILE: path.join(dir, 'index'), GIT_OBJECT_DIRECTORY: objects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: original,
    });
    if (baseline) {
      isolated(['read-tree', baseline.base]);
      if (baseline.patch) isolated(['apply', '--cached', '--whitespace=nowarn', '-'], [0], baseline.patch);
    }
    return visit(isolated, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 仅信任 Git 规则实际排除的索引项。手动标志不能掩盖检出范围内的修改或删除。
function copyIndex(git, isolated, index, dir, omitted, assumed) {
  // Git 对时间戳不早于索引的等长文件会复查内容。副本若带上复制时间，
  // 这层保护会失效。向下取整到秒，避免跨文件系统时把边界向后推。
  const timestamp = Number(fs.statSync(index, { bigint: true }).mtimeNs / 1_000_000_000n);
  const target = path.join(dir, 'index');
  fs.copyFileSync(index, target);
  fs.utimesSync(target, timestamp, timestamp);
  const clear = (flag, paths) => {
    if (paths.length) isolated(['update-index', '-z', flag, '--stdin'], [0], paths.join('\0') + '\0');
  };
  clear('--no-assume-unchanged', assumed);
  if (!omitted.size) return;
  const visible = git(['config', '--bool', 'core.sparseCheckout'], [0, 1]).trim() === 'true'
    ? names(git(['sparse-checkout', 'check-rules', '-z'], [0], [...omitted].join('\0') + '\0')) : [...omitted];
  clear('--no-skip-worktree', visible);
  for (const name of visible) omitted.delete(name);
}

function worktree(root, git, declaration, baseline, projection) {
  const [top, original, index, head = ''] = git(['rev-parse', '--show-toplevel', '--path-format=absolute',
    '--git-path', 'objects', '--git-path', 'index', '--verify', '--quiet', 'HEAD^{commit}'], [0, 1]).trimEnd().split('\n');
  if (!original || path.relative(root, fs.realpathSync.native(top))) throw new Error('Review workspace must be the Git repository root');
  const base = head || emptyTree(git);
  if (baseline && baseline.base !== base) throw new Error('Delivery HEAD changed; declare an explicit review range');
  const { entries, files, omitted, assumed } = inventory(git);
  return withReviewIndex(root, original, baseline, (isolated, dir) => {
    const initial = baseline ? new Set(names(isolated(['ls-files', '--cached', '-z']))) : null;
    // read-tree 不保留当前稀疏范围。固定开工树后只在临时索引副本中比较，Git 仍能识别已暂存的删除。
    const useCurrent = !baseline || omitted.size > 0;
    const compare = useCurrent ? [baseline?.patch ? isolated(['write-tree']).trim() : base] : [];
    if (omitted.size || (!baseline && fs.existsSync(index))) copyIndex(git, isolated, index, dir, omitted, assumed);
    markAdditions(root, isolated, files, useCurrent ? null : initial);
    const capture = () => ({ ...readDelta(isolated, compare),
      documents: documents(git, root, declaration, declaration.spec, files, omitted) });
    const delta = capture();
    // 在同一隔离索引上投影验收后的完整基线。子模块独立取基线，不拼接嵌套补丁。
    if (projection && !baseline?.submodules?.length && ![...files.values()].includes('160000')) {
      const full = baseline?.patch ? readDelta(isolated, [base]) : delta;
      projection.original = { schemaVersion: 1, kind: 'rex.review-snapshot.v1', scope: 'worktree', base,
        target: head || null, ...full, documents: delta.documents, commits: '' };
    }
    const { modules: submodules, checks } = nestedChanges(root, files, baseline);
    if (JSON.stringify(delta) !== JSON.stringify(capture()) || inventory(git).entries !== entries || worktreeHead(git) !== head) {
      throw new Error('Worktree changed while preparing the review snapshot. Retry the review.');
    }
    const input = { schemaVersion: 1, kind: 'rex.review-snapshot.v1', scope: 'worktree', base,
      target: head || null, ...delta, commits: '', ...(submodules.length ? { submodules } : {}),
      ...(baseline ? { deliveryBase: baseline.ref || base } : {}) };
    // 只在本次读取中使用同一临时索引和 Git 清单，不把全仓路径写入快照。
    function includesTest(name) {
      const first = name.split('/', 1)[0].toLowerCase();
      if (first === '.rex-harness' || first === '.aios') return false;
      if (files.has(name)) return delta.paths.includes(name) || (initial ? initial.has(name) : files.get(name) !== null);
      for (const [prefix, check] of checks) {
        if (name.startsWith(prefix)) return check(name.slice(prefix.length));
      }
      return false;
    }
    return { input, includesTest };
  });
}

function historical(root, git, declaration) {
  const top = git(['rev-parse', '--show-toplevel']).trim();
  if (path.relative(root, fs.realpathSync.native(top))) throw new Error('Review workspace must be the Git repository root');
  const range = reviewRange(git, declaration);
  const commits = range.scope === 'commit'
    ? git(['show', '-s', '--format=%H%n%B', range.target])
    : git(['log', '--format=%H%n%B', range.mergeBase + '..' + range.target]);
  return { schemaVersion: 1, kind: 'rex.review-snapshot.v1', ...range, patch: historicalPatch(git, range),
    commits: lines(commits).join('\n'), documents: documents(git, root, range, declaration.spec) };
}

function collect(rootDir, declaration, baseline, projection) {
  const root = fs.realpathSync.native(rootDir);
  const git = gitReader(root);
  const result = declaration.scope === 'worktree'
    ? worktree(root, git, declaration, baseline, projection) : { input: historical(root, git, declaration) };
  if (Buffer.byteLength(JSON.stringify(result.input)) > MAX_BYTES) throw new Error('Review snapshot exceeds the input limit');
  return result;
}

export function collectReviewInput(rootDir, declaration, baseline) {
  return collect(rootDir, declaration, baseline).input;
}

export function collectDeliveryInput(rootDir, baseline, projection) {
  return collect(rootDir, { scope: 'worktree' }, baseline, projection);
}

export function registeredTests(root, snapshot, start) {
  const files = snapshot.paths.filter(name => name.endsWith('.json'));
  if (!files.length || files.length > 16 || !snapshot.target || snapshot.tests.command
    || !snapshot.tests.acceptance.some(item => snapshot.paths.includes(item.testFile))) return [];
  const git = gitReader(root);
  const objects = git(['rev-parse', '--path-format=absolute', '--git-path', 'objects']).trim();
  try {
    return withReviewIndex(root, objects, start, index => registrationEvidence(git, index, snapshot, start, files));
  } catch (error) {
    if (error.cause?.code === 'ENOBUFS') return [];
    throw error;
  }
}

// 只在回执 CLI 调用。Git 按文件名做字面量预筛，实际依赖由 Node 的静态模块请求确认。
export function committedTestInput(root, snapshot, start) {
  const git = gitReader(root);
  const modules = moduleChecks(root, git, snapshot, start);
  const files = snapshot.paths.filter(name => name.endsWith('.json'));
  if (!files.length || files.length > 32) return modules;
  const dirty = new Set(files.filter(file => start.paths?.includes(file)));
  const workspace = fs.realpathSync.native(root);
  const read = index => documentChecks(git, snapshot.base, files,
    file => dirty.has(file) ? index(['cat-file', 'blob', ':0:' + file]) : undefined,
    file => worktreeText(workspace, file));
  try {
    modules.documentsChecked = !dirty.size ? read() : withReviewIndex(root,
      git(['rev-parse', '--path-format=absolute', '--git-path', 'objects']).trim(), start, read);
  } catch (error) {
    if (error.cause?.code !== 'ENOBUFS') throw error;
  }
  return modules;
}

function moduleChecks(root, git, snapshot, start) {
  const paths = snapshot.paths.filter(name => ['.js', '.mjs', '.ts', '.mts'].includes(path.posix.extname(name)));
  if (!paths.length) return { reason: 'no-module' };
  if (paths.length > 64 || paths.join('').length > 16000) return { reason: 'scope-limit' };
  const tree = names(git(['--literal-pathspecs', 'ls-tree', '-z', snapshot.base, '--', ...paths]));
  const targets = tree.filter(row => row.startsWith('100')).map(row => row.slice(row.indexOf('\t') + 1));
  if (!targets.length) return { reason: 'no-committed-module' };
  let contracts;
  try { contracts = repositoryContracts(root, git, snapshot.base, targets); }
  catch (error) {
    if (error.cause?.code === 'ENOBUFS') return { reason: 'scope-limit' };
    throw error;
  }
  if (contracts.reason) return contracts;
  const { files } = contracts;
  // 用例始终来自提交。只对开工时已改且本次又改的实现恢复原始内容。
  const dirty = new Set(targets.filter(name => !files.includes(name) && start.paths?.includes(name)));
  function collectSources(index) {
    const sources = contracts.sources;
    let bytes = Buffer.byteLength(JSON.stringify(contracts));
    for (const name of targets) {
      if (Object.hasOwn(sources, name)) continue;
      const source = dirty.has(name) ? index(['cat-file', 'blob', ':0:' + name])
        : git(['cat-file', 'blob', snapshot.base + ':' + name]);
      bytes += Buffer.byteLength(source);
      if (bytes > 2 * 1024 * 1024) return { reason: 'scope-limit' };
      sources[name] = source;
    }
    return { ...contracts, targets, dirty: dirty.size > 0 };
  }
  if (!dirty.size) return collectSources();
  const objects = git(['rev-parse', '--path-format=absolute', '--git-path', 'objects']).trim();
  return withReviewIndex(root, objects, start, collectSources);
}
