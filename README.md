# DW Marketplace

Development Workflow 工具集 —— AI 编程助手的开发方法、GPT 桥接与 DeepSeek Harness 任务委派。

## 插件

| 插件 | 版本 | 说明 |
|------|------|------|
| [development-workflow](./plugins/development-workflow/) | 6.3.0 | 按任务风险调整计划、实现、验证与协作，适配各受支持宿主客户端，含四层技能架构、文件治理与槽位级租约脱水、分层 TODO 计划管理、泛化团队选模、红蓝紫对抗编组、人机配合、方案质询、自动化覆盖清单、Windows 命令资源适配与测试进程回收、16个 Skill（1个总纲 + 15个子 Skill）、5 个 hook 事件和 8 组规则 |
| [gpt-bridge](./plugins/gpt-bridge/) | 5.2.0 | 面向多种 MCP 客户端的持续 GPT 子智能体，支持工作区发现、独立工作树、后台切号、断点续接、持久 `taskKey` 与 `thread/fork` 分叉 |
| [deepseek-harness-bridge](./plugins/deepseek-harness-bridge/) | 5.0.0 | Codex MCP：持续子智能体、持久约束与运行中通信 |

**development-workflow 6.3.0**（方法论总纲 [development-workflow](./plugins/development-workflow/skills/development-workflow/SKILL.md) v3.22）

- 在插件目录运行 `npm run check:delivery -- --stdin` 检查交付正文。用 `--handoff-dir` 核对交接清单、快照和说明，用 `--strict-warn` 将提醒计为失败。
- 新增 `PreToolUse`、`PostToolUse` 和 `Stop`。可报告读取操作的宿主在上下文压缩后会提醒重读相关技能。按补丁编辑的宿主直接检查补丁中新增的正文。答复有错误时最多要求修改两次，仅有提醒时最多一次。
- 伴生安装可预览 16 个技能目录的差异。显式选择 `--sync-companion-skills --execute` 后，安装器先归档并核验有差异的旧目录，再同步技能。真实宿主加载仍待验证。

**development-workflow 6.2.1**（方法论总纲 [development-workflow](./plugins/development-workflow/skills/development-workflow/SKILL.md) v3.22）：
- [协作指南](./plugins/development-workflow/skills/dw-collaboration/SKILL.md) 明确可写委派前先核验模型和思考深度。由一名执行者在独占写域内自主读写和测试。宿主关闭句柄后核对实际差异，安排独立只读复核。
- 跨宿主 `stdio` 桥接优先使用显式工作区参数，未配置时再查客户端根目录。各宿主分别维护清单占位符。
- 在插件目录运行 `npm run test:hooks:fast` 可快速检查契约，保留打包和离线安装验证，仅跳过包内嵌套测试。发布前仍须运行完整的 `npm test`。本次保留现有技能 ID、路由协议与脚本接口。真实宿主激活验证继续暂缓。

**gpt-bridge 5.2.0**：新增八种客户端配置输出与 MCP 工作区发现。新任务可自动选择目录，续接与分叉保留已有工作区。加强文件和凭据目录检查，对检查点、命令与错误摘要脱敏，限制模型分页和每个智能体保留的历史记录。

**gpt-bridge 5.1.1**：修复 OAuth 后台自刷新热更新循环、冷启动模型目录空列表及 `thread/fork`/`thread/resume` 继承边界问题。在 [agent-manager.js](./plugins/gpt-bridge/src/agent-manager.js) 中引入串行刷新事务（六点元信息采样、有界通知沉淀窗、单调工作代次与有界凭据血缘上限 32），吸收单次受控刷新尾随 `account/updated` 及每客户端代次单次 `codex 0.180.0` 启动路由通知（`reason: "workspaceRoutingReady"`）以避免冷启动与热重载循环，重复通知、非干净刷新（业务入口直接拒收并返回 `AUTH_RELOAD_DEFERRED`）、`reason: "unknown"` 及真实切号保持保守重载，对仅有 `config.toml` 的目录输出 `afp_cfg_` 前缀且拒绝畸形指纹误判；为冷重载空目录与瞬态错误新增按客户端代次共享的单飞短退避重试（默认 `[80, 160]` ms）并与 `gpt_doctor` 复用结果、避免建线返回后误弃远端线程；全四条 `fork`/`resume`/`followup` 路径对已知非退役父模型显式钉选以阻断 `~/.codex/config.toml` 退役默认模型静默回退（冷启动裸 `threadId` 保持省略并通过 `turn/start` 纠偏），补齐空白安全模型提取、省略参数时的本地推理档位优先与非法持久档位恢复、防原型键污染的 `forkAgent` 双向最严权限合并，并加固 `doctor()` 与全业务准备路径的 `shutdown()` 代次围栏、并发合流、单次关闭事件唤醒与退出后恢复；同步更新双技能文档与 [app-server-tools.js](./plugins/gpt-bridge/src/app-server-tools.js) 说明，并将默认测试扩展至 110 项离线确定性回归（含 `test/live-auth-reload-511.test.js` 44 项、app-server 30 项与 legacy 36 项，共 74 条 runner 测试）。离线验证采用本地替身 `app-server` 夹具，真实模型推理与宿主验收继续暂缓。

**development-workflow 6.2.0**（方法论总纲 [development-workflow](./plugins/development-workflow/skills/development-workflow/SKILL.md) v3.21）：
- **工作区来源、计划校验、审查对账与交接连续性**：在 [dw-file-governance](./plugins/development-workflow/skills/dw-file-governance/SKILL.md)、[dw-interaction](./plugins/development-workflow/skills/dw-interaction/SKILL.md)、[dw-planning](./plugins/development-workflow/skills/dw-planning/SKILL.md)、[dw-verification](./plugins/development-workflow/skills/dw-verification/SKILL.md)、[dw-wrapup](./plugins/development-workflow/skills/dw-wrapup/SKILL.md) 与 [dw-handoff](./plugins/development-workflow/skills/dw-handoff/SKILL.md) 明确首写前核对分支归属、子模块与起始提交祖先关系，清理前盘点未提交、未跟踪及忽略区独有目录；先查仓库事实再按后果追问并分开探索与确认，重大设计由独立构建者检查缺口、多会话维护决策依赖图、重要模块比较双接口、限定词表并按三项条件记录架构决策；计划写明决策、接口与断言并校验围栏、`globalConstraints` 和 `closingChecks`，收尾重读整体验收条件；审查对齐全部提交、暂存、未暂存及相关未跟踪文件，不可直证项标 `UNVERIFIED` 并完整传递延后项四要素，在 [普通协作](./plugins/development-workflow/skills/dw-collaboration/references/ordinary-collaboration.md) 补充配额耗尽断点保存与非轮询等待恢复、以及仅读元数据或热更新信号的后台凭据切换热迁移（禁读凭据密文），交接简报附时间戳、拒绝理由、重审条件及断点连续性要素。
- **日志安全、负对照实证、来源溯源与证据传输保真**：在 [dw-diagnosis](./plugins/development-workflow/skills/dw-diagnosis/SKILL.md)、[dw-implementation](./plugins/development-workflow/skills/dw-implementation/SKILL.md)、[dw-debugging](./plugins/development-workflow/skills/dw-debugging/SKILL.md)、[dw-optimization](./plugins/development-workflow/skills/dw-optimization/SKILL.md)、[dw-writing](./plugins/development-workflow/skills/dw-writing/SKILL.md) 与 [复核与证据](./plugins/development-workflow/skills/dw-collaboration/references/evidence-and-artifacts.md) 要求先测日志行长再限量读取并省略不可信指令原文及外发私有标识；负对照先证变异命中目标路径、替身对照真实契约并统一前缀清理调试输出；双向追踪主张与来源，分列观测与推论，区分未获佐证 `UNVERIFIED`、反证虚构与归因失配并独立核对比例分母与观察单位；固定基准版本、划分清单与 `SHA-256` 并排查标签泄漏（缺证停在 `UNVERIFIED` 或 `HOLD`）；披露六维审查独立性并防止双盲泄露，警示 Python `splitlines()` 对 `U+0085` 等字符切行与 LF/CRLF 差异并校验 `canonical-json` 往返摘要；修订前后守恒核对数字、符号、图表编号与引文，保持科研构思、论文与幻灯片一致。
- **结构体量统一、冒烟规范、已知答案回归与受控离线评测**：在 [dw-tooling](./plugins/development-workflow/skills/dw-tooling/SKILL.md)、[技能结构检查](./plugins/development-workflow/skills/dw-tooling/scripts/check-skill-structure.js) 与 [协作入口](./plugins/development-workflow/skills/dw-collaboration/SKILL.md) 统一按 LF 核算技能入口 `< 18,000 B`、最多 200 行（文件治理 120 行）及规则字节上限，校验 Markdown 围栏闭合、运行时草稿、Markdown 夹具与 [自动化覆盖说明](./plugins/development-workflow/skills/dw-tooling/references/automation-coverage.md) 计数及 16 技能职责表一致性，无损精简总纲与协作入口并移出受管资源细节；解耦工具目录与目标仓库并规范各受支持宿主客户端的安装冒烟（保留配置原值并列明人工独占步骤）；问题驱动一次性原型兼顾无障碍且与验收证据隔离；为结构检查、[路由测试](./plugins/development-workflow/test/hook-maintenance.test.js)、计划校验与产物校验补齐已知缺陷、无缺陷对照与误报边界用例，随包提供非祈使[合成场景](./plugins/development-workflow/test/fixtures/collaboration/behavior-eval-scenarios.json)供包外受控离线评测。本次保留现有技能 ID、路由协议与脚本接口。真实宿主激活验证继续暂缓。

