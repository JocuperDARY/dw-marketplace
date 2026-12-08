# 六类优化模式、代码示例与检查清单（Optimization Patterns & Examples）

> 返回 [dw-optimization](../SKILL.md)。先用代表性负载确认热点与端到端贡献，再按层级选择适用模式与验证方法。

## 1. 算法优化（Algorithmic Optimization）

通过更精妙的算法设计提升性能。算法层面的改进通常带来数量级提升，且不依赖硬件。

**典型场景**：冒泡/选择/插入排序 → 快速/归并/基数排序；线性搜索 → 二分/哈希搜索；嵌套循环 → 双指针/滑动窗口/预处理查找表（LUT）；暴力匹配 → 贪心/匈牙利/KM 算法。

```python
# 优化前：每帧实时计算指数衰减
decay = 0.75 ** max(0, stationary_count - 5)

# 优化后：仅缓存有界整数输入；其他输入沿用原表达式
DECAY_LUT = np.array([0.75 ** max(0, i - 5) for i in range(MAX_STATIONARY + 1)])
if isinstance(stationary_count, int) and 0 <= stationary_count <= MAX_STATIONARY:
    decay = DECAY_LUT[stationary_count]
else:
    decay = 0.75 ** max(0, stationary_count - 5)
```

**检查清单**：
- [ ] 是否存在可预计算并缓存的值？
- [ ] `O(n²)` 可否降为 `O(n log n)` 或 `O(n)`？
- [ ] 是否存在冗余计算（相同的值反复计算）？
- [ ] 是否存在可提前退出的循环（early exit）？
- [ ] 排序/搜索是否使用了最合适的算法？

## 2. 库优化（Library / Vectorized Replacement）

用性能更好的库函数替代手动实现。Python 原生 for 循环在数值密集型任务中通常远慢于 numpy 向量化操作。

**典型场景**：Python for 循环逐元素操作 → numpy 向量化/broadcasting；Python list 频繁 append → numpy array / pre-allocate；自行实现的矩阵/向量运算 → numpy/scipy API；pandas `.apply()` + lambda → pandas vectorized ops / numpy。

```python
# 优化前：for 循环筛选
valid = []
for pt in keypoints:
    if inside_box(pt, bbox):
        valid.append(pt)

# 优化后：numpy 布尔索引
mask = (kpts[:, 0] >= xmin) & (kpts[:, 0] <= xmax) & \
       (kpts[:, 1] >= ymin) & (kpts[:, 1] <= ymax)
valid = kpts[mask]
```

**检查清单**：
- [ ] 是否存在可向量化的逐元素循环？
- [ ] 是否可以批量操作替代逐帧/逐框操作？
- [ ] 是否在热点路径中使用 Python 原生容器（list/dict/set）？
- [ ] numpy/pandas 操作是否存在不必要的 copy？
- [ ] pandas 的 `.iterrows()` / `.apply()` 可否替换为 vectorized ops？

## 3. JIT 编译优化（JIT Compilation）

当没有合适的库函数可用，且代表性基准表明解释器开销显著时，考虑 JIT。收益取决于数据规模、类型稳定性、预热、缓存和部署环境，不能套用固定倍数。

**适用条件**：热点路径中存在 Python for 循环、循环内无动态类型变化、循环体内主要涉及数值计算、库函数调用开销超过计算本身。

```python
from numba import njit

@njit(cache=True)
def _similarity_cosine(v1, v2):
    """数值热路径示例；是否值得 JIT 由本地基准决定。"""
    dot = v1[0] * v2[0] + v1[1] * v2[1]
    n1 = math.sqrt(v1[0]**2 + v1[1]**2)
    n2 = math.sqrt(v2[0]**2 + v2[1]**2)
    if n1 < 1e-9 or n2 < 1e-9:
        return 0.0
    return dot / (n1 * n2)
```

对比解释器、向量化、JIT 或原生扩展时，使用同一输入和环境，同时报告冷启动、预热后的稳态、编译缓存命中和端到端耗时。

**检查清单**：
- [ ] 热点循环是否可被 `@njit` 装饰？
- [ ] JIT 函数内是否使用了不支持的类型（如 dict/list 的动态类型）？
- [ ] 是否有将小型 helper 内联到 JIT 函数中减少调用开销的空间？
- [ ] 是否使用了 `cache=True` 避免重复编译？
- [ ] JIT 函数是否存在全局变量依赖（需要显式传递）？
- [ ] 是否避免了 JIT 函数内的数组增长操作（如 `np.append`）？

## 4. IO 优化（I/O Batching & Caching）

IO 往往是程序的瓶颈。减少不必要的 IO 可以带来显著的性能提升。

