# Public JSON API, schema version 1

Run the installed executable without a shell:

```text
rex-harness api --root <absolute-workspace>
```

Write exactly one UTF-8 JSON document to stdin and close stdin. Each process dispatches exactly one operation and exits. There is no resident server, MCP dependency or host-private import. Cancellation belongs to the caller: terminate the child process. Existing JS exports and compact/full CLI commands keep their contracts.

```json
{"schemaVersion":1,"operation":"request.evaluate","params":{"request":{"explicitIntent":"read-only"}}}
```

The response is exactly one compact JSON document followed by a newline on stdout. Successful envelopes contain `schemaVersion: 1`, `kind: "rex.api-response.v1"`, the recognized `operation`, `ok: true`, and `result` containing the canonical public JS result. A successful call exits 0. Domain outcomes such as `blocked` remain successful results: `ok` reports invocation success, not completion of the workflow.

```json
{"schemaVersion":1,"kind":"rex.api-response.v1","operation":"manifest.get","ok":false,"error":{"name":"Error","message":"Rex public API rejected the operation parameters"}}
```

Thrown failures exit 1. `error` contains `name`, `message`, and an optional string/number `code`. Protocol diagnostics use fixed messages. Domain diagnostics preserve error type and bounded error code but use a fixed summary because canonical exception messages can contain supplied paths, refs or credentials. Stacks, raw requests and exception objects are never echoed. Before recognizing an allowlisted operation, errors use `operation: ""`; subsequent errors retain that operation. API errors use stdout, with no diagnostic stderr output.

Requests are limited to **8 MiB**, including whitespace, measured as bytes. Responses are limited to **16 MiB**, including the final newline. An oversized result is replaced with a small error document before any stdout write. JSON nesting is limited to 128 levels, and non-finite numbers are rejected. Invalid UTF-8, malformed JSON, multiple documents, unsupported schema versions, operations or fields fail closed. Relevant protocol codes are `ERR_REX_API_JSON`, `ERR_REX_API_SHAPE`, `ERR_REX_API_OPERATION`, `ERR_REX_API_INPUT_LIMIT`, `ERR_REX_API_OUTPUT_LIMIT`, `ERR_REX_API_DEPTH`, and `ERR_REX_API_SERIALIZATION`.

## Operation parameters

`params` must be an object. The table lists allowed top-level keys; omitted optional values keep the JS defaults. Unknown parameter/option keys are rejected. Domain request, evidence and artifact validation remains owned by the listed public functions.

| Operation | `params` keys | Public JS operation / result |
| --- | --- | --- |
| `request.evaluate` | `request` | `evaluateSoftwareRequest(request)` |
| `workflow.start` | Start options below | `startSoftwareWorkflow(options)`; complete workflow, no persistence |
| `workflow.expected-command` | `workflow` | `expectedScenarioCommandForWorkflow(workflow)`; normalized scenario command or `null` |
| `workflow.advance` | `workflow`, `evidence`, `options` | `advanceSoftwareWorkflow(workflow, evidence, options)`; complete advancement result, no persistence |
| `workflow.read` | `workItemKey`, `workflowActivationId` | `readStandaloneWorkflow`; full standalone result |
| `workflow.find` | `workItemKey`, `workflowActivationId`, `activationId` | `findStandaloneWorkflow`; full standalone result |
| `workflow.persist` | `workflow` | `persistStandaloneWorkflow`; workflow |
| `workflow.standalone.start` | Start options except `providerBindings` | `startStandaloneWorkflow`; persists, seals current command token and returns full standalone result |
| `workflow.submit` | `activationId`, `commandToken`, `evidence`, `testabilityDecision`, `requirementsDecision`, `now` | `submitStandaloneEvidence`; validates current token, advances, persists, appends journal and returns full standalone result |
| `workflow.reconcile` | `workItemKey`, `workflowActivationId`, `commandToken`, `now` | `reconcileStandaloneWorkflow`; narrowly repairs an obsolete untouched ordinary RED after a verified completed strict cycle; full standalone result plus `reconciliation` |
| `activation.start` | `decision`, `options` | `startActivation(decision, options)`; canonical activation with explicit host ID |
| `activation.command` | `activation`, `options` | `nextCommand(activation, options)`; canonical current Provider Command or `null` |
| `evidence.validate` | `command`, `evidence`, `expectedScenarioCommand` | `validateCommandEvidence`; normalized evidence array |
| `artifact.normalize` | `artifactType`, `artifact` | Canonical artifact normalizer below |
| `delivery.start` | `input` | `startLongRunningDelivery(input, options)`; ledger and decision |
| `delivery.advance` | `ledger`, `evidence` | `advanceLongRunningDelivery(ledger, evidence, options)`; ledger and decision |
| `manifest.get` | `profile` | `toAiosManifest(createRexCapabilityPack({profile}))`; serializable declarations, no closures |
| `catalog.get` | `profile` | Aggregate public workflow recipes, profiles and declarations; exact result fields below |
| `projection.install` | `client`, `targetRoot` | `installClientProjection`; canonical installation/conflict result |
| `standards.measure` | Metric-dependent keys below | Canonical measurements or budget report |
| `standards.config` | No keys (`{}`) | `loadProjectConfig({rootDir})`; canonical project config result, including `configFound`, budgets, layers and validation errors |

