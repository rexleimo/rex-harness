import { nodeEntrypoints, registrationChanges } from './acceptance.mjs';
import { isDeepStrictEqual } from 'node:util';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const graph = fileURLToPath(new URL('./repository-graph.mjs', import.meta.url));
const limit = 2 * 1024 * 1024;
const testSuffixes = ['.test.mjs', '.test.js', '.spec.mjs', '.spec.js', '.test.ts', '.spec.ts', '.test.mts', '.spec.mts'];
const isTest = name => testSuffixes.some(ext => name.endsWith(ext));

// Git 按字面量文件名缩小范围，最终关联由隔离进程里的 ESM 解析器确认。
function candidatesFor(git, base, targets) {
  const seen = new Set();
  let frontier = targets;
  for (let depth = 0; depth < 3 && frontier.length && seen.size < 96; depth++) {
    const patterns = [...new Set(frontier.map(name => '/' + path.posix.basename(name)))];
    const hits = git(['grep', '--no-color', '--no-textconv', '--fixed-strings', '--files-with-matches', '-z',
      ...patterns.flatMap(value => ['-e', value]), base, '--', '*.mjs', '*.js', '*.ts', '*.mts'], [0, 1])
      .split('\0').filter(Boolean).map(row => row.slice(base.length + 1))
      .filter(name => !seen.has(name) && !name.split('/').some(part => ['.aios', '.rex-harness', 'node_modules'].includes(part)));
    frontier = [];
    for (const name of hits.sort((a, b) => Number(isTest(b)) - Number(isTest(a)))) {
      if (seen.size === 96) break;
      seen.add(name);
      if (!isTest(name)) frontier.push(name);
    }
  }
  return [...seen];
}

// 同一批 Git 对象只启动一次 cat-file，按字节长度读取，避免正文换行或多字节字符改变记录边界。
function blobs(git, base, names) {
  const files = names.filter(name => !name.includes('\n') && !name.includes('\r') && !name.includes('\0'));
  const result = Object.create(null);
  if (!files.length) return result;
  const buffer = git(['cat-file', '--batch'], [0], files.map(name => base + ':' + name + '\n').join(''), true);
  let at = 0;
  for (const file of files) {
    const end = buffer.indexOf(10, at);
    if (end < 0) throw new Error('Incomplete repository contract input');
    const header = buffer.toString('utf8', at, end);
    at = end + 1;
    if (header.endsWith(' missing')) continue;
    const [, type, size] = header.split(' ');
    const stop = at + Number(size);
    if (!Number.isSafeInteger(stop) || buffer[stop] !== 10) throw new Error('Invalid Git object size');
    if (type === 'blob') result[file] = buffer.toString('utf8', at, stop);
    at = stop + 1;
  }
  return result;
}

function inspectModules(input, cwd) {
  const scan = spawnSync(process.execPath, ['--permission', '--allow-fs-read=' + graph, '--experimental-vm-modules', graph], {
    cwd, input, encoding: 'utf8', env: { SystemRoot: process.env.SystemRoot }, windowsHide: true,
    timeout: 4000, maxBuffer: 256 * 1024, killSignal: 'SIGKILL',
  });
  if (scan.status !== 0) return null;
  return JSON.parse(scan.stdout);
}

export function repositoryContracts(root, git, base, targets) {
  const names = candidatesFor(git, base, targets);
  const packages = new Set(['package.json']);
  for (const name of targets) {
    for (let dir = path.posix.dirname(name); dir !== '.' && packages.size < 24; dir = path.posix.dirname(dir)) {
      packages.add(dir + '/package.json');
    }
  }
  const manifests = blobs(git, base, [...packages]);
  if (!names.length && !Object.keys(manifests).length) return { reason: 'no-related-tests' };
  const candidates = blobs(git, base, names);
  const input = JSON.stringify({ targets, candidates, manifests, testFiles: names.filter(isTest) });
  if (Buffer.byteLength(input) > limit) return { reason: 'scope-limit' };
  const scan = inspectModules(input, root);
  if (!scan) return { reason: 'discovery-unavailable' };
  const { links, entries, json, limited } = scan;
  if (!links.length && !entries.length) return { reason: names.length ? 'no-direct-tests' : 'no-related-tests' };
  if (json.length > 32) return { reason: 'scope-limit' };
  const files = links.map(chain => chain[0]);
  const sources = Object.fromEntries(files.map(file => [file, candidates[file]]));
  const documents = blobs(git, base, json);
  if (Object.keys(documents).length !== json.length) return { reason: 'unavailable-contract' };
  return { files, sources, links, documents, entries, limited: limited || names.length === 96 };
}

