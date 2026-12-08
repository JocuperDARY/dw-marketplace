---
name: dw-reference
description: Use when 需要快速查阅开发流程的场景裁剪、规范入口、合成测试数据原则或 GPU 开发注意事项 (quick evidence matrix, canonical spec index, synthetic test oracle principles, and GPU notes).
---

# 快速参考与附录（Quick Reference & Appendices）

> 隶属 [development-workflow](../development-workflow/SKILL.md) **L0 总控与速查索引层**。可按需查阅 [静态领域参考](references/domains.json) 与 [外部方法整合说明](references/method-integration.md)。该资料提供领域提示与规则入口，不参与 hook 的自动评分或注入；其中 `Read rules/...` 路径相对于插件根目录。

本 skill 提供场景入口与简短摘要。详细执行规则由链接指向的 Skill 维护；当前用户目标、授权和任务范围决定哪些步骤适用。

## 按场景选择最小证据

| 任务 | 最低证据 | 详细规则 |
|------|----------|----------|
| Bug 修复 | 可复现失败或复现限制、根因证据、受影响路径回归 | [诊断](../dw-diagnosis/SKILL.md)、[实现](../dw-implementation/SKILL.md) |
| 性能优化 | 代表性同口径基线、瓶颈证据、适用层级的功能等价与性能复测 | [优化](../dw-optimization/SKILL.md)、[等价验证](../dw-verification/SKILL.md) |
| 新功能 | 明确行为与验收、风险匹配的计划、适用行为/集成证据 | [规划](../dw-planning/SKILL.md)、[实现](../dw-implementation/SKILL.md) |
| 重构 | 原行为特征、受影响边界的构建与回归证据 | [验证](../dw-verification/SKILL.md) |
| 参数调优 | 预先定义目标、同口径对照与受影响场景 | [优化](../dw-optimization/SKILL.md) |
| 配置变更 | 解析/schema 检查；改变运行行为时补充相应路径证据 | [实现检查](../dw-implementation/SKILL.md#分层测试检查) |
| 文档/注释 | 适用结构、链接或示例检查与 diff 复核；简单措辞可仅做 diff 复核 | [总纲路由](../development-workflow/SKILL.md#阶段路由模型) |
| 只读审查 | 可定位发现、证据、影响与残余风险 | [验证](../dw-verification/SKILL.md) |
| 任务交接 | 当前状态、已有授权、未完成事项、恢复来源与首项动作 | [交接](../dw-handoff/SKILL.md) |
| 人机协作复盘 | 可定位的用户要求与响应、导致返工的差异、适用条件及改进后的行为 | [人机配合](../dw-interaction/SKILL.md) |
| 团队协作 | 责任范围、依赖、回传渠道与可核验结果；规模按实际需要 | [协作](../dw-collaboration/references/ordinary-collaboration.md) |
| 进度汇报 | 已知状态、结果依据、实际限制与下一步 | [表述](../dw-writing/SKILL.md#让进度和决定可追溯) |
| 复杂技术文档与交互流程图 | 阅读框架与正文对应、术语就近可懂、公式/图表几何与受影响入口的实际阅读检查 | [写作](../dw-writing/SKILL.md)、[公式与图表几何](../dw-writing/references/diagram-and-chart-geometry.md)、[交互流程说明](../dw-writing/references/interactive-html.md) |
| 学术与科研论文及建模交付 | 单论点重构、双语同步（`TBL_ERR=0`）、公开标识引文核查、四维度架构拆解与 `PII=0` | [学术与科研论文](../dw-writing/references/academic-and-scientific-papers.md)、[写作](../dw-writing/SKILL.md) |
| 实证消融、代理校验与收尾封闭 | 单变量预注册、匹配预算反混淆、物理/保真审计、模型升级回溯与收尾证伪出口 | [收尾与约束门控](../dw-planning/references/closure-and-constraint-gates.md)、[实证与保真审计](../dw-verification/references/experimental-and-fidelity-audit.md) |
| 只读监控台 | 来源与新鲜度、查询无副作用、失败与未知状态、适用的页面和数据检查 | [工具规范](../dw-tooling/references/readonly-dashboard.md)、[验证](../dw-verification/SKILL.md#观测与协作工具的验证) |
| 文件治理与无损归档 | 审计/干跑结果、6 门控脱水包或冷归档清单及 SHA-256 复核退出码 0 | [文件治理](../dw-file-governance/SKILL.md) |

风险升高时，按受影响的安全、数据、依赖、硬件、生产或恢复需求扩展检查。外部环境未运行的部分保持未运行或未验证；替代检查只支持其实际覆盖范围。

## 常用规范入口

| 需要确认 | 主维护位置 |
|----------|------------|
| 授权、重要修改恢复、工具发现与流程裁剪 | [development-workflow](../development-workflow/SKILL.md) |
| 证据收集、原因与影响分类、诊断停止条件 | [dw-diagnosis](../dw-diagnosis/SKILL.md) |
| 观测点、隔离实验、数据链路和管道未激活 | [dw-debugging](../dw-debugging/SKILL.md) |
| 计划深度、真实取舍、验收和回退 | [dw-planning](../dw-planning/SKILL.md) |
| 单变量消融预注册、架构约束与收尾封闭门控 | [closure-and-constraint-gates](../dw-planning/references/closure-and-constraint-gates.md) |
| 测试先行、合法零值/缺失状态、适用闸门 | [dw-implementation](../dw-implementation/SKILL.md) |
| 三 C、偏差严重度、容差、完成证据 | [dw-verification](../dw-verification/SKILL.md) |
| 实证保真审计、代理误差边界、回溯审计与视觉验收 | [experimental-and-fidelity-audit](../dw-verification/references/experimental-and-fidelity-audit.md) |
| 本地基准、热点、实现选型及优化反模式 | [dw-optimization](../dw-optimization/SKILL.md) |
| 必要文档、提交准备和普通任务收尾 | [dw-wrapup](../dw-wrapup/SKILL.md) |
| 工作区路径边界、轻量临时目录租约、无损脱水与冷归档 | [dw-file-governance](../dw-file-governance/SKILL.md) |
| 协作及受管后台资源与子租约的所有权、身份与恢复要求 | [resource-lifecycle](../dw-collaboration/references/resource-lifecycle.md) |
| 团队职责、依赖、消息与普通宿主能力适配 | [ordinary-collaboration](../dw-collaboration/references/ordinary-collaboration.md) |
| 只读监控台的数据、接口与服务维护 | [readonly-dashboard](../dw-tooling/references/readonly-dashboard.md) |
| 方案追问、反例测试、增量工作包与外部方法取舍 | [method-integration](references/method-integration.md) |
| 用户说明、平实中文分级治理、计量单位、脱敏与任务代号 | [dw-writing](../dw-writing/SKILL.md) |
| 学术与科研论文、双语同步、模型架构与优化目标拆解 | [academic-and-scientific-papers](../dw-writing/references/academic-and-scientific-papers.md) |
| 行间/行内数学公式编译、对称图解、分图型几何与 11 项布线校验 | [diagram-and-chart-geometry](../dw-writing/references/diagram-and-chart-geometry.md) |
| 交互式离线网页、导航状态机、零 CDN 与严格 CSP 验收 | [interactive-html](../dw-writing/references/interactive-html.md) |

## 完成前简查

- 当前结果符合已确认目标与适用计划，受影响路径有对应证据。
- 适用检查的实际结果、未验证部分和残余风险已明确。
- 敏感信息和无关用户改动受到保护，重要修改有可恢复来源。
- 后台资源只按已确认的任务所有权正常停止并确认退出；身份或结果不明时保留未知状态并按资源协议处理。
- 必要文档与待办有去处，外部操作在用户现有授权范围内。

三 C、诊断分类和严重度使用上方主文档，不另设快速参考版本。

## 附录 A：合成测试数据设计原则

1. **Oracle 可解释**：优先使用解析解、独立实现或明确领域不变量，不把被测算法自身输出当真值。
2. **变换覆盖风险**：从最简单可判定案例开始，再加入真实会触发缺陷的复杂度。
3. **输入满足前置条件**：同时覆盖有效、边界和无效输入，避免只生成算法最擅长的数据。
4. **可复现随机**：记录种子、生成器版本和关键参数。
5. **容差预先定义**：按数值尺度和业务误差预算设定，不在看到结果后放宽。

## 附录 B：GPU 计算开发专项注意事项

1. **异步边界**：仅在主机读取结果、跨流依赖或性能计时边界做必要同步，避免逐操作同步破坏并行性。
2. **缓冲区契约**：验证 shape、dtype、布局、设备和生命周期与 API 约定一致。
3. **计算方向约定**：对输入/参考方向、坐标系和符号约定做可判定对照测试。
4. **数值表示**：定点缩放、精度、溢出和舍入策略进入测试边界。
5. **领域不变量**：只在契约要求时断言非全零；同时覆盖合法全零、空输入和不适用状态。
