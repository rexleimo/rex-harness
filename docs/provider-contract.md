# Provider 契约

Provider Binding 是某个语义 Capability 的可执行入口。Catalog 只绑定 rex 自己打包的 Skill 或 Reviewer；集成宿主不能覆盖为外部 Provider。

支持的 Provider 类型：

- `skill`：可发现的 Coding Agent Skill；
- `agent`：根据 `risk-domain` 选择的专项 Reviewer。

Binding 不能包含触发规则。Provider 可用性属于执行宿主；不可用时必须报告，而不是改选一个语义不同的 Provider。

## Command

每次只允许执行当前一条 Command：

```json
{
  "type": "provider.invoke",
  "activationId": "activation-1",
  "capabilityId": "software.requirements.clarify",
  "recipeId": "software.requirements.clarify.recipe",
  "stageId": "clarify",
  "reasonCode": "acceptance-criteria-missing",
  "triggerEvidenceRefs": ["request:current"],
  "provider": {
    "kind": "skill",
    "id": "rex-requirements",
    "source": "bundled",
    "instructionsRef": "skill-sources/rex-requirements/SKILL.md"
  },
  "expectedEvidence": [
    { "anyOf": ["acceptance-criteria-recorded", "assumptions-recorded"] },
    { "anyOf": ["non-goals-recorded", "assumptions-recorded"] },
    "first-slice-identified",
    "requirements-decision-recorded"
  ],
  "executionToken": "host-or-standalone-token"
}
```

`expectedEvidence` 支持 `anyOf` 收敛组：组内任一 kind 满足即算该契约项达成（如验收标准或假设记录二选一），用于为澄清会话提供时间盒出口，防止无限询问；未决项可记录为假设（`assumptions-recorded`）后收敛解锁。

Provider 必须返回真实 Evidence 引用后停止。它不能调用下一 Provider、修改 Activation、重选 Capability 或决定 Team/Harness promotion。

## Evidence

基础规则由 `validateCommandEvidence()` 统一执行：

- 只能提交当前 `expectedEvidence` 中的 kind（`anyOf` 组按组内 kind 展开匹配）；
- 每个 Evidence 必须至少有一个带协议前缀的 ref，例如 `artifact:`、`command:`、`diff:`；
- placeholder、TODO、TBD 和无协议路径被拒绝；
- standalone CLI 和 AIOS 手工入口都必须携带当前 Command token；
- Evidence 被接受后 token 轮换，旧 token 不可重放。

独立 CLI 使用：

```bash
rex-harness evidence \
  --activation activation-1 \
  --command-token <token> \
  --evidence acceptance-criteria-recorded=artifact:requirements
```

AIOS 中的 Skill runner 使用单行 Envelope：

```text
AIOS_REX_EVIDENCE={"schemaVersion":1,"activationId":"activation-1","evidence":[...]}
```

Agent Provider 使用单一原生 JSON Handoff，字段为：

```text
schemaVersion, agentId, role, status, findings, blockers,
evidenceRefs, filesReviewed, recommendedNextSteps
```

AIOS 额外验证 Agent 身份、角色、晋级和执行证据，保存 Handoff artifact，再适配为 rex typed Evidence。这个协议与 Team/Subagent 的通用交接协议不同，不能混用。

AIOS 只能执行当前 Rex Command 中绑定的内置 Provider；它不会加载外部 playbook 或把第三方仓库 vendoring 到 `rex-harness`。

## Client Projection Ownership

`installClientProjection()` 在每个 Rex-managed Skill 目录写入 `.rex-projection.json`。marker 记录 canonical payload 的 SHA-256；marker 自身不参与 payload digest。marker 是一致性元数据，不是可单独伪造的 ownership 证明。

更新规则 fail-closed：

