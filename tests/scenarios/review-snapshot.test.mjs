import { openSessionReview, captureStandaloneExecutionReceipt, deriveEffectRef } from '../../src/index.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../bin/rex-harness.mjs', import.meta.url));

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aios-review-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Review Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=.git/no-hooks', '-c', 'core.autocrlf=false', ...args,
  ], { cwd: root, encoding: 'utf8' }).trim();
  const write = (name, content) => fs.writeFileSync(path.join(root, name), content);
  const run = (...args) => JSON.parse(execFileSync(process.execPath, [cli, args[0], '--root', root, ...args.slice(1)],
    { cwd: root, encoding: 'utf8' }));
  const api = (operation, params) => JSON.parse(execFileSync(process.execPath, [cli, 'api', '--root', root], {
    cwd: root, encoding: 'utf8', input: JSON.stringify({ schemaVersion: 1, operation, params }),
  })).result;
  const prepare = (declaration, dryRun = false) => api('review.snapshot.prepare', { declaration, dryRun });
  git('init', '-q');
  write('SPEC.md', 'COMMITTED_SPEC\n');
  write('AGENTS.md', 'COMMITTED_STANDARD\n');
  write('tracked.js', 'BASELINE\n');
  write('.gitignore', 'ignored.js\n');
  git('add', '.');
  git('commit', '-qm', 'baseline');
  const base = git('rev-parse', 'HEAD');
  write('feature.js', 'TARGET_ONLY\n');
  git('add', 'feature.js');
  git('commit', '-qm', 'target');
  const target = git('rev-parse', 'HEAD');
  write('later.js', 'LATER_COMMIT_ONLY\n');
  git('add', 'later.js');
  git('commit', '-qm', 'later');
  const head = git('rev-parse', 'HEAD');
  write('staged new.js', 'LOCAL_STAGED\n');
  git('add', 'staged new.js');
  write('tracked.js', 'LOCAL_UNSTAGED\n');
  write('new.js', 'LOCAL_UNTRACKED\n');
  write('empty-new.js', '');
  write('image.bin', Buffer.from([0, 255, 1]));
  write('ignored.js', 'IGNORE_ME\n');
  write('SPEC.md', 'LOCAL_SPEC\n');
  return { root, git, write, run, api, prepare, base, target, head };
}

test('commit and range use target attributes even under local Git overrides', (t) => {
  const { git, write, prepare, run, base, target } = fixture(t);
  const declarations = [{ scope: 'commit', target }, { scope: 'range', base, target }];
  const before = declarations.map((item) => prepare(item));
  assert.match(run('review-input', '--ref', before[0].ref).patch, /TARGET_ONLY/);
  write('.gitattributes', 'feature.js -diff\n');
  assert.deepEqual(declarations.map((item) => prepare(item)), before);
  git('add', '.gitattributes');
  git('commit', '-qm', 'later attributes');
  write('.git/info/attributes', 'feature.js -diff\n');
  assert.deepEqual(declarations.map((item) => prepare(item)), before);
  const binary = prepare({ scope: 'range', base, target: 'HEAD' });
  write('.git/info/attributes', 'feature.js diff\n');
  write('.gitattributes', 'feature.js diff\n');
  assert.deepEqual(prepare({ scope: 'range', base, target: 'HEAD' }), binary);
  assert.match(run('review-input', '--ref', binary.ref).patch, /GIT binary patch/);
});

function reviewTurn(t) {
  const { root, api, prepare, run, target } = fixture(t);
  const { ref } = prepare({ scope: 'commit', target });
  const workItemKey = 'bound-review';
  const { workflow, command } = api('workflow.standalone.start', {
    workItemKey, request: { message: 'Review target', explicitIntent: 'review',
      observations: [{ kind: 'change.diff-ready', evidenceRefs: [ref] }] },
  });
  const artifact = recordReview(root, command, run('review-input', '--ref', ref));
  const turn = (action, inputRef = ref, withVerdict = true) => {
    const bare = {
      kind: 'rex.turn-result.v1', commandToken: command.executionToken, bypass: false,
      turnKey: { workflowActivationId: workflow.workflowActivationId, iteration: 1 },
      outcome: 'validated_completion', failureKind: 'none',
      selfReport: { progressMade: true, blockedReason: '', summary: 'reviewed snapshot' },
      evidence: command.expectedEvidence.map((kind) => ({ kind, refs: withVerdict ? [inputRef, artifact] : [inputRef] })),
    };
    const effectRef = deriveEffectRef({ executionToken: bare.commandToken, turnResult: bare });
    return JSON.parse(execFileSync(process.execPath, [cli, action, '--root', root], {
      encoding: 'utf8', input: JSON.stringify({ ...bare, effectRef }),
    }));
  };
  return { workItemKey, ref, run, root, turn, prepare };
}

