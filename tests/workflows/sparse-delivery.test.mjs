import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  captureStandaloneExecutionReceipt, observeDelivery, openSessionReview, prepareReviewSnapshot, readReviewSnapshot,
} from '../../src/index.mjs';

const source = 'app/amount.mjs';
const testFile = 'app/amount.test.mjs';
const omitted = 'other/old file.mjs';
const victim = 'app/old.mjs';
const acceptance = [{ criterion: 'double', testFile, testName: 'double' }];

function fixture(t, mode = '--no-sparse-index') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aios-sparse-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=.git/no-hooks', '-c', 'core.autocrlf=false', ...args],
  { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
  const write = (name, content) => {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  };
  git('init', '-q');
  write(source, 'export const amount = n => n;\n');
  for (const file of [victim, omitted, 'other/sub/kept.mjs']) write(file, 'export const old = 1;\n');
  write('other/AGENTS.md', 'Project standards\n');
  git('add', '.');
  git('commit', '-qm', 'fixture');
  if (mode) git('sparse-checkout', 'set', '--cone', mode, 'app');
  const start = () => {
    const guard = observeDelivery(root);
    const run = openSessionReview(root, guard.runId);
    write(source, 'export const amount = n => n * 2;\n');
    write(testFile, `import test from 'node:test';
import assert from 'node:assert/strict';
import { amount } from './amount.mjs';
test('double', () => assert.equal(amount(2), 4));
`);
    function check() {
      const { activationId, snapshot } = run.review(acceptance);
      const result = captureStandaloneExecutionReceipt({ rootDir: root, executable: process.execPath,
        args: ['--test', testFile], reviewActivationId: activationId });
      assert.equal(result.receipt.exitCode, 0);
      const submit = () => run.submit({ activationId, inputRef: snapshot.ref, verdict: 'pass',
        receiptRef: result.ref, standards: 'checked', spec: 'double', verification: 'node --test' });
      return { snapshot, submit };
    }
    return { guard, run, check };
  };
  return { git, root, write, start };
}

test('worktree review detects same-size edits at the Git index timestamp boundary', t => {
  const { git, root, write } = fixture(t, null);
  git('config', 'core.trustctime', 'false');
  git('config', 'core.checkStat', 'minimal');
  git('config', 'core.autocrlf', 'false');
  const stamp = 1700000000;
  const edit = value => {
    write('SPEC.md', value);
    fs.utimesSync(path.join(root, 'SPEC.md'), stamp, stamp);
  };
  edit('COMMIT_SPEC\n');
  git('add', 'SPEC.md');
  git('commit', '-qm', 'spec');
  edit('LOCAL_DRAFT\n');
  const index = path.join(root, '.git/index');
  fs.utimesSync(index, stamp, stamp);
  const before = fs.readFileSync(index);
  assert.equal(git('--no-optional-locks', 'diff', 'HEAD', '--name-only'), 'SPEC.md');
  for (const expected of [['SPEC.md'], ['SPEC.md', 'new.js']]) {
    if (expected.length > 1) write('new.js', 'NEW_UNTRACKED\n');
    const { ref } = prepareReviewSnapshot({ rootDir: root, declaration: { scope: 'worktree' } });
    assert.ok(ref, 'Git found a tracked edit but the review is empty');
    const snapshot = readReviewSnapshot({ rootDir: root, ref });
    assert.deepEqual(snapshot.paths, expected);
    assert.ok(snapshot.patch.includes('+LOCAL_DRAFT'));
    assert.deepEqual(fs.readFileSync(index), before);
  }
});

test('sparse delivery excludes omitted files but preserves the effective worktree baseline', t => {
  const { git, root, write, start } = fixture(t);
  assert.ok(git('ls-files', '-t', '--', omitted).startsWith('S '));
  write('app/local.txt', 'staged');
  git('add', 'app/local.txt');
  write('app/local.txt', 'unstaged');
  const index = () => fs.readFileSync(path.join(root, '.git/index'));
  const original = index();
  const { guard, check } = start();
  const { snapshot, submit } = check();
  assert.deepEqual(snapshot.paths, [source, testFile]);
  assert.equal(submit().status, 'completed');
  assert.equal(guard.verify().status, 'completed');
  assert.deepEqual(index(), original);
});

