import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { verifySnapshotVerdict } from '../domain/review-verdict.mjs';
import { verifiedExecution } from './execution-receipts.mjs';
import { documentationOnly, mappedCriteria } from '../capabilities/standards-spec-review/acceptance.mjs';
import { atomicWriteJson, readJson, safeId, sha256, listWorkflows, readByWorkflowId, readJournalRows, statePaths } from './state-files.mjs';
import {
  captureSessionBase, freezeExamples, readReviewSnapshot, readReviewVerdict, resolveReviewInput, sessionDelta,
} from './review-snapshot.mjs';

const capability = 'software.review.standards-spec';
const baseRef = base => base.ref || base.original.base;

// 重新读取落盘结果。不能只凭退出码、客户端返回的文字或孤立的 verdict 放行。
export function acceptedReview(paths, workflowId, current = true) {
  const row = readByWorkflowId(paths, workflowId);
  const last = row?.activationHistory?.at(-1);
  if (row?.workflowActivationId !== workflowId || row.status !== 'completed' || row.currentCommand
    || !last?.activationId || row.completedCapabilities?.at(-1) !== capability) {
    throw new Error('Rex review is not completed');
  }
  const activationId = last.activationId;
  const journal = readJournalRows(paths, workflowId).at(-1);
  if (journal?.kind !== 'rex.standalone-evidence.v1' || journal.workflowActivationId !== workflowId
    || journal.activationId !== activationId || journal.capabilityId !== capability || journal.stageId !== 'review') {
    throw new Error('Rex review journal missing or mismatched');
  }
  const ref = row.reviewVerdict?.diffRef;
  const snapshot = current ? resolveReviewInput(paths.root, ref) : readReviewSnapshot({ rootDir: paths.root, ref });
  const verdict = verifySnapshotVerdict({ activationId }, journal.evidence, snapshot,
    id => readReviewVerdict(paths.root, id));
  if (!snapshot.deliveryBase || !isDeepStrictEqual(verdict, row.reviewVerdict)) throw new Error('Rex verdict mismatch');
  return { workflowId, activationId, snapshot };
}

// 初始基线由托管进程保存，MCP 重连只按同一 run 读取，不能用重连时的工作区覆盖它。
function fromRef(paths, ref) {
  if (ref.startsWith('review-snapshot:')) {
    const { ref: digest, ...original } = readReviewSnapshot({ rootDir: paths.root, ref });
    if (original.deliveryBase) throw new Error('Expected a complete worktree baseline');
    return { original, ref: digest };
  }
  return { original: { base: ref, patch: '' } };
}

function runFile(paths, runId) {
  return path.join(paths.stateRoot, 'delivery-' + safeId(runId, 'runId') + '.json');
}

// 只按已经冻结的开发或测试设计基线关联，不挑选最近一条需求。
export function requirementsOwner(workflows, base) {
  const matches = workflows.filter(row => row.status === 'active' && row.deliveryBase?.requirements
    && [row.deliveryBase.ref || row.deliveryBase.base, row.deliveryBase.designBase].includes(baseRef(base)));
  if (matches.length > 1) throw new Error('Ambiguous requirements workflows for the current baseline');
  return matches[0];
}

export function observeDelivery(rootDir, input, { examples } = {}) {
  const paths = statePaths(rootDir);
  const runId = randomUUID();
  const base = captureSessionBase(rootDir);
  const requirements = requirementsOwner(listWorkflows(paths), base)?.deliveryBase.requirements;
  // 已经独立确定的契约优先。普通任务仅在宿主内存保留原文，MCP 重连只读摘要。
  const text = typeof input === 'string' ? input.trim() : '';
  const request = text && !requirements && !base.original.documents.some(doc => doc.role === 'acceptance')
    ? { digest: sha256(text), length: text.length } : undefined;
  const target = runFile(paths, runId);
  if (fs.existsSync(paths.stateRoot) && !fs.lstatSync(paths.stateRoot).isDirectory()) throw new Error('Invalid delivery state');
  if (examples !== undefined) {
    if (!request) throw new Error('Independent host examples require a direct request');
    request.examples = freezeExamples(rootDir, examples);
  }
  // 只读会话不留下完整的工作区快照。发生审查时才将基线移入内容寻址的快照库。
  atomicWriteJson(target, { kind: 'rex.delivery-run.v1', runId, root: paths.root, base, requirements, request }, { mode: 0o600 });
  const observer = observeRun(paths, runId, base, requirements, request, text);
  return { runId, verify: observer.verify, close: () => fs.rmSync(target, { force: true }) };
}

export function resumeDelivery(paths, runId) {
  let initial, requirements, request;
  if (runId) {
    const saved = readJson(runFile(paths, runId), 'rex.delivery-run.v1');
    if (saved.runId !== runId || saved.root !== paths.root) throw new Error('Invalid delivery run');
    initial = saved.base;
    requirements = saved.requirements;
    request = saved.request;
    if (!initial?.original?.base || (initial.ref && initial.ref !== 'review-snapshot:' + sha256(JSON.stringify(initial.original)))) {
      throw new Error('Invalid delivery baseline');
    }
  } else {
    initial = captureSessionBase(paths.root);
  }
  const observer = observeRun(paths, runId || randomUUID(), initial, requirements, request);
  const history = listWorkflows(paths);
  const own = history.filter(row => row.workItemKey?.startsWith(observer.prefix));
  // 即使原审查已退回，重连后也只能沿用首次冻结的条件和原文分段。
  const originalRequest = request && firstRequest(paths, own);
  const steps = observer.steps(history);
  const active = own.filter(row => row.status === 'active');
  if (active.length > 1) throw new Error('Conflicting active reviews for this delivery');
  const last = steps.at(-1);
  const previous = own.filter(row => row.status === 'blocked').sort((a, b) => a.updatedAt.localeCompare(b.updatedAt)).at(-1);
  return { observer, history, originalRequest, sequence: steps.length, base: last ? fromRef(paths, last.note.afterBase) : initial,
    pending: active[0] && { workflow: active[0], command: active[0].currentCommand },
    previous: previous && (!last || previous.updatedAt > last.recordedAt) ? previous.workflowActivationId : null };
}

