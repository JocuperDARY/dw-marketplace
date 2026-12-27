# DW Marketplace

面向 AI 编程客户端的开发流程技能、GPT 持续子智能体桥接与 DeepSeek Harness 任务委派仓库。

## 插件

| 插件 | 版本 | 说明 |
|------|------|------|
| [development-workflow](./plugins/development-workflow/) | 6.3.3 | 按任务风险分级执行诊断、规划、实现、验证、协作与交付检查，适配各受支持宿主客户端，含 16个 Skill（1个总纲 + 15个子 Skill）、5 个 hook 事件与 8 组规则 |
| [gpt-bridge](./plugins/gpt-bridge/) | 6.0.0 | 面向多种 MCP 客户端的持续 GPT 子智能体桥接，支持工作区发现、独立写域、后台切号、配额断点续接、`taskKey` 与 `thread/fork` 分叉 |
| [deepseek-harness-bridge](./plugins/deepseek-harness-bridge/) | 6.0.0 | Codex MCP 插件：通过官方 SDK 管理持续 DeepSeek Flash 工作者，支持持久约束、运行中通信与并行等待 |

## 当前版本与更新日志

- **development-workflow 6.3.3**：安装器会列出由外部工具管理的技能，默认拒绝覆盖或删除这些技能的本地副本。会话启动时分别提示如何更新托管技能和独立技能。方法论总纲仍为 [v3.22](./plugins/development-workflow/skills/development-workflow/SKILL.md)。
- **gpt-bridge 6.0.0**：从本版起采用 [MIT + No Capture License](./plugins/gpt-bridge/LICENSE)（`MITNC-1.1`）。MCP 工具与会话恢复方式不变。
- **deepseek-harness-bridge 6.0.0**：从本版起采用 [MIT + No Capture License](./plugins/deepseek-harness-bridge/LICENSE)（`MITNC-1.1`）。MCP 工具与 protocol 4 契约不变。
  - Windows 沙箱中的 PowerShell 可分别保存子进程的标准输出和错误输出。并发操作遇到短暂的锁文件或读取冲突时，桥接插件会有限次重试。

完整历史发版记录见 [CHANGELOG.md](./CHANGELOG.md)，方法论演进记录见 [plugins/development-workflow/skills/development-workflow/references/changelog.md](./plugins/development-workflow/skills/development-workflow/references/changelog.md)。

## 快速安装

### Claude Code Marketplace

在 `~/.claude/settings.json` 的 `extraKnownMarketplaces` 中添加：

```json
"dw-marketplace": {
  "source": { "repo": "JocuperDARY/dw-marketplace", "source": "github" }
}
```

然后执行安装（旧版 `development-workflow-skill@development-workflow-skill-marketplace` 用户同步将 `extraKnownMarketplaces` 源替换为 `JocuperDARY/dw-marketplace` 并把 `enabledPlugins` 键替换为 `development-workflow@dw-marketplace`）：

```bash
/plugin install development-workflow@dw-marketplace
/plugin install gpt-bridge@dw-marketplace
```

### Antigravity 伴生安装与同步

使用 CC Switch 时，请在 CC Switch 中更新技能。以下命令预览伴生安装计划。核对 `ccSwitchManagedSkills` 后追加 `--execute`，即可刷新 hooks 和 rules，保留现有技能副本。完成后重启客户端。

```bash
npm --prefix plugins/development-workflow run install:antigravity '--' --skills-mode companion
```

自行管理全部技能时，追加 `--sync-companion-skills` 可预览同步差异，确认后再加 `--execute`。只要 CC Switch 管理其中一项技能，安装器就会拒绝同步和 `--dedupe-loose-skills` 清理操作。同步命令会处理全部 16 项。混合使用时，请在 CC Switch 中更新托管技能，手动更新独立技能。仅在接受本地副本与 CC Switch 不一致时，才显式加上 `--allow-cc-switch-drift`。

### gpt-bridge MCP 配置与协作插件

```bash
node /path/to/gpt-bridge/index.js --mcp-config --client generic
node /path/to/gpt-bridge/index.js --mcp-config --client vscode --default-cwd /path/to/project
node /path/to/gpt-bridge/index.js --print-mcp-config --client codex
```

