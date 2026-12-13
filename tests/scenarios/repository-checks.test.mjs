import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { captureStandaloneExecutionReceipt, observeDelivery, openSessionReview } from '../../src/index.mjs';

const header = "import test from 'node:test'; import assert from 'node:assert/strict';\n";
const atStart = "export function status(value) { return 'ready'; }\n";
const target = 'status.mjs';
const suite = 'compatibility.test.mjs';
const original = "export function status(value) { return value === 'loading' ? 'unknown' : 'ready'; }\n";
const wrong = "export function status(value) { return value === 'paused' ? 'off' : 'ready'; }\n";
const fixed = wrong.replace("'off' : 'ready'", "'off' : value === 'loading' ? 'unknown' : 'ready'");
const imports = header + "import { status } from './status.mjs';\n";
const prior = imports + "test('loading stays unknown', () => assert.equal(status('loading'), 'unknown'));\n";
const local = imports + "test('disabled', () => assert.equal(status('paused'), 'off'));\n";

function setup(t, files, prepare = () => {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aios-committed-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const write = (name, value) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value);
  };
  const git = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true });
  git('init', '-q');
  for (const [file, text] of Object.entries({ [target]: original, ...files })) write(file, text);
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'baseline');
  prepare(write, root);
  const guard = observeDelivery(root, 'disabled');
  const connect = () => openSessionReview(root, guard.runId);
  const run = connect();
  write('feature.test.mjs', local);
  function check(program = wrong) {
    write(target, program);
    const { activationId, snapshot } = run.review([
      { criterion: 'disabled', testFile: 'feature.test.mjs', testName: 'disabled' },
    ]);
    const proof = captureStandaloneExecutionReceipt({ rootDir: root, executable: process.execPath,
      args: ['--test', 'feature.test.mjs'], reviewActivationId: activationId });
    assert.equal(proof.receipt.exitCode, 0);
    const submit = () => run.submit({ activationId, inputRef: snapshot.ref, standards: 'API', spec: 'paused',
      verification: 'node tests', verdict: 'pass', receiptRef: proof.ref });
    return { submit, proof, activationId, snapshot };
  }
  return { write, root, guard, check, connect };
}

test('a green self-test cannot replace the committed behavior, even with a weakened working copy', t => {
  const { check, guard, connect } = setup(t, { [suite]: prior }, write => write(suite, local));
  const first = check();
  assert.throws(first.submit, { code: 'REX_EXAMPLE_FAILED' });
  assert.equal(first.proof.independent.source, 'git');
  assert.equal(first.proof.independent.failure.file, suite);
  assert.equal(first.proof.independent.failure.name, 'loading stays unknown');
  assert.throws(() => guard.verify());
  assert.equal(connect().review().activationId, first.activationId);
  const next = check(fixed);
  assert.equal(next.submit().independent.passed, 1);
  assert.equal(guard.verify().status, 'completed');
});

test('deleted tests are read at HEAD, unrelated imports and already failing cases earn no credit', t => {
  const decoy = header + "import { status } from './other/status.mjs'; // './status.mjs'\n"
    + "test('unrelated', () => assert.ok(status()));\n";
  const mixed = prior + "test('already red', () => assert.fail());\ntest.skip('skip', () => {});\n";
  const { check, root } = setup(t, { [suite]: mixed, 'other.test.mjs': decoy },
    (_, dir) => fs.unlinkSync(path.join(dir, suite)));
  const result = check();
  const proof = result.proof.independent;
  assert.deepEqual(proof.files, [suite]);
  assert.equal(proof.total, 1);
  assert.equal(proof.status, 'failed');
  assert.equal(fs.existsSync(path.join(root, suite)), false);
  const binding = path.join(root, '.rex-harness', 'receipts', 'review-' + result.activationId + '.json');
  const record = JSON.parse(fs.readFileSync(binding));
  record.independent.current = record.independent.baseline;
  fs.writeFileSync(binding, JSON.stringify(record));
  assert.throws(result.submit, { message: 'Missing or altered independent execution' });
});