function firstRequest(paths, own) {
  for (const row of own.sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    const ref = row.request.observations[0].evidenceRefs[0];
    const snapshot = readReviewSnapshot({ rootDir: paths.root, ref });
    if (snapshot.request) return snapshot;
  }
}

// 宿主按原始输入独立复核每项范围。单独修改临时文件、快照或 MCP 返回值均不能放行。
function verifyRequest(request, text, { snapshot, note }) {
  if (request?.examples && request.examples !== snapshot.request?.examples) throw new Error('Missing independent examples');
  if (!request || documentationOnly(snapshot)) return;
  const { digest, parts } = (snapshot.requirements ? note.request : snapshot.request) ?? {};
  if (digest !== request.digest || !Array.isArray(parts) || !parts.length
    || !snapshot.tests || parts.length !== mappedCriteria(snapshot.tests.acceptance).length) {
    throw new Error('Missing request coverage');
  }
  let offset = 0;
  for (const part of parts) {
    const end = offset + part.length;
    if (!Number.isSafeInteger(part.length) || end <= offset || end > request.length
      || (text && (sha256(text.slice(offset, end)) !== part.digest || !text.slice(offset, end).trim()))) {
      throw new Error('Request coverage mismatch');
    }
    offset = end;
  }
  if (offset !== request.length) throw new Error('Incomplete request coverage');
}

function observeRun(paths, runId, base, requirements, request, text) {
  const prefix = 'delivery-' + runId + '-';
  const runRef = 'delivery-run:' + runId;
  function steps(workflows = listWorkflows(paths)) {
    const rows = workflows.filter(row => row.status === 'completed' && (row.workItemKey?.startsWith(prefix)
      || (row.deliveryBase?.requirements && row.reviewVerdict?.evidenceRefs.includes(runRef))));
    const accepted = rows.map(row => {
      const step = acceptedReview(paths, row.workflowActivationId, false);
      const name = 'assessment-' + step.activationId + '.json';
      const file = path.join(paths.stateRoot, name);
      const refs = row.reviewVerdict.evidenceRefs;
      if (!fs.lstatSync(file).isFile() || !refs.includes('artifact:.rex-harness/' + name)) {
        throw new Error('Missing Rex assessment');
      }
      const note = JSON.parse(fs.readFileSync(file, 'utf8'));
      const proof = verifiedExecution(paths, step.activationId, step.snapshot, note);
      if (note.inputRef !== step.snapshot.ref || note.activationId !== step.activationId
        || !refs.includes('sha256:' + sha256(JSON.stringify(note)))
        || !isDeepStrictEqual(proof.coverage, note.coverage)
        || (proof.receiptRef && (!refs.includes(proof.receiptRef) || proof.receiptDigest !== note.receiptDigest))
        || ![note.verification, note.standards, note.spec, note.afterBase].every(x => typeof x === 'string' && x.trim())) {
        throw new Error('Rex assessment mismatch');
      }
      return { ...step, note, recordedAt: row.updatedAt, designBase: row.deliveryBase?.designBase };
    }).sort((a, b) => a.note.sequence - b.note.sequence);
    let expected = baseRef(base);
    const first = request && accepted.length && firstRequest(paths, workflows.filter(row => row.workItemKey?.startsWith(prefix)));
    for (const [index, step] of accepted.entries()) {
      verifyRequest(request, text, step);
      const binding = step.snapshot.request ?? step.note.request;
      if (first && binding && (!isDeepStrictEqual(first.request, binding)
        || first.tests.acceptance.length !== step.snapshot.tests.acceptance.length
        || first.tests.acceptance.some((item, i) => item.criterion !== step.snapshot.tests.acceptance[i]?.criterion))) {
        throw new Error('Changed request mapping');
      }
      if (index === 0 && requirements && !isDeepStrictEqual(requirements, step.snapshot.requirements)) {
        throw new Error('Rex delivery does not match the accepted requirements');
      }
      if (step.note.sequence !== index || (step.snapshot.deliveryBase !== expected && step.designBase !== expected)) {
        throw new Error('Rex delivery chain mismatch');
      }
      expected = step.note.afterBase;
    }
    return accepted;
  }

  function verify() {
    const accepted = steps();
    if (!accepted.length) {
      if (!sessionDelta(paths.root, base, false)) return { status: 'unchanged' };
      throw new Error('No completed Rex review for this run');
    }
    const { workflowId, snapshot } = accepted.at(-1);
    resolveReviewInput(paths.root, snapshot.ref);
    return { status: 'completed', workflowId, inputRef: snapshot.ref, reviews: accepted.length };
  }
  return { prefix, runRef, requirements, request, steps, verify };
}
