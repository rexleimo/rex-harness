# Changelog

本文件记录 `rex-harness` 独立产品的公开变化。版本遵循 Semantic Versioning。

## [2.1.0] - 2026-12-14

### Added

- Client projection now supports `full`, `entry-only`, and `auto` modes (`installClientProjection` `mode` option and `rex-harness init --entry-only`). `entry-only` projects only `rex-workflow`, prunes secondary Rex skill projections with valid markers, and records `projectionMode` in `.rex-projection.json` so `auto` upgrades preserve the active mode.

## [2.0.1] - 2026-12-14

### Fixed

- Worktree reviews retain Git's timestamp check for same-size edits when copying the index. A rapid edit to a tracked file can no longer disappear from the review because the private copy received a later timestamp. The regression test covers both a tracked edit alone and an edit alongside an untracked file.

## [2.0.0] - 2026-12-13

### Breaking changes

- For a direct review, declare the worktree, commit or range explicitly. Review providers must read the snapshot at `review.inputRef` and submit a matching structured verdict at `review.verdictRef`. An incomplete review or a request for changes blocks acceptance.
- Delivery now checks evidence against the reviewed changes and the acceptance criteria captured at task start. Integrations must submit the required receipts and check the Rex acceptance result before reporting success.

### Added

- Node deliveries can check coverage and replay committed tests, their JSON fixtures and reachable package exports against a baseline. Rex reports unchanged failures separately and rejects regressions. The provider contract describes the supported cases and discovery limits.
- Worktree snapshots include new files and distinguish sparse checkout omissions from deletions. Historical reviews use the selected Git objects.

## [1.1.0] - 2026-12-02

### Added

- Public one-shot `rex-harness api --root <workspace>` JSON transport calls an explicit allowlist of existing public JS operations. Schema version 1 covers request evaluation, software and standalone workflows, expected scenario commands, activation creation/current commands, evidence and typed artifacts, receipt-bound delivery, serializable manifests/catalogs, custom-root projections, project standards config and measurements with explicit Map/Date forms. Activation advancement stays outside the transport. Requests are bounded to 8 MiB and responses to 16 MiB; failures produce one JSON stdout envelope and exit 1 without echoing domain input values. Existing CLI commands and JS exports remain compatible.

### Fixed

- Recovery-consumed command tokens remain revoked across persisted evidence submission, reconciliation and turn settlement after old workflow JSON is restored. All three entry points share journal-backed authorization before advancement or writeback. Settlement retains append-only rejection records and its existing material-token and idempotency guards; pure workflow APIs and raw persistence keep their trusted lower-level semantics.

## [1.0.0] - 2026-10-30

### Breaking changes

- Requirements-stage submissions and new requests carrying a requirements decision must include `readiness`. The typed record reports decision ids/dependencies/status/impact/rationale/evidence, happy/failure walkthroughs, feasibility and alignment. Ready cannot contain open nodes, critical assumptions, unknown feasibility or pending alignment. Missing/blocked readiness retains the current clarification Command and token; declared nested receipt refs use the existing receipt validator.
- Historical decisions still normalize and read. A historical partial clarification can add readiness without changing its accepted fields; old later-stage runs are not silently reinterpreted. New callers must enrich their records rather than relying on evidence-kind completion.

### Changed

- `rex-requirements` adopts upstream decision-tree/frontier analysis and stronger closure, adds evidence-backed feasibility walkthroughs, and removes three-round automatic implementation unlock. It keeps one-decision-at-a-time interaction, fact research and reuse of existing authorization.
- Eight authored eval scenarios cover dependency discovery, critical assumptions, failure paths, low-impact defaults, preserved scope and legacy enrichment. Static certification and deterministic runtime tests do not constitute a model-performance benchmark.
- Prepared locally for release; no tag, push or publication is implied by this entry. Public contract tightening warrants a major version under repository policy.

## [0.13.0] - 2026-10-26

### Added

