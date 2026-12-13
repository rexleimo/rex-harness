import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { checkCoverage, documentationOnly, nativeTest } from '../capabilities/standards-spec-review/acceptance.mjs';
import { compareRepositoryChecks, runRepositoryChecks, useRepositoryChecks } from '../capabilities/standards-spec-review/repository-checks.mjs';
import { committedTestInput, registeredTests } from './review-git-input.mjs';
import { deliveryStart, resolveReviewInput, reviewExamples } from './review-snapshot.mjs';

import { executionReceiptRef, normalizeExecutionReceipt } from '../domain/execution-receipts.mjs';
import { atomicWriteJson, listWorkflows, observedAt, readJson, receiptFile, safeId, sha256, statePaths, text } from './state-files.mjs';

/** 执行显式命令并保存回执；被观察命令的退出码保留在 receipt.exitCode。 */
export function captureStandaloneExecutionReceipt({ rootDir = process.cwd(), executable, args = [], reviewActivationId, now = new Date() } = {}) {
  const paths = statePaths(rootDir);
  const command = text(executable);
  if (!command) throw new TypeError('execution receipt requires command executable');
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
    throw new TypeError('execution receipt command args must be an array of strings');
  }
  const subject = reviewActivationId ? receiptSubject(paths, reviewActivationId) : null;
  // 外层 node --test 的子进程标识会让内层测试运行器跳过执行并返回 0。
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const adapter = observeTests(subject?.snapshot.tests, command, args);
  const invocation = adapter || { executable: command, args };
  const result = spawnSync(invocation.executable, invocation.args, {
    cwd: paths.root, env, encoding: 'buffer', shell: false, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error) throw new Error(`execution receipt command could not start: ${result.error.message}`, { cause: result.error });
  if (!Number.isInteger(result.status)) throw new Error('execution receipt command did not produce an exit code');
  const independent = adapter && result.status === 0 ? runExamples(paths, subject.snapshot) : undefined;
  if (independent && subject.snapshot.paths.some(name => name.endsWith('.json'))) {
    const registrations = registeredTests(paths.root, subject.snapshot, deliveryStart(paths.root, subject.snapshot));
    if (registrations.length) independent.registrations = registrations;
  }
  const receipt = normalizeExecutionReceipt({
    ...(independent ? { independentSha256: exampleHash(subject.activationId, subject.snapshot, independent) } : {}),
    receiptId: randomUUID(),
    command: { ...invocation, cwd: paths.root },
    exitCode: result.status,
    stdoutSha256: sha256(result.stdout || Buffer.alloc(0)),
    stderrSha256: sha256(result.stderr || Buffer.alloc(0)),
    observedAt: observedAt(now),
  });
  atomicWriteJson(receiptFile(paths, receipt.receiptId), receipt);
  const ref = executionReceiptRef(receipt);
  if (subject) {
    atomicWriteJson(reviewBinding(paths, subject.activationId), {
      kind: 'rex.review-execution.v1', activationId: subject.activationId, inputRef: subject.snapshot.ref,
      independent, ref, digest: sha256(JSON.stringify(receipt)), ...(adapter ? { output: result.stdout.toString('utf8') } : {}),
    }, { mode: 0o600 });
  }
  return Object.freeze({ ref, receipt, ...(independent ? { independent: compareExamples(paths.root, subject.snapshot, independent) } : {}) });
}

/** 只解析当前 standalone 工作区实际捕获的回执。 */
export function resolveStandaloneExecutionReceipt({ rootDir = process.cwd(), ref } = {}) {
  const value = text(ref);
  if (!value.startsWith('receipt:')) return null;
  const receiptId = safeId(value.slice('receipt:'.length), 'receiptId');
  const target = receiptFile(statePaths(rootDir), receiptId);
  if (!fs.existsSync(target)) return null;
  const receipt = normalizeExecutionReceipt(readJson(target, 'rex.execution-receipt.v1'));
  if (receipt.receiptId !== receiptId) throw new Error(`execution receipt id does not match its file: ${receiptId}`);
  return receipt;
}

// 只有 CLI 在调用方本来的沙箱内执行命令。MCP 读取最近一次绑定本激活、快照和仓库的实际回执。
function reviewBinding(paths, activationId) {
  return path.join(paths.receipts, 'review-' + safeId(activationId, 'activationId') + '.json');
}

function receiptSubject(paths, activationId) {
  const command = listWorkflows(paths).find(row => row.status === 'active'
    && row.currentCommand?.activationId === activationId)?.currentCommand;
  if (!command?.review?.inputRef) throw new Error('No active review for this receipt');
  const snapshot = resolveReviewInput(paths.root, command.review.inputRef);
  if (!snapshot.deliveryBase) throw new Error('A delivery snapshot is required');
  return { activationId, snapshot };
}

// 仅对绑定本次审查的 Node 测试使用内置报告器。原命令和其他命令仍可获取普通回执。
const reporter = new URL('../capabilities/standards-spec-review/node-test-reporter.mjs', import.meta.url).href;
function observeTests(tests, command, args) {
  if (!tests) return null;
  const pinned = tests.command;
  if (pinned) return isDeepStrictEqual(pinned, [command, ...args]) ? { executable: command, args } : null;
  if (!nativeTest(command, args)) return null;
  return { executable: process.execPath,
    args: ['--test', '--experimental-test-coverage', '--test-reporter=' + reporter, ...args.slice(1)] };
}

