import { isDeepStrictEqual } from 'node:util';
import { normalizeAcceptanceTests } from '../../domain/requirements-decision.mjs';

export const acceptanceFile = 'rex.acceptance.json';

// 只接受字面量 Node 参数。拒绝选项、通配符、路径穿越以及需要 shell 解释的命令。
const literal = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-/';
function argv(command) {
  if (typeof command !== 'string') return [];
  const args = command.split(' ');
  return args.every(arg => arg && [...arg].every(ch => literal.includes(ch))) ? args : [];
}

const localPath = name => name.startsWith('./') ? name.slice(2) : name;

function filesOnly(list) {
  return Array.isArray(list) && list.length && list.every(value => label(value) && !value.startsWith('-')
    && localPath(value).split('/').every(part => part && part !== '..' && part !== '.')
    && [...value].every(ch => literal.includes(ch))) && new Set(list.map(localPath)).size === list.length;
}

// 清单的路径与字段名不是协议。递归只取有序插入，其他键、参数和容器必须保持不变。
export function registrationChanges(before, after, pkg) {
  const changes = [];
  function visit(a, b, keys) {
    if (keys.length > 16 || changes.length >= 16) return false;
    if (isDeepStrictEqual(a, b)) return true;
    const script = pkg && keys.length === 2 && keys[0] === 'scripts';
    if (script) {
      const old = argv(a), next = argv(b);
      if (![old, next].every(args => args[0] === 'node' && args[1] === '--test')) return false;
      a = old.slice(2);
      b = next.slice(2);
    }
    if ((!pkg || script) && filesOnly(a) && filesOnly(b)) {
      let index = 0;
      const added = [];
      for (const file of b) {
        if (file === a[index]) index++;
        else added.push(file);
      }
      changes.push({ keys, before: a, after: b, added });
      return index === a.length && added.length > 0;
    }
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
    const names = Object.keys(a);
    return names.length === Object.keys(b).length && names.every(key =>
      Object.hasOwn(b, key) && visit(a[key], b[key], [...keys, key]));
  }
  return visit(before, after, []) ? changes : [];
}

export function nodeEntrypoints(scripts) {
  return Object.entries(scripts ?? {}).flatMap(([script, command]) => {
    const [node, entry, ...args] = argv(command);
    return node === 'node' && filesOnly([entry]) && (entry.endsWith('.mjs') || entry.endsWith('.js'))
      ? [{ script, entry, args }] : [];
  });
}

export function nativeTest(executable, args) {
  return [process.execPath, 'node', 'node.exe'].includes(executable) && args[0] === '--test'
    && args.slice(1).every(arg => !arg.startsWith('-'));
}

export function documentationOnly(snapshot) {
  return !snapshot.submodules?.length && !!snapshot.paths?.length && snapshot.paths.every(isDocument);
}

function isDocument(name) {
  return ['.md', '.txt', '.rst', '.adoc'].some(ext => name.toLowerCase().endsWith(ext));
}

function label(value) {
  return typeof value === 'string' && value.trim() && value.length <= 512;
}

// 同一条件可以有多条测试关联，原文分段只按条件首次出现的顺序计算。
export function mappedCriteria(entries) {
  return [...new Set(entries.map(item => item.criterion))];
}

