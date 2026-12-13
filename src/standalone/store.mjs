import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

import { validateCommandEvidence } from '../application/validate-command-evidence.mjs';
import { deliveryReview, resolveReviewInput, readReviewVerdict } from './review-snapshot.mjs';
import { TURN_SETTLEMENT_KIND, deriveEffectRef, isMaterialTurnResult, normalizeTurnResult } from '../domain/turn-contract.mjs';
import { advanceSoftwareWorkflow, reconcileSoftwareWorkflow, startSoftwareWorkflow } from '../workflows/software-workflow-runtime.mjs';
import { resolveStandaloneExecutionReceipt, verifiedExecution } from './execution-receipts.mjs';
import { authorizeStandaloneCommand } from './command-authorization.mjs';
import {
  appendEvidence, appendJournal, listWorkflows, observedAt, readByWorkItem, readByWorkflowId,
  sealCurrentCommand, settlementFile, sha256, statePaths, text, writeWorkflow,
} from './state-files.mjs';

export { captureStandaloneExecutionReceipt, resolveStandaloneExecutionReceipt } from './execution-receipts.mjs';

// 预检、提交和结算必须从同一个工作区解析同一组证据。
export function standaloneEvidenceResolvers(rootDir) {
  return {
    resolveReceipt: (ref) => resolveStandaloneExecutionReceipt({ rootDir, ref }),
    delivery: deliveryReview(rootDir),
    resolveReviewVerdict: (activationId) => readReviewVerdict(rootDir, activationId),
    resolveReviewSnapshot: (ref) => resolveReviewInput(rootDir, ref),
    verifyReviewExecution: (id, snapshot) => verifiedExecution(statePaths(rootDir), id, snapshot, {}),
  };
}

export function presentStandaloneWorkflow(workflow, {
  stateRoot, outcome = 'status', blockedReason = undefined, missingEvidence = [],
} = {}) {
  const blocked = blockedReason === undefined ? {} : { blockedReason };
  return Object.freeze({
    schemaVersion: 1,
    kind: 'rex.standalone.workflow-result.v1',
    outcome,
    ...blocked,
    stateRoot,
    workflow,
    command: workflow.currentCommand,
    missingEvidence: Object.freeze([...missingEvidence]),
    instructions: Object.freeze(workflow.currentCommand ? [
      '只执行 command 指定的当前 Provider 和 objective，不要自行选择下一步。',
      '完成后使用当前 executionToken 提交 expectedEvidence 中的真实证据引用。',
      '证据被接受后重新读取返回的新 command；旧 token 会立即失效。',
    ] : [
      '工作流已经完成；无需再执行 Provider。',
    ]),
  });
}

export function startStandaloneWorkflow({
  rootDir = process.cwd(), workItemKey, request, decision = null, evaluation = null, createActivationId,
  profile = 'default', workflowActivationId = randomUUID(), now = new Date(),
} = {}) {
  const paths = statePaths(rootDir);
  const existing = readByWorkItem(paths, workItemKey);
  if (existing && !['completed', 'blocked'].includes(existing.status)) {
    throw new Error(`rex standalone work item already exists: ${workItemKey}; use resume`);
  }
  const workflow = sealCurrentCommand(startSoftwareWorkflow({
    workflowActivationId, workItemKey, request, decision, evaluation, createActivationId, profile, now,
    ...standaloneEvidenceResolvers(paths.root),
  }));
  writeWorkflow(paths, workflow);
  return presentStandaloneWorkflow(workflow, { stateRoot: paths.stateRoot, outcome: 'started' });
}

export function persistStandaloneWorkflow({ rootDir = process.cwd(), workflow } = {}) {
  if (workflow?.kind !== 'rex.software-workflow-activation.v1') {
    throw new TypeError('persistStandaloneWorkflow requires a rex software workflow');
  }
  writeWorkflow(statePaths(rootDir), workflow);
  return workflow;
}

