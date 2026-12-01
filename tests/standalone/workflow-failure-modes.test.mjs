import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { appendFileSync, readFileSync, rmSync } from 'node:fs';

import {
  readStandaloneWorkflow,
  reconcileStandaloneWorkflow,
  persistStandaloneWorkflow,
  captureStandaloneExecutionReceipt,
  startStandaloneWorkflow,
  submitStandaloneEvidence,
} from '../../src/index.mjs';
import { workspace } from '../fixtures/public-transport.mjs';
import { obsoleteOrdinaryRed, reconciliationTime, recoveryReplayEvidence, rollbackRecoveredWorkflow, standaloneSnapshot } from '../fixtures/workflow-reconciliation.mjs';

async function withRoot(prefix, run) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    await run(rootDir);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
}

function startRequirements(rootDir, workItemKey = 'checkout') {
  return startStandaloneWorkflow({
    rootDir,
    workItemKey,
    workflowActivationId: `workflow-${workItemKey}`,
    request: { message: 'Clarify acceptance criteria before implementing checkout.', explicitIntent: 'grill' },
  });
}

test('standalone start rejects an existing work item and preserves the resumable workflow', async () => {
  await withRoot('rex-existing-', async (rootDir) => {
    const started = startRequirements(rootDir);

    assert.throws(
      () => startRequirements(rootDir),
      /already exists: checkout; use resume/u,
    );
    const resumed = readStandaloneWorkflow({ rootDir, workItemKey: 'checkout' });
    assert.equal(resumed.workflow.workflowActivationId, started.workflow.workflowActivationId);
    assert.equal(
      resumed.workflow.currentCommand.executionToken,
      started.workflow.currentCommand.executionToken,
    );
  });
});

test('standalone Evidence rejects activation mismatch, unexpected kinds, and placeholders', async () => {
  await withRoot('rex-invalid-evidence-', async (rootDir) => {
    const started = startRequirements(rootDir);
    const command = started.workflow.currentCommand;

    assert.throws(
      () => submitStandaloneEvidence({
        rootDir,
        activationId: 'activation-other',
        commandToken: command.executionToken,
        evidence: [{ kind: 'acceptance-criteria-recorded', refs: ['artifact:requirements'] }],
      }),
      /activation not found/u,
    );
    assert.throws(
      () => submitStandaloneEvidence({
        rootDir,
        activationId: command.activationId,
        commandToken: command.executionToken,
        evidence: [{ kind: 'passing-test-observed', refs: ['command:test'] }],
      }),
      /unexpected rex evidence kind/u,
    );
    assert.throws(
      () => submitStandaloneEvidence({
        rootDir,
        activationId: command.activationId,
        commandToken: command.executionToken,
        evidence: [{ kind: 'acceptance-criteria-recorded', refs: ['artifact:TODO'] }],
      }),
      /invalid or placeholder ref/u,
    );
  });
});

test('accepted partial Evidence rotates the token and blocks replay without duplicating the journal', async () => {
  await withRoot('rex-replay-', async (rootDir) => {
    const started = startRequirements(rootDir);
    const command = started.workflow.currentCommand;
    const partial = submitStandaloneEvidence({
      rootDir,
      activationId: command.activationId,
      commandToken: command.executionToken,
      evidence: [{ kind: 'acceptance-criteria-recorded', refs: ['artifact:requirements'] }],
    });

    assert.notEqual(partial.workflow.currentCommand.executionToken, command.executionToken);
    assert.throws(
      () => submitStandaloneEvidence({
        rootDir,
        activationId: command.activationId,
        commandToken: command.executionToken,
        evidence: [{ kind: 'non-goals-recorded', refs: ['artifact:requirements'] }],
      }),
      /current Command token/u,
    );

    const [journalName] = await readdir(path.join(rootDir, '.rex-harness', 'evidence'));
    const journal = await readFile(
      path.join(rootDir, '.rex-harness', 'evidence', journalName),
      'utf8',
    );
    assert.equal(journal.trim().split(/\r?\n/u).length, 1);
  });
});

