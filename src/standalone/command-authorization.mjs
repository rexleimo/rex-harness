import { readJournalRows, sha256, text } from './state-files.mjs';

/**
 * 持久化命令入口共享授权：当前 token 匹配还不够，恢复日志中的已消费 token
 * 即使因旧 JSON 回写重新成为当前 token，也不能再次驱动证据或结算写入。
 * 返回拒绝原因，由调用者保留各自的异常或只追加结算拒绝协议。
 */
export function authorizeStandaloneCommand(paths, workflow, commandToken) {
  if (!text(commandToken) || !text(workflow?.currentCommand?.executionToken)
    || workflow.currentCommand.executionToken !== commandToken) {
    return Object.freeze({
      authorized: false,
      reason: 'stale_command_token',
      message: 'rex standalone command requires the current Command token',
    });
  }
  const journal = readJournalRows(paths, workflow.workflowActivationId);
  const fingerprint = sha256(commandToken);
  if (journal.some((row) => row.kind === 'rex.standalone-workflow-reconciliation.v1'
    && row.commandTokenFingerprint === fingerprint)) {
    return Object.freeze({
      authorized: false,
      reason: 'recovery_command_token_consumed',
      message: 'rex standalone Command token was already consumed by reconciliation',
    });
  }
  return Object.freeze({ authorized: true, journal });
}
