import { readFileSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createContext, runInContext, SourceTextModule } from 'node:vm';
import { isDeepStrictEqual } from 'node:util';

// 只在回执阶段探测已提交的 ESM 启动器。上下文没有宿主对象、文件系统或真实子进程。
// 虚拟临时目录为空。未提供的依赖或行为使本入口无法作证。
const adapters = new Map([
  ['node:child_process', `
    export const calls = [];
    export function spawn(cmd, args, options = {}) {
      if (cmd !== 'node' || options.cwd || options.shell || options.env?.NODE_OPTIONS) throw Error();
      calls.push([...args]);
      return { once() {} };
    }
    export const spawnSync = spawn;
  `],
  ['node:os', 'export default { tmpdir: () => "/tmp" }'],
  ['node:fs', 'export default { readdirSync: () => [], mkdtempSync: () => "/tmp/run" }'],
  ['node:fs/promises', 'export function readdir() { throw Error() }'],
  ['node:path', 'export function join(...parts) { return parts.join("/") } export default { join }'],
]);

async function selection(input, command, data) {
  const context = createContext({ args: JSON.stringify(['node', command.file, ...command.args]),
    documentText: JSON.stringify(data) }, { codeGeneration: { strings: false, wasm: false } });
  runInContext(`
    globalThis.process = { execPath: 'node', argv: JSON.parse(args), env: {} };
    globalThis.performance = { now: Date.now };
  `, context);
  const modules = new Map();
  function load(name) {
    if (modules.has(name)) return modules.get(name);
    const source = adapters.get(name) ?? (name === input.manifest
      ? 'export default JSON.parse(documentText)' : input.candidates[name]);
    if (typeof source !== 'string') throw new Error('Unsupported launcher dependency');
    const mod = new SourceTextModule(source, { identifier: name, context });
    modules.set(name, mod);
    return mod;
  }
  const entry = load(command.file);
  await entry.link((id, parent) => load(id.startsWith('./') || id.startsWith('../')
    ? path.posix.join(path.posix.dirname(parent.identifier), id) : adapters.has(id) ? id : ''));
  if (!modules.has(input.manifest) || !modules.has('node:child_process')) return;
  await entry.evaluate({ timeout: 150 });
  const calls = modules.get('node:child_process').namespace.calls;
  if (calls.length === 1 && calls[0][0] === '--test') return [...calls[0]];
}

async function discover(input) {
  const owners = [];
  for (const { keys, before, after } of input.changes) {
    // 每次只回退一个数组。即使两个列表内容相同，未被实际消费的那个也不能作证。
    const reverted = structuredClone(input.current);
    const parent = keys.slice(0, -1).reduce((doc, key) => doc[key], reverted);
    if (keys.length) parent[keys.at(-1)] = before;
    for (const command of input.commands) {
      try {
        const next = await selection(input, command, input.current);
        if (!next) continue;
        const flags = next.slice(0, -after.length);
        if (flags[0] !== '--test' || flags.length > 2) continue;
        if (flags.length === 2) {
          const count = Number(flags[1].split('=')[1]);
          if (!Number.isSafeInteger(count) || count <= 0 || flags[1] !== '--test-concurrency=' + count) continue;
        }
        if (!isDeepStrictEqual(next, [...flags, ...after])) continue;
        const prior = await selection(input, command, keys.length ? reverted : before);
        if (!isDeepStrictEqual(prior, [...flags, ...before])) continue;
        owners.push({ owner: command.owner, script: command.script, launcher: command.file });
        break;
      } catch { /* 非支持入口不能提供注册证明。 */ }
    }
  }
  return owners;
}


const input = JSON.parse(readFileSync(0, 'utf8'));
if (input.manifest) {
  writeFileSync(1, JSON.stringify({ owners: await discover(input) }));
  process.exit(0);
}

// 仅编译提交中的模块，不执行项目代码。只有 Node 确认的相对静态导入和再导出才算依赖。
const { targets, candidates, manifests, testFiles } = input;
const urls = new Map([...targets, ...Object.keys(candidates)].map(name => [pathToFileURL(name).href, name]));
const edges = new Map(), tests = new Set(), documents = new Map();
for (const [name, source] of Object.entries(candidates)) {
  const parent = pathToFileURL(name);
  try {
    const code = ['.ts', '.mts'].includes(path.extname(name)) ? stripTypeScriptTypes(source) : source;
    const requests = new SourceTextModule(code).dependencySpecifiers;
    const deps = requests.filter(id => id.startsWith('./') || id.startsWith('../')).map(id => new URL(id, parent));
    if (requests.includes('node:test') && testFiles.includes(name)) {
      tests.add(name);
      const json = deps.filter(u => u.pathname.endsWith('.json') && !u.search && !u.hash)
        .map(u => path.relative('.', fileURLToPath(u)).split(path.sep).join('/'))
        .filter(file => !file.startsWith('../') && !path.isAbsolute(file));
      if (json.length) documents.set(name, json);
    }
    edges.set(name, deps.map(u => urls.get(u.href)).filter(Boolean));
  } catch { /* 未支持的语法不产生推测的边。 */ }
}

// 按最短路径选取，直接测试优先，环和多条导入路径不重复执行。
const routes = new Map(targets.map(name => [name, [name]]));
const links = [];
for (let depth = 1; depth <= 3; depth++) {
  for (const [name, deps] of edges) {
    if (routes.has(name) && !tests.has(name)) continue;
    const next = deps.find(dep => routes.get(dep)?.length === depth && !tests.has(dep));
    if (!next) continue;
    const chain = [name, ...routes.get(next)];
    if (tests.has(name)) {
      if (!links.some(link => link[0] === name)) links.push(chain);
    } else routes.set(name, chain);
  }
}

// 只认 package.json 中显式公开的本地 ESM 入口，不从名称推测 HTTP 路由或调用参数。
function entry(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') return entry(value.import ?? value.node ?? value.default);
}
const entries = new Set();
for (const [name, text] of Object.entries(manifests)) {
  try {
    const pkg = JSON.parse(text);
    const exports = pkg.exports;
    const declared = exports && Object.keys(exports).some(k => k.startsWith('.')) ? Object.values(exports) : [exports];
    for (const item of declared) {
      const ref = entry(item);
      if (!ref?.startsWith('./')) continue;
      const file = path.posix.join(path.posix.dirname(name), ref);
      if (routes.has(file) && !tests.has(file)) entries.add(file);
    }
  } catch { /* 无可解析的公开入口。 */ }
}
const selected = links.slice(0, 16);
const json = [...new Set(selected.flatMap(([name]) => documents.get(name) || []))];
process.stdout.write(JSON.stringify({ links: selected, json, entries: [...entries], limited: links.length > selected.length }));
