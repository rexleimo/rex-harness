import assert from 'node:assert';
import { getCallSites } from 'node:util';
import { createHash } from 'node:crypto';
import { serialize } from 'node:v8';
import { readFileSync, statSync, writeSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes, syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { run } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SourceTextModule } from 'node:vm';

const { files: selected, targets, sources, baseline, documents, entries } = JSON.parse(readFileSync(0, 'utf8'));
const url = name => pathToFileURL(path.resolve(name)).href;
const suites = new Set(selected.map(url));
const fixtures = new Map(Object.entries(documents).map(([file, text]) => [url(file), text]));
const replacements = new Map([...selected, ...(baseline ? targets : [])].map(name => [url(name), sources[name]]));
// 两次都以相同文件地址加载提交中的测试，保留相对导入语义，不改用户工作树。
registerHooks({
  resolve(specifier, context, next) {
    const href = context.parentURL && specifier.startsWith('.') ? new URL(specifier, context.parentURL).href : specifier;
    // 测试的 JSON 契约固定在提交。产品导入同一路径时仍然看到自己的模块。
    if (suites.has(context.parentURL) && fixtures.has(href)) return { url: href + '#rex-contract', shortCircuit: true };
    if (replacements.has(href)) return { url: href, shortCircuit: true };
    return next(specifier, context);
  },
  load(href, context, next) {
    if (href.endsWith('#rex-contract') && fixtures.has(href.split('#')[0])) {
      return { format: 'json', source: fixtures.get(href.split('#')[0]), shortCircuit: true };
    }
    if (!replacements.has(href)) return next(href, context);
    const format = href.endsWith('.ts') || href.endsWith('.mts') ? 'module-typescript' : 'module';
    return { format, source: replacements.get(href), shortCircuit: true };
  },
});

// 公开 ESM 入口只做链接，不执行顶层代码。无本地依赖闭包时不猜测不可见的导出。
async function publicNames(entry) {
  const modules = new Map();
  let bytes = 0;
  function load(href) {
    if (modules.has(href)) return modules.get(href);
    const file = path.relative('.', fileURLToPath(href));
    if (file.startsWith('..' + path.sep) || path.isAbsolute(file) || modules.size >= 32) throw new Error('Outside public surface');
    const prior = replacements.get(href);
    bytes += prior === undefined ? statSync(file).size : Buffer.byteLength(prior);
    if (bytes > 2 * 1024 * 1024) throw new Error('Large public surface');
    const source = prior ?? readFileSync(file, 'utf8');
    const code = ['.ts', '.mts'].includes(path.extname(file)) ? stripTypeScriptTypes(source) : source;
    const mod = new SourceTextModule(code, { identifier: href });
    modules.set(href, mod);
    return mod;
  }
  const mod = load(url(entry));
  await mod.link((id, parent) => {
    if (!id.startsWith('./') && !id.startsWith('../')) throw new Error('External dependency');
    return load(new URL(id, parent.identifier).href);
  });
  return Object.getOwnPropertyNames(mod.namespace);
}

const bindings = {};
for (const entry of entries) {
  try { bindings[entry] = await publicNames(entry); }
  catch (error) {
    // 缺失的文件或失效的再导出破坏原接口。超出解析范围时不作推断。
    if (error.code === 'ENOENT' || error instanceof SyntaxError) bindings[entry] = [];
  }
}

// 只保留错误摘要。异常位置或断言值不同就无法沿用旧错，超时、取消等不稳定结果也不豁免。
function failureDigest(error) {
  const cause = error?.cause;
  if (error?.failureType !== 'testCodeFailure' || !(cause instanceof Error) || !cause.stack) return null;
  try {
    // assert.throws 的预期异常类型是函数，V8 无法直接序列化。只将其声明纳入摘要。
    const expected = cause.code === 'ERR_ASSERTION' && typeof cause.expected === 'function'
      ? ['function', cause.expected.name, Function.prototype.toString.call(cause.expected)]
      : ['value', cause.expected];
    return createHash('sha256').update(serialize([
      cause.name, cause.code, cause.stack, cause.operator, cause.actual, expected,
    ])).digest('hex');
  } catch { return null; }
}

// 只在独立回放进程观测原断言。调用原回调一次，断言成功后才记录业务身份。
const exceptions = [];
const nativeThrows = assert.throws;
assert.throws = assert.strict.throws = function observedThrows(fn, expected, ...rest) {
  if (typeof fn !== 'function' || typeof expected !== 'function' || !(expected.prototype instanceof Error)) {
    return Reflect.apply(nativeThrows, this, arguments);
  }
  const site = getCallSites(2)[1];
  if (!suites.has(site?.scriptName)) return Reflect.apply(nativeThrows, this, arguments);
  let caught;
  const result = nativeThrows(() => {
    try { return fn(); }
    catch (error) { caught = error; throw error; }
  }, expected, ...rest);
  const file = path.relative('.', fileURLToPath(site.scriptName)).split(path.sep).join('/');
  const fields = {};
  for (const key of ['path', 'code']) {
    const value = Object.getOwnPropertyDescriptor(caught, key)?.value;
    if ((typeof value === 'string' && value.length) || Number.isSafeInteger(value)) {
      fields[key] = createHash('sha256').update(JSON.stringify(value)).digest('hex');
    }
  }
  exceptions.push({ file, line: site.lineNumber, column: site.columnNumber, fields });
  return result;
};
syncBuiltinESMExports();

const passed = [], failed = [];
let complete = !selected.length;
if (selected.length) {
  const stream = run({ files: selected.map(name => path.resolve(name)), isolation: 'none', concurrency: 1 });
  for await (const { type, data } of stream) {
    if (type === 'test:summary' && !data.file) complete = true;
    if ((type !== 'test:pass' && type !== 'test:fail') || data.details.type !== 'test' || !data.file
      || data.skip !== undefined || data.todo !== undefined) continue;
    const file = path.relative(process.cwd(), data.file).split(path.sep).join('/');
    if (!selected.includes(file)) continue;
    const test = { file, name: data.name, line: data.line, column: data.column };
    if (type === 'test:pass') passed.push(test);
    else failed.push({ ...test, digest: failureDigest(data.details.error) });
  }
}
// 与项目自身的 stdout 分离，缺少原生汇总、异常退出或截断均不能充当通过。
writeSync(3, JSON.stringify({ complete, bindings, exceptions, passed, failed }));
