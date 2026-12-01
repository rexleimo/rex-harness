import path from 'node:path';
import { errorResponse, runTransport } from '../api/transport.mjs';
import { transportError } from '../api/value-codec.mjs';

export async function runApi(args, input = process.stdin) {
  try {
    // Explicit local compatibility mode matches the public JS API's error fields.
    // JSON input cannot enable it. The default transport remains redacted.
    const publicErrors = args.at(-1) === '--public-errors';
    if (publicErrors) args = args.slice(0, -1);
    if (args.length !== 0 && (args.length !== 2 || args[0] !== '--root'
      || typeof args[1] !== 'string' || !args[1].trim() || args[1].startsWith('--'))) {
      throw transportError('usage: rex-harness api [--root <workspace>]');
    }
    return await runTransport(input, path.resolve(args[1] ?? process.cwd()), { publicErrors });
  } catch (error) {
    return errorResponse(error);
  }
}
