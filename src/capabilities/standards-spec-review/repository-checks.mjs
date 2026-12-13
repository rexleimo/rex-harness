import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('./repository-runner.mjs', import.meta.url));

export function useRepositoryChecks(snapshot) {
  return Boolean(snapshot.target && snapshot.base === snapshot.target && snapshot.tests && !snapshot.tests.command
    && !snapshot.request?.examples && !snapshot.requirements?.examples);
}

// 与普通测试隔离。只在回执 CLI 中执行，不继承密钥、Node 预加载参数或写权限。
function execute(root, input, baseline) {
  const child = spawnSync(process.execPath, ['--permission', '--experimental-vm-modules',
    '--allow-fs-read=' + root, '--allow-fs-read=' + runner, runner], {
    cwd: root, windowsHide: true, env: { SystemRoot: process.env.SystemRoot }, encoding: 'utf8',
    input: JSON.stringify({ ...input, baseline }), stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    killSignal: 'SIGKILL', timeout: 8000, maxBuffer: 1024 * 1024,
  });
  if (child.error || child.status !== 0) return null;
  try {
    const report = JSON.parse(child.output[3]);
    if (report.complete && Array.isArray(report.passed) && Array.isArray(report.failed)) return report;
  } catch { /* 没有可核验的原生测试报告。 */ }
  return null;
}

export function runRepositoryChecks(root, input) {
  const { documentsChecked, ...modules } = input;
  const result = runModules(root, modules);
  if (!documentsChecked?.baseline.length) return result;
  const combined = result.reason ? { files: [], contracts: {}, baseline: [], current: [] } : result;
  combined.contracts.validated = documentsChecked.validated;
  combined.baseline.push(...documentsChecked.baseline);
  combined.current?.push(...documentsChecked.current);
  return combined;
}

// 位置来自提交中的测试，重复调用按出现次序配对。结果不保存异常值或摘要。
function compareExceptions(prior, current, observed) {
  const sites = new Map();
  const position = item => JSON.stringify([item.file, item.line, item.column]);
  for (const item of current) {
    const key = position(item);
    if (!sites.has(key)) sites.set(key, []);
    sites.get(key).push(item.fields);
  }
  let compared = 0;
  const changed = [];
  for (const { fields, ...site } of prior) {
    const actual = sites.get(position(site))?.shift();
    if (!actual || !observed.has(site.file)) continue;
    for (const [name, hash] of Object.entries(fields)) {
      compared++;
      if (actual[name] !== hash) changed.push({ kind: 'exception', ...site, name });
    }
  }
  return { compared, changed };
}

function runModules(root, input) {
  if (input.reason) return { reason: input.reason };
  const prior = execute(root, input, true);
  if (!prior) return { reason: 'baseline-unavailable' };
  const entries = input.entries.filter(file => prior.bindings[file]?.length);
  // 未在基线中产出可核验用例的套件（例如缺少浏览器依赖）不参与归因。
  const observed = new Set([...prior.passed, ...prior.failed.filter(item => item.digest)].map(item => item.file));
  const files = input.files.filter(file => observed.has(file));
  const unavailable = input.files.filter(file => !observed.has(file));
  if (!entries.length && !prior.passed.length && !(input.dirty && files.length)) return { reason: 'no-passing-baseline' };
  const current = execute(root, input, false);
  // 原来通过的用例在前，避免同名旧错占用本轮应保留的通过次数。
  const results = report => [...report.passed, ...report.failed].filter(item => observed.has(item.file));
  const baseline = results(prior);
  const actual = current && results(current);
  const api = entries.filter(file => current?.bindings[file]);
  for (const file of api) {
    for (const name of prior.bindings[file]) {
      const item = { file, name, kind: 'export' };
      baseline.push(item);
      if (current.bindings[file].includes(name)) actual.push(item);
    }
  }
  if (current && !baseline.length) return { reason: 'unavailable-contract' };
  const contracts = { routes: input.links.filter(chain => chain.length > 2 && observed.has(chain[0])), documents: Object.keys(input.documents), api };
  if (current && prior.exceptions.length) {
    contracts.exceptions = compareExceptions(prior.exceptions, current.exceptions, observed);
  }
  if (unavailable.length) contracts.unavailable = unavailable;
  if (input.limited) contracts.limited = true;
  return { files, contracts, baseline, current: actual };
}

// 先消费原来通过的用例，再看旧错是否消失或原样重现。重复名称按位置和出现次数比较。
export function compareRepositoryChecks(record) {
  const source = 'git';
  if (record.reason) return { source, status: 'not-provided', reason: record.reason };
  const { files, baseline, current, contracts } = record;
  if (!current) return { source, status: 'invalid', files, total: baseline.length };
  const cases = new Map();
  function entry({ digest, ...test }) {
    const key = JSON.stringify(test);
    if (!cases.has(key)) cases.set(key, { test, passes: 0, errors: [], missing: 0 });
    return cases.get(key);
  }
  for (const item of current) {
    const row = entry(item);
    if ('digest' in item) row.errors.push(item.digest);
    else row.passes++;
  }
  let passed = 0, preexisting = 0, regressions = 0, existing, failure;
  for (const item of baseline) {
    const row = entry(item);
    const same = item.digest ? row.errors.indexOf(item.digest) : -1;
    if (same >= 0) {
      row.errors.splice(same, 1);
      preexisting++;
      existing ??= row.test;
    } else if (row.passes) {
      row.passes--;
      passed++;
    } else row.missing++;
  }
  // 同一用例失去一次通过且多一次失败只计一次。新出现的失败也必须阻断。
  for (const row of cases.values()) {
    const count = Math.max(row.missing, row.errors.length);
    if (count) failure ??= row.test;
    regressions += count;
  }
  const changes = contracts?.exceptions?.changed ?? [];
  failure ??= changes[0];
  regressions += changes.length;
  const status = regressions ? 'failed' : preexisting ? 'preexisting' : 'passed';
  return { source, files, contracts, total: passed + regressions, passed, preexisting, regressions, status,
    ...(existing ? { existing } : {}), ...(failure ? { failure } : {}) };
}
