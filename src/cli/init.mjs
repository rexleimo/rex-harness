import { installClientProjection } from '../clients/install.mjs';
import { booleanOption, option, parseOptions, rootOption } from './options.mjs';

export function runInit(args = [], { cwd = process.cwd() } = {}) {
  const options = parseOptions(args, { booleanFlags: ['entry-only'] });
  return installClientProjection({
    client: option(options, 'client', { required: true }),
    rootDir: rootOption(options, cwd),
    ...(booleanOption(options, 'entry-only') ? { mode: 'entry-only' } : {}),
  });
}
