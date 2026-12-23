---
name: dw-optimization
description: "Use when 有可复现的性能、吞吐、延迟、内存、I/O 或 GPU 资源问题，并且能够建立基线与代表性工作负载 (reproducible latency, throughput, memory, I/O, or GPU optimization with representative local baselines)."
---

# 优化方法论（Performance & Resource Optimization）
> **定位（L2）**：先测基线和瓶颈，再验证性能提升与功能等价。
> **Scope**: Measure bottlenecks and verify performance gains and behavioral equivalence.

## 何时优化

- 依 [总纲](../development-workflow/SKILL.md) 先保证正确性，再评估性能。
- 未复现性能问题，或缺少基线与性能剖析（Profiling）时，先不改代码。按用户目标、调用频率和端到端影响判断热点，不套固定百分比。
- 对目标指标贡献小的路径暂缓。优先逐步优化已确认的热点，没有合适方案就保留现状并记录后续关注点。
- 保持接口、输入范围和返回类型不变，确保能直接替换。确需改变契约时，按独立行为变更规划。
- 相同输入须满足 API 预先定义的精确值或数值容差。浮点和非确定性路径也不得事后放宽容差。
- 每次优化都要做功能和性能测试。按受影响边界选择单元、集成和回归检查，确认行为等价并实测收益。
- 衡量收益、可读性、迁移与恢复成本，避免为小幅提速引入大量复杂代码。保留设计理由，更新过时注释，难读的优化要注释意图。

## 性能分析流程

1. 先用仓库或语言自带的性能分析工具找端到端热点。
2. 保留真实调用上下文，拆测热点内各步骤的耗时。
3. 按目标检查内存、I/O、CPU、GPU、网络或外部服务等待。
4. 确认瓶颈在算法、读写、计算还是显存传输，再选优化方法。

### 建立本地代表性基准

- 用仓库实际版本和能代表真实风险的最小工作负载，覆盖常见规模、大小实例与已知边界。测完整路径，不只测微内核，也不套固定帧数。
- 前后使用同一硬件，记录 CPU、GPU、内存、运行时和关键库版本。记录并尽量控制系统负载。
- 先定时间预算或误差目标，据此增加重复次数。报告样本数、中位数、尾延迟和离散度，样本不足或方差过大时不宣称提升。
- 分测冷启动和稳态，区分冷、热缓存。JIT 记录预热，GPU 在计时边界同步。
- 模型任务在同一硬件上拆测一次性预热、单样本预处理与特征提取、单样本纯推理。
- 同时报告端到端与纯推理加速比、瓶颈占比，以及从小实例到大实例的耗时变化。
- 长耗时全量基准前先用快速单测或小样本核验上游单调性与预设方向，排除参数倒置或配置错误后再投入长耗时算力。
- 启动长耗时基准前核查全部参与代码哈希计算的文件已落定并经合格独立审查确认；代码、配置或基准输入任一改动均令既有基准哈希证据自动失效，须重新实测并确保发布 `HEAD` 与实测报告哈希一致。

### 选择库与报告结果

- 比较数据表、可视化、模型、图像 I/O、序列化或进度显示方案时，先列正确性、格式和接口兼容、内存上限、部署体积、维护状态与安全边界。
- 固定各候选库版本、输入、配置和硬件，先验证输出语义等价。按本地实测、迁移成本、可读性、可观测性与回退方案选择，不沿用静态排名。
- 选定后记录环境、输入、命令、统计量和功能等价结果。
- 声称 `SOTA` 或当前最优时，附 [参数适用范围与泛化分级表](references/optimization-patterns-and-examples.md)。列出可变参数区间、未参与训练的固定参数、已覆盖和缺失的下游输出。
- 分别说明实测峰值与受管默认版、单模块与端到端联调的差异。

## 按顺序选择优化方法

按表从上往下找能解决瓶颈的方法。代码、实测示例和检查清单见 [六类优化示例](references/optimization-patterns-and-examples.md)。

| 顺序 | 手段 | 检查重点 |
|---|---|---|
| 1. 算法 | 降低复杂度、预计算查找表、提前退出 | 优先找不依赖硬件的改进 |
| 2. 库与向量化 | 换用原生库或更快的数据格式，以批处理代替逐元素循环 | 保持语义，避免多余拷贝 |
| 3. JIT | 将热点数值循环静态化，启用编译缓存 | 同输入、同环境比冷启动、稳态和端到端耗时，计入预热和部署成本 |
| 4. I/O | 批量读写、延迟加载、按条件跳过 | 保持追加、崩溃恢复和内存契约 |
| 5. 并发 | I/O 密集用协程或线程，CPU 密集考虑原生线程或常驻进程池 | 结合 GIL、进程通信、配额和依赖线程池实测 |
| 6. GPU | 合并内核启动、调整批量、减少传输 | 控制显存峰值并复测等价性 |

## 内存与 I/O 按用途分别选择

- 小规模纯解释器单测需隔离文件操作且不改业务源码时，才用 `pyfakefs` 替换 `open`、`os` 和 `pathlib`。禁止用它加速 I/O。
- 大文本可能放大峰值内存，大量小文件操作可能慢于物理盘。具体开销用同机代表性基准确认。
- 数据管线要免落盘时，选显式内存目录树（`morefs.DictFS`、`fsspec`）或零拷贝缓冲（`PyArrow Buffer`、`io.BytesIO.getbuffer()`）。不可信输入禁用 `pickle`。
- 单流大小未知时，使用 `tempfile.SpooledTemporaryFile(max_size=..., dir=<leased_temp_dir>)`。设置硬阈值，超限自动写到 [租约临时目录](../dw-file-governance/SKILL.md)。
- 高频聚合时，在整个使用期复用 `DuckDB :memory:` 等内存分析连接，零拷贝注册 Arrow 或列式内存表。禁止在内层循环反复 `connect(":memory:")` 重建缓冲池。

