---
name: dw-debugging
description: "Use when 程序行为异常、测试失败、管道未激活、信号或中间状态不符合预期，且需要定位可复现根因、避免直接试错修复 (reproducible bug localization, minimal isolation, intermediate signal tracing, and closed-loop pipeline debugging)."
---

# 诊断与调试方法论（Signal & Pipeline Debugging）
> **定位（L2）**：用最小复现和中间信号定位出错环节。
> **Scope**: Isolate failures through minimal reproducers and intermediate signals.

## 按假设选择观测方法

按 [总纲](../development-workflow/SKILL.md) 核对可用工具，先查最能区分假设的节点。分开记录诊断结果和最终验收结论，原因分类与排序见 [dw-diagnosis](../dw-diagnosis/SKILL.md)。

| 问题 | 看什么证据 |
|---|---|
| 性能或资源瓶颈 | 在代表性负载下查热点、耗时和资源等待，见 [性能分析流程](../dw-optimization/SKILL.md#性能分析流程) |
| 数值或业务偏差 | 同输入比结果，查领域不变量，做单变量对照或消融，见 [dw-verification](../dw-verification/SKILL.md) |
| 管道未激活或信号异常 | 查入口、输入、状态转换和下游读取 |
| 场景间表现不一 | 按预定行为比对受影响的代表性场景、边界和错误路径 |

## 隔离实验与证据记录

- 先做最小复现（Minimal Reproducer），只留必要依赖。需要时绕过框架直接调底层 API，规模以能复现且易审查为准。
- 每次尽量只改变一个变量，保持其他输入、配置和环境可比。单独记录无法控制的差异。
- 先观察，再提出假设并验证。证据分不清原因时，记为「未确定」，再选最有价值的观测点。
- 遇极端误差或离群样本，按样本索引和输入边界回放。检查矩阵条件数或其他数值病态指标，追到可复现的根因。
- 逐项关联复现条件、关键输出、候选解释、改动和回归结果，见 [调试的因果链](../dw-reference/references/method-integration.md#调试的因果链)。

### 多模块迭代

- 调试前为每个模块预登记单变量对照，写清直接基线、配对统计检验、按算力折算的收益和最终定性规则。
- 汇总时按正向（有效）、中性（效果不明）、负向（表现变差）分三栏。修复格式或死循环后恢复正常，不能算作能力上限提升。
- 离线回放估计与在线实测分开报告。关键尝试按需记录假设、改动和判决，见 [实验登记表](references/signal-and-lifecycle-walkthrough.md#三单变量实验登记表格式示例)。

## 中间态信号检查（Intermediate Signal Tracing）

最终指标可能滞后。看到零值时，先区分未执行（`enabled=0`）、未赋值或诊断遗漏、传参错误和激活后契约允许的零值。

1. 查入口日志或计数，确认管道实际被调用。
2. 核对输入内容与范围，别只看形状和类型。
3. 对照中间量的范围、分布和趋势。
4. 核实输出写回正确，下游读取了预期字段。
5. 再看最终指标是否变化，参照 [信号演进与逐级闭环案例](references/signal-and-lifecycle-walkthrough.md)。

## 反向验证法（Reverse Verification）

- 先确定关键信号，选可解释的物理量或比率。每条返回路径都要按时序记录，包括提前返回和异常分支。
- 定义正常范围，实际运行后对照信号。发现异常就追到具体层级，不能只靠读代码判定正确。

## 闭环验证与全生命周期证据排查

- 先定义预期，在关键状态转换和边界设置捕获点，运行后核对信号。避免逐层无差别打印。
- 沿数据流查输入类型 → 提取量 → 合并或变换后的匹配率 → 过滤率 → 核心算法输出 → 下游可见性。
- 信号符合预期就继续查下游。偏离时选最能区分原因的边界，在授权范围内修复并重跑，偏差未解释前不通过验收。
- 长期审计信号纳入正式遥测。一次性诊断只在复现期间保留。
- 不因一次异常否定方案，参照 [输出全零排查案例](references/signal-and-lifecycle-walkthrough.md#二逐级闭环排查案例输出全零案例)。

## 常见实现错误与管道未激活检查

没有更强证据指向方案前提错误时，先查近期实现与集成改动。

| 疑点 | 如何确认 |
|---|---|
| 默认值覆盖、键名不符 | 逐层打印实收参数 |
| 越界或长度改变后索引失效 | 查边界保护条件，测临界值 |
| `and` / `or` 混用、分支漏取反 | 做分支覆盖测试 |
| 维度不符、精度隐式转换 | 打印 `.shape` 和 `.dtype` |
| 累积状态未清零 | 核对重置点和状态生命周期 |
| 功能运行却缺诊断量 | 查诊断字段的每个写入点 |
| 路径拼接或配置键拼错 | 运行前打印配置解析结果 |

怀疑代码未执行时，依次查入口条件与开关 → 调用点是否存在 → 参数逐层传递 → 返回值是否被使用 → 诊断是否完整写入。查完再评价方案效果。

## 安全回退

- 回退前检查工作树与暂存区。禁止自动执行 `git reset --hard`，也不能未经核对就用 `checkout --` 覆盖用户改动。
- 优先用 `git revert`，在已有授权内复测回归。按 [总纲 B6](../development-workflow/SKILL.md#重要修改的记录与恢复) 和 [三类产物生命周期](../dw-wrapup/SKILL.md#版本保留与三类产物生命周期) 保留并恢复版本。

## 相关技能

- [dw-diagnosis](../dw-diagnosis/SKILL.md) 诊断会话和根因。
- [dw-verification](../dw-verification/SKILL.md) 执行三 C 验证。
- [dw-optimization](../dw-optimization/SKILL.md) 分析性能问题。
- [development-workflow](../development-workflow/SKILL.md) 返回总纲。
