import { randomUUID } from 'node:crypto';

import { evaluateSoftwareRequest } from '../application/evaluate-request.mjs';
import { nextCommand, startActivation } from '../application/start-activation.mjs';
import { CAPABILITY } from '../domain/capability-ids.mjs';
import { normalizeExplicitIntent } from '../domain/explicit-intent.mjs';
import { assertReadinessEvidence, requirementsReadinessBlocker } from './requirements-boundary.mjs';
import { analyzeExecutionProfile } from './execution-profile.mjs';

export const SOFTWARE_WORKFLOW_ID = 'adaptive-software-delivery';

const DISCOVERY_CAPABILITIES = new Set([
  CAPABILITY.REQUIREMENTS_CLARIFY,
  CAPABILITY.DESIGN_RESOLVE,
  CAPABILITY.PLANNING_SEQUENCE,
  CAPABILITY.IMPLEMENTATION_MINIMIZE,
  CAPABILITY.NAVIGATION_WAYFIND,
]);
const ASSURANCE_CAPABILITIES = new Set([
  CAPABILITY.REVIEW_STANDARDS_SPEC,
  CAPABILITY.REVIEW_SPECIALIST,
]);

function text(value) {
  return String(value || '').trim();
}

export function timestamp(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError('workflow now must be a valid date');
  return date.toISOString();
}

function normalizeRequest(request = {}) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new TypeError('software workflow request must be an object');
  }
  const explicitIntent = normalizeExplicitIntent(request.explicitIntent);
  const normalized = {
    message: text(request.message),
    explicitIntent: explicitIntent.status === 'known'
      ? explicitIntent.value
      : (explicitIntent.status === 'unknown' ? explicitIntent.raw : null),
    observations: Object.freeze([...(request.observations || [])]),
  };
  if (request.requirementsDecision !== undefined && request.requirementsDecision !== null) {
    normalized.requirementsDecision = request.requirementsDecision;
  }
  return Object.freeze(normalized);
}

function phaseForCapability(capabilityId) {
  if (!capabilityId) return 'completed';
  if (ASSURANCE_CAPABILITIES.has(capabilityId)) return 'assurance';
  if (DISCOVERY_CAPABILITIES.has(capabilityId)) return 'discovery';
  return 'delivery';
}

function completedForSelection(completedCapabilities) {
  const completed = new Set(completedCapabilities);
  // 中文注释：TDD 的 GREEN 已产出实现；仅选择层满足独立实施，审计仍保留实际 Activation。
  if (
    completed.has(CAPABILITY.TESTING_TDD)
    || completed.has(CAPABILITY.TESTING_STRICT_TDD)
    || completed.has(CAPABILITY.TESTING_HARDENING)
  ) {
    completed.add(CAPABILITY.TESTING_DESIGN);
    completed.add(CAPABILITY.IMPLEMENTATION_EXECUTE);
  }
  return [...completed];
}

export function evaluateNext(request, completedCapabilities, profile, testabilityDecision = null, requirementsDecision = null) {
  return evaluateSoftwareRequest({
    ...request,
    profile,
    completedCapabilities: completedForSelection(completedCapabilities),
    testabilityDecision,
    requirementsDecision,
  });
}

const DELIVERY_PHASES = new Set([
  CAPABILITY.TESTING_DESIGN, CAPABILITY.IMPLEMENTATION_EXECUTE, CAPABILITY.TESTING_TDD,
  CAPABILITY.TESTING_STRICT_TDD, CAPABILITY.TESTING_HARDENING,
]);

// 在首次写入前冻结一次。后续阶段、恢复和专审都继承同一基线。
export function deliveryBaseline(previous, decision, delivery, requirements, workflowActivationId) {
  if (previous !== undefined || !delivery || decision?.blocked || !DELIVERY_PHASES.has(decision?.capabilityId)) return previous;
  return delivery.begin(requirements, workflowActivationId);
}

export function startCapability(decision, { workflowActivationId, stepIndex, profile, providerBindings, createActivationId }) {
  if (!decision || decision.blocked) {
    return Object.freeze({ activation: null, command: null, blockedReason: decision?.blockedReason || '' });
  }
  const id = text((createActivationId || randomUUID)({ workflowActivationId, stepIndex, capabilityId: decision.capabilityId }));
  if (!id) throw new TypeError('software workflow activation id factory returned an empty id');
  const activation = startActivation(decision, { activationId: id, profile });
  return Object.freeze({ activation, command: nextCommand(activation, { profile, providerBindings }) });
}