## 并发准入（Fail-Closed）

重型测试或求解任务禁止无上限自动并发，如 `pytest -n auto`。先实测单工作进程峰值和宿主可用余量。

| 变量 | Windows | POSIX |
|---|---|---|
| `peak_worker_mem` | 单进程 `ΔCommitTotal` 或 `PeakPagefileUsage` | 峰值 RSS |
| `free_mem_or_commit` | `CommitLimit - CommitTotal` | 可用 RAM |

`raw_K = min(free_licenses, floor((free_mem_or_commit - safety_reserve) / peak_worker_mem))`

- `free_licenses < 1` 或 `raw_K < 1` 时，令 `K = 0`，标记 `HOLD` 并排队。禁止强行保底 `K = 1`。
- 额度充足时以 `raw_K` 为上限。仅在 `raw_K >= 1` 且异构重负载互斥（`heterogeneous_heavy_mutex`）时主动限为 `K = 1`。
- 并发调用原生数学库时固定 `OMP_NUM_THREADS` 和 `MKL_NUM_THREADS`，设置宿主全局信号量与作业提交限额。
- 重型测试加 `-p no:cacheprovider`。全程遵守 `unknown_hold_no_kill`，归属不明就保留，禁止强杀。
- 非线程安全的 C/C++/Fortran/FFI 求解库禁用 `ThreadPoolExecutor`。改用受准入上限约束的 `ProcessPoolExecutor` 或串行执行。

### `spawn` 启动与进程池复用

- 循环内禁止在 `Process.start()` 后立即同步 `Pipe.recv()` 或 `Process.join()`，否则会逐轮启动并退化为串行。
- 禁止在多进程入口脚本顶层无条件导入深度学习或编译等重型原生框架。延迟至编排层或专属工作进程初始化时按需导入，避免重复冷启动抬高 `peak_worker_mem`。
- 多轮映射显式复用常驻进程池，用上下文管理器回收。`mpire.WorkerPool` 多轮 `.map()` 要设 `keep_alive=True`，也可用 `loky` 或常驻 `ProcessPoolExecutor`。

### 数值计算与跨进程传输

- `GIL=True` 时，纯 Python 字节码循环禁止用 `ThreadPoolExecutor`。数值热点优先用同进程释放 GIL 的原生多线程与循环融合。
- 可用 `Numba @njit(nogil=True, parallel=True, cache=True)` 或 C++ / Rust 扩展。
- 数十 MiB 以上的数组或张量切片禁止经管道用默认 `pickle` 传输。确需进程隔离时改用 `multiprocessing.shared_memory` 或命名 `mmap`。
- 管道只传块标识、偏移、形状和数据类型。父进程与工作进程调用 `shm.close()` 前，先用 `del` 等方式释放指向 `SharedMemory` 的全部数组、切片和 `memoryview`。
- 父进程用嵌套 `try ... finally` 清理。即使 `shm.close()` 抛出异常，也要在 `finally` 中执行 `shm.unlink()`。

## GPU 与远端调度

### 计算利用率与独占计量

- 在 [有效采样窗](../dw-collaboration/references/resource-control.md#gpu-measurements) 内同时观测计算和显存。窗口 `<= 60 s`，例如每 `2 s` 采样一次，共 3–30 次。
- 吞吐型负载的 GPU 计算利用率持续 `<50%` 时，排查欠载。计算密集但显存占用天然偏低的任务，不因低显存占用判定欠载。
- 先去掉多余的 CPU 卸载钩子和宿主同步阻塞。确认最坏长序列的 KV 缓存峰值不超安全上限后，再提高并发，向可调度池 `>=85%` 的计算利用率目标靠拢。
- 对比墙钟延迟、吞吐加速比、功率（`W`）或能耗（`Wh`）时，本地与云端均须独占单卡。

### 远端队列与费用

- 每个远端实例预装进程内自动关机保险（Dead-Man Fuse），设置最大卡数和消费上限。队列结束时核实费用降为 `0.00/小时`。
- 远端运行当前任务时，本地同步准备下一步并上传至支持原子抢占的就绪队列，便于秒级衔接。
- 连续遇到 `HTTP 503` 无卡或容量拒绝时，仅用官方 CLI / SDK 状态命令脱敏核查会话有效性、账户额度与资格、官方接口可达性。禁止发送未公开的 XSRF 探测请求。
- 显存不足需切换显存档位或转到已授权云池时，只用数值等价手段，如激活检查点、分片、梯度累积或非计时卸载。降低精度或量化前须获得批准并独立消融。

## 相关技能

- [dw-implementation](../dw-implementation/SKILL.md) 保护数据完整性并选择适用测试。
- [dw-verification](../dw-verification/SKILL.md) 核对单元、集成和回归层面的功能等价。
- [dw-debugging](../dw-debugging/SKILL.md) 追查性能异常。
- [dw-file-governance](../dw-file-governance/SKILL.md) 管理临时区租约和可复算大缓存的无损脱水。
- [development-workflow](../development-workflow/SKILL.md) 返回总纲。