test('corrupted activation state fails closed instead of creating or resuming a replacement workflow', async () => {
  await withRoot('rex-corrupt-', async (rootDir) => {
    startRequirements(rootDir);
    const activationDir = path.join(rootDir, '.rex-harness', 'activations');
    const [activationName] = await readdir(activationDir);
    await writeFile(path.join(activationDir, activationName), '{not-json\n', 'utf8');

    assert.throws(
      () => readStandaloneWorkflow({ rootDir, workItemKey: 'checkout' }),
      /invalid rex standalone state/u,
    );
    assert.throws(
      () => startRequirements(rootDir),
      /invalid rex standalone state/u,
    );
  });
});

test('persisted reconciliation seals a fresh review Command and appends one separate recovery event', (t) => {
  const rootDir = workspace(t);
  const fixture = obsoleteOrdinaryRed(rootDir);
  const before = standaloneSnapshot(rootDir);
  const args = { rootDir, workItemKey: fixture.workflow.workItemKey,
    commandToken: fixture.workflow.currentCommand.executionToken, now: new Date(reconciliationTime) };
  const result = reconcileStandaloneWorkflow(args);
  assert.equal(result.outcome, 'reconciled');
  assert.equal(result.command.capabilityId, fixture.review.currentCapabilityId);
  assert.notEqual(result.command.activationId, fixture.workflow.currentActivation.activationId);
  assert.notEqual(result.command.executionToken, args.commandToken);
  assert.deepEqual(result.workflow.activationHistory, fixture.workflow.activationHistory);
  assert.deepEqual(result.workflow.completedCapabilities, fixture.workflow.completedCapabilities);
  const after = standaloneSnapshot(rootDir);
  for (const key of Object.keys(before).filter((key) => key.startsWith('receipts/'))) assert.equal(after[key], before[key]);
  const journalBefore = before['evidence/historical-workflow.ndjson'];
  const journalAfter = after['evidence/historical-workflow.ndjson'];
  assert.equal(journalAfter.slice(0, journalBefore.length), journalBefore);
  const rows = journalAfter.slice(journalBefore.length).trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'rex.standalone-workflow-reconciliation.v1');
  assert.equal(rows[0].reason, 'obsolete-ordinary-red-after-completed-strict-tdd');
  assert.equal(rows[0].supersededActivationId, 'obsolete-red');
  assert.equal(rows[0].nextActivationId, result.command.activationId);
  assert.match(rows[0].commandTokenFingerprint, /^[0-9a-f]{64}$/u);
  assert.equal(rows[0].evidence, undefined);
  assert.equal(journalAfter.includes(args.commandToken), false);
  assert.equal(journalAfter.includes(result.command.executionToken), false);
  assert.throws(() => reconcileStandaloneWorkflow(args), /current Command token/u);
  assert.throws(() => submitStandaloneEvidence({ rootDir, activationId: result.command.activationId,
    commandToken: args.commandToken, evidence: [{ kind: 'review-verdict-recorded', refs: ['artifact:review'] }] }), /current Command token/u);
  assert.deepEqual(standaloneSnapshot(rootDir), after);
  persistStandaloneWorkflow({ rootDir, workflow: fixture.workflow });
  const rolledBack = standaloneSnapshot(rootDir);
  assert.throws(() => reconcileStandaloneWorkflow(args), /already consumed/u);
  assert.deepEqual(standaloneSnapshot(rootDir), rolledBack);
});

