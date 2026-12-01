import { advanceActivation } from '../application/advance-activation.mjs';
import { validateCommandEvidence } from '../application/validate-command-evidence.mjs';
import { CAPABILITY } from '../domain/capability-ids.mjs';
import { TESTABILITY_DECISION } from '../domain/testability-decision.mjs';
import { resolveRequirementsDecision, requirementsReadinessBlocker } from './requirements-boundary.mjs';
import { createWorkflowState, evaluateNext, startCapability, timestamp } from './software-workflow-state.mjs';
import { commandContract, expectedScenarioCommandForWorkflow, isRequirementsStage, isTestabilityStage, resolveTestabilityDecision } from './workflow-evidence.mjs';
import { assertObsoleteOrdinaryRed } from './workflow-reconciliation.mjs';

export { SOFTWARE_WORKFLOW_ID, startSoftwareWorkflow } from './software-workflow-state.mjs';
export { expectedScenarioCommandForWorkflow } from './workflow-evidence.mjs';

export function assertSoftwareWorkflowCommandContract(workflow) {
  return commandContract(workflow);
}

/** Capability 完成后的选择与历史恢复共享这个唯一续转入口。 */
function selectNextWorkflow(workflow, { providerBindings = [], createActivationId, now = new Date() } = {}) {
  const evaluated = evaluateNext(workflow.request, workflow.completedCapabilities, workflow.profile,
    workflow.testabilityDecision, workflow.requirementsDecision);
  const current = startCapability(evaluated.decision, {
    workflowActivationId: workflow.workflowActivationId,
    stepIndex: workflow.activationHistory.length,
    profile: workflow.profile,
    providerBindings,
    createActivationId,
  });
  return {
    evaluated,
    current,
    workflow: createWorkflowState({
      ...workflow,
      status: current.blockedReason ? 'blocked' : (current.activation ? 'active' : 'completed'),
      currentActivation: current.activation,
      currentCommand: current.command,
      facts: evaluated.facts,
      promotion: evaluated.promotion,
      blockedReason: current.blockedReason,
      updatedAt: timestamp(now),
    }),
  };
}

/**
 * 只撤销严格周期完成后误发且从未接收证据的普通 RED；绝不伪造其完成或历史。
 * 持久化边界负责 token 授权与封装，纯运行时仅校验历史并重新选择。
 */
export function reconcileSoftwareWorkflow(workflow, options = {}) {
  if (workflow?.kind !== 'rex.software-workflow-activation.v1') {
    throw new TypeError('reconcileSoftwareWorkflow requires a rex software workflow activation');
  }
  if (workflow.status !== 'active' || workflow.currentActivation?.capabilityId !== CAPABILITY.TESTING_TDD) {
    return Object.freeze({ outcome: 'unchanged', workflow, reconciliation: null });
  }
  if (!Array.isArray(workflow.completedCapabilities)) throw new Error('workflow completed capabilities are malformed');
  if (!workflow.completedCapabilities.includes(CAPABILITY.TESTING_STRICT_TDD)) {
    return Object.freeze({ outcome: 'unchanged', workflow, reconciliation: null });
  }
  assertObsoleteOrdinaryRed(workflow, options);
  const selected = selectNextWorkflow(workflow, options);
  const next = selected.workflow;
  if (next.currentActivation && (next.currentActivation.capabilityId === CAPABILITY.TESTING_TDD
    || next.currentActivation.activationId === workflow.currentActivation.activationId
    || workflow.activationHistory.some((item) => item.activationId === next.currentActivation.activationId))) {
    throw new Error('workflow reconciliation did not select a fresh canonical activation');
  }
  return Object.freeze({
    outcome: 'reconciled',
    workflow: next,
    reconciliation: Object.freeze({
      reason: 'obsolete-ordinary-red-after-completed-strict-tdd',
      supersededActivationId: workflow.currentActivation.activationId,
      supersededCapabilityId: workflow.currentActivation.capabilityId,
      supersededStageId: workflow.currentActivation.stageId,
    }),
  });
}