// 仅在普通测试通过后启动受限子进程。显式样例优先，预期值留在 Rex 端。
const runner = fileURLToPath(new URL('../capabilities/standards-spec-review/example-runner.mjs', import.meta.url));
function runExamples(paths, snapshot) {
  if (useRepositoryChecks(snapshot)) {
    const start = deliveryStart(paths.root, snapshot);
    return runRepositoryChecks(paths.root, committedTestInput(paths.root, snapshot, start));
  }
  const examples = reviewExamples(paths.root, snapshot);
  if (!examples) return;
  const env = Object.fromEntries(['SystemRoot', 'WINDIR'].filter(k => process.env[k]).map(k => [k, process.env[k]]));
  const result = spawnSync(process.execPath, ['--permission', '--allow-fs-read=' + paths.root,
    '--allow-fs-read=' + runner, runner], {
    cwd: paths.root, windowsHide: true, env, encoding: 'utf8', killSignal: 'SIGKILL', timeout: 8000, maxBuffer: 1024 * 1024,
    input: JSON.stringify(examples.map(({ file, export: name, args }) => ({ file, export: name, args }))),
  });
  return { status: result.error?.code ?? result.status, output: result.stdout ?? '' };
}

function compareExamples(root, snapshot, independent) {
  if (useRepositoryChecks(snapshot)) return compareRepositoryChecks(independent);
  const examples = reviewExamples(root, snapshot);
  if (!examples) return;
  let actual;
  try { actual = JSON.parse(independent?.output); } catch { /* 输出缺失或不完整不能作为通过依据。 */ }
  const total = examples.length;
  if (independent?.status !== 0 || !Array.isArray(actual) || actual.length !== total) {
    return { status: 'invalid', total, exit: independent?.status };
  }
  let failure, passed = 0;
  for (const [index, example] of examples.entries()) {
    const { file, export: name, args, ...expected } = example;
    if (isDeepStrictEqual(expected, actual[index])) passed++;
    else if (!failure) {
      const detail = { index, file, export: name, args, ...expected, actual: actual[index]?.expected, thrown: actual[index]?.throws };
      failure = JSON.stringify(detail).length > 2048 ? { index, file, export: name } : detail;
    }
  }
  return { status: failure ? 'failed' : 'passed', passed, total, ...(failure ? { failure } : {}) };
}

function exampleHash(activationId, snapshot, independent) {
  return sha256(JSON.stringify([activationId, snapshot.ref, independent]));
}

function testProof(snapshot, output, receipt, validated, registrations) {
  if (typeof output !== 'string' || sha256(output) !== receipt.stdoutSha256) {
    throw new Error('Missing or altered test coverage. Use the review test command');
  }
  const { executable, args } = receipt.command;
  const expected = observeTests(snapshot.tests, executable, snapshot.tests?.command ? args : ['--test', ...args.slice(3)]);
  if (!expected || executable !== expected.executable || !isDeepStrictEqual(args, expected.args)) {
    throw new Error('Test receipt command mismatch');
  }
  let report;
  try { report = JSON.parse(output); }
  catch { throw new Error('Invalid test report'); }
  return checkCoverage(snapshot, report, validated, registrations);
}

export function verifiedExecution(paths, activationId, snapshot, input) {
  if (input.verificationMode !== undefined && !['execution', 'documentation'].includes(input.verificationMode)) {
    throw new Error('Invalid verification mode');
  }
  if (input.verificationMode === 'documentation') {
    if (snapshot.request?.examples || snapshot.requirements?.examples) throw new Error('Missing independent execution');
    if (snapshot.requirements || !documentationOnly(snapshot) || input.receiptRef) throw new Error('Only a documentation delta may omit the receipt');
    return { verificationMode: 'documentation' };
  }
  const file = reviewBinding(paths, activationId);
  if (!fs.existsSync(file)) {
    throw Object.assign(new Error('Missing review receipt. Required argvPrefix is in review.verification.'),
      { code: 'REX_MISSING_REVIEW_RECEIPT' });
  }
  const record = readJson(file, 'rex.review-execution.v1');
  const { ref, digest } = record;
  const receipt = resolveStandaloneExecutionReceipt({ rootDir: paths.root, ref });
  if (record.activationId !== activationId || record.inputRef !== snapshot.ref ||
    (input.receiptRef !== undefined && input.receiptRef !== ref) || !receipt ||
    fs.realpathSync.native(receipt.command.cwd) !== fs.realpathSync.native(paths.root)
    || receipt.exitCode !== 0 || sha256(JSON.stringify(receipt)) !== digest) {
    throw new Error('Review receipt is missing, failed, changed or does not match this activation and snapshot');
  }
  let independent;
  if (snapshot.request?.examples || snapshot.requirements?.examples || useRepositoryChecks(snapshot)) {
    if (!record.independent || receipt.independentSha256 !== exampleHash(activationId, snapshot, record.independent)) {
      throw new Error('Missing or altered independent execution');
    }
    independent = compareExamples(paths.root, snapshot, record.independent);
    if (!['passed', 'preexisting', 'not-provided'].includes(independent.status)) {
      throw Object.assign(new Error('Independent example failed'), {
        code: 'REX_EXAMPLE_FAILED', independent,
      });
    }
  }
  const coverage = testProof(snapshot, record.output, receipt, independent?.contracts?.validated, independent && record.independent.registrations);
  if (independent) coverage.independent = independent;
  return { verificationMode: 'execution', receiptRef: ref, receiptDigest: digest, coverage };
}