// 只核对能从本地 JSON 直接证明的条件。无法解释的约束不能折算为覆盖率。
const supported = new Set(['$schema', '$id', 'title', 'description', 'default', 'examples', 'type', 'enum',
  'const', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'required', 'properties']);
function accepts(rule, value, depth = 0) {
  if (rule === false) return false;
  if (!rule || typeof rule !== 'object' || depth > 16 || Object.keys(rule).some(key => !supported.has(key))) return;
  const checks = [];
  if (Object.hasOwn(rule, 'const')) checks.push(isDeepStrictEqual(rule.const, value));
  if (Array.isArray(rule.enum)) checks.push(rule.enum.some(item => isDeepStrictEqual(item, value)));
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  const types = Array.isArray(rule.type) ? rule.type : [rule.type];
  if (rule.type !== undefined) {
    if (!types.length || !types.every(t => ['number', 'integer', 'string', 'boolean', 'null', 'array', 'object'].includes(t))) return;
    checks.push(types.includes(type) || (types.includes('integer') && Number.isInteger(value)));
  }
  if (type === 'number') {
    if (typeof rule.minimum === 'number') checks.push(value >= rule.minimum);
    if (typeof rule.maximum === 'number') checks.push(value <= rule.maximum);
    if (typeof rule.exclusiveMinimum === 'number') checks.push(value > rule.exclusiveMinimum);
    if (typeof rule.exclusiveMaximum === 'number') checks.push(value < rule.exclusiveMaximum);
  }
  if (type === 'object') {
    if (Array.isArray(rule.required)) checks.push(rule.required.every(key => Object.hasOwn(value, key)));
    for (const [key, sub] of Object.entries(rule.properties ?? {})) {
      if (Object.hasOwn(value, key)) checks.push(accepts(sub, value[key], depth + 1));
    }
  }
  if (checks.includes(false)) return false;
  if (checks.length && !checks.includes(undefined)) return true;
}

function parse(text) {
  try { return JSON.parse(text); } catch { return undefined; }
}

function localSchema(file, ref) {
  if (typeof ref !== 'string' || !ref.endsWith('.json') || ref.startsWith('/')
    || [':', '#', '?', '%', '\\'].some(char => ref.includes(char))) return;
  const name = path.posix.join(path.posix.dirname(file), ref);
  if (!name.startsWith('../')) return name;
}

// 每个变化的值都要有自己的约束。类型通过不能为无关的子字段背书。
function covered(rule, before, after, depth = 0) {
  if (isDeepStrictEqual(before, after)) return true;
  if (depth > 16 || accepts(rule, after) !== true) return false;
  if (Object.hasOwn(rule, 'const') || Array.isArray(rule.enum)) return true;
  if (!after || typeof after !== 'object') return !before || typeof before !== 'object';
  if (!before || typeof before !== 'object' || Array.isArray(after)) return false;
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].every(key => covered(rule.properties?.[key], before[key], after[key], depth + 1));
}

// 仅为样例确实触及的 Schema 规则提供覆盖。未出现的可选属性和未知关键字均不计入。
function exercised(before, after, example, depth = 0) {
  if (isDeepStrictEqual(before, after)) return true;
  if (depth > 16 || !accepts(before, example) || !accepts(after, example)) return false;
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].every(key => {
    if (isDeepStrictEqual(before[key], after[key])) return true;
    if (!Object.hasOwn(after, key)) return false;
    if (key === 'properties' && example && typeof example === 'object') {
      return Object.keys({ ...before.properties, ...after.properties }).every(name =>
        exercised(before.properties?.[name], after.properties?.[name], example[name], depth + 1));
    }
    if (key === 'required') return Array.isArray(after[key]) && example && typeof example === 'object';
    if (['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum'].includes(key)) {
      return typeof example === 'number' && typeof after[key] === 'number';
    }
    return ['type', 'enum', 'const'].includes(key) && example !== undefined;
  });
}

