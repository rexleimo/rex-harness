import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as rex from '../../src/index.mjs';
import { REQUIREMENTS_DECISION_FIXTURE } from '../fixtures/requirements-decision.mjs';
import { date, invoke, json, raw, workspace } from '../fixtures/public-transport.mjs';
import { obsoleteOrdinaryRed, reconciliationTime, recoveryReplayEvidence, standaloneSnapshot } from '../fixtures/workflow-reconciliation.mjs';

const instant = '2026-11-27T10:00:00.000Z';

test('activation start and command expose canonical host IDs, profile and provider binding resolution', (t) => {
  const root = workspace(t);
  const decision = rex.evaluateSoftwareRequest({ explicitIntent: 'grill' }).decision;
  for (const profile of rex.listProfiles()) {
    const options = { activationId: `api-activation-${profile.id}`, profile: profile.id };
    const activation = invoke(root, 'activation.start', { decision, options });
    assert.deepEqual(activation, json(rex.startActivation(decision, options)));
    assert.equal(activation.activationId, options.activationId);
    const providerBindings = [{ capabilityId: decision.capabilityId, provider: {
      id: 'host-requirements', kind: 'skill', instructionsRef: 'host/requirements.md',
    } }];
    for (const bindings of [[], providerBindings]) {
      const commandOptions = { profile: profile.id, providerBindings: bindings };
      assert.deepEqual(invoke(root, 'activation.command', { activation, options: commandOptions }),
        json(rex.nextCommand(activation, commandOptions)));
    }
    assert.equal(invoke(root, 'activation.command', { activation: { ...activation, status: 'completed' } }), null);
    const invalid = { ...activation, recipeId: 'wrong-recipe' };
    assert.throws(() => rex.nextCommand(invalid));
    assert.equal(invoke(root, 'activation.command', { activation: invalid }, false).name, 'Error');
  }
  assert.equal(invoke(root, 'activation.command', { activation: null }), null);
  assert.throws(() => rex.startActivation(decision));
  assert.equal(invoke(root, 'activation.start', { decision }, false).name, 'TypeError');
});

test('software workflows round-trip typed requirements, ordered IDs, evidence and standalone persistence', (t) => {
  const root = workspace(t);
  const params = { workflowActivationId: 'api-workflow', workItemKey: 'api-checkout',
    request: { explicitIntent: 'grill' }, activationIds: ['api-requirements'], now: date(instant) };
  const workflow = invoke(root, 'workflow.start', params);
  assert.deepEqual(workflow, json(rex.startSoftwareWorkflow({ ...params, now: new Date(instant),
    createActivationId: () => 'api-requirements' })));
  const evidence = [
    { kind: 'assumptions-recorded', refs: ['artifact:defaults'] },
    { kind: 'first-slice-identified', refs: ['artifact:checkout-slice'] },
    { kind: 'requirements-decision-recorded', refs: [REQUIREMENTS_DECISION_FIXTURE.decisionRef] },
  ];
  assert.deepEqual(invoke(root, 'evidence.validate', { command: workflow.currentCommand, evidence }),
    json(rex.validateCommandEvidence(workflow.currentCommand, evidence)));
  const options = { requirementsDecision: REQUIREMENTS_DECISION_FIXTURE, activationIds: ['api-test-design'], now: date(instant) };
  const advanced = invoke(root, 'workflow.advance', { workflow, evidence, options });
  const expected = rex.advanceSoftwareWorkflow(workflow, evidence, {
    ...options, now: new Date(instant), createActivationId: () => 'api-test-design',
  });
  assert.deepEqual(advanced, json(expected));
  assert.equal(advanced.workflow.requirementsDecision.readiness.status, 'ready');
  assert.equal(advanced.workflow.currentCommand.provider.id, 'rex-test-design');
  assert.deepEqual(invoke(root, 'workflow.persist', { workflow: advanced.workflow }), json(expected.workflow));
  const selectors = { workflowActivationId: workflow.workflowActivationId };
  assert.deepEqual(invoke(root, 'workflow.read', selectors), json(rex.readStandaloneWorkflow({ rootDir: root, ...selectors })));
  assert.deepEqual(invoke(root, 'workflow.find', { activationId: 'api-test-design' }),
    json(rex.findStandaloneWorkflow({ rootDir: root, activationId: 'api-test-design' })));
});

