import path from 'node:path';

const relative = file => path.relative(process.cwd(), file).split(path.sep).join('/');

// 只消费 node:test 原生事件。空脚本也会产生文件级 pass，必须有同一文件的测试汇总。
export default async function* report(events) {
  let success = false;
  const candidates = [], files = [], suites = new Set();
  for await (const { type, data } of events) {
    if (type === 'test:summary') {
      if (!data.file) success = data.success;
      else if (data.success && data.counts.passed > 0) suites.add(relative(data.file));
    }
    if (type === 'test:pass' && data.file && data.details.type === 'test'
      && data.skip === undefined && data.todo === undefined) {
      candidates.push({ name: data.name, file: relative(data.file) });
    }
    if (type === 'test:coverage') {
      for (const item of data.summary.files) {
        if (item.functions.length && !item.functions.some(fn => fn.count > 0)) continue;
        files.push({ path: relative(item.path), lines: item.lines.filter(row => row.count > 0).map(row => row.line) });
      }
    }
  }
  const passed = candidates.filter(item => suites.has(item.file));
  yield JSON.stringify({ kind: 'rex.test-run.v1', success, passed, files });
}