export function findStandaloneWorkflow({ rootDir = process.cwd(), workItemKey = '', workflowActivationId = '', activationId = '' } = {}) {
  const paths = statePaths(rootDir);
  if (text(workItemKey) || text(workflowActivationId)) {
    try {
      return readStandaloneWorkflow({ rootDir, workItemKey, workflowActivationId });
    } catch (error) {
      if (!text(activationId)) throw error;
    }
  }
  const wanted = text(activationId);
  if (!wanted) throw new Error('rex standalone lookup requires workItemKey, workflowActivationId, or activationId');
  const workflow = listWorkflows(paths).find((candidate) => (
    candidate.currentActivation?.activationId === wanted
    || candidate.activationHistory?.some((activation) => activation.activationId === wanted)
  ));
  if (!workflow) throw new Error(`rex standalone activation not found: ${wanted}`);
  return presentStandaloneWorkflow(workflow, { stateRoot: paths.stateRoot });
}

export function readStandaloneWorkflow({ rootDir = process.cwd(), workItemKey = '', workflowActivationId = '' } = {}) {
  const paths = statePaths(rootDir);
  const workflow = workflowActivationId ? readByWorkflowId(paths, workflowActivationId) : readByWorkItem(paths, workItemKey);
  if (!workflow) {
    const target = workflowActivationId || workItemKey || '(missing selector)';
    throw new Error(`rex standalone workflow not found: ${target}`);
  }
  return presentStandaloneWorkflow(workflow, { stateRoot: paths.stateRoot });
}

/** 显式恢复必须持有当前 token；无适用修复时不写状态、不旋转 token、不追加日志。 */
export function reconcileStandaloneWorkflow({
  rootDir = process.cwd(), workItemKey = '', workflowActivationId = '', commandToken, now = new Date(),
} = {}) {
  const paths = statePaths(rootDir);
  const { workflow } = readStandaloneWorkflow({ rootDir: paths.root, workItemKey, workflowActivationId });
  if (text(workItemKey) && workflow.workItemKey !== text(workItemKey)) throw new Error('rex standalone reconciliation selector mismatch');
  if (text(workflowActivationId) && workflow.workflowActivationId !== text(workflowActivationId)) throw new Error('rex standalone reconciliation selector mismatch');
  const command = workflow.currentCommand;
  const authorization = authorizeStandaloneCommand(paths, workflow, commandToken);
  if (!authorization.authorized) throw new Error(authorization.message);
  const result = reconcileSoftwareWorkflow(workflow, {
    now,
    ...standaloneEvidenceResolvers(paths.root),
  });
  if (result.outcome === 'unchanged') {
    return Object.freeze({ ...presentStandaloneWorkflow(workflow, { stateRoot: paths.stateRoot, outcome: 'unchanged' }), reconciliation: null });
  }
  // 中文注释：旧 Activation 曾收过证据的事实，也不能靠回滚 JSON 抹掉。
  const journal = authorization.journal;
  if (journal.some((row) => row.kind === 'rex.standalone-evidence.v1' && row.activationId === command.activationId)) {
    throw new Error('rex standalone reconciliation requires an ordinary RED without journaled evidence');
  }
  const sealed = sealCurrentCommand(result.workflow);
  writeWorkflow(paths, sealed, { expectedStatus: workflow.status, expectedCommandToken: commandToken });
  appendJournal(paths, workflow.workflowActivationId, {
    schemaVersion: 1,
    kind: 'rex.standalone-workflow-reconciliation.v1',
    workflowActivationId: workflow.workflowActivationId,
    ...result.reconciliation,
    nextActivationId: sealed.currentActivation?.activationId || null,
    nextCapabilityId: sealed.currentActivation?.capabilityId || null,
    commandTokenFingerprint: sha256(commandToken),
    recordedAt: observedAt(now),
  });
  return Object.freeze({ ...presentStandaloneWorkflow(sealed, { stateRoot: paths.stateRoot, outcome: 'reconciled' }), reconciliation: result.reconciliation });
}

