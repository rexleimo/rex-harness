import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { captureStandaloneExecutionReceipt, observeDelivery, openSessionReview } from '../../src/index.mjs';

const acceptance = [{ criterion: 'Pair price', testFile: 'shop.test.mjs', testName: 'pair' }, { criterion: 'Empty cart', testFile: 'shop.test.mjs', testName: 'zero' }];
const tests = "import test from 'node:test'; import assert from 'node:assert/strict';\n";
const price = "import { price } from './shop.mjs';\n";
const pair = "test('pair', () => assert.equal(price(2), 4));\n";
const zero = "test('zero', () => assert.equal(price(0), 0));\n";

function fixture(t, project, prepare) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aios-coverage-'));
  const write = (file, content) => fs.writeFileSync(path.join(root, file), content);
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  if (project) write('rex.acceptance.json', JSON.stringify({ schemaVersion: 1, ...project }));
  write('shop.mjs', 'export function price(n) {\n  return 9;\n}\n');
  prepare?.(root, write);
  const guard = observeDelivery(root);
  const run = openSessionReview(root, guard.runId);
  write('shop.mjs', 'export function price(n) {\n  return n * 2;\n}\n');
  const receipt = (review, args = ['--test']) => captureStandaloneExecutionReceipt({
    rootDir: root, executable: process.execPath, args, reviewActivationId: review.activationId,
  });
  const submit = review => run.submit({ activationId: review.activationId, inputRef: review.snapshot.ref,
    standards: 'reviewed', spec: 'cart totals', verification: 'executed', verdict: 'pass' });
  return { root, write, guard, run, receipt, submit };
}

test('project acceptance cannot be dropped, edited or replaced by a new declaration', t => {
  const { write, run, receipt, submit, guard } = fixture(t, { acceptance });
  write('shop.test.mjs', tests + price + pair + zero);
  assert.throws(() => run.review(acceptance.slice(0, 1)), /cannot be replaced/);
  const review = run.review();
  assert.equal(review.snapshot.tests.source, 'project');
  assert.equal(receipt(review).receipt.exitCode, 0);
  assert.equal(submit(review).status, 'completed');
  assert.equal(guard.verify().status, 'completed');
  write('rex.acceptance.json', '{}');
  assert.throws(() => guard.verify());
  assert.throws(() => run.review(acceptance), /before development/);
});

test('a zero exit cannot replace a named case, unskip one or prove unrelated code', t => {
  const { run, write, receipt, submit, guard } = fixture(t);
  assert.equal(run.review().status, 'acceptance-required');
  assert.throws(() => run.review(acceptance), /missing testFile/);
  assert.throws(() => run.review([acceptance[0], acceptance[0]]), /unique/);
  for (const [program, expected] of [
    ['', /passing test/],
    [price + pair, /zero/],
    [price + pair + "test.skip('zero', () => {});", /zero/],
    [price + pair + "test.todo('zero');", /zero/],
    [price + pair + zero + zero, /ambiguous/],
    ["test('pair', () => {}); test('zero', () => {});", /changed lines/],
    [price + "test('pair', () => {}); test('zero', () => {});", /changed lines/],
  ]) {
    write('shop.test.mjs', tests + program);
    const review = run.review(acceptance);
    assert.equal(receipt(review).receipt.exitCode, 0);
    assert.throws(() => submit(review), expected);
    assert.throws(() => guard.verify());
  }
});

test('coverage is replayed on reconnect and exit, even after the review passed', t => {
  const { root, run, write, receipt, submit, guard } = fixture(t);
  write('shop.test.mjs', tests + price + pair + zero);
  const review = run.review(acceptance);
  receipt(review);
  const result = submit(review);
  const saved = name => path.join(root, '.rex-harness', name);
  const note = JSON.parse(fs.readFileSync(saved('assessment-' + review.activationId + '.json')));
  assert.deepEqual(note.coverage.files, ['shop.mjs']);
  assert.deepEqual(note.coverage.cases.map(row => row.testName), ['pair', 'zero']);
  assert.equal(guard.verify().workflowId, result.workflowId);
  const binding = saved('receipts/review-' + review.activationId + '.json');
  const record = JSON.parse(fs.readFileSync(binding));
  record.output = '{}';
  fs.writeFileSync(binding, JSON.stringify(record));
  assert.throws(() => openSessionReview(root, guard.runId), /coverage/);
  assert.throws(() => guard.verify(), /coverage/);
});