function rejectsUncovered(check, guard, expected) {
  const { snapshot, submit } = check();
  assert.deepEqual(snapshot.paths, [source, testFile, ...expected]);
  assert.throws(submit, { message: 'No test coverage of changed lines in ' + expected[0] });
  assert.throws(() => guard.verify(), { message: 'No completed Rex review for this run' });
}

for (const mode of [null, '--no-sparse-index', '--sparse-index']) {
  test('delivery keeps real deletions in ' + (mode || 'full checkout'), t => {
    const { root, git, start } = fixture(t, mode);
    const { guard, check } = start();
    fs.unlinkSync(path.join(root, victim));
    if (!mode) git('update-index', '--assume-unchanged', '--', victim);
    if (mode === '--sparse-index') git('add', '-u', '--', victim);
    if (mode === '--no-sparse-index') git('update-index', '--skip-worktree', '--', victim);
    rejectsUncovered(check, guard, [victim]);
  });
}

test('removing an excluded index entry is a deletion even without a disk file', t => {
  const { git, root, start } = fixture(t, '--sparse-index');
  const { guard, check } = start();
  assert.ok(!fs.existsSync(path.join(root, omitted)));
  git('rm', '--cached', '--sparse', '-q', '--', omitted);
  rejectsUncovered(check, guard, [omitted]);
});

test('files edited or added outside the cone are still reviewed', t => {
  const { git, write, start } = fixture(t);
  git('config', 'sparse.expectFilesOutsideOfPatterns', 'true');
  const { guard, check } = start();
  write(omitted, 'export const old = 2;\n');
  write('other/new file.mjs', 'export const extra = 3;\n');
  rejectsUncovered(check, guard, ['other/new file.mjs', omitted]);
  assert.equal(git('config', 'sparse.expectFilesOutsideOfPatterns'), 'true');
});

test('resizing the cone preserves approval and standards until a real change', t => {
  const { git, start } = fixture(t, '--sparse-index');
  const { guard, check } = start();
  const { submit } = check();
  assert.equal(submit().status, 'completed');
  git('sparse-checkout', 'add', 'other');
  assert.equal(guard.verify().status, 'completed');
  git('sparse-checkout', 'set', 'app');
  assert.equal(guard.verify().status, 'completed');
  git('rm', '--cached', '--sparse', '-q', '--', omitted);
  assert.throws(() => guard.verify(), { message: 'Delivery changed after review started. Prepare a fresh review' });
});

test('non-cone checkout cannot remove the project acceptance contract', t => {
  const { git, root, write, start } = fixture(t, null);
  write('rex.acceptance.json', JSON.stringify({ schemaVersion: 1, acceptance }));
  git('add', 'rex.acceptance.json');
  git('commit', '-qm', 'project contract');
  git('sparse-checkout', 'set', '--no-cone', '/app/');
  assert.ok(!fs.existsSync(path.join(root, 'rex.acceptance.json')));
  const { run, check, guard } = start();
  assert.throws(() => run.review([]), { message: 'Project acceptance cannot be replaced' });
  const { snapshot, submit } = check();
  assert.equal(snapshot.tests.source, 'project');
  assert.equal(submit().status, 'completed');
  assert.equal(guard.verify().status, 'completed');
});

test('a large excluded blob is cheap to omit but its real deletion cannot be truncated', t => {
  const { git, root, write, start } = fixture(t, null);
  write(omitted, 'large blob\n'.repeat(400_000));
  git('add', '--', omitted);
  git('commit', '-qm', 'large excluded blob');
  git('sparse-checkout', 'set', '--cone', 'app');
  assert.ok(!fs.existsSync(path.join(root, omitted)));
  const { run, guard } = start();
  assert.deepEqual(run.review(acceptance).snapshot.paths, [source, testFile]);
  git('rm', '--cached', '--sparse', '-q', '--', omitted);
  assert.throws(() => run.review(acceptance), error => error.cause?.code === 'ENOBUFS'
    || error.message === 'Review snapshot exceeds the input limit');
  assert.throws(() => guard.verify());
});
