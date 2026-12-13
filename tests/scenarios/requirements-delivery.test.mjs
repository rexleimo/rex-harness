import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  captureStandaloneExecutionReceipt, observeDelivery, openSessionReview, readReviewSnapshot,
  startStandaloneWorkflow, submitStandaloneEvidence, readStandaloneWorkflow,
} from '../../src/index.mjs';
import { REQUIREMENTS_DECISION_FIXTURE } from '../fixtures/requirements-decision.mjs';

const criteria = ['two items cost four', 'empty cart costs zero'];
const acceptance = criteria.map((criterion, i) => ({
  criterion, testFile: 'cart.test.mjs', testName: ['pair', 'empty'][i],
}));
const red = 'export function price(n) {\n  return 9;\n}\n';
const green = red.replace('9', '2 * n');
const suite = "import test from 'node:test'; import assert from 'node:assert/strict';\n" +
  "import { price } from './cart.mjs';\ntest('pair', () => assert.equal(price(2), 4));\n" +
  "test('empty', () => assert.equal(price(0), 0));\n";

function setup(t, project, pinned = false, acceptanceExamples) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aios-requirements-'));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 4 }));
  const write = (name, text) => fs.writeFileSync(path.join(rootDir, name), text);
  execFileSync('git', ['init', '-q'], { cwd: rootDir });
  write('cart.mjs', red);
  if (pinned) write('cart.test.mjs', suite);
  if (project) write('rex.acceptance.json', JSON.stringify({ schemaVersion: 1, acceptance: project }));
  const guard = observeDelivery(rootDir);
  const open = () => openSessionReview(rootDir, guard.runId);
  const decision = { ...REQUIREMENTS_DECISION_FIXTURE, acceptanceCriteria: criteria,
    ...(acceptanceExamples ? { acceptanceExamples } : {}),
    ...(pinned ? { acceptanceTests: acceptance } : {}) };
  const workItemKey = 'cart';
  const start = startStandaloneWorkflow({ rootDir, workItemKey, request: { explicitIntent: 'grill' } });
  const current = () => readStandaloneWorkflow({ rootDir, workItemKey }).command;
  function submit(refs, fields = {}, kinds = current().expectedEvidence) {
    const command = current();
    return submitStandaloneEvidence({ rootDir, activationId: command.activationId,
      commandToken: command.executionToken, evidence: kinds.map(kind => ({ kind, refs })), ...fields });
  }
  const ready = submit([decision.decisionRef], { requirementsDecision: decision },
    ['assumptions-recorded', 'first-slice-identified', 'requirements-decision-recorded']);
  const receipt = (reviewActivationId, args = ['--test', 'cart.test.mjs']) =>
    captureStandaloneExecutionReceipt({ rootDir, executable: process.execPath, args, reviewActivationId });
  function design(mapping = acceptance, program = suite) {
    submit(['artifact:test-design']);
    write('cart.test.mjs', program);
    const failure = receipt();
    assert.equal(failure.receipt.exitCode, 1);
    const decisionRef = 'artifact:testability';
    const testabilityDecision = { kind: 'behavior-delta', decisionRef,
      ...(mapping === null ? {} : { acceptance: mapping }),
      redCandidate: { command: failure.receipt.command, receiptRef: failure.ref, publicEntry: 'price',
        setup: 'two carts', expected: '4 and 0', observed: '9', failureReason: 'constant price' } };
    const bind = change => submit([decisionRef], { testabilityDecision: { ...testabilityDecision, ...change } });
    return { failure, bind };
  }
  function implement(mapping, program) {
    const { failure, bind } = design(mapping, program);
    bind();
    submit([failure.ref]);
    write('cart.mjs', green);
    submit([receipt().ref]);
    assert.equal(current().stageId, 'refactor');
    submit([receipt().ref]);
    return current();
  }
  return { rootDir, write, guard, open, decision, start, ready, submit, receipt, design, implement, current };
}

