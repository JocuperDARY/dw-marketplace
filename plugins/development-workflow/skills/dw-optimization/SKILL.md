---
name: dw-optimization
description: Use when 有可复现的性能、吞吐、延迟、内存、I/O 或 GPU 资源问题，并且能够建立基线与代表性工作负载 (reproducible latency, throughput, memory, I/O, or GPU optimization with representative local baselines).
---

# 优化方法论（Performance & Resource Optimization）

> 本 skill 是 [development-workflow](../development-workflow/SKILL.md) **L2 专项技术深潜** 子模块，覆盖 **性能与资源优化核心方法**（量化基线、决策树与功能等价验证）。

---

## 优化核心原则

任何优化必须遵循以下五条原则：

1. **功能等价（Functional Equivalence）**：优化不得改变原有行为。相同输入必须满足该 API 预先定义的精确或数值容差契约；浮点或非确定性路径不得事后放宽容差。
2. **可替换性（Drop-in Replacement）**：优化后的代码应能无缝替换原代码，接口不变。
3. **可验证性（Verifiability）**：每次优化必须附带验证手段：功能测试确认行为不变，性能测试确认加速真实。
4. **渐进优化（Incremental）**：优先优化热点路径。不做无目标的提前优化。
5. **可读性折中（Readability Trade-off）**：优化不应过度损害可读性。显著牺牲可读性的优化需附加注释说明意图。

---

## 优化决策树（Optimization Decision Tree）

在决定是否优化以及如何优化前，按以下顺序逐级评估：

```
1. 是否有性能问题？               → 无 → 不优化（保持现状）
   ↓ 是
2. 是否是对目标指标有实质贡献的热点？ → 否 → 标记暂缓，不投入时间
   ↓ 是
3. 是否有更优的算法？             → 是 → 算法优化（复杂度降级/预计算/早期退出）
   ↓ 否
4. 是否有更优的库可替代？         → 是 → 库替换优化（向量化/更快的数据格式）
   ↓ 否
5. 是否适合 JIT 编译？           → 是 → JIT 优化（先计入预热与部署成本）
   ↓ 否
6. 是否有不必要的 IO？           → 是 → IO 优化（批量读写/延迟加载/条件跳过）
   ↓ 否
7. 是否可以并发/并行？           → 是 → 按 GIL、IPC、配额和依赖线程池实测选择模型
   ↓ 否
8. 是否可以 GPU 加速？          → 是 → GPU 优化（合并内核启动/减少传输）
   ↓ 否
9. 保持现状，标记未来关注
```

**原则**：无基线与 profiling 不优化。热点阈值来自用户目标、调用频率和端到端影响，不使用全局固定百分比。

---

## 六类优化层级概览（Optimization Tiers）

具体语言示例、代码模板（Python/NumPy/Numba/CUDA）与逐项检查清单按需读取 [六类优化代码示例与检查清单](references/optimization-patterns-and-examples.md)：

| 层级 | 核心手段 | 关键前提与约束 |
|------|----------|---------------|
| 1. 算法优化 | 复杂度降级、预计算 LUT、早期退出 | 优先带来数量级收益，不依赖硬件 |
| 2. 库与向量化 | 原生高性能库、向量化/批量替代逐元素循环 | 确认语义等价，避免不必要拷贝 |
| 3. JIT 编译 | 热点数值循环静态化并开启编译缓存 | 同输入同环境对比冷启动、稳态与端到端耗时 |
| 4. IO 优化 | 批量读写、显式内存目录树/零拷贝缓冲（`morefs.DictFS`/`fsspec`/`PyArrow Buffer`/`io.BytesIO.getbuffer()`）、`SpooledTemporaryFile` 溢出保护、复用 `:memory:` 分析连接 | 保持追加、崩溃恢复与内存契约；不可信输入禁 pickle；区分显式内存树与猴子补丁单测 VFS |
| 5. 并发并行 | IO 密集用协程/线程；CPU 密集用常驻复用进程池（`keep_alive=True`/`loky`）、释放 GIL 原生多线程或 `SharedMemory` 零拷贝 IPC | 按跨平台内存/提交/许可证准入公式限流；`spawn` 下重型原生导入延迟至 Worker 作用域；非线程安全原生 C/C++/FFI 库禁 `ThreadPoolExecutor` |
| 6. GPU 优化 | 合并内核启动、控制 batch、去多余 CPU 卸载钩子与等价溢出 | 有效窗内持续 GPU 计算利用率 `<50%` 触发欠载诊断（排除计算密集低显存场景），在最坏 KV 缓存上限内逼近 `>=85%` 目标；计时与能耗评测独占单卡 |