// 需求决定条件，测试设计只补充定位。项目约束同样必须保留。
export function testContract(snapshot, acceptance) {
  if (snapshot.paths.includes(acceptanceFile)) throw new Error('Project acceptance must be fixed before development');
  const doc = snapshot.documents.find(item => item.path === acceptanceFile);
  const project = doc && JSON.parse(doc.text);
  if (doc && (project?.schemaVersion !== 1 || !Array.isArray(project.acceptance))) {
    throw new Error('Invalid project acceptance contract');
  }
  if (project && acceptance !== undefined && !isDeepStrictEqual(acceptance, project.acceptance)) {
    throw new Error('Project acceptance cannot be replaced');
  }
  const required = snapshot.requirements?.acceptanceCriteria;
  const entries = project?.acceptance ?? acceptance;
  if (required && entries === undefined) {
    throw new Error('Requirements need an acceptance mapping or a receipt for node --test <file>');
  }
  if (entries === undefined) return null;
  const normalized = normalizeAcceptanceTests(entries);
  if (required) {
    const covered = mappedCriteria(normalized);
    if (required.some(criterion => !covered.includes(criterion))
      || (!project && covered.length !== required.length)) {
      throw new Error('Test mapping must preserve all requirements acceptance criteria');
    }
  }
  const command = project?.command;
  if (command !== undefined && (!Array.isArray(command) || !command.length || !command.every(label))) {
    throw new TypeError('Invalid project test command');
  }
  return { source: project ? 'project' : required ? 'requirements' : 'review',
    acceptance: normalized, ...(command ? { command } : {}) };
}

// 路径来自 Git 的 NUL 记录。只解码统一补丁的行坐标，不依赖文件名或补丁文本推断意图。
function changes(snapshot, prefix = '', files = new Map()) {
  let lines, line, index = 0;
  for (const row of snapshot.patch.split('\n')) {
    if (row.startsWith('diff --git ')) {
      const name = snapshot.paths[index++];
      lines = new Set();
      if (name && !isDocument(name)) files.set(prefix + name, lines);
      line = undefined;
    } else if (row.startsWith('@@ ')) {
      line = Number(row.split(' ')[2].slice(1).split(',')[0]);
    } else if (line !== undefined && (row.startsWith(' ') || row.startsWith('+'))) {
      if (row.startsWith('+')) lines.add(line);
      line++;
    }
  }
  if (index !== snapshot.paths.length) throw new Error('Invalid coverage input');
  for (const item of snapshot.submodules || []) changes(item.snapshot, prefix + item.path + '/', files);
  return files;
}

export function checkCoverage(snapshot, report, validated = [], registrations = []) {
  if (report?.kind !== 'rex.test-run.v1' || report.success !== true || !Array.isArray(report.passed)
    || !Array.isArray(report.files)) throw new Error('A successful structured test run is required');
  const cases = snapshot.tests.acceptance.map(({ criterion, testName, testFile }) => {
    const matches = report.passed.filter(item => item.name === testName && item.file === testFile);
    if (matches.length !== 1) {
      throw Object.assign(new Error('Missing or ambiguous passing test: ' + testFile + ' / ' + testName), {
        code: 'REX_MISSING_CASE', passed: report.passed.length, missing: { testFile, testName },
        acceptance: snapshot.tests.acceptance, requestBound: !!snapshot.request,
      });
    }
    return { criterion, testName, testFile };
  });
  const tests = new Set(cases.map(item => item.testFile));
  const hits = [];
  for (const [file, added] of changes(snapshot)) {
    const registered = registrations.filter(item => item.manifest === file);
    if (registered.length && !snapshot.tests.command) {
      for (const { testFile } of registered) {
        if (!tests.has(testFile) || !snapshot.paths.includes(testFile)) {
          throw new Error('Unverified test registration: ' + testFile);
        }
      }
      hits.push(file);
      continue;
    }
    if (tests.has(file) && !file.endsWith('.json')) continue;
    // Node 不为 JSON 生成可执行行。只有绑定本快照的结构化检查可以证明数据改动。
    if (file.endsWith('.json') && validated.includes(file)) {
      hits.push(file);
      continue;
    }
    const coverage = !file.endsWith('.json') && report.files.find(item => item.path === file);
    if (!coverage || !Array.isArray(coverage.lines) || !coverage.lines.some(n => added.has(n))) {
      throw new Error('No test coverage of changed lines in ' + file);
    }
    hits.push(file);
  }
  if (!hits.length && !snapshot.paths.some(name => tests.has(name))) throw new Error('No test coverage of this delta');
  return { source: snapshot.tests.source, cases, files: hits, ...(registrations?.length ? { registrations } : {}) };
}
