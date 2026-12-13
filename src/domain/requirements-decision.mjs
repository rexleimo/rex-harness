import { isDeepStrictEqual } from 'node:util';
import { normalizeRequirementsReadiness } from './requirements-readiness.mjs';
import { OBSERVATION } from './observation-kinds.mjs';
import { normalizeObservations } from './observation-kinds.mjs';

export const REQUIREMENTS_DECISION_KIND = 'rex.requirements-decision.v1';
const DECISION_REF_PATTERN = /^(?:artifact|command|diff|evidence|intent|receipt):[^\s]+$/u;
const EVIDENCE_REF_PATTERN = /^[a-z][a-z0-9+.-]*:[^\s]+$/iu;
const PLACEHOLDER_PATTERN = /(?:placeholder|todo|tbd|example-only|真实引用)/iu;
const DECISION_KEYS = new Set([
  'schemaVersion',
  'kind',
  'decisionRef',
  'acceptanceCriteria',
  'acceptanceTests',
  'acceptanceExamples',
  'nonGoals',
  'firstSlice',
  'observations',
  'readiness',
]);
const FIRST_SLICE_KEYS = new Set(['outcome', 'verification']);
const DECISION_OBSERVATIONS = new Set(Object.values(OBSERVATION));

function assertPlainObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
}

function text(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  const normalized = value.trim();
  if (PLACEHOLDER_PATTERN.test(normalized)) throw new TypeError(`${label} must not be a placeholder`);
  return normalized;
}

function textList(value, label) {
  if (!Array.isArray(value) || value.length === 0) throw new TypeError(`${label} must be a non-empty array`);
  return Object.freeze(value.map((item, index) => text(item, `${label}[${index}]`)));
}

// 需求、测试设计和项目清单共用一种测试定位契约。这里只验证标识，不解释条件的含义。
export function normalizeAcceptanceTests(entries) {
  const label = value => typeof value === 'string' && value.trim() && value.length <= 512;
  if (!Array.isArray(entries) || !entries.length || entries.length > 128
    || entries.some(item => !label(item?.criterion) || !label(item.testName) || !label(item.testFile)
      || item.testFile.startsWith('-') || item.testFile.includes('\\') || item.testFile.includes(':')
      || item.testFile.split('/').some(segment => !segment || segment === '.' || segment === '..')
      || Object.keys(item).length !== 3)
    || new Set(entries.map(item => JSON.stringify([item.criterion, item.testFile, item.testName]))).size !== entries.length) {
    throw new TypeError('Expected unique acceptance links (criterion, testFile, testName)');
  }
  return Object.freeze(entries.map(({ criterion, testFile, testName }) => Object.freeze({ criterion, testFile, testName })));
}

function normalizeFirstSlice(value) {
  assertPlainObject(value, 'firstSlice');
  if (Object.keys(value).some((key) => !FIRST_SLICE_KEYS.has(key))) {
    throw new TypeError('firstSlice contains an unknown field');
  }
  return Object.freeze({
    outcome: text(value.outcome, 'firstSlice.outcome'),
    verification: text(value.verification, 'firstSlice.verification'),
  });
}

// 独立样例来自开发前的决定或宿主，只允许数据，不接受脚本或命令。
function invalidExamples() {
  throw new TypeError('Invalid independent acceptance examples');
}

// 只有上游明确声明线性关系时，才逐个整数输出反推输入。先做整数运算再除，避免累加误差。
function* expandExample({ linearTo, ...example }) {
  yield example;
  if (linearTo === undefined) return;
  const { argument, input, expected } = linearTo ?? {};
  const start = example.args[argument];
  const count = Math.abs(example.expected - expected);
  if (![argument, start, input, example.expected, expected].every(Number.isSafeInteger)
    || Object.keys(linearTo).length !== 3 || count < 1 || count >= 2048 || input === start
    || !Number.isSafeInteger(Math.max(Math.abs(start), Math.abs(input)) * count)) invalidExamples();
  for (let i = 1; i <= count; i++) {
    const args = [...example.args];
    args[argument] = (start * (count - i) + input * i) / count;
    yield { ...example, args, expected: example.expected + i * Math.sign(expected - example.expected) };
  }
}