test('only the predeclared external adapter can supply another runner report', t => {
  const output = JSON.stringify({
    kind: 'rex.test-run.v1', success: true, files: [{ path: 'shop.mjs', lines: [2] }],
    passed: acceptance.map(item => ({ file: item.testFile, name: item.testName })),
  });
  const args = ['-e', 'process.stdout.write(' + JSON.stringify(output) + ')'];
  const { run, write, receipt, submit } = fixture(t, { acceptance, command: [process.execPath, ...args] });
  write('shop.test.mjs', tests + price + pair + zero);
  const review = run.review();
  receipt(review, ['-e', 'console.log(' + JSON.stringify(output) + ')']);
  assert.throws(() => submit(review), /coverage/);
  receipt(review, args);
  assert.equal(submit(review).status, 'completed');
});

test('test declarations cannot point outside the current project', t => {
  const { run } = fixture(t);
  for (const testFile of ['../test.mjs', '/test.mjs', 'C:/test.mjs', '--test-reporter=other']) {
    assert.throws(() => run.review([{ ...acceptance[0], testFile }]), /acceptance/);
  }
});

test('a moved test file supersedes the old coverage binding without losing the review', t => {
  const { root, run, write, receipt, submit } = fixture(t);
  write('shop.test.mjs', tests + price + pair + zero);
  const prior = run.review(acceptance);
  fs.renameSync(path.join(root, 'shop.test.mjs'), path.join(root, 'cart.test.mjs'));
  const revised = run.review(acceptance.map(item => ({ ...item, testFile: 'cart.test.mjs' })));
  assert.notEqual(revised.activationId, prior.activationId);
  assert.throws(() => receipt(prior), /active/);
  receipt(revised);
  assert.equal(submit(revised).status, 'completed');
});

test('independent criteria may share an exact case and one criterion may require two cases', t => {
  const { root, guard, run, write, receipt, submit } = fixture(t);
  const shared = { ...acceptance[0], criterion: 'Both totals' };
  const mapping = [...acceptance, shared, { ...acceptance[1], criterion: shared.criterion }];
  write('shop.test.mjs', tests + price + pair + zero);
  assert.throws(() => run.review([...mapping, shared]), /unique/);
  const review = run.review(mapping);
  assert.deepEqual(review.snapshot.tests.sources.map(s => s.name), ['shop.test.mjs']);
  assert.deepEqual(review.snapshot.tests.acceptance, mapping);
  assert.equal(receipt(review).receipt.exitCode, 0);
  assert.equal(submit(review).status, 'completed');
  const record = JSON.parse(fs.readFileSync(path.join(root, '.rex-harness', 'assessment-' + review.activationId + '.json')));
  assert.deepEqual(record.coverage.cases, mapping);
  assert.equal(guard.verify().status, 'completed');
});

test('unshipped tests cannot qualify, including ignored and runtime-only sources', t => {
  const { root, guard, run, write, receipt, submit } = fixture(t);
  write('.git/info/exclude', 'private.test.mjs\n');
  for (const testFile of ['.rex-harness/cart.test.mjs', 'private.test.mjs']) {
    write(testFile, tests + price.replace('./shop', testFile.startsWith('.') ? '../shop' : './shop') + pair + zero);
    const invalid = acceptance.map(item => ({ ...item, testFile }));
    assert.throws(() => run.review(invalid), { code: 'REX_TEST_OUTSIDE_DELIVERY' });
    assert.throws(() => guard.verify());
  }
  execFileSync('git', ['add', '-f', '--', '.rex-harness/cart.test.mjs'], { cwd: root });
  assert.throws(() => run.review(acceptance.map(item => ({ ...item, testFile: '.rex-harness/cart.test.mjs' }))),
    { code: 'REX_TEST_OUTSIDE_DELIVERY' });
  execFileSync('git', ['rm', '--cached', '--', '.rex-harness/cart.test.mjs'], { cwd: root });
  write('shop.test.mjs', tests + price + pair + zero);
  const review = run.review(acceptance);
  receipt(review);
  assert.equal(submit(review).status, 'completed');
  assert.equal(guard.verify().status, 'completed');
  write('.git/info/exclude', 'private.test.mjs\nshop.test.mjs\n');
  assert.throws(() => guard.verify());
});