test('compact resume exposes the same review inputs as full resume', (t) => {
  const { workItemKey, ref, run } = reviewTurn(t);
  const compact = run('resume', '--work-item', workItemKey);
  const full = run('resume', '--work-item', workItemKey, '--full');
  assert.ok(full.command.triggerEvidenceRefs.includes(ref));
  assert.deepEqual(compact.command.review, full.command.review);
  assert.equal(compact.command.review.inputRef, ref);
  assert.equal(compact.command.review.verdictRef, 'artifact:.rex-harness/review-' + compact.command.activationId + '.json');
  assert.deepEqual(compact.command.triggerEvidenceRefs, full.command.triggerEvidenceRefs);
  assert.match(run('review-input', '--ref', ref).patch, /TARGET_ONLY/);
});

test('verify and settle enforce the same review snapshot binding', (t) => {
  const { ref, root, turn, prepare } = reviewTurn(t);
  assert.equal(turn('verify').status, 'accepted');
  const other = prepare({ scope: 'worktree' });
  const rejected = (error) => error.status === 1 && JSON.parse(error.stdout).status === 'rejected';
  assert.throws(() => turn('verify', other.ref), rejected);
  assert.throws(() => turn('verify', ref, false), rejected);
  assert.throws(() => turn('settle', ref, false));
  const file = path.join(root, '.rex-harness', 'review-snapshots', ref.split(':')[1] + '.json');
  const original = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, original.replace('TARGET_ONLY', 'TAMPERED'));
  assert.throws(() => turn('verify'), rejected);
  fs.writeFileSync(file, original);
  assert.equal(turn('verify').status, 'accepted');
  assert.equal(turn('settle').settlement.decision, 'accepted');
  assert.throws(() => turn('verify'), rejected);
});

test('review input pins worktree contents and reads historical specs from the reviewed commit', (t) => {
  const { root, git, write, run, prepare, base, target, head } = fixture(t);
  const dry = prepare({ scope: 'worktree' }, true);
  assert.equal(fs.existsSync(path.join(root, '.rex-harness')), false);
  const work = prepare({ scope: 'worktree' });
  assert.deepEqual(work, dry);
  const working = run('review-input', '--ref', work.ref);
  assert.equal(working.target, head);
  for (const marker of ['LOCAL_STAGED', 'LOCAL_UNSTAGED', 'LOCAL_UNTRACKED', 'empty-new.js', 'GIT binary patch']) {
    assert.ok(working.patch.includes(marker), marker);
  }
  assert.doesNotMatch(working.patch, /IGNORE_ME|LATER_COMMIT_ONLY/);
  assert.equal(working.documents.find((doc) => doc.role === 'spec').text, 'LOCAL_SPEC\n');
  write('new.js', 'CHANGED_AFTER_SNAPSHOT\n');
  assert.equal(run('review-input', '--ref', work.ref).patch, working.patch);
  assert.notEqual(prepare({ scope: 'worktree' }).ref, work.ref);

  const committed = run('review-input', '--ref', prepare({ scope: 'commit', target, spec: 'SPEC.md' }).ref);
  assert.equal(committed.target, target);
  assert.equal(committed.base, base);
  assert.match(committed.patch, /TARGET_ONLY/);
  assert.doesNotMatch(committed.patch, /LATER_COMMIT_ONLY|LOCAL_/);
  assert.equal(committed.documents.find((doc) => doc.role === 'spec').text, 'COMMITTED_SPEC\n');
  assert.equal(committed.documents.find((doc) => doc.role === 'standard').text, 'COMMITTED_STANDARD\n');
  const range = run('review-input', '--ref', prepare({ scope: 'range', base, target: head }).ref);
  assert.equal(range.patch.trim(), git('diff', '--no-ext-diff', '--no-textconv', '--binary', '--no-color', `${base}...${head}`));
  const first = run('review-input', '--ref', prepare({ scope: 'commit', target: base }).ref);
  assert.match(first.patch, /COMMITTED_SPEC/);
  assert.doesNotMatch(first.patch, /LOCAL_SPEC|TARGET_ONLY/);
});

