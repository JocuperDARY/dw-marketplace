# 临时工作区与目录治理规范

> 返回总览：[SKILL.md](../SKILL.md) | 确定性 CLI：[workspace_governance.py](../scripts/workspace_governance.py) | 租约模式：[TempLease1.schema.json](schemas/TempLease1.schema.json)

本文档说明 `dw-file-governance` 对路径边界、八类目录布局、双层临时目录租约、安全回收及空间审计的具体执行细则。

## 隔离工作树的来源与回收

1. 首次写入前，从任务分配记录取得目标工作树、所属仓库、分支和预期起始提交。到实际写入位置运行 `git rev-parse --show-toplevel` 和 `git branch --show-current`，逐项核对真实路径与分支归属；分支同名不足以证明路径正确。
2. 用 `git rev-parse --show-superproject-working-tree` 辨认子模块边界。主仓、子模块和目标隔离工作树各有根目录，不能把前两者误作已分配的工作树；若任务确在子模块内，单独核对该子模块的工作树和提交。
3. 用 `git merge-base --is-ancestor <预期起始提交> HEAD` 核验起始提交为当前分支的祖先（含自身），再核查此后提交与合并记录以排除意外分叉。来源无法核实、核对不匹配或发现意外分叉时保持 `HOLD`，不擅自切换分支或重置现场。
4. 清理工作区或删除分支前，在目标工作树运行 `git status --short --untracked-files=all --ignored` 盘点暂存及未暂存改动、未跟踪文件和忽略项，另查 `.gitignore` 内独有草稿与日志目录；逐项核对独有内容的保留位置或可读副本，去向未确认即 `HOLD`，核实归属、合入状态与清理授权后才可回收。

## 1. 路径边界校验（`check-path`）

在脚本写入持久化产物、临时文件或外部目录前，调用 `check-path` 获取确定性判定：

```bash
python -B scripts/workspace_governance.py check-path \
  --repo-root <REPO_ROOT> \
  --target <TARGET_PATH> \
  --intent persistent|temp|external \
  [--allow-external-prefix <ALLOWED_DIR>] \
  --json
```

代码强制拦截以下违规项（命中任一项返回退出码 `1`，并在 `violations[]` 中给出机器可读 `code`）：

| 违规码 | 触发条件 | 修复方向 |
|--------|----------|----------|
| `CONTROL_CHAR` | 路径含 ASCII 控制字符（`< 0x20` 或 `0x7F`） | 清洗文件名，只保留可打印安全字符 |
| `RESERVED_DEVICE_NAME` | 任一路径段主干命中 `CON`/`PRN`/`AUX`/`NUL`/`COM1..9`/`LPT1..9`（忽略大小写与扩展名） | 重命名路径段，添加业务前缀 |
| `OUTSIDE_REPO_ROOT` | `--intent persistent` 逃逸 `--repo-root` 且未命中 `--allow-external-prefix` | 移回仓库规范目录或显式声明外部前缀 |
| `REPARSE_OR_SYMLINK_ESCAPE` | 目标或其父路径包含符号链接/Windows 重解析点（`0x400`）并指向允许边界外 | 改为真实目录或显式授权目标 |
| `ROOT_CLUTTER` | 仓库根目录直属文件匹配 `*.tmp`/`*.bak`/`*.log`/`*.out`/`.tmp*`/`_scratch*`/`tmp_*`/`*.vtk`/`*.hdf5`/`*.bin`/`*.pt`/`*.ckpt`/`*.npz`（含遗留二进制重型产物） | 移入 `artifacts/`、`.tmp/<run_id>/` 或专用子目录 |
| `ADHOC_TEMP_PATH` | 使用盘符临时目录（如 `C:\Temp`、`D:\tmp`、`/tmp_work`）、同级 `../tmp*` 或 `Desktop` | 改用 `alloc-temp` 签发的 `os` 或 `repo` 层路径 |
| `BARE_TEMP_PATH` | 在 `<os_tempdir>` 或 `.tmp/` 根下直接平铺裸文件，缺少隔离运行子目录 | 使用 `<base>/<scoped_subdir>/...` |
| `INVALID_TEMP_LOCATION` | `--intent temp` 指向既不在 `<os_tempdir>` 也不在 `<repo_root>/.tmp/` 的路径 | 改用 `alloc-temp` 分配合规临时子目录 |
| `EXTERNAL_NOT_ALLOWLISTED` | `--intent external` 未命中任何 `--allow-external-prefix` | 显式传入获授权的 `--allow-external-prefix` |
| `REPO_TMP_NOT_GITIGNORED` | `--intent temp` 指向 `.tmp/` 但 `.tmp/` 未被 Git 忽略 | 先在 `.gitignore` 中添加 `.tmp/` 并确认生效 |
| `INVALID_REPO_ROOT`（`exit 2`） | `--repo-root` 缺失、非目录或含控制字符 | 传入真实存在的仓库根目录路径 |

## 2. 双层临时目录分配（`alloc-temp`）