**gpt-bridge 5.1.0**：新增后台切换账号热更新与配额耗尽断点续接能力。通过仅读取文件元信息的无密文指纹（`fs.statSync`）与服务端 `account/updated` / `auth/*` 通知感知账号切换，空闲时自动重启 `codex app-server` 刷新认证状态（始终禁用原始令牌传输）与模型目录，存在在途任务时延迟热更新且不中断运行中会话，同时支持 `gpt_doctor({ reloadAuth, forceReload })` 显式刷新；在 [task-store.js](./plugins/gpt-bridge/src/task-store.js) 与 [agent-manager.js](./plugins/gpt-bridge/src/agent-manager.js) 中扩展有界断点存储（按 `checkpointSavedAt` 最早保存时间淘汰，上限 200）及配额/认证错误分类，在发布终止事件前原子落盘断点，支持额度恢复后省略提示词调用 `gpt_followup({ taskKey })` 原位续跑，以及跨账号恢复被拒时携带精简续接摘要自动切换新线程（可设 `allowAccountRollover: false` 严格中止）；同步修复省略 `model` 时分叉继承退休默认模型 ID 的误判，在同步 `gpt` 工具错误出口附加 `[QUOTA_EXHAUSTED]` 提示，并补齐双技能文档说明。离线验证使用本地替身 `app-server` 夹具，真实模型推理与宿主验收保持暂缓。

**development-workflow 6.1.0**（方法论总纲 [development-workflow](./plugins/development-workflow/skills/development-workflow/SKILL.md) v3.20）：
- **防静默降级单兵、前置独立审查与写域边界**：在 [dw-planning](./plugins/development-workflow/skills/dw-planning/SKILL.md)、[dw-collaboration](./plugins/development-workflow/skills/dw-collaboration/SKILL.md)、[按任务组织协作](./plugins/development-workflow/skills/dw-collaboration/references/ordinary-collaboration.md) 与 [dw-interaction](./plugins/development-workflow/skills/dw-interaction/SKILL.md) 明确规划阶段前置安排独立审查与四类兄弟路径排查，多席位或独立审查启用后不得在后续波次、热修、`merge`/`tag`/`push` 或长耗时基准中静默退回单人自改或自审；风险分级仅调节合资格任务的审查深度，绝不豁免跨 `>= 2` 模块、共享契约/协议/状态机/编解码/比较或阈值方向/默认预设/计费评估定义，以及 `merge`/`tag`/`push` 与长耗时基准前的强制独立审查触发条件；用户同意调整编制不等于同意跳过测试、独立复核或远端推送；缺乏合格独立复核能力或授权时受影响步骤标 `HOLD`、验证缺口记 `UNVERIFIED`，自审绝不视作 `CLEAR`；越出已分配 `write_domain` 先停手申请扩权。
- **反空心回归、五态不变量、四类兄弟路径横扫与链路保真**：在 [dw-diagnosis](./plugins/development-workflow/skills/dw-diagnosis/SKILL.md)、[dw-implementation](./plugins/development-workflow/skills/dw-implementation/SKILL.md)、[dw-debugging](./plugins/development-workflow/skills/dw-debugging/SKILL.md)、[dw-verification](./plugins/development-workflow/skills/dw-verification/SKILL.md)、[实验与保真审计](./plugins/development-workflow/skills/dw-verification/references/experimental-and-fidelity-audit.md) 与 [dw-optimization](./plugins/development-workflow/skills/dw-optimization/SKILL.md) 明确根因定位与修复共享契约时同步横扫离线/在线、主路径/回退路径、单点/冲突五态边界、状态提交/序列化顺序四类兄弟路径并标注 `fixed` / `not applicable` / `deferred`（`deferred` 附四要素）；行为回归须真执行、先证真入态、覆盖精确等号临界三点（`x - ε`、`x`、`x + ε`）并在与发送端内存对象隔离的环境下完成真实字节流反序列化逐字段重建核对；显式区分缺失（`undefined`）、空值/空集（`null`、`""`、`[]`、`{}`）、合法零值（`0`、`false`）、非有限浮点（`NaN`、`Inf`）与布尔值（`bool`）五态；明确全仓完整测试底线、跳过与替身逐项披露、证据随变更自动失效、严禁放宽断言或静默缩窄原定验收范围、端到端零内存侧信道与全链路成本核算，以及长耗时基准前置快检与代码哈希输入落定。
- **压缩后实盘重锚定、收尾五问定态自检、表述防漂移与测试跳过透明化**：在 [dw-handoff](./plugins/development-workflow/skills/dw-handoff/SKILL.md) 与 [dw-wrapup](./plugins/development-workflow/skills/dw-wrapup/SKILL.md) 明确上下文摘要压缩或恢复后须从真实磁盘与当前运行时重核 8 项事实（不虚称钩子可自动感知会话中途压缩），禁止收尾期顺手热修绕过诊断与全量回归，未获 `CLEAR` 与全仓完整测试通过前禁止抢先执行 `merge`/`tag`/`push`（审查 `CLEAR` 不替代提交或推送授权），新增交付前五问定态自检（`PASS` / `NOT_APPLICABLE` / `HOLD` / `UNVERIFIED`，排除项说明理由，适用必做项非 `PASS` 阻断交付）及外部句柄逐轮关闭与隔离工作区/分支安全回收核查；同步在 [dw-writing](./plugins/development-workflow/skills/dw-writing/SKILL.md)、[dw-wrapup](./plugins/development-workflow/skills/dw-wrapup/SKILL.md)、常驻规则与路由提示中补齐语言表述防漂移与防偷懒复核（禁润色抹平 `HOLD`/`PAUSED`/`UNVERIFIED`/`BLOCKED`/`deferred`/`# SKIP` 与排除范围说明、压缩后反套话与未转义美元符复检、双语分工与提问语言跟随、`%` 与 `pp` 及 `PROPRIETARY_CREDITS=0` 通用单位核对、末轮图文表与 `PII=0` 重校）；在 `test/hooks.test.js` 增强完整通过、部分跳过与子进程跳过汇总，并新增第 32 项 v3.20 厂商中立、脱敏与反宽泛词契约测试。本次保留现有技能 ID、路由协议与脚本接口。真实宿主激活验证继续暂缓。

