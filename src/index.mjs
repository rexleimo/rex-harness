// 让消费者只依赖这个公共入口，避免内部目录布局和 Provider 组装方式
// 意外变成无法调整的兼容性契约。
export { createRexCapabilityPack, validateCapabilityPack } from './kernel/capability-pack.mjs';
export { toAiosManifest } from './aios/manifest.mjs';
export { decideNextCapability, decidePromotion } from './composition-root.mjs';
export {
  installClientProjection,
  supportedClients,
  standardsReferenceConsumers,
  sharedReferenceSkillIds,
} from './clients/install.mjs';
export { rexNativeProviderBindings } from './providers/catalog.mjs';
export { deriveSoftwareFacts } from './application/derive-facts.mjs';
export { evaluateSoftwareRequest } from './application/evaluate-request.mjs';
export { evaluateEvidence } from './application/evaluate-evidence.mjs';
export { validateCommandEvidence } from './application/validate-command-evidence.mjs';
export { advanceActivation } from './application/advance-activation.mjs';
export { nextCommand, startActivation } from './application/start-activation.mjs';
export { CAPABILITY } from './domain/capability-ids.mjs';
export { FACT } from './domain/fact-kinds.mjs';
export {
  EXPLICIT_INTENT,
  EXPLICIT_INTENT_MATRIX,
  explicitIntentMatrixEntry,
  explicitIntentValue,
  normalizeExplicitIntent,
} from './domain/explicit-intent.mjs';
export { OBSERVATION } from './domain/observation-kinds.mjs';
export {
  REVIEW_VERDICT_KIND,
  normalizeReviewVerdict,
} from './domain/review-verdict.mjs';
export {
  WAYFINDER_ARTIFACT_KIND,
  normalizeWayfinderArtifact,
} from './domain/wayfinder-artifact.mjs';
export {
  PLANNING_ARTIFACT_KIND,
  RUNTIME_ARTIFACT_CONTRACT_KIND,
  normalizePlanningArtifact,
} from './domain/planning-artifact.mjs';
export {
  TESTABILITY_DECISION,
  normalizeTestabilityDecision,
  testabilityEvidenceRefs,
  validateTestabilityDecisionReceipt,
} from './domain/testability-decision.mjs';
export {
  REQUIREMENTS_DECISION_KIND,
  normalizeRequirementsDecision,
  requirementsDecisionEvidenceRef,
} from './domain/requirements-decision.mjs';
export {
  assertExecutionReceiptMatchesCommand,
  executionCommandsMatch,
  executionReceiptRef,
  normalizeExecutionCommand,
  normalizeExecutionReceipt,
} from './domain/execution-receipts.mjs';
export {
  advanceLongRunningDelivery,
  startLongRunningDelivery,
} from './domain/long-running-delivery.mjs';
export { listProfiles, resolveProfile } from './profiles/index.mjs';
export { listSoftwareWorkflowRecipes } from './workflows/software-recipes.mjs';
export { analyzeExecutionProfile } from './workflows/execution-profile.mjs';
export {
  SOFTWARE_WORKFLOW_ID,
  advanceSoftwareWorkflow,
  assertSoftwareWorkflowCommandContract,
  expectedScenarioCommandForWorkflow,
  reconcileSoftwareWorkflow,
  startSoftwareWorkflow,
} from './workflows/software-workflow-runtime.mjs';
export {
  TURN_OUTCOMES,
  MATERIAL_TURN_OUTCOMES,
  FAILURE_KINDS,
  TURN_RESULT_KIND,
  TURN_SETTLEMENT_KIND,
  deriveEffectRef,
  isMaterialTurnResult,
  normalizeTurnResult,
} from './domain/turn-contract.mjs';
export {
  QUANTITATIVE_STANDARD_RULES,
} from './domain/quantitative-rules.mjs';
export {
  resolveStandardConfig,
  STANDARD_CONFIG_ERROR_CODES,
} from './domain/standard-config.mjs';

export {
  applyBudgetRule,
  measureDirectoryEntries,
  measureFileLines,
} from './domain/budget-rule.mjs';

// 中文注释：标准检查命令本身也是公开面的一部分——宿主只准转发（ADR 0001）。
export { DEFAULT_SOURCE_EXTENSIONS, RULE_IDS, loadProjectConfig, runStandards } from './standards/check.mjs';
export { runStandardsArgs, standardsHelp } from './cli/standards.mjs';
export { DUPLICATE_WINDOW_LINES, measureDuplicateLines } from './domain/duplication.mjs';
export { measureReverseDependencyEdges, parseLayerDeclaration, resolveLayer } from './domain/layer-declaration.mjs';
export {
  presentStandaloneWorkflow,
  readStandaloneWorkflow,
  reconcileStandaloneWorkflow,
  findStandaloneWorkflow,
  persistStandaloneWorkflow,
  captureStandaloneExecutionReceipt,
  resolveStandaloneExecutionReceipt,
  standaloneEvidenceResolvers,
  startStandaloneWorkflow,
  submitStandaloneEvidence,
  settleStandaloneTurn,
  readStandaloneSettlements,
} from './standalone/store.mjs';
export { prepareReviewSnapshot, readReviewSnapshot } from './standalone/review-snapshot.mjs';
export { openSessionReview } from './standalone/session-review.mjs';
export { observeDelivery } from './standalone/delivery-acceptance.mjs';
