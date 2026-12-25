---
name: dw-tooling
description: "Use when 需要发现、选择或组合当前可用工具，盘点配置中的能力，维护技能入口、规则选择与迁移，检查技能和脚本结构，或设计和维护只读监控台时 (runtime capability discovery, skill/hook structure gates, and read-only dashboard design)."
---

# 工具普查与编排（Capability Discovery, Structure Gates & Read-Only Dashboard）
> **定位（L4）**：发现可用工具，检查插件结构，维护只读监控入口。
> **Scope**: Discover capabilities, validate plugin structure and guide read-only monitoring.

本页落实 [development-workflow](../development-workflow/SKILL.md) 的工具选择原则（A4）。先确认当前环境提供什么，再决定下一步用什么。

## 能力发现与路由

1. 读取当前会话声明的技能、MCP、子代理和本地工具。静态清单只能说明配置情况。
2. 找出当前步骤还缺什么证据，选择能解决问题的最少工具。首次有效调用可确认运行情况，关键能力存疑时才单独探测。
3. 调用前核对权限、数据范围、依赖、超时和清理责任。不得把敏感数据发给未经授权的外部工具。
4. 工具不可用时先用仓库已有办法，记录验证限制。必需能力缺失且没有安全替代方案时，暂停受影响步骤。

| 需要 | 首选 | 备选 |
|---|---|---|
| 理解代码和调用链 | 仓库根目录有 `.codegraph/` 时先用 CodeGraph | `rg` 定位后精读文件 |
| 查第三方接口 | 当前版本的官方文档 | 锁文件、类型定义和依赖源码 |
| 并行处理独立任务 | 获准且可用的子代理 | 本地串行执行 |
| 审查改动 | 可用的专项审查工具 | 按仓库清单复核差异 |
| 保存可复用结论 | 仓库已有文档或获准使用的知识库 | 在最终报告中保留结论 |
| 操作外部平台 | 已授权的结构化 API 或 MCP | 说明仍需人工完成的步骤 |

按规划、实现、协作、验证、上下文与文档查找工具时，见[能力分层框架](references/capability-taxonomy.md)。外部写入、发消息、发起 PR、部署和改配置均按用户授权执行。

## 选择执行顺序

- 局部可逆且无外部影响的改动，明确目标后直接修改，运行对应检查并复核差异。
- 行为变更或涉及多个关联文件时，先设计和规划，再实现、审查和验证。新增逻辑用测试驱动开发（TDD）。
- 高风险改动先列风险、回退办法与验收条件。额外审查者只负责明确且独立的问题。
- 有依赖的步骤顺序执行。仅在允许委派、写入互不影响且有收益时并行。改动后集中检查，修正后只复核受影响部分。仍然适用的证据直接复用。
- 核验能力后，一名执行者独占 `write_domain`，自主读写和测试。维护本插件时先用 `npm run test:hooks:fast` 检查契约，发布前完整运行 `npm test`。

子代理分派、消息、资源账本和生命周期恢复统一见 [dw-collaboration](../dw-collaboration/SKILL.md)。普通分派用宿主工具，需要持久记录与资源恢复时才启用受管协议。

## 子进程与共享环境

- 前台命令以宿主返回的完成结果为准。后台任务启动时登记会话、进程句柄或进程标识（PID）、端口、超时和回收责任。按[资源生命周期](../dw-collaboration/references/resource-lifecycle.md)在各退出路径只停止归属已核实的进程，并确认退出。
- 临时目录、路径检查、脱水和冷归档见 [dw-file-governance](../dw-file-governance/SKILL.md)。
- 环境检查失败时，排查脚本是否写死路径或版本、扫描了无关依赖。改查项目需要的能力和依赖。未经明确许可，不升级、重装或改动共享虚拟环境。
- 评估外部平台时，先联网核对官方文档和发布说明。支持上传脚本并直接执行时，优先保留可读脚本与日志。不得绕过人机验证。
- 自动化认证优先用官方短期、最小权限、非交互式凭据。无人值守批处理的每个封装脚本都要启用官方无头模式、抑制错误弹窗，并按作业隔离配置、数据、偏好和临时目录。

## 自带辅助脚本

以下路径相对插件根目录。Claude Code 用 `hooks/hooks.json` 注册 `SessionStart` 和 `UserPromptSubmit`。Antigravity 用根目录 `hooks.json` 注册 `SessionStart` 和 `PreInvocation`。Codex 通过 `.codex-plugin/plugin.json` 发现技能。

| 入口 | 用途与影响 |
|---|---|
| `hooks/tool-inventory.js --json` | 只读列出 Claude 与 Antigravity 已配置的技能和 MCP 名称与来源。Antigravity 扫描用户目录和当前工作区，未核对界面开关。`configured` 仅表示已配置，显式加 `--write-cache` 才写缓存。 |
| `hooks/session-rules.js` | 按[规则选择](../../rules/rules-selection.md)匹配语言。Antigravity 优先选用 Gemini 规则库中的文件，Claude 优先使用活跃目录。跳过链接目录，超过预算的完整规则标为 `deferred`。 |
| `hooks/rules-migrate.js --dry-run` | 预览全局规则迁移。明确授权后用 `--apply` 执行并保留恢复档案。路径链接检查无法消除并发替换风险。 |
| `skills/dw-tooling/scripts/check-skill-structure.js --json` | 只读检查元数据、导航、本地链接、路由目标、发布清单、源码登记与测试入口。不一致时返回非零退出码。也可运行 `npm run check:skills`。 |
| `skills/dw-planning/scripts/todo-plan.js` | [分层 TODO 与计划管理器](../dw-planning/references/todo-plan-manager.md)支持 `init`、`status`、`check-complete`、`render` 和加锁原子更新。仅维护任务记录和本地视图。 |
| `skills/dw-file-governance/scripts/workspace_governance.py` | 用 Python 3.9+ 标准库按需检查路径、管理租约、盘点与归档。仅显式调用生效，不自动拦截命令或监督进程。 |
| [check-updates](../check-updates/SKILL.md) | 按其网络、报告与子进程规则检查可用更新，不执行升级。 |

