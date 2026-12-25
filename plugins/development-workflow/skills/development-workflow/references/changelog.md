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

### 3.19

2026-12-21

- 插件发布版 5.16.1 在 [dw-collaboration](../../dw-collaboration/SKILL.md) 与[按任务组织协作](../../dw-collaboration/references/ordinary-collaboration.md)中补齐角色级 `(model, effort, write_domain)` 三元组显式指定（只读角色记为 `read-only`，拒绝缺失、空值与 `null`，派发前核实写隔离）与重型拓扑按需激活；多席位编制改为通过按需技能或自包含启动提示词激活（支持共享看板与普通子代理双模式回退），不写入全局常驻 `AGENTS.md`。
- 确立服务端提示词缓存留存时长 `T_ttl` 与调用间隔 `Δt` 匹配规则：短 `T_ttl` 冲刺模型限用于单波次连续任务（`Δt < T_ttl`），`Δt >= T_ttl` 或 `T_ttl` 未知时不假定缓存命中，禁止承担定时停滞巡检（`monitor`）、跨分钟外部等待或大上下文跨波次等待；超期大上下文冲刺席位仅在已获授权且宿主支持保留对话历史时原地切换为长 `T_ttl` 模型并核实结果，否则改用交接材料续接或按未缓存输入计成本。
- 在执行层明确压缩快敛型与详尽稳健型分工及 `1-Strike` 同层改派机制（仅计入非预期失误，改派前先确认写入权释放并保留失败记录；满 `2-Strike` 同特征失败一律先停止重试、保留证据并上报根会话决定是否跨层升级）；补齐跨运行时双层复合席位四项载体职责（派发前整理必要背景、执行期间答复问题与同步接口、独立核实外部结果（仅在任务需要、已获授权且具备隔离条件时于确认外部写入停止后实跑构建与测试，纯只读审查记录已核实依据与未执行检查）并绑定 `cwd`/只读声明、汇报 `[done]` 前保存续接标识并显式关闭外部会话句柄且核实写权释放，同时区分活跃句柄关闭与可恢复任务记录保留）。
- 新增跨家族异构交叉验真与稀缺异构池三个阶段的配额安排（常规任务留充裕主力池，稀缺池在能力、授权与资源限制内锁定高/最高思考深度并限制并发 `K = 1` 或正交难点 `K <= 2`，集中投向方案压力测试、已获写权角色负责解决最难的核心问题或主力核心层 `1-Strike` 后提前接管、主力三 C 初审后独立跨家族盲区终审；参与实现者不得独立终审自身成果），以及按宿主能力条件化的热前缀 `fork` 分叉、沙箱已执行探针三态结果（`REPRODUCED` / `BLOCKED_BY_GUARD` / `UNVERIFIED`，与未执行受限态及紫队终裁分离）、假测试三反模式检查与点对点 `@name` / `#seq`（或原生任务标识）通信规范。
- 在 [dw-diagnosis](../../dw-diagnosis/SKILL.md) 增补提示词缓存诊断方法，明确输入总量 `N` 与缓存读取量 `R` 的接口定义核对、缺失/不适用/数据异常/有效零缓存区分、双指标（`ΣR / ΣN` 与零缓存请求比例）统计、同序列相邻间隔 `Δt` 的六个互斥区间（`[0, 30]`、`(30, 90]`、`(90, 120]`、`(120, 180]`、`(180, 300]`、`(300, +∞)`，首轮调用单列）以及前序动作与替代解释排查。

### 3.20

2026-12-22