/** 当前 Capability 完成后仍由规范 Fact/Capability 选择器计算下一条 Command。 */
export function advanceSoftwareWorkflow(workflow, evidence = [], {
  providerBindings = [], createActivationId, now = new Date(), testabilityDecision, requirementsDecision, resolveReceipt,
} = {}) {
  if (workflow?.kind !== 'rex.software-workflow-activation.v1') {
    throw new TypeError('advanceSoftwareWorkflow requires a rex software workflow activation');
  }
  if (workflow.status === 'completed') {
    return Object.freeze({ outcome: 'completed', workflow, completedActivation: null, missingEvidence: Object.freeze([]), nextCapability: null });
  }
  if (workflow.status === 'blocked' && !workflow.currentActivation && !workflow.currentCommand) {
    return Object.freeze({
      outcome: 'blocked', blockedReason: workflow.blockedReason || 'workflow-blocked', workflow,
      completedActivation: null, missingEvidence: Object.freeze([]), nextCapability: null,
    });
  }
  if (!workflow.currentActivation || !workflow.currentCommand) {
    throw new Error('active software workflow is missing its current activation or command');
  }
  let currentCommandContract;
  try {
    currentCommandContract = commandContract(workflow);
  } catch {
    return Object.freeze({
      outcome: 'blocked', blockedReason: 'command-invalid', workflow,
      completedActivation: null, missingEvidence: Object.freeze([]), nextCapability: null,
    });
  }
  const scenarioCommand = expectedScenarioCommandForWorkflow(workflow);
  let normalizedEvidence;
  try {
    normalizedEvidence = validateCommandEvidence(workflow.currentCommand, evidence, { resolveReceipt, expectedScenarioCommand: scenarioCommand });
  } catch {
    return Object.freeze({
      outcome: 'blocked', blockedReason: 'evidence-invalid', workflow,
      completedActivation: null, missingEvidence: Object.freeze([]), nextCapability: null,
    });
  }
  const resolvedTestabilityDecision = resolveTestabilityDecision(workflow, normalizedEvidence, testabilityDecision, resolveReceipt);
  const requirementsStage = isRequirementsStage(workflow.currentActivation);
  if (!requirementsStage && requirementsDecision !== undefined) {
    throw new Error('requirements decision can only be submitted at the requirements clarify stage');
  }
  const resolvedRequirementsDecision = requirementsStage
    ? resolveRequirementsDecision(workflow, normalizedEvidence, requirementsDecision, { resolveReceipt })
    : workflow.requirementsDecision;
  const readinessBlocker = requirementsStage && resolvedRequirementsDecision
    ? requirementsReadinessBlocker(resolvedRequirementsDecision) : '';
  if (readinessBlocker) {
    return Object.freeze({
      outcome: 'blocked', blockedReason: readinessBlocker, workflow,
      completedActivation: null, missingEvidence: Object.freeze(['requirements-decision-recorded']), nextCapability: null,
    });
  }
  const capabilityResult = advanceActivation(workflow.currentActivation, normalizedEvidence, {
    profile: workflow.profile, providerBindings, requiredEvidence: currentCommandContract.expectedEvidence,
  });
  const updatedAt = timestamp(now);
  if (capabilityResult.outcome !== 'completed') {
    const nextWorkflow = createWorkflowState({
      ...workflow,
      status: 'active',
      currentActivation: capabilityResult.activation,
      currentCommand: capabilityResult.command,
      testabilityDecision: workflow.testabilityDecision,
      requirementsDecision: resolvedRequirementsDecision || workflow.requirementsDecision,
      updatedAt,
    });
    return Object.freeze({
      outcome: capabilityResult.outcome, workflow: nextWorkflow, completedActivation: null,
      missingEvidence: capabilityResult.missingEvidence, nextCapability: null,
    });
  }
  const completedActivation = capabilityResult.activation;
  const completedCapabilities = [...new Set([...workflow.completedCapabilities, completedActivation.capabilityId])];
  const activationHistory = [...workflow.activationHistory, completedActivation];
  const nextTestabilityDecision = isTestabilityStage(workflow.currentActivation) ? resolvedTestabilityDecision : workflow.testabilityDecision;
  const nextRequirementsDecision = isRequirementsStage(workflow.currentActivation)
    ? (resolvedRequirementsDecision || workflow.requirementsDecision) : workflow.requirementsDecision;
  const completedWorkflow = {
    ...workflow, completedCapabilities, activationHistory,
    testabilityDecision: nextTestabilityDecision, requirementsDecision: nextRequirementsDecision,
  };
  if (nextTestabilityDecision?.kind === TESTABILITY_DECISION.BLOCKED) {
    const blockedWorkflow = createWorkflowState({ ...completedWorkflow, status: 'blocked', currentActivation: null, currentCommand: null, updatedAt });
    return Object.freeze({
      outcome: 'replan', workflow: blockedWorkflow, completedActivation,
      missingEvidence: Object.freeze([]), nextCapability: null,
    });
  }
  const { evaluated, current, workflow: nextWorkflow } = selectNextWorkflow(completedWorkflow, { providerBindings, createActivationId, now });
  return Object.freeze({
    outcome: current.blockedReason ? 'blocked' : 'completed',
    blockedReason: current.blockedReason || undefined,
    workflow: nextWorkflow,
    completedActivation,
    missingEvidence: Object.freeze([]),
    nextCapability: current.activation ? Object.freeze({
      decision: evaluated.decision, activation: current.activation, command: current.command, promotion: evaluated.promotion,
    }) : null,
  });
}