// Git 固定的是数据绑定及样例。工作区不能通过同时放宽 Schema 或替换样例降低标准。
export function documentChecks(git, base, files, initial, working) {
  const documents = Object.entries(blobs(git, base, files)).map(([file, text]) => [file, parse(text)]);
  const links = documents.map(([file, doc]) => localSchema(file, doc?.$schema));
  const schemas = blobs(git, base, [...new Set(links.filter(Boolean))]);
  const baseline = [], current = [], validated = [];
  function compare(test, before, after) {
    // 只保护已满足的约束。已有无效文档或无法解释的规则不作为通过证据。
    if (before !== true || after === undefined) return;
    baseline.push(test);
    if (after) current.push(test);
  }
  for (const [file, doc] of documents) {
    const schema = parse(schemas[localSchema(file, doc?.$schema)]);
    const api = typeof doc?.openapi === 'string' && doc.openapi.startsWith('3.1.') && doc.paths;
    if (schema === undefined && !api) continue;
    const start = initial(file);
    const prior = start === undefined ? doc : parse(start);
    if (prior === undefined) continue;
    const text = working(file);
    if (text === undefined) continue;
    const actual = parse(text);
    if (schema !== undefined) {
      if (accepts(schema, prior) && covered(schema, prior, actual)) validated.push(file);
      compare({ file, name: doc.$schema, kind: 'schema' }, accepts(schema, prior),
        actual !== undefined && accepts(schema, actual));
    }
    if (!api) continue;
    let matched = false;
    for (const [route, methods] of Object.entries(doc.paths)) {
      for (const verb of Object.keys(methods ?? {})) {
        const body = request => request?.paths?.[route]?.[verb]?.requestBody?.content?.['application/json'];
        const media = body(doc);
        if (!media || !Object.hasOwn(media, 'example') || !Object.hasOwn(media, 'schema')) continue;
        const test = { file, name: verb + ' ' + route, kind: 'openapi' };
        const check = data => accepts(body(data)?.schema, media.example);
        if (!accepts(media.schema, media.example) || !check(prior)) continue;
        compare(test, true, actual !== undefined && check(actual));
        if (check(actual) && !isDeepStrictEqual(body(prior).schema, body(actual).schema)
          && exercised(body(prior).schema, body(actual).schema, media.example)) {
          // 仅当其余文档保持不变，才可用内联样例说明该 Schema 改动。
          body(actual).schema = body(prior).schema;
          matched = true;
        }
      }
    }
    if (matched && isDeepStrictEqual(prior, actual)) validated.push(file);
  }
  return { baseline, current, validated };
}

// 仅回执进程调用。前后两份内容取自开工索引和被冻结的补丁，不从测试执行后的磁盘取证。
export function registrationEvidence(git, index, snapshot, start, files) {
  const existing = new Set(index(['ls-files', '-z', '--cached']).split('\0'));
  const before = blobs(index, ':0', files);
  index(['apply', '--cached', '--whitespace=nowarn', '-'], [0], snapshot.patch);
  const after = blobs(index, ':0', files);
  const changed = new Set([...(start.paths ?? []), ...snapshot.paths]);
  const tracked = blobs(git, snapshot.base, files);
  return files.flatMap(manifest => {
    if (!Object.hasOwn(tracked, manifest)) return [];
    const pkg = path.posix.basename(manifest) === 'package.json';
    const prior = parse(before[manifest]), current = parse(after[manifest]);
    const changes = registrationChanges(prior, current, pkg);
    if (!changes.length) return [];
    const scripts = parse(tracked[manifest])?.scripts;
    const owners = pkg ? changes.map(({ keys }) => {
      const script = keys[1];
      return scripts?.[script] === prior.scripts[script] && { owner: manifest, script };
    }) : probeLaunchers(git, snapshot.base, manifest, changed, current, changes);
    if (owners.length !== changes.length || owners.some(owner => !owner)) return [];
    const resolve = (i, name) => path.posix.join(path.posix.dirname(owners[i].owner), name);
    if (changes.some((change, i) => change.before.some(name => !existing.has(resolve(i, name))))) return [];
    return changes.flatMap(({ keys, added }, i) => added.map(name => ({
      manifest, keys, ...owners[i], testFile: resolve(i, name),
    })));
  });
}

function probeLaunchers(git, base, manifest, changed, current, changes) {
  const names = candidatesFor(git, base, [manifest]).filter(f => !changed.has(f));
  if (!names.length) return [];
  const packages = ['package.json'];
  for (let dir = path.posix.dirname(manifest); dir !== '.' && packages.length < 16; dir = path.posix.dirname(dir)) {
    packages.push(dir + '/package.json');
  }
  const roots = blobs(git, base, packages.filter(f => !changed.has(f)));
  const commands = Object.entries(roots).flatMap(([owner, text]) =>
    nodeEntrypoints(parse(text)?.scripts).flatMap(({ entry, ...item }) => {
      const file = path.posix.join(path.posix.dirname(owner), entry);
      return names.includes(file) ? [{ ...item, owner, file }] : [];
    }));
  if (!commands.length || commands.length > 32) return [];
  const input = JSON.stringify({ manifest, current, commands, changes, candidates: blobs(git, base, names) });
  if (Buffer.byteLength(input) > limit) return [];
  const scan = inspectModules(input);
  return scan?.owners ?? [];
}
