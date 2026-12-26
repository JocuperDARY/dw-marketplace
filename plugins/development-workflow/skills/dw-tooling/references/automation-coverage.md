# DW 自动化覆盖与执行边界

本页说明当前脚本实际负责什么，以及哪些判断仍由执行者负责。范围包括全部 16 个 Skill、8 份规则、hooks 与 Skill scripts 下的 35 个生产源码，以及测试入口。逐文件归属、约束类型与测试登记见 [机器可读清单](automation-coverage.json)。清单登记完整不等于行为覆盖完整，也不代表测试已经执行。

## 按职责查看

| 职责入口 | 可自动检查或执行的部分 | 需要判断或另行接通的部分 |
|---|---|---|
| development-workflow | 初始化会话、建议技能、在压缩后记录重读情况，支持规则迁移与回退 | 授权范围、风险和宿主实际加载情况 |
| dw-interaction | 复用显式入口、窄范围意图路由和 Skill 结构检查 | 用户当前决定、纠正的含义、是否应追问及经验能否泛化；不以关键词或消息数量自动授权、验收 |
| dw-diagnosis | 复用日志、测试结果和有界工具盘点 | 问题定义、因果解释、会话证据是否充分 |
| dw-planning | 分层 TODO 与计划管理 CLI（`todo-plan`）；协作契约可检查依赖、写域、预算字段和状态 | 方案取舍、问题依赖的含义、何时足以执行 |
| dw-implementation | 注册测试检查具体行为；必要时调用已有资源后端 | 不强制所有文字修改 TDD，不以测试数量代替正确性 |
| dw-debugging | 回归样例、失败循环记录及有界等待能力 | 根因与相关性区别；不按固定失败次数断言架构错误 |
| dw-verification | 测试运行器记录 pass/fail/skip/not-run；Windows 测试命令经私有 Job 回收；证据工具检查结构与关联 | 结果能否支持声明、其他平台的回收证据、真实宿主验收 |
| dw-wrapup | 可检查五问状态数量与指定限定语 | 状态是否有证据支持，提交、合并和清理是否获准 |
| dw-handoff | 核对 `SHA256SUMS`、快照覆盖范围和交接正文 | 恢复材料是否足够、内容是否准确 |
| dw-writing | 交付检查报告公式标记、占位符、敏感信息、计费单位、用语和百分点问题 | 语义、证据强度与表达质量仍需复核 |
| dw-optimization | 已有基准与资源观测可提供测量 | 样本代表性、等价性与收益判断 |
| dw-collaboration | 契约、资源跟踪、队列决策与命令派发、失败循环、Windows manager adapter、显式 POSIX 进程组后端 | 普通宿主协作不强制完整协议；临时目录、重连接及其他宿主适配仍需实现；POSIX 原生验证单列 |
| dw-tooling | 安装预览、技能差异检查、显式同步与归档。检查元数据、路由目标、源码和测试登记、打包声明、LF 字节与入口行数、Markdown 围栏闭合、运行时草稿和 Markdown 夹具，并核对本页计数与 16 个技能的职责表 | 已登记不等于已加载、可调用或验证通过 |
| dw-reference | 结构检查可验证相对引用 | 内容归属和是否过时；参考页不成为新的审批层 |
| check-updates | 版本/配置读取、报告、Windows 有界命令执行、显式 POSIX 进程组执行 | 不安装升级；未选择 POSIX 后端时外部命令保持 HOLD，原生验证待办 |
| dw-file-governance | 路径边界与保留设备名检查、双层临时区租约（含可选 `--slot-path` 槽位绑定）与重解析点安全回收、物理去重审计、6 门控无损脱水（含 `--leases-dir` 槽位级租约与自/祖先 PID 隔离、fail-closed 租约/全命令行进程枚举与非修改打开句柄探测）、双格式包校验、不可变冷归档封存与核验 | 显式调用 Python CLI 才生效；打开句柄探测受 Windows 共享锁或 Linux 可读 `/proc/<pid>/fd` 权限边界约束，不自动拦截宿主命令；是否可复算、外部白名单前缀及授权范围由执行者与用户决定 |

两份清单各注册 5 个事件，共用 3 个脚本。`SessionStart` 提示技能差异，`UserPromptSubmit` 或 `PreInvocation` 建议技能。`PreToolUse` 检查交付文档和计划，首次命中用语提醒时要求复查。`PostToolUse` 记录技能读取和交接写入。`Stop` 核查答复与本次涉及的交接材料，错误最多要求修改两次，仅有提醒时最多一次。缺少可读答复时仍核查待验的交接材料。未接入这些事件的操作需另行检查。

## 任务分配、子进程与回收

这三件事已有不同层次的实现，不应合称“所有任务自动托管”：