- 所有 canonical source、当前 digest、history 和目标快照先完成 preflight，缺 source 不会留下前序部分安装；
- 目标不存在时 staged install；提交前若目标被创建则返回 conflict；
- payload 与 canonical 完全相同且没有 marker 时，可以安全 adopt；marker/link 非普通文件时拒绝写入；
- 破坏性 update 只有在 target payload 命中 `src/clients/projection-history.json` 的审核 canonical digest 时才允许，合法 marker 本身不足以授权覆盖；
- staging 期间目标发生变化、目标为 symlink/junction、marker 无效或未知用户内容一律保留并报告 conflict；
- 替换前的旧目录不会自动删除，而会保留在 discovery root 外的 `.rex-projection-recovery/`，用于崩溃/回滚恢复；自 0.10.0 起，成功安装（无 conflict/error）会按 skill 修剪该目录，每个 skill 只保留最近 2 份 `.rex-backup-*`（mtime 排序）；归属严格匹配 `.rex-backup-<skillId>-<uuid>` 格式，因此 skillId 互为前缀的邻居不会互占保留额；无法归属的条目（废弃 skill 备份、`_purged-*` 等非备份形态）一律不动，冲突/错误轮不修剪，修剪结果在结果的 `prunedRecoveryBackups` 里报告。

结果返回互斥的 `installed`、`updated`、`migrated`、`adopted`、`skipped`，以及 `conflicts`、`errors`、`recoveries`、`prunedRecoveryBackups` 和带 digest/reason 的 `conflictDetails`。AIOS lifecycle 必须把 update/migrate/adopt 视为实际变更，不能误报 `unchanged`。

## Bound review input and acceptance

A review Command exposes `review.inputRef` and `review.verdictRef`. For a direct request the agent declares a Git scope through AIOS `reviewDeclaration` or Rex `start --intent review --review-declaration '{"scope":"worktree"}'`. Use `commit` with `target` or `range` with `base` and `target` for historical review. The snapshot includes the selected version of the specification and repository standards.

For sparse worktrees, Rex checks the Git index flags against `git sparse-checkout check-rules -z` and compares a private index copy with the frozen starting tree. Only excluded paths still tracked with `skip-worktree` may be absent without counting as deletions. Staged removals and changes outside the checkout remain in scope. Excluded standards, specifications and project acceptance files are read from the index. If Git cannot verify the rules or the input exceeds the existing size limit, review stops.

For Git delivery the runtime freezes the workspace at test design or the first implementation stage. The review compares final files with that baseline in a temporary Git index. This excludes pre-existing changes, including earlier edits to the same file. Concurrent writes after the baseline are indistinguishable from task edits. Use separate workspaces for independent writers. A changed HEAD, empty delta or stale delivery cannot be accepted. A new task or explicit review scope is needed when the reviewed work changes.

Read `rex-harness review-input --ref <inputRef>`. Write one `rex.standards-spec-review.v1` document at the Command's artifact path under `.rex-harness/`. Bind `diffRef` to the snapshot, `fixedPoint` to its merge base or base, and `specSource` to its spec path (null when missing). Include the snapshot and `activation:<activationId>` in `evidenceRefs`. Both `standards-review-recorded` and `spec-review-recorded` must reference the same input and verdict. Repeat `--evidence kind=ref` for each pair on the CLI.

Only an explicit complete pass without hard findings closes the task. Failed validation leaves the current command available. The normalized verdict is saved in the workflow so changing the artifact later cannot change the recorded result. The verifier checks the artifact and bindings. Technical judgment remains the reviewer's responsibility.

## Testing a managed delivery

For a code review, declare `acceptance` before running the receipt. Each item binds one behavior to one named test in a project-relative file. Repeating a test identity is rejected. A pre-existing `rex.acceptance.json` can supply the list independently of the reviewing client.

```json
{
  "schemaVersion": 1,
  "acceptance": [
    { "criterion": "An empty cart costs zero", "testFile": "cart.test.mjs", "testName": "empty cart" }
  ]
}
```

