import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as rex from '../../src/index.mjs';
import { REQUIREMENTS_DECISION_FIXTURE } from '../fixtures/requirements-decision.mjs';
import { invoke, json, map, workspace } from '../fixtures/public-transport.mjs';

test('public API evaluates structured observations without replacing original evidence refs', (t) => {
  const root = workspace(t);
  for (const request of [
    { explicitIntent: 'read-only' },
    { explicitIntent: 'implement', observations: [{
      kind: 'change.behavior-requested', evidenceRefs: ['artifact:original-observation'],
    }], requirementsDecision: REQUIREMENTS_DECISION_FIXTURE },
  ]) {
    const actual = invoke(root, 'request.evaluate', { request });
    assert.deepEqual(actual, json(rex.evaluateSoftwareRequest(request)));
    if (request.observations) {
      assert.ok(actual.facts.some((fact) => fact.evidenceRefs.includes('artifact:original-observation')));
    }
  }
});

test('manifest is the serializable public projection, including recipes and provider bindings', (t) => {
  const root = workspace(t);
  const expected = rex.toAiosManifest(rex.createRexCapabilityPack({ profile: 'default' }));
  const actual = invoke(root, 'manifest.get', { profile: 'default' });
  assert.deepEqual(actual, json(expected));
  assert.ok(actual.capabilities.every((capability) => capability.recipe.stages.length));
  assert.ok(actual.providerBindings.length);
});

test('catalog transports the actual public declarations and profile-specific workflow recipes', (t) => {
  const root = workspace(t);
  for (const profile of rex.listProfiles()) {
    const params = { profile: profile.id };
    assert.deepEqual(invoke(root, 'catalog.get', params), json({
      workflowRecipes: rex.listSoftwareWorkflowRecipes(params), profiles: rex.listProfiles(),
      CAPABILITY: rex.CAPABILITY, FACT: rex.FACT, OBSERVATION: rex.OBSERVATION,
      EXPLICIT_INTENT_MATRIX: rex.EXPLICIT_INTENT_MATRIX, rexNativeProviderBindings: rex.rexNativeProviderBindings,
    }));
  }
  assert.deepEqual(invoke(root, 'catalog.get'), invoke(root, 'catalog.get', { profile: 'default' }));
});

test('standards.config uses the CLI workspace and preserves canonical defaults, budgets and config errors', (t) => {
  const root = workspace(t);
  const otherRoot = workspace(t);
  const load = () => invoke(root, 'standards.config');
  assert.deepEqual(load(), json(rex.loadProjectConfig({ rootDir: root })));
  assert.equal(load().configFound, false);
  mkdirSync(path.join(root, 'config'));
  const configuration = { budgets: { fileLines: 250 }, exemptions: { fileLines: [{ path: 'generated.mjs', reason: 'Generated source' }] },
    baselines: { directoryEntries: [{ path: 'legacy', count: 12 }] },
    layers: { order: ['outer', 'inner'], prefixes: { cli: 'outer', domain: 'inner' } } };
  writeFileSync(path.join(root, 'config/standards.json'), JSON.stringify(configuration));
  const expected = rex.loadProjectConfig({ rootDir: root });
  assert.deepEqual(load(), { ...json(expected), layers: { ...json(expected.layers), ranks: map(expected.layers.ranks) } });
  assert.equal(load().budgets.fileLines, 250);
  assert.equal(load().configFound, true);
  assert.equal(invoke(otherRoot, 'standards.config').configFound, false);
  for (const content of ['{"unsupported":true}', '{']) {
    writeFileSync(path.join(root, 'config/standards.json'), content);
    assert.deepEqual(load(), json(rex.loadProjectConfig({ rootDir: root })));
    assert.equal(load().ok, false);
    assert.ok(load().errors.length);
  }
});