---

## 并发准入、多云数值等价调度与 GPU 利用率控制

- **跨平台并发准入公式（Fail-Closed）**：跨操作系统禁止对重型测试或求解任务使用无上限自动并发（如 `pytest -n auto`）。先实测单工作进程峰值内存（`peak_worker_mem`：Windows 为单进程 `ΔCommitTotal` / `PeakPagefileUsage`，POSIX 为峰值 RSS）并对照宿主机可用提交余量（`free_mem_or_commit`：Windows 为 `CommitLimit - CommitTotal`，POSIX 为可用 RAM），按公式动态准入：
  `raw_K = min(free_licenses, floor((free_mem_or_commit - safety_reserve) / peak_worker_mem))`
  当 `free_licenses < 1` 或 `raw_K < 1` 时一律 Fail-Closed 记为 `K = 0`（`HOLD`/排队等待，严禁强行保底 `K = 1`）；仅在 `raw_K >= 1` 且处于异构重负载互斥（`heterogeneous_heavy_mutex`）时收敛为 `K = 1`。并发调用原生数学库时固定 `OMP_NUM_THREADS` / `MKL_NUM_THREADS` 并配置全局宿主机信号量与作业提交限额；重型测试附 `-p no:cacheprovider`，全程遵守 `unknown_hold_no_kill`。
