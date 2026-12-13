import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { testContract, documentationOnly, mappedCriteria, nativeTest } from '../capabilities/standards-spec-review/acceptance.mjs';
import { normalizeExamples, normalizeRequirementsDecision } from '../domain/requirements-decision.mjs';
import { collectDeliveryInput, collectReviewInput } from './review-git-input.mjs';
import { atomicWriteJson, readJson, readByWorkflowId, safeId, sha256, statePaths } from './state-files.mjs';

// 输入与预期单独按内容寻址保存。传给开发端的快照只含摘要，重连不能改写来源。
export function freezeExamples(rootDir, input) {
  const examples = normalizeExamples(input);
  const digest = sha256(JSON.stringify(examples));
  atomicWriteJson(path.join(statePaths(rootDir).stateRoot, 'examples-' + digest + '.json'),
    { kind: 'rex.examples.v1', examples }, { mode: 0o600 });
  return digest;
}

export function reviewExamples(rootDir, snapshot, includesTest) {
  const digest = snapshot.requirements?.examples ?? snapshot.request?.examples;
  if (digest === undefined) return;
  const file = path.join(statePaths(rootDir).stateRoot, 'examples-' + safeId(digest, 'examples') + '.json');
  const { examples } = readJson(file, 'rex.examples.v1');
  if (sha256(JSON.stringify(examples)) !== digest) throw new Error('Independent examples changed');
  if (includesTest) {
    const root = fs.realpathSync.native(rootDir);
    for (const name of new Set(examples.map(e => e.file))) {
      const target = path.resolve(root, name);
      if (!includesTest(name) || !fs.lstatSync(target).isFile() || path.relative(target, fs.realpathSync.native(target))) {
        throw new Error('Independent example outside delivery: ' + name);
      }
    }
  }
  return examples;
}

const refPattern = /^review-snapshot:([0-9a-f]{64})$/u;