test('evidence submission rejects a recovery-consumed token after workflow JSON rollback', (t) => {
  const rootDir = workspace(t);
  const fixture = rollbackRecoveredWorkflow(rootDir);
  const command = fixture.workflow.currentCommand;
  const before = standaloneSnapshot(rootDir);
  assert.equal(readStandaloneWorkflow({ rootDir, workItemKey: 'reconciliation' }).command.executionToken, command.executionToken);
  assert.throws(() => submitStandaloneEvidence({
    rootDir, activationId: command.activationId, commandToken: command.executionToken,
    evidence: recoveryReplayEvidence(fixture),
  }), /already consumed/u);
  assert.deepEqual(standaloneSnapshot(rootDir), before, 'rejected submit must preserve state, receipts and evidence journal byte-for-byte');
});

test('reconciliation rejects stale tokens and malformed or mismatched history without any persisted mutation', (t) => {
  const rootDir = workspace(t);
  const fixture = obsoleteOrdinaryRed(rootDir);
  const original = fixture.workflow;
  const args = { rootDir, workflowActivationId: original.workflowActivationId, commandToken: original.currentCommand.executionToken };
  const strictIndex = original.activationHistory.findIndex((entry) => entry.capabilityId.includes('strict-tdd'));
  function mutateStrict(patch) {
    const workflow = structuredClone(original);
    Object.assign(workflow.activationHistory[strictIndex], patch(workflow.activationHistory[strictIndex]));
    return workflow;
  }
  const cases = [
    ['nonempty active evidence', { ...original, currentActivation: { ...original.currentActivation,
      evidence: [{ kind: 'red-failure-reason-recorded', refs: ['artifact:accepted-partial'] }] } }],
    ['completed active stage', { ...original, currentActivation: { ...original.currentActivation, completedStages: ['red'] } }],
    ['wrong current command', { ...original, currentCommand: { ...original.currentCommand, activationId: 'wrong-activation' } }],
    ['incomplete current contract', { ...original, currentCommand: { ...original.currentCommand, expectedEvidence: ['failing-test-observed'] } }],
    ['missing strict history', { ...original, activationHistory: original.activationHistory.filter((_, index) => index !== strictIndex) }],
    ['incomplete strict stages', mutateStrict(() => ({ completedStages: ['red', 'green'] }))],
    ['wrong strict recipe', mutateStrict(() => ({ recipeId: 'wrong-recipe' }))],
    ['wrong scenario provenance', mutateStrict(() => ({ triggerEvidenceRefs: ['artifact:other-scenario'] }))],
    ['missing strength evidence', mutateStrict((strict) => ({ evidence: strict.evidence.filter((entry) => entry.kind !== 'test-strength-check-recorded') }))],
    ['legacy unbound scenario', { ...original, testabilityDecision: { ...original.testabilityDecision,
      redCandidate: { ...original.testabilityDecision.redCandidate, command: 'node scenario.cjs' } } }],
  ];
  for (const [name, workflow] of cases) {
    persistStandaloneWorkflow({ rootDir, workflow });
    const before = standaloneSnapshot(rootDir);
    assert.throws(() => reconcileStandaloneWorkflow(args), undefined, name);
    assert.deepEqual(standaloneSnapshot(rootDir), before, name);
  }
  persistStandaloneWorkflow({ rootDir, workflow: original });
  const before = standaloneSnapshot(rootDir);
  for (const commandToken of [undefined, '', 'wrong-token', fixture.designToken]) {
    assert.throws(() => reconcileStandaloneWorkflow({ ...args, commandToken }), /current Command token/u);
  }
  assert.throws(() => reconcileStandaloneWorkflow({ ...args, workItemKey: 'other-work-item' }), /selector mismatch/u);
  assert.deepEqual(standaloneSnapshot(rootDir), before);
});