- **`rex-debug` 把“做完了某个阶段”写成可核对的证据**（`skill-sources/rex-debug/SKILL.md`）。此前它只列出五个阶段，却没说什么才算做完，于是“回路能复现”“考虑过 5 个假设”“这是正确的测试接缝”“修复已验证”都可以没有产物地说出口，审阅方也无法分辨。现在：
  - 阶段 1 先要求建立**能跑的反馈回路**再谈假设：10 种构造手段按速度排序，四条回路判据（red-capable / deterministic / fast / agent-runnable），每条回路断言附**执行回执**；非确定性问题必须先给复现率契约并把复现率提上去，回路建不出来就是 `blocked` 而不是一个说得过去的猜测。
  - 阶段 2 先写 3-5 个按可能性排序、**可证伪**的假设（各自说明“观察到什么就排除它”），每个探针必须写明它区分哪些假设；性能问题先记录基线测量才允许提因。
  - 阶段 3 把“不存在正确的测试接缝”当作一条**发现**退回阶段 2，而不是硬挤一个能变红的测试；假红必须与 pristine 基线 diff 后才能判定，不允许宜称“偶发”。
  - 阶段 4/5：插桩统一 `[DEBUG-xxxx]` 标记（清理是一次 grep），抓取前先脱敏，清理写进变更摘要，确认的假设随修复一起进 commit/PR 供后人证伪。
  - 交付状态词表**不变**（`blocked`/`degraded`/`partial`/`complete`/`verified`）：按 `skill-sources/PROMPT-AUTHORING.md`，新判据是自报证据字段而不是新状态——加状态词是闭集漏口。

### Fixed

- **`skill-sources/**` 整树钉 LF，不再只钉 `SKILL.md`**。原规则只覆 `skill-sources/**/SKILL.md`，而 `core.autocrlf=true` 会把**任何未钉的文本资产在检出时刷成 CRLF**：实测本仓 41 个 skill-sources 文件里 23 个磁盘为 CRLF（`rex-debug/evals/evals.json` 磁盘 1240B 对 blob 1217B，`typesafe-ai/LICENSE` 1089B 对 1068B），而**blob 全为纯 LF**。宿主侧的投影守卫是逐字节快照全等，于是 21 字节的行尾差被当成内容变化，永久挡住未受管副本的收养。现在 `skill-sources/** text=auto eol=lf`（`text=auto` 保留 git 自身的二进制识别；本树当前零二进制）。工作树刷新只做“删除并恢复磁盘上为 CRLF 且 `git diff --quiet` 通过的文件”：刷新后 CRLF 计数为 0，**没有一个 blob 发生变动**（`git status -- skill-sources` 为空，`git add --renormalize` 因而是空操作）。

## [0.12.0] - 2026-10-22

### Added

- **可移植工程标准引擎与 `standards check` 命令**（公开产品面）：目录项数、单文件行数、重复行、依赖方向四条量化规则共用同一个处置模型 —— `pass` / `exempt`（必须写理由）/ `baseline`（存量，只许收缩）/ `violation`。预算、豁免、存量、分层都来自项目自己的 `config/standards.json`；引擎不接受也不返回任何根目录参数，`--root` 由调用方决定。
- **每条规则的默认预算只有一个 owner**：清单在 `src/domain/quantitative-rules.mjs`，项目只能覆盖。宿主侧曾各自持有的私有数字（目录 8、文件 400）已迁进引擎，本包内保留回归断言，防止“同一条规则两个 owner”。
- **分层声明与依赖方向判定**：`layers` 段（`order` 外层→内层 + `prefixes` 前缀→层名）是项目自己声明的事实，引擎只把**内层指向外层**的边判红；未声明分层或缺模块图一律 SKIP 并说明缺什么，绝不产出猜测式违规。配置错误码扩到闭集五个（新增 `invalid-layer`：改声明与改预算、改存量、补理由是四种不同的处置动作）。
- **重复行度量（近似等级，第一期）**：连续 6 行归一化文本相同的窗口，预算 0（零容忍是合法声明）。局限写进清单与测试：改名就看不见、窗口以下的相似不算、单文件自重复不算。
- **模块图自给**：`standards check --write-edges` 从本仓库 tracked 源码生成 `.aios/standards/module-edges.json`（正则近似，非 AST）。第三方安装面因此不需要任何宿主替它递数据。
- **`--freeze` / `--strict`**：`--freeze` 把当前存量写进 `baselines` 并报告数量，从此该仓库进入门禁；`--strict` 保留“未配置也拦”的旧行为，用于先看真相。

