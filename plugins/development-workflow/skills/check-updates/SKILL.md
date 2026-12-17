---
name: check-updates
description: "Use when 用户要求检查、比较或排查 Claude Code、Codex、Antigravity、MCP、Plugins、Skills、CodeGraph 或 OpenSpec 的本地版本、注册状态、项目状态或可用更新 (read-only CLI, MCP, skill, and index health/update audit)."
---

# 工具版本与更新检查（Environment & Registry Audit）
> **定位（L4）**：检查工具版本、注册状态和可用更新，不自动升级。
> **Scope**: Audit versions, registrations and updates without upgrading tools.

按 [development-workflow](../development-workflow/SKILL.md) 检查编程环境。脚本默认开启远程检查，在外部命令可用时联网查询 npm 注册表。它读取本地配置、版本缓存、安装目录和受控命令输出，不安装或升级工具，不修改配置。默认会保存报告。

## 适用范围

| 组件 | 检查内容与限制 |
|---|---|
| Claude Code | 命令行版本、用户插件配置条目数、插件缓存和 MCP 配置摘要 |
| Antigravity | 从 `~/.gemini/config/` 和工作区 `.agents/` 读取 `mcp_config.json`、插件目录与插件内的 MCP 登记，统计本地技能，检查 DW 整包的主要文件。只读文件，不启动额外命令，不读取全局 `config.json`，未验证界面开关或运行时加载 |
| MCP 服务 | 用户、当前项目和已启用插件中支持的配置来源。`configured` 只表示已登记，未验证连接或实际调用 |
| CodeGraph | 命令行与 npm 全局包、Claude、Codex 和 Antigravity 的 MCP 注册、项目 `.codegraph/` 与全局索引目录。分别判断安装、注册与索引状态 |
| OpenSpec | 命令行与 npm 全局包、项目 `openspec/`、`openspec-mcp` 和 MCP 注册。缺少项目目录通常表示尚未采用 |
| Codex | 独立检查 `codex --version`、npm 包、`~/.codex/config.toml`、`version.json`、MCP 名称及技能和规则目录 |
| 技能 | 统计 CC Switch、Claude 和 Codex 技能目录，不逐项查询技能或 MCP 服务的远程版本 |

## 执行流程

### 1. 选择入口

主入口 `scripts/check-updates.js` 复用插件内的配置清单模块，无需额外 npm 依赖。Claude Code 设置了 `CLAUDE_PLUGIN_ROOT` 时可在 PowerShell 中运行以下命令。Antigravity 可从插件根目录运行 `node ./skills/check-updates/scripts/check-updates.js --project-path <projectDir>`。

```powershell
node "$env:CLAUDE_PLUGIN_ROOT/skills/check-updates/scripts/check-updates.js"
```

从本仓库根目录运行时使用以下路径。

```powershell
node "./plugins/development-workflow/skills/check-updates/scripts/check-updates.js"
```

默认报告目录为 `~/.claude/scripts`，每份 JSON 报告以唯一文件名独占创建。`scripts/check-updates.ps1` 兼容旧调用，将参数转交给 Node。

| Node 参数 | PowerShell 参数 | 用途 |
|---|---|---|
| `--project-path` | `-ProjectPath` | 指定项目目录 |
| `--no-remote` | `-NoRemote` | 跳过远程 npm 更新查询 |
| `--no-report` | `-NoReport` | 不保存报告 |
| `--report-directory` | `-ReportDirectory` | 指定报告目录 |
| `--command-timeout-sec 60` | `-CommandTimeoutSec 60` | 设置每条命令的超时，另留有限的启动与清理时间 |

### 2. 仅本地检查（Local-Only）

用户要求离线、环境无联网权限或需要离线排障时，加 `--no-remote`。旧参数 `-CheckRemote` 仅为兼容保留。若还要避免写报告，同时加 `--no-report`。

```powershell
node "$env:CLAUDE_PLUGIN_ROOT/skills/check-updates/scripts/check-updates.js" --no-remote --no-report
```

此组合仍可在 Windows 上执行受控的本地版本命令。单独使用 `--no-report` 不会关闭远程查询。

### 3. 确认平台限制

- Windows 10 / Server 2016 及以上由 `scripts/bounded-command-windows.ps1` 管理外部命令。通过 `STARTUPINFOEX` 和 `PROC_THREAD_ATTRIBUTE_JOB_LIST` 在挂起创建时绑定私有 Job Object，再恢复执行。见 [Microsoft UpdateProcThreadAttribute 文档](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-updateprocthreadattribute)。
- Windows 限制单条命令的时间和输出量。正常结束或超时后，回收仍属该 Job 的后代并核对活跃进程数为零。后端异常退出时由关闭句柄时终止作业的机制处理。
- 无法确认归属或回收时，记录含 `HOLD` 原因的 `WARN`。禁止先启动再分配作业，也不按名称或 PID 扫描终止。此后端仅用于检查工具，不代表完整的 `TaskResourceManager` 适配器。
- POSIX 默认只审计本地文件和配置。CLI、pip 和 npm 外部命令保留 `HOLD`。启用受限进程组须同时指定 `--posix-process-group --python-path /absolute/path/to/python3`，解释器路径必须是绝对路径。Windows 拒绝 POSIX 参数。禁止使用 `--portable-direct`。
- POSIX 后端准备失败、控制或回收证据不全、超时、输出超限或无法确认执行范围时，停止后续外部命令，继续本地文件审计。普通非零退出码由各检查项解释。
- POSIX 只能确认受管进程组内的回收情况，脱离进程组的后代标为 `UNVERIFIED`。Linux 和 macOS 分别记录原生验收结果，模拟测试单列。

## 结果判读

| 状态 | 含义和处理 |
|---|---|
| `OK` | 对应检查通过。注明依据是安装、注册还是缓存 |
| `UPDATE` | 发现可用更新，列出当前版本和候选版本，不执行升级 |
| `WARN` | 说明超时、远程失败、缓存过期、未注册或命令受限等缺口 |
| `INFO` | 提供背景，例如项目未初始化或未建索引 |
| `MISSING` | 未找到组件，说明是否影响用户要用的能力 |
| `ERROR` | 检查异常，先核对权限、配置格式和命令可执行性 |

先报 `ERROR` 和需处理的 `WARN`，再列 `UPDATE`、CodeGraph、OpenSpec 与 Codex 的状态，最后给报告路径或注明未保存。区分实时查询和缓存，未查到结果时不要断言已是最新版。

终端和报告仅保留组件名、格式合规的有限版本号、路径存在性、注册状态与受控原因。禁止输出配置中的 `env`、令牌、API 密钥、认证文件内容、原始命令输出或底层异常。区分超时、输出超限、无效日期、执行失败和后端 `HOLD`。

相关技能见 [dw-tooling](../dw-tooling/SKILL.md)、[dw-verification](../dw-verification/SKILL.md) 和 [dw-wrapup](../dw-wrapup/SKILL.md)。