Start options: `workflowActivationId`, `workItemKey`, `request`, `decision`, `evaluation`, `profile`, `providerBindings`, `activationIds`, `now`. Advance options: `providerBindings`, `testabilityDecision`, `requirementsDecision`, `activationIds`, `now`.

Activation start options accept `activationId` (required by the public JS API) and optional `profile`. Activation command options accept `profile` and `providerBindings`. These two public functions have no clock parameter: `now`, `activationIds` and callback fields are rejected instead of inventing timestamps or silently ignoring unsupported options. The tagged clock applies to workflow operations described above. `activation.advance` is deliberately absent; workflow advancement retains the canonical evidence/receipt boundary.

`catalog.get` returns exactly these fields: `workflowRecipes` from `listSoftwareWorkflowRecipes({profile})`, `profiles` from `listProfiles()`, and the public declarations `CAPABILITY`, `FACT`, `OBSERVATION`, `EXPLICIT_INTENT_MATRIX`, `rexNativeProviderBindings`. The declarations are values, including the provider binding array, not functions. Omitted `profile` uses the canonical default; all profile declarations remain included in `profiles`.

`workflow.expected-command` invokes the actual single-argument public signature. It returns the normalized scenario command for baseline hardening and TDD, `null` when no scenario applies, and the canonical error for legacy/unbound or incompatible testability decisions. It does not capture a receipt or advance anything. `standards.config` reads only the public loader's default `config/standards.json` under the CLI root; `readImpl`, `rootDir`, and custom config paths cannot be supplied. Config validation failures remain successful invocations with canonical `result.ok: false` and `result.errors`; nested `layers.ranks` Maps use the tagged Map form.

`request.evaluate` accepts canonical request keys: `message`, `explicitIntent`, `observations`, `completedCapabilities`, `testabilityDecision`, `requirementsDecision`, `profile`. Evidence refs and structured decisions are passed to Rex without substitution. `artifactType` is one of `requirements`, `testability`, `wayfinder`, `planning`, `review`, corresponding to `normalizeRequirementsDecision`, `normalizeTestabilityDecision`, `normalizeWayfinderArtifact`, `normalizePlanningArtifact`, `normalizeReviewVerdict`. Delivery `input` accepts `workItemKey`, `baseline`, `features`, `retryPolicy`.

## Values that cannot cross JSON directly

Callbacks are never accepted. Operations that validate receipts reconstruct the synchronous resolver locally as `ref => resolveStandaloneExecutionReceipt({rootDir, ref})`, using only the CLI workspace. No request may override `rootDir`, supply `resolveReceipt`, supply callback code or set `createActivationId`. To supply deterministic activation IDs, use optional `activationIds: ["id-1", "id-2"]` in start/advance options. IDs must be unique non-empty strings and are consumed in order. Exhaustion rejects the invocation if another activation is needed; omission keeps canonical random IDs.

When supplying `now`, use this explicit value:

```json
{"schemaVersion":1,"kind":"rex.api-date.v1","value":"2026-11-27T10:00:00.000Z"}
```

The timestamp must be canonical ISO UTC (`Date.toISOString()` form). The adapter reconstructs a `Date`, including for standalone journal methods that require `toISOString()`. Canonical workflow timestamps already returned as strings stay strings. Returned actual Dates use the same tagged form.

Returned Maps, including nested budget `byDisposition`, use ordered entry pairs:

```json
{"schemaVersion":1,"kind":"rex.api-map.v1","entries":[["src/main.mjs",42]]}
```

Map inputs accept this tagged form or an array of entry pairs. Keys must be unique strings; measurements require non-negative integers, and edge values require string arrays. Ordinary artifacts are never automatically revived merely because they contain a `kind` field.

## Standards metrics