**development-workflow 6.0.0 / gpt-bridge 5.0.0 / deepseek-harness-bridge 5.0.0**：全仓完成不兼容的分目录协议切换并按版本策略递增各插件 MAJOR 版本号。`development-workflow`（方法论总纲保持 v3.19）及仓库其余第一方文件（含根目录、`.claude-plugin/**` 与共享文档配置）默认适用源码可用协议 `Development Workflow Source-Available License 1.0`（`LicenseRef-DW-SAL-1.0-10K`），包含针对 Anthropic, PBC 及其系统的 `No Claude` 排除条款、累计 `10,000 USD` 免授权项目衍生商业营收上限（企业仅在内部研发流程中使用且未对外售卖或收费托管本作品及其衍生作品的无关主营收入不计入）、关联方合并反规避条款、入站贡献再授权条款，以及随包分发的 `LICENSE` 与 `NOTICE`；`gpt-bridge` 与 `deepseek-harness-bridge` 适用上游原文 `MIT + NO CLAUDE License (MITNC-1.0)`（`LicenseRef-MITNC-1.0`）并随包分发 `LICENSE` 与 `NOTICE`。同步新增根仓 [NOTICE](./NOTICE) 商标与归属声明、[CONTRIBUTING.md](./CONTRIBUTING.md) 外部贡献者再授权协议（CLA），并对齐全部插件清单、锁文件顶层及根包字段与打包校验。此前按 `Apache-2.0` 发布的历史版本沿用其原发布条款；各插件运行时功能、技能 ID、路由与 MCP 接口保持不变。

**gpt-bridge 4.2.0**：新增本地原子持久任务索引 `taskKey`（[task-store.js](./plugins/gpt-bridge/src/task-store.js)，支持在 `gpt_spawn_agent` / `gpt_followup` 中按任务名跨 `gpt_close_agent` 与跨 MCP 重启自动记忆并恢复 `threadId`，支持 `resetTask` 与 `forgetTask`）；新增 `gpt_fork_agent` 工具接入官方 `thread/fork`，允许从已预热父线程按 `sourceAgentId` / `sourceThreadId` / `sourceTaskKey` 分叉出多个平行子分支复用对话历史与前缀缓存；并在 `thread/resume` / `thread/fork` 中未显式覆盖时省略 `sandbox`/`model`/`cwd`/`developerInstructions` 以最大限度保留 Prompt Cache 前缀。

**gpt-bridge 4.1.0**：放开 `reasoningEffort` / `effort` 枚举上限以支持模型实时目录中的 `max`、`ultra`、`persistent` 等高阶推理档位；`gpt_spawn_agent` 默认改为 `ephemeral: false`（持久落盘）与 `mode: "rw"`（`balanced`/`max` 预设默认工作区可写，仍受 `WORKSPACE_BUSY` 写域隔离保护；并发只读审查可传 `mode: "ro"`）；并在 `gpt_spawn_agent` 与 `gpt_followup` 中接入 `thread/resume`，支持凭 `threadId` 跨 MCP / `app-server` 重启恢复完整长会话上下文及跨轮 `mode` 切换。

**development-workflow 5.16.1**（方法论总纲 [development-workflow](./plugins/development-workflow/skills/development-workflow/SKILL.md) v3.19）：
- **角色级参数显式指定、按需激活与缓存留存匹配**：在 [dw-collaboration](./plugins/development-workflow/skills/dw-collaboration/SKILL.md) 与[按任务组织协作](./plugins/development-workflow/skills/dw-collaboration/references/ordinary-collaboration.md)中要求派发时显式指定 `(model, effort, write_domain)` 三元组（只读角色记为 `read-only`，拒绝缺失、空值与 `null`，派发前核实写隔离，不默认全员继承），将多席位编制收束至按需技能或自包含启动提示词（支持共享看板与普通子代理双模式回退，不写入全局常驻 `AGENTS.md`）；按服务端缓存留存时长 `T_ttl` 与调用间隔 `Δt` 匹配席位，限制短 `T_ttl` 模型仅用于 `Δt < T_ttl` 的单波次连续任务，超期唤醒须在已获授权且宿主支持保留对话历史时原地切换至长 `T_ttl` 模型并核实结果，否则改用交接材料续接或按未缓存输入计成本。
- **执行层习性分流、双层复合席位与跨家族三个阶段的配额安排**：区分压缩快敛型与详尽稳健型执行模型，明确仅计入非预期失误的 `1-Strike` 同层改派（先确认写权释放并保留失败记录）与 `2-Strike` 停步上报根会话；补齐跨运行时双层复合席位四项载体职责（派发前整理必要背景、执行期间答复问题与同步接口、独立核实外部结果（仅在任务需要、已获授权且具备隔离条件时于确认外部写入停止后实跑构建与测试，纯只读审查记录已核实依据与未执行检查）并绑定 `cwd`/只读声明、汇报 `[done]` 前保存续接标识并显式关闭外部会话句柄且核实写权释放）；新增跨家族交叉验真与稀缺异构池三个阶段的配额安排（常规任务留充裕主力池，稀缺池限高/最高思考深度与 `K = 1` / `K <= 2` 并发，集中投向方案压力测试、已获写权角色负责解决最难的核心问题或提前接管及独立跨家族盲区终审），并补齐能力条件化的热前缀 `fork`、已执行沙箱探针三态结果（`REPRODUCED` / `BLOCKED_BY_GUARD` / `UNVERIFIED`）、假测试三反模式检查与点对点 `@name` / `#seq`（或原生任务标识）通信规范。
- **基于 `Δt` 互斥区间分桶的提示词缓存诊断与契约回归**：在 [dw-diagnosis](./plugins/development-workflow/skills/dw-diagnosis/SKILL.md) 增补输入总量 `N` 与缓存读取量 `R` 核对、缺失/不适用/数据异常/有效零缓存区分、双比例指标（`ΣR / ΣN` 与零缓存请求比例）以及同序列相邻间隔 `Δt` 六个互斥区间（`[0, 30]`、`(30, 90]`、`(90, 120]`、`(120, 180]`、`(180, 300]`、`(300, +∞)`，首轮调用单列）与前序动作交叉排查，并在 `test/hooks.test.js` 扩展 v3.19 厂商中立与反黑话契约测试；同步支持本地插件安装脚本在宿主活跃监听子目录导致目录重命名受阻时自动回退为校验备份与原地原子文件替换，并校准嵌套入口测试超时余量。本次保留现有技能 ID、路由与脚本接口。真实宿主激活验证继续暂缓。

**development-workflow 5.16.0**（方法论总纲 [development-workflow](./plugins/development-workflow/skills/development-workflow/SKILL.md) v3.18）：
- **原生 Antigravity + Codex + Claude Code 三端适配**：补齐根目录 `plugin.json` 与 `.codex-plugin/plugin.json` 并保留 `.claude-plugin/plugin.json` 三清单版本对齐；根目录 `hooks.json` 接入 `SessionStart`/`PreInvocation` `protojson` 双协议（`hooks/session-start.js` 与 `hooks/skill-router.js` 按宿主协议输出，Antigravity 每轮首次调用提示技能，并在旧对话缺失会话标记时通过 `PreInvocation` 一次性自动补齐 `<dw-session>` 上下文）；全部 8 组 `rules/*.md` 配置渐进式 `trigger` 前置头部（常驻、按需与手动加载）并校验体量上限；`hooks/tool-inventory.js` 与 `check-updates.js` 扩展多宿主扫描（区分磁盘发现与实际可用性，识别伴生共存包）；新增 `npm run install:antigravity`（默认干跑预览，支持 `--skills-mode companion` 仅装 `plugin.json`/`hooks`/`rules` 以与 `cc-switch` 管理的散装技能零冲突共存，也支持独立完整包、`--workspace` 登记与显式 `--dedupe-loose-skills`）。
- **YAML 前置修复、链接围栏与清单边界加固**：全部 16 个 `SKILL.md` 的 `description` 统一使用单行 JSON 双引号字符串，修复 [dw-verification](./plugins/development-workflow/skills/dw-verification/SKILL.md) 中未加引号的 `: ` 引发的解析错误。`check-skill-structure.js` 以零依赖方式严格校验 YAML 子集，仅支持扁平映射和单行字符串，超出该范围会报告 `SKILL_FRONTMATTER_YAML_INVALID`。`file-governance.test.js` 保留标准库检查，并在 PyYAML 可用时额外核对全部 16 个描述。设置 `DW_REQUIRE_PYYAML=1` 可强制执行该审计。链接检查覆盖 Windows 盘符、`file://`、围栏与缩进代码块。`hooks/tool-inventory.js` 支持双引号描述，并在 `--write-cache` 前检查祖先路径上的重解析点。
- **验证路由补全与 ReDoS/语义边界加固**：在 `hooks/skill-router.js` 扩展 `verification` 路由（覆盖三 C 验证、完成前验证、验收检查、证据核验、功能等价验证与 `evidence audit` 等请求），消除 UC16 空白回溯 ReDoS，并加固跨子句优先级、条件句、疑问/否定/定语及无围栏字面块边界。
- **v3.18 中英双语定位与简明低开销重构**：为全部 16 个 `SKILL.md` 统一双语定位头与简洁短句表达（含 [dw-collaboration](./plugins/development-workflow/skills/dw-collaboration/SKILL.md) 节级中文速览、常驻英文规则 `rules/development-workflow.md` 与 `references/changelog.md` 同步更新），在完整保留跨文件 `#anchor` 与所有技术约束的前提下显著降低篇幅与理解成本。技能 ID 与脚本契约完全兼容，真实宿主激活验证继续暂缓。

