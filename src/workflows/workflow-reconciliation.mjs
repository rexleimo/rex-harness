import { isDeepStrictEqual } from 'node:util';

import { evaluateEvidence } from '../application/evaluate-evidence.mjs';
import { capabilityForActivation, nextCommand } from '../application/start-activation.mjs';
import { validateCommandEvidence } from '../application/validate-command-evidence.mjs';
import { CAPABILITY } from '../domain/capability-ids.mjs';
import { testabilityEvidenceRefs, validateTestabilityDecisionReceipt } from '../domain/testability-decision.mjs';
import { commandContract, expectedScenarioCommandForWorkflow } from './workflow-evidence.mjs';
import { SOFTWARE_WORKFLOW_ID } from './software-workflow-state.mjs';

/** 这里只证明可恢复性；所有选择和续转仍归 software-workflow-runtime 所有。 */
export function assertObsoleteOrdinaryRed(workflow, { resolveReceipt } = {}) {
  const active = workflow.currentActivation;
  if (workflow.schemaVersion !== 1 || workflow.workflowId !== SOFTWARE_WORKFLOW_ID
    || typeof workflow.workflowActivationId !== 'string' || !workflow.workflowActivationId.trim()
    || typeof active.activationId !== 'string' || !active.activationId.trim()
    || active.status !== 'active' || active.stageIndex !== 0 || active.stageId !== 'red'
    || !Array.isArray(active.evidence) || active.evidence.length !== 0
    || !Array.isArray(active.completedStages) || active.completedStages.length !== 0) {
    throw new Error('workflow reconciliation requires an untouched ordinary TDD red activation');
  }
  commandContract(workflow);
  const canonical = nextCommand(active, { profile: workflow.profile });
  if (!isDeepStrictEqual(workflow.currentCommand.expectedEvidence, canonical.expectedEvidence)) {
    throw new Error('workflow reconciliation requires the full ordinary RED command contract');
  }
  const history = workflow.activationHistory;
  const completed = workflow.completedCapabilities;
  if (!Array.isArray(history) || workflow.stepIndex !== history.length
    || workflow.currentCapabilityId !== active.capabilityId || completed.includes(CAPABILITY.TESTING_TDD)
    || new Set(completed).size !== completed.length) {
    throw new Error('workflow reconciliation found inconsistent completed history');
  }
  const ids = new Set([active.activationId]);
  for (const entry of history) {
    if (!entry?.activationId || entry.status !== 'completed' || ids.has(entry.activationId)
      || !completed.includes(entry.capabilityId)) throw new Error('workflow reconciliation found malformed activation history');
    ids.add(entry.activationId);
  }
  if (completed.some((id) => !history.some((entry) => entry.capabilityId === id))) {
    throw new Error('workflow reconciliation completed capabilities do not match activation history');
  }
  const strictHistory = history.filter((entry) => entry.capabilityId === CAPABILITY.TESTING_STRICT_TDD);
  if (strictHistory.length !== 1) throw new Error('workflow reconciliation requires one completed strict TDD activation');
  const strict = strictHistory[0];
  const capability = capabilityForActivation(strict, { profile: workflow.profile });
  const stages = capability.recipe.stages;
  if (strict.recipeId !== capability.recipe.id || strict.stageIndex !== stages.length || strict.stageId !== ''
    || !isDeepStrictEqual(strict.completedStages, stages.map((stage) => stage.id)) || !Array.isArray(strict.evidence)) {
    throw new Error('workflow reconciliation strict TDD history does not match its completed recipe');
  }
  const decision = validateTestabilityDecisionReceipt(workflow.testabilityDecision, { resolveReceipt });
  if (!Array.isArray(strict.triggerEvidenceRefs)
    || testabilityEvidenceRefs(decision).some((ref) => !strict.triggerEvidenceRefs.includes(ref))) {
    throw new Error('workflow reconciliation strict TDD history does not match the original testability scenario');
  }
  const scenarioCommand = expectedScenarioCommandForWorkflow({ ...workflow, currentActivation: strict });
  // 中文注释：历史自报 completed 不足为凭。按完整 Capability 契约重新解析本地真实回执，
  // 并把 RED/GREEN/refactor/strength 全部绑定到当初冻结的类型化场景。
  const command = { expectedEvidence: capability.requiredEvidence };
  const options = { resolveReceipt, expectedScenarioCommand: scenarioCommand };
  const evidence = validateCommandEvidence(command, strict.evidence, options);
  if (!evaluateEvidence(capability.requiredEvidence, evidence).ok) {
    throw new Error('workflow reconciliation strict TDD history is missing required evidence');
  }
  // 中文注释：普通证据入口允许“至少一张”匹配回执；恢复要求每张历史回执都可核验，
  // 因此逐引用复用同一验证器，避免好回执遮蔽后续的错命令或错退出码回执。
  for (const item of evidence) {
    for (const ref of item.refs.filter((value) => value.startsWith('receipt:'))) {
      validateCommandEvidence(command, [{ ...item, refs: [ref] }], options);
    }
  }
}