支持输出 `generic`、`claude`、`codex`、`cursor`、`vscode`、`windsurf`、`gemini` 与 `antigravity` 八种客户端配置；将生成项合并到客户端配置并重启 MCP 服务后，先运行 `gpt_doctor` 核对实时能力。单工作树仅允许一名 `mode: "rw"` 写者，并发只读审查使用 `mode: "ro"`；详细参数与非 MCP 调用方式见 [plugins/gpt-bridge/README.md](./plugins/gpt-bridge/README.md) 与 [plugins/deepseek-harness-bridge/README.md](./plugins/deepseek-harness-bridge/README.md)。

## 验证与证据边界

```bash
npm --prefix plugins/development-workflow run check:skills
node plugins/development-workflow/skills/dw-tooling/scripts/check-delivery.js --strict-warn README.md
npm --prefix plugins/development-workflow run test:hooks:fast
npm --prefix plugins/development-workflow test   # Windows 完整套件；非 Windows 主机按平台套件与显式 POSIX 后端分开执行
npm --prefix plugins/gpt-bridge ci && npm --prefix plugins/gpt-bridge test
npm --prefix plugins/deepseek-harness-bridge ci && npm --prefix plugins/deepseek-harness-bridge test && npm --prefix plugins/deepseek-harness-bridge run test:package   # 需 Node.js 24.18+
```

- **恢复依据（铁律 B6）**：可逆源码修改通过 Git 历史与 diff 追踪；无法从历史或现有副本恢复的独有未提交内容先在 `artifacts/archive/backups/<backup_run_id>/` 保存字节快照与 `SHA256SUMS`，再按影响面完成复核。
- **平台命令边界**：`TaskResourceManager` 与面向生产调用的 Windows 命令适配器通过 Job Object 提供真实启动、观察、停止及 Job 内后代回收（缺少所需沙箱、辅助程序或授权时标为 `NOT_RUN` 或 `HOLD`）；POSIX 进程组后端需显式传入选项与 Python 解释器（未启用时外部命令保持 `HOLD`），且不覆盖另起会话、另起进程组或外部服务衍生的后代，无法确认回收时保留 `unknown`。
- **证据状态语义**：`IMPLEMENTED`、`PASS_STATIC`、`PASS_FOCUSED`、`VERIFIED`、`VERIFIED_DEGRADED`、`UNVERIFIED`、`NOT_RUN`、`FAIL` 与 `HOLD` 严格区分代码写入、静态检查、焦点测试、运行时读回与未运行/暂缓状态，离线合成夹具与静态检查不代替真实宿主加载与付费模型实测。

## 许可

本仓库按目录适用不同源码可用协议，详见根目录总纲 [LICENSE](./LICENSE)、商标与归属声明 [NOTICE](./NOTICE) 以及贡献者再授权协议 [CONTRIBUTING.md](./CONTRIBUTING.md)：

| 目录 / 插件 | 协议 | SPDX 标识 | 正文与声明 |
| --- | --- | --- | --- |
| 仓库全部第一方文件默认适用（含 `plugins/development-workflow/**`、根目录、`.claude-plugin/**` 与共享配置文档，下述目录例外） | Development Workflow Source-Available License 1.0（`No-Claude` 排除 + 累计 `10,000 USD` 免授权商业营收上限） | `LicenseRef-DW-SAL-1.0-10K` | [LICENSE](./plugins/development-workflow/LICENSE) / [NOTICE](./plugins/development-workflow/NOTICE) |
| `plugins/gpt-bridge/**`（目录优先例外） | MIT + No Capture License (`MITNC-1.1`) | `LicenseRef-MITNC-1.1` | [LICENSE](./plugins/gpt-bridge/LICENSE) / [NOTICE](./plugins/gpt-bridge/NOTICE) |
| `plugins/deepseek-harness-bridge/**`（目录优先例外） | MIT + No Capture License (`MITNC-1.1`) | `LicenseRef-MITNC-1.1` | [LICENSE](./plugins/deepseek-harness-bridge/LICENSE) / [NOTICE](./plugins/deepseek-harness-bridge/NOTICE) |

第三方外部依赖（见 `package-lock.json` 与 `npm-shrinkwrap.json`）继续适用其各自上游许可证。此前按 `Apache-2.0` 发布的版本（`development-workflow` 早于 `6.0.0`、两个桥接插件早于 `5.0.0`）继续适用 `Apache-2.0`。`gpt-bridge` `5.0.0`–`5.2.1` 和 `deepseek-harness-bridge` `5.0.0` 继续适用发布时的 `MITNC-1.0`。向本仓库提交贡献须遵循 [CONTRIBUTING.md](./CONTRIBUTING.md) 中的分目录对外许可与再授权条款。