export function submitStandaloneEvidence({
  rootDir = process.cwd(), activationId, commandToken, evidence = [], testabilityDecision, requirementsDecision, now = new Date(),
  implementationAcceptance,
} = {}) {
  const paths = statePaths(rootDir);
  const workflow = listWorkflows(paths).find((candidate) => candidate.currentActivation?.activationId === text(activationId));
  if (!workflow) throw new Error(`rex standalone activation not found: ${activationId}`);
  const command = workflow.currentCommand;
  const authorization = authorizeStandaloneCommand(paths, workflow, commandToken);
  if (!authorization.authorized) throw new Error(authorization.message);
  const resolvers = standaloneEvidenceResolvers(paths.root);
  // 相同提交的契约检查与状态推进只解析一次。不同提交绝不共享工作区读数。
  const resolve = resolvers.resolveReviewSnapshot;
  const snapshots = new Map();
  resolvers.resolveReviewSnapshot = ref => {
    if (!snapshots.has(ref)) snapshots.set(ref, resolve(ref));
    return snapshots.get(ref);
  };
  const normalizedEvidence = validateCommandEvidence(command, evidence, resolvers);
  const advanced = advanceSoftwareWorkflow(workflow, normalizedEvidence, {
    now, testabilityDecision, requirementsDecision, implementationAcceptance, ...resolvers,
  });
  // 中文注释：显式拒绝保留 Command，接受才旋转 token。
  const sealedWorkflow = advanced.blockedReason === undefined ? sealCurrentCommand(advanced.workflow) : advanced.workflow;
  writeWorkflow(paths, sealedWorkflow, { expectedStatus: workflow.status, expectedCommandToken: commandToken });
  appendEvidence(paths, workflow, command, normalizedEvidence, now);
  return presentStandaloneWorkflow(sealedWorkflow, {
    stateRoot: paths.stateRoot, outcome: advanced.outcome, blockedReason: advanced.blockedReason, missingEvidence: advanced.missingEvidence,
  });
}

// Turn settlement gate：VALIDATION → DURABLE_WRITEBACK → 幂等记账。
function readSettlementRows(paths, workflowActivationId) {
  const target = settlementFile(paths, workflowActivationId);
  if (!fs.existsSync(target)) return [];
  return fs.readFileSync(target, 'utf8').split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
}

function appendSettlementRow(paths, row) {
  fs.mkdirSync(paths.settlements, { recursive: true });
  fs.appendFileSync(settlementFile(paths, row.turnKey.workflowActivationId), `${JSON.stringify(row)}\n`, 'utf8');
}

function settlementRejection(paths, envelope, reason, now) {
  const row = {
    schemaVersion: 1,
    kind: TURN_SETTLEMENT_KIND,
    turnKey: envelope.turnKey,
    effectRef: envelope.effectRef,
    outcome: envelope.outcome,
    decision: 'rejected',
    reason,
    bypass: envelope.bypass,
    commandTokenFingerprint: sha256(envelope.commandToken),
    settledAt: now.toISOString(),
  };
  appendSettlementRow(paths, row);
  return row;
}