export function createWorkflowState({
  workflowActivationId, workItemKey, request, profile, status, completedCapabilities, activationHistory,
  currentActivation, currentCommand, facts, promotion, blockedReason = '', testabilityDecision,
  requirementsDecision, createdAt, updatedAt, deliveryBase, reviewVerdict,
}) {
  return Object.freeze({
    schemaVersion: 1,
    kind: 'rex.software-workflow-activation.v1',
    workflowActivationId,
    workflowId: SOFTWARE_WORKFLOW_ID,
    workItemKey,
    profile,
    request,
    status,
    stepIndex: activationHistory.length,
    phaseId: phaseForCapability(currentActivation?.capabilityId),
    currentCapabilityId: currentActivation?.capabilityId || '',
    ...(deliveryBase ? { deliveryBase } : {}),
    ...(reviewVerdict ? { reviewVerdict } : {}),
    completedCapabilities: Object.freeze([...completedCapabilities]),
    activationHistory: Object.freeze([...activationHistory]),
    currentActivation,
    currentCommand: currentCommand && deliveryBase?.requirements
      ? Object.freeze({ ...currentCommand, requirements: deliveryBase.requirements }) : currentCommand,
    facts: Object.freeze([...(facts || [])]),
    promotion: promotion || null,
    blockedReason: text(blockedReason),
    testabilityDecision: testabilityDecision || null,
    requirementsDecision: requirementsDecision || null,
    executionProfile: analyzeExecutionProfile([...activationHistory, ...(currentActivation ? [currentActivation] : [])]),
    createdAt,
    updatedAt,
  });
}

/** 创建当前一条 Command；不启动模型，也不依赖宿主生命周期。 */
export function startSoftwareWorkflow({
  workflowActivationId = randomUUID(), workItemKey = '', request = {}, decision = null, evaluation = null,
  profile = 'default', providerBindings = [], createActivationId, resolveReceipt, delivery, now = new Date(),
} = {}) {
  const id = text(workflowActivationId);
  if (!id) throw new TypeError('software workflow requires workflowActivationId');
  const normalizedRequest = normalizeRequest(request);
  const evaluated = evaluation
    ? Object.freeze({
      facts: Object.freeze([...(evaluation.facts || [])]),
      decision: evaluation.decision || null,
      promotion: evaluation.promotion || null,
      requirementsDecision: evaluation.requirementsDecision || normalizedRequest.requirementsDecision || null,
    })
    : decision
      ? Object.freeze({
        facts: Object.freeze([]), decision, promotion: null,
        requirementsDecision: normalizedRequest.requirementsDecision || null,
      })
      : evaluateNext(normalizedRequest, [], profile, null, normalizedRequest.requirementsDecision);
  if (evaluated.requirementsDecision) {
    const blocker = requirementsReadinessBlocker(evaluated.requirementsDecision);
    if (blocker) throw new Error(blocker);
    assertReadinessEvidence(evaluated.requirementsDecision, { resolveReceipt });
  }
  const current = startCapability(evaluated.decision, {
    workflowActivationId: id, stepIndex: 0, profile, providerBindings, createActivationId,
  });
  const createdAt = timestamp(now);
  return createWorkflowState({
    workflowActivationId: id,
    workItemKey: text(workItemKey),
    request: normalizedRequest,
    deliveryBase: deliveryBaseline(undefined, evaluated.decision, delivery, evaluated.requirementsDecision, id),
    profile,
    status: current.blockedReason ? 'blocked' : (current.activation ? 'active' : 'completed'),
    completedCapabilities: [],
    activationHistory: [],
    currentActivation: current.activation,
    currentCommand: current.command,
    facts: evaluated.facts,
    promotion: evaluated.promotion,
    blockedReason: current.blockedReason,
    testabilityDecision: null,
    requirementsDecision: evaluated.requirementsDecision,
    createdAt,
    updatedAt: createdAt,
  });
}