export function normalizeExamples(examples) {
  if (!Array.isArray(examples) || !examples.length || examples.length > 2048) invalidExamples();
  const encode = value => new TextEncoder().encode(value).length;
  const text = JSON.stringify(examples);
  if (encode(text) > 512 * 1024) invalidExamples();
  const copy = JSON.parse(text);
  if (!isDeepStrictEqual(examples, copy)) invalidExamples();
  const results = [];
  let bytes = 1;
  for (const e of copy) {
    if (typeof e?.file !== 'string' || e.file.length > 512 || !['.js', '.mjs', '.cjs'].some(ext => e.file.endsWith(ext))
      || e.file.includes('\\') || e.file.includes(':') || e.file.includes('\0')
      || e.file.split('/').some(s => !s || ['.', '..', '.git', '.rex-harness', '.aios', 'node_modules'].includes(s.toLowerCase()))
      || typeof e.export !== 'string' || !e.export.trim() || e.export.length > 128 || !Array.isArray(e.args)
      || Object.keys(e).length !== (Object.hasOwn(e, 'linearTo') ? 5 : 4)
      || !(Object.hasOwn(e, 'expected') || ['RangeError', 'TypeError', 'Error'].includes(e.throws))) invalidExamples();
    for (const item of expandExample(e)) {
      bytes += encode(JSON.stringify(item)) + 1;
      if (bytes > 512 * 1024 || results.length >= 2048) invalidExamples();
      results.push(item);
    }
  }
  return results;
}

export function normalizeRequirementsDecision(raw = {}) {
  assertPlainObject(raw, 'requirementsDecision');
  if (Object.keys(raw).some((key) => !DECISION_KEYS.has(key))) {
    throw new TypeError('requirementsDecision contains an unknown field');
  }
  if (raw.schemaVersion !== 1) throw new TypeError('requirementsDecision schemaVersion must be 1');
  if (raw.kind !== REQUIREMENTS_DECISION_KIND) {
    throw new TypeError(`requirementsDecision kind must be ${REQUIREMENTS_DECISION_KIND}`);
  }
  const decisionRef = text(raw.decisionRef, 'decisionRef');
  if (!DECISION_REF_PATTERN.test(decisionRef)) throw new TypeError('decisionRef must use a supported evidence protocol');
  const acceptanceCriteria = textList(raw.acceptanceCriteria, 'acceptanceCriteria');
  const nonGoals = textList(raw.nonGoals, 'nonGoals');
  const firstSlice = normalizeFirstSlice(raw.firstSlice);
  const observations = normalizeObservations(raw.observations);
  if (observations.length === 0) throw new TypeError('requirementsDecision observations must be non-empty');
  for (const observation of observations) {
    if (!DECISION_OBSERVATIONS.has(observation.kind)) {
      throw new TypeError(`requirementsDecision observation kind is not registered: ${observation.kind}`);
    }
    if (!observation.evidenceRefs.every((ref) => EVIDENCE_REF_PATTERN.test(ref))) {
      throw new TypeError(`requirementsDecision observation contains an invalid evidence ref`);
    }
    if (!observation.evidenceRefs.includes(decisionRef)) {
      throw new TypeError(`requirementsDecision observation must reference ${decisionRef}`);
    }
  }
  return Object.freeze({
    schemaVersion: 1,
    kind: REQUIREMENTS_DECISION_KIND,
    decisionRef,
    acceptanceCriteria,
    ...(raw.acceptanceTests === undefined ? {} : { acceptanceTests: normalizeAcceptanceTests(raw.acceptanceTests) }),
    ...(raw.acceptanceExamples === undefined ? {} : { acceptanceExamples: normalizeExamples(raw.acceptanceExamples) }),
    nonGoals,
    firstSlice,
    observations: Object.freeze(observations),
    // 历史 artifact 保持可读；新提交是否允许推进由工作流边界验证。
    ...(raw.readiness === undefined ? {} : { readiness: normalizeRequirementsReadiness(raw.readiness) }),
  });
}

export function requirementsDecisionEvidenceRef(decision) {
  return normalizeRequirementsDecision(decision).decisionRef;
}