### Changed

- **首次运行不再把存量仓库刷成红灯**：没有 `config/standards.json` 时，命令进入报告模式（`STOCK` 前缀、每规则最多 20 行、全量走 `--json`、退出码 0）。理由：**你没配置过的门不该弄挂你的构建**。库层 `runStandards` 默认仍是严格口径，宿主自有门禁（如 pretest）不受影响。实测：某真实仓库 `--rule directoryEntries` 从 1077 行红 / exit 1 变成 63 行报告 / exit 0；`--freeze` 后 `baseline=169 blocking=0 exit=0`，再新增一项立刻 `kind=growth` 红灯。
- 规则的 `coverage` 区分 `all-entities`（一个都没量到 = 度量坏了，报 `measure-error` 且 exit 1）与 `matching-entities`（稀疏结论是正常结果）。此前“0 个也没量到”的守卫会把干净的稀疏规则误判成故障。
- `domain` 模块不再引用命令层：`collectModuleEdges` 的扩展名清单改为参数注入，避免本包自己的架构守卫判出它声称要拦的那种反向依赖。

### Fixed

- 依赖方向门的输入检查把“输入齐备”（供给函数返回 null）误当成“本构建供不了这个输入”，导致这条规则在任何项目上都静默 SKIP。判定改为先区分“没有这条供给规则”再取“检查返回的原因”，齐备即通过。
- `runStandards` 缺省 `readImpl` 时每次读文件都抛错并被吞掉，于是 `fileLines` 在 1425 个候选文件上报 `measured=0 / status=ok / exit 0`（静默假通过）。现在量不到任何实体是结构化 `measure-error` + exit 1，只有“tracked 但工作树已删”的 ENOENT 允许不计入。
- `git:` 证据引用只校验形状不校验合法性：改为要求 7-40 位小写十六进制；`receipt:` 引用在**所有** evidence 种类上都要能在 receipt 存储里解析（此前只查 allowlist 种类，审查阶段的伪造引用能通过）。

## [0.11.1] - 2026-10-17

### Fixed

- `rex-pr` 第 1 步只写了裸 `rex-harness <cmd>`，把「入口名不对」和「未安装」两件不同的事混成一件：宿主托管时故意不把 `rex-harness` 装进全局 PATH，因此照技能执行会得到 `command not found`，并被误报成「无 rex 运行时 / 无工作项」——一个合法的收口因此被假阴性拦住。现在技能同时声明两种被支持形态（独立安装 `rex-harness <cmd>` / 宿主托管入口），要求先换入口重试、再用 `doctor` 判运行时存在性，并把停机原因分为三类：入口名错 / 运行时不存在 / Evidence 未收口。同时修正 `--root` 语义：状态命令传工程根（`.rex-harness/` 所在），`doctor` 传 rex 包根——把工程根喂给 `doctor` 会为 14 个 Provider 刷出 `missing Provider instructions` 与 `status: invalid`，那是参数用错，不是安装坏了。`projection-history.json` 登记 rex-pr 新的 payload digest；`rex-workflow` 等其余 skill 仍只写裸 `rex-harness <cmd>`，同类风险未普查。

## [0.11.0] - 2026-10-15

### Added