test('standalone submissions preserve canonical token rotation and reject stale token replay', (t) => {
  const root = workspace(t);
  const started = invoke(root, 'workflow.standalone.start', { workItemKey: 'tokens', request: { explicitIntent: 'grill' },
    workflowActivationId: 'api-tokens', activationIds: ['api-token-activation'], now: date(instant) });
  const params = { activationId: started.command.activationId, commandToken: started.command.executionToken,
    evidence: [{ kind: 'assumptions-recorded', refs: ['artifact:defaults'] }], now: date(instant) };
  const submitted = invoke(root, 'workflow.submit', params);
  assert.notEqual(submitted.command.executionToken, started.command.executionToken);
  const error = invoke(root, 'workflow.submit', params, false);
  assert.equal(error.name, 'Error');
  assert.doesNotMatch(error.message, new RegExp(params.commandToken, 'u'));
  const saved = invoke(root, 'workflow.read', { workItemKey: 'tokens' });
  assert.equal(saved.command.executionToken, submitted.command.executionToken);
  const journal = readFileSync(path.join(root, '.rex-harness/evidence/api-tokens.ndjson'), 'utf8').trim().split('\n');
  assert.equal(journal.length, 1);
});

test('workflow.submit JSON rejects a recovery-consumed token after workflow.persist restores old JSON', (t) => {
  const rootDir = workspace(t);
  const fixture = obsoleteOrdinaryRed(rootDir);
  const command = fixture.workflow.currentCommand;
  invoke(rootDir, 'workflow.reconcile', { workItemKey: 'reconciliation', commandToken: command.executionToken });
  invoke(rootDir, 'workflow.persist', { workflow: fixture.workflow });
  assert.equal(invoke(rootDir, 'workflow.read', { workItemKey: 'reconciliation' }).command.executionToken, command.executionToken);
  const before = standaloneSnapshot(rootDir);
  const result = raw(rootDir, JSON.stringify({ schemaVersion: 1, operation: 'workflow.submit', params: {
    activationId: command.activationId, commandToken: command.executionToken, evidence: recoveryReplayEvidence(fixture),
  } }));
  assert.equal(result.status, 1);
  assert.equal(result.envelope.ok, false);
  assert.equal(result.envelope.operation, 'workflow.submit');
  assert.equal(result.envelope.error.name, 'Error');
  assert.equal(result.stdout.includes(command.executionToken), false);
  assert.deepEqual(standaloneSnapshot(rootDir), before);
});

test('workflow.reconcile matches canonical JS selection, persists a sealed Command and rejects replay', (t) => {
  const rootDir = workspace(t);
  const fixture = obsoleteOrdinaryRed(rootDir);
  const params = { workflowActivationId: fixture.workflow.workflowActivationId,
    commandToken: fixture.workflow.currentCommand.executionToken, now: date(reconciliationTime) };
  const before = standaloneSnapshot(rootDir);
  const actual = invoke(rootDir, 'workflow.reconcile', params);
  const canonical = rex.reconcileSoftwareWorkflow(fixture.workflow, {
    resolveReceipt: fixture.resolveReceipt, now: new Date(reconciliationTime),
    createActivationId: () => actual.command.activationId,
  });
  const sealed = { ...canonical.workflow,
    currentCommand: { ...canonical.workflow.currentCommand, executionToken: actual.command.executionToken } };
  assert.deepEqual(actual, json({ ...rex.presentStandaloneWorkflow(sealed, {
    stateRoot: path.join(rootDir, '.rex-harness'), outcome: 'reconciled',
  }), reconciliation: canonical.reconciliation }));
  assert.notEqual(actual.command.executionToken, params.commandToken);
  assert.equal(actual.command.capabilityId, rex.CAPABILITY.REVIEW_STANDARDS_SPEC);
  assert.deepEqual(invoke(rootDir, 'workflow.read', { workItemKey: 'reconciliation' }).workflow, actual.workflow);
  const after = standaloneSnapshot(rootDir);
  assert.equal(invoke(rootDir, 'workflow.reconcile', params, false).name, 'Error');
  assert.equal(invoke(rootDir, 'workflow.reconcile', { ...params, commandToken: fixture.designToken }, false).name, 'Error');
  for (const extra of [{ rootDir }, { resolveReceipt: 'callback' }, { evidence: [] }, { testabilityDecision: fixture.workflow.testabilityDecision }]) {
    assert.equal(invoke(rootDir, 'workflow.reconcile', { ...params, ...extra }, false).code, 'ERR_REX_API_SHAPE');
  }
  assert.deepEqual(standaloneSnapshot(rootDir), after);
  assert.ok(after['evidence/historical-workflow.ndjson'].startsWith(before['evidence/historical-workflow.ndjson']));
});

