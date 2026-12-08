---
name: dw-tooling
description: Use when 需要发现、选择或组合当前可用工具，盘点配置中的能力，维护技能入口、规则选择与迁移，检查技能和脚本结构，或设计和维护只读监控台时 (runtime capability discovery, skill/hook structure gates, and read-only dashboard design).
---

# 工具普查与编排（Capability Discovery, Structure Gates & Read-Only Dashboard）

> 本 skill 是 [development-workflow](../development-workflow/SKILL.md) **L4 工作区与环境治理** 子模块，覆盖三项互不混淆的职责：
> 1. **运行时能力发现与路由（Runtime Capability Discovery）**：按当前声明挑选最小充分工具集（铁律 A4）。
> 2. **插件结构与自动化覆盖校验（Plugin Structure & Coverage Gates）**：维护 `check-skill-structure.js`、`automation-coverage.md` 与规则迁移辅助脚本。
> 3. **只读观测与监控台规范（Read-Only Monitoring Dashboard）**：维护 [readonly-dashboard.md](references/readonly-dashboard.md)；多 Agent 分派与受管资源生命周期仍由 [dw-collaboration](../dw-collaboration/SKILL.md) 维护。

---

## 为什么需要发现

- 工具和名称会随运行时变化，静态目录很快失真。
- 专用能力可能提高正确性，但无关调用会增加成本、权限面和上下文噪声。
- 并行任务、后台服务和测试 worker 会引入进程与资源所有权，必须从启动时管理。

## 复杂协作路由

当任务需要子 agent 分派、互动消息、资源账本、生命周期恢复或多智能体证据时，先完成本页的能力发现，再读取 [dw-collaboration](../dw-collaboration/SKILL.md)。该 Skill 是协作协议的唯一规范入口；本页只负责 discovery/router，不复制其计划、状态机、授权或清理契约。先从当前工具声明选择可用能力，再由首次有用调用确认运行情况；关键能力确有疑问时才增加专门检查。普通分派使用宿主工具，需要持久资源恢复时才启用完整资源管理协议。

---

## 普查流程

```
□ 步骤 1：读取当前运行时已经声明的 Skills、MCP、agent 和本地工具
□ 步骤 2：只围绕当前步骤识别能力缺口，不做无目的全量调用
□ 步骤 3：选择能降低关键不确定性的最小充分工具集
□ 步骤 4：明确权限、输入数据、串并行依赖、超时和清理责任
□ 步骤 5：工具不可用时使用仓库原生回退路径，并记录验证限制
```

---

## 能力分层框架

按任务缺口将可用工具归为六层（规划/设计、实现、并行/多智能体、验证/质量、记忆/上下文、文档），详细能力对照表见 [能力分层框架](references/capability-taxonomy.md)。

---

## 编排模板

### 轻量改动（局部、可逆、无外部副作用）

```
明确目标 → 修改 → 对应检查与 diff 复核
```

### 标准改动（行为变更或多个关联文件）

```
规划设计 → 计划生成 → 实现 → 审查 → 完成前验证
                       └─ TDD（若新增逻辑）
```

### 高风险改动

写清目标、具体风险、回退方式和验证条件。优先解决能改变结论的问题；额外审查者承担独立且明确的检查内容。

### 编排原则

1. 有依赖的步骤按顺序执行。
2. 独立工作只有在允许委派、写入互不影响且确有收益时才并行。
3. 一次有意义的修改完成后，集中检查；发现问题后复核受影响部分。
4. 现有证据仍适用时直接复用，重复执行应当能解决具体疑点。

### 子进程、共享环境与无头工具纪律

