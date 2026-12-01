import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import * as rex from '../../src/index.mjs';
import { REQUIREMENTS_DECISION_FIXTURE } from './requirements-decision.mjs';

export const reconciliationTime = '2026-11-27T12:00:00.000Z';
const now = new Date(reconciliationTime);
const artifact = (kind) => ({ kind, refs: [`artifact:${kind}`] });

export function standaloneSnapshot(rootDir) {
  const stateRoot = path.join(rootDir, '.rex-harness');
  function files(directory, prefix = '') {
    return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const file = path.join(directory, entry.name);
      return entry.isDirectory() ? files(file, relative) : [[relative, readFileSync(file, 'utf8')]];
    });
  }
  return Object.fromEntries(files(stateRoot));
}

/** 所有成功回执均由真实子进程捕获；只在独立临时工作区模拟旧版本的误发 RED。 */
export function obsoleteOrdinaryRed(rootDir) {
  writeFileSync(path.join(rootDir, 'scenario.cjs'), "process.exit(require('node:fs').existsSync('implemented') ? 0 : 1);\n");
  const capture = () => rex.captureStandaloneExecutionReceipt({ rootDir, executable: process.execPath, args: ['scenario.cjs'], now });
  const red = capture();
  const testabilityDecision = {
    kind: 'behavior-delta', decisionRef: 'artifact:reconciliation-testability',
    redCandidate: {
      publicEntry: 'Public scenario executable', setup: 'Implementation marker absent', command: red.receipt.command,
      expected: 'Exit zero after implementation', observed: 'Exited one before implementation',
      failureReason: 'Requested public success behavior is absent', receiptRef: red.ref,
    },
  };
  let result = rex.startStandaloneWorkflow({
    rootDir, workItemKey: 'reconciliation', workflowActivationId: 'historical-workflow', now,
    request: {
      explicitIntent: 'implement', requirementsDecision: REQUIREMENTS_DECISION_FIXTURE,
      observations: [{ kind: rex.OBSERVATION.HIGH_RISK_BOUNDARY, evidenceRefs: ['artifact:high-risk-boundary'] }],
    },
    createActivationId: () => 'test-design',
  });
  function submit(evidence, options = {}) {
    result = rex.submitStandaloneEvidence({ rootDir, activationId: result.command.activationId,
      commandToken: result.command.executionToken, evidence, now, ...options });
    assert.equal(result.blockedReason, undefined);
    return result;
  }
  submit(result.command.expectedEvidence.map(artifact));
  const designToken = result.command.executionToken;
  submit([{ kind: 'testability-decision-recorded', refs: [testabilityDecision.decisionRef, red.ref] }], { testabilityDecision });
  assert.equal(result.command.capabilityId, rex.CAPABILITY.TESTING_STRICT_TDD);
  submit([{ kind: 'failing-test-observed', refs: [red.ref] }, artifact('red-failure-reason-recorded')]);
  writeFileSync(path.join(rootDir, 'implemented'), 'requested public behavior implemented\n');
  const green = capture();
  submit([{ kind: 'passing-test-observed', refs: [green.ref] }, artifact('implementation-diff-recorded')]);
  const refactor = capture();
  const strength = capture();
  submit([
    { kind: 'refactor-check-recorded', refs: [refactor.ref] },
    { kind: 'test-strength-check-recorded', refs: [strength.ref] }, artifact('test-diff-review-recorded'),
  ]);
  assert.equal(result.command.capabilityId, rex.CAPABILITY.REVIEW_STANDARDS_SPEC);
  const review = result.workflow;
  const activation = rex.startActivation({ capabilityId: rex.CAPABILITY.TESTING_TDD, reasonCode: 'historical-selection' }, { activationId: 'obsolete-red' });
  const workflow = {
    ...review, currentActivation: activation,
    currentCommand: { ...rex.nextCommand(activation), executionToken: review.currentCommand.executionToken },
    currentCapabilityId: activation.capabilityId, phaseId: 'delivery',
  };
  rex.persistStandaloneWorkflow({ rootDir, workflow });
  return {
    rootDir, workflow, review, designToken, receipts: { red, green, refactor, strength },
    resolveReceipt: (ref) => rex.resolveStandaloneExecutionReceipt({ rootDir, ref }),
    journalPath: path.join(rootDir, '.rex-harness/evidence/historical-workflow.ndjson'),
  };
}

export function recoveryReplayEvidence(fixture) {
  return [
    { kind: 'failing-test-observed', refs: [fixture.receipts.red.ref] },
    { kind: 'red-failure-reason-recorded', refs: ['artifact:rollback-replay-reason'] },
  ];
}

export function recoveryReplayTurn(fixture, iteration = 1) {
  const commandToken = fixture.workflow.currentCommand.executionToken;
  const bare = {
    kind: 'rex.turn-result.v1',
    turnKey: { workflowActivationId: fixture.workflow.workflowActivationId, iteration },
    outcome: 'validated_progress', failureKind: 'none', bypass: false, commandToken,
    selfReport: { progressMade: true, blockedReason: '', summary: 'Observed scenario RED' },
    evidence: recoveryReplayEvidence(fixture),
  };
  return rex.normalizeTurnResult({ ...bare, effectRef: rex.deriveEffectRef({ executionToken: commandToken, turnResult: bare }) });
}

/** 仅回滚临时测试工作区的工作流 JSON；保留恢复日志，复现已消费 token 的跨入口重放。 */
export function rollbackRecoveredWorkflow(rootDir) {
  const fixture = obsoleteOrdinaryRed(rootDir);
  rex.reconcileStandaloneWorkflow({ rootDir, workItemKey: fixture.workflow.workItemKey,
    commandToken: fixture.workflow.currentCommand.executionToken });
  rex.persistStandaloneWorkflow({ rootDir, workflow: fixture.workflow });
  return fixture;
}