- **新编排 skill `rex-implement-spec`**：面向独立安装用户的「整份 spec 端到端实现」编排入口——用户给出含验收标准与工单图的 spec 时，在 rex-harness CLI 证据链之上安排前沿派发（client 原生子代理 + 每工单 git worktree + 集成分支）与 rex-code-review 收口。它不是 Provider、不被 Capability Command 选择、不发明 per-ticket work-item 语义（一个 spec 对应一个工作项），与 `rex-workflow` 同属编排面。附带 3 条 evals（2 train + 1 validation，schema 2），覆盖三类压力：用户要求跳过规划全并行、子代理自我报告完成、收口时部分完成冒充交付。
- **新编排 skill `rex-pr`**：工作流收口后的 PR 编排入口——前提是 compact response 已 `completed`（`command=null`、`missingEvidence=[]`），未到 completed 就 fail-closed 报缺口；正文三节（最小可视摘要、before/after 真实命令输出——禁止勾选框自证声明、merge danger 的 one-way/two-way door 与爆炸半径判定）；PR 创建走客户端原生 git/gh，不引入新外部服务。完成判据仍是 CLI completion criteria，不是 PR 本身。附带 3 条 evals：未完成催开 PR、声明替代输出、merge danger 走过场。
- **新编排 skill `rex-retro`**：独立用户面的会话复盘——复盘一次会话只找「该改环境而不是改代码」的候选（导航指针、确定性检查、编码标准、AGENTS.md 增删、工具经济性、无效指令、信息可达性七类），framework-free：不依赖 ContextDB / skill-workshop / `.aios/`，取证靠对话记录 + git + 仓库记录文件。铁律是只提案不改文件，落地走仓库自己的既有受控流程，不新开第二条写入路径；每条候选必须带源引用，七类逐类交代「未见」。与父仓库 AIOS 绑定版 `retro` 双面并存（同 grill ↔ rex-requirements 先例）。附带 3 条 evals：顺手落地施压、无引用候选、机械违规降级成检查。
- `install.mjs` 新增导出 `orchestrationSkillIds`（`rex-implement-spec`、`rex-pr`、`rex-retro`）并接入 `skillIds()`；`skillIds()` 改为导出，`scripts/refresh-projection-history.mjs` 与投影契约测试改为复用它，消除 id 清单的第三份拷贝。`projection-history.json` 登记三个 canonical digest。发布时 standalone 安装面将多投影三个 skill（现 14 → 17）。

## [0.10.1] - 2026-10-15
### Tests

- skills: 新增 `standardsReferenceConsumers` 登记表（公开面导出）与 `tests/skills/standards-provider-wiring.test.mjs`：
  每个代码生产 Provider 必须在正文开始之前引用 `rex-engineering-standards`，登记表为空即红。之前这条 wiring 只存在于散文里，
  没有任何机器担保（本仓库据此实测过 30 条 SKILL.md 送达漂移）。

### Added

- feat(standards): 新增公开面 `resolveStandardConfig()` / `STANDARD_CONFIG_ERROR_CODES`：项目侧配置只允许声明
  `budgets` 与 `exemptions`，未知键、非正整数预算、缺 `reason` 的豁免返回结构化错误（`unknown-key` /
  `invalid-budget` / `missing-reason`）而不是静默回落默认值——静默豁免等于给规则偷偷加第二个 owner。
  配套 `tests/domain/standard-config.test.mjs` 5 条用例。
- feat(standards): 公开面导出机器可读的 `QUANTITATIVE_STANDARD_RULES` 清单，
  把标准 §4 可以客观判定的几条（目录条目 8 / 单文件 400）给出一份机器可读的单一权威。之前这些数字只活在散文和宿主仓常量里，
  同一个数两个 owner；现在下游使用者与宿主适配层都从公开面读数，项目侧只允许声明覆盖项与豁免理由。语义类标准（§1 依赖方向、
  §2 模块深度）不在这个清单里。



### Added

- **双语文档站**：`website/` 新增 Astro + Tailwind v4 文档站（en/zh 双语），自定义域名 `harness.rexai.top`。纯产品文档面：`src/` 与 v0.10.0 逐字节相同，无 API、契约或行为变化，故为 patch 版本。

## [0.10.0] - 2026-10-14

### Added

- **recovery 备份保留修剪（work-8）**：`installClientProjection` 在成功轮（无 conflict/error）结束后修剪 `.rex-projection-recovery/<root>/`：按 skill 归属只保留最近 2 份 `.rex-backup-*`（mtime 排序），结果新增 `prunedRecoveryBackups`（被删路径只读数组）。归属按 install 侧的真实命名格式 `.rex-backup-<skillId>-<uuid>` 严格匹配——skillId 互为前缀的邻居（如 `rex-tdd` / `rex-tdd-advanced`）不会被归到同一个桶，否则它会占用邻居 skill 的保留额并被误删（已用反例对比验证）。无法归属的条目（废弃 skill 的备份、`_purged-*` 等非备份形态）一律不动；冲突/错误轮完全不修剪——出问题的安装可能需要更多恢复点。修复 recovery 目录只增不减的缺陷（历史上父仓库工作区累积 93 个备份 / ~1.16MB）。新模块 `src/clients/recovery-prune.mjs`。

