---
name: development-workflow
description: "Use when 任务横跨诊断、规划、实现、验证、收尾中的两个以上阶段，或需要跨阶段风险门控与闭环工作流 (multi-stage development workflow, risk-scaled gates, and closed-loop verification)."
---

# 开发工作准则与操作流程（总纲 / Development Workflow Hub）
> **定位（L0）**：先确定目标、风险和验收证据，再选择需要的阶段与子技能。
> **Scope**: Choose workflow stages, safeguards and evidence for the task at hand.

**方法论版本**: 3.20

Claude Code 在会话启动和提交提示时提供建议。Antigravity 在会话启动时读取项目上下文，在每轮首次调用时按需提示加载对应的 `SKILL.md`。Codex 从插件的 `skills/` 发现技能。按当前宿主实际提供的能力执行，安装和核验见 [dw-tooling](../dw-tooling/SKILL.md#安装-antigravity-插件)。

## 子Skill 导航（4-Layer Architecture）

L0 总控层提供两个入口。总纲说明跨阶段规则，[dw-reference](../dw-reference/SKILL.md) 提供场景速查、合成数据和 GPU 注意事项。按下表选择执行层。

| 层级 | 任务 | 入口 |
|---|---|---|
| L1 研发流程 | 收集证据、判断原因和修复优先级 | [dw-diagnosis](../dw-diagnosis/SKILL.md) |
| L1 研发流程 | 比较方案、确定验收与回退，按需用 `todo-plan` | [dw-planning](../dw-planning/SKILL.md) |
| L1 研发流程 | 测试先行、保护数据完整性、执行分层检查 | [dw-implementation](../dw-implementation/SKILL.md) |
| L1 研发流程 | 完成前做三 C 检查、功能等价验证和偏差分级 | [dw-verification](../dw-verification/SKILL.md) |
| L1 研发流程 | 同步必要文档、回收资源、准备提交 | [dw-wrapup](../dw-wrapup/SKILL.md) |
| L2 专项技术 | 构造最小复现，追踪中间状态和数据流 | [dw-debugging](../dw-debugging/SKILL.md) |
| L2 专项技术 | 建立基线、定位瓶颈、比较本地实测 | [dw-optimization](../dw-optimization/SKILL.md) |
| L3 沟通与协作 | 对齐目标、应用纠正、判断何时提问 | [dw-interaction](../dw-interaction/SKILL.md) |
| L3 沟通与协作 | 写用户说明、进度、论文和图解 | [dw-writing](../dw-writing/SKILL.md) |
| L3 沟通与协作 | 分工、选模、隔离写入范围、管理任务资源 | [dw-collaboration](../dw-collaboration/SKILL.md) |
| L3 沟通与协作 | 核对 TODO、授权与恢复来源，交给下一会话 | [dw-handoff](../dw-handoff/SKILL.md) |
| L4 工作区与工具 | 发现工具、检查插件结构、设计只读监控台 | [dw-tooling](../dw-tooling/SKILL.md) |
| L4 工作区与工具 | 检查路径、临时目录租约、无损脱水与冷归档 | [dw-file-governance](../dw-file-governance/SKILL.md) |
| L4 工作区与工具 | 检查环境版本、注册状态和可用更新 | [check-updates](../check-updates/SKILL.md) |

### 相邻 Skill 边界速辨（Boundary Disambiguation）

| 两个入口 | 如何选择 |
|---|---|
| `dw-diagnosis` / `dw-debugging` | 比较候选原因用前者，复现并定位具体故障点用后者。 |
| `dw-wrapup` / `dw-handoff` | 结束当前任务用前者，准备让别人接着做用后者。 |
| `dw-interaction` / `dw-writing` | 判断要不要问、能否继续用前者，组织文字或图表用后者。 |
| `dw-file-governance` / `dw-collaboration` | 磁盘资产和 `TempLease1` 归前者，进程、端口和配额归后者。 |
| `dw-collaboration` / `dw-handoff` | 同一任务树内用前者实时协调。独立会话用后者异步移交，不假设能向另一会话直接写入。 |

## 铁律体系

### 一、工具使用铁律

- **铁律 A1 可审计修改**。手工编辑用宿主提供的结构化工具，如 Claude Code 的 `Edit`/`Write`、Antigravity 的 `edit_file`/`write_file` 或 Codex 的 `apply_patch`，批量生成按仓库惯例。创建、移动或删除前核对路径与范围，禁止跨 shell 拼接破坏性操作。
- **铁律 A2 保护敏感数据**。调用工具前检查参数，不打印密钥，不向未授权第三方发送项目数据。脚本和测试不用真实隐私数据，交付前按[脱敏清单](../dw-writing/SKILL.md#深度脱敏与公开发布关口)检查正文、内嵌资源、容器元数据和提交信息，确保 `PII=0`。
  - 认证只走用户授权的官方流程，不读取浏览器配置、Cookie 库或图形钥匙串。用后及时清理临时凭据和短期令牌。
  - 遇到 CAPTCHA、Turnstile、工作量证明或其他反爬拦阻，所有工具立即停止并报告 `BLOCKED`、准确 URL 和浏览器界面位置。禁止换工具、脚本、等待或缓存绕过。
- **铁律 A3 限定操作范围**。Git 和外部操作沿用用户对仓库、分支、目标与动作的授权。提交前核对 diff 和测试结果，只选择本任务文件。
  - 无论工作树状态如何，`git reset --hard`、`git clean -f/-fd/-fx/-fdx`、`git checkout --`、`git restore`、`git branch -D` 和 `git push --force` 都要用户明确授权具体命令。删除孤立工作树前逐文件排除未合并的独有内容。
- **铁律 A4 按需选工具**。先查当前声明的能力和仓库工具，仍有具体疑点时再增加工具。仓库有 `.codegraph/` 才优先用 CodeGraph，否则用 `rg` 和定向读取，不自行建索引。
  - 判断外部平台缺少 CLI 或 API 前，先核实官方文档与发布说明。支持时优先明文上传和可观察的直接执行，避免不透明的编码命令。

### 二、流程铁律

- **铁律 B1 先定验收条件**。实现前明确目标、影响面、步骤和证据。小改动简述即可，跨模块、高风险、不可逆或取舍关键时写明方案与回退。
- **铁律 B2 对照计划**。有计划时，让 TODO、实现与验证证据逐项对应。范围改变先更新计划，简单任务不用重复列清单。
- **铁律 B3 及时纠偏**。在能判断结果的节点对照目标。获准修复时复测受影响部分，只读任务报告偏差。
- **铁律 B4 按风险测试**。行为变更先写失败测试，再实现并回归。适用检查未通过就不声明完成，无法运行时说明原因和残余风险。
- **铁律 B5 保护数据完整性**。区分缺失、不适用和合法零值。只有领域契约明确禁止全零时才阻断。
- **铁律 B6 保留恢复依据**。修改前识别无法恢复的内容，修改后按影响面审查。具体步骤见[重要修改的记录与恢复](#重要修改的记录与恢复)。

## 重要修改的记录与恢复

- 可逆源码修改用 Git 历史和可读的 diff 追踪。在现有 PR、提交或文档中记录原因、结果、关键决策和失败证据。
- 覆盖或删除前，检查历史和已有副本能否恢复原内容。独有内容包括原有未提交改动和被忽略的产物，先把字节快照与 `SHA256SUMS` 存到 `artifacts/archive/backups/<backup_run_id>/`，`.tmp/` 只放可丢弃文件。
- 仓库外备份要有明确同意和 `--allow-external-prefix`。检查空间、设置用户独占权限、排除短期令牌，用 `os.lstat` 拒绝遍历重解析点（`0x400`）。
- 普通编辑读回并检查 diff 和相关测试。归档传输、发布包或恢复操作需要确认完整性时，用 SHA-256 核对。
- 有实质影响的修改做一次适当范围的审查。修复后复核受影响部分，有权限、数据损失、生产或恢复风险时补独立检查。
- 产物去留按 [dw-wrapup](../dw-wrapup/SKILL.md#版本保留与三类产物生命周期) 和 [dw-file-governance](../dw-file-governance/SKILL.md) 处理。受管进程与子租约按 [dw-collaboration](../dw-collaboration/SKILL.md) 核实身份、权限和退出结果，缺必要证据时保留 `HOLD` 并说明恢复条件。

## 对外表达与建议方式

按 [dw-writing](../dw-writing/SKILL.md) 说明结果、依据、未验证部分和下一步。保留授权、安全要求和机器状态的原意。

### 中英双语分工原则（Domain-Aligned Bilingual Policy）

- **形式化契约与系统原语保持英文主叙事**：多智能体状态机、OS 进程/Job/进程组监管、JSON Schema 契约（如 `TempLease1`、`DehydratedBundle1`、`ArchiveManifest1`、`DwTodoPlan1`）、CLI 参数与机器状态标识（`HOLD`、`PAUSED`、`BLOCKED`、`CLOSURE_BLOCKED_BY_DEFECT`、`UNVERIFIED`、`PASS_STATIC`、`PASS_FOCUSED`、`NOT_RUN`、`FAIL`、`TaskResourceManager`）及常驻规则 [rules/development-workflow.md](../../rules/development-workflow.md) 以**英文**作为权威锚点，入口附中文导航说明。
- **研发流转、沟通与文档表达采用中文加英文标准术语**：阶段路由、诊断定位、规划取舍、人机协作（`dw-interaction`，含四级执行优先级与授权续接）、技术写作（`dw-writing`）与交接（`dw-handoff`）以**中文**为主体，在标题与触发描述中嵌入规范英文术语锚点（如 `Root-Cause Diagnosis`、`Minimal Reproducer`、`RED-GREEN-REFACTOR`、`3C: Consistency / Completeness / Correctness`、`Fail-Closed`）。
- **面向用户的最终答复**：始终跟随用户当前提问所使用的语言（遵循 `dw-writing`）。

## 授权、资源与内部前置条件

- 已有授权覆盖的事项继续执行。交接时保留来源、期限、次数和撤销条件，按[用户最新要求](../dw-interaction/SKILL.md)执行，计划与角色分工不产生授权。
- 只在缺少的决定影响范围、风险、外部状态或预算时提问。用户要求等批准时按约等待，过期、撤销或已用完的许可不得复用。
- 端口、并发或算力不足时，排队、串行或先做独立部分。区分等待、故障、验收失败和取消，重试累计时间、费用、算力与次数，预算耗尽即停。
- 自设清单或任务板字段由执行者补齐或移除。真实阻塞要说明来源、受影响步骤、已试方法及仍需决定的事项。
- 证据指向文件位置、diff、运行标识或命令结果。复用仍适用的检查时，说明覆盖范围和未重跑项。

## 脚本约束与人工判断

脚本在写入前检查输入、依赖、写入范围和额度，结束时核对状态、退出结果和发布清单。目标、方案、授权含义与证据是否充分仍需人工判断。

分别说明规则、实现、实际入口、测试替身和目标宿主各自验证了什么。查阅[自动化覆盖清单](../dw-tooling/references/automation-coverage.md)与[方法整合说明](../dw-reference/references/method-integration.md)确定边界。

## 阶段路由模型

先按任务选路径，再按影响面增加检查。原因不明先诊断，目标和改法明确的小改动可直接实施。

| 任务 | 可选路径 | 完成依据 |
|---|---|---|
| 文档与配置变更 | 修改 → 结构、引用或解析检查 → 复核 diff | 引用有效，配置影响运行时补行为验证 |
| 功能开发 | 明确契约 → 规划 → 失败测试 → 实现 → 回归 | 行为、边界和集成符合预期 |
| Bug 修复 | 复现 → 确认根因 → 回归用例 → 修复 → 复测 | 原失败转绿，相邻路径通过 |
| 只读审查 | 确定范围 → 核对证据 → 按影响排序 | 可定位的发现、证据缺口与风险，不改文件 |
| 性能优化 | 建基线 → 找瓶颈 → 单变量修改 → 复测 | 输出等价且同口径实测支持结论 |
| 高风险变更 | 明确威胁与影响 → 书面计划 → 审查授权和回退 → 实施 → 扩展验证 | 回退可用，证据可追溯，残余风险明确 |

只检查适用条件。无新证据时停止重复尝试，重查假设，禁止用放宽阈值掩盖偏差。

## 何时使用

- 局部、可逆且不改变行为的任务，用简短目标、静态检查和 diff 复核。文件数只帮助估计影响面。
- 行为变更按可追踪计划执行回归和三 C 验证。紧急处置可先做可逆止损，保留回退和正确性证据。
- 涉及安全、敏感数据、丢失风险、生产、关键跨模块契约、不可逆操作或产生重大外部影响时，先落实必要评审、决策、授权和回退。条件未满足时暂停受影响步骤。

## 可选能力衔接

先用项目已有工具。需要独立审查、运行时观测或端到端验证时，按 A4 选择能回答具体问题的能力，缺少可选工具时继续可做的工作。

## 迭代机制

按用户要求、仓库惯例和维护需要同步文档。项目经验先记在本地文档，提炼通用规则时去掉项目假设，按 B6 审查并同步相关说明。

插件版本按仓库策略每次变更只递增一次，方法论版本独立维护。提交前查阅 [dw-wrapup](../dw-wrapup/SKILL.md#提交准备)。

## 版本记录

历史条目说明当时的设计；当前执行规则以本版本正文为准。完整历史变更记录见 [references/changelog.md](references/changelog.md)。

| 版本 | 日期 | 变更说明 |
|------|------|---------|
| 3.0 | 2026-06-15 | **[架构重构]** 拆分为 1 总纲 + 9 子模块。完整继承 v2.1 全部内容 |
| 3.13 | 2026-11-17 | [整合] 有边界的方案追问、反例测试与技术审查方法；区分规则、校验库、执行入口及真实宿主验证，维护全部生产源码的约束与测试登记 |
| 3.14 | 2026-11-25 | **[新增]** `dw-file-governance` 子模块：统一工作区路径边界、八类目录分类、轻量双层临时区租约、六门控无损脱水与不可变冷归档，并与 `dw-wrapup`、`dw-collaboration` 明确职责分层 |
| 3.15 | 2026-11-26 | **[架构优化]** 将子技能导航重组为四层架构（L0–L4）与四组相邻边界速辨；确立按模型擅长领域分工的中英双语策略；将 `method-integration.md` 迁入 `dw-reference`，并按渐进式披露精简 `dw-planning`、`dw-optimization`、`dw-debugging` 入口 |
| 3.16 | 2026-12-08 | **[全链路安全、实证与表达加固（Waves A–D）]** ① **人机交互与协作调度**：补齐四级执行优先级、崩溃四态恢复与凭证隔离、全局反爬 `BLOCKED` 传播、故障闭环并发准入（`K=0` fail-closed）与非线程安全 FFI 进程隔离；② **规划、验证与优化严谨度**：新增 `closure-and-constraint-gates.md` 与 `experimental-and-fidelity-audit.md`（单变量消融预注册、反混淆对照、模型升级源码回溯、预沙箱 AST 门禁与 3 层 503 诊断）；③ **技术写作与离线可视化**：新增 `academic-and-scientific-papers.md`、`diagram-and-chart-geometry.md` 与严格离线 CSP/XSS `interactive-html.md`；④ **核心安全与槽位级租约脱水**：升级 `workspace_governance.py dehydrate` Gate 2 支持 `--leases-dir` / `alloc-temp --slot-path` 槽位级隔离、自/祖先 PID 剥离、fail-closed 租约与命令行进程探测、打开文件句柄拦截及硬链接物理回收去重，升级 `check-skill-structure.js` 校验 GFM `#anchor`，扩充脱敏与厂商中立回归门禁，并将 B6 不可恢复备份统一迁至 `artifacts/archive/backups/<backup_run_id>/` |
| 3.17 | 2026-12-09 | **[I/O 并发实证防线与双层协同边界]** ① **VFS 正交选型、拦截盲区与租约绑定防溢出**：在 `dw-optimization`、`dw-verification` 与 `dw-file-governance` 区分透明猴子补丁单测替身（`pyfakefs`）与显式内存目录树/零拷贝缓冲（`morefs.DictFS`、`fsspec`、`PyArrow Buffer`），补齐 `SpooledTemporaryFile` 受管租约溢出绑定与 C 扩展/原生锁/重解析点真实文件系统验证门禁；② **Windows `spawn` 三项反模式与无 GIL/零拷贝分流**：拦截循环内 `start()` 后同步 `Pipe.recv()`/`join()`、顶层无条件重型导入与大数组默认 `pickle` 传参，优先释放 GIL 原生多线程或跨平台句柄顺序受控的 `SharedMemory`；③ **有状态并发池与常驻 `:memory:` 连接复用**：明确 `spawn` 平台常驻池（`keep_alive=True` / `loky`）、常驻内存分析连接与结构化并发门禁；④ **双层协作边界与发布校准**：在总纲、`dw-collaboration` 与 `dw-handoff` 确立同树实时编排 vs 跨独立顶层会话异步交接双层边界（禁假设跨顶层实时写注入通道），并校准嵌套打包自测超时余量 |
| 3.18 | 2026-12-17 | 明确三 C 验证请求与证据边界，统一入口说明和单行 YAML 校验，精简跨阶段规则。 |
| 3.19 | 2026-12-21 | 补齐角色级 `(model, effort, write_domain)` 显式指定与多席位按需激活、提示词缓存 `T_ttl` 与调用间隔 `Δt` 匹配、执行层习性分流与 `1-Strike` 同层改派、跨运行时双层复合席位、跨家族稀缺池三个阶段的配额安排、热前缀 `fork` / 探针三态 / 假测试三反模式检查，以及 `dw-diagnosis` 按 `Δt` 互斥区间分桶的缓存诊断。 |
| 3.20 | 2026-12-22 | 补齐多阶段防漂移与防偷懒规则：在 `dw-planning`、`dw-diagnosis` 及下游子技能同步强制独立审查前置与四类兄弟路径排查，禁止多席位或独立审查静默退回单人自审（风险分级不豁免强制独立审查触发条件，缺合格复核标 `HOLD` 并记 `UNVERIFIED`）、越出写域先停手扩权；明确五态数据不变量、反空心真执行/真入态/等号临界三点与隔离反序列化重建、四类兄弟路径横扫（`deferred` 附四要素）、端到端零内存侧信道与全链路成本核算、长基准前置快检与代码哈希输入落定、证据随变更自动失效、压缩后 8 项磁盘重锚定，以及收尾禁顺手热修、交付前五问定态自检（排除项说明理由）、工作区安全回收与 `dw-writing` 表述防遗忘和防偷懒复核（禁润色抹平 `HOLD`/`UNVERIFIED`/`deferred`/`# SKIP`、压缩后反套话复检、`%` 与 `pp`/通用单位及末轮图文表与 `PII=0` 重校）。 |
