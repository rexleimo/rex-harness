import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { assertSoftwareWorkflowCommandContract } from '../workflows/software-workflow-runtime.mjs';

export function text(value) {
  return String(value || '').trim();
}

// 中文注释：standalone 的所有实际路径与文件读写只在此处定义，协议适配器不能复制。
export function statePaths(rootDir) {
  const root = path.resolve(text(rootDir) || process.cwd());
  const stateRoot = path.join(root, '.rex-harness');
  return Object.freeze({
    root, stateRoot,
    workflows: path.join(stateRoot, 'workflows'),
    activations: path.join(stateRoot, 'activations'),
    evidence: path.join(stateRoot, 'evidence'),
    receipts: path.join(stateRoot, 'receipts'),
    settlements: path.join(stateRoot, 'settlements'),
    reviewSnapshots: path.join(stateRoot, 'review-snapshots'),
  });
}

export function safeId(value, label) {
  const id = text(value);
  if (!/^[a-zA-Z0-9._-]+$/u.test(id)) throw new Error(`invalid ${label}: ${id || '(empty)'}`);
  return id;
}

function workItemFile(paths, workItemKey) {
  const key = text(workItemKey);
  if (!key) throw new TypeError('standalone workflow requires workItemKey');
  return path.join(paths.workflows, `${sha256(key)}.json`);
}

function activationFile(paths, workflowActivationId) {
  return path.join(paths.activations, `${safeId(workflowActivationId, 'workflowActivationId')}.json`);
}

export function evidenceFile(paths, workflowActivationId) {
  return path.join(paths.evidence, `${safeId(workflowActivationId, 'workflowActivationId')}.ndjson`);
}

export function receiptFile(paths, receiptId) {
  return path.join(paths.receipts, `${safeId(receiptId, 'receiptId')}.json`);
}

export function settlementFile(paths, workflowActivationId) {
  return path.join(paths.settlements, `${safeId(workflowActivationId, 'workflowActivationId')}.ndjson`);
}

export function atomicWriteJson(target, value, { mode } = {}) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode });
  fs.renameSync(temporary, target);
}

export function readJson(target, expectedKind) {
  let value;
  try {
    value = JSON.parse(fs.readFileSync(target, 'utf8'));
  } catch (error) {
    throw new Error(`invalid rex standalone state: ${target}: ${error.message}`, { cause: error });
  }
  if (value?.kind !== expectedKind) throw new Error(`invalid rex standalone state: ${target}`);
  return value;
}

export function sealCurrentCommand(workflow) {
  if (!workflow.currentCommand) return workflow;
  return Object.freeze({ ...workflow, currentCommand: Object.freeze({ ...workflow.currentCommand, executionToken: randomUUID() }) });
}

export function writeWorkflow(paths, workflow, { expectedStatus, expectedCommandToken } = {}) {
  const target = activationFile(paths, workflow.workflowActivationId);
  if ((expectedStatus !== undefined || expectedCommandToken !== undefined) && fs.existsSync(target)) {
    const current = readJson(target, 'rex.software-workflow-activation.v1');
    if (expectedStatus !== undefined && current.status !== expectedStatus) {
      throw new Error(`rex standalone CAS precondition failed: expected status ${expectedStatus}, found ${current.status}`);
    }
    if (expectedCommandToken !== undefined && current.currentCommand?.executionToken !== expectedCommandToken) {
      throw new Error('rex standalone reconciliation requires the current Command token');
    }
  }
  atomicWriteJson(target, workflow);
  atomicWriteJson(workItemFile(paths, workflow.workItemKey), {
    schemaVersion: 1,
    kind: 'rex.standalone-work-item.v1',
    workItemKey: workflow.workItemKey,
    workflowActivationId: workflow.workflowActivationId,
    status: workflow.status,
    updatedAt: workflow.updatedAt,
  });
  return workflow;
}

export function readByWorkflowId(paths, workflowActivationId) {
  const target = activationFile(paths, workflowActivationId);
  if (!fs.existsSync(target)) return null;
  const workflow = readJson(target, 'rex.software-workflow-activation.v1');
  try {
    assertSoftwareWorkflowCommandContract(workflow);
  } catch (error) {
    throw new Error(`invalid rex standalone workflow command contract: ${target}: ${error.message}`, { cause: error });
  }
  return workflow;
}

export function readByWorkItem(paths, workItemKey) {
  const target = workItemFile(paths, workItemKey);
  if (!fs.existsSync(target)) return null;
  const index = readJson(target, 'rex.standalone-work-item.v1');
  if (index.workItemKey !== text(workItemKey)) throw new Error(`rex standalone work-item index mismatch: ${target}`);
  const workflow = readByWorkflowId(paths, index.workflowActivationId);
  if (!workflow) throw new Error(`rex standalone workflow is missing: ${index.workflowActivationId}`);
  return workflow;
}

export function listWorkflows(paths) {
  if (!fs.existsSync(paths.activations)) return [];
  return fs.readdirSync(paths.activations, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => readJson(path.join(paths.activations, entry.name), 'rex.software-workflow-activation.v1'));
}

export function appendJournal(paths, workflowActivationId, record) {
  fs.mkdirSync(paths.evidence, { recursive: true });
  fs.appendFileSync(evidenceFile(paths, workflowActivationId), `${JSON.stringify(record)}\n`, 'utf8');
}

export function readJournalRows(paths, workflowActivationId) {
  const target = evidenceFile(paths, workflowActivationId);
  if (!fs.existsSync(target)) return [];
  return fs.readFileSync(target, 'utf8').split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
}

export function appendEvidence(paths, workflow, command, evidence, now) {
  appendJournal(paths, workflow.workflowActivationId, {
    schemaVersion: 1,
    kind: 'rex.standalone-evidence.v1',
    workflowActivationId: workflow.workflowActivationId,
    activationId: command.activationId,
    capabilityId: command.capabilityId,
    stageId: command.stageId,
    evidence,
    recordedAt: now.toISOString(),
  });
}

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function observedAt(now) {
  const value = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(value.getTime())) throw new TypeError('execution receipt now must be a valid date');
  return value.toISOString();
}