## [0.9.1] - 2026-10-01

### Fixed

- `projection-history.json` 登记 rex-requirements 0.9.0 新 canonical digest。0.9.0 改了 SKILL.md 却漏跑 `scripts/refresh-projection-history.mjs`，客户端投影安装因此报 "projection history is missing the current digest"——本条目只是补登记，无行为变化。

## [0.9.0] - 2026-10-01

### Added

- **rex-requirements 新增"写回仓库文档"步骤**：盘问确立的结论当场落盘，不再只活在会话和工作项里。领域术语在用户回答确立时实时 upsert 到仓库根 `CONTEXT.md` 词汇表（一行定义 + 一行"为什么"，不重写用户手写内容）；通过澄清预算或被用户明确拍板的决策写成 `docs/adr/NNNN-<slug>.md` 轻量 ADR（背景/决策/后果，编号递增不重用）。与 `assumptions-recorded` 的分界写死在规则里：假设是待验证的，不落 ADR；已裁决的才落。原"找到第一个可验证切片"顺延为步骤 5。
- 动机：pi 0.99+ 生态的 `/grill-with-docs` 模式验证了"带状态盘问"的价值——interviews 本身 rex-requirements 已有，缺的是 CONTEXT.md/ADR 写回半边；同时跨会话知识路由在记忆层走 ContextDB（pull-based，召不回等于没有），仓库文档是 push-in-your-face 的补充车道，两者不冲突。

## [0.8.0] - 2026-09-28

### Fixed

- **工程标准真正被触发**：`rex-engineering-standards` 之前随包发布但没有任何地方引用它，所
  以“基线”只是一份不会被加载的文档。现在 `rex-implement` / `rex-design` / `rex-code-review` /
  `rex-refactor-hardening` 四个代码生产类 Provider 技能把“先读该标准”写为流程第一步，
  并把文件粒度约束归入各自的完成自查门。
- `tests/skills/skill-sources.test.mjs` 新增触发链守卫：四个 Provider 技能必须点名每个共享参照
  技能，否则构建失败——防止同类“零引用技能”静默回归。

### Added

- `rex-engineering-standards` 新增§4 文件粒度基线（单一职责、~400 行软预算、kebab-case 命名、
  禁止语义空洞拆分）与对应的 Definition of Done 条目；其余章节顺序号同步上提。
- `scripts/refresh-projection-history.mjs`：从真实技能目录重算 canonical digest 并追加登记到
  `src/clients/projection-history.json`，修正“改了技能忘登记投影升级凭证”这一类缺陷。

### Changed

- **导出重命名**：`src/clients/install.mjs` 的 `rexSharedSkills`（对象数组）改为
  `sharedReferenceSkillIds`（技能 id 字符串数组）。名称直接表达“随投影分发、但非 Capability
  Provider”的语义；共享技能无需额外元数据字段。0.x 内的破坏性导出变更，因此抬 minor 版本。
- 投影计数保持 14 个技能；Qoder 客户端技能根（`.qoder/skills`）保留。

验证：`npm test` 215/215 通过；`rex-engineering-standards` 历史 digest 保位（append-only）。

## [0.7.0] - 2026-09-21

### Added

- **工程质量基线技能 `rex-engineering-standards`**：代码生产类 Capability（`rex-implement` / `rex-refactor-hardening` / `rex-code-review` / `rex-design`）的共同质量基线与 Definition of Done 现在随 rex-harness 一起发布——Clean Architecture 依赖规则与边界纪律（高内聚低耦合、最小接口、命名即边界测试）、Ousterhout 深层模块（小接口深实现、警惕浅模块与预留参数、战略编程优于战术编程）、Clean Code 命名/函数/错误处理规则、DRY 与正交性、测试担保基线、工具链基线（新项目必须带 lint + pre-commit + CI + 测试框架 + 结构化日志）、consequential 改动的 ADD 文档基线。独立使用 rex-harness（无 AIOS 宿主）时质量基线不再缺失。
- `src/clients/projection-history.json` 登记新技能的 canonical digest，客户端投影升级路径开箱即用。