The native adapter observes Node 24 test events and line coverage for `node --test` with optional test file arguments. The delivery tool returns the complete receipt command as `verification.argv`. This runs in the caller's environment. The MCP server does not execute it. Only uniquely identified passing tests count. A skipped, pending, absent or ambiguous case cannot discharge a criterion. Rex accepts regular test files from the Git baseline or the reviewed change set and binds their content hashes. Runtime state directories and untracked ignored files cannot supply acceptance tests. The managed review returns `test-files-outside-delivery` with the affected paths for correction. On submit, reconnect and exit Rex rechecks the receipt and the report. Non-review receipts retain their ordinary process semantics.

For a different test system a pre-existing project contract may pin an exact command array in `command`. The owner of that adapter is responsible for emitting a single JSON result on standard output. The result has `kind` equal to `rex.test-run.v1`, boolean `success`, a `passed` array of objects with `file` and `name`, and a `files` array with `path` and one-based executed `lines`. The reviewer cannot supply the command or report through the MCP. The adapter is a trust boundary. Review contracts and adapter code before using them.

Every changed file outside the declared tests, documentation and verified data changes needs a hit on a new or replaced line. A change to test files alone must include an executed declared test. Deletions and files without executable line coverage can require a separate explicit review. Pure documentation changes may retain their explicit exemption. Coverage is measured for the run as a whole. It does not prove that assertions are sufficient or that a reviewer listed every behavior from a natural-language request.

A delivery can prove test registration from committed Node entry points. Rex compares the launcher's inputs at the start of work with the frozen patch. It accepts only ordered insertions of distinct files into a nonempty list. Each insertion must resolve to a changed file with a uniquely mapped passing case in this activation's native Node receipt. `coverage.registrations` records the manifest, key path, package, script, optional launcher and repository-relative test file. Product coverage and independent checks still apply.

- A root or nested `package.json` can extend an existing literal `node --test file ...` script. Paths are relative to the package. Shell operators, expansion, options, glob patterns, traversal and unrelated setting changes do not qualify.
- For other JSON files, a committed, unchanged local ESM launcher must select the exact list. During receipt capture a restricted child links committed sources with a virtual Node environment. It observes a single native test invocation without launching the suite. Reverting just the changed list must reproduce the previous file selection with the same flags. An imported file or a lookalike array alone supplies no proof.
- Discovery is bounded to 16 changed JSON files, 16 levels and 16 changed lists per file. It considers up to 32 literal launcher commands using the existing bounded module graph. Local static imports, a small virtual temporary directory surface and Node test concurrency are supported. Unsupported dependencies, dynamic discovery and timeouts supply no registration proof. Registration proves only the mapped cases that actually ran.

### Delivery from confirmed requirements

In a Git workflow, a ready `rex.requirements-decision.v1` carries its decision reference, digest, workflow activation and ordered `acceptanceCriteria` into the delivery Command. Each criterion needs at least one passing test. A test may cover several criteria and a criterion may require several tests. The triple of criterion, file and test name must be unique. All declared links are checked against the report, with each file run once by the generated Node command. The requirement list is fixed before implementation. No project manifest is needed.

- The requirements stage may already have executable cases. Its optional `acceptanceTests` uses the same array of `criterion`, `testFile` and `testName` entries shown above. Rex freezes those files when opening the delivery baseline. A project contract, when present, must cover the requirements and its existing bindings remain mandatory.
- Test design may supply `testabilityDecision.acceptance` to associate each original criterion with a distinct case. For a single explicit `node --test <file>` the default test names equal the criteria. Rex freezes the mapping and file hashes at test design. Changing an approved test requires a new decision and workflow.
- For an approved implementation slice without a separate test-design step, `aios_delivery.review` returns missing test files, the focused receipt command and the next call's fields. The client supplies the resulting receipt and mapping on review. The original implementation Command advances to review only with the required evidence. The review then requires its own verified receipt on the frozen delta. Direct verdict submissions must include this receipt reference too.
- Managed runs match the original Git baseline or the frozen test-design baseline. Ambiguous active workflows block selection. A completed delivery is tied to the run that obtained it. A new task needs its own workflow.