1. **任务与资源数据。** 契约校验器检查已声明身份、写域、预算和能力。TaskResourceTracker 跟踪 scope、绑定与释放证据；只知道调用者提交且可信观察者认可的资源，不会自行发现所有 OS 进程。
2. **队列决策与命令派发。** ResourceAwareQueue 按依赖、容量和授权回调返回 START_WORK 等决定，维护 draining 和 release 状态；一次调度使用同一份隔离观测快照。ResourceCommandDispatcher 将正式 prepared 资源声明与实际命令启动连接，逐项处理批次失败和取消，取得对应关闭结果后才归还容量。队列中的 running 表示容量已分配，真实启动由 dispatcher 阶段及宿主回执确认；未调用 dispatcher 的队列决定不代表执行。
3. **管理器。** TaskResourceManager 将启动、观察、停止、清理交给注入的 adapter，并保留未完成状态。Windows 命令 adapter 已将这些调用接到 native supervisor，并绑定实际身份与释放证据。正式未派发记录或可信的未获取资源回执可走 no-start 释放；没有这些证明的缺失身份仍保留 HOLD。管理器本身不限制任意第三方 adapter；不能把本后端的原生截止时间泛化给任意 adapter。
4. **Windows 进程入口。** DwProcessSupervisor 的 managed 模式以私有控制管道提供启动身份、观察、停止与释放；原生截止时间、输出总额和 Job 限定其副作用。更新检查另有 bounded-command-windows.ps1。各入口只拥有自己新建的进程树，没有自动接入所有宿主会话，也不按进程名扫描并清理系统。
5. **测试入口。** Windows 通用 test-runner 使用同一 managed 后端，每个测试及其普通后代属于同一 Job。正常根进程退出后也回收残留后代；执行异常停止后续派发。有效原生终态与关闭证据支持已回收，缺失时保留 UNKNOWN。非 Windows 可显式选择带 Python controller/guardian 的进程组后端，单独报告同组回收和逃逸后代未验证；portable-direct 路径仍保留 UNVERIFIED。marker/PID 扫描只用于观察，不能承担生产清理。

普通协作优先使用宿主已有的任务、消息、等待和回收工具；确需跨中断恢复、持久资源或硬资源限制时再接入完整协议。平台没有可靠观察或清理能力时，降低拓扑或保留 HOLD/UNKNOWN，而非伪造完成回执。详见 [普通协作](../../dw-collaboration/references/ordinary-collaboration.md)、[运行时适配](../../dw-collaboration/references/runtime-adapters.md) 和 [资源控制](../../dw-collaboration/references/resource-control.md)。

## 确定性检查如何进入维护

在插件根目录运行 `node skills/dw-tooling/scripts/check-skill-structure.js --json` 或 `npm run check:skills`。检查器验证元数据、引用、脚本打包声明、路由目标和测试入口，并将发现的生产源码与机器清单逐一对照。新增脚本、C# 源码或平台适配器时，补充 owner、约束类型、已注册测试及能力限制；遗漏、重复、悬空条目和无效路径均报错。

这里的 owner 是内容维护归属，不能授权该 Skill 操作机器上的任意资源。enforcement 描述实现方式：

- advisory：提供上下文或建议，不阻止调用方后续动作。
- validation：拒绝不符合数据/结构契约的输入，不执行被描述的任务。
- opt-in-runtime：调用这个入口后才执行其有限副作用；绕过入口的工作不受其约束。

测试路径存在且已登记，只证明维护入口可定位。运行结果、实际 npm 归档、平台行为及宿主激活需要各自的证据。真实 Claude Code/Codex 安装、用户配置、原生 Linux 与 Grok Build 的暂缓不会由静态检查解除。

## 工作目录与安装冒烟

结构检查从脚本所在目录定位插件、资源和测试清单。在无关工作目录用脚本绝对路径运行 `--json`，核对返回的技能、源码和测试文件。工具目录与目标仓库分别解析。操作项目文件前核实目标根目录、分支和子模块边界，目标不明确时暂停写入。

各受支持宿主客户端分别在隔离目录预览安装，记录版本、目标路径与已有配置原值，包括原本缺失的项。获准安装后核对清单、技能发现、加载及最小调用，再验证卸载或恢复后原值一致。登录、授权和交互确认等人工独占步骤交由用户完成。逐项记录结果，未执行的步骤标 `UNVERIFIED`。静态检查、安装预览和模拟测试均不能证明真实宿主已激活。

## 后续自动化的准入

先指出要保护的对象、真正发生副作用的入口、失败时怎样停止/回收，以及能区分正确行为的反例；优先复用已有实现。只有输出可判定、入口可接通且失败语义清楚时才加硬约束。对设计价值、授权语义、因果和写作质量，保留有针对性的审查，不增加固定审批次数、团队人数、全量哈希或重复检查。

本版交付边界见 [Windows 命令 adapter](../../dw-collaboration/references/windows-command-adapter.md)、[命令队列](../../dw-collaboration/references/resource-command-dispatcher.md)、[POSIX 进程组后端](../../dw-collaboration/references/posix-command-backend.md) 与 [工作区文件治理](../../dw-file-governance/SKILL.md)。仍待独立实现或验收：受管资源层的子租约配额/重连接适配、POSIX 原生行为、真实宿主接线。不能把当前命令或治理脚本适配扩大为对所有资源、任意 adapter 或全部宿主的自动接管保证。