### Changed

- 技能目录由 13 个增至 14 个；消费方（AIOS）的 `rex-client-projection` 采用计数与投影校验同步适配。

### Fixed

- **技能投影 digest 登记**：v0.6.1 修改 `skill-sources/rex-test-design/SKILL.md` 后，`src/clients/projection-history.json` 未同步登记新的 canonical digest，导致消费方（AIOS）的客户端投影校验与 CI `scripts-tests` 全部失败；现补记该 digest，投影升级路径恢复。

## [0.6.1] - 2026-09-16

### Fixed

- **`rex-test-design` 技能文档编码修复**：`skill-sources/rex-test-design/SKILL.md` 在历史提交中被破坏的中文标点（原以 `U+FFFD` 占位）按语义重建，技能说明阅读与复制不再出现乱码。
## [0.6.0] - 2026-09-13

### Added

- **Turn 契约结算门（借鉴 LoopX settlement）**：新增 `rex.turn-result.v1` 类型化 envelope（`deriveEffectRef` 以 executionToken+payload sha256 为幂等键；material 结果必须携带结构化证据）与 `settleStandaloneTurn` 结算流程——自洽性 → 幂等重放 → token 授权 → 状态回滚不变量（`state_rollback_detected`）→ bypass 封印 → 证据校验 → CAS 写回（`writeWorkflow` 支持 expected-status 前置条件）→ append-only settlement journal。
- 独立 validator 进程：`rex-harness verify`（stdin 读 envelope、exit 0 放行、只读）与 `rex-harness settle`（唯一结算写路径）；executor 不得自验完成声明由进程边界保证。
- SDK 新增导出：`settleStandaloneTurn`、`readStandaloneSettlements`、turn-contract 常量与工具；非 material 结果（blocked/replan）记账但不推进、不轮换 token。

## [0.5.1] - 2026-08-08

### Added

- **需求澄清收敛契约（防死循环）**：`software.requirements.clarify` 的 requiredEvidence 新增 `anyOf` 收敛组（`acceptance-criteria-recorded` 或 `assumptions-recorded` 二选一），澄清会话有明确时间盒出口；累计多轮未收敛时记录假设（`assumptions-recorded`）即可解锁开发，未决项随交付物交付，杜绝"无限询问、永不执行"。
- 新增 `ASSUMPTIONS_RECORDED` 事实（`assumptions-recorded`），承载澄清超预算后的假设记录证据。

### Changed

- `derive-facts` 结构性需求缺失推导：在 `hasMissingRequirementsSignal()` 中补充泛化目标分支——泛化优化动作 + 无验收描述 + 无特指功能实体（如"优化一下前端页面"）自动产生 `acceptance-criteria-missing`，覆盖 `VAGUE_BEHAVIOR_PATTERN` 未命中的目标词；排除完成时态与名词化陈述（"优化方案提交了"）误报。
- `evaluateEvidence()`、`validateCommandEvidence()`、`capability-pack` 契约校验、`software-workflow-runtime` 的 `commandContract` 支持 `anyOf` 收敛组；字符串契约项行为保持向后兼容。
- `rex-requirements` Skill 增加"查 → 推 → 猜 → 问"思考优先级链、带假设提问（Ask-with-hypothesis）与澄清预算（3 轮收敛）行为准则；新增第 3 条 eval（假设收敛场景）并追加 projection history digest。

### Fixed

- `commandContract` 不再把 `anyOf` 收敛组误判为非法 expectedEvidence（此前会导致 requirements 阶段 advance 返回 `command-invalid` blocked）。

## [0.5.0] - 2026-08-01

### Added