test('ready requirements reach test design and the original delivery review without user configuration', t => {
  const { ready, guard, open, implement, receipt, start } = setup(t);
  assert.deepEqual(ready.command.requirements?.acceptanceCriteria, criteria);
  const command = implement();
  const session = open();
  const review = session.review();
  assert.equal(review.status, 'review');
  assert.equal(review.activationId, command.activationId);
  assert.deepEqual(review.snapshot.tests.acceptance, acceptance);
  assert.equal(review.snapshot.requirements.workflowActivationId, start.workflow.workflowActivationId);
  assert.equal(review.snapshot.requirements.decisionRef, REQUIREMENTS_DECISION_FIXTURE.decisionRef);
  assert.throws(() => session.review(acceptance.slice(0, 1)));
  const proof = receipt(review.activationId);
  const result = session.submit({ activationId: review.activationId, inputRef: review.snapshot.ref,
    verdict: 'pass', standards: 'API', spec: 'both carts', verification: 'both tests', receiptRef: proof.ref });
  assert.equal(result.workflowId, start.workflow.workflowActivationId);
  assert.equal(guard.verify().workflowId, result.workflowId);
  assert.equal(open().check().status, 'unchanged');
});

test('test design cannot omit, rename or merge requirements, including on retry', t => {
  const { design, current } = setup(t);
  const { bind } = design();
  const original = current();
  for (const invalid of [acceptance.slice(1), [acceptance[0], { ...acceptance[1], criterion: 'less' }],
    [...acceptance, { ...acceptance[1], criterion: 'foreign' }], [acceptance[0], acceptance[0]]]) {
    assert.throws(() => bind({ acceptance: invalid }), /requirements|unique/);
    assert.deepEqual(current(), original);
  }
  assert.equal(bind().command.stageId, 'red');
});

test('test design locks the assertions before implementation and survives reconnect', t => {
  const { design, submit, write, receipt, current, open, guard } = setup(t);
  const { failure, bind } = design();
  bind();
  submit([failure.ref]);
  write('cart.mjs', green);
  submit([receipt().ref]);
  write('cart.test.mjs', suite.replace('assert.equal(price(0), 0)', 'assert.ok(true)'));
  assert.throws(() => submit([receipt().ref]), /tests changed/);
  assert.equal(current().stageId, 'refactor');
  assert.equal(open().review().status, 'active');
  assert.throws(() => guard.verify());
  write('cart.test.mjs', suite);
  assert.equal(submit([receipt().ref]).command.stageId, 'review');
});

test('a project contract cannot discard a requirement or permit a partial delivery', t => {
  assert.throws(() => setup(t, acceptance.slice(1)), /requirements/);
});

test('independent requirements tests cannot be weakened before the developer records test design', t => {
  const { design, write, current } = setup(t, null, true);
  const { bind } = design(null, suite.replace('assert.equal(price(0), 0)', 'assert.ok(true)'));
  assert.throws(() => bind(), /accepted during requirements/);
  assert.equal(current().stageId, 'decide-testability');
  write('cart.test.mjs', suite);
  assert.throws(() => bind({ acceptance: acceptance.map(row => ({ ...row, testName: row.criterion })) }),
    /accepted during requirements/);
  assert.equal(bind().command.stageId, 'red');
});

test('direct workflow evidence needs an actual bound test receipt, even with a valid verdict', t => {
  const { rootDir, write, implement, receipt, submit, current } = setup(t);
  const named = suite.replace("'pair'", "'" + criteria[0] + "'").replace("'empty'", "'" + criteria[1] + "'");
  const command = implement(null, named);
  const { inputRef, verdictRef } = command.review;
  const snapshot = readReviewSnapshot({ rootDir, ref: inputRef });
  assert.deepEqual(snapshot.tests.acceptance.map(row => row.testName), criteria);
  const finish = ref => {
    write(verdictRef.slice('artifact:'.length), JSON.stringify({
      schemaVersion: 1, kind: 'rex.standards-spec-review.v1', status: 'complete', verdict: 'pass',
      diffRef: inputRef, fixedPoint: snapshot.base, standardsFindings: [], specFindings: [],
      specStatus: 'missing', specSource: null, evidenceRefs: [inputRef, 'activation:' + command.activationId, ref],
    }));
    return submit([inputRef, verdictRef]);
  };
  assert.throws(() => finish(receipt().ref), /Missing review receipt/);
  const fake = receipt(command.activationId, ['-e', 'process.exit(0)']);
  assert.throws(() => finish(fake.ref), /coverage/);
  const proof = receipt(command.activationId);
  assert.throws(() => finish(fake.ref), /verified requirements test receipt/);
  assert.equal(current().activationId, command.activationId);
  assert.equal(finish(proof.ref).workflow.status, 'completed');
});

