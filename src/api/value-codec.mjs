export const INPUT_LIMIT = 8 * 1024 * 1024;
export const OUTPUT_LIMIT = 16 * 1024 * 1024;
const MAX_DEPTH = 128;
const TRANSPORT_ERROR = Symbol('rex-api-transport-error');

export function transportError(message, code = 'ERR_REX_API_SHAPE') {
  return Object.assign(new TypeError(message), { code, [TRANSPORT_ERROR]: true });
}

export const isTransportError = (error) => error?.[TRANSPORT_ERROR] === true;

export function object(value, keys, label = 'params') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw transportError(`${label} must be an object`);
  }
  if (Object.keys(value).some((key) => !keys.includes(key))) {
    throw transportError(`${label} contains an unsupported field`);
  }
  return value;
}

export function assertDepth(value, depth = 0) {
  if (depth > MAX_DEPTH) throw transportError('JSON nesting exceeds 128 levels', 'ERR_REX_API_DEPTH');
  if (typeof value === 'number' && !Number.isFinite(value)) throw transportError('JSON numbers must be finite');
  // 中文注释：按深度遍历，不为宽数组一次性堆积全部节点；递归栈由 128 层协议上限约束。
  if (Array.isArray(value)) {
    for (const child of value) assertDepth(child, depth + 1);
  } else if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) assertDepth(value[key], depth + 1);
  }
}

export function decodeDate(value) {
  object(value, ['schemaVersion', 'kind', 'value'], 'now');
  if (value.schemaVersion !== 1 || value.kind !== 'rex.api-date.v1' || typeof value.value !== 'string') {
    throw transportError('now requires a rex.api-date.v1 value');
  }
  const date = new Date(value.value);
  if (Number.isNaN(date.getTime()) || date.toISOString() !== value.value) {
    throw transportError('now requires a canonical ISO UTC timestamp');
  }
  return date;
}

export function decodeMap(value, validateValue) {
  let entries = value;
  if (!Array.isArray(value)) {
    object(value, ['schemaVersion', 'kind', 'entries'], 'map');
    if (value.schemaVersion !== 1 || value.kind !== 'rex.api-map.v1') {
      throw transportError('map requires a rex.api-map.v1 value or entry pairs');
    }
    entries = value.entries;
  }
  if (!Array.isArray(entries)) throw transportError('map entries must be an array');
  const result = new Map();
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string'
      || result.has(entry[0]) || !validateValue(entry[1])) {
      throw transportError('map requires unique string keys and valid entry values');
    }
    result.set(entry[0], entry[1]);
  }
  return result;
}

// 中文注释：仅在传输边界编码 Map/Date；普通 artifact 不自动复活带 kind 的对象，避免改变领域数据。
export function encodeValue(value, depth = 0) {
  if (depth > MAX_DEPTH) throw transportError('result nesting exceeds 128 levels', 'ERR_REX_API_DEPTH');
  if (value instanceof Map) {
    return { schemaVersion: 1, kind: 'rex.api-map.v1', entries: [...value].map(([key, item]) => [
      encodeValue(key, depth + 1), encodeValue(item, depth + 1),
    ]) };
  }
  if (value instanceof Date) {
    return { schemaVersion: 1, kind: 'rex.api-date.v1', value: value.toISOString() };
  }
  if (Array.isArray(value)) return value.map((item) => encodeValue(item, depth + 1));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => [key, encodeValue(item, depth + 1)]));
  }
  if (typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint'
    || (typeof value === 'number' && !Number.isFinite(value))) {
    throw transportError('public result cannot be represented as JSON', 'ERR_REX_API_SERIALIZATION');
  }
  return value;
}