**development-workflow 5.15.0**（方法论总纲 [development-workflow](./plugins/development-workflow/skills/development-workflow/SKILL.md) v3.17）：
- **内存态 I/O 正交选型、溢出租约绑定与验证盲区门禁**：在 [dw-optimization](./plugins/development-workflow/skills/dw-optimization/SKILL.md)、[dw-verification](./plugins/development-workflow/skills/dw-verification/SKILL.md) 与 [dw-file-governance](./plugins/development-workflow/skills/dw-file-governance/SKILL.md) 明确透明猴子补丁单测替身（`pyfakefs`）与显式内存目录树/零拷贝缓冲（`morefs.DictFS`、`fsspec`、`PyArrow Buffer`、`io.BytesIO.getbuffer()`）的职责正交边界，规范未知大小流通过 `SpooledTemporaryFile` 绑定受管临时租约目录，并要求原生 C/C++/Rust 扩展、嵌入式数据库、重解析点与字节范围锁路径保留真实文件系统验证。
- **`spawn` 进程反模式拦截、有状态池复用与结构化并发**：在 [dw-optimization](./plugins/development-workflow/skills/dw-optimization/SKILL.md) 及[优化模式参考](./plugins/development-workflow/skills/dw-optimization/references/optimization-patterns-and-examples.md)补齐 `spawn` 平台三项反模式（循环内 `start()` 后同步 `Pipe.recv()`/`join()`、顶层无条件重型导入、大数组默认 `pickle` 传参）、释放 GIL 原生多线程与跨平台 `SharedMemory` 句柄有序清理、常驻并发池（`keep_alive=True` / `loky`）与常驻 `:memory:` 分析连接复用以及 `asyncio.TaskGroup` 结构化异步并发门禁。
- **双层协作边界与发布稳定性校准**：在总纲、[dw-collaboration](./plugins/development-workflow/skills/dw-collaboration/SKILL.md)、[普通协作](./plugins/development-workflow/skills/dw-collaboration/references/ordinary-collaboration.md)与 [dw-handoff](./plugins/development-workflow/skills/dw-handoff/SKILL.md) 确立“同任务树内实时双向编排 vs 跨独立顶层会话异步状态交接”双层边界（严禁假设跨顶层会话存在直接实时写注入、共享锁或隐式授权通道），在 `hooks.test.js` 校准嵌套打包自测超时余量至 `840000 ms` 并扩展契约与脱敏回归守卫。技能 ID、路由与脚本契约完全兼容，真实宿主激活验证继续暂缓。

**development-workflow 5.14.0**（方法论总纲 [development-workflow](./plugins/development-workflow/skills/development-workflow/SKILL.md) v3.16，覆盖 Waves A–D 全链路加固）：
- **人机协作与算力调度（Wave A）**：在 [dw-interaction](./plugins/development-workflow/skills/dw-interaction/SKILL.md) 与 [dw-collaboration](./plugins/development-workflow/skills/dw-collaboration/SKILL.md) 确立四级执行优先级、崩溃四态恢复与短期凭证隔离、反爬全局 `BLOCKED` 传播、并发准入 fail-closed 门控（`K=0` 阻塞，区分宿主机提交余量与单 worker 峰值）、60 s 窗口 GPU 算力采样对齐及非线程安全 FFI 进程隔离。
- **实证规划、验证与优化（Wave B）**：在 [dw-planning](./plugins/development-workflow/skills/dw-planning/SKILL.md)、[dw-diagnosis](./plugins/development-workflow/skills/dw-diagnosis/SKILL.md)、[dw-verification](./plugins/development-workflow/skills/dw-verification/SKILL.md) 与 [dw-optimization](./plugins/development-workflow/skills/dw-optimization/SKILL.md) 新增 `closure-and-constraint-gates.md` 与 `experimental-and-fidelity-audit.md`，落地单变量消融预注册与匹配预算反混淆、主模型升级源码回溯审计、预沙箱 AST 静态门禁、官方 CLI/SDK 503 三层诊断与 `CLOSURE_BLOCKED_BY_DEFECT` 证伪出口。
- **技术写作、学术论文、图表几何与离线 CSP 网页（Wave C）**：在 [dw-writing](./plugins/development-workflow/skills/dw-writing/SKILL.md) 新增 `academic-and-scientific-papers.md`、`diagram-and-chart-geometry.md` 并加固 `interactive-html.md`（严格离线 CSP、`</script>` JSON 转义、`href` 白名单、两级反黑话、三栏消融结论与 `PII=0` 关口），同步补齐 [dw-reference](./plugins/development-workflow/skills/dw-reference/SKILL.md) 导航登记。
- **槽位级租约脱水、核心安全与校验门禁（Wave D + 纵深加固）**：升级 [dw-file-governance](./plugins/development-workflow/skills/dw-file-governance/SKILL.md) 中 `workspace_governance.py`（新增 `alloc-temp --slot-path` 与 `dehydrate --leases-dir` 槽位级租约隔离、自/祖先 PID 剥离、fail-closed 租约/重解析点/全命令行进程/打开文件句柄探测及硬链接物理回收去重，共 34 项单元回归）；补齐总纲、常驻规则、铁律 B6 备份落点（`artifacts/archive/backups/<backup_run_id>/`）、[dw-handoff](./plugins/development-workflow/skills/dw-handoff/SKILL.md)、[dw-wrapup](./plugins/development-workflow/skills/dw-wrapup/SKILL.md)、[dw-tooling](./plugins/development-workflow/skills/dw-tooling/SKILL.md) 及[只读监控台规范](./plugins/development-workflow/skills/dw-tooling/references/readonly-dashboard.md)（`Host` 白名单与禁通配 CORS）；升级 `check-skill-structure.js` 支持 GFM `#anchor` 校验并扩展 `hooks.test.js` 全格式脱敏与厂商中立回归检查。技能 ID 与路由完全兼容，真实宿主激活验证继续暂缓。

**development-workflow 5.13.2**：在 [dw-collaboration](./plugins/development-workflow/skills/dw-collaboration/SKILL.md) 与[普通协作](./plugins/development-workflow/skills/dw-collaboration/references/ordinary-collaboration.md)中补齐厂商中立的红蓝紫三方对抗拓扑（Red-Blue-Purple Adversarial Topology）与五项对抗硬约束（方案/代码双门控介入、首轮双盲信道隔离、最小复现 PoC 优先于多数表决、反作弊纵深加固门控、双次同源熔断与先合入验证后销毁隔离副本），与 [dw-file-governance](./plugins/development-workflow/skills/dw-file-governance/SKILL.md) 一次性沙盒租约及 [dw-verification](./plugins/development-workflow/skills/dw-verification/SKILL.md) 三 C 核验衔接，并补充双语契约回归断言。技能 ID、路由与脚本契约完全兼容，真实宿主激活验证继续暂缓。