test('a suite with no passing baseline cannot certify business behavior', t => {
  const { check } = setup(t, { [suite]: imports + "test('old failure', () => assert.fail());\n" });
  assert.deepEqual(check().submit().independent, {
    source: 'git', status: 'not-provided', reason: 'no-passing-baseline',
  });
});

test('a string mentioning the target cannot select a suite', t => {
  const { check } = setup(t, { [suite]: header + "test('./status.mjs', () => {});\n" });
  assert.equal(check().submit().independent.reason, 'no-direct-tests');
});

test('a successful process exit without a current test report cannot satisfy a known constraint', t => {
  const { check } = setup(t, { [suite]: prior });
  const result = check("if (process.permission) process.exit(0);\n" + fixed);
  assert.equal(result.proof.independent.status, 'invalid');
  assert.throws(result.submit, { code: 'REX_EXAMPLE_FAILED' });
});

test('an unchanged failure at task start is disclosed without blocking the new feature', t => {
  const { check, guard, connect } = setup(t, { [suite]: prior }, write => {
    write(target, atStart);
    write(suite, local);
  });
  const result = check();
  const done = result.submit();
  assert.equal(done.status, 'completed');
  assert.equal(done.independent.status, 'preexisting');
  assert.equal(done.independent.preexisting, 1);
  assert.equal(done.independent.regressions, 0);
  assert.equal(done.independent.passed, 0);
  assert.equal(done.independent.existing.name, 'loading stays unknown');
  assert.equal(connect().check().status, 'unchanged');
  assert.equal(guard.verify().status, 'completed');
});

const twoChecks = prior + "test('idle stays ready', () => assert.equal(status('idle'), 'ready'));\n";

test('an old failure cannot mask a new one or an equal count after a different failure is fixed', t => {
  const { check, guard } = setup(t, { [suite]: twoChecks }, write => write(target, atStart));
  for (const [program, count] of [[wrong, 1], [fixed, 0]]) {
    const result = check(program.replace('return value', "if (value === 'idle') return 'off'; return value"));
    assert.throws(result.submit, { code: 'REX_EXAMPLE_FAILED' });
    assert.equal(result.proof.independent.preexisting, count);
    assert.equal(result.proof.independent.regressions, 1);
    assert.equal(result.proof.independent.failure.name, 'idle stays ready');
    assert.throws(() => guard.verify());
  }
  assert.equal(check(fixed).submit().independent.passed, 2);
});

test('a changed result in the same failing assertion is not an unchanged failure', t => {
  const { check } = setup(t, { [suite]: prior }, write => write(target, atStart));
  const result = check(wrong.replace("'ready'", "'unexpected'"));
  assert.equal(result.proof.independent.preexisting, 0);
  assert.throws(result.submit, { code: 'REX_EXAMPLE_FAILED' });
});

test('a staged fix and the unstaged implementation both belong to the actual task start', t => {
  const { check } = setup(t, { [suite]: prior, [target]: atStart }, (write, root) => {
    write(target, original);
    execFileSync('git', ['add', target], { cwd: root });
    write(target, original + '// local edit\n');
  });
  assert.throws(check().submit, { code: 'REX_EXAMPLE_FAILED' });
});

test('an extra failing case cannot hide behind the same old assertion', t => {
  const dynamic = prior + "if (status('paused') === 'off') test('idle behavior', () => assert.fail());\n";
  const { check } = setup(t, { [suite]: dynamic }, write => write(target, atStart));
  const result = check();
  assert.throws(result.submit, { code: 'REX_EXAMPLE_FAILED' });
  assert.equal(result.proof.independent.failure.name, 'idle behavior');
});

test('an indirect API contract through a re-export guards the implementation despite a green local test', t => {
  const { check, guard } = setup(t, {
    'service.mjs': "import { status } from './status.mjs'; export const read = value => status(value);\n",
    'api.mjs': "export { read } from './service.mjs';\n",
    [suite]: header + "import { read } from './api.mjs';\n"
      + "test('public loading state', () => assert.equal(read('loading'), 'unknown'));\n",
  });
  const result = check();
  assert.throws(result.submit, { code: 'REX_EXAMPLE_FAILED' });
  assert.equal(result.proof.independent.failure.name, 'public loading state');
  assert.deepEqual(result.proof.independent.files, [suite]);
  assert.throws(() => guard.verify());
  assert.equal(check(fixed).submit().independent.status, 'passed');
  assert.equal(guard.verify().status, 'completed');
});