**典型场景**：频繁的 CSV/TXT 读写 → 合并批处理 / lazy loading；重复读取同一文件 → 缓存到内存；逐行写入日志 → 批量 flush / 异步写入；多次打开/关闭同一文件 → 一次打开多次读写。

```python
# 优化前：每帧都追加写入（N 次 IO）
for fid in frames:
    result = compute(fid)
    with open(output_csv, 'a') as f:
        f.write(f"{fid},{result}\n")

# 优化后：减少 open/flush 次数；仅适用于允许该缓冲丢失窗口的任务
# 有 checkpoint/刷盘要求时，先按原恢复契约实现对应动作
with open(output_csv, 'a', buffering=1024 * 1024) as f:
    for fid in frames:
        result = compute(fid)
        f.write(f"{fid},{result}\n")
```

**检查清单**：
- [ ] 是否存在频繁的小文件读写，可否合并？
- [ ] 是否存在重复读取同一文件的可缓存内容？
- [ ] 诊断数据的写入路径是否在性能关键路径上？关闭后的开销是否符合预先定义并实测的预算？
- [ ] 是否有在循环内 `with open(...)` 的模式？
- [ ] 格式变更是否保持追加、崩溃恢复、兼容性和内存契约？不可信输入禁止使用 pickle
- [ ] 是否有全局条件开关可以跳过不必要的 IO？

## 5. 并发并行优化（Concurrency & Parallelism）

| 场景 | 模型 | 库 |
|------|------|----|
| IO 密集型（文件读写/网络请求） | 协程/线程 | `ThreadPoolExecutor` / `asyncio` |
| CPU 密集型（数值计算/循环） | 先比较原生库、线程和多进程 | `ProcessPoolExecutor` 或释放 GIL 且线程安全的库 |
| 非线程安全原生 C/C++/Fortran/FFI 求解器 | 严禁 `ThreadPoolExecutor` | 受控 `ProcessPoolExecutor` 或串行执行 |

### 跨平台并发准入公式与防死锁约定

1. **实测峰值再定并发（Fail-Closed）**：禁用 `pytest -n auto` 等无上限并发；先测量单工作进程峰值内存（`peak_worker_mem`：POSIX 为峰值 RSS，Windows 为单进程 `ΔCommitTotal` / `PeakPagefileUsage`）与宿主机可用提交余量（`free_mem_or_commit`：Windows 为 `CommitLimit - CommitTotal`，POSIX 为可用 RAM），按 Fail-Closed 公式动态准入：
   ```python
   # free_mem_or_commit = CommitLimit - CommitTotal (Windows host headroom) or available RAM (POSIX)
   # peak_worker_mem    = single-worker ΔCommitTotal / PeakPagefileUsage (Windows) or peak RSS (POSIX)
   mem_slots = (free_mem_or_commit - safety_reserve) // peak_worker_mem
   raw_k = min(free_licenses, mem_slots)
   if free_licenses < 1 or raw_k < 1:
       admitted = 0  # Fail-Closed: HOLD / queue wait until capacity is available
   elif heterogeneous_heavy_mutex:
       admitted = 1  # Only when raw_k >= 1
   else:
       admitted = raw_k
   ```
2. **底层线程与全局信号量**：多代理或重型进程并行调用 BLAS/OpenMP 原生库时固定 `OMP_NUM_THREADS`、`MKL_NUM_THREADS`，设全局宿主机信号量与作业提交限额；重型测试附 `-p no:cacheprovider`，全程遵守 `unknown_hold_no_kill`。
3. **非线程安全原生库禁多线程池**：底层含全局状态的原生求解库（如部分 C++ 混合整数规划求解器）在 `ThreadPoolExecutor` 下可能发生 0 字节静默死锁，须改用受上述准入上限约束的 `ProcessPoolExecutor` 或串行执行。

```python
# 多进程并行评估；Windows 调用方放在 if __name__ == "__main__" 下
with concurrent.futures.ProcessPoolExecutor(max_workers=admitted) as pool:
    all_results = list(pool.map(run_solver_task, all_tasks))
```

**检查清单**：
- [ ] 多个任务的评估是否存在交叉依赖或异构重负载互斥？
- [ ] 是否已实测单进程内存/提交峰值并套用准入公式，避免无上限 `-n auto`？
- [ ] 是否已核验原生 C/C++/FFI 求解库线程安全性，确认未用 `ThreadPoolExecutor` 包装非线程安全库？
- [ ] 是否已锁定 `OMP_NUM_THREADS` / `MKL_NUM_THREADS` 与全局信号量？
- [ ] 异常、取消和超时路径是否关闭 executor、回收子进程并释放端口/文件句柄？