- 插件发布版 6.1.0 在 [dw-planning](../../dw-planning/SKILL.md)、[dw-collaboration](../../dw-collaboration/SKILL.md)、[按任务组织协作](../../dw-collaboration/references/ordinary-collaboration.md) 与 [dw-interaction](../../dw-interaction/SKILL.md) 补齐反静默降级单兵与强制独立审查触发条件：规划阶段前置安排独立审查与四类兄弟路径排查清单，多智能体、对抗或跨家族审查启用后，后续波次、热修、`merge`/`tag`/`push` 与长耗时基准均不得静默退回单人自改或自审；风险分级仅调节合资格任务的审查深度，绝不豁免强制独立审查触发条件（跨 `>= 2` 模块或触及共享契约、协议、状态机、编解码、比较/阈值方向、默认预设、计费/评估定义，或执行 `merge`/`tag`/`push` 与长耗时基准前）；用户同意调整编制不等于同意跳过测试、独立复核或远端推送；缺乏合格独立复核能力或授权时受影响步骤标 `HOLD`、验证缺口记 `UNVERIFIED`，自审绝不视作 `CLEAR`；越出已分配 `write_domain` 先停手申请扩权。
- 在 [dw-diagnosis](../../dw-diagnosis/SKILL.md)、[dw-implementation](../../dw-implementation/SKILL.md) 与 [dw-debugging](../../dw-debugging/SKILL.md) 补齐反空心假测试与四类兄弟路径横扫：诊断定位根因与修复共享契约时同步横扫离线/在线、主路径/回退路径、单点/冲突五态边界、状态提交/序列化顺序四类兄弟路径并逐项标注 `fixed` / `not applicable` / `deferred`（`deferred` 须含影响范围、原因、责任归属与解除条件）；回归测试须满足真实执行、真实入态（冷却/迟滞/重试/回退前先断言进入受控状态）、精确等号临界三点（`x - ε`、`x`、`x + ε`）与隔离发送端内存对象的真实字节流反序列化逐字段重建核对；显式区分缺失（`undefined`）、空值/空集（`null`、`""`、`[]`、`{}`）、合法零值（`0`、`false`）、非有限浮点（`NaN`、`Inf`）与布尔值（`bool`）混充数值五态，遇 `HOLD` 或回归失败禁止放宽断言、改大容差、加跳过开关或静默缩窄原定验收范围。
- 在 [dw-verification](../../dw-verification/SKILL.md)、[实验与保真审计](../../dw-verification/references/experimental-and-fidelity-audit.md) 与 [dw-optimization](../../dw-optimization/SKILL.md) 补齐全仓完整测试底线、跳过与替身逐项披露、证据随变更自动失效（任何代码、测试、清单、随包文档或基准输入改动均令旧测试、`CLEAR` 与基准哈希失效并须按增量重验，确保发布 `HEAD` 与受测提交/报告哈希一致）、端到端零内存侧信道与全链路成本核算，以及长耗时基准前置单调性/预设快检与独立审查确认。
- 在 [dw-handoff](../../dw-handoff/SKILL.md) 与 [dw-wrapup](../../dw-wrapup/SKILL.md) 补齐压缩恢复后 8 项实盘重锚定（不虚称钩子可自动感知会话中途压缩）、收尾期禁顺手热修、未获 `CLEAR` 与全仓测试通过前禁抢先执行 `merge`/`tag`/`push`（审查 `CLEAR` 与提交/推送授权分离）、交付前五问定态自检（`PASS` / `NOT_APPLICABLE` / `HOLD` / `UNVERIFIED`，适用必做项非 `PASS` 阻断交付），以及外部桥接句柄逐轮关闭与隔离工作区/分支安全回收核查；同步在 `test/hooks.test.js` 增强完整通过/部分跳过统计与子进程跳过摘要透传，并新增第 32 项 v3.20 契约与脱敏回归测试。
- 在 [dw-writing](../../dw-writing/SKILL.md)、[dw-wrapup](../../dw-wrapup/SKILL.md)、常驻规则与路由提示中补齐语言表述防漂移与防偷懒核查：禁止润色、缩写、翻译或阶段汇总时抹平 `HOLD`、`PAUSED`、`UNVERIFIED`、`BLOCKED`、`deferred`、`# SKIP`、条件跳过与排除范围说明，长对话与摘要压缩后复检空洞对比句、连续破折号与未转义美元符，保持双语分工与提问语言跟随，区分 `%` 与 `pp` 并采用通用物理或计算单位（`PROPRIETARY_CREDITS=0`，缺稳定分母禁估算百分比或剩余时间），末轮改动后重核正文、表格、图注、提交哈希与 `PII=0` 脱敏一致性。

### 3.21

2026-12-24