**gpt-bridge 4.0.0**：升级为基于官方 `codex app-server --listen stdio://` 双向 JSON-RPC 2.0 协议的持续 GPT 子智能体桥接（`gpt_doctor`、`gpt_spawn_agent`、`gpt_steer`、`gpt_followup`、`gpt_interrupt`、`gpt_wait_agents`、`gpt_result`、`gpt_list_agents`、`gpt_close_agent`），新增动态 `model/list` 查询、Antigravity 原生清单（`plugin.json` / `mcp.json`）与双技能（[gpt-subagent](./plugins/gpt-bridge/skills/gpt-subagent/SKILL.md)、[gpt-swarm-worker](./plugins/gpt-bridge/skills/gpt-swarm-worker/SKILL.md)），并保留同步 `gpt` 工具与环境变量预设兼容；默认 `approvalPolicy="never"` 自动拒绝危险审批请求，写模式受 `WORKSPACE_BUSY` 独占写域保护。已完成离线 fake `app-server` 回归与本地零推理 `gpt_doctor` 握手探针（真实付费模型推理未运行）。

**development-workflow 5.13.1**：重构 [development-workflow](./plugins/development-workflow/skills/development-workflow/SKILL.md) 四层技能架构导航（L0–L4）、四组相邻边界速辨与按领域优势分工的中英双语规范；将跨阶段 [方法整合说明](./plugins/development-workflow/skills/dw-reference/references/method-integration.md) 迁入 `dw-reference`，并将 `dw-planning`、`dw-optimization`、`dw-debugging` 的长示例与代码清单拆入按需 `references/`，补齐跨模块互链与架构契约回归。技能 ID、路由与脚本契约完全兼容，真实宿主安装与激活验证继续暂缓。

**development-workflow 5.13.0**：新增跨项目[文件治理与无损归档](./plugins/development-workflow/skills/dw-file-governance/SKILL.md)（`dw-file-governance/scripts/workspace_governance.py`），覆盖路径边界与保留设备名门禁、八类目录分类、轻量双层临时区租约（`TempLease1`）及重解析点断路回收、物理 inode 去重空间审计、六道 Fail-Closed 无损脱水（`DehydratedBundle1`）、双格式脱水包校验与不可变冷归档封存（`ArchiveManifest1`）；明确普通开发文件治理与 [dw-collaboration](./plugins/development-workflow/skills/dw-collaboration/references/resource-lifecycle.md) 受管后台进程资源协议的职责分层。治理 CLI 按需显式运行，真实宿主安装与激活验证继续暂缓。

**development-workflow 5.12.0**：新增可选的跨宿主[分层 TODO 与计划管理器](./plugins/development-workflow/skills/dw-planning/references/todo-plan-manager.md)（`dw-planning/scripts/todo-plan.js`），支持阶段与任务两级 5 态追踪（`pending`/`in_progress`/`completed`/`impossible`/`error`）、跨层级 DAG 与动态拆改（`split-task`/`apply`）、终端/简报/Markdown/静态 HTML 派生视图、以及独占 `.lock` 事务、`claim-next` 并发认领与角色隔离防护；同步将 [dw-collaboration](./plugins/development-workflow/skills/dw-collaboration/SKILL.md) 与[普通协作](./plugins/development-workflow/skills/dw-collaboration/references/ordinary-collaboration.md)的团队选模收敛为厂商中立的 ≥3 能力层级、帕累托最优自动选型与 Author/Verifier 隔离规范。`check-complete` 仅核对所声明 TODO 状态，真实宿主与外部 provider 验证继续暂缓。

**development-workflow 5.11.2**：修正提示路由在主语、描述性话题、条件前件或转折/对比分句中的中文否定识别（如“我们不要写交接文档”“今天的交接文档不要写”保持静默），保留“我们需要写交接文档”、肯定替代（“而不是/而非”）和定语从句故障描述等正常触发；补充路由、CLI 与打包回归，真实宿主安装与激活验证继续暂缓。

**gpt-bridge 3.0.0**：默认新请求、续接和 balanced 预设改为 `gpt-6.2-sol/medium`，max 预设改为 `gpt-6.2-astra/high`。不兼容变化：`model` 仅接受当前三个规范 ID，去除首尾空白并忽略大小写；退休模型、其他 ID 和未解析别名均在启动前拒绝，不自动改写为新模型。原有权限档位保留，安装说明集中在 README，实际宿主与 provider 验证继续暂缓。

**development-workflow 5.11.1**：更新自动子任务模型政策为 `gpt-6.1-terra`、`gpt-6.2-sol`、`gpt-6.2-astra`，统一检查原始名称、可信宿主解析结果与 fallback，排除已退休模型及其别名。保留根会话模型选择，补齐路由证据绑定和合成宿主回归；契约检查不代表真实模型分派或宿主验收。

**development-workflow 5.11.0**：新增 [dw-interaction](./plugins/development-workflow/skills/dw-interaction/SKILL.md)，整理人机协作中的目标对齐、有效提问、授权续接、失败恢复、解释与交付验收，并提供从历史对话提炼经验和逐段回查的方法。复用现有规划、写作、验证、协作和交接职责；同步导航、按需路由与包清单。路由只给建议，真实宿主安装与验证继续暂缓。

**development-workflow 5.10.2 / gpt-bridge 2.0.2**：清理初次 marketplace 迁移、gpt-bridge v2 和 DW 5.2.0 的三份已完成实施计划；配套设计、验证记录与 Git 历史继续保留。同步发布元数据与 MCP 握手版本，插件功能未变。

**development-workflow 5.10.1**：完善 [dw-writing](./plugins/development-workflow/skills/dw-writing/SKILL.md) 的阅读框架、同一实例贯穿与就近释义；新增按需引用的 [交互流程说明](./plugins/development-workflow/skills/dw-writing/references/interactive-html.md)，覆盖总图与详图衔接、卡片/术语解释和成品阅读检查。沿用现有 Skill 路由，短答复不增加固定目录，真实宿主安装与验证继续暂缓。

**development-workflow 5.10.0**：补齐[命令队列执行](./plugins/development-workflow/skills/dw-collaboration/references/resource-command-dispatcher.md)，先登记待创建资源，再按容量启动；只有正式关闭得到确认后才归还容量。可证实的未启动与未知启动分别处理。新增显式选择的 [POSIX 进程组后端](./plugins/development-workflow/skills/dw-collaboration/references/posix-command-backend.md)，供测试与更新检查使用；其边界是同组进程，原生平台验收仍未运行。维护生命周期路由、测试与文档，真实宿主安装和验证继续暂缓。

**5.9.0 Windows 命令资源**：新增 [Windows 命令资源适配器](./plugins/development-workflow/skills/dw-collaboration/references/windows-command-adapter.md)，将真实启动、观察、停止和释放接入 TaskResourceManager。通用测试入口复用同一 Job 后端，约束正常退出后的残留子进程、超时和输出超限，并区分执行结果、输出完整性和回收证据。

**gpt-bridge 2.0.1**：默认新请求和续接显式请求 `gpt-6.1-sol / medium`，替换旧模型预设；请求参数与实际模型分开记录，无法确认的实际值保持 `unknown`。修正无效预设/参数的处理，保留结构化输出与原有权限模式。验证采用替身 CLI 与本地 MCP 协议，真实安装和模型支持验证仍暂缓。

**deepseek-harness-bridge 4.0.0**：增加持续子智能体的创建、通信、问答、并行等待和中断恢复，原始约束随多轮与压缩保留。协议 4 显式迁移并隔离旧写入端；通信与内容验收分开。见[持续子智能体](./plugins/deepseek-harness-bridge/docs/agent-communication.md)。

**deepseek-harness-bridge 3.7.2**：补齐源码生成任务的设备边界、张量/梯度反例与父级测试验收指导，覆盖无 Shell 工作者；保留原始失败和准确测试统计，不自动重试或宣称内容通过。