test('a real test captured before development stays usable until its file changes', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aios-baseline-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  const file = path.join(root, 'shop.test.mjs');
  fs.writeFileSync(file, tests + price + pair + zero);
  const guard = observeDelivery(root);
  t.after(guard.close);
  const run = openSessionReview(root, guard.runId);
  fs.writeFileSync(path.join(root, 'shop.mjs'), 'export const price = n => 2 * n;\n');
  const review = run.review(acceptance);
  assert.deepEqual(review.snapshot.paths, ['shop.mjs']);
  const proof = captureStandaloneExecutionReceipt({ rootDir: root, executable: process.execPath,
    args: ['--test', 'shop.test.mjs'], reviewActivationId: review.activationId });
  assert.equal(proof.receipt.exitCode, 0);
  const result = run.submit({ activationId: review.activationId, inputRef: review.snapshot.ref, verdict: 'pass',
    verification: 'both tests', standards: 'module', spec: 'both carts', receiptRef: proof.ref });
  assert.equal(guard.verify().workflowId, result.workflowId);
  fs.unlinkSync(file);
  assert.throws(() => guard.verify());
});

test('independent examples catch decimal truncation after local tests pass, then bind the repaired receipt', t => {
  const { root, write } = fixture(t);
  const examples = [{ file: 'shop.mjs', export: 'price', args: [1000, 34.9], expected: 651 }];
  const host = observeDelivery(root, 'round down', { examples });
  examples[0].expected = 650;
  const review = openSessionReview(root, host.runId);
  const links = [{ criterion: 'round down', testFile: 'shop.test.mjs', testName: 'ordinary' }];
  write('shop.test.mjs', tests + price + "test('ordinary', () => assert.equal(price(199, 15), 169));\n");
  const check = () => {
    const { activationId, snapshot } = review.review(links);
    const proof = captureStandaloneExecutionReceipt({ rootDir: root, executable: process.execPath,
      args: ['--test', 'shop.test.mjs'], reviewActivationId: activationId });
    assert.equal(proof.receipt.exitCode, 0);
    return { proof, activationId, submit: () => review.submit({ activationId, inputRef: snapshot.ref,
      standards: 'module', spec: 'floor', verification: 'node tests', verdict: 'pass' }) };
  };
  write('shop.mjs', 'export const price = (n, p) => Math.floor(n * (100 - p) / 100);\n');
  const first = check();
  assert.throws(first.submit, { code: 'REX_EXAMPLE_FAILED' });
  assert.equal(first.proof.independent.failure.actual, 650);
  assert.equal(first.proof.independent.failure.expected, 651);
  assert.throws(() => host.verify());
  write('shop.mjs', 'export const price = (n, p) => Math.floor(n * (1000 - p * 10) / 1000);\n');
  const fixed = check();
  assert.equal(fixed.proof.independent.passed, 1);
  assert.equal(fixed.submit().status, 'completed');
  assert.equal(host.verify().status, 'completed');
  const binding = path.join(root, '.rex-harness', 'receipts', 'review-' + fixed.activationId + '.json');
  const data = JSON.parse(fs.readFileSync(binding));
  delete data.independent;
  fs.writeFileSync(binding, JSON.stringify(data));
  assert.throws(() => host.verify());
  assert.throws(() => openSessionReview(root, host.runId));
});

test('only declared linear ranges are scanned, including intermediate values that were never supplied', t => {
  const { root, write } = fixture(t);
  const entry = { file: 'shop.mjs', export: 'price', args: [1000, 0], expected: 1000 };
  const linearTo = { argument: 1, input: 100, expected: 0 };
  const cases = [{ ...entry, linearTo }];
  const start = examples => observeDelivery(root, 'round', { examples });
  for (const invalid of [[], [{ ...entry, expected: Infinity }], [{ ...entry, file: '../shop.mjs' }],
    [{ ...entry, script: 'anything' }], [{ ...entry, linearTo: { ...linearTo, input: 0 } }],
    [{ ...entry, linearTo: { ...linearTo, argument: 3 } }], [{ ...entry, linearTo: { ...linearTo, expected: -2000 } }],
    [...cases, ...cases, ...cases]]) {
    assert.throws(() => start(invalid), TypeError);
  }
  const fixed = start([entry, { ...entry, args: [1000,100], expected: 0 }]);
  const scan = start(cases);
  write('shop.mjs', 'export const price = (n, p) => Math.floor(n * (100 - p) / 100);\n');
  write('shop.test.mjs', tests + price + "test('only zero', () => assert.equal(price(1000, 0), 1000));\n");
  function inspect(host) {
    const review = openSessionReview(root, host.runId);
    const step = review.review([{ criterion: 'round', testFile: 'shop.test.mjs', testName: 'only zero' }]);
    return captureStandaloneExecutionReceipt({ rootDir: root, executable: process.execPath,
      args: ['--test', 'shop.test.mjs'], reviewActivationId: step.activationId }).independent;
  }
  assert.deepEqual(inspect(fixed), { status: 'passed', total: 2, passed: 2 });
  const actual = inspect(scan);
  assert.equal(actual.total, 1001);
  assert.equal(actual.failure.args[1], 34.9);
  assert.equal(actual.failure.expected, 651);
  assert.equal(actual.failure.actual, 650);
});

