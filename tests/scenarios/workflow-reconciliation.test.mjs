import assert from 'node:assert/strict';
import test from 'node:test';

import * as rex from '../../src/index.mjs';
import { workspace } from '../fixtures/public-transport.mjs';
import { obsoleteOrdinaryRed, reconciliationTime, standaloneSnapshot } from '../fixtures/workflow-reconciliation.mjs';

test('canonical reconciliation replaces only obsolete ordinary RED without settling or rewriting history', (t) => {
  const rootDir = workspace(t);
  const fixture = obsoleteOrdinaryRed(rootDir);
  const before = standaloneSnapshot(rootDir);
  const options = { resolveReceipt: fixture.resolveReceipt, now: new Date(reconciliationTime), createActivationId: () => 'recovered-review' };
  const recovered = rex.reconcileSoftwareWorkflow(fixture.workflow, options);
  assert.equal(recovered.outcome, 'reconciled');
  assert.equal(recovered.workflow.currentCapabilityId, rex.CAPABILITY.REVIEW_STANDARDS_SPEC);
  assert.equal(recovered.workflow.currentActivation.activationId, 'recovered-review');
  assert.deepEqual(recovered.workflow.currentCommand, rex.nextCommand(recovered.workflow.currentActivation));
  for (const key of ['workflowActivationId', 'workItemKey', 'request', 'profile', 'createdAt', 'completedCapabilities',
    'activationHistory', 'testabilityDecision', 'requirementsDecision', 'stepIndex']) {
    assert.deepEqual(recovered.workflow[key], fixture.workflow[key], key);
  }
  assert.equal(recovered.workflow.completedCapabilities.includes(rex.CAPABILITY.TESTING_TDD), false);
  assert.equal(recovered.workflow.activationHistory.some((entry) => entry.activationId === 'obsolete-red'), false);
  assert.equal(recovered.workflow.facts.some((fact) => fact.kind === rex.FACT.HONEST_RED_CANDIDATE), false);
  assert.equal(recovered.reconciliation.supersededActivationId, 'obsolete-red');
  assert.deepEqual(standaloneSnapshot(rootDir), before, 'pure domain operation must not persist');
  assert.throws(() => rex.reconcileSoftwareWorkflow(fixture.workflow, { ...options, createActivationId: () => 'obsolete-red' }), /fresh canonical activation/u);
  assert.throws(() => rex.reconcileSoftwareWorkflow(fixture.workflow, { ...options, createActivationId: () => 'test-design' }), /fresh canonical activation/u);
});

test('reconciliation leaves ordinary unfinished TDD and unrelated workflows unchanged', (t) => {
  const fixture = obsoleteOrdinaryRed(workspace(t));
  const plain = { ...fixture.workflow,
    completedCapabilities: fixture.workflow.completedCapabilities.filter((id) => id !== rex.CAPABILITY.TESTING_STRICT_TDD),
    activationHistory: fixture.workflow.activationHistory.filter((entry) => entry.capabilityId !== rex.CAPABILITY.TESTING_STRICT_TDD) };
  const unchanged = rex.reconcileSoftwareWorkflow(plain);
  assert.equal(unchanged.outcome, 'unchanged');
  assert.equal(unchanged.workflow, plain);
  const other = rex.reconcileSoftwareWorkflow(fixture.review);
  assert.equal(other.outcome, 'unchanged');
  assert.equal(other.workflow, fixture.review);
  assert.throws(() => rex.reconcileSoftwareWorkflow(null), /requires a rex software workflow/u);
});
