import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

// 子进程只收到输入，在独立模块实例中调用公开导出。判定和预期值留在父进程。
const calls = JSON.parse(readFileSync(0, 'utf8'));
const output = [];
const modules = new Map();
for (const call of calls) {
  if (!modules.has(call.file)) modules.set(call.file, await import(pathToFileURL(path.resolve(call.file))));
  const mod = modules.get(call.file);
  if (!Object.hasOwn(mod, call.export) || typeof mod[call.export] !== 'function') throw new Error('Missing export');
  const args = call.args;
  let value;
  try {
    value = await Reflect.apply(mod[call.export], undefined, args);
  } catch (error) {
    output.push({ throws: error instanceof Error ? error.constructor.name : null });
    continue;
  }
  const record = { expected: value };
  if (!isDeepStrictEqual(record, JSON.parse(JSON.stringify(record)))) throw new Error('Non-JSON result');
  output.push(record);
}
process.stdout.write(JSON.stringify(output));