function snapshotPath(rootDir, digest, create = false) {
  const { stateRoot, reviewSnapshots } = statePaths(fs.realpathSync.native(rootDir));
  for (const dir of [stateRoot, reviewSnapshots]) {
    if (create) {
      try { fs.mkdirSync(dir, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    if (!fs.lstatSync(dir).isDirectory() || path.relative(dir, fs.realpathSync.native(dir))) {
      throw new Error('Invalid Rex review snapshot directory');
    }
  }
  return path.join(reviewSnapshots, `${digest}.json`);
}

export function prepareReviewSnapshot({ rootDir, declaration, dryRun = false }) {
  const scope = declaration?.scope;
  if (!['worktree', 'commit', 'range'].includes(scope)) {
    throw new TypeError('Review scope must be worktree, commit, or range');
  }
  const required = scope === 'range' ? ['base', 'target'] : scope === 'commit' ? ['target'] : [];
  const allowed = new Set(['scope', 'spec', ...required, ...(scope === 'commit' ? ['parent'] : [])]);
  for (const [key, value] of Object.entries(declaration)) {
    if (!allowed.has(key) || typeof value !== 'string' || !value.trim()) {
      throw new TypeError(`Invalid field for ${scope} review: ${key}`);
    }
  }
  for (const key of required) {
    if (!declaration[key]) throw new TypeError(`${scope} review requires ${key}`);
  }
  return storeSnapshot(rootDir, collectReviewInput(rootDir, declaration), dryRun);
}

function storeSnapshot(rootDir, snapshot, dryRun = false) {
  if (!snapshot.patch && !snapshot.submodules?.length) return { status: 'empty' };
  const digest = sha256(JSON.stringify(snapshot));
  const ref = `review-snapshot:${digest}`;
  if (!dryRun) {
    const file = snapshotPath(rootDir, digest, true);
    if (!fs.existsSync(file)) atomicWriteJson(file, snapshot, { mode: 0o600 });
    readReviewSnapshot({ rootDir, ref });
  }
  return { status: 'ready', ref };
}

// 普通连接的初始基线只留在进程内。托管会话与已验收批次可按引用恢复。
export function captureSessionBase(rootDir, persist = false) {
  const original = collectReviewInput(rootDir, { scope: 'worktree' });
  const { ref } = storeSnapshot(rootDir, original, !persist);
  return { original, ref };
}

// 测试必须可从基线或交付差异取回，内容摘要在验收和退出时重新校验。
function frozenTests(root, snapshot, acceptance, includesTest) {
  const tests = testContract(snapshot, acceptance);
  if (!tests) return null;
  const realRoot = fs.realpathSync.native(root);
  const sources = [...new Set(tests.acceptance.map(item => item.testFile))].map(name => {
    const file = path.join(realRoot, name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > 4 * 1024 * 1024 || path.relative(file, fs.realpathSync.native(file))) {
      throw new Error('Invalid or missing testFile in this review: ' + name);
    }
    if (!includesTest(name)) {
      throw Object.assign(new Error('Test file outside delivery: ' + name), {
        code: 'REX_TEST_OUTSIDE_DELIVERY', testFiles: [name],
      });
    }
    return { name, sha256: sha256(fs.readFileSync(file)) };
  });
  return { ...tests, sources };
}

// 由调用方给出用例与原文片段的顺序对应关系。这里只核对拼接后的字节，不解析需求语义。
export function bindRequestParts(request, mapping, requestParts, originalRequest) {
  const fixed = originalRequest?.request;
  if (fixed && (fixed.digest !== request.digest || mapping.length !== originalRequest.tests.acceptance.length
    || mapping.some((item, i) => item.criterion !== originalRequest.tests.acceptance[i].criterion))) {
    throw new Error('Cannot replace frozen request acceptance');
  }
  const criteria = mapping && mappedCriteria(mapping);
  const parts = requestParts ?? criteria;
  let binding = fixed;
  if (!fixed || requestParts !== undefined) {
    if (!criteria || !Array.isArray(parts) || parts.length !== criteria.length
      || !parts.every(part => typeof part === 'string' && part.trim())
      || sha256(parts.join('')) !== request.digest) {
      return { status: 'request-mapping-required', required: ['acceptance', 'requestParts'],
        request, tests: { runner: 'node:test', required: ['criterion', 'testFile', 'testName'], exampleFile: 'requirements.test.mjs' },
        requestParts: { items: 'verbatim contiguous user request fragments', order: 'one per distinct criterion',
          join: '', expected: 'entire original request including punctuation and spaces' },
        nextCall: { action: 'review' } };
    }
    binding = { digest: request.digest, ...(request.examples ? { examples: request.examples } : {}),
      parts: parts.map(part => ({ length: part.length, digest: sha256(part) })) };
    if (fixed && !isDeepStrictEqual(fixed, binding)) throw new Error('Cannot replace frozen request parts');
  }
  return binding;
}

function requestBinding(rootDir, delta, projection) {
  const { request, requestParts, previousInput, originalRequest } = projection;
  const acceptance = projection.acceptance ?? previousInput?.tests?.acceptance ?? originalRequest?.tests.acceptance;
  const mapping = testContract(delta, acceptance)?.acceptance;
  const binding = bindRequestParts(request, mapping, requestParts, originalRequest);
  if (binding.status) return binding;
  const files = new Set(mapping.map(item => item.testFile));
  const missingTestFiles = [...files].filter(file => !fs.existsSync(path.join(rootDir, file)));
  if (missingTestFiles.length) return { status: 'missing-test-files', missingTestFiles, acceptance: mapping,
    required: ['acceptance', 'requestParts'], nextCall: { action: 'review' } };
  projection.acceptance = mapping;
  delta.request = binding;
}

export function sessionDelta(rootDir, { original, ref }, persist, projection) {
  const { input: delta, includesTest } = collectDeliveryInput(rootDir, { ...original, ref }, projection);
  if (!delta.patch && !delta.submodules?.length) return null;
  if (projection && !documentationOnly(delta)) {
    if (projection.request) {
      const missing = requestBinding(rootDir, delta, projection);
      if (missing) return missing;
    }
    // 先比较 Git 增量。测试已改名或移除时不能再按旧路径读取，更不能沿用旧回执。
    const { ref: previousRef, tests: prior, ...priorDelta } = projection.previousInput || {};
    const same = previousRef && prior && isDeepStrictEqual(priorDelta, delta);
    if (same && projection.acceptance !== undefined && !isDeepStrictEqual(prior.acceptance, projection.acceptance)) {
      throw new Error('Cannot replace frozen acceptance criteria');
    }
    const tests = frozenTests(rootDir, delta, same ? prior.acceptance : projection.acceptance, includesTest);
    if (tests) delta.tests = tests;
  }
  if (persist && ref) storeSnapshot(rootDir, original);
  if (projection?.original) {
    if (Buffer.byteLength(JSON.stringify(projection.original)) > 4 * 1024 * 1024) throw new Error('Projected baseline too large');
    projection.ref = storeSnapshot(rootDir, projection.original).ref;
  }
  const stored = storeSnapshot(rootDir, delta, !persist);
  return { ref: stored.ref, ...delta };
}

function requirementsOf(value, workflowActivationId) {
  if (!value) return undefined;
  const decision = normalizeRequirementsDecision(value);
  const { decisionRef, acceptanceCriteria } = decision;
  if (decision.readiness?.status !== 'ready' || !workflowActivationId || acceptanceCriteria.length > 128
    || new Set(acceptanceCriteria).size !== acceptanceCriteria.length) {
    throw new Error('Delivery requires a ready decision with unique acceptance criteria');
  }
  return Object.freeze({ workflowActivationId, decisionRef, acceptanceCriteria,
    ...(decision.acceptanceExamples ? { examples: sha256(JSON.stringify(decision.acceptanceExamples)) } : {}),
    digest: sha256(JSON.stringify(decision)) });
}

function originalInput(rootDir, baseline) {
  return baseline.ref ? readReviewSnapshot({ rootDir, ref: baseline.ref }) : { base: baseline.base };
}

function checkTests(rootDir, input, expected, includesTest) {
  const tests = frozenTests(rootDir, input, expected?.acceptance, includesTest);
  if (expected && !isDeepStrictEqual(tests, expected)) {
    throw new Error('Frozen requirements tests changed after test design');
  }
  return tests;
}

// Git 基线与已确认的需求同时冻结。未进入需求阶段的历史任务保留原行为。
export function deliveryReview(rootDir) {
  return {
    begin(decision, workflowActivationId) {
      if (!fs.existsSync(path.join(rootDir, '.git'))) return null;
      const { input, includesTest } = collectDeliveryInput(rootDir);
      const { ref } = storeSnapshot(rootDir, input);
      const requirements = requirementsOf(decision, workflowActivationId);
      if (requirements?.examples) freezeExamples(rootDir, decision.acceptanceExamples);
      const tests = requirements && (decision.acceptanceTests || input.documents.some(doc => doc.role === 'acceptance'))
        ? frozenTests(rootDir, { ...input, paths: [], requirements }, decision.acceptanceTests, includesTest) : null;
      return { base: input.base, ...(ref ? { ref } : {}), ...(requirements ? { requirements } : {}), ...(tests ? { tests } : {}) };
    },
    bind(baseline, design) {
      const original = originalInput(rootDir, baseline);
      const { input, includesTest } = collectDeliveryInput(rootDir, original);
      input.requirements = baseline.requirements;
      const { executable, args, cwd } = (design.redCandidate || design.baseline).command;
      let mapping = design.acceptance ?? baseline.tests?.acceptance;
      if (mapping === undefined && !input.documents.some(doc => doc.role === 'acceptance')
        && args.length === 2 && args[0] === '--test') {
        mapping = input.requirements.acceptanceCriteria.map(criterion => ({ criterion, testName: criterion, testFile: args[1] }));
      }
      const tests = frozenTests(rootDir, input, mapping, includesTest);
      if (baseline.tests && !isDeepStrictEqual(baseline.tests, tests)) {
        throw new Error('Cannot replace tests accepted during requirements');
      }
      const native = nativeTest(executable, args) && tests.sources.every(file => args.slice(1).includes(file.name));
      if (fs.realpathSync.native(cwd) !== fs.realpathSync.native(rootDir)
        || !(tests.command ? isDeepStrictEqual(tests.command, [executable, ...args]) : native)) {
        throw new Error('Requirements receipt must run the declared tests in this workspace');
      }
      // 新的开发会话可以从测试设计刚落地的精确基线接手，仍审查整个原始增量。
      const designed = captureSessionBase(rootDir);
      return { ...baseline, tests, designBase: designed.ref || designed.original.base };
    },
    finish(baseline, decision, workflowActivationId) {
      const original = originalInput(rootDir, baseline);
      const { input, includesTest } = collectDeliveryInput(rootDir, original);
      if (!isDeepStrictEqual(baseline.requirements, requirementsOf(decision, workflowActivationId))) {
        throw new Error('Delivery requirements changed after clarification');
      }
      if (baseline.requirements) {
        input.requirements = baseline.requirements;
        input.tests = checkTests(rootDir, input, baseline.tests, includesTest);
      }
      const { ref } = storeSnapshot(rootDir, input);
      if (!ref) throw new Error('No delivery changes since the task began; review requires a non-empty diff');
      return ref;
    },
  };
}

export function deliveryStart(rootDir, snapshot) {
  return snapshot.deliveryBase.startsWith('review-snapshot:')
    ? readReviewSnapshot({ rootDir, ref: snapshot.deliveryBase }) : { base: snapshot.base };
}

export function resolveReviewInput(rootDir, ref) {
  const snapshot = readReviewSnapshot({ rootDir, ref });
  if (snapshot.deliveryBase) {
    const baseline = deliveryStart(rootDir, snapshot);
    const { input, includesTest } = collectDeliveryInput(rootDir, baseline);
    if (snapshot.requirements) {
      const id = snapshot.requirements.workflowActivationId;
      const owner = readByWorkflowId(statePaths(rootDir), id);
      if (owner?.workflowActivationId !== id || owner.deliveryBase?.requirements?.digest !== snapshot.requirements.digest
        || (owner.currentCommand?.review?.inputRef ?? owner.reviewVerdict?.diffRef) !== ref
        || !isDeepStrictEqual(requirementsOf(owner.requirementsDecision, id), snapshot.requirements)
        || (owner.deliveryBase.tests && !isDeepStrictEqual(owner.deliveryBase.tests, snapshot.tests))) {
        throw new Error('Delivery does not match the original requirements workflow');
      }
      input.requirements = snapshot.requirements;
    }
    if (snapshot.request) input.request = snapshot.request;
    reviewExamples(rootDir, input, includesTest);
    if (snapshot.tests) input.tests = checkTests(rootDir, input, snapshot.tests, includesTest);
    if (storeSnapshot(rootDir, input, true).ref !== ref) {
      throw new Error('Delivery changed after review started. Prepare a fresh review');
    }
  }
  return snapshot;
}

export function readReviewVerdict(rootDir, activationId) {
  const { stateRoot } = statePaths(fs.realpathSync.native(rootDir));
  const file = path.join(stateRoot, 'review-' + safeId(activationId, 'review activation') + '.json');
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 1024 * 1024 || path.relative(file, fs.realpathSync.native(file))) {
    throw new Error('Invalid review verdict file');
  }
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function readReviewSnapshot({ rootDir, ref }) {
  const digest = refPattern.exec(ref)?.[1];
  if (!digest) throw new TypeError('Invalid review snapshot reference');
  const file = snapshotPath(rootDir, digest);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error('Invalid review snapshot file');
  const snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (snapshot.kind !== 'rex.review-snapshot.v1' || sha256(JSON.stringify(snapshot)) !== digest) {
    throw new Error('Review snapshot digest mismatch');
  }
  return { ref, ...snapshot };
}