- **子进程与后台资源**：选择工具时确认返回的宿主会话、进程句柄或 PID、超时和清理责任。普通前台命令使用宿主的完成结果；普通工作区路径边界、轻量临时目录租约、无损脱水与冷归档由 [dw-file-governance](../dw-file-governance/SKILL.md) 维护；自建后台进程与受管子租约按 [资源生命周期](../dw-collaboration/references/resource-lifecycle.md) 回收，只停止确认属于本任务的资源并核实退出。
- **跨环境能力检查与共享本地环境零隐式改动**：遇到环境校验失败时先甄别是否源自写死单机路径/精确版本号或全环境无关包扫描的过期脚本，升级为跨环境能力检查与项目级依赖审计（如项目级 `pip-audit`）；未经用户显式许可，严禁升级、重装或修改用户多项目共用的本地虚拟环境（如共享 conda 环境）。
- **官方 CLI/API 联网核验与明文执行优先**：架构选型期评估外部平台接入能力时，先联网核查当前官方文档与发布说明，严禁凭过期记忆断言缺少官方 CLI 或远程 API（绝不用于绕过人机验证拦阻）；一旦官方支持明文文件上传与直接命令执行，优先采用明文脚本与直接日志，弃用难以审计的 `base64` 单行包装。
- **无头认证与桌面工具全脚本禁弹窗**：自动化接入云服务优先采用官方非交互式短期受限令牌（如限定单存储桶的 STS 临时安全令牌），避免反复弹出本机浏览器 OAuth 认证窗口；以批处理模式调用带图形界面的桌面或求解工具时，将官方无头模式、错误弹窗抑制及按作业隔离的配置/数据/偏好/临时目录参数统一写入**全部**封装脚本，避免漏改单个脚本导致无人值守批处理因模态弹窗而无响应。

## 自带辅助脚本

以下路径相对于插件根目录。它们按需运行；自动注册的入口仍只有 SessionStart 和 UserPromptSubmit。

| 入口 | 用途与影响 |
|---|---|
| `hooks/tool-inventory.js --json` | 只读盘点 Claude 配置中的 Skill/MCP 名称及来源；项目配置限当前项目。结果标为 configured，不代表当前会话可调用。显式 `--write-cache` 才写缓存。 |
| `hooks/session-rules.js` | SessionStart 使用的规则选择库；活跃目录存在时优先，空目录也保留为空。链接目录不跟随，超过预算的完整规则列为 deferred。 |
| `hooks/rules-migrate.js --dry-run` | 预览全局规则迁移；`--apply` 按已有明确授权执行并保留恢复档案。检查路径组件链接，不能代替操作系统的原子防竞态能力。 |
| `skills/dw-tooling/scripts/check-skill-structure.js --json` | 只读检查元数据、导航与本地链接、路由目标、发布清单和全部测试入口；发现不一致时返回非零退出码。也可运行 `npm run check:skills`。 |
| `skills/dw-planning/scripts/todo-plan.js` | 可选的跨宿主分层 TODO 与计划管理 CLI（支持 `init`/`status`/`check-complete`/`render` 与加锁原子事务，详见 [分层 TODO 与计划管理器](../dw-planning/references/todo-plan-manager.md)）。仅维护所声明的任务状态与本地派生视图，不替代外部运行验证、代码审查或宿主钩子。 |
| `skills/dw-file-governance/scripts/workspace_governance.py` | 可选的跨项目工作区文件治理 Python 3.9+ 标准库 CLI（支持 `check-path`/`alloc-temp`/`reclaim-temp`/`audit`/`dehydrate`/`verify-bundles`/`archive-index`，详见 [dw-file-governance](../dw-file-governance/SKILL.md)）。仅显式调用生效，不自动拦截宿主命令或替代受管进程监督。 |
| [check-updates](../check-updates/SKILL.md) | 检查工具版本与可用更新，沿用该 Skill 的网络、报告和子进程管理说明；不会升级工具。 |

结构检查适合维护本插件。它检查确定性引用和清单，不评价文字质量、不增加审批步骤，也不证明真实宿主发现或加载。实际 npm 归档由包测试另行检查。Skill 路由是提示；总纲和快速参考主要通过显式调用使用，其他技能仅在高置信意图下提示。

## 只读监控台与观测工具

