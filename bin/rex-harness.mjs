#!/usr/bin/env node

import { runDoctorArgs } from '../src/cli/doctor.mjs';
import { runApi } from '../src/cli/api.mjs';
import { runEvidence } from '../src/cli/evidence.mjs';
import { explainFacts } from '../src/cli/explain.mjs';
import { runInit } from '../src/cli/init.mjs';
import { runReceipt } from '../src/cli/receipt.mjs';
import { option, parseOptions, rootOption } from '../src/cli/options.mjs';
import { readReviewSnapshot } from '../src/standalone/review-snapshot.mjs';
import { runStandardsArgs } from '../src/cli/standards.mjs';
import { runStart } from '../src/cli/start.mjs';
import { runResume, runStatus } from '../src/cli/status.mjs';
import { runSettle } from '../src/cli/settle.mjs';
import { runVerify } from '../src/cli/verify.mjs';

// 可执行文件只负责解析和输出命令；选择策略保留在 composition root，
// 确保 CLI 与未来的 AIOS Adapter 共用完全相同的逻辑。
const [command = 'help', ...args] = process.argv.slice(2);

try {
  let result;
  if (command === 'api') {
    result = await runApi(args);
    process.exitCode = result.ok ? 0 : 1;
  } else if (command === 'doctor') {
    result = runDoctorArgs(args);
    process.exitCode = result.status === 'ready' ? 0 : 1;
  } else if (command === 'init') {
    result = runInit(args);
    process.exitCode = result.status === 'conflicts' ? 2 : 0;
  } else if (command === 'standards') {
    result = await runStandardsArgs(args);
    process.exitCode = result.exitCode ?? 0;
  } else if (command === 'explain') {
    result = explainFacts(args);
  } else if (command === 'start') {
    result = runStart(args);
  } else if (command === 'status') {
    result = runStatus(args);
  } else if (command === 'resume') {
    result = runResume(args);
  } else if (command === 'evidence') {
    result = runEvidence(args);
  } else if (command === 'receipt') {
    result = runReceipt(args);
  } else if (command === 'review-input') {
    const options = parseOptions(args);
    result = readReviewSnapshot({ rootDir: rootOption(options, process.cwd()), ref: option(options, 'ref', { required: true }) });
  } else if (command === 'verify') {
    // 独立 validator：exit 0 才允许结算；拒绝也是 typed JSON（stderr 不用）。
    result = runVerify(args);
    process.exitCode = result.status === 'accepted' ? 0 : 1;
  } else if (command === 'settle') {
    // 结算写路径：控制面专用；executor 只允许先过 verify。
    result = runSettle(args);
    process.exitCode = result.settlement?.decision === 'accepted' ? 0 : 1;
  } else {
    result = {
      usage: 'rex-harness <api|doctor|init|explain|start|status|evidence|receipt|verify|settle|resume|standards|review-input>',
    };
  }
  console.log(JSON.stringify(result, null, command === 'api' ? undefined : 2));
} catch (error) {
  console.error(JSON.stringify({
    schemaVersion: 1,
    kind: 'rex.cli-error.v1',
    error: error instanceof Error ? error.message : String(error),
  }, null, 2));
  process.exitCode = 1;
}