test('workflow.reconcile keeps ordinary unfinished TDD an exact JS/JSON no-op', (t) => {
  const rootDir = workspace(t);
  const fixture = obsoleteOrdinaryRed(rootDir);
  const workflow = { ...fixture.workflow, completedCapabilities: [], activationHistory: [], stepIndex: 0 };
  rex.persistStandaloneWorkflow({ rootDir, workflow });
  const params = { workItemKey: 'reconciliation', commandToken: workflow.currentCommand.executionToken };
  const before = standaloneSnapshot(rootDir);
  assert.deepEqual(invoke(rootDir, 'workflow.reconcile', params), json(rex.reconcileStandaloneWorkflow({ rootDir, ...params })));
  assert.deepEqual(standaloneSnapshot(rootDir), before);
});

test('workflow.reconcile rejects missing local receipts, wrong commands and nonempty active evidence through JSON', (t) => {
  const rootDir = workspace(t);
  const fixture = obsoleteOrdinaryRed(rootDir);
  const params = { workItemKey: 'reconciliation', commandToken: fixture.workflow.currentCommand.executionToken };
  for (const stage of ['red', 'green', 'strength']) {
    const file = path.join(rootDir, '.rex-harness/receipts', `${fixture.receipts[stage].receipt.receiptId}.json`);
    const contents = readFileSync(file, 'utf8');
    rmSync(file);
    const before = standaloneSnapshot(rootDir);
    assert.equal(invoke(rootDir, 'workflow.reconcile', params, false).name, 'Error');
    assert.deepEqual(standaloneSnapshot(rootDir), before);
    writeFileSync(file, contents);
  }
  const unrelated = rex.captureStandaloneExecutionReceipt({ rootDir, executable: process.execPath, args: ['-e', 'process.exit(0)'] });
  const wrongCommand = structuredClone(fixture.workflow);
  wrongCommand.activationHistory.find((entry) => entry.capabilityId === rex.CAPABILITY.TESTING_STRICT_TDD)
    .evidence.find((entry) => entry.kind === 'passing-test-observed').refs = [unrelated.ref];
  const partial = { ...fixture.workflow, currentActivation: { ...fixture.workflow.currentActivation,
    evidence: [{ kind: 'red-failure-reason-recorded', refs: ['artifact:accepted-partial'] }] } };
  for (const workflow of [wrongCommand, partial]) {
    rex.persistStandaloneWorkflow({ rootDir, workflow });
    const before = standaloneSnapshot(rootDir);
    assert.equal(invoke(rootDir, 'workflow.reconcile', params, false).name, 'Error');
    assert.deepEqual(standaloneSnapshot(rootDir), before);
  }
});

test('workflow.advance transports typed testability and resolves its actual failing receipt locally', (t) => {
  const root = workspace(t);
  const request = { explicitIntent: 'implement', requirementsDecision: REQUIREMENTS_DECISION_FIXTURE };
  const workflow = invoke(root, 'workflow.start', { workflowActivationId: 'typed-testability',
    workItemKey: 'typed-testability', request, activationIds: ['api-test-design'], now: date(instant) });
  const scopeEvidence = ['test-scope-contract-recorded', 'acceptance-test-mapping-recorded', 'test-seam-recorded']
    .map((kind) => ({ kind, refs: [`artifact:${kind}`] }));
  const deciding = invoke(root, 'workflow.advance', { workflow, evidence: scopeEvidence, options: { now: date(instant) } }).workflow;
  const receipt = rex.captureStandaloneExecutionReceipt({ rootDir: root, executable: process.execPath, args: ['-e', 'process.exit(1)'] });
  const testabilityDecision = { kind: 'behavior-delta', decisionRef: 'artifact:api-testability', redCandidate: {
    publicEntry: 'Public Node executable', setup: 'Run exit scenario', command: receipt.receipt.command,
    expected: 'Exit zero', observed: 'Exit one', failureReason: 'Requested success behavior absent', receiptRef: receipt.ref,
  } };
  const evidence = [{ kind: 'testability-decision-recorded', refs: [testabilityDecision.decisionRef, receipt.ref] }];
  const options = { testabilityDecision, now: date(instant), activationIds: ['api-tdd'] };
  const expected = rex.advanceSoftwareWorkflow(deciding, evidence, { ...options, now: new Date(instant),
    createActivationId: () => 'api-tdd', resolveReceipt: (ref) => rex.resolveStandaloneExecutionReceipt({ rootDir: root, ref }) });
  const actual = invoke(root, 'workflow.advance', { workflow: deciding, evidence, options });
  assert.deepEqual(actual, json(expected));
  assert.equal(actual.workflow.testabilityDecision.kind, 'behavior-delta');
  assert.equal(actual.workflow.currentActivation.stageId, 'red');
  assert.deepEqual(invoke(root, 'workflow.expected-command', { workflow: actual.workflow }),
    json(rex.expectedScenarioCommandForWorkflow(actual.workflow)));
  assert.deepEqual(invoke(root, 'workflow.expected-command', { workflow: actual.workflow }), receipt.receipt.command);
});