test('all typed artifact normalizers use their public JS contracts', (t) => {
  const root = workspace(t);
  const artifacts = [
    ['requirements', REQUIREMENTS_DECISION_FIXTURE, rex.normalizeRequirementsDecision],
    ['testability', { kind: 'blocked', decisionRef: 'artifact:testability',
      reason: 'Acceptance cannot be observed yet', missingAcceptance: 'Public success signal' }, rex.normalizeTestabilityDecision],
    ['wayfinder', { schemaVersion: 1, kind: 'rex.wayfinding-artifact.v1', status: 'partial',
      destination: { name: 'Checkout', successSignal: 'Observable success', scope: ['public entry'], evidenceRefs: ['artifact:scope'] },
      decisionGraph: { nodes: [{ id: 'scope', question: 'Which entry?', fact: 'Public checkout', evidenceRefs: ['artifact:scope'] }], edges: [] },
      unknowns: [], decisionTicket: null, nextSlice: null }, rex.normalizeWayfinderArtifact],
    ['planning', { schemaVersion: 1, kind: 'rex.delivery-ticket.v1', objective: 'Ship checkout',
      decisionTicketRef: 'artifact:decision-ticket:checkout', workItems: [{ id: 'work-checkout', title: 'Checkout',
        outcome: 'Observable success', completionCriteria: ['Public success'], verification: ['Run scenario'],
        evidenceRefs: ['artifact:scope'], dependsOn: [] }], frontier: { ready: ['work-checkout'], blocked: [] },
      parallelGroups: [['work-checkout']], convergenceGate: { requiredEvidenceRefs: ['artifact:verification'],
        verification: 'Run public scenario', joinCondition: 'All work accepted' } }, rex.normalizePlanningArtifact],
    ['review', { schemaVersion: 1, kind: 'rex.standards-spec-review.v1', fixedPoint: 'git:6563c82',
      diffRef: 'artifact:diff', specStatus: 'missing', specSource: null, standardsFindings: [],
      specFindings: [], verdict: 'pass', evidenceRefs: ['artifact:review'] }, rex.normalizeReviewVerdict],
  ];
  for (const [artifactType, artifact, normalize] of artifacts) {
    assert.deepEqual(invoke(root, 'artifact.normalize', { artifactType, artifact }), json(normalize(artifact)));
    assert.throws(() => normalize({}), undefined, artifactType);
    assert.equal(invoke(root, 'artifact.normalize', { artifactType, artifact: {} }, false).name, 'TypeError');
  }
});

test('standards transports Maps explicitly and reconstructs measurement and edge inputs', (t) => {
  const root = workspace(t);
  const fileReads = [{ path: 'domain/a.mjs', content: 'one\ntwo\nthree\nfour\nfive\nsix\n' },
    { path: 'cli/b.mjs', content: 'one\ntwo\nthree\nfour\nfive\nsix\n' }];
  const trackedPaths = fileReads.map((file) => file.path);
  assert.deepEqual(invoke(root, 'standards.measure', { metric: 'fileLines', fileReads }), map(rex.measureFileLines(fileReads)));
  assert.deepEqual(invoke(root, 'standards.measure', { metric: 'directoryEntries', trackedPaths }), map(rex.measureDirectoryEntries(trackedPaths)));
  assert.deepEqual(invoke(root, 'standards.measure', { metric: 'duplicateLines', fileReads }), map(rex.measureDuplicateLines(fileReads)));
  const declaration = { order: ['outer', 'inner'], prefixes: { cli: 'outer', domain: 'inner' } };
  const edges = [['domain/a.mjs', ['cli/b.mjs']]];
  const layers = rex.parseLayerDeclaration(declaration);
  assert.deepEqual(invoke(root, 'standards.measure', { metric: 'reverseDependencies', edges, layers: declaration }),
    map(rex.measureReverseDependencyEdges(new Map(edges), layers)));
  const measurements = [['domain/a.mjs', 401]];
  const expected = rex.applyBudgetRule({ rule: 'fileLines', measurements: new Map(measurements) });
  const actual = invoke(root, 'standards.measure', { metric: 'budget', rule: 'fileLines', measurements });
  assert.deepEqual(actual, { ...json(expected), byDisposition: map(expected.byDisposition) });
  assert.deepEqual(invoke(root, 'standards.measure', {
    metric: 'budget', rule: 'fileLines', measurements: map(measurements),
  }), actual);
});