## 安装 Antigravity 插件

在插件根目录运行 `npm run install:antigravity '--' --skills-mode companion --dry-run --json` 预览[安装脚本](scripts/install-antigravity-plugin.js)的计划（在 Windows PowerShell 中给 `'--'` 加引号，可防止 `npm.ps1` 吞掉 `--` 导致后续参数失效）。默认目标为 `~/.gemini/config/plugins/development-workflow`。用 `--target <dir>` 指向独立目录，`--workspace <projectDir>` 会将目标加入该工作区的 `.agents/plugins.json`，保留其他条目。无需修改全局设置。

安装器提供两种技能部署模式：
- **与 `cc-switch` 共存（`--skills-mode companion`）**：适合已用 `cc-switch` 同步 `~/.gemini/config/skills/` 的环境。插件仅安装 `plugin.json`、清单、根目录 `hooks.json`、`hooks/` 和 `rules/`，不复制重复的 `skills/`，也不修改或归档现有散装技能目录，避免在上下文技能列表产生双份条目。不可与 `--dedupe-loose-skills` 同用。
- **独立完整包（`--skills-mode bundled`，省略参数时的默认值）**：适合未使用 `cc-switch` 的环境，随包一并安装 16 个 `skills/`（以及 `test/`）。若确认改由插件独占接管技能，才额外显式加 `--dedupe-loose-skills`：仅对与随包 16 个技能同名的用户技能目录去重，内容有差异时先在 `~/.gemini/config/skills-archive/<runId>/` 保存原目录及 SHA-256 `manifest.json`。恢复前核对清单，将需要的目录复制回 `skills/`。

确认目标和授权后将 `--dry-run` 换为 `--execute`。脚本在同级 `<parent>-archive/` 暂存并校验文件，通过重命名切换版本（并在短暂锁冲突时自动重试）。更新时输出的 `previous` 指向原目录（位于 `<parent>-archive/`），恢复前先停用插件并保留当前副本。安装与工作区登记分步完成，执行时避免并发修改。已开启的旧 Antigravity 对话若此前未写过 `artifactDirectoryPath/scratch/.dw-session-state.json`，会在下次发言的 `PreInvocation` 自动补注入一次 `<dw-session>`，新旧对话均无需手动补跑 `SessionStart`。

## 维护技能与自动化检查

- 结构检查只覆盖可确定的引用与清单。文字质量需另审，实际 npm 归档由包测试核对，宿主发现和加载需实测。技能路由只作提示，总纲和快速参考主要由用户显式调用。
- 结构遗漏用解析和链接检查，输出格式用正例，条件误用用正反例，压力下的行为用获准的有限场景验证。命中词表后核对上下文，分清引文、示例和实际行为。见[技能验证与自动化边界](../dw-reference/references/method-integration.md#技能验证与自动化边界)。
- 只把重复、易漏且可确定的检查写成脚本，例如路径范围、校验和、单位换算和资源归属。意图、风格和风险取舍留给人判断。
- 新增可写入或删除的治理脚本须在产生副作用前自动检查，默认 `--dry-run`，显式 `--execute` 才修改。为拒绝路径补反例测试，并登记到 [automation-coverage.json](references/automation-coverage.json)。
- v3.21 按 LF 计 UTF-8 字节，技能入口 `< 18,000 B`，最多 200 行（`dw-file-governance` 最多 120 行）。检查 Markdown 围栏闭合，排除运行时草稿和 Markdown 夹具，核对 [automation-coverage.md](references/automation-coverage.md) 的计数与职责表。
- v3.21 分开解析工具目录和目标仓库。各受支持宿主客户端分别做安装冒烟，保留配置原值并标明人工独占步骤。
- v3.21 随包只收录非祈使的合成 JSON 场景。候选版本在包外受控离线评测，固定输入和判据，比较命中、漏报与误报。

## 只读监控台与观测工具

- 先复用现有状态源、页面和宿主能力。需要持续观测时再建服务。监控台只呈现状态，决策、消息与资源操作留在原工具。
- 按[只读监控台规范](references/readonly-dashboard.md)核对数据来源、刷新、未知状态、只读接口、服务归属和部署影响。按 [dw-verification](../dw-verification/SKILL.md#观测与协作工具的验证) 验证，按 [dw-writing](../dw-writing/SKILL.md#让进度和决定可追溯) 汇报进展。

实现选配见 [dw-implementation](../dw-implementation/SKILL.md)，场景速查见 [dw-reference](../dw-reference/SKILL.md)。