**deepseek-harness-bridge 3.7.1**：Stabilize offline native Teams cancellation identity checks when the synthetic heartbeat is briefly empty during writing.

**deepseek-harness-bridge 3.7.0**：Stable connection-local history pagination with parent/status/time filters and explicit snapshot boundaries.

**deepseek-harness-bridge 3.6.0**：Local payload minimization and separate parent-reported pre-admission rejection evidence; no implied outbound authorization.

**deepseek-harness-bridge 3.5.0**：新增进展驱动的文本恢复，凭预先声明的文件里程碑开放后续恢复，原始总预算与单请求边界保持。

**deepseek-harness-bridge 3.4.0**：新增固定尝试的父级证据检查，区分 PASS、FAIL、UNKNOWN，保留语义与科学验收边界。

**deepseek-harness-bridge 3.3.0**：新增零模型调用的提交前计划预览，明确参数来源、风险和单请求/恢复边界；保留用户授权与独立验收。

**deepseek-harness-bridge 3.2.0**：新增只读完整结果读取器，逐页核对同一 attempt、边界和摘要；完善数组维度及限定性断言验收；修复日志释放失败先发成功回执的问题，并验证实际原生 Shell 启动与取消。

**deepseek-harness-bridge 3.1.0**：可选暂存本机启动支持，复用已验证路径与训练/评估证据，明确几何和数值推理档位及父级独立验收；离线验证不代表成本收益已测得。见[执行复用与验收](./plugins/deepseek-harness-bridge/docs/execution-efficiency.md)。

**deepseek-harness-bridge 3.0.0**：同一状态目录内多个聊天可并行执行，按任务隔离会话、预算和取消；控制凭据授权续接，独立工作区避免写冲突，旧记录只读保留。升级先等待旧任务完成。见[并行与升级契约](./plugins/deepseek-harness-bridge/docs/parallel-conversations.md)。

**deepseek-harness-bridge 2.1.0**：新增可选生命周期契约，检查父级声明的逐行允许状态、槽位复用值、顺序与重算计数；公开 schema 和安全入场错误保持一致。保留 2.0.4 的原生 Teams 检查点、回执可靠性、native 文件边界、通用委派与逐项验收规则；不因内容不一致自动重试。见[生命周期契约](./plugins/deepseek-harness-bridge/docs/lifecycle-contract.md)。

**deepseek-harness-bridge 2.0.4**：父任务保留原生 Teams 检查点，按运行时所有权回收子任务并保留终态证据；Windows 回执有限重试，新增官方 SDK 的实际工具和子任务离线验证。模型流仍为合成数据，独立验收与实际用量证据保持分开。见[原生验证](./plugins/deepseek-harness-bridge/docs/native-validation.md)。

