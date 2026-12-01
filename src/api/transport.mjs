import { dispatchOperation, hasOperation } from './dispatch.mjs';
import { assertDepth, encodeValue, INPUT_LIMIT, isTransportError, object, OUTPUT_LIMIT, transportError } from './value-codec.mjs';

export function errorResponse(error, operation = '', { publicErrors = false } = {}) {
  // 中文注释：领域异常可能拼接引用、路径或用户数据。保留类型/错误码，文案使用固定摘要，避免凭据回显。
  const name = publicErrors && typeof error?.name === 'string' ? error.name
    : ['Error', 'TypeError', 'RangeError', 'SyntaxError'].includes(error?.name) ? error.name : 'Error';
  const code = error?.code;
  const response = {
    schemaVersion: 1, kind: 'rex.api-response.v1', operation, ok: false,
    error: {
      name,
      message: publicErrors && typeof error?.message === 'string' || isTransportError(error)
        ? error.message : 'Rex public API rejected the operation parameters',
      ...(typeof code === 'number' && Number.isFinite(code)
         || typeof code === 'string' && (publicErrors || /^[a-zA-Z][a-zA-Z0-9_-]{0,127}$/u.test(code)) ? { code } : {}),
    },
  };
  if (Buffer.byteLength(JSON.stringify(response)) + 1 > OUTPUT_LIMIT) {
    return errorResponse(transportError('API response exceeds 16 MiB', 'ERR_REX_API_OUTPUT_LIMIT'), operation);
  }
  return response;
}

export async function runTransport(input, rootDir, options = {}) {
  let operation = '';
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of input) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > INPUT_LIMIT) throw transportError('API request exceeds 8 MiB', 'ERR_REX_API_INPUT_LIMIT');
      chunks.push(buffer);
    }
    let request;
    try {
      request = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    } catch {
      throw transportError('API request must be one UTF-8 JSON document', 'ERR_REX_API_JSON');
    }
    assertDepth(request);
    object(request, ['schemaVersion', 'operation', 'params'], 'API request');
    if (request.schemaVersion !== 1) throw transportError('API request schemaVersion must be 1');
    if (!hasOperation(request.operation)) throw transportError('unsupported API operation', 'ERR_REX_API_OPERATION');
    operation = request.operation;
    const result = dispatchOperation(operation, request.params, rootDir);
    const response = { schemaVersion: 1, kind: 'rex.api-response.v1', operation, ok: true, result: encodeValue(result) };
    // 中文注释：成功结果先完整编码并计字节；超限时只输出错误，绝不把部分 JSON 写到 stdout。
    if (Buffer.byteLength(JSON.stringify(response)) + 1 > OUTPUT_LIMIT) {
      throw transportError('API response exceeds 16 MiB', 'ERR_REX_API_OUTPUT_LIMIT');
    }
    return response;
  } catch (error) {
    return errorResponse(error, operation, options);
  }
}
