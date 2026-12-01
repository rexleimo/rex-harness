import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

import { executionReceiptRef, normalizeExecutionReceipt } from '../domain/execution-receipts.mjs';
import { atomicWriteJson, observedAt, readJson, receiptFile, safeId, sha256, statePaths, text } from './state-files.mjs';

/** 执行显式命令并保存回执；被观察命令的退出码保留在 receipt.exitCode。 */
export function captureStandaloneExecutionReceipt({ rootDir = process.cwd(), executable, args = [], now = new Date() } = {}) {
  const paths = statePaths(rootDir);
  const command = text(executable);
  if (!command) throw new TypeError('execution receipt requires command executable');
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
    throw new TypeError('execution receipt command args must be an array of strings');
  }
  const result = spawnSync(command, args, { cwd: paths.root, encoding: 'buffer', shell: false });
  if (result.error) throw new Error(`execution receipt command could not start: ${result.error.message}`, { cause: result.error });
  if (!Number.isInteger(result.status)) throw new Error('execution receipt command did not produce an exit code');
  const receipt = normalizeExecutionReceipt({
    receiptId: randomUUID(),
    command: { executable: command, args, cwd: paths.root },
    exitCode: result.status,
    stdoutSha256: sha256(result.stdout || Buffer.alloc(0)),
    stderrSha256: sha256(result.stderr || Buffer.alloc(0)),
    observedAt: observedAt(now),
  });
  atomicWriteJson(receiptFile(paths, receipt.receiptId), receipt);
  return Object.freeze({ ref: executionReceiptRef(receipt), receipt });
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
