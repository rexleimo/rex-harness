import assert from 'node:assert/strict';
import test from 'node:test';
import { date, invoke, raw, workspace } from '../fixtures/public-transport.mjs';

test('invalid transport shapes and unknown operations produce one bounded stdout error without input echo', (t) => {
  const root = workspace(t);
  const secret = 'credential-must-never-be-echoed';
  for (const input of [
    '{', `{"password":"${secret}"`, 'null', '[]', '{}', '{} {}', Buffer.from([0xff]),
    JSON.stringify({ schemaVersion: 2, operation: 'request.evaluate', params: {} }),
    JSON.stringify({ schemaVersion: 1, operation: secret, params: {} }),
    JSON.stringify({ schemaVersion: 1, operation: 'request.evaluate', params: [], password: secret }),
  ]) {
    const result = raw(root, input);
    assert.equal(result.status, 1);
    assert.equal(result.envelope.ok, false);
    assert.equal(typeof result.envelope.error.name, 'string');
    assert.equal(typeof result.envelope.error.message, 'string');
    assert.doesNotMatch(result.stdout, new RegExp(secret, 'u'));
    assert.equal('stack' in result.envelope.error, false);
  }
});

test('callbacks, JSON root overrides and unknown dangerous fields are rejected', (t) => {
  const root = workspace(t);
  for (const [operation, params] of [
    ['request.evaluate', { request: {}, rootDir: root }],
    ['workflow.start', { request: {}, resolveReceipt: 'code' }],
    ['workflow.start', { request: {}, createActivationId: 'code' }],
    ['workflow.advance', { workflow: {}, options: { rootDir: root } }],
    ['workflow.advance', { workflow: {}, options: null }],
    ['projection.install', { client: 'codex', packageRoot: root }],
    ['manifest.get', { profile: 'default', extra: true }],
    ['catalog.get', { profile: 'default', extra: true }],
    ['standards.config', { rootDir: root }],
    ['standards.config', { configRelativePath: '../standards.json' }],
    ['standards.config', { readImpl: 'code' }],
    ['workflow.expected-command', { workflow: {}, resolveReceipt: 'code' }],
    ['activation.start', { decision: {}, options: { createActivationId: 'code' } }],
    ['activation.start', { decision: {}, options: { now: date('2026-11-27T10:00:00.000Z') } }],
    ['activation.command', { activation: {}, options: { rootDir: root } }],
    ['activation.command', { activation: {}, options: { now: date('2026-11-27T10:00:00.000Z') } }],
    ['artifact.normalize', { artifactType: 'unknown', artifact: {} }],
    ['artifact.normalize', { artifactType: ['requirements'], artifact: {} }],
    ['standards.measure', { metric: 'budget', rule: 'fileLines', measurements: [['a', 1], ['a', 2]] }],
  ]) assert.equal(invoke(root, operation, params, false).name, 'TypeError');
  for (const args of [['--root'], ['--unsupported'], ['--root', root]]) {
    assert.equal(raw(root, '{}', args).status, 1);
  }
  const unsafe = raw(root, JSON.stringify({ schemaVersion: 1, operation: 'activation.advance', params: {} }));
  assert.equal(unsafe.status, 1);
  assert.equal(unsafe.envelope.error.code, 'ERR_REX_API_OPERATION');
});

test('domain failures preserve error type without echoing raw user values or unknown artifact keys', (t) => {
  const root = workspace(t);
  const secret = 'credential-must-never-be-echoed';
  const failures = [
    invoke(root, 'manifest.get', { profile: secret }, false),
    invoke(root, 'artifact.normalize', { artifactType: 'review', artifact: { [secret]: true } }, false),
    invoke(root, 'workflow.read', { workflowActivationId: secret }, false),
    invoke(root, 'evidence.validate', { command: { expectedEvidence: ['assumptions-recorded'] },
      evidence: [{ kind: 'assumptions-recorded', refs: [secret] }] }, false),
  ];
  for (const failure of failures) assert.equal(JSON.stringify(failure).includes(secret), false);
  assert.equal(failures[0].name, 'Error');
  assert.equal(failures[1].name, 'TypeError');
  const error = invoke(root, 'standards.measure', { metric: 'reverseDependencies', edges: [], layers: {} }, false);
  assert.equal(error.code, 'invalid-layer');
});

test('transport enforces 8 MiB bytes, JSON nesting, dates and ordered ID exhaustion', (t) => {
  const root = workspace(t);
  const encode = (message) => JSON.stringify({ schemaVersion: 1, operation: 'request.evaluate',
    params: { request: { explicitIntent: 'read-only', message } } });
  const exact = encode('x'.repeat(8 * 1024 * 1024 - Buffer.byteLength(encode(''))));
  assert.equal(Buffer.byteLength(exact), 8 * 1024 * 1024);
  assert.equal(raw(root, exact).status, 0);
  assert.equal(raw(root, `${exact} `).envelope.error.code, 'ERR_REX_API_INPUT_LIMIT');
  const oversized = raw(root, JSON.stringify({ schemaVersion: 1, operation: 'request.evaluate',
    params: { request: { message: '界'.repeat(3 * 1024 * 1024) } } }));
  assert.equal(oversized.status, 1);
  assert.equal(oversized.envelope.error.code, 'ERR_REX_API_INPUT_LIMIT');
  const deeplyNested = '{"schemaVersion":1,"operation":"request.evaluate","params":{"request":{"message":'
    + '['.repeat(140) + '0' + ']'.repeat(140) + '}}}';
  assert.equal(raw(root, deeplyNested).envelope.error.code, 'ERR_REX_API_DEPTH');
  invoke(root, 'workflow.start', { request: {}, now: date('not-a-date') }, false);
  invoke(root, 'workflow.start', { activationIds: ['same-id', ' same-id '] }, false);
  invoke(root, 'workflow.start', { request: { explicitIntent: 'grill' }, activationIds: [] }, false);
});

test('oversized public results fail with an error document instead of partial output', (t) => {
  const root = workspace(t);
  const acceptedMeasurements = Array.from({ length: 3_000 }, (_, index) => [`${'p'.repeat(750)}${index}.mjs`, 401]);
  const accepted = raw(root, JSON.stringify({ schemaVersion: 1, operation: 'standards.measure',
    params: { metric: 'budget', rule: 'fileLines', measurements: acceptedMeasurements } }));
  assert.equal(accepted.status, 0);
  assert.ok(Buffer.byteLength(accepted.stdout) > 8 * 1024 * 1024);
  assert.ok(Buffer.byteLength(accepted.stdout) <= 16 * 1024 * 1024);
  const measurements = Array.from({ length: 8_000 }, (_, index) => [`${'p'.repeat(750)}${index}.mjs`, 401]);
  const result = raw(root, JSON.stringify({ schemaVersion: 1, operation: 'standards.measure',
    params: { metric: 'budget', rule: 'fileLines', measurements } }));
  assert.equal(result.status, 1);
  assert.equal(result.envelope.error.code, 'ERR_REX_API_OUTPUT_LIMIT');
  assert.ok(Buffer.byteLength(result.stdout) < 2048);
});
