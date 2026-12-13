import { capabilityForActivation } from '../application/start-activation.mjs';
import { TESTABILITY_DECISION, normalizeTestabilityDecision, validateTestabilityDecisionReceipt } from '../domain/testability-decision.mjs';
import { CAPABILITY } from '../domain/capability-ids.mjs';

export function isTestabilityStage(activation) {
  return activation?.capabilityId === CAPABILITY.TESTING_DESIGN && activation.stageId === 'decide-testability';
}

export function isRequirementsStage(activation) {
  return activation?.capabilityId === CAPABILITY.REQUIREMENTS_CLARIFY && activation.stageId === 'clarify';
}

export function resolveTestabilityDecision(workflow, evidence, suppliedDecision, resolveReceipt) {
  if (!isTestabilityStage(workflow.currentActivation)) {
    if (suppliedDecision !== undefined) throw new Error('testability decision can only be submitted at the decide-testability stage');
    return workflow.testabilityDecision || null;
  }
  const refs = new Set((evidence || []).filter((item) => item?.kind === 'testability-decision-recorded').flatMap((item) => item.refs || []));
  if (refs.size === 0) {
    if (suppliedDecision !== undefined) throw new Error('testability decision requires testability-decision-recorded evidence');
    return null;
  }
  if (suppliedDecision === undefined) throw new Error('testability-decision-recorded evidence requires a typed testability decision');
  const decision = validateTestabilityDecisionReceipt(normalizeTestabilityDecision(suppliedDecision), { resolveReceipt });
  if (!refs.has(decision.decisionRef)) throw new Error('testability decisionRef must be included in testability-decision-recorded evidence');
  return decision;
}

export function commandContract(workflow) {
  if (['completed', 'blocked'].includes(workflow?.status) && !workflow.currentActivation && !workflow.currentCommand) {
    return Object.freeze({ expectedEvidence: Object.freeze([]) });
  }
  const activation = workflow?.currentActivation;
  const command = workflow?.currentCommand;
  if (!activation || !command) throw new Error('active software workflow is missing its current command contract');
  const capability = capabilityForActivation(activation, { profile: workflow.profile });
  const stage = capability.recipe.stages[activation.stageIndex];
  if (!stage || stage.id !== activation.stageId) throw new Error('current activation stage does not match its recipe');
  for (const field of ['activationId', 'capabilityId', 'recipeId', 'stageId']) {
    if (command[field] !== activation[field]) throw new Error(`current Command ${field} does not match current Activation`);
  }
  if (command.type !== 'provider.invoke') throw new Error('current Command has an invalid type');
  if (activation.capabilityId === CAPABILITY.REVIEW_STANDARDS_SPEC
    && JSON.stringify(activation.triggerEvidenceRefs) !== JSON.stringify(command.triggerEvidenceRefs)) {
    throw new Error('Review Command references do not match the activation');
  }
  const expectedKinds = new Set();
  for (const item of stage.requiredEvidence) {
    if (item && typeof item === 'object' && Array.isArray(item.anyOf)) {
      for (const kind of item.anyOf) expectedKinds.add(kind);
    } else {
      expectedKinds.add(item);
    }
  }
  const isContractItem = (item) => (typeof item === 'string'
    ? expectedKinds.has(item)
    : Boolean(item && typeof item === 'object' && Array.isArray(item.anyOf) && item.anyOf.every((kind) => expectedKinds.has(kind))));
  const persistedEvidence = command.expectedEvidence;
  if (persistedEvidence !== undefined
    && (!Array.isArray(persistedEvidence) || persistedEvidence.some((kind) => !isContractItem(kind)))) {
    throw new Error('current Command expectedEvidence does not match its recipe stage');
  }
  return Object.freeze({ expectedEvidence: Object.freeze(persistedEvidence?.length ? [...persistedEvidence] : [...stage.requiredEvidence]) });
}

export function expectedScenarioCommandForWorkflow(workflow) {
  const activation = workflow.currentActivation;
  if (!activation) return null;
  const isTdd = activation.capabilityId === CAPABILITY.TESTING_TDD || activation.capabilityId === CAPABILITY.TESTING_STRICT_TDD;
  const isHardeningBaseline = activation.capabilityId === CAPABILITY.TESTING_HARDENING && activation.stageId === 'baseline';
  if (!isTdd && !isHardeningBaseline) return null;
  // 中文注释：旧的无类型命令不能在恢复时被重新解释，必须回到测试设计。
  let normalized;
  try {
    normalized = normalizeTestabilityDecision(workflow.testabilityDecision);
  } catch (error) {
    throw new Error('legacy or invalid testability scenario cannot resume delivery; start a fresh test-design activation', { cause: error });
  }
  if (isTdd && normalized.kind !== TESTABILITY_DECISION.BEHAVIOR_DELTA) throw new Error('TDD requires a behavior-delta testability scenario');
  if (isHardeningBaseline && normalized.kind !== TESTABILITY_DECISION.HARDENING) throw new Error('hardening baseline requires a hardening testability scenario');
  return (normalized.redCandidate || normalized.baseline).command;
}