test('reconciliation requires actual local RED, GREEN, refactor and strength receipts for the frozen scenario', async (t) => {
  for (const stage of ['red', 'green', 'refactor', 'strength']) {
    await t.test(`missing ${stage} receipt`, (t) => {
      const rootDir = workspace(t);
      const fixture = obsoleteOrdinaryRed(rootDir);
      rmSync(path.join(rootDir, '.rex-harness/receipts', `${fixture.receipts[stage].receipt.receiptId}.json`));
      const before = standaloneSnapshot(rootDir);
      assert.throws(() => reconcileStandaloneWorkflow({ rootDir, workItemKey: 'reconciliation',
        commandToken: fixture.workflow.currentCommand.executionToken }), /unknown execution receipt/u);
      assert.deepEqual(standaloneSnapshot(rootDir), before);
    });
  }
  await t.test('wrong actual command receipt', (t) => {
    const rootDir = workspace(t);
    const fixture = obsoleteOrdinaryRed(rootDir);
    const unrelated = captureStandaloneExecutionReceipt({ rootDir, executable: process.execPath, args: ['-e', 'process.exit(0)'] });
    const workflow = structuredClone(fixture.workflow);
    workflow.activationHistory.find((entry) => entry.capabilityId.includes('strict-tdd'))
      .evidence.find((entry) => entry.kind === 'passing-test-observed').refs = [unrelated.ref];
    persistStandaloneWorkflow({ rootDir, workflow });
    const before = standaloneSnapshot(rootDir);
    assert.throws(() => reconcileStandaloneWorkflow({ rootDir, workItemKey: 'reconciliation',
      commandToken: workflow.currentCommand.executionToken }), /does not match the declared scenario command/u);
    assert.deepEqual(standaloneSnapshot(rootDir), before);
  });
  await t.test('a valid receipt cannot hide a later command or exit-code mismatch', (t) => {
    const rootDir = workspace(t);
    const fixture = obsoleteOrdinaryRed(rootDir);
    const unrelated = captureStandaloneExecutionReceipt({ rootDir, executable: process.execPath, args: ['-e', 'process.exit(0)'] });
    for (const badRef of [unrelated.ref, fixture.receipts.red.ref]) {
      const workflow = structuredClone(fixture.workflow);
      workflow.activationHistory.find((entry) => entry.capabilityId.includes('strict-tdd'))
        .evidence.find((entry) => entry.kind === 'test-strength-check-recorded').refs.push(badRef);
      persistStandaloneWorkflow({ rootDir, workflow });
      const before = standaloneSnapshot(rootDir);
      assert.throws(() => reconcileStandaloneWorkflow({ rootDir, workItemKey: 'reconciliation',
        commandToken: workflow.currentCommand.executionToken }));
      assert.deepEqual(standaloneSnapshot(rootDir), before);
    }
  });
});

test('plain unfinished TDD is an exact persisted no-op and journaled active evidence forbids recovery', (t) => {
  const rootDir = workspace(t);
  const fixture = obsoleteOrdinaryRed(rootDir);
  const original = fixture.workflow;
  const plain = { ...original, completedCapabilities: [], activationHistory: [], stepIndex: 0 };
  persistStandaloneWorkflow({ rootDir, workflow: plain });
  const before = standaloneSnapshot(rootDir);
  const result = reconcileStandaloneWorkflow({ rootDir, workItemKey: 'reconciliation', commandToken: plain.currentCommand.executionToken });
  assert.equal(result.outcome, 'unchanged');
  assert.deepEqual(result.workflow, plain);
  assert.deepEqual(standaloneSnapshot(rootDir), before);
  persistStandaloneWorkflow({ rootDir, workflow: original });
  appendFileSync(fixture.journalPath, `${JSON.stringify({ schemaVersion: 1, kind: 'rex.standalone-evidence.v1',
    activationId: 'obsolete-red', evidence: [{ kind: 'red-failure-reason-recorded', refs: ['artifact:prior-attempt'] }] })}\n`);
  const journaled = standaloneSnapshot(rootDir);
  assert.throws(() => reconcileStandaloneWorkflow({ rootDir, workItemKey: 'reconciliation',
    commandToken: original.currentCommand.executionToken }), /without journaled evidence/u);
  assert.deepEqual(standaloneSnapshot(rootDir), journaled);
  assert.ok(readFileSync(fixture.journalPath, 'utf8').includes('prior-attempt'));
});