```bash
python -B scripts/workspace_governance.py alloc-temp \
  --repo-root <REPO_ROOT> \
  --tier os|repo \
  --task <TASK_SLUG> \
  --owner <OWNER_ID> \
  [--pid <PID>] \
  [--ttl-sec 14400] \
  [--project <PROJECT_SLUG>] \
  [--slot-path <REPO_SLOT_DIR>] \
  --json
```

临时目录按生命周期与可见性需求分为两层：

1. **`--tier os`（默认推荐）**：在操作系统临时目录（`tempfile.gettempdir()`）下创建 `<project>-<YYYYMMDDTHHMMSSZ>-pid<pid>-<nonce8>-<task>`。适合单元测试、编译缓存、中间转码等无需驻留仓库卷的工作负载。
2. **`--tier repo`（同卷大 I/O 场景）**：在 `<repo_root>/.tmp/` 下创建同命名格式目录。执行前强制校验 `git check-ignore -q .tmp/probe`（无 `.git` 时回退解析 `.gitignore`）；若 `.tmp/` 未被忽略，脚本立刻以退出码 `2` 失败且零创建。
3. **可选槽位绑定（`--slot-path <DIR>`）**：当在 `.tmp/` 或系统临时目录中分配的租约需要参与 `dehydrate --leases-dir` 的槽位级兄弟背书时，须通过 `--slot-path` 绑定至仓库内 `.tmp/` 之外的真实、无重解析点槽位目录（写入可选字段 `associated_slot_path`；非法路径返回 `INVALID_SLOT_PATH` 且 `exit 2`）。
4. **内存缓冲溢出目录绑定（Spooled Spillover Binding）**：对未知大小流使用带硬阈值溢出保护的缓冲文件（如 Python `tempfile.SpooledTemporaryFile(max_size=..., dir=<lease_dir>)`）时，必须将 `dir` 显式指向 `alloc-temp` 签发的 `os` 或 `repo` 租约子目录，避免溢出文件落入系统裸临时根触发 `BARE_TEMP_PATH` 或脱离 `reclaim-temp` 生命周期。当多进程 Worker 写入溢出文件时，必须满足其一：① 将溢出目录租约绑定至**该 Worker 自身的 PID**（`alloc-temp --pid <worker_pid>`）；或 ② 确保持有租约的父进程一直存活，直至所有 Worker 关闭其 `SpooledTemporaryFile` 后再执行回收——因为 `reclaim-temp` 依据租约记录的 PID 判定进程存活性，若父进程先于 Worker 退出，活跃 Worker 仍在使用中的溢出目录可能被判定为死亡进程租约而提前清除。

分配成功后，脚本原子写入 `.dw-temp-lease.json`，结构遵循 [TempLease1.schema.json](schemas/TempLease1.schema.json)：

- `schema`: `"dw-temp-lease-v1"`，`schema_version`: `1`
- `pid` 与 `process_start_token`：记录绑定进程 PID 与跨平台进程启动时间令牌（Windows 通过 `OpenProcess` + `GetProcessTimes` 获取 `win-ft:<filetime64>`；Linux 读取 `/proc/<pid>/stat` 第 22 字段 `linux-st:<starttime>`；macOS 在 `LC_ALL=C` 下回退 `ps -o lstart=`）。
- `associated_slot_path`（可选）：经 `--slot-path` 校验并规范化的绑定槽位绝对路径。
- `lease_sha256`：去除该字段后的规范 JSON（`sort_keys=True`、紧凑分隔符、UTF-8）的 SHA-256 摘要，防止租约篡改。

