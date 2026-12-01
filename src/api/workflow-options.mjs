import { resolveStandaloneExecutionReceipt } from '../index.mjs';
import { decodeDate, object, transportError } from './value-codec.mjs';

export function receiptOptions(rootDir) {
  return { resolveReceipt: (ref) => resolveStandaloneExecutionReceipt({ rootDir, ref }) };
}

export function workflowOptions(value, rootDir, keys) {
  object(value, [...keys, 'activationIds', 'now'], 'workflow options');
  const { activationIds, now, ...options } = value;
  if (now !== undefined) options.now = decodeDate(now);
  if (activationIds !== undefined) {
    if (!Array.isArray(activationIds) || activationIds.some((id) => typeof id !== 'string' || !id.trim())) {
      throw transportError('activationIds must contain unique non-empty string IDs');
    }
    const ids = activationIds.map((id) => id.trim());
    if (new Set(ids).size !== ids.length) throw transportError('activationIds must contain unique non-empty string IDs');
    // 中文注释：显式 ID 按调用顺序消费；耗尽必须拒绝，不能悄悄随机补齐破坏宿主关联。
    let index = 0;
    options.createActivationId = () => {
      if (index >= ids.length) throw transportError('activationIds exhausted');
      return ids[index++];
    };
  }
  return { ...options, ...receiptOptions(rootDir) };
}