test('Rex accepts review evidence only for the current snapshot and verifies its bytes', (t) => {
  const { root, run, api, prepare, target } = fixture(t);
  const work = prepare({ scope: 'worktree' });
  const other = prepare({ scope: 'commit', target });
  const { command } = api('workflow.standalone.start', {
    workItemKey: 'review-evidence-snapshot',
    request: { message: 'Review the worktree', explicitIntent: 'review', observations: [
      { kind: 'change.diff-ready', evidenceRefs: [work.ref] },
    ] },
  });
  const artifact = recordReview(root, command, run('review-input', '--ref', work.ref));
  const evidence = (ref) => command.expectedEvidence.map((kind) => ({ kind, refs: [ref, artifact] }));
  assert.throws(() => api('evidence.validate', { command,
    evidence: command.expectedEvidence.map((kind) => ({ kind, refs: [work.ref] })) }));
  assert.throws(() => api('evidence.validate', { command, evidence: evidence(other.ref) }));
  assert.throws(() => api('evidence.validate', { command, evidence: evidence('report:unbound') }));
  assert.deepEqual(api('evidence.validate', { command, evidence: evidence(work.ref) }), evidence(work.ref));

  const file = path.join(root, '.rex-harness', 'review-snapshots', `${work.ref.split(':')[1]}.json`);
  const original = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, original.replace('LOCAL_UNTRACKED', 'TAMPERED_BYTES'));
  assert.throws(() => run('review-input', '--ref', work.ref));
  assert.throws(() => api('evidence.validate', { command, evidence: evidence(work.ref) }));
  fs.writeFileSync(file, original);
  const completed = api('workflow.submit', {
    activationId: command.activationId, commandToken: command.executionToken, evidence: evidence(work.ref),
  });
  assert.equal(completed.workflow.status, 'completed');
});

function verdictFor(command, snapshot) {
  const spec = snapshot.documents.find((doc) => doc.role === 'spec');
  return {
    schemaVersion: 1, kind: 'rex.standards-spec-review.v1', status: 'complete',
    fixedPoint: snapshot.mergeBase || snapshot.base, diffRef: snapshot.ref,
    specStatus: spec ? 'available' : 'missing', specSource: spec?.path ?? null,
    standardsFindings: [], specFindings: [], verdict: 'pass',
    evidenceRefs: [snapshot.ref, 'activation:' + command.activationId],
  };
}

function recordReview(root, command, snapshot, patch = {}) {
  const file = '.rex-harness/review-' + command.activationId + '.json';
  fs.writeFileSync(path.join(root, file), JSON.stringify({ ...verdictFor(command, snapshot), ...patch }));
  return 'artifact:' + file;
}