/** envelope → 绑定 → 幂等 → bypass 封印 → 证据 → CAS 写回 → 记账。 */
export function settleStandaloneTurn({ rootDir = process.cwd(), turnResult, now = new Date() } = {}) {
  const envelope = normalizeTurnResult(turnResult);
  const paths = statePaths(rootDir);
  const workflow = readByWorkflowId(paths, envelope.turnKey.workflowActivationId);
  // 中文注释：先自洽，再幂等，再授权；篡改和重放不能互相遮蔽。
  const selfConsistent = deriveEffectRef({ executionToken: envelope.commandToken, turnResult: envelope });
  if (selfConsistent !== envelope.effectRef) {
    const row = settlementRejection(paths, envelope, 'effect_ref_mismatch', now);
    return settlementResult(workflow, paths, row, {});
  }
  const accepted = readSettlementRows(paths, envelope.turnKey.workflowActivationId).find((candidate) => (
    candidate.kind === TURN_SETTLEMENT_KIND && candidate.decision === 'accepted' && candidate.effectRef === envelope.effectRef
  ));
  if (accepted) return settlementResult(workflow, paths, accepted, { duplicate: true });
  const command = workflow.currentCommand;
  const authorization = authorizeStandaloneCommand(paths, workflow, envelope.commandToken);
  if (!authorization.authorized) {
    const row = settlementRejection(paths, envelope, authorization.reason, now);
    return settlementResult(workflow, paths, row, {});
  }
  // 中文注释：已被 material 结算消耗的 token 再次成为当前 token，意味着状态回滚。
  const currentFingerprint = sha256(command.executionToken);
  const rolledBack = readSettlementRows(paths, envelope.turnKey.workflowActivationId).find((row) => (
    row.kind === TURN_SETTLEMENT_KIND && row.decision === 'accepted' && isMaterialTurnResult(row)
    && row.commandTokenFingerprint === currentFingerprint
  ));
  if (rolledBack) {
    const row = settlementRejection(paths, envelope, 'state_rollback_detected', now);
    return settlementResult(workflow, paths, row, {});
  }
  if (envelope.bypass && isMaterialTurnResult(envelope)) {
    const row = settlementRejection(paths, envelope, 'bypass_turn_material_outcome_forbidden', now);
    return settlementResult(workflow, paths, row, {});
  }
  // 中文注释：无进展声明只记账，不推进、不旋转 token。
  if (!isMaterialTurnResult(envelope)) {
    const row = {
      schemaVersion: 1,
      kind: TURN_SETTLEMENT_KIND,
      turnKey: envelope.turnKey,
      effectRef: envelope.effectRef,
      outcome: envelope.outcome,
      decision: 'accepted',
      bypass: envelope.bypass,
      commandTokenFingerprint: sha256(envelope.commandToken),
      settledAt: now.toISOString(),
    };
    appendSettlementRow(paths, row);
    return settlementResult(workflow, paths, row, {});
  }
  const resolvers = standaloneEvidenceResolvers(paths.root);
  let normalizedEvidence;
  try {
    normalizedEvidence = validateCommandEvidence(command, envelope.evidence, resolvers);
  } catch (error) {
    const row = settlementRejection(paths, envelope, `evidence_invalid: ${error.message}`, now);
    return settlementResult(workflow, paths, row, {});
  }
  const advanced = advanceSoftwareWorkflow(workflow, normalizedEvidence, { now, ...resolvers });
  if (advanced.blockedReason !== undefined) {
    const row = settlementRejection(paths, envelope, `advance_blocked: ${advanced.blockedReason}`, now);
    return settlementResult(workflow, paths, row, { blockedReason: advanced.blockedReason, missingEvidence: advanced.missingEvidence });
  }
  const sealedWorkflow = sealCurrentCommand(advanced.workflow);
  writeWorkflow(paths, sealedWorkflow, { expectedStatus: workflow.status });
  const row = {
    schemaVersion: 1,
    kind: TURN_SETTLEMENT_KIND,
    turnKey: envelope.turnKey,
    effectRef: envelope.effectRef,
    outcome: envelope.outcome,
    decision: 'accepted',
    bypass: envelope.bypass,
    commandTokenFingerprint: sha256(envelope.commandToken),
    settledAt: now.toISOString(),
  };
  appendSettlementRow(paths, row);
  return settlementResult(sealedWorkflow, paths, row, { advancedOutcome: advanced.outcome, missingEvidence: advanced.missingEvidence });
}

function settlementResult(workflow, paths, row, extras) {
  return {
    schemaVersion: 1,
    kind: 'rex.standalone.turn-settlement-result.v1',
    settlement: Object.freeze({
      decision: row.decision,
      effectRef: row.effectRef,
      outcome: row.outcome,
      turnKey: row.turnKey,
      reason: row.reason,
      duplicate: Boolean(extras.duplicate),
      settledAt: row.settledAt,
    }),
    ...presentStandaloneWorkflow(workflow, {
      stateRoot: paths.stateRoot,
      outcome: row.decision === 'accepted' ? (extras.advancedOutcome ?? 'settled') : row.decision,
      blockedReason: extras.blockedReason,
      missingEvidence: extras.missingEvidence,
    }),
  };
}

export function readStandaloneSettlements({ rootDir = process.cwd(), workflowActivationId } = {}) {
  return readSettlementRows(statePaths(rootDir), workflowActivationId);
}
