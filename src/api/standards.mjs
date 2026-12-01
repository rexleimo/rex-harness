import {
  applyBudgetRule, measureDirectoryEntries, measureDuplicateLines, measureFileLines,
  measureReverseDependencyEdges, parseLayerDeclaration,
} from '../index.mjs';
import { decodeMap, object, transportError } from './value-codec.mjs';

function strings(value) {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function fileReads(value) {
  if (!Array.isArray(value)) throw transportError('fileReads must be an array');
  for (const file of value) {
    object(file, ['path', 'content'], 'fileReads item');
    if (typeof file.path !== 'string' || typeof file.content !== 'string') {
      throw transportError('fileReads items require string path and content');
    }
  }
  return value;
}

export function measureStandards(params) {
  switch (params.metric) {
    case 'fileLines':
      object(params, ['metric', 'fileReads']);
      return measureFileLines(fileReads(params.fileReads));
    case 'directoryEntries':
      object(params, ['metric', 'trackedPaths']);
      if (!strings(params.trackedPaths)) throw transportError('trackedPaths must be an array of strings');
      return measureDirectoryEntries(params.trackedPaths);
    case 'duplicateLines':
      object(params, ['metric', 'fileReads', 'windowLines']);
      return measureDuplicateLines(fileReads(params.fileReads), {
        ...(params.windowLines === undefined ? {} : { windowLines: params.windowLines }),
      });
    case 'reverseDependencies':
      object(params, ['metric', 'edges', 'layers']);
      return measureReverseDependencyEdges(decodeMap(params.edges, strings), parseLayerDeclaration(params.layers));
    case 'budget': {
      object(params, ['metric', 'rule', 'measurements', 'budgets', 'exemptions', 'baselines']);
      const measurements = decodeMap(params.measurements, (value) => Number.isInteger(value) && value >= 0);
      return applyBudgetRule({ ...params, measurements });
    }
    default:
      throw transportError('unsupported standards metric');
  }
}
