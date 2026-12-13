import {
  advanceLongRunningDelivery, advanceSoftwareWorkflow, createRexCapabilityPack,
  CAPABILITY, EXPLICIT_INTENT_MATRIX, FACT, OBSERVATION,
  evaluateSoftwareRequest, expectedScenarioCommandForWorkflow, findStandaloneWorkflow, installClientProjection,
  listProfiles, listSoftwareWorkflowRecipes, loadProjectConfig, nextCommand,
  normalizePlanningArtifact, normalizeRequirementsDecision, normalizeReviewVerdict,
  normalizeTestabilityDecision, normalizeWayfinderArtifact, persistStandaloneWorkflow,
  readStandaloneWorkflow, reconcileStandaloneWorkflow, rexNativeProviderBindings, startActivation, startLongRunningDelivery, startSoftwareWorkflow,
  startStandaloneWorkflow, submitStandaloneEvidence, toAiosManifest, validateCommandEvidence,
  prepareReviewSnapshot, readReviewSnapshot, standaloneEvidenceResolvers,
} from '../index.mjs';
import { measureStandards } from './standards.mjs';
import { decodeDate, object, transportError } from './value-codec.mjs';
import { workflowOptions } from './workflow-options.mjs';

const START_KEYS = ['workflowActivationId', 'workItemKey', 'request', 'decision', 'evaluation', 'profile', 'providerBindings'];
const ADVANCE_KEYS = ['providerBindings', 'testabilityDecision', 'requirementsDecision'];
const NORMALIZERS = Object.freeze({
  requirements: normalizeRequirementsDecision,
  testability: normalizeTestabilityDecision,
  wayfinder: normalizeWayfinderArtifact,
  planning: normalizePlanningArtifact,
  review: normalizeReviewVerdict,
});

// 中文注释：操作表是协议闭集，不把 JSON 的名字解释成任意 JS export 或可执行回调。
const OPERATIONS = Object.freeze({
  'review.snapshot.prepare': (params, rootDir) => {
    object(params, ['declaration', 'dryRun']);
    object(params.declaration, ['scope', 'target', 'base', 'parent', 'spec'], 'review declaration');
    return prepareReviewSnapshot({ ...params, rootDir });
  },
  'review.snapshot.read': (params, rootDir) => {
    object(params, ['ref']);
    return readReviewSnapshot({ ...params, rootDir });
  },
  'request.evaluate': (params) => {
    object(params, ['request']);
    object(params.request, ['message', 'explicitIntent', 'observations', 'completedCapabilities',
      'testabilityDecision', 'requirementsDecision', 'profile'], 'request');
    return evaluateSoftwareRequest(params.request);
  },
  'workflow.start': (params, rootDir) => startSoftwareWorkflow(workflowOptions(params, rootDir, START_KEYS)),
  'workflow.expected-command': (params) => {
    object(params, ['workflow']);
    return expectedScenarioCommandForWorkflow(params.workflow);
  },
  'workflow.advance': (params, rootDir) => {
    object(params, ['workflow', 'evidence', 'options']);
    return advanceSoftwareWorkflow(params.workflow, params.evidence,
      workflowOptions(params.options === undefined ? {} : params.options, rootDir, ADVANCE_KEYS));
  },
  'workflow.read': (params, rootDir) => {
    object(params, ['workItemKey', 'workflowActivationId']);
    return readStandaloneWorkflow({ ...params, rootDir });
  },
  'workflow.find': (params, rootDir) => {
    object(params, ['workItemKey', 'workflowActivationId', 'activationId']);
    return findStandaloneWorkflow({ ...params, rootDir });
  },
  'workflow.persist': (params, rootDir) => {
    object(params, ['workflow']);
    return persistStandaloneWorkflow({ ...params, rootDir });
  },
  'workflow.standalone.start': (params, rootDir) => {
    const keys = START_KEYS.filter((key) => key !== 'providerBindings');
    return startStandaloneWorkflow({ ...workflowOptions(params, rootDir, keys), rootDir });
  },
  'workflow.submit': (params, rootDir) => {
    object(params, ['activationId', 'commandToken', 'evidence', 'testabilityDecision', 'requirementsDecision', 'now']);
    return submitStandaloneEvidence({ ...params, ...(params.now === undefined ? {} : { now: decodeDate(params.now) }), rootDir });
  },
  'workflow.reconcile': (params, rootDir) => {
    object(params, ['workItemKey', 'workflowActivationId', 'commandToken', 'now']);
    return reconcileStandaloneWorkflow({ ...params, ...(params.now === undefined ? {} : { now: decodeDate(params.now) }), rootDir });
  },
  'activation.start': (params) => {
    object(params, ['decision', 'options']);
    const options = object(params.options === undefined ? {} : params.options, ['activationId', 'profile'], 'activation start options');
    return startActivation(params.decision, options);
  },
  'activation.command': (params) => {
    object(params, ['activation', 'options']);
    const options = object(params.options === undefined ? {} : params.options, ['profile', 'providerBindings'], 'activation command options');
    return nextCommand(params.activation, options);
  },
  'evidence.validate': (params, rootDir) => {
    object(params, ['command', 'evidence', 'expectedScenarioCommand']);
    return validateCommandEvidence(params.command, params.evidence, {
      ...standaloneEvidenceResolvers(rootDir), expectedScenarioCommand: params.expectedScenarioCommand,
    });
  },
  'artifact.normalize': (params) => {
    object(params, ['artifactType', 'artifact']);
    if (typeof params.artifactType !== 'string' || !Object.hasOwn(NORMALIZERS, params.artifactType)) {
      throw transportError('unsupported artifact type');
    }
    return NORMALIZERS[params.artifactType](params.artifact);
  },
  'delivery.start': (params, rootDir) => {
    object(params, ['input']);
    object(params.input, ['workItemKey', 'baseline', 'features', 'retryPolicy'], 'delivery input');
    return startLongRunningDelivery(params.input, standaloneEvidenceResolvers(rootDir));
  },
  'delivery.advance': (params, rootDir) => {
    object(params, ['ledger', 'evidence']);
    return advanceLongRunningDelivery(params.ledger, params.evidence, standaloneEvidenceResolvers(rootDir));
  },
  'manifest.get': (params) => {
    object(params, ['profile']);
    return toAiosManifest(createRexCapabilityPack(params));
  },
  'catalog.get': (params) => {
    object(params, ['profile']);
    return {
      workflowRecipes: listSoftwareWorkflowRecipes(params), profiles: listProfiles(),
      CAPABILITY, FACT, OBSERVATION, EXPLICIT_INTENT_MATRIX, rexNativeProviderBindings,
    };
  },
  'projection.install': (params, rootDir) => {
    object(params, ['client', 'targetRoot']);
    return installClientProjection({ ...params, rootDir });
  },
  'standards.measure': measureStandards,
  'standards.config': (params, rootDir) => {
    object(params, []);
    return loadProjectConfig({ rootDir });
  },
});

export function hasOperation(operation) {
  return typeof operation === 'string' && Object.hasOwn(OPERATIONS, operation);
}

export function dispatchOperation(operation, params, rootDir) {
  if (!hasOperation(operation)) throw transportError('unsupported API operation', 'ERR_REX_API_OPERATION');
  object(params, Object.keys(params ?? {}));
  return OPERATIONS[operation](params, rootDir);
}