> **层级边界**：上述 `.dw-temp-lease.json`（`TempLease1`）适用于普通单任务及跨项目临时目录治理；当多智能体协作需要受管子租约配额（软/硬字节上限）、磁盘低水位门控及 `ResourceLedger1` 绑定时，转用 [resource-lifecycle.md](../../dw-collaboration/references/resource-lifecycle.md#temporary-allocation-manifest) 中的 `TemporaryAllocationIdentity2` 协议。

## 3. 安全回收与重解析点断路器（`reclaim-temp`）

```bash
# 先干跑检查
python -B scripts/workspace_governance.py reclaim-temp --repo-root <REPO_ROOT> [--scan-os-temp --project <PROJECT_SLUG>] --grace-sec 600 --json
# 确认后执行回收并落盘收据
python -B scripts/workspace_governance.py reclaim-temp --repo-root <REPO_ROOT> [--scan-os-temp --project <PROJECT_SLUG>] --grace-sec 600 --execute --receipt-out <RECEIPT.json> --json
```

回收判定严格遵守以下防误删不变量：

- **活跃进程绝对保留（`HOLD_ACTIVE`）**：若租约绑定的 PID 当前存活且 `process_start_token` 匹配，即使已超过 `ttl_sec` 也绝不删除。
- **损坏租约保留（`HOLD_INVALID_LEASE`）**：若 `.dw-temp-lease.json` 的 `lease_sha256` 校验不通过，默认保守保留不误删。
- **PID 复用识别（`RECLAIM_PID_REUSED`）**：若 PID 存活但 `process_start_token` 与租约记录不一致，说明原进程已退出且操作系统复用了该 PID，允许回收。
- **死亡进程即时可回收（`RECLAIM_DEAD_PID`）**：若 PID 已退出（含 Windows 非 `STILL_ACTIVE` 句柄和 Linux `Z` 僵尸态），标记为可回收。
- **无租约目录宽限期（`--grace-sec`，默认 600 秒）**：`.tmp/` 内无有效租约的目录仅在修改时间超过宽限期时回收（`RECLAIM_UNLEASED_EXPIRED`），宽限期内保留（`HOLD_GRACE_PERIOD`）。开启 `--scan-os-temp` 时仅处理含有效本仓库/本项目租约的目录（可配合 `--project` 精确限定），跳过系统临时目录中的其他文件。
- **重解析点断路器（`RECLAIM_LINK_ONLY` / `HOLD_REPARSE_OS`）**：递归清理前对每一级目录项调用 `os.lstat`，命中符号链接或 Windows Junction（`0x400` / `mklink /J`）时，在 `repo` 层超过宽限期仅解除链接本身（`RECLAIM_LINK_ONLY`：Windows 调用 `os.rmdir`，POSIX 调用 `os.unlink`），在 `os` 层一律跳过保留（`HOLD_REPARSE_OS`），绝不进入外部目标目录，确保挂载的外部数据零损失。

## 4. 空间与健康审计（`audit`）

```bash
python -B scripts/workspace_governance.py audit \
  --repo-root <REPO_ROOT> \
  --large-file-mb 50 \
  --orphan-grace-sec 600 \
  [--json-out <AUDIT_REPORT.json>] \
  --check --json
```

- **动态 `ProtectedSet`**：自动汇总非临时区 `SHA256SUMS`/`*.sha256`/`*.sha256.txt` 清单及其引用文件（支持两列、`*` 二进制前缀与三列 `sha256 size path`）、`git ls-files` 已跟踪文件、`templates/**`、`--protected-glob` 匹配文件，以及有效脱水包中的保留证据文件。
- **逻辑与物理双维度空间统计及内存归因**：同时报告 `logical_bytes` 与按 `(st_dev, st_ino)` 去重的 `physical_bytes` 及硬链接去重节省字节数，单位严格区分二进制（`GiB`/`MiB`）与十进制（`GB`/`MB`）；排查宿主机高内存占用时，将进程活跃常驻物理内存（RSS）与可由操作系统随时回收的文件页缓存（`SystemCache`）拆分统计，避免将系统缓存误判为进程泄漏。
- **已脱水目标豁免**：当某历史 `SHA256SUMS` 引用的大文件已登记在有效 `dw-dehydrated-bundle.json` 或 `mph-dehydrated-bundle.json` 的脱水目标列表中时，不计入 `broken_integrity_refs`。
- **`--check` 退出码**：当且仅当 `root_clutter`、`broken_integrity_refs`、`unignored_large_untracked` 均为 0 且（若 `.tmp/` 存在）`.tmp/` 已被 Git 忽略时返回 `0`，否则返回 `1`。

## 5. 过期预览草稿、外部参考目录清理与三类产物生命周期

- **三类互斥产物生命周期**：
  1. **不可变历史证据（Immutable Evidence）**（已验证批次目录、`SHA256SUMS`、归档回执）：保持只读，新运行写入新版本目录；发现旧指标单位错误时追加勘误记录（`ERRATA`），不改写原始文件。
  2. **常驻权威交付物（Canonical Living Deliverables）**（唯一主报告、主网页、主演示文稿、常驻主计划）：默认原地更新并由 Git 记录差异；仅在捕获系统文件写入锁（`PermissionError` 或 `EBUSY`）时生成 `_revN` 回退副本并在回复首行回报路径、字节数与 SHA-256，解锁后回写主文件并删除 `_revN`，严守 `unknown_hold_no_kill`（绝不强杀未知外部进程）。
  3. **临时草稿与过期预览（Scratch Previews）**：按以下零引用前置条件及时清理。
- **过期预览草稿清理前置**：跨多目录清理先向用户确认清理范围；删除过期预览 HTML 或草稿文件前，逐项核实无活跃内嵌批注侧车文件或文档批注元数据且无活跃交接清单引用，删除后同步修复存活文档中的失效链接。
- **外部参考目录移除前置**：建议移除外部参考代码目录前，全仓检索确认零运行时导入且已采纳逻辑完全内化，配套测试无条件通过；严禁保留 `if not os.path.isdir(...): pytest.skip(...)` 一类存在性跳过语句掩盖删除后的退化。
- **全路径重解析点拦截**：任何目录扫描、备份或清理路径均先执行 `os.lstat` 与 Windows `FILE_ATTRIBUTE_REPARSE_POINT (0x400)` 非遍历检查，禁止穿越联接点或符号链接删除外部目标。