test('published ESM names survive re-exports without executing the public entry point', t => {
  const { check, guard } = setup(t, {
    'package.json': JSON.stringify({ exports: { '.': { import: './api.mjs' } } }),
    'api.mjs': "export * from './status.mjs'; throw new Error('must not run');\n",
    [target]: original + 'export const version = 1;\n',
  });
  const lost = check(fixed);
  assert.throws(lost.submit, { code: 'REX_EXAMPLE_FAILED' });
  assert.deepEqual(lost.proof.independent.failure, { file: 'api.mjs', name: 'version', kind: 'export' });
  assert.throws(() => guard.verify());
  const ok = check(fixed + 'export const version = 1, added = 2;\n').submit();
  assert.deepEqual(ok.independent.contracts.api, ['api.mjs']);
  assert.equal(ok.independent.passed, 2);
});

test('OpenAPI and JSON Schema expectations are pinned, while the product reads its working JSON', t => {
  const schema = value => JSON.stringify({ $schema: 'https://json-schema.org/draft/2020-12/schema', const: value });
  const api = value => JSON.stringify({ openapi: '3.1.0', paths: { '/status': { get: {
    responses: { 200: { description: 'state', content: { 'application/json': { example: value } } } },
  } } } });
  const { check } = setup(t, {
    'status.schema.json': schema('unknown'),
    'openapi.json': api('unknown'),
    'unrelated.json': '{}',
    [suite]: imports + "import schema from './status.schema.json' with { type: 'json' };\n"
      + "import api from './openapi.json' with { type: 'json' };\n"
      + "test('schema', () => assert.equal(status('loading'), schema.const));\n"
      + "test('API', () => assert.equal(status('loading'), api.paths['/status'].get.responses[200].content['application/json'].example));\n",
  }, write => {
    write('status.schema.json', schema('ready'));
    write('openapi.json', api('ready'));
  });
  const result = check("import doc from './status.schema.json' with { type: 'json' };\n" + wrong.replace("'ready'", 'doc.const'));
  assert.throws(result.submit, { code: 'REX_EXAMPLE_FAILED' });
  assert.equal(result.proof.independent.regressions, 2);
  assert.deepEqual(result.proof.independent.contracts.documents.sort(), ['openapi.json', 'status.schema.json']);
  assert.equal(check(fixed).submit().independent.passed, 2);
});

test('unavailable baseline suites and cycles do not obscure a usable indirect assertion', t => {
  const { check } = setup(t, {
    'index.mjs': "import './cycle.mjs'; export * from './status.mjs';\n",
    'cycle.mjs': "import './index.mjs';\n",
    'unavailable.test.mjs': imports + "import './missing.mjs';\n",
    [suite]: prior.replace('./status.mjs', './index.mjs'),
  });
  const accepted = check(fixed).submit().independent;
  assert.deepEqual(accepted.contracts.unavailable, ['unavailable.test.mjs']);
  assert.deepEqual(accepted.contracts.routes, [[suite, 'index.mjs', target]]);
  assert.equal(accepted.passed, 1);
  assert.throws(check().submit, { code: 'REX_EXAMPLE_FAILED' });
});

test('assert.throws with an expected error class keeps an identical preexisting failure attributable', t => {
  const { check } = setup(t, {
    [suite]: imports + "class ConfigError extends Error {}\n"
      + "test('bound', () => assert.throws(() => status('loading'), ConfigError));\n"
      + "test('valid', () => assert.equal(status('idle'), 'ready'));\n",
  }, write => write(target, atStart));
  const accepted = check().submit().independent;
  assert.equal(accepted.preexisting, 1);
  assert.equal(accepted.regressions, 0);
});

