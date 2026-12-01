# ADR 0003: Reconcile obsolete ordinary RED through the canonical workflow owner

Status: accepted.

## Context

Persisted workflows from the earlier selector can contain an untouched ordinary TDD RED after the same typed scenario completed strict TDD. Retiring the historical RED fact prevents new duplicates, but does not safely repair already persisted activations. Marking the ordinary activation complete would fabricate execution history. Editing a host's workflow fields would create a second state machine and bypass command-token ownership.

## Decision

Expose pure `reconcileSoftwareWorkflow(workflow, options)` and persisted `reconcileStandaloneWorkflow({rootDir, workItemKey?, workflowActivationId?, commandToken, now?})` through the public package. JSON `workflow.reconcile` forwards only selectors, the current token and optional tagged clock. Reads and resume do not repair state implicitly.

The domain gate admits only active ordinary TDD at RED with stage index zero, empty evidence and no completed stages, with one corresponding completed strict activation and consistent completed-capability/history records. The original typed testability receipt, scenario provenance and strict recipe completion must verify. The full strict capability evidence contract is checked using `validateCommandEvidence`, `evaluateEvidence` and `expectedScenarioCommandForWorkflow`; every historical execution-receipt reference is checked, including command and required exit status. Standalone supplies only its local receipt resolver. Missing or inconsistent evidence rejects the operation.

After validation, recovery and normal advancement invoke the same `selectNextWorkflow` implementation in `software-workflow-runtime.mjs`. Shared state construction/selection lives once in `software-workflow-state.mjs`; evidence contracts live once in `workflow-evidence.mjs`. The recovery module owns eligibility validation only. These coherent extractions keep every workflow and standalone module within 400 lines and each directory within eight entries, without a file-budget exception or catch-all utility directory.

The standalone owner validates the current nonempty token, checks journal evidence and consumed recovery-token fingerprints, seals the new command through its existing token owner, writes the canonical workflow and appends a separate `rex.standalone-workflow-reconciliation.v1` event. `standalone/command-authorization.mjs` owns the shared current-token and recovery-journal authorization for evidence submission, reconciliation and settlement. A recovery-consumed token cannot drive any persisted command after old workflow JSON is restored. State paths remain solely in `standalone/state-files.mjs`; execution capture/resolution remains in `standalone/execution-receipts.mjs`. Public adapters know neither filesystem paths nor selection rules. Existing settlement effect binding, accepted-effect idempotency and material-token rollback guards remain intact.

## Consequences

Workflow identity, request, completed capabilities, settled activation history, requirements and testability remain unchanged. The superseded ordinary activation receives no evidence and never becomes completed history. A selected next command has a fresh activation ID and execution token. The recovery event records the superseded activation separately, with a reason and token fingerprint rather than a raw token.

Inapplicable ordinary workflows return an exact no-op. Invalid applicable workflows and stale tokens reject without mutation. Normal replay is rejected by the new token; restoring the old workflow JSON cannot bypass the retained journal's consumed-token check.

Authorization runs before advancement/writeback on all persisted command-consuming paths. Submit and reconcile throw without changing state or journals. Settlement preserves its append-only rejection protocol: it returns `recovery_command_token_consumed`, adds a rejected settlement row with a token fingerprint and does not alter the workflow or evidence/recovery journal. Pure stateless workflow APIs and raw persistence retain their trusted lower-level contracts; raw persistence does not revive journal-revoked authorization.

Durability retains the existing standalone atomic-file replacement and append-only journal model. It does not add a multi-file transaction or cross-process locking protocol. As with standalone evidence submission, callers must read canonical stored state after interruption or a response-delivery failure rather than assume rollback.

## Verification

Scenario and standalone tests build a complete strict cycle through public start/advance APIs using actual subprocess receipts, then construct only the obsolete empty RED fixture. Tests cover canonical review selection, unchanged history/receipts, separate journal append, token rotation, ordinary and rollback replay, malformed history, wrong commands, missing RED/GREEN/refactor/strength receipts, active evidence and ordinary unfinished TDD. Public JSON tests compare the complete result to canonical JS selection and presentation, and verify rejected parameter overrides. Package/architecture tests enforce exports, adapter boundaries, one continuation owner and module/directory budgets.

The cross-entry rollback regressions first reconcile through the public API, restore only the old JSON through raw persistence while retaining the recovery journal, and replay actual valid RED receipts through JS submission/settlement, the spawned JSON `workflow.submit` API and the existing settlement JSON CLI. They require no workflow/evidence mutation, exactly one appended settlement rejection where applicable, and no raw token in journal records. All four reproduced acceptance before the shared authorization fix.