**deepseek-harness-bridge 2.0.3**：验证原内容备份后再发布替换；同名损坏、部分写入或链接备份明确失败并保留原目标及问题备份。内建文件工具在任意深度及大小写下隐藏并拒绝 `.agent-teams-bridge`，原生 Team 工具仍直接维护状态。这是文件工具策略，不约束显式选择的 Shell 或受信任自定义模块。详见[OBS-1 / OBS-2 加固](./plugins/deepseek-harness-bridge/docs/capabilities.md#obs-1--obs-2-后续加固)。

**deepseek-harness-bridge 2.0.2**：补充通用委派模板、前置条件证据要求和逐条父级验收规则；离线反例覆盖格式通过但内容错误的回传，并显式核对终态与用量回执保存。集成 2.0.1 的 native 文件边界修复；不代表真实 Flash 质量已提高。

**deepseek-harness-bridge 2.0.1（历史）**：native 文件读写统一使用 bridge 工作区保护；两种访问模式均不加载第三方任意路径读/glob/grep。可写模式的 `ops_replace` 改为带哈希检查和备份的单文件字面替换，只读不广告该工具。独立离线复核已通过，包含真实 native 启动与文件边界回归。当时披露的 OBS-1 备份碰撞和 OBS-2 Teams 状态保护在 2.0.3 加固，详见[能力说明](./plugins/deepseek-harness-bridge/docs/capabilities.md#obs-1--obs-2-后续加固)。

**deepseek-harness-bridge 2.0.0**：优先使用 DSH 原生技能和适配的文件、Shell、Agent Teams；新任务省略资源额度时保持未指定，明确上限与旧任务不变。原生会话压缩优先，检查点阶段可持续扩展；结果区分注册、调用和验收。包含公开 schema 与运行时一致性修复、安全字段错误及旧请求指纹兼容；离线验收不代表真实模型内容或浏览器验收通过。

**deepseek-harness-bridge 1.3.0**：优先委派可独立验收的工作包；新增 `reportContract` 保留上限、观测和执行状态的事实角色，并单独检查字面交付。新增零模型调用的 `dsh_usage`，逐阶段保存回执、去除 attempt 尾阶段重复、显式报告未知用量。正文仍需父级验收，单请求仍禁止重试，不自动改写桌面消费账本。详见[事实与用量契约](./plugins/deepseek-harness-bridge/docs/evidence-usage.md)。本次不重复付费测试。

**deepseek-harness-bridge 1.0.0（历史，预算契约继续适用）**：新多阶段任务必须携带预授权总预算；按工作类型选择推理档位，单请求额度为检查点留出余量。保存截断和部分结果证据，在原预算内最多执行一次关闭推理、禁止工具的恢复；短暂锁冲突只重试读取。显式单请求模式和旧记录兼容规则见[当前预算契约](./plugins/deepseek-harness-bridge/docs/budget-reliability.md)。

**deepseek-harness-bridge 0.2.0（历史）**：引入可选总预算与检查点编排，续接与重启不重置预算。[原版设计](./plugins/deepseek-harness-bridge/docs/budget-orchestration.md)保留供兼容性参考；新任务使用上方 1.0.0 契约。

**deepseek-harness-bridge 0.1.3**：修复多条 Codex MCP 连接争用任务状态锁导致的握手失败。工具发现不再占锁；任务完成并确认清理后释放所有权，后续连接可取回结果或续接原会话，异常清理仍保留锁。支持指定现有 Node、Windows DPAPI 凭据和有界 Flash 委派；详见[安装与使用](./plugins/deepseek-harness-bridge/README.md)。离线验证、实际 Codex 加载和付费 Flash 执行分别记录。

**5.7.0 协作、进度与监控规范整合**：保持现有 14 个 Skill，按职责吸收团队组织、可追溯汇报和只读监控的通用做法。[总纲](./plugins/development-workflow/skills/development-workflow/SKILL.md#授权资源与内部前置条件)统一授权、资源等待与证据复用；[协作](./plugins/development-workflow/skills/dw-collaboration/references/ordinary-collaboration.md)维护角色、依赖、通信和可选宿主适配；[表述](./plugins/development-workflow/skills/dw-writing/SKILL.md#让进度和决定可追溯)维护进度与决定；[工具](./plugins/development-workflow/skills/dw-tooling/references/readonly-dashboard.md)维护只读监控台。新增对应提示路由和引用资源的发布检查，不引入固定团队人数、反复审批、普遍哈希或新的运行服务。

**5.6.0 Windows 进程监管**：[安装与退出语义](./plugins/development-workflow/skills/dw-collaboration/references/process-supervisor.md)说明如何为 stdio MCP 或有界命令接入实际启动监管。专属 Job 在创建时绑定，连接关闭、父进程退出、命令结束和显式超时均触发有界清理；监管器崩溃时由内核回收后代。空闲时等待内核事件，不扫描或按名称结束系统进程。此入口需要显式接入服务器的 command/args，安装插件本身不会接管已有进程。

**5.5.2 写作准确性完善**：[dw-writing](./plugins/development-workflow/skills/dw-writing/SKILL.md) 补充符号与别名的取舍、明确且一致的命名、按阅读需要合并重复说明，以及与条件和证据强度一致的结论；适用于技术说明、推导解释、报告与交接，保留必要定义、限定条件和正式标识。

**5.5.1 交接说明完善**：[dw-handoff](./plugins/development-workflow/skills/dw-handoff/SKILL.md) 按下一段对话的用途组织目标、首项动作和结束条件；引用可访问的已有资料，说明建议技能的用途与调用时机，并对整个交接提示词脱敏。用户已授权自动续接时，使用宿主工具传递文本，保留任务回执并区分创建、送达与开始执行。

**5.5.0 技能与脚本整理**：明确诊断、调试、实现、验证、优化、收尾和文字表述的主维护位置；快速参考使用短链接，详细进程维护集中在协作模块。新增全部 Skill 的显式调用注册和写作/协作/工具提示路由，修正否定、引用文本及规则选择问题；增加只读结构检查与 Windows 有界命令后端，按新增功能递增 MINOR。manager 的关闭、持久化、写入路径冲突和模型选择约束补齐相应回归，原先遗漏的 manager 测试接入完整入口。

**5.4.3 文字表述拆分**：[dw-writing](./plugins/development-workflow/skills/dw-writing/SKILL.md) 集中维护已有的中文说明、结果与证据表达、限制说明和任务命名规范，可单独用于润色说明。总纲、规则和快速参考引用它。

**5.4.2 流程简化**：普通工作沿用已有授权，复用 Git 历史、相关测试与一次适当审查；覆盖独有未提交内容前保存一次副本。普通协作使用宿主工具，需要持久资源恢复时启用完整资源管理协议。

持久交接按现状、待办、未来规划和接手说明分工；本地恢复资料单独归档。

本次验证覆盖本地包、文本与隔离辅助脚本检查。真实 Claude Code / Codex、用户配置安装、原生 Linux 和 Grok Build 验证保持 `DEFERRED_NOT_RUN`，等待可用验证窗口。

## 安装

在 `~/.claude/settings.json` 的 `extraKnownMarketplaces` 中添加：

```json
"dw-marketplace": {
  "source": { "repo": "JocuperDARY/dw-marketplace", "source": "github" }
}
```

然后：

```bash
/plugin install development-workflow@dw-marketplace
/plugin install gpt-bridge@dw-marketplace
```

### gpt-bridge MCP 注册

在安装目录核对 `package.json` 版本后，运行以下命令生成配置。将输出合并到客户端的现有配置中，保留其他服务。已通过插件清单加载的服务无需重复注册。

```bash
node /path/to/gpt-bridge/index.js --mcp-config --client generic
node /path/to/gpt-bridge/index.js --mcp-config --client vscode --default-cwd /path/to/project
node /path/to/gpt-bridge/index.js --print-mcp-config --client codex
```

`generic`、`claude`、`cursor`、`windsurf`、`gemini` 和 `antigravity` 输出 `mcpServers` JSON，`vscode` 输出 `servers` JSON，`codex` 输出 TOML。升级后重启服务，核对 MCP 初始化返回的 `serverInfo.version`。

新任务未指定 `cwd` 时，依次使用命令行 `--cwd` 或 `--default-cwd`、环境变量 `GPT_BRIDGE_DEFAULT_CWD`、客户端提供的首个有效本地文件根目录、服务进程当前目录。先用 `gpt_doctor` 核对能力。单模块授权修改交给一个 `rw` 工作者，并行写入各用独立工作树，共享目录的并发审查用 `ro`。详见 [注册和非 MCP 调用说明](./plugins/gpt-bridge/README.md)。

### gpt-bridge 模型与权限

省略 `model` 和 `profile` 时，bridge 显式发送 `gpt-6.2-sol` 与 `medium`，权限默认为 `workspace-write`；续接也使用这组默认值。所有入口统一接受 `gpt-6.1-terra`、`gpt-6.2-sol`、`gpt-6.2-astra`，去除首尾空白并转换为小写。退休模型、其他 ID 和未解析别名在读取任务文件、写临时输出或启动 CLI 前拒绝。调用方仍负责核对模型使用授权及目标 Codex/provider 对所选组合的支持。显式 `effort` 可覆盖默认值或预设档位；bridge 保留 `low`、`medium`、`high` 三档，不探测或自动回退到其他模型。

启用前需确认目标 Codex CLI/provider 支持所选配对。若其不支持默认值，在每次调用（包括续接）中显式传入已获授权且受支持的 `model` 与 `effort`；例如目标接口确实支持时使用 `model: "gpt-6.1-terra", effort: "low"`。无法确认支持范围时保留安装暂缓状态。不受支持的调用会返回错误并保留所捕获的具体错误信息，不改用宿主默认模型或尝试其他模型。本版本没有经过真实用户环境的兼容验收。

| profile | 请求模型 | 默认 effort | 权限模式 |
|---|---|---|---|
| fast | gpt-6.1-terra | low | read-only |
| balanced | gpt-6.2-sol | medium | workspace-write |
| max | gpt-6.2-astra | high | danger-full-access，绕过审批与沙箱 |

`profile` 与 `model`/`mode` 互斥。预设保留历史权限含义，使用 `max` 需已有对应权限授权；这里的 max 是预设名称，默认推理档位仍为 `high`。单独指定模型不会增加权限。例如，使用 Astra 并保留工作区权限可传 `model: "gpt-6.2-astra", effort: "high", mode: "workspace"`。允许列表是 bridge 的输入约束，不证明实际 provider 支持或使用了该模型。

从 2.x 迁移时，将其他模型 ID 或 provider 别名替换为已获授权且目标接口支持的规范 ID；bridge 不猜测别名含义。`sessionId` 用于续接此前的 bridge 子任务，须为非空字符串，不含 NUL，且去除前导空白后不能以 `-` 开头，以免作为 CLI 选项传入。若需保持其非默认组合，应每次显式传入相应模型和 effort；bridge 不读取旧会话配置来推断组合，也不核验任意传入会话 ID 的归属，调用方须避免把根会话 ID 当作子任务续接。

工具成功结果的 `_meta` 包含 `gpt-bridge/modelSelection`（`bridge_default`、`profile` 或 `explicit_request`）、`requestedModel`、`requestedEffort`、`actualModel` 和 `actualEffort`，后四项使用同一 `gpt-bridge/` 前缀。当前 CLI 解析只确认请求参数，实际模型和档位均为 `unknown`；导出的 `runCodex` 也返回这些字段，旧 `model` 字段为 `unknown`。模型生成的文字、启动横幅和退出成功均不能替代 provider 身份证据。结构化 JSON 正文保持原样。

在 `plugins/gpt-bridge` 内执行 `npm test` 可运行替身 CLI、参数构造与 MCP 协议回归，不发起真实模型调用。

## 从旧版迁移

旧版 `development-workflow-skill@development-workflow-skill-marketplace` 用户：

1. 替换 `extraKnownMarketplaces` 中的 marketplace source 为 `JocuperDARY/dw-marketplace`
2. 替换 `enabledPlugins` 键为 `development-workflow@dw-marketplace`
3. 将插件更新到上方版本表列出的当前版本

5.1.0 新增 `dw-collaboration`。它先检查当前工具是否能够创建子 agent、收集结果、双向通信和管理资源，再选择协作方式。

5.2.0 为 `dw-collaboration` 增加三个不依赖第三方包的 CommonJS 模块：逐项登记并核对任务产生的子 agent、进程、终端、端口、临时空间和受限计算；同一失败重复时先总结原因和现状，只允许一次有证据、有明确停止条件的下一步；根据 CPU、内存、I/O、GPU 和预计时间安排并行工作。资源状态和历史记录必须一起成功或一起失败；临时目录检查、失败预算持久化和任务授权都由宿主管理的接口确认；队列只接受已经绑定到真实资源的任务，并在实际启动前重新检查这些资源。GPU 显存占用和实际计算利用率在有界时间窗内分别统计，85% 只作为条件允许时的优化目标；判断依据是持续利用率和实际计算量。付费模型询问列为后续可选方案，5.2.0 不提供该能力。

5.2.1 对资源回收规则增加了观察门控和状态证据要求，并同步发布元数据与测试契约。

5.4.0 候选补充面向用户的中文说明规则：报告先写当前状态、已完成动作和证据，再写尚缺证据、下一步和授权；普通说明少用否定式、对照句和抽象词。正式状态值、路径、哈希、schema 和安全要求保持原样。文本规范与 Windows、Linux、Claude/Codex 的真实组合验证必须分别进行；对于本候选，Linux、Claude/Codex 及运行时验证仍为 `NOT_RUN` 或 deferred。

5.4.1 作为 5.4.0 合并后的补丁版本，补充版本迭代规则：每个独立 PR 在合并进入 master 前，为受影响插件选定一次版本；版本更新属于这次变更的一部分。文档、测试和小修正至少递增 PATCH，功能新增递增 MINOR，不兼容变更递增 MAJOR；同一 PR 含多种类型时取最高级别，多个插件分别判定；只更新一个插件时，其他插件沿用原版本。插件发布元数据、README、测试断言和本次变更记录中的版本号保持一致，总纲的 3.x 方法论版本独立维护。

铁律 B6 已简化为“重要修改的记录与恢复”：通过 Git 历史与 diff 追踪源码修改；提交历史无法恢复的独有内容按需备份；沿用已有授权，并根据具体影响选择检查与审查。

### 5.0.0 钩子收敛

5.0.0 只注册两个轻量钩子：

- `SessionStart`：识别真实项目边界并只读选择相关规则
- `UserPromptSubmit`：仅对高置信度开发意图提示对应 DW skill

工具清单改为显式按需运行，不再在会话启动时构造推测性的 MCP/skill 列表：

```bash
node "${CLAUDE_PLUGIN_ROOT}/hooks/tool-inventory.js" --json
```

该清单读取配置，记录来源和项目作用域；`configured` 不证明当前会话的工具已连接或可调用。只有显式 `--write-cache` 才写配置盘点缓存。技能发现、规则选择/迁移和结构检查的职责见 [dw-tooling](./plugins/development-workflow/skills/dw-tooling/SKILL.md)。

维护插件时，可在插件目录执行只读检查：

```bash
npm run check:skills
```

它校验 Skill 元数据、导航与本地引用、显式路由目标、发布清单及全部 `.test.js` 的入口登记。不会修改源码、替用户作授权决定或检查写作风格。`npm run test:package` 另外生成实际 npm 归档，在隔离目录离线安装后运行包内测试，防止清单存在但文件未实际发布。

路由只给出建议，保留两个 advisory hooks。全部 16 个 Skill 支持显式名称；总纲与快速参考主要通过显式调用使用。领域提示资料已归入 [dw-reference](./plugins/development-workflow/skills/dw-reference/references/domains.json)，不再声明为运行中的 Layer 3 自动注入。

旧版 `prune-rules.js` 已移除。运行时选择器不会修改用户规则；若需要把活跃语言规则
移出自动加载目录，必须先审阅只读迁移计划：

```bash
node "${CLAUDE_PLUGIN_ROOT}/hooks/rules-migrate.js" --dry-run
```

计划无冲突并取得用户明确同意后运行 `--apply`。原目录保存在
`~/.claude/rules-archive/<migration-id>/`，不会被删除。
旧仓库 [JocuperDARY/development-workflow-skill](https://github.com/JocuperDARY/development-workflow-skill) 保留归档。

### Windows 与平台验证

在插件目录先运行核心检查，再根据当前主机运行适用的平台套件；各主机的结果分别记录：

```bash
npm run test:core
```

按主机执行对应命令（PowerShell 示例）：

```powershell
if ($IsWindows -or $env:OS -eq 'Windows_NT') {
  npm run test:platform:windows
} elseif ($IsLinux) {
  npm run test:platform:linux
} else {
  Write-Error "Unsupported host: platform suite is NOT_RUN"
  exit 2
}
```

Windows 运行会记录 `LIFECYCLE_RAN` 或 `SKIP_NOT_APPLICABLE`。Windows 平台套件所需的 sandbox 或 helper 缺失、不可访问或未获授权时，记录具体原因并标为 `NOT_RUN` 或 `HOLD`；只有 Windows 套件的实际结果可以记录为 Windows 平台通过，核心测试、静态检查、合成 fixture 和其他主机结果分别保留原状态。Linux 原生验收和 Grok Build 验收在计划/TODO 中单独记录为 `NOT_RUN` 或 `deferred`，各自等待对应环境的验证结果。

### 证据状态说明

`IMPLEMENTED` 只表示代码或文本已写入；`PASS_STATIC` 表示结构和相关静态检查通过；`PASS_FOCUSED` 表示指定焦点测试通过；`VERIFIED` 需要对应功能的运行时与独立读回证据；`VERIFIED_DEGRADED` 表示已验证但能力受限；`UNVERIFIED`、`NOT_RUN`、`FAIL` 和 `HOLD` 保留原因，并按原状态记录。

`TaskResourceManager`、tracker、recovery store 和验证器已作为库交付。面向生产调用的 Windows 命令 adapter 提供真实启动、观察、停止和释放；命令 dispatcher 将这些操作与队列容量衔接，通用测试入口直接复用受管命令后端。临时目录、重连接和 Claude/Codex/Grok 的实际宿主接线仍需独立实现或验证。合成协议、Windows 命令与 POSIX 原生结果分别计证。managed 模型路由要求宿主提供可信的模型映射和允许组合；它不调用模型，也不证明实际 dispatch 的模型。

更新检查工具的 Windows Job Object 后端只约束自己启动的检查命令及 Job 内后代。POSIX 进程组后端需要显式选项和 Python 解释器路径；没有启用时，外部命令继续 HOLD，本地文件审计仍可运行。进程组不等于 Windows Job：改变会话或进程组、通过外部服务创建的后代不在其保证范围内。无法确认回收时保留 unknown。Windows 验收覆盖本地隔离 fixture；POSIX 离线契约检查不代替原生 Linux/macOS 验收。Grok Build、真实 Claude/Codex 加载和用户配置切换另行验收。

## 许可

本仓库按目录适用不同源码可用协议，详见根目录总纲 [LICENSE](./LICENSE)、商标与归属声明 [NOTICE](./NOTICE) 以及贡献者再授权协议 [CONTRIBUTING.md](./CONTRIBUTING.md)：

| 目录 / 插件 | 协议 | SPDX 标识 | 正文与声明 |
| --- | --- | --- | --- |
| 仓库全部第一方文件默认适用（含 `plugins/development-workflow/**`、根目录、`.claude-plugin/**` 与共享配置文档，下述目录例外） | Development Workflow Source-Available License 1.0（`No-Claude` 排除 + 累计 `10,000 USD` 免授权商业营收上限） | `LicenseRef-DW-SAL-1.0-10K` | [LICENSE](./plugins/development-workflow/LICENSE) / [NOTICE](./plugins/development-workflow/NOTICE) |
| `plugins/gpt-bridge/**`（目录优先例外） | MIT + NO CLAUDE License (`MITNC-1.0`) | `LicenseRef-MITNC-1.0` | [LICENSE](./plugins/gpt-bridge/LICENSE) / [NOTICE](./plugins/gpt-bridge/NOTICE) |
| `plugins/deepseek-harness-bridge/**`（目录优先例外） | MIT + NO CLAUDE License (`MITNC-1.0`) | `LicenseRef-MITNC-1.0` | [LICENSE](./plugins/deepseek-harness-bridge/LICENSE) / [NOTICE](./plugins/deepseek-harness-bridge/NOTICE) |

第三方外部依赖（见 `package-lock.json` 与 `npm-shrinkwrap.json`）继续适用其各自上游许可证。此前按 `Apache-2.0` 发布的历史版本（`development-workflow` 早于 `6.0.0`、两桥接插件早于 `5.0.0`）继续按其原发布条款存续。向本仓库提交贡献须遵循 [CONTRIBUTING.md](./CONTRIBUTING.md) 中的分目录对外许可与再授权条款。


5.3.0 合并了 dw-handoff 与 dw-collaboration。当前交接说明覆盖目标、起点、过程、结果与 TODO；协作按任务需要选择宿主工具或完整资源管理协议。