| `params.metric` | Other allowed keys | Public JS function |
| --- | --- | --- |
| `fileLines` | `fileReads: [{path, content}]` | `measureFileLines` |
| `directoryEntries` | `trackedPaths: string[]` | `measureDirectoryEntries` |
| `duplicateLines` | `fileReads`, optional `windowLines` | `measureDuplicateLines` |
| `reverseDependencies` | `edges` as Map input, `layers: {order, prefixes}` | `parseLayerDeclaration`, then `measureReverseDependencyEdges` |
| `budget` | `rule`, `measurements` as Map input, optional `budgets`, `exemptions`, `baselines` | `applyBudgetRule` |

These measurements operate on caller-supplied content/paths, preserving the public JS ownership boundary. They do not read arbitrary workspace files or implement a second standards engine.

## Root and state ownership

`--root` is resolved once by the CLI; omission uses the process working directory. Repeated/unknown CLI arguments and JSON root overrides are rejected. Standalone reads, writes and receipt resolution use that root. Projection `targetRoot` retains the existing public API semantics: relative paths resolve from the workspace; absolute custom roots remain supported. The bundled package owns projection sources, so JSON cannot supply `packageRoot`. No new authorization or path-containment policy is introduced.

Pure workflow operations and `workflow.persist` preserve their existing JS semantics. In particular, persist does not seal a token or append accepted evidence. Use standalone start/submit for the canonical token rotation, replay rejection and append-only evidence journal. A successful state mutation may already be durable if the caller cancels afterward or if response serialization exceeds its bound; read the canonical stored state before retrying. The transport adds no transaction, rollback or state machine.

## Obsolete ordinary RED recovery

`workflow.reconcile` requires an existing selector and its current nonempty `commandToken`; if both selectors are supplied they must identify the same workflow. It is an explicit persisted mutation, with optional tagged `now`. It accepts no replacement request, evidence, requirements, testability decision, receipt resolver or activation factory.

```json
{"schemaVersion":1,"operation":"workflow.reconcile","params":{"workItemKey":"existing-work-item","commandToken":"current-execution-token"}}
```

Recovery applies only to active ordinary TDD at untouched `red`, with no completed stages or accepted active evidence, after a completed strict TDD activation for the original typed behavior-delta scenario. Rex verifies history consistency, the full strict capability contract and actual workspace receipts for RED, GREEN, refactor and strength checks against `expectedScenarioCommandForWorkflow`. Missing or mismatched receipts, malformed history, active evidence (including journaled evidence), stale tokens and previously consumed recovery tokens fail closed without writing workflow state.

Rex re-evaluates the unchanged request through its canonical selector and starts the next command with a fresh activation ID and sealed execution token. Ordinary TDD is never marked completed or added to history. Workflow identity, completed capabilities, activation history, requirements and testability remain unchanged. An append-only `rex.standalone-workflow-reconciliation.v1` event records the reason, superseded activation, next activation and a SHA-256 token fingerprint; it contains no fabricated evidence or raw token. Replaying the old token is rejected, including after restoring the old workflow JSON while retaining the journal.

The same standalone authorization gate protects `submitStandaloneEvidence` (`workflow.submit`), `reconcileStandaloneWorkflow` (`workflow.reconcile`) and `settleStandaloneTurn` (the existing `rex-harness settle --root <workspace>` JSON stdin/stdout CLI). A token must be nonempty, match the current command and have no consumed recovery fingerprint in the retained journal. Restoring workflow JSON through trusted raw persistence does not restore authorization. Submit and reconcile reject before evidence acceptance or writeback and leave state/journals unchanged; settlement returns a rejected result with reason `recovery_command_token_consumed` and appends only its rejection row, retaining the workflow, command token and evidence/recovery journal. Existing settlement effect binding, accepted-effect idempotency and material-token rollback checks retain their ordering. Pure stateless workflow APIs do not acquire persisted token authorization.

Success returns `outcome: "reconciled"` and `reconciliation: {reason, supersededActivationId, supersededCapabilityId, supersededStageId}`. Unrelated workflows and ordinary TDD without a completed strict cycle return `outcome: "unchanged"`, `reconciliation: null`, and preserve state, token and journal exactly. Recovery never implicitly runs during read/resume.

Public JS exposes `reconcileSoftwareWorkflow(workflow, {resolveReceipt, providerBindings?, createActivationId?, now?})` for pure domain reconciliation, and `reconcileStandaloneWorkflow({rootDir, workItemKey?, workflowActivationId?, commandToken, now?})` for persisted recovery. The pure function returns `{outcome, workflow, reconciliation}` without persistence or token sealing, just as other pure workflow methods do. The standalone owner performs token authorization, local receipt resolution, sealing, writeback and journaling; `workflow.persist` cannot substitute for this protocol.