The runtime checks identifiers, source hashes, executed tests and changed lines. Assertion quality still depends on the tests. For example, an exact integer result cannot distinguish rounding down from rounding up. An independently fixed case with a fractional intermediate value can make that difference observable.

### Ordinary Codex requests

For a new managed `codex exec` with a positional request or a piped request on its own, and for AIOS single-turn Codex calls, the host keeps the trimmed input in memory. It writes only its SHA-256 digest and length to the transient run file. A pre-existing confirmed requirements decision or project contract remains authoritative. Unmanaged and interactive clients without a captured request continue to use their existing review contract. Documentation-only changes retain their existing verification mode.

For an ordinary code change, `aios_delivery.review` accepts `requestParts` alongside `acceptance`. Supply one part for each distinct criterion, in order of first appearance in the acceptance list. Joining the nonempty parts without a separator must reproduce the full trimmed request exactly. Exact criteria can double as the parts. The review stores per-part lengths in UTF-16 code units and SHA-256 digests of the UTF-8 text. The host checks the parts against its original input before accepting the run. A requirements workflow opened during this run also needs this binding on its assessment. This proves correspondence to the input and execution of the named cases. A single case can contain several assertions. The runtime cannot determine whether every behavior is exercised or a particular expectation is correct.

An incomplete mapping, missing test files, missing assessment fields, missing receipt or absent named cases can return a structured gap with `nextCall`. A corrected test location on changed code must go through a fresh snapshot and receipt. A returned review retains the original criteria and partition. Tests fixed by an upstream decision remain pinned. A loaded and trusted Stop hook can return the outstanding gap once. A repeated unresolved Stop terminates without accepting the change. The MCP service never runs project tests or changes approval settings.

### Independent business examples

The requirements owner may supply `acceptanceExamples` on the ready decision. For a direct development request, a host can call `observeDelivery(root, request, { examples })` before editing. These sources are mutually exclusive. The project acceptance file continues to own its own mappings. The managed AIOS launcher accepts an optional host envelope via `AIOS_CODEX_EXAMPLES_FILE`, containing the SHA-256 `requestDigest` of the trimmed request and `examples`. The launcher removes this variable from the client environment. No review or submit parameter can set the examples.

An example identifies a workspace-relative JavaScript file, its exported function and JSON arguments. Supply a JSON `expected` value or an expected native `throws` type (`Error`, `RangeError`, `TypeError`). Optional `linearTo` declares one exact linear interval with safe integer endpoints. Rex visits every intermediate integer output, computing each corresponding input directly from the endpoints. The following relationship yields 101 checks including the two endpoints.

```json
[{ "file": "scale.mjs", "export": "convert", "args": [0], "expected": 100,
   "linearTo": { "argument": 0, "input": 10, "expected": 0 } }]
```

Use this interval only for a relation known to be linear across its full range. Separate examples never imply interpolation. Discontinuities, thresholds, non-linear rules and exceptional inputs need their own examples. The expanded batch is limited to 2048 examples and 512 KiB. The owner must supply trusted, non-sensitive expectations. The scheme provides integrity checks within the workflow. Workspace users can read local evidence.

Rex stores the batch by digest before development. A successful review test command triggers one separate Node process in the receipt CLI with a minimal environment, read permissions, an eight-second timeout and an output limit. It invokes deterministic exports with the supplied inputs. Only JSON results and declared error types are supported. Output on stdout from the module invalidates the report. The parent checks the results and binds the execution to the activation, snapshot and receipt. Exit code zero on the developer test command alone cannot satisfy this check.

A discrepancy returns the first bounded counterexample and counts. Missing, corrupt or incomplete output blocks acceptance. A direct delivery can retry with a new snapshot and receipt. Requirements reviews remain subject to the original workflow's fixed input rules. Successful submission reports `independent.status` as `passed` or `not-provided`. Without an independent source, normal coverage verification still applies and no independent business result is claimed.

### Automatic repository checks

A native Node delivery without supplied examples or a pinned command can reuse contracts in the Git commit fixed at task start. No setup is required.