test('multiple ready work items cannot be selected by recency', t => {
  const { rootDir, decision, open, write } = setup(t);
  startStandaloneWorkflow({ rootDir, workItemKey: 'second',
    request: { explicitIntent: 'implement', requirementsDecision: decision } });
  write('cart.mjs', green);
  assert.throws(() => open().review(), /Ambiguous/);
});

test('a new run after test design still owns the same criteria and cannot borrow another run', t => {
  const { rootDir, design, submit, receipt, write, guard: first, start } = setup(t);
  const { failure, bind } = design();
  bind();
  submit([failure.ref]);
  const next = observeDelivery(rootDir);
  const session = openSessionReview(rootDir, next.runId);
  write('cart.mjs', green);
  assert.deepEqual(session.review().requirements.acceptanceCriteria, criteria);
  submit([receipt().ref]);
  submit([receipt().ref]);
  const result = session.review();
  const proof = receipt(result.activationId);
  const input = { activationId: result.activationId, inputRef: result.snapshot.ref,
    verdict: 'pass', standards: 'cart', spec: 'two cases', verification: 'node --test' };
  assert.throws(() => session.submit({ ...input, verificationMode: 'documentation' }));
  session.submit({ ...input, receiptRef: proof.ref });
  assert.equal(next.verify().workflowId, start.workflow.workflowActivationId);
  assert.throws(() => first.verify(), /No completed/);
  write('cart.mjs', red);
  assert.throws(() => session.review(acceptance.slice(1)), /new workflow/);
  assert.throws(() => next.verify());
});

test('a pinned decision cannot disappear during a managed run and reopen self-declared review', t => {
  const { rootDir, write, start } = setup(t);
  const managed = observeDelivery(rootDir);
  const activeFile = path.join(rootDir, '.rex-harness', 'activations', start.workflow.workflowActivationId + '.json');
  const row = JSON.parse(fs.readFileSync(activeFile, 'utf8'));
  delete row.deliveryBase.requirements;
  fs.writeFileSync(activeFile, JSON.stringify(row));
  write('cart.mjs', green);
  assert.throws(() => openSessionReview(rootDir, managed.runId).review(acceptance), /original requirements/);
  assert.throws(() => managed.verify());
});

test('requirements retain all conditions when a shared test also covers an additional case', t => {
  const { implement, open, receipt, guard } = setup(t);
  const mapping = [...acceptance, { ...acceptance[0], criterion: criteria[1] }];
  const program = suite.replace('assert.equal(price(2), 4)', '{ assert.equal(price(2), 4); assert.equal(price(0), 0); }');
  implement(mapping, program);
  const session = open();
  const review = session.review();
  assert.deepEqual(review.snapshot.tests.acceptance, mapping);
  assert.deepEqual(review.snapshot.requirements.acceptanceCriteria, criteria);
  assert.throws(() => session.review(acceptance));
  const proof = receipt(review.activationId);
  const done = session.submit({ activationId: review.activationId, inputRef: review.snapshot.ref,
    verdict: 'pass', standards: 'API', spec: 'both carts', verification: 'both cases', receiptRef: proof.ref });
  assert.equal(guard.verify().workflowId, done.workflowId);
});

test('requirements examples automatically constrain the original review even with green named cases', t => {
  const examples = [{ file: 'cart.mjs', export: 'price', args: [3], expected: 6 }];
  const { open, receipt, guard, write, design, submit, current } = setup(t, undefined, false, examples);
  const { failure, bind } = design();
  bind();
  submit([failure.ref]);
  write('cart.mjs', green.replace('2 * n', 'n === 3 ? 0 : 2 * n'));
  submit([receipt().ref]);
  submit([receipt().ref]);
  const session = open();
  const { snapshot, activationId } = session.review();
  assert.equal(activationId, current().activationId);
  assert.equal(snapshot.requirements.examples.length, 64);
  const proof = receipt(activationId);
  assert.equal(proof.receipt.exitCode, 0);
  assert.equal(proof.independent.failure.actual, 0);
  assert.throws(() => session.submit({ activationId, inputRef: snapshot.ref,
    verdict: 'pass', standards: 'API', spec: 'price', verification: 'both tests', receiptRef: proof.ref }),
    { code: 'REX_EXAMPLE_FAILED' });
  assert.throws(() => guard.verify());
});
