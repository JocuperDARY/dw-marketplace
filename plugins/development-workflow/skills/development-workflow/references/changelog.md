# Methodology Changelog / 方法论历史版本记录

> 返回总纲：[development-workflow](../SKILL.md)。当前执行规则以总纲正文为准；历史条目仅记录当时设计演进。

| 版本 | 日期 | 变更说明 |
|------|------|---------|
| 1.0 | 2026-06-03 | 初始版本 |
| 1.1 | 2026-06-05 | [新增] 工具普查与编排 |
| 1.2 | 2026-06-05 | [新增] 铁律 3 + 闭环反馈回路 + 全生命周期排查 |
| 1.3 | 2026-06-05 | [合并] 优化决策树、功能等价验证 L1-L3 |
| 1.4 | 2026-06-07 | [新增] 归因优先级 + 铁律4；[融入] OPTIMIZATION_GUIDE |
| 2.0 | 2026-06-12 | **[重大合并]** 融合 `AI 辅助软件开发方法论`：<br>- 铁律体系重构：工具使用铁律 A1-A4（原铁律 1-4）+ 流程铁律 B1-B5（新增）<br>- 扩展为 7 阶段：新增诊断（阶段 1）、数据完整性防护（阶段 4）、分层测试闸门（阶段 5）<br>- 新增：阶段门控模型、偏差严重度分级 P0-P3、实测驱动调试、测试阈值校准<br>- 新增：哨兵值策略、元数据落盘、自检哨兵<br>- 新增：附录 A（合成测试数据设计原则）、附录 B（GPU 计算开发专项注意事项）<br>- 新增：工具速查目录（MCP/Skills/Agents 完整目录 + 场景速查）<br>- 保留：所有原有内容（优化核心原则×5、决策树×9、能力分层框架×6层、编排模板×3、编排铁律×4、信号诊断、闭环验证、生命周期排查等）<br>- 反模式清单重组织为按阶段分类 + 新增方法论反模式<br>- 检查清单扩充（新增诊断检查清单） |
| 2.1 | 2026-06-12 | **[合并]** 完整吸收 `OPTIMIZATION_GUIDE`：<br>- 新增：优化方法详解（算法/库/JIT/IO/并发并行/GPU 六类，含代码示例和检查清单）<br>- 新增：JIT 性能对比参考表（Python原生/Numpy/Numba/C DLL）<br>- 新增：性能分析流程（cProfile Hot Path 识别 + Benchmark 方法论）<br>- 新增：附录 C（库选型性能参考：Polars/Pandas/Dask、XGBoost/LightGBM/sklearn、OpenCV/Pillow/imageio、orjson/ujson/json、tqdm/rich、pathlib/os.path）<br>- 新增：优化文档命名规范（OPT_{date}_{desc}.md） |
| 3.0 | 2026-06-15 | **[架构重构]** 拆分为 1 总纲 + 9 子模块。完整继承 v2.1 全部内容 |
| 3.1 | 2026-06-26 | **[新增]** `check-updates` 子模块：覆盖 Claude/Codex/MCP/CodeGraph/OpenSpec 环境更新与健康检查 |
| 3.2 | 2026-07-15 | **[优化]** 跨运行时编辑规范、风险分级计划与验证、条件化工具发现、证据驱动阈值 |
| 3.3 | 2026-09-11 | **[新增]** `dw-handoff` 子模块：任务全程重新审视、参考内容盘点、TODO 对账与接手文档产出 |
| 3.4 | 2026-09-11 | **[新增]** 铁律 B6《重要文件增删治理》：重要文件增删完整留痕（含被删内容原文与耐久落点）、旧版本保留、关键文件子 agent 审议 / 用户新对话审核 / 多轮异向自审的审批流程 |
| 3.5 | 2026-09-17 | [集成候选] 同时保留 dw-handoff/B6 治理与 dw-collaboration 能力优先资源协议；候选未表示已发布或已装载 |
| 3.6 | 2026-09-22 | [集成候选] 纳入 W 已有的对外表达与正向状态说明；保留 B6、handoff 和 collaboration；源码候选与实际装载分别验收 |
| 3.7 | 2026-09-27 | [新增] 面向用户的中文说明规则：先写状态、证据、缺口和下一步；减少否定句及普通说明中的抽象词；保留正式状态和安全语义 |
| 3.8 | 2026-10-06 | [新增] master 合并后的版本迭代规则：补丁、功能和不兼容变更分别递增 PATCH、MINOR、MAJOR；受影响插件的发布面、测试断言和变更记录保持同版本 |
| 3.9 | 2026-10-16 | [简化] 复用已有授权、Git 历史和相关测试；按具体风险选择审查；支持持久交接与归档恢复 |
| 3.10 | 2026-10-16 | [拆分] 既有文字表述、中文说明和任务命名规范集中到 dw-writing；总纲与参考规则保留引用 |
| 3.11 | 2026-10-16 | [整理] 统一证据驱动诊断与适用性判定，收敛参考页和资源协议重复内容；通用工作流与仓库发布策略分别维护 |
| 3.12 | 2026-11-10 | [整合] 团队职责与能力适配归入协作，进度与决定归入表述，只读监控台归入工具；总纲统一已有授权、资源等待与证据复用，不引入固定团队、重复审批或普遍哈希要求 |
| 3.13 | 2026-11-17 | [整合] 有边界的方案追问、反例测试与技术审查方法；区分规则、校验库、执行入口及真实宿主验证，维护全部生产源码的约束与测试登记 |
| 3.14 | 2026-11-25 | **[新增]** `dw-file-governance` 子模块：统一工作区路径边界、八类目录分类、轻量双层临时区租约、六门控无损脱水与不可变冷归档，并与 `dw-wrapup`、`dw-collaboration` 明确职责分层 |
| 3.15 | 2026-11-26 | **[架构优化]** 将总纲子技能导航重组为四层架构（L0–L4）与四组相邻边界速辨；确立按模型擅长领域分工的中英双语策略（正式状态机/进程协议/Schema 保持英文锚点，方法论/沟通/写作采用中文加英文术语锚点）；将跨阶段 `method-integration.md` 迁入 `dw-reference`，并按渐进式披露精简 `dw-planning`、`dw-optimization`、`dw-debugging` 入口页 |
| 3.16 | 2026-12-08 | **[全链路安全、实证与表达加固（Waves A–D）]** ① **人机交互与协作调度（Wave A）**：确立四级执行优先级、崩溃/断连四态恢复与凭证隔离、全局反爬 `BLOCKED` 传播、故障闭环并发准入公式（`K=0` fail-closed，区分宿主机提交余量与单 worker 增量）、GPU 算力利用率采样窗口对齐与非线程安全 C/C++/FFI 进程隔离；② **规划、诊断、验证与优化严谨度（Wave B）**：新增 `dw-planning/references/closure-and-constraint-gates.md` 与 `dw-verification/references/experimental-and-fidelity-audit.md`，补齐单变量消融预注册与匹配预算反混淆、主模型升级源码回溯审计、预沙箱 AST 静态门禁、官方 CLI/SDK 503 三层诊断与收尾证伪出口 `CLOSURE_BLOCKED_BY_DEFECT`；③ **技术写作、学术论文、图表几何与离线网页（Wave C）**：在 `dw-writing` 新增 `academic-and-scientific-papers.md`、`diagram-and-chart-geometry.md` 与加固版 `interactive-html.md`（严格离线 CSP、JSON 防逃逸、`href` 白名单、两级反黑话与三栏消融汇报）；④ **核心安全规则与槽位级租约脱水（Wave D + 纵深加固）**：在总纲与常驻规则补齐人机验证/PoW 无条件 `BLOCKED` 停步、官方凭据与临时令牌清理、净/脏工作树破坏性 Git 禁令、B6 不可恢复备份迁至 `artifacts/archive/backups/<backup_run_id>/` 及全格式 `PII=0`；升级 `workspace_governance.py`（`alloc-temp --slot-path`、`dehydrate --leases-dir` 自/祖先 PID 隔离、fail-closed 租约/全命令行进程/打开句柄检测与硬链接 `reclaimed_bytes` 去重）、升级 `check-skill-structure.js` 校验 GFM `#anchor`，并扩充 `file-governance.test.js`、`skill-structure.test.js` 与 `hooks.test.js` 全格式脱敏及厂商中立回归测试 |
| 3.17 | 2026-12-09 | **[I/O 并发实证防线与双层协同边界]** ① **VFS 正交选型、拦截盲区与租约绑定防溢出**：在 `dw-optimization`、`dw-verification` 与 `dw-file-governance` 区分透明猴子补丁单测替身（`pyfakefs`）与显式内存目录树/零拷贝缓冲区（`morefs.DictFS`、`fsspec`、`PyArrow Buffer`、`io.BytesIO.getbuffer()`），要求未知大小流使用 `SpooledTemporaryFile(max_size=..., dir=<leased_dir>)` 绑定 `alloc-temp` 租约目录，并在验证门禁中明确 C/C++/Rust 扩展、嵌入式 `sqlite3`、外部子进程、重解析点与字节范围锁须保留真实文件系统测试；② **Windows `spawn` 三项反模式与无 GIL/零拷贝分流**：拦截循环内 `Process.start()` 后同步 `Pipe.recv()`/`Process.join()`、多进程主脚本顶层无条件重型导入与大数组默认 `pickle` 传参，优先采用同进程释放 GIL 原生多线程（如 `Numba @njit(nogil=True, parallel=True, cache=True)`），确需跨进程时改用 `multiprocessing.shared_memory.SharedMemory` 并遵循父子句柄有序关闭与释放；③ **有状态并发池与嵌入式内存分析库生命周期复用**：明确 `spawn` 平台常驻池（`keep_alive=True` / `loky`）、常驻 `:memory:` 连接复用与 `asyncio.TaskGroup` 结构化异步并发门禁；④ **同树实时编排 vs 跨独立顶层会话异步交接双层架构与超时校准**：在总纲（新增第 5 组相邻 Skill 边界速辨）、`dw-collaboration`（及 `ordinary-collaboration.md`）与 `dw-handoff` 确立双层协作边界（严禁假设独立顶层会话间存在直接实时写注入、共享文件锁或隐式授权通道），在 `hooks.test.js` 将嵌套打包自测超时余量由 `600000 ms` 校准为 `840000 ms` 并扩展契约与脱敏回归守卫 |

### 3.18

2026-12-17

- 插件候选版 5.16.0 补齐 Antigravity 和 Codex 清单，保留 Claude Code 注册。会话与路由 hook 按宿主输出，Antigravity 每轮首次调用提示技能，规则分常驻、按需和手动加载。
- 新增 Antigravity 安装预览、工作区登记和可选的散装技能归档。能力盘点与健康检查区分磁盘发现和实际可用性，结构检查覆盖三份清单、规则大小和 hook 注册。

- 按请求顺序识别三 C 验证、代码审查和验收检查。区分前置条件、已完成的工作、引用示例、取消指令和只读限制，合并多余空白以控制路由耗时。
- 统一技能简介的单行双引号格式。结构检查覆盖 YAML 字符和类型、代码围栏、本地链接大小写及锚点，测试另用 PyYAML 核对简介。
- 能力清单保留引号和撇号，过滤控制字符，扫描与写缓存前检查链接路径。总纲与常驻规则同步重大外部影响的风险分级和破坏性 Git 操作的授权范围。