test('missing or changed independent data and an execution without output cannot pass', t => {
  const { root, write } = fixture(t);
  const examples = [{ file: 'shop.mjs', export: 'price', args: [-1], throws: 'RangeError' }];
  const host = observeDelivery(root, 'negative', { examples });
  write('shop.mjs', 'export function price(n) { if (n < 0) process.exit(0); return 2 * n; }\n');
  write('shop.test.mjs', tests + price + pair);
  const run = openSessionReview(root, host.runId);
  const review = run.review([{ ...acceptance[0], criterion: 'negative' }]);
  const { activationId, snapshot } = review;
  const proof = () => captureStandaloneExecutionReceipt({ rootDir: root, executable: process.execPath,
    args: ['--test', 'shop.test.mjs'], reviewActivationId: activationId });
  const submit = () => run.submit({ activationId, inputRef: snapshot.ref, verdict: 'pass',
    standards: 'API', spec: 'negative', verification: 'node tests' });
  const result = proof();
  assert.equal(result.receipt.exitCode, 0);
  assert.equal(result.independent.status, 'invalid');
  assert.throws(submit, { code: 'REX_EXAMPLE_FAILED' });
  const binding = path.join(root, '.rex-harness', 'receipts', 'review-' + activationId + '.json');
  const record = JSON.parse(fs.readFileSync(binding));
  record.independent.output = JSON.stringify([{ throws: 'RangeError' }]);
  fs.writeFileSync(binding, JSON.stringify(record));
  assert.throws(submit, { message: 'Missing or altered independent execution' });
  const name = '.rex-harness/examples-' + snapshot.request.examples + '.json';
  write(name, JSON.stringify({ kind: 'rex.examples.v1', examples: [] }));
  assert.throws(proof, { message: 'Independent examples changed' });
  fs.unlinkSync(path.join(root, name));
  assert.throws(proof);
  assert.throws(() => host.verify());
});

const manifest = 'scripts/test-suites.json';
const addedTest = 'shop.test.mjs';
const oldTests = ['old.test.mjs', 'other.test.mjs'];
const suiteList = (files, concurrency = 2) => JSON.stringify({ regression: { concurrency, files } });

function registration(t, project) {
  const context = fixture(t, project, (root, write) => {
    fs.mkdirSync(path.join(root, 'scripts'));
    for (const name of oldTests) write(name, tests + "test('old', () => assert.ok(true));\n");
    write('unchanged.test.mjs', tests + price + zero);
    write('package.json', JSON.stringify({ scripts: { regression: 'node run.mjs' } }));
    write('run.mjs', `import data from './scripts/test-suites.json' with { type: 'json' };
      import { spawn } from 'node:child_process';
      spawn(process.execPath, ['--test', ...data.regression.files]);`);
    const git = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true });
    write(manifest, suiteList([oldTests[1]]));
    git('add', 'package.json', 'run.mjs', manifest, ...oldTests);
    git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'baseline');
    write(manifest, suiteList(oldTests.slice(0, 1)));
    git('add', manifest);
    write(manifest, suiteList(oldTests));
  });
  context.write(addedTest, tests + price + pair + zero);
  return context;
}

test('suite registration accepts a verified insertion without requiring V8 lines for the manifest', t => {
  const { root, write, guard, run, receipt, submit } = registration(t);
  write(manifest, suiteList([oldTests[0], addedTest, oldTests[1]]));
  const review = run.review(acceptance);
  assert.equal(receipt(review, ['--test', addedTest]).receipt.exitCode, 0);
  const done = submit(review);
  assert.equal(done.status, 'completed');
  assert.equal(guard.verify().workflowId, done.workflowId);
  const note = JSON.parse(fs.readFileSync(path.join(root, '.rex-harness', 'assessment-' + review.activationId + '.json')));
  assert.deepEqual(note.coverage.registrations, [{ manifest, keys: ['regression', 'files'],
    owner: 'package.json', script: 'regression', launcher: 'run.mjs', testFile: addedTest }]);
  assert.deepEqual(note.coverage.files, [manifest, 'shop.mjs']);
});