设计、修改或审查只读监控台时，读取 [只读监控台规范](references/readonly-dashboard.md)。它维护数据来源、刷新与未知状态、只读接口、服务所有权和部署影响；验证方法由 [dw-verification](../dw-verification/SKILL.md#观测与协作工具的验证) 维护。需要向人说明进展时使用 [dw-writing](../dw-writing/SKILL.md#让进度和决定可追溯)。

先复用现有状态源、页面和宿主能力。只有明确需要持续观测时才建设监控服务；普通任务不必附带仪表盘。任务决策、消息和资源管理仍由其原有工具负责，监控台只呈现观测。

新增脚本应解决可确定、反复出现且人工容易遗漏的机械硬规则，例如路径边界、租约回收、哈希回读、引用漏入发布包、单位换算、隐私清零或资源身份校验。凡带写入或删除能力的治理脚本，必须默认启用 `--dry-run`（显式传入 `--execute` 才改盘）、在副作用发生前自动触发、配套覆盖各类违规拦截的负向失败单元测试，并登记到 [automation-coverage.json](references/automation-coverage.json)。需要结合语境判断用户意图、文字风格或风险取舍的内容保留为文本指引，避免用词表硬门禁、统一字段、固定轮次或新的审批文件替代判断。

维护 Skill 时，按缺陷选择验证方式：结构遗漏用解析/链接检查，输出形状用正向示例，条件误用用正例与反例，压力下的行为偏差用获准的有界场景演练。自动计数命中后仍核对上下文，区分真实行为、引文和示例；不把措辞命中当成遵循规则。方法来源与取舍见 [技能验证与自动化边界](../dw-reference/references/method-integration.md#技能验证与自动化边界)。

---

## 运行时能力路由

静态工具名只可作为示例，不作为安装事实。每次从当前运行时声明的能力中选择：

| 需要 | 首选能力 | 回退 |
|------|----------|------|
| 理解代码和调用链 | 仓库已索引时使用 CodeGraph | `rg` 定位 + 精确文件读取 |
| 查第三方 API | 与当前版本匹配的官方文档/文档工具 | 项目锁文件、类型定义、依赖源码 |
| 独立子任务并行 | 当前运行时的子代理能力 | 本地串行执行 |
| 代码或安全审查 | 可用的专项审查能力 | 按仓库检查清单人工审查 diff |
| 持久化知识 | 仓库已有文档；获授权且可用时用知识库 | 在最终报告中保留可复用结论 |
| 外部平台操作 | 对应平台的结构化 API/MCP | 先报告需人工执行的动作 |

外部写入、消息、PR、部署和配置变更遵循用户授权边界。工具不可用不是阻塞，除非它是完成任务所必需且没有安全回退路径。

---

## 工具使用反模式

| 反模式 | 正确做法 |
|--------|---------|
| 未检查索引就调用 CodeGraph | 仅当 `.codegraph/` 存在时使用，否则直接回退 `rg`/文件读取 |
| 为展示工具使用而调用无关能力 | 选择能降低当前关键不确定性的最小工具集 |
| 凭记忆写版本相关 API | 查当前版本的官方文档、锁文件或类型定义 |
| 把敏感数据发送给未授权外部工具 | 调用前检查参数、数据分类和授权范围 |
| 启动后台进程但不记录所有权 | 启动即记录 PID/端口，并在所有退出路径回收 |
| 并行处理有共享写入的任务 | 先划分所有权或改为串行，避免互相覆盖 |
| 重要结论只留在临时上下文 | 更新仓库已有文档；外部知识库仅在可用且获授权时使用 |

---

## 相关子Skill

- [development-workflow](../development-workflow/SKILL.md) — 返回总纲（铁律 A4 完整内容）
- [check-updates](../check-updates/SKILL.md) — 检查 Claude/Codex/MCP/CodeGraph/OpenSpec 更新状态
- [dw-collaboration](../dw-collaboration/SKILL.md) — 复杂协作、能力探针、状态/资源账本与证据闭环
- [dw-file-governance](../dw-file-governance/SKILL.md) — 工作区目录边界、轻量临时区租约、无损脱水与冷归档工具
- [dw-implementation](../dw-implementation/SKILL.md) — 实现阶段工具选配
- [dw-reference](../dw-reference/SKILL.md) — 场景化快速参考