- 新增 `normalizeEvidenceRefs()`：集中校验所有 Artifact 的 evidence ref，必须带协议前缀（`artifact:`、`receipt:` 等），拒绝 TODO/TBD/placeholder 占位符，覆盖 Wayfinder、Planning 和 Requirements 全部 Artifact。
- 新增 `src/domain/wayfinder-artifact.mjs`：Navigation Map、Decision Graph、Decision Ticket、Next Slice 的完整 schema 校验；partial 状态不得声明 Decision Ticket 或 Next Slice。
- 新增 `src/domain/planning-artifact.mjs`：vertical Delivery Ticket、Frontier（ready/blocked 互斥）、Parallel Group（不允许跨组重复引用同一工作项）、Convergence Gate、Runtime Artifact Contract 校验。
- 新增 `src/domain/review-verdict.mjs`：Standards/Spec Review 判决 schema。
- 新增 `src/clients/projection-manifest.mjs`：集中管理 Skill projection source 目录和 target 路径，替代原有散布在 `install.mjs` 的文件路径。
- 新增 `tests/domain/wayfinder-artifact.test.mjs`、`tests/domain/planning-artifact.test.mjs`、`tests/domain/review-verdict.test.mjs`：全覆盖各 Artifact schema 正反向用例。
- 新增 Wayfinder Skill（S3）eval 和 Planning Skill（S3）eval；S4/S5 批次（rex-code-review、rex-design、rex-strict-tdd、rex-refactor-hardening、rex-minimal-construction、rex-test-design、rex-workflow）完成 eval 更新和 projection history 追加。

### Fixed

- `recoverInterruptedArtifacts` 恢复中断备份前，现在重新验证 marker digest 是否在受管 `projection-history.json` 记录中，防止伪造 junction 被提升为正式 Skill 目录；拒绝时返回 `interrupted-backup-untrusted` 冲突原因。
- Activation store 改为写前事务（`.aios/workflow-activations/transactions/<id>.json.pending`）：写入前先落 pending 文件，写完后删除；重启时 roll-forward 残留事务；读取时校验 projection 与 workflow 文件一致性，不一致 fail-closed（`stale-activation-projection`）。
- 同一 Command token 现在通过 store 文件锁串行化；并发写入返回 `AIOS_REX_STORE_BUSY`，不再静默接受重复推进。
- `syncEvidenceToMatchingPlan`（plan evidence mirror）失败时不再 throw，而是返回 `planEvidence.status = 'failed'`，保留已提交的 Rex 状态可见性。
- Wayfinder `evidenceRefs` 和 Planning `evidenceRefs`/`decisionTicketRef`/`runtimeArtifactContract.artifactRef` 现在统一经过 `normalizeEvidenceRefs()`；旧版只校验字段存在，现在同时校验协议格式。
- Planning Frontier `ready`/`blocked` 不得重叠、不得列出同一工作项两次；Parallel Group 不得在不同组中重复引用同一工作项。

### Changed

- `recoverInterruptedArtifacts` 签名由 `(targetRoot, skillId)` 改为 `(targetRoot, plan)`，`plan` 包含 `skillId`、`sourceDigest`、`historicalDigests`，使调用方可在不重新读取 history 文件的情况下完成全量校验。
- 13 个 canonical Skill source（S1–S5 全批次）通过独立 SkillOpt eval 更新；所有变更 Skill 的当前 digest 已追加到 `projection-history.json`，旧 digest 保留用于 rollback。

## [0.4.2] - 2026-07-17

### Added

- 为 `rex-tdd` 增加无 Skill 控制组、10 条训练任务、5 条隔离验证任务、独立逐断言评分和内容哈希 Gate。
- 新增测试范围缩放、Mock/helper 假证据、阶段越权、严格 TDD 自升级、命令/输出证据和实现反推契约等压力场景。
- 接受 `rex-tdd` v7 候选：使用新的正交留出集验证冻结观察包协议，并保留三组隔离 Target/Scorer 的可复核证据。

### Fixed

- 基础 TDD 现在明确要求用户重新确认范围变化，并只在 rex 返回风险支持的新 Command 时切换严格 TDD。
- 测试 Evidence 现在必须保留精确命令、退出状态和观察输出，不能用聊天结论、文件存在或内部调用断言替代用户可观察行为。
- 训练时间线测试不再把 v6 历史证据绑定到后续 v7 的状态或工件，避免接受新版本后误报旧阶段回归。