test('delivery reviews the task delta and cannot complete on snapshot echoes or a wrong verdict', (t) => {
  const { root, api, run, git, write } = fixture(t);
  const before = git('status', '--porcelain');
  const { command: impl } = api('workflow.standalone.start', {
    workItemKey: 'task-delta', request: { message: 'implement a bounded slice',
      observations: [{ kind: 'implementation.ready', evidenceRefs: ['spec:SPEC.md'] }] },
  });
  assert.equal(impl.provider.id, 'rex-implement');
  write('tracked.js', 'LOCAL_UNSTAGED\nTASK_DELTA\n');
  write('task new.js', 'TASK_NEW\n');
  write('ignored.js', 'EXPLICITLY_STAGED\n');
  git('add', '-f', 'ignored.js');
  const { command } = api('workflow.submit', {
    activationId: impl.activationId, commandToken: impl.executionToken,
    evidence: impl.expectedEvidence.map((kind) => ({ kind, refs: ['artifact:fixture'] })),
  });
  assert.equal(command.provider.id, 'rex-code-review');
  const ref = command.triggerEvidenceRefs.find((x) => x.startsWith('review-snapshot:'));
  assert.ok(ref, 'missing delivery snapshot');
  const snapshot = run('review-input', '--ref', ref);
  assert.match(snapshot.patch, /\+TASK_DELTA/);
  assert.match(snapshot.patch, /\+TASK_NEW/);
  assert.doesNotMatch(snapshot.patch, /\+LOCAL_|LOCAL_UNTRACKED|staged new.js|image.bin|empty-new.js/);
  assert.equal(snapshot.documents.find((doc) => doc.role === 'spec').text, 'LOCAL_SPEC\n');
  assert.match(snapshot.patch, /EXPLICITLY_STAGED/);
  assert.equal(git('diff', '--cached', '--name-only'), 'ignored.js\nstaged new.js');
  assert.ok(before.includes('staged new.js'));
  const submit = (...refs) => api('workflow.submit', {
    activationId: command.activationId, commandToken: command.executionToken,
    evidence: command.expectedEvidence.map((kind) => ({ kind, refs })),
  });
  assert.throws(() => submit(ref));
  assert.throws(() => submit(ref, 'artifact:invented'));
  for (const patch of [{ fixedPoint: 'HEAD' }, { diffRef: 'diff:wrong' }, { specSource: 'other.md' },
    { specStatus: 'missing', specSource: null }, { evidenceRefs: [ref] }, { specFindings: null },
    { standardsFindings: [{ id: 'F1', severity: 'hard', position: 'tracked.js:1',
      evidence: [ref], recommendation: 'correct the mismatch' }] },
    { status: 'blocked' }, { status: 'incomplete' }, { verdict: 'changes-requested' }]) {
    assert.throws(() => submit(ref, recordReview(root, command, snapshot, patch)), JSON.stringify(patch));
  }
  write('task new.js', 'LATE_EDIT\n');
  assert.throws(() => submit(ref, recordReview(root, command, snapshot)));
  write('task new.js', 'TASK_NEW\n');
  const done = submit(ref, recordReview(root, command, snapshot));
  assert.equal(done.workflow.status, 'completed');
  assert.deepEqual(done.workflow.reviewVerdict, verdictFor(command, snapshot));
});

test('standalone agent can declare a target and submit both bound axes with the CLI', (t) => {
  const { root, run, target } = fixture(t);
  const flags = ['start', '--work-item', 'cli-review', '--message', 'Inspect the target', '--intent', 'review'];
  const declaration = ['--review-declaration', JSON.stringify({ scope: 'commit', target })];
  assert.throws(() => run(...flags, ...declaration, ...declaration));
  const { command } = run(...flags, ...declaration);
  const { inputRef, verdictRef } = command.review;
  const snapshot = run('review-input', '--ref', inputRef);
  assert.equal(snapshot.target, target);
  assert.doesNotMatch(snapshot.patch, /LATER_COMMIT_ONLY|LOCAL_/);
  assert.equal(recordReview(root, command, snapshot), verdictRef);
  const args = ['evidence', '--activation', command.activationId, '--command-token', command.commandToken];
  const bound = command.expectedEvidence.flatMap((kind) =>
    [inputRef, verdictRef].flatMap((ref) => ['--evidence', kind + '=' + ref]));
  assert.throws(() => run(...args, ...bound.slice(0, 4)));
  assert.equal(run(...args, ...bound).status, 'completed');
  assert.throws(() => run(...args, ...bound));
});

for (const strict of [true, false]) {
  const provider = strict ? 'rex-strict-tdd' : 'rex-refactor-hardening';
  test(provider + ' hands off the changes since test design, including the final phase', (t) => {
    const { write, api, run } = fixture(t);
    const observations = strict ? [{ kind: 'change.high-risk-boundary', evidenceRefs: ['spec:SPEC.md'] }] : [];
    let { command } = api('workflow.standalone.start', {
      workItemKey: provider, request: { message: 'Test observation', explicitIntent: 'implement', observations },
    });
    function submit(ref, fields = {}) {
      const output = api('workflow.submit', {
        activationId: command.activationId, commandToken: command.executionToken, ...fields,
        evidence: command.expectedEvidence.map((kind) => ({ kind, refs: [ref] })),
      });
      command = output.command;
    }
    assert.equal(command.provider.id, 'rex-test-design');
    submit('spec:SPEC.md');
    const capture = () => run('receipt', '--', process.execPath, '-e',
      "process.exit(require('node:fs').existsSync('delivered.js') ? 0 : 1)");
    if (!strict) write('delivered.js', 'INITIAL_BEHAVIOR\n');
    const initial = capture();
    const scenario = {
      publicEntry: 'delivered.js', setup: 'check public file', expected: 'exists', observed: strict ? 'absent' : 'exists',
      command: initial.receipt.command, receiptRef: initial.ref,
    };
    const decision = strict
      ? { kind: 'behavior-delta', redCandidate: { ...scenario, failureReason: 'not delivered' } }
      : { kind: 'behavior-preserving-hardening', baseline: scenario };
    submit('spec:SPEC.md', { testabilityDecision: { ...decision, decisionRef: 'spec:SPEC.md' } });
    assert.equal(command.provider.id, provider);
    submit(initial.ref);
    write('delivered.js', 'DELIVERED\n');
    submit(capture().ref);
    write('final.js', 'FINAL_PHASE\n');
    submit(capture().ref);
    assert.equal(command.provider.id, 'rex-code-review');
    const snapshot = run('review-input', '--ref', command.review.inputRef);
    assert.match(snapshot.patch, /DELIVERED/);
    assert.match(snapshot.patch, /FINAL_PHASE/);
    assert.doesNotMatch(snapshot.patch, /LOCAL_|staged new.js/);
  });
}

