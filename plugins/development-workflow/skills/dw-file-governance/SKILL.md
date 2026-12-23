---
name: dw-file-governance
description: "Use when 规范项目目录分类、分配或回收临时工作区、清理根目录杂物、对可复算大产物做无损脱水归档、或核验产物完整性与空间账本 (workspace path gate, taxonomy, TempLease1, lossless dehydration, and cold archive)."
---

# 工作区文件治理与无损归档（Workspace Governance & Lossless Archival）
> **定位（L4）**：管理文件落点、临时目录、可恢复清理和归档。
> **Scope**: Govern paths, temporary leases, recoverable cleanup and archival.

新建文件、分配临时目录、清理根目录、盘点空间或归档实验结果时，先确认哪些内容必须保留。可复算的大文件可用重建清单替代，称为“脱水”。已完成且需要原样保留的批次可封存为冷归档。
首次写入前核查隔离工作树来源、分支与子模块边界；清理前盘点被忽略的独有目录，去向未明即 `HOLD`，见 [目录与临时区](references/temp-and-directory-governance.md)。

## 四项硬原则

1. **先确认位置。** 持久文件放在 `--repo-root` 内或 `--allow-external-prefix` 明确允许的目录下。拒绝控制字符、Windows 保留设备名（`CON`、`PRN`、`AUX`、`NUL`、`COM1..9`、`LPT1..9`）、越界符号链接和 NTFS 重解析点。
2. **按用途存放。** 根目录只放项目入口和声明配置。源码、测试、脚本、文档和运行结果按下表分类，受保护基线单独保留。
3. **清理前列出保护对象。** 动态保护集合 `ProtectedSet` 包括 Git 跟踪文件、`SHA256SUMS` 或 `*.sha256` 引用的文件、`templates/**` 与脱水保留项。清理、脱水和封存都要保留 JSON 收据和校验记录。
4. **证明可恢复后再释放空间。** 临时目录限系统临时区（`os`）或 Git 已忽略的仓库临时区（`repo`），通过 `TempLease1` 记录归属。运行数据、重建包（`DehydratedBundle1`）和冷归档（`ArchiveManifest1`）分开管理。

## 命令与检查范围

从本技能目录调用 [workspace_governance.py](scripts/workspace_governance.py)。工程师或代理负责判断业务价值、授权范围、归档批次和复算标准。确定性复算用 `deterministic_recompute`，已验证的容差内复算用 `verified_tolerance_recompute`。

| 子命令 | 检查或操作 |
|---|---|
| `check-path` | 检查路径范围、保留名、控制字符、根目录杂物、重解析点与临时目录位置。 |
| `alloc-temp` | 原子写入 `.dw-temp-lease.json`。可用 `--slot-path` 绑定工作目录。`--tier repo` 要求 Git 已忽略 `.tmp/`，否则退出码为 2。 |
| `reclaim-temp` | 核对 PID 与进程启动时间，防止误认复用的 PID。活跃目录标为 `HOLD_ACTIVE`。不沿目录联接删除目标。 |
| `audit` | 列出保护集合，以 `(st_dev, st_ino)` 去重统计物理占用。`--check` 用退出码报告问题。 |
| `dehydrate` | 六项前置检查任一失败即停止，退出码为 2，不删除文件。检查打开的句柄与完整命令行冲突。传入 `--leases-dir` 时按工作目录核对租约并隔离自身及祖先进程。 |
| `verify-bundles` | 核验 `dw-dehydrated-bundle.json` 和 `mph-dehydrated-bundle.json`，检出篡改时退出码为 1。 |
| `archive-index` | 封存 `ARCHIVE-MANIFEST.json` 和 `SHA256SUMS`，禁止覆盖。`--verify` 检查内容变化和额外文件。 |

## 八类目录分类表

| 类别 | 典型路径 | Git 策略 | 使用规则 |
|---|---|---|---|
| 1. 根目录声明 | `README.md`、`pyproject.toml`、`.gitignore` | 跟踪 | 不放日志、临时文件或大型二进制结果 |
| 2. 核心源码 | `src/`、`lib/`、`packages/` | 跟踪 | 只放源码，修改后运行相应测试 |
| 3. 自动化测试 | `tests/`、`test/` | 跟踪 | 临时夹具用 `tmp_path` 或 `alloc-temp`，结束后回收 |
| 4. 工具与脚本 | `tools/`、`scripts/` | 跟踪 | 命令行工具支持 `--dry-run` 和 `--json` |
| 5. 配置与模板 | `config/`、`templates/` | 跟踪 | 禁止自动清理模板 |
| 6. 文档与决策 | `docs/` | 跟踪 | 保留长期有用的规范、设计与验证记录 |
| 7. 临时运行区 | `<os_tempdir>/<scoped>/`、`.tmp/<run_id>/` | 忽略 | 用 `alloc-temp` 领取租约，不随意指定盘符 |
| 8. 产物与归档 | `artifacts/`、`artifacts/archive/` | 按策略忽略或外存 | 用 `SHA256SUMS` 保护，按需脱水或封存 |

## 三类产物生命周期与清理前置

1. **不可变历史证据。** 已验证批次、校验清单和封存回执只读。新运行或新容差用新版本目录。单位错误追加勘误（`ERRATA`）。
2. **持续维护的交付物。** 主报告、页面和计划原地更新，用 Git 记录差异。仅在文件被锁定（`PermissionError` 或 `EBUSY`）时另存 `_revN`，在回复首行给出路径、字节数和 SHA-256。解锁后回写并核对主文件，再移除副本。进程归属不明时遵守 `unknown_hold_no_kill`。
3. **临时草稿与外部参考。** 跨目录清理前确认范围。删除预览前检查独立批注文件、内嵌批注与交接引用，确认无活跃引用并修复断链。删除外部参考前确认全仓无运行时导入，核心测试必须通过，不得靠 `pytest.skip` 跳过。

## 五步治理闭环

1. **盘点。** 运行 `python -B scripts/workspace_governance.py audit --repo-root <repo> --json`，核对逻辑与物理占用、保护对象、根目录杂物、孤立临时区和可复算文件。
2. **预演。** 对回收、脱水或封存先用 `--dry-run --json`，核对路径与预计释放字节数。
3. **核实。** 回收前排除活跃进程，脱水前保存 `status` 为 `VERIFIED` 的重建验证 JSON，封存前确认批次已停止写入。
4. **执行。** 明确传入 `--execute`，按操作保存收据、`dw-dehydrated-bundle.json`、`DEHYDRATION-RECEIPT.json`、`ARCHIVE-MANIFEST.json` 和 `SHA256SUMS`。
5. **复核。** 运行 `verify-bundles`、`archive-index --verify` 和 `audit --check`。全部退出码为 0，且确认受保护文件和外部挂载目标未被误删后，附本次 JSON 结果、清单路径和校验摘要。

## 相关规范

- [目录与临时区](references/temp-and-directory-governance.md) · [无损脱水与冷归档](references/lossless-dehydration-and-archival.md)
- 受管后台进程、子租约配额和资源账本见 [dw-collaboration](../dw-collaboration/SKILL.md) 与 [resource-lifecycle.md](../dw-collaboration/references/resource-lifecycle.md)。
- [dw-wrapup](../dw-wrapup/SKILL.md) · [dw-tooling](../dw-tooling/SKILL.md) · [development-workflow](../development-workflow/SKILL.md)