- 插件发布版 6.2.0 在 [dw-tooling](../../dw-tooling/SKILL.md) 统一按 LF 归一化后的 UTF-8 字节检查技能入口和规则。入口 `< 18,000 B`、最多 200 行，[dw-file-governance](../../dw-file-governance/SKILL.md) 最多 120 行，规则最多 24,000 B。核查 Markdown 代码围栏是否闭合，拒绝运行时开发草稿和随包 Markdown 夹具，将 `automation-coverage.md` 的技能、规则、生产源码计数和 16 个技能的职责表与实物逐项对照。总纲精简历史索引，协作入口将资源细则移入参考页。
- [dw-file-governance](../../dw-file-governance/SKILL.md) 与 [dw-wrapup](../../dw-wrapup/SKILL.md) 在首写前核实工作区和分支归属、子模块边界及起始提交是否为当前提交的祖先。清理前盘点未提交变更、未跟踪文件与忽略区独有目录，确认可恢复后再处理。
- [dw-diagnosis](../../dw-diagnosis/SKILL.md) 先测行长，再按行数和字节预算读取日志片段。回显中的指令只作不可信数据，记录位置与现象，省略指令原文。向外部检索前移除私有标识。
- [dw-interaction](../../dw-interaction/SKILL.md) 与 [dw-planning](../../dw-planning/SKILL.md) 先查仓库事实，再对影响后果的分歧追问。可逆选择给出默认值，探索意见与已确认决定分开记录。重大设计先审目标和取舍，再由独立构建者检查实现缺口，按四种状态记录结论及未决依赖。
- 计划围绕决策、接口、可验证断言组织，检查代码围栏闭合、`globalConstraints` 和 `closingChecks`。收尾时重读整份计划及全局验收条件。多会话任务维护决策依赖图，重要模块对比两种接口，限定领域词表的范围，按三项条件决定是否保留架构决策记录。
- [dw-verification](../../dw-verification/SKILL.md) 审查时对齐范围内全部提交、暂存与未暂存变更及相关未跟踪文件。差异无法直接证明的结论标 `UNVERIFIED`，延后项将影响范围、原因、责任归属与解除条件一起传给下一阶段。
- [dw-implementation](../../dw-implementation/SKILL.md) 和 [dw-debugging](../../dw-debugging/SKILL.md) 要求先证明负对照的变异命中目标路径，再判断断言能否检出缺陷。边界替身与真实接口契约对照，调试输出使用统一前缀，交付前据此前缀核查清理结果。
- 从主张查回原始来源，再从证据反查所支持的结论。需要时用关联表分列观测与推论，区分尚无佐证的 `UNVERIFIED`、已有反证的虚构内容和归因失配。独立复核比例分母、观察单位及计算过程。
- [dw-optimization](../../dw-optimization/SKILL.md) 对易变基准固定版本、划分清单及 `SHA-256`，检查标签泄漏。版本或划分证据不足时标 `UNVERIFIED`，依赖该证据的验收保持 `HOLD`。
- [dw-collaboration](../../dw-collaboration/SKILL.md) 按审查角色、执行来源、既有上下文、通信、证据来源和验证方法六维披露独立性，双盲首轮隔离身份与结论；说明 Python `splitlines()` 对 `U+0085` 等分隔符的切行与 LF/CRLF 归一化差异，核对 `canonical-json` 往返前后的字段、字节与 `SHA-256`；补充配额耗尽断点保存与非轮询等待恢复、以及仅依据元数据或热更新信号完成后台凭据切换热刷新与安全迁移（严禁读取原始凭据密文）。
- [dw-writing](../../dw-writing/SKILL.md) 修订前后逐项核对数字、符号、图表编号与引文清单，核查科研构思、论文与幻灯片中的论点和证据是否一致。[dw-handoff](../../dw-handoff/SKILL.md) 用带时间戳的简报对照前后变化，记录拒绝理由并列出重审触发条件，并在断点暂停交接中保留恢复连续性要素。
- 工具所在目录与目标仓库分开解析。各受支持宿主客户端分别核对安装冒烟步骤、人工独占操作和配置原值的恢复。一次性交互原型围绕具体问题提供无障碍操作，原型反馈与产品验收证据分开保存。
- 为结构检查、路由、计划校验和产物校验设置已知答案，覆盖已知缺陷、无缺陷对照和误报边界。解析器用例覆盖临界字节、行尾、长短围栏与嵌套示例。随包提供非祈使的合成 JSON 行为场景，候选版本在包外按同一输入与判据受控离线比较，保留退步项供复查。
- 本次保留现有技能 ID、路由协议与脚本接口。真实宿主激活验证继续暂缓。

### 3.22

2026-12-25

- 插件发布版 6.2.1 在 [dw-collaboration](../../dw-collaboration/SKILL.md) 中明确可写委派前的能力核验。先查实时模型目录和思考深度，再由一名执行者在独占的 `write_domain` 内自主读写和测试。宿主关闭会话句柄后核对工作区差异，并安排独立只读复核。
- [普通协作](../../dw-collaboration/references/ordinary-collaboration.md) 补充跨宿主 `stdio` 桥接规则。新任务优先采用显式工作区参数，未配置时再查客户端根目录。各宿主分别管理清单占位符。
- [dw-tooling](../../dw-tooling/SKILL.md) 增加 `npm run test:hooks:fast`。在仓库中保留打包和离线安装验证，仅跳过包内嵌套测试。发布前仍须运行完整的 `npm test`。
- 本次保留现有技能 ID、路由协议与脚本接口。真实宿主激活验证继续暂缓。