test('workflow.expected-command preserves hardening, non-scenario and invalid legacy behavior', (t) => {
  const root = workspace(t);
  const workflow = rex.startSoftwareWorkflow({ request: { explicitIntent: 'read-only' } });
  assert.equal(invoke(root, 'workflow.expected-command', { workflow }), rex.expectedScenarioCommandForWorkflow(workflow));
  const command = { executable: process.execPath, args: ['-e', 'process.exit(0)'], cwd: root };
  const hardening = { ...workflow, currentActivation: rex.startActivation({ capabilityId: rex.CAPABILITY.TESTING_HARDENING },
    { activationId: 'api-hardening' }), testabilityDecision: { kind: 'behavior-preserving-hardening',
    decisionRef: 'artifact:api-baseline', baseline: { publicEntry: 'Public Node executable', setup: 'None', command,
      expected: 'Exit zero', observed: 'Exit zero', receiptRef: 'receipt:baseline-observed' } } };
  assert.deepEqual(invoke(root, 'workflow.expected-command', { workflow: hardening }),
    json(rex.expectedScenarioCommandForWorkflow(hardening)));
  assert.deepEqual(invoke(root, 'workflow.expected-command', { workflow: hardening }), command);
  const later = { ...hardening, currentActivation: { ...hardening.currentActivation, stageId: 'verify-invariants' } };
  assert.equal(invoke(root, 'workflow.expected-command', { workflow: later }), rex.expectedScenarioCommandForWorkflow(later));
  const legacy = { ...hardening, testabilityDecision: { ...hardening.testabilityDecision,
    baseline: { ...hardening.testabilityDecision.baseline, command: 'node --test' } } };
  assert.throws(() => rex.expectedScenarioCommandForWorkflow(legacy));
  assert.equal(invoke(root, 'workflow.expected-command', { workflow: legacy }, false).name, 'Error');
});

test('local receipt resolution binds delivery and evidence validation to the CLI workspace', (t) => {
  const root = workspace(t);
  const otherRoot = workspace(t);
  const observed = rex.captureStandaloneExecutionReceipt({ rootDir: root, executable: process.execPath,
    args: ['-e', 'process.exit(0)'] });
  const scenario = { publicEntry: 'Public Node executable', setup: 'No setup', command: observed.receipt.command,
    expected: 'Exit zero', observed: 'Exited zero', receiptRef: observed.ref };
  const input = { workItemKey: 'delivery', baseline: scenario, features: [{ id: 'checkout', acceptance: 'Exit zero',
    verificationScenario: scenario }] };
  const resolveReceipt = (ref) => rex.resolveStandaloneExecutionReceipt({ rootDir: root, ref });
  const started = invoke(root, 'delivery.start', { input });
  assert.deepEqual(started, json(rex.startLongRunningDelivery(input, { resolveReceipt })));
  assert.equal(invoke(otherRoot, 'delivery.start', { input }, false).name, 'Error');
  const evidence = { kind: 'feature-verification-observed', featureId: 'checkout', receiptRef: observed.ref };
  assert.deepEqual(invoke(root, 'delivery.advance', { ledger: started.ledger, evidence }),
    json(rex.advanceLongRunningDelivery(started.ledger, evidence, { resolveReceipt })));
  const invalid = { ...evidence, receiptRef: 'receipt:unknown' };
  assert.equal(invoke(root, 'delivery.advance', { ledger: started.ledger, evidence: invalid }).decision.kind, 'blocked');
  const command = { expectedEvidence: ['passing-test-observed'] };
  const items = [{ kind: 'passing-test-observed', refs: [observed.ref] }];
  assert.deepEqual(invoke(root, 'evidence.validate', { command, evidence: items, expectedScenarioCommand: scenario.command }),
    json(rex.validateCommandEvidence(command, items, { resolveReceipt, expectedScenarioCommand: scenario.command })));
  invoke(otherRoot, 'evidence.validate', { command, evidence: items }, false);
  invoke(root, 'evidence.validate', { command, evidence: items,
    expectedScenarioCommand: { ...scenario.command, args: ['-e', 'process.exit(1)'] } }, false);
});

test('projection.install keeps public custom targetRoot semantics and managed conflict handling', (t) => {
  const root = workspace(t);
  const otherRoot = workspace(t);
  const targetRoot = path.join(otherRoot, 'custom-skills');
  const actual = invoke(root, 'projection.install', { client: 'codex', targetRoot });
  const expected = rex.installClientProjection({ rootDir: root, client: 'codex', targetRoot });
  assert.equal(actual.skillRoot, expected.skillRoot);
  assert.deepEqual(actual.installed, expected.skipped);
  assert.deepEqual(invoke(root, 'projection.install', { client: 'codex', targetRoot }), json(expected));
});