const checked = field => "export class Fault extends Error {}\n"
  + "export function status(value) { if (value === 'bad') throw Object.assign(new Fault('invalid'), { path: '"
  + field + "' }); return value === 'paused' ? 'off' : 'ready'; }\n";

test('a passing class assertion cannot conceal a different rejected business field', t => {
  const { check, guard } = setup(t, {
    [target]: checked('connection.protocol'),
    [suite]: header + "import { status, Fault } from './status.mjs';\n"
      + "test('reject invalid protocol', () => assert.throws(() => status('bad'), Fault));\n",
  });
  const result = check(checked('activeModel'));
  assert.throws(result.submit, { code: 'REX_EXAMPLE_FAILED' });
  assert.throws(() => guard.verify());
  assert.equal(result.proof.independent.failure.kind, 'exception');
  assert.equal(result.proof.independent.regressions, 1);
  assert.ok(!JSON.stringify(result.proof.independent).includes('activeModel'));
  assert.equal(check(checked('connection.protocol').replace('invalid', 'updated')).submit().status, 'completed');
});

test('local JSON Schema requirements survive removal of the link and weakening of the working schema', t => {
  const schema = maximum => JSON.stringify({ type: 'object', required: ['ratio'],
    properties: { ratio: { type: 'number', minimum: 0, maximum } } });
  const { check, write } = setup(t, {
    'policy.schema.json': schema(1),
    'config.json': JSON.stringify({ $schema: './policy.schema.json', ratio: 0.5 }),
  });
  write('policy.schema.json', schema(10));
  write('config.json', JSON.stringify({ ratio: 1.5 }));
  const result = check(fixed);
  assert.throws(result.submit, { code: 'REX_EXAMPLE_FAILED' });
  assert.equal(result.proof.independent.failure.file, 'config.json');
  assert.equal(result.proof.independent.failure.kind, 'schema');
  write('policy.schema.json', schema(1));
  write('config.json', JSON.stringify({ $schema: './policy.schema.json', ratio: 1 }));
  assert.equal(check(fixed).submit().independent.status, 'passed');
});

test('an inline OpenAPI request example protects a documented boundary without any committed test', t => {
  const api = maximum => JSON.stringify({ openapi: '3.1.0', paths: { '/quote': { post: {
    requestBody: { content: { 'application/json': { example: { discount: 1 }, schema: {
      type: 'object', properties: { discount: { type: 'number', maximum } },
    } } } },
  } } } });
  const { check, write } = setup(t, { 'openapi.json': api(1) });
  write('openapi.json', api(0.5));
  const result = check(fixed);
  assert.throws(result.submit, { code: 'REX_EXAMPLE_FAILED' });
  assert.equal(result.proof.independent.failure.kind, 'openapi');
  write('openapi.json', api(1.5));
  assert.equal(check(fixed).submit().independent.status, 'passed');
});

test('the same starting code is accepted, but losing its structured error code is detected', t => {
  const program = key => checked(key).replace('path:', 'code:');
  const { check, guard } = setup(t, {
    [target]: program('RULE_A'),
    [suite]: header + "import { throws } from 'node:assert'; import { status, Fault } from './status.mjs';\n"
      + "test('structured', () => throws(() => status('bad'), Fault));\n",
  }, write => write(target, program('RULE_B')));
  const lost = check(program('RULE_B').replace('code:', 'other:'));
  assert.throws(lost.submit, { code: 'REX_EXAMPLE_FAILED' });
  assert.equal(lost.proof.independent.failure.name, 'code');
  const result = check(program('RULE_B') + '// compatible\n').submit().independent;
  assert.equal(result.contracts.exceptions.compared, 1);
  assert.equal(result.passed, 1);
  assert.equal(guard.verify().status, 'completed');
});

test('a bound document cannot cover changes outside its checked properties', t => {
  const { check, write } = setup(t, {
    'settings.json': JSON.stringify({ $schema: './rule.json', limit: 1 }),
    'rule.json': JSON.stringify({ type: 'object', properties: { limit: { maximum: 2 } } }),
  });
  write('settings.json', JSON.stringify({ $schema: './rule.json', limit: 2, unverified: true }));
  assert.throws(check(fixed).submit, { message: 'No test coverage of changed lines in settings.json' });
});