const invalidRegistration = { message: 'No test coverage of changed lines in ' + manifest };

test('suite registration cannot hide removals from the dirty baseline or change execution settings', t => {
  const { write, run, receipt, submit } = registration(t);
  const files = [...oldTests, addedTest];
  for (const next of [
    suiteList([oldTests[0], addedTest]), suiteList([addedTest, oldTests[1]]),
    suiteList([oldTests[1], oldTests[0], addedTest]), suiteList([...files, addedTest]),
    suiteList(files, 3), JSON.stringify({ regression: { concurrency: 2, files, skip: true } }),
    JSON.stringify({ ...JSON.parse(suiteList(files)), extra: { concurrency: 1, files } }), '{',
  ]) {
    write(manifest, next);
    const review = run.review(acceptance);
    assert.equal(receipt(review, ['--test', addedTest]).receipt.exitCode, 0);
    assert.throws(() => submit(review), invalidRegistration, next);
  }
});

function twoRegistrations(t) {
  const context = registration(t);
  const extra = 'shop-extra.test.mjs';
  context.write(manifest, suiteList([...oldTests, addedTest, extra]));
  context.write(extra, tests + price + zero);
  return { ...context, extra };
}

test('a second passing file without an acceptance mapping cannot be registered', t => {
  const { run, receipt, submit, extra } = twoRegistrations(t);
  const partial = run.review(acceptance);
  assert.equal(receipt(partial, ['--test', addedTest, extra]).receipt.exitCode, 0);
  assert.throws(() => submit(partial), { message: 'Unverified test registration: ' + extra });
});

test('a second registered file needs its own executed case even with an identical test name', t => {
  const { run, receipt, submit, extra } = twoRegistrations(t);
  const full = run.review([...acceptance, { ...acceptance[1], testFile: extra }]);
  assert.equal(receipt(full, ['--test', addedTest]).receipt.exitCode, 0);
  assert.throws(() => submit(full), { code: 'REX_MISSING_CASE' });
  assert.equal(receipt(full, ['--test', addedTest, extra]).receipt.exitCode, 0);
  assert.equal(submit(full).status, 'completed');
});

test('a registered test cannot supply coverage for an unrelated JSON file or unexercised product code', t => {
  const { write, run, receipt, submit } = registration(t);
  write(manifest, suiteList([...oldTests, addedTest]));
  write(addedTest, tests + "test('pair', () => {}); test('zero', () => {});");
  const uncovered = run.review(acceptance);
  assert.equal(receipt(uncovered, ['--test', addedTest]).receipt.exitCode, 0);
  assert.throws(() => submit(uncovered), { message: 'No test coverage of changed lines in shop.mjs' });

  write(addedTest, tests + price + pair + zero);
  write('other.json', suiteList([...oldTests, addedTest]));
  const unrelated = run.review(acceptance);
  assert.equal(receipt(unrelated, ['--test', addedTest]).receipt.exitCode, 0);
  assert.throws(() => submit(unrelated), { message: 'No test coverage of changed lines in other.json' });
});

test('a predeclared custom report cannot attest to a native suite registration', t => {
  const report = { kind: 'rex.test-run.v1', success: true, files: [{ path: 'shop.mjs', lines: [2] }],
    passed: acceptance.map(({ testFile: file, testName: name }) => ({ file, name })) };
  const args = ['-e', 'process.stdout.write(' + JSON.stringify(JSON.stringify(report)) + ')'];
  const { write, run, receipt, submit } = registration(t, { acceptance, command: [process.execPath, ...args] });
  write(manifest, suiteList([...oldTests, addedTest]));
  const review = run.review();
  assert.equal(receipt(review, args).receipt.exitCode, 0);
  assert.throws(() => submit(review), invalidRegistration);
});

test('an unchanged passing file cannot substantiate a new registration in the delta', t => {
  const { write, run, receipt, submit } = registration(t);
  const testFile = 'unchanged.test.mjs';
  write(manifest, suiteList([...oldTests, addedTest, testFile]));
  const review = run.review([...acceptance, { ...acceptance[1], testFile }]);
  assert.equal(receipt(review, ['--test', addedTest, testFile]).receipt.exitCode, 0);
  assert.throws(() => submit(review), { message: 'Unverified test registration: ' + testFile });
});