- **原生非线程安全库禁多线程池**：对非线程安全 C/C++/Fortran/FFI 求解库一律禁止 `ThreadPoolExecutor`（防止静默死锁），改用受准入上限约束的 `ProcessPoolExecutor` 或串行执行。
- **虚拟文件系统（VFS）职责正交与未知流防溢出**：严格区分**透明猴子补丁拦截型 VFS**（如 `pyfakefs`，仅替换纯解释器层 `open`/`os`/`pathlib`，专用于不改业务源码的小规模纯解释器单测隔离，严禁误作 I/O 加速——例如在 Windows 11 + Python 3.13 代表性本地基准示例中，其路径与权限模拟及 UTF-8 编解码在百 MiB 级文本下可达 `>3×` 峰值内存放大，海量小文件读写枚举吞吐亦可慢于物理 NVMe/SSD，具体开销须以 `§Benchmark 方法论` 同机实测为准）与**显式内存目录树 / 零拷贝缓冲区**（如 `morefs.DictFS`、`fsspec` 内存文件系统、`PyArrow Buffer`、`io.BytesIO.getbuffer()`），数据流水线免落盘加速须选用后者。未知大小的单流数据须使用带硬阈值溢出保护的缓冲流（`tempfile.SpooledTemporaryFile(max_size=..., dir=<leased_temp_dir>)`），超阈值自动落盘至受 [dw-file-governance](../dw-file-governance/SKILL.md) 租约管辖的临时目录。
- **`spawn` 进程模型三项反模式拦截**：在 Windows 等无 `fork` 写时复制的 `spawn` 进程模型下：(1) 严禁在同一循环内调用 `Process.start()` 后立即同步调用 `Pipe.recv()` 或 `Process.join()`（退化为串行加逐轮 `spawn`；示例：Windows `spawn` + Python 3.13 代表性本地基准中可达 `>20×` 退化，具体幅度以同机实测为准）；(2) 严禁在多进程主脚本顶层（`if __name__ == "__main__":` 之前）无条件导入深度学习/编译等重型原生框架（每个子进程均重新执行模块顶层导入，叠加数秒级冷启动与数百 MiB 虚拟内存提交税，虚增 `peak_worker_mem` 挤占并发额度 `K`），须延迟至编排层或专属 Worker 初始化函数内按需导入；(3) 禁止跨进程管道经默认 `pickle` 传递数十 MiB 以上数组/张量切片（且在 `GIL=True` 运行时下，纯 Python 字节码循环禁止用 `ThreadPoolExecutor`）；数值热点**首选**同进程释放 GIL 原生多线程与循环融合（如 `Numba @njit(nogil=True, parallel=True, cache=True)`、C++/Rust 扩展），确需多进程隔离时**改用** `multiprocessing.shared_memory` 或命名 `mmap`，管道内仅传递块标识、偏移、形状与数据类型元数据；Worker 与父进程在调用 `shm.close()` 前均须先 `del`/释放所有指向该 `SharedMemory` 的数组、切片与 `memoryview`（防止触发 `BufferError`），且父进程清理须采用嵌套 `try ... finally`，确保即使 `shm.close()` 抛出异常，`shm.unlink()` 仍在 `finally:` 中必然执行。
- **有状态并发池与嵌入式内存分析库生命周期复用门禁**：在 `spawn` 平台上多次调用第三方进程池映射时，须显式开启常驻复用并配合上下文管理器回收——如 `mpire.WorkerPool` 多轮 `.map()` 必须显式传入 `keep_alive=True`（示例：Windows `spawn` + Python 3.13 代表性本地基准下默认 `keep_alive=False` 每轮重 `spawn` 全池可见 `>50×` 级吞吐退化，应按同机代表性工作负载实测确认），或选用 `loky` / 常驻 `ProcessPoolExecutor`；嵌入式内存分析库（如 `DuckDB :memory:`）执行高频聚合查询时，必须在生命周期内**复用常驻连接**并零拷贝注册 Arrow/列式内存表，严禁在高频内层循环中反复调用 `connect(":memory:")` 重建缓冲池。
- **预置就绪队列、`HTTP 503` 三层排查、数值等价溢出与自动关机保险**：远端执行当前阶段时，本地同步制备并上传下一阶段至原子抢占式就绪队列实现秒级衔接；遇连续 `HTTP 503` 无卡或容量拒绝时，仅通过官方 CLI/SDK 状态命令做脱敏三层排查（会话有效性、账户额度与资格、官方接口可达性），严禁发送未公开 XSRF 探测请求；跨显存档位或授权云池溢出仅使用**数值等价**手段（激活检查点、分片、梯度累积、非计时卸载），严禁未经批准与独立消融擅自降精度或量化；每个远端实例预装进程内自动关机保险（Dead-Man Fuse）及最大卡数/消费上限，队尾核验降为 `0.00/小时`。
- **持续计算利用率治理与严格独占基准**：在有效采样窗（`<= 60 s`，例如 `2 s × 3–30` 样本，详见 [GPU measurements](../dw-collaboration/references/resource-control.md#gpu-measurements)）内观测算力与显存；对吞吐型负载，**持续 GPU 计算利用率 `<50%`** 触发欠载诊断（保留计算密集但天然低显存占用的豁免，优先移除多余 CPU 卸载钩子与宿主同步阻塞），核算最坏长序列 KV 缓存峰值不超安全上限后，安全提升并发向可调度池 `>=85%` 目标靠拢。凡涉及**墙钟延迟、吞吐加速比、功率（`W`）或能耗（`Wh`）**的对照评测，本地与云端均须严格独占单卡。

---

## 性能分析流程

1. **宏观定位**：优先使用仓库/语言原生 profiler 定位端到端热点
2. **微观分析**：对候选热点量化子步骤，同时保留真实调用上下文
3. **资源分析**：按目标检查内存、I/O、CPU、GPU、网络或外部服务等待
4. **根因确认**：确认瓶颈在算法/IO/计算/显存传输的哪一环

**Benchmark 方法论**：

- 用本地代表性工作负载覆盖常见规模和已知边界，不按固定帧数套模板。
- 先定义时间预算或误差目标，再自适应增加重复次数；报告样本数、中位数、尾延迟和离散度。
- 分开测冷启动与稳态；JIT 记录预热，GPU 在计时边界同步，缓存场景区分冷/热。
- **三段耗时拆分与规模缩放**：同硬件将端到端耗时拆为**一次性预热 / 单样本预处理与特征提取 / 单样本纯模型推理**三段，同时报告端到端加速比、纯推理加速比、瓶颈占比及随问题规模（小规模与大规模实例）变化的缩放规律。
- **最优结论必附参数适用范围表**：任何 `SOTA` 或当前最优声明必须配套参数适用范围与泛化分级表，明示可变参数区间、固定未参与训练的参数、覆盖与缺失的下游输出，以及实测峰值与受管默认版、单模块与端到端联调的差异（模板见 [优化代码示例与检查清单](references/optimization-patterns-and-examples.md)）。
- 比较候选库时锁定版本、输入、配置和硬件，并先验证输出语义等价。

**对比基线要求**：
- 优化前后的代码在**同一硬件环境**上运行
- 记录并尽量控制系统负载；样本不足或方差过大时不得宣称提升
- 记录测试环境（CPU/GPU/内存/运行时与关键库版本）

---

## 库与实现选型协议

静态性能排行榜会随版本、硬件、数据分布和配置失效。比较 DataFrame、可视化、模型、图像 I/O、序列化或进度展示方案时：

1. 先列硬约束：正确性、格式/接口兼容、内存上限、部署体积、维护状态和安全边界。
2. 用仓库真实版本构造最小但代表性的本地基准；测量端到端路径，不只测微内核。
3. 同时记录迁移成本、可读性、可观测性和回退方案；最快不自动等于最佳。
4. 选定方案后把环境、输入、命令、统计量和功能等价结果写入变更证据。

---

## 优化反模式

| 反模式 | 影响 | 处理方式 |
|--------|------|----------|
| 无基线或 profiling 就选优化目标 | 不能证明该路径影响目标指标 | 用代表性负载确认瓶颈与端到端贡献 |
| 过早优化非热点 | 增加实现成本，核心目标仍未达成 | 先满足正确性，再按瓶颈证据投入 |
| 省略适用的功能等价检查 | 局部加速可能改变输出或集成行为 | 按受影响边界选择单元、集成和回归证据 |
| 收窄输入范围或改变接口/返回类型 | 优化不能直接替换原实现 | 保留原契约；确需改变时按独立行为变更规划 |
| 以少量收益引入大量复杂代码 | 维护与迁移成本超过可复现收益 | 同时评估实测收益、可读性与恢复成本 |
| 删除必要说明或保留过时注释 | 后续维护者误解前提与算法 | 保留设计理由，更新与实现不一致的注释 |
| 只测单一规模 | 固定开销、扩展性和边界退化未覆盖 | 选择代表实际风险的规模、边界与冷/热条件 |
| 无上限并发或用线程池调非安全原生库 | 冲破提交内存致整机崩溃或引发静默死锁 | 按跨平台准入公式限流；非线程安全原生库禁用 `ThreadPoolExecutor` |
| 混跑测速或擅自降精度迁就小显存 | 污染延迟/能耗基准或破坏数值等价契约 | 性能与能耗评测严格独占单卡；多云溢出仅用数值等价手段并配自动关机保险 |
| 误将猴子补丁单测 VFS（`pyfakefs`）作 I/O 加速或对未知流无上限内存缓冲 | 百 MiB 级文本可产生显著内存放大（Windows + Python 3.13 本地基准示例中可达 `>3×`）、海量小文件反慢于物理盘，或单流撑爆内存 | 免落盘数据流改用 `morefs.DictFS`/`fsspec`/`PyArrow Buffer`/`BytesIO.getbuffer()`；未知流用 `SpooledTemporaryFile` 绑定受租约临时目录 |
| `spawn` 同步轮询子进程、顶层导入重框架、大张量 `pickle` 通信、禁复用池或循环重建 `:memory:` 连接 | 逐轮冷启动导致数量级退化（Windows `spawn` + Python 3.13 本地基准示例中可见 `>20×`–`50×`）、虚增 `peak_worker_mem` 或触发 IPC 拷贝瓶颈 | 延迟至 Worker 按需导入；多轮池显式设 `keep_alive=True` 或用 `loky`；大数组优先释放 GIL 原生多线程或 `SharedMemory`；高频查询复用 `:memory:` 连接 |

---

## 相关子Skill

- [dw-implementation](../dw-implementation/SKILL.md) — 实现纪律、数据完整性和适用测试检查
- [dw-verification](../dw-verification/SKILL.md) — 功能等价验证 L1-L3
- [dw-debugging](../dw-debugging/SKILL.md) — 性能异常时的诊断方法
- [dw-file-governance](../dw-file-governance/SKILL.md) — 基准中间产物临时区租约与可复算大型缓存无损脱水
- [development-workflow](../development-workflow/SKILL.md) — 返回总纲