## 6. GPU 优化、多云数值等价调度与基准汇报模板

### 本地与云端 GPU 利用率、溢出与熔断规范

- **预置原子就绪队列与流水线重叠**：远端执行第 `N` 阶段时，本地同步完成第 `N+1` 阶段的编码、校验与上传至原子抢占式就绪队列，使已获卡实例完工数秒内自动衔接下一作业，避免退卡重排。
- **官方 CLI/SDK `HTTP 503` 三层脱敏诊断**：遇连续 `HTTP 503` 无卡或容量拒绝时，仅使用官方 CLI/SDK 状态命令按脱敏三层排查：（1）会话有效性；（2）账户额度与算力资格；（3）官方接口可达性；严禁发送未公开 XSRF 或私密接口探测请求。
- **数值等价多显存/多云溢出**：面对紧缺大显存卡型，优先通过激活检查点、分片、梯度累积或非计时卸载等**数值等价**手段适配较小显存卡及其他授权算力池；严禁未经明确批准与独立消融擅自改用低精度或量化。
- **实例级自动关机保险（Dead-Man Fuse）**：为每个云端实例预装进程内空闲自动关机定时器并设最大卡数与消费上限，队列清空后核验计费速率降为 `0.00/小时`。
- **持续计算利用率治理与采样窗对齐**：在有效 `<= 60 s` 采样窗（例如 `2 s × 3–30` 样本，详见 [GPU measurements](../../dw-collaboration/references/resource-control.md#gpu-measurements)）内观测算力与显存；对吞吐型负载，**持续 GPU 计算利用率 `<50%`** 触发欠载诊断（保留计算密集但天然低显存占用的豁免，优先移除多余 CPU 卸载钩子与同步阻塞），确认最坏长序列 KV 缓存峰值不超安全上限后安全提升并发向可调度池 `>=85%` 目标靠拢。
- **性能与能耗评测严格独占单卡**：凡涉及墙钟延迟、吞吐加速比、功率（`W`）或能耗（`Wh`）的 A/B 基准，本地与云端均须全程独占整张显卡，禁止与其他作业混跑。

```python
# 优化前：3 次 GPU API 调用；实际内核数量由 profiler 确认
main_flow = lk_cuda(main_kpts)
anchor_flow = lk_cuda(anchor_kpts)
buffer_flow = lk_cuda(buffer_kpts)

# 优化后：1 次 GPU API 调用后拆分；先确认批量处理与原调用语义等价
all_kpts = np.concatenate([main_kpts, anchor_kpts, buffer_kpts])
all_flow = lk_cuda(all_kpts)
main_flow, anchor_flow, buffer_flow = split(all_flow, splits)
```

**检查清单**：
- [ ] 是否有连续多次 GPU 调用可合并，或存在可移除的多余 CPU 卸载钩子？
- [ ] CPU↔GPU 数据传输是否必要？最坏长序列 KV 缓存峰值是否留在安全显存上限内？
- [ ] 多卡/多云溢出是否严格保持数值等价，且已安装进程内自动关机保险与预算硬上限？
- [ ] 延迟、吞吐、功率与能耗对照基准是否严格独占单卡运行？

## 7. 三段耗时拆分与 `SOTA` 参数适用范围表模板

### 三段耗时与规模缩放汇报格式

| 问题规模 | 一次性预热 | 单样本预处理/特征提取（占比） | 单样本纯模型推理（占比） | 端到端中位数 / P95 | 端到端加速比 vs 纯推理加速比 |
|---|---|---|---|---|---|
| 小规模实例 | `t_warm` | `t_pre` (`p%`) | `t_inf` (`q%`) | `t_e2e` / `t_p95` | `S_e2e×` / `S_inf×` |
| 大规模实例 | `t_warm` | `t_pre` (`p%`) | `t_inf` (`q%`) | `t_e2e` / `t_p95` | `S_e2e×` / `S_inf×` |

### `SOTA` / 最优结论参数适用范围表

| 维度 | 必须披露的内容 |
|---|---|
| 支持变化的参数区间 | 列出训练与验证覆盖的精确参数范围及单位 |
| 固定未参与训练的参数 | 列出保持常数、变更后可能失效的模型或环境参数 |
| 覆盖与缺失的下游输出 | 明确已支持的下游物理量/业务指标与尚未覆盖的输出项 |
| 版本与联调区分 | 明确区分实测峰值版与受管默认版、单模块指标与端到端联调指标 |
| 泛化分级与回退条件 | 给出分布内、跨规模与跨因子留出误差分级及超界预警回退策略 |