- Rex follows up to three static relative imports or re-exports from a committed `.test` or `.spec` suite importing `node:test` to a changed tracked module. Node parses explicit `.js`, `.mjs`, `.ts` and `.mts` paths. A filename match alone earns no credit. Shorter paths take priority and each suite runs once per side.
- Tests and their directly imported local JSON documents come from Git. This preserves existing assertions against JSON Schema, OpenAPI examples and other fixtures even if the working test or expectation is weakened. Product imports keep their own JSON resolution. The project supplies the executable assertions. Standalone documents do not imply a callable endpoint or a validation rule.
- Rex compares the names exported by reachable local ESM entries declared in committed package.json `exports`. Linking runs no module bodies. Removing a known name fails, additions are allowed. This check covers linkable relative modules, up to 32 modules per entry. Dynamic imports, package aliases, wildcard mappings, signatures and HTTP behavior without an executable contract are outside its scope.

The receipt CLI replays the committed suites twice in separate read-restricted Node processes. The first run restores changed modules to their state at task start, including staged and unstaged edits from the frozen delivery snapshot. Git reconstructs these edits in an isolated index. The second uses the working implementation. Both use the workspace for other dependencies and fixtures. Each run has eight seconds and a bounded report. This is intended for deterministic, trusted repositories. Node permissions are not a security sandbox for hostile code.

A lost pass (including a skip), a changed or new failure, or an invalid second run blocks acceptance. The same failure must recur at the same test location with a matching error digest to qualify as preexisting. Only digests are retained for error details. The comparison reports unchanged failures separately as `preexisting` with the first affected test in `existing`. They do not count toward `passed` or `total`. The status is `preexisting` when such issues remain without regressions, and `failed` when any regression is present. The receipt binds the comparison to the active snapshot. `independent.source` is `git`. Missing candidates, unsupported imports, an unavailable baseline or an exceeded discovery budget return `not-provided` with a reason. The discovery limits are 64 changed modules, 96 candidate modules, 16 suites, 32 local JSON documents and 2 MiB of source per input. The receipt records indirect paths, documents and checked entries in `contracts`. It marks truncated selection with `limited` and lists suites with no comparable baseline cases under `unavailable`. These suites contribute no passes. Existing coverage rules still apply. This comparison preserves known behavior and cannot infer missing requirements or approve intentionally changing old expectations.

### Evidence beyond a passing assertion

During isolated Git replay, Rex observes synchronous Node `assert.throws(fn, ErrorSubclass)` calls from the selected suites. The original assertion still decides whether the exception matches. For calls that succeed on both sides, Rex compares the exception's own nonempty string or safe integer `path` and `code` values at the same committed call site and occurrence. A changed or missing value fails the independent check. A changed message alone has no effect. The receipt reports a comparison count and changed locations under `contracts.exceptions`. It stores neither exception values nor their hashes. Matching comparisons do not increase the passed-test count. This assumes stable identifiers and call order. It cannot infer omitted inputs or distinguish a correction to an existing identifier from an incompatible change.

Changed, tracked JSON documents may provide their own evidence when the repository has no corresponding test.

- An existing relative local `$schema` link binds a JSON data file to the schema in Git. Removing the link or editing the schema in the worktree cannot weaken that check.
- In OpenAPI 3.1 JSON, a committed inline `requestBody.content["application/json"].example` is replayed against the operation's inline schema. Only changes exercised by that example can provide coverage. This protects accepted examples, without invoking endpoints or inferring negative examples.
- The bounded checks understand scalar types, `enum`, `const`, numeric bounds and object properties and requirements. They are not general schema validation. Remote references, regular expressions, composed schemas and unknown constraints do not supply coverage. The limit is 32 changed JSON files and 16 nested levels.
- Only data changes covered by the bound constraints qualify for `contracts.validated`. This list is verified with the independent receipt before use. Other files still require ordinary coverage. The command, mapped acceptance tests and all existing review checks remain mandatory.