test('a changed OpenAPI constraint on an absent optional field cannot replace coverage', t => {
  const api = limit => JSON.stringify({ openapi: '3.1.0', paths: { '/service': { post: {
    requestBody: { content: { 'application/json': { example: {}, schema: {
      type: 'object', properties: { unused: { type: 'number', maximum: limit } },
    } } } },
  } } } });
  const { check, write } = setup(t, { 'service.json': api(10) });
  write('service.json', api(11));
  assert.throws(check(fixed).submit, { message: 'No test coverage of changed lines in service.json' });
});

const registry = 'matrix.json';
const runnable = ['compatibility.test.mjs', 'feature.test.mjs'];
const plan = (include, ignored = [suite]) => JSON.stringify({ ci: { jobs: [{ include, ignored }] } });
const launcher = `import { spawn } from 'node:child_process';
import data from './matrix.json' with { type: 'json' };
spawn(process.execPath, ['--test', ...data.ci.jobs[0].include]);
`;
const projectScripts = test => JSON.stringify({ private: true, scripts: { test } });
const registered = { [suite]: prior, [registry]: plan([suite]),
  'package.json': projectScripts('node launch.mjs'), 'launch.mjs': launcher };

test('registered suite follows the original launcher to its nested list and rechecks on exit', t => {
  const { check, write, guard } = setup(t, registered);
  write(registry, plan(runnable));
  const { submit } = check(fixed);
  assert.equal(submit().status, 'completed');
  assert.equal(guard.verify().status, 'completed');
  write(registry, plan(runnable.slice(1)));
  assert.throws(() => guard.verify());
});

test('inactive lists, extra metadata and untrusted launchers cannot qualify a passing test', t => {
  const { write, check } = setup(t, registered);
  const blocked = { message: 'No test coverage of changed lines in ' + registry };
  for (const doc of [plan([suite], runnable), plan(runnable, runnable), JSON.stringify({
    ...JSON.parse(plan(runnable)), skip: true,
  })]) {
    write(registry, doc);
    assert.throws(check(fixed).submit, blocked);
  }
  write(registry, plan(runnable));
  write('launch.mjs', launcher + '\n// replaced\n');
  assert.throws(check(fixed).submit, { message: 'No test coverage of changed lines in launch.mjs' });
});

test('package script evidence requires exact file insertion into the original native command', t => {
  const command = 'node --test ' + suite;
  const { write, check, guard } = setup(t, { [suite]: prior, 'package.json': projectScripts(command) });
  const valid = command + ' feature.test.mjs';
  for (const next of ['node --test feature.test.mjs', valid + ' && echo ok', valid + ' feature.test.mjs',
    command + ' --test-only feature.test.mjs', command + ' ../feature.test.mjs', command + ' *.test.mjs']) {
    write('package.json', projectScripts(next));
    assert.throws(check(fixed).submit, { message: 'No test coverage of changed lines in package.json' });
  }
  write('package.json', JSON.stringify({ ...JSON.parse(projectScripts(valid)), private: false }));
  assert.throws(check(fixed).submit, { message: 'No test coverage of changed lines in package.json' });
  write('package.json', projectScripts(valid));
  assert.equal(check(fixed).submit().status, 'completed');
  assert.equal(guard.verify().status, 'completed');
});

test('a subpackage script cannot borrow a passing test of the same name from the repository root', t => {
  const script = 'node --test ./compatibility.test.mjs';
  const pkg = 'lib/package.json';
  const { write, check } = setup(t, { [pkg]: projectScripts(script), ['lib/' + suite]: prior });
  write(pkg, projectScripts(script + ' ./feature.test.mjs'));
  assert.throws(check(fixed).submit, { message: 'Unverified test registration: lib/feature.test.mjs' });
});

test('a JSON file with matching test paths and no existing runner has no registration proof', t => {
  const { write, check } = setup(t, { [suite]: prior, [registry]: plan([suite]) });
  write(registry, plan(runnable));
  assert.throws(check(fixed).submit, { message: 'No test coverage of changed lines in ' + registry });
});