## [0.4.1] - 2026-07-17

### Added

- 为 standalone 状态损坏、旧 token 重放、非法 Evidence、只读负例、提示长度和宿主提升新增场景测试。
- 为 `rex-workflow` 增加 10 条训练任务、5 条隔离验证任务、无历史原始回答、独立逐断言评分和可复现的两步 SkillOpt Gate 证据。

### Fixed

- 只读和混合变更请求按可执行子句分类；简写否定、复合否定动作列表和子句顺序不再误触发 Capability，也不会吞掉后续修复目标。
- `rex-workflow` 先验证 compact 响应组合；终态矛盾时 fail-closed，且不得猜测、补写或伪造缺失 Evidence。

## [0.4.0] - 2026-07-17

### Added

- 新增 Hermes 与 Grok Build 的原生 Skill 投影，并由 AIOS 集成契约检查客户端注册表一致性。
- 新增 `rex-workflow` 客户端编排 Skill，通过原生 Skill 发现和 Shell 驱动 standalone 工作流。
- 新增 CLI compact Command 协议；`--full` 可显式读取完整 Workflow 诊断对象。

### Changed

- Coding Agent 默认只接收当前 Provider、阶段目标、Evidence Contract 和一次性 token；完整历史继续保存在 `.rex-harness/`。
- 专项 Reviewer Catalog 改为 `rex-workflow` 的按需 reference，随客户端 Skill 投影一起安装。
- AIOS 等宿主继续直接使用完整 JS API，不依赖 CLI 文本协议。

### Removed

- 移除核心 MCP Server、CLI `mcp` 命令、MCP SDK 依赖和公开 MCP exports；未来协议适配应作为独立可选包。

## [0.3.0] - 2026-07-16

### Added

- 新增完整的 rex-native Provider Catalog，覆盖需求、设计、规划、测试设计、基础/严格 TDD、调试、最小构造、实施、代码审查、专项审查和 Wayfinding。
- 新增内置专项 Reviewer Catalog、Provider Doctor，以及 Codex、Claude、Gemini、OpenCode 的无覆盖 Skill 投影安装器。
- 新增独立 MCP stdio server，复用 standalone workflow、Evidence、Doctor 和 Provider 服务。
- 新增测试范围契约；任何行为变更先确认目标、非目标、验收映射和测试缝，再进入基础或严格 TDD。

### Changed

- 默认执行路径改为纯 rex-native；Matt、Superpowers、ECC 和 Ponytail 只在宿主显式 compatibility mode 下替换当前 Provider。
- 将 Capability Pack 移入 `src/kernel/`，使 `src/aios/` 只保留可选宿主 Manifest 投影。
- Doctor 现在会验证每个内置 Provider 的真实说明文件和 Reviewer Catalog，缺失时 fail-closed。
- `implementation-ready` 现在不能绕过测试范围契约，也不会在 TDD GREEN 之后重复调度独立实施。

## [0.2.0] - 2026-07-16

### Added

- 新增不依赖 AIOS 的 `start`、`status`、`evidence` 和 `resume` 命令。
- 新增 `.rex-harness/` 本地 Workflow Activation、Capability 投影和只追加 Evidence Journal。
- 新增完整的自适应软件工作流运行时，由 Fact 选择当前唯一 Capability 和 Provider Command。
- 新增 Command token 轮换、Evidence 类型与引用协议校验、损坏状态 fail-closed 等独立安全约束。

### Changed

- 将 `adaptive-software-delivery` 确立为唯一运行时事实源；静态 Recipe 只保留可读描述。
- 将 AIOS 集成收敛为 Adapter：AIOS 负责执行宿主和治理增强，不能重新选择 rex 阶段。
- 将 `Fast | Balanced | Deep` 改为基于真实 Activation 的事后执行画像。

## [0.1.0] - 2026-07-16

- 建立模块化 Capability Pack、Provider Contract 和 AIOS Adapter 边界。
