import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { CAPABILITY } from '../domain/capability-ids.mjs';
import { closeUnacceptedReview } from '../workflows/software-workflow-runtime.mjs';
import { acceptedReview, requirementsOwner, resumeDelivery } from './delivery-acceptance.mjs';
import { documentationOnly, testContract } from '../capabilities/standards-spec-review/acceptance.mjs';
import { verifiedExecution } from './execution-receipts.mjs';
import { appendJournal, atomicWriteJson, listWorkflows, sha256, statePaths, writeWorkflow } from './state-files.mjs';
import { bindRequestParts, captureSessionBase, readReviewSnapshot, resolveReviewInput, sessionDelta } from './review-snapshot.mjs';
import { startStandaloneWorkflow, submitStandaloneEvidence } from './store.mjs';

// MCP 连接不持有唯一的任务状态，不向客户端暴露执行令牌。
export function openSessionReview(rootDir, runId) {
  const paths = statePaths(rootDir);
  const restored = resumeDelivery(paths, runId);
  const { observer } = restored;
  let { base, sequence, pending, previous, originalRequest } = restored;
  const prior = new Set(restored.history.filter(row => row.status === 'completed').map(row => row.workflowActivationId));

  // 只接续同一开发基线上的原 Command。禁止按时间或目标文本挑选需求，也不另开宽松的审查。
  function plannedDelivery(persist, acceptance, receiptRef, requestParts) {
    const workflow = requirementsOwner(listWorkflows(paths), base);
    if (!sequence && observer.requirements && !isDeepStrictEqual(observer.requirements, workflow?.deliveryBase.requirements)) {
      throw new Error('The original requirements workflow is no longer active');
    }
    if (!workflow) return null;
    const { currentCommand: command, workflowActivationId: workflowId } = workflow;
    if (!command || !isDeepStrictEqual(command.requirements, workflow.deliveryBase.requirements)) {
      throw new Error('Invalid requirements command');
    }
    if (persist && command.capabilityId === CAPABILITY.IMPLEMENTATION_EXECUTE) {
      const delta = sessionDelta(rootDir, base, true);
      if (!delta) return { status: 'unchanged' };
      const fixed = workflow.deliveryBase.tests?.acceptance;
      if (fixed && acceptance !== undefined && !isDeepStrictEqual(fixed, acceptance)) {
        throw new Error('Cannot replace tests accepted during requirements');
      }
      acceptance ??= fixed;
      const criteria = command.requirements.acceptanceCriteria;
      const project = delta.documents.some(doc => doc.role === 'acceptance');
      const complete = project || Array.isArray(acceptance)
        && criteria.every(value => acceptance.some(item => item?.criterion === value));
      const tests = testContract({ ...delta, requirements: command.requirements },
        complete ? acceptance : criteria.map(criterion => ({ criterion, testName: criterion, testFile: 'requirements.test.mjs' })));
      if (!complete || !receiptRef) {
        return { status: 'acceptance-required', action: 'review', requirements: command.requirements,
          required: ['acceptance', 'receiptRef'], acceptance: tests.acceptance, command: tests.command };
      }
      const result = submitStandaloneEvidence({
        rootDir, activationId: command.activationId, commandToken: command.executionToken,
        implementationAcceptance: tests.acceptance,
        evidence: [{ kind: 'implementation-diff-recorded', refs: ['diff:' + delta.ref] },
          { kind: 'focused-tests-pass', refs: [receiptRef] }],
      });
      if (!result.command?.review) throw new Error('Rex did not select the requirements review');
      return plannedDelivery(true, undefined, undefined, requestParts);
    }
    if (!persist || !command.review) {
      return { status: 'active', workflowId, activationId: command.activationId, provider: command.provider.id,
        stageId: command.stageId, expectedEvidence: command.expectedEvidence, requirements: command.requirements };
    }
    const snapshot = resolveReviewInput(rootDir, command.review.inputRef);
    if (acceptance !== undefined && !isDeepStrictEqual(snapshot.tests.acceptance, acceptance)) {
      throw new Error('Cannot replace requirements acceptance during review');
    }
    // 在本次运行中才进入需求阶段时，已确认的条件仍要覆盖本次原始输入。
    const binding = observer.request && bindRequestParts(observer.request, snapshot.tests.acceptance, requestParts, originalRequest);
    if (binding?.status) return { ...binding, acceptance: snapshot.tests.acceptance };
    pending = { workflow, command, binding };
    projected = undefined;
    return { status: 'review', provider: command.provider.id, activationId: command.activationId, snapshot };
  }

  function existingDelivery(snapshot) {
    const existing = listWorkflows(paths).find(row =>
      row.deliveryBase && (row.deliveryBase.ref || row.deliveryBase.base) === snapshot.deliveryBase
      && (row.currentCommand || (!prior.has(row.workflowActivationId) && row.reviewVerdict?.diffRef === snapshot.ref)));
    if (existing?.currentCommand) return { status: 'active', workflowId: existing.workflowActivationId };
    if (existing?.status === 'completed' && existing.reviewVerdict.verdict === 'pass') {
      acceptedReview(paths, existing.workflowActivationId);
      return { status: 'completed', workflowId: existing.workflowActivationId };
    }
    return null;
  }

  function retire(reason, findings) {
    const { workflow, command } = pending;
    const now = new Date();
    const closed = closeUnacceptedReview(workflow, reason, now);
    writeWorkflow(paths, closed, { expectedStatus: 'active', expectedCommandToken: command.executionToken });
    previous = workflow.workflowActivationId;
    appendJournal(paths, previous, {
      kind: 'rex.review-returned.v1', workflowActivationId: previous, activationId: command.activationId,
      inputRef: command.review.inputRef, reason, findings, recordedAt: now.toISOString(),
    });
    pending = undefined;
    return { status: reason, workflowId: previous };
  }

  let projected;
  function inspect(persist, acceptance, receiptRef, requestParts) {
    const planned = plannedDelivery(persist, acceptance, receiptRef, requestParts);
    if (planned) return planned;
    const previousInput = persist && pending && readReviewSnapshot({ rootDir, ref: pending.command.review.inputRef });
    const candidate = persist ? { acceptance, previousInput, originalRequest, request: observer.request, requestParts } : undefined;
    const snapshot = sessionDelta(rootDir, base, persist, candidate);
    if (snapshot?.status) return snapshot;
    if (!snapshot) {
      if (pending) retire('withdrawn');
      if (sequence && observer.steps().length !== sequence) throw new Error('Missing accepted delivery');
      return { status: 'unchanged' };
    }
    if (sequence && observer.steps().at(-1)?.snapshot.requirements) {
      throw new Error('Additional edits after requirements acceptance require a new workflow');
    }
    const current = existingDelivery(snapshot);
    if (current) return current;
    if (!persist) return { status: 'pending' };
    if (previousInput && previousInput.ref !== snapshot.ref) retire('superseded');
    if (observer.request?.examples && documentationOnly(snapshot)) throw new Error('Independent examples require a code delivery');
    if (!snapshot.tests && !documentationOnly(snapshot)) {
      return { status: 'acceptance-required', action: 'review', required: ['acceptance'],
        acceptance: [{ criterion: 'string', testFile: 'relative path', testName: 'node:test name' }] };
    }
    projected = candidate.original ? { ref: candidate.ref, original: candidate.original } : undefined;
    if (!pending) {
      const result = startStandaloneWorkflow({
        rootDir, workItemKey: observer.prefix + randomUUID(),
        request: { explicitIntent: 'review', message: 'Review session changes',
          observations: [{ kind: 'change.diff-ready', evidenceRefs: [snapshot.ref] }] },
      });
      if (result.command?.review?.inputRef !== snapshot.ref) throw new Error('Rex did not select a bound review');
      pending = result;
      if (snapshot.request) originalRequest ??= snapshot;
      if (previous) appendJournal(paths, result.workflow.workflowActivationId, {
        kind: 'rex.review-retry.v1', previousWorkflowId: previous, inputRef: snapshot.ref,
        activationId: result.command.activationId, recordedAt: new Date().toISOString(),
      });
    }
    return { status: 'review', provider: pending.command.provider.id,
      activationId: pending.command.activationId, snapshot, documentationOnly: documentationOnly(snapshot) };
  }

  function submit(input) {
    const command = pending?.command;
    if (!command || input.activationId !== command.activationId || input.inputRef !== command.review.inputRef) {
      throw new Error('Use the current activationId and inputRef from review');
    }
    const { activationId, review: { inputRef, verdictRef } } = command;
    const snapshot = readReviewSnapshot({ rootDir, ref: inputRef });
    if (!snapshot.requirements && (plannedDelivery(false) || existingDelivery(snapshot))) throw new Error('Use the existing delivery Command');
    const { standards, spec, verification, verdict } = input;
    for (const detail of [standards, spec, verification]) {
      if (typeof detail !== 'string' || !detail.trim() || detail.length > 4096) {
        throw new TypeError('Return standards, spec and verification evidence (1–4096 characters each)');
      }
    }
    if (verdict === 'changes-requested') {
      if (snapshot.requirements) throw new Error('Requirements review needs changes in the original workflow');
      return retire(verdict, { standards, spec, verification });
    }
    if (verdict !== 'pass') throw new Error('Invalid review verdict');
    const proof = verifiedExecution(paths, activationId, snapshot, input);
    // 提交时仍由原 Command 对当前增量做完整复核，拒绝后不推进基线。
    const nextBase = projected?.original ? projected : captureSessionBase(rootDir, true);
    const notes = 'assessment-' + activationId + '.json';
    const source = snapshot.documents.find(doc => doc.role === 'spec');
    const note = { activationId, inputRef, standards, spec, verification, ...proof, sequence,
      ...(pending.binding ? { request: pending.binding } : {}),
      afterBase: nextBase.ref || nextBase.original.base, ...(previous ? { previousWorkflowId: previous } : {}) };
    atomicWriteJson(path.join(paths.stateRoot, notes), note, { mode: 0o600 });
    const evidenceRefs = [inputRef, 'activation:' + activationId, 'artifact:.rex-harness/' + notes,
      ...(snapshot.requirements ? [observer.runRef, snapshot.requirements.decisionRef] : []),
      'sha256:' + sha256(JSON.stringify(note)), ...(proof.receiptRef ? [proof.receiptRef] : [])];
    atomicWriteJson(path.join(paths.root, verdictRef.slice('artifact:'.length)), {
      schemaVersion: 1, kind: 'rex.standards-spec-review.v1', status: 'complete', verdict,
      diffRef: inputRef, fixedPoint: snapshot.base,
      specStatus: source ? 'available' : 'missing', specSource: source?.path ?? null,
      standardsFindings: [], specFindings: [], evidenceRefs,
    }, { mode: 0o600 });
    const result = submitStandaloneEvidence({
      rootDir, activationId, commandToken: command.executionToken,
      evidence: command.expectedEvidence.map(kind => ({ kind, refs: [inputRef, verdictRef] })),
    });
    if (result.workflow.status !== 'completed' || result.workflow.reviewVerdict?.diffRef !== inputRef) {
      throw new Error('Rex did not accept the review');
    }
    acceptedReview(paths, result.workflow.workflowActivationId, false);
    sequence += 1;
    base = nextBase;
    pending = undefined;
    previous = null;
    return { status: 'completed', workflowId: result.workflow.workflowActivationId, inputRef, verdictRef,
      independent: proof.coverage?.independent ?? { status: 'not-provided' } };
  }
  return { check: () => inspect(false),
    review: (acceptance, receiptRef, requestParts) => inspect(true, acceptance, receiptRef, requestParts), submit };
}