test('worktree review follows a dirty gitlink and rejects edits hidden behind the same pointer', t => {
  const { root, git, write, head } = fixture(t);
  git('clone', '-q', '--no-hardlinks', '.', 'nested');
  git('update-index', '--add', '--cacheinfo', '160000,' + head + ',nested');
  write('nested/old.js', 'const prior = true;\n');
  const session = openSessionReview(root);
  assert.equal(session.check().status, 'unchanged');
  write('nested/added.js', 'export const value = 1;\n');
  write('nested.test.mjs', "import test from 'node:test'; import assert from 'node:assert/strict';\n" +
    "import { value } from './nested/added.js'; test('nested value', () => assert.equal(value, 1));\n");
  const cases = [{ criterion: 'read the nested value', testFile: 'nested.test.mjs', testName: 'nested value' }];
  const first = session.review(cases);
  const [module] = first.snapshot.submodules;
  assert.equal(module.path, 'nested');
  assert.ok(module.snapshot.patch.includes('const value = 1;'));
  assert.ok(!module.snapshot.patch.includes('prior'));
  const proof = captureStandaloneExecutionReceipt({ rootDir: root, executable: process.execPath,
    args: ['--test', 'nested.test.mjs'], reviewActivationId: first.activationId });
  assert.equal(proof.receipt.exitCode, 0);
  write('nested/added.js', 'export const value = 2;\n');
  assert.throws(() => session.submit({ activationId: first.activationId, inputRef: first.snapshot.ref,
    verdict: 'pass', standards: 'module', spec: 'value', verification: 'checked nested value', receiptRef: proof.ref }), /changed/);
  const second = session.review(cases);
  assert.notEqual(first.snapshot.ref, second.snapshot.ref);
  assert.ok(second.snapshot.submodules[0].snapshot.patch.includes('const value = 2;'));
});

test('delivery accepts a test inside the reviewed submodule but excludes its runtime files', t => {
  const { root, git, write, head } = fixture(t);
  git('clone', '-q', '--no-hardlinks', '.', 'child');
  git('update-index', '--add', '--cacheinfo', '160000,' + head + ',child');
  const session = openSessionReview(root);
  write('child/value.mjs', 'export const value = 7;\n');
  fs.mkdirSync(path.join(root, 'child/.rex-harness'));
  const entry = { criterion: 'value', testName: 'value', testFile: 'child/value.test.mjs' };
  const runtime = 'child/.rex-harness/value.test.mjs';
  write(runtime, 'throw Error();');
  assert.throws(() => session.review([{ ...entry, testFile: runtime }]), { code: 'REX_TEST_OUTSIDE_DELIVERY' });
  write(entry.testFile, "import test from 'node:test'; import assert from 'node:assert/strict';\n" +
    "import { value } from './value.mjs'; test('value', () => assert.equal(value, 7));\n");
  const review = session.review([entry]);
  assert.ok(review.snapshot.submodules[0].snapshot.paths.includes('value.test.mjs'));
  const proof = captureStandaloneExecutionReceipt({ rootDir: root, executable: process.execPath,
    args: ['--test', entry.testFile], reviewActivationId: review.activationId });
  assert.equal(proof.receipt.exitCode, 0);
  const done = session.submit({ activationId: review.activationId, inputRef: review.snapshot.ref,
    verdict: 'pass', standards: 'module', spec: 'value', verification: 'node:test', receiptRef: proof.ref });
  assert.equal(done.status, 'completed');
});
