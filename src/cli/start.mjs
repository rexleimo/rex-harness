import { prepareReviewSnapshot } from '../standalone/review-snapshot.mjs';
import { startStandaloneWorkflow } from '../standalone/store.mjs';
import {
  booleanOption,
  option,
  parseOptions,
  rootOption,
} from './options.mjs';
import { presentCliWorkflow } from './workflow-output.mjs';

export function runStart(args, { cwd = process.cwd() } = {}) {
  const options = parseOptions(args, { booleanFlags: ['full'] });
  const rootDir = rootOption(options, cwd);
  const explicitIntent = option(options, 'intent') || null;
  const declarations = options.get('review-declaration') || [];
  const observations = [];
  if (declarations.length) {
    if (declarations.length !== 1 || explicitIntent !== 'review') {
      throw new Error('One --review-declaration requires --intent review');
    }
    const declaration = JSON.parse(declarations[0]);
    const { ref } = prepareReviewSnapshot({ rootDir, declaration });
    if (!ref) throw new Error('Selected review scope has no changes');
    observations.push({ kind: 'change.diff-ready', evidenceRefs: [ref] });
  }
  const result = startStandaloneWorkflow({
    rootDir,
    workItemKey: option(options, 'work-item', { required: true }),
    request: {
      message: option(options, 'message', { required: true }),
      explicitIntent, observations,
    },
    profile: option(options, 'profile', { fallback: 'default' }),
  });
  return presentCliWorkflow(result, { full: booleanOption(options, 'full') });
}
