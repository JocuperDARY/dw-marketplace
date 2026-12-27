# Contributing to DW Marketplace / 贡献指南与再授权协议

感谢您关注并参与 `dw-marketplace`（`https://github.com/JocuperDARY/dw-marketplace`）。在提交任何 Pull Request、补丁、Issue 附件或其他代码与文档贡献前，请仔细阅读本文件的协议范围、贡献者再授权条款（CLA）与提交要求。

Thank you for contributing to `dw-marketplace` (`https://github.com/JocuperDARY/dw-marketplace`). Before submitting any Pull Request, patch, issue attachment, or other code or documentation contribution, please read the licensing scope, Inbound Contributor License and Re-licensing Agreement (CLA), and workflow requirements below.

---

## 1. 分目录许可范围 / Directory-Scoped Licensing

本仓库按目录适用不同源码可用协议，详见根目录 [LICENSE](./LICENSE) 与 [NOTICE](./NOTICE)：

| 目录 / Path | 适用协议 / Applicable License | SPDX 标识 / Identifier |
| --- | --- | --- |
| 仓库全部第一方文件默认适用（含 `plugins/development-workflow/**`、根目录文件、`.claude-plugin/**`、共享脚本、配置与文档，下列目录例外） | Development Workflow Source-Available License 1.0（`No-Claude` 排除 + 累计 `10,000 USD` 免授权商业营收上限） | `LicenseRef-DW-SAL-1.0-10K` |
| `plugins/gpt-bridge/**`（目录优先例外） | MIT + No Capture License (`MITNC-1.1`) | `LicenseRef-MITNC-1.1` |
| `plugins/deepseek-harness-bridge/**`（目录优先例外） | MIT + No Capture License (`MITNC-1.1`) | `LicenseRef-MITNC-1.1` |

各锁文件（`package-lock.json`、`npm-shrinkwrap.json`）中引用的第三方外部依赖包保留其各自上游许可证。此前按 `Apache-2.0` 发布的版本（`development-workflow` 早于 `6.0.0`、两个桥接插件早于 `5.0.0`）继续适用 `Apache-2.0`。`gpt-bridge` `5.0.0`–`5.2.1` 和 `deepseek-harness-bridge` `5.0.0` 继续适用发布时的 `MITNC-1.0`。

Third-party external dependencies referenced in lockfiles (`package-lock.json`, `npm-shrinkwrap.json`) remain governed by their respective upstream licenses. Releases published under the Apache License, Version 2.0 (`Apache-2.0`) before `development-workflow` `6.0.0` or either bridge’s `5.0.0` release retain those terms. `gpt-bridge` `5.0.0`–`5.2.1` and `deepseek-harness-bridge` `5.0.0` remain under the MIT + NO CLAUDE License (`MITNC-1.0`) under which they were distributed.

---

## 2. 外部贡献者许可与再授权协议（CLA）/ Inbound Contributor License & Re-licensing Agreement

> **控制语言声明 / Controlling Language**: 若本贡献者许可与再授权协议（第 2 节与第 3 节）的中英文表述存在任何歧义或不一致，以英文法律条款为准。In case of any discrepancy or ambiguity between the English and Chinese text of this Contributor License and Re-licensing Agreement (Sections 2 and 3), the English text controls.

**English Terms (Controlling)**

All accepted Contributions submitted to this repository are uniformly governed by Sections 2 and 3 of this `CONTRIBUTING.md`. Except where a submission is (i) conspicuously marked in writing as `"Not a Contribution"` at the time of submission, or (ii) governed by a separate bilateral written agreement executed by both you and `JocuperDARY` that expressly supersedes these inbound contribution terms, intentionally submitting any code, skill documentation, ruleset, script, test, configuration, or documentation modification (a `"Contribution"`) to this repository or to any plugin, branch, or issue tracker maintained by `JocuperDARY` constitutes your agreement to the following. Any unilateral attempt to attach additional or restrictive conditions to a submission without such a separate bilateral written agreement does not constitute an accepted Contribution and does not alter existing rights in this repository:

1. **Directory-Scoped Outbound License**: Your accepted Contribution is licensed outbound solely under the applicable `LICENSE` governing the target directory or file to which it is submitted—specifically Part I (`LicenseRef-DW-SAL-1.0-10K`) for Part I directories and Part II (`LicenseRef-MITNC-1.1`) for `plugins/gpt-bridge/**` and `plugins/deepseek-harness-bridge/**`—without any additional terms or conditions. Part I Section 5 never imposes Part I terms onto Part II directories, and submitting a Contribution exclusively to a Part II directory does not subject that Contribution's outbound directory license to Part I's commercial revenue threshold.
2. **Independent Re-licensing Grant to `JocuperDARY`**: In addition, you hereby grant to `JocuperDARY` and its successors and assigns a **perpetual, worldwide, non-exclusive, transferable, sublicensable, royalty-free, irrevocable** copyright and patent license to use, reproduce, modify, prepare derivative works of, publicly display, publicly perform, distribute, commercialize, and **re-license** your accepted Contribution under any license terms chosen by `JocuperDARY`—including without limitation commercial proprietary licenses, paid dual-licensing agreements, enterprise agreements, or any future license version.
3. **Exclusive Commercial Disposition Control**: Ultimate ownership control and commercial re-licensing authority over this repository and its plugins as a whole remains exclusively with `JocuperDARY`. This CLA applies across all first-party paths in this repository, including `plugins/development-workflow/`, `plugins/gpt-bridge/`, `plugins/deepseek-harness-bridge/`, `.claude-plugin/`, and all root repository files.
4. **Precedence of Separate Bilateral Written Agreements**: Nothing herein supersedes or modifies the terms of any separate bilateral written agreement executed by both you and `JocuperDARY` that expressly supersedes these inbound contribution terms regarding your Contributions.

**中文参考条款**

向本仓库提交的一切已接受贡献统一适用本 `CONTRIBUTING.md` 第 2 节与第 3 节。以下两种情形除外。（一）由著作权人（或获授权提交人）在提交时以书面形式显著标明为 `"Not a Contribution"`；或（二）由您与 `JocuperDARY` 双方另行签署并明确取代本入站贡献条款的独立双边书面协议。除上述情形外，您向本仓库（或向著作权人 `JocuperDARY` 维护的任意插件、分支或 Issue 跟踪系统）故意提交任何代码、技能文档、规则集、脚本、测试、配置或文档修改（以下统称“贡献”），即表示您同意下列条款。未经上述独立双边书面协议而单方附加额外或限制性条件的提交不构成已接受的贡献，亦不改变本仓库既有代码的权利归属：

1. **按目标目录适用对外协议**：您的已接受贡献对外仅按所提交目标文件或目录现行的 `LICENSE` 授权，不附加其他限制性条件。Part I 目录适用 `LicenseRef-DW-SAL-1.0-10K`，`plugins/gpt-bridge/**` 与 `plugins/deepseek-harness-bridge/**` 适用 Part II `LicenseRef-MITNC-1.1`。Part I 第 5 节绝不向 Part II 桥接目录施加 Part I 条款，仅向 Part II 目录提交的贡献不会在对外目录协议层面被强加 Part I 的商业营收上限。
2. **向 `JocuperDARY` 独立授予完整再授权权**：您同时就您的已接受贡献向著作权人 `JocuperDARY` 及其继受方、受让人授予一项**永久、全球范围、非独占、可转让、可任意转授权、免版税、不可撤销**的著作权与专利许可，允许 `JocuperDARY` 使用、复制、修改、制作衍生作品、公开展示、公开表演、分发、商业化运营，并**按 `JocuperDARY` 自行选定的任意协议对外再授权**（包括但不限于商业专有协议、付费双许可协议、企业授权协议或未来任何版本的新协议）。
3. **最终商业处置权归属**：本仓库及各插件整体的最终所有权控制与商业再授权处置权全部归 `JocuperDARY` 独占所有。本协议适用于本仓库全部第一方路径（含 `plugins/development-workflow/`、`plugins/gpt-bridge/`、`plugins/deepseek-harness-bridge/`、`.claude-plugin/` 及仓库根目录文件）。
4. **独立双边书面协议优先**：本协议不取代或修改您与 `JocuperDARY` 双方就相关贡献另行签署、且明确取代本入站贡献条款的任何独立双边书面协议。

---

## 3. 原创性与无受排除主体污染承诺 / Originality & No-Excluded-Party Warranty

**English Terms (Controlling)**

By submitting a Contribution, you represent and warrant that:

1. You have full legal authority to submit the Contribution and grant all copyright and patent rights set forth in Section 2, including having obtained any required written authorization from your employer, client, or principal if the Contribution was created within the scope of employment or an engagement.
2. The Contribution is your original work of authorship, or is properly licensed to permit all grants in Section 2 with all required upstream copyright and attribution notices preserved.
3. You are not an `Excluded Party` as defined in the applicable `LICENSE` (Part I Section 10(a) identifies `Anthropic, PBC`, its Affiliates and other specified parties, while Part II Section 2(a) defines the term by conduct under the No Capture provisions), your Contribution is not submitted on behalf of or prepared for the benefit of any Excluded Party, and your Contribution contains no unauthorized third-party proprietary code.

**中文参考条款**

提交贡献即表示您声明并保证：

1. 您拥有提交该贡献及授予第 2 节全部著作权与专利权利的合法权限；若该贡献系职务作品或受雇佣、委托合同约束，您已取得依法或依约所需的雇主、客户或委托方书面授权。
2. 该贡献为您的原创成果，或已按兼容条款取得合法授权足以支持第 2 节全部授权并保留了必要的上游版权与来源声明。
3. 您并非适用 `LICENSE` 中定义的受排除主体（`Excluded Party`，Part I 第 10(a) 节列明 `Anthropic, PBC`、其关联方及其他指定主体，Part II 第 2(a) 节按 No Capture 条款规定的行为界定），您的贡献并非代表受排除主体提交或为其利益准备，且不包含未经授权的第三方专有代码。

---

## 4. 商标与官方归属保留 / Trademarks & Official Branding

`dw-marketplace`、`development-workflow`、`gpt-bridge` 与 `deepseek-harness-bridge` 等项目名称、包标识与官方品牌在其作为商标及官方来源标识的范围内归 `JocuperDARY` 独占所有，详见 [NOTICE](./NOTICE)。提交贡献或分发衍生分支均不授予使用上述标识冒充官方发布或暗示官方背书的权利，但不限制基于技术事实的合理描述性引用。

All project names, package identifiers, and official branding (`dw-marketplace`, `development-workflow`, `gpt-bridge`, `deepseek-harness-bridge`) remain the exclusive property of `JocuperDARY` in their capacity as trademarks and official source identifiers (see [NOTICE](./NOTICE)). Neither submitting a Contribution nor redistributing a fork grants permission to impersonate official releases or imply official endorsement, without restricting reasonable factual descriptive reference.

---

## 5. 提交流程与版本对齐 / Pull Request Workflow & Version Alignment

1. **单次独立变更**：每个 Pull Request 聚焦一项独立改动。
2. **版本号策略**：合并至 `master` 前，按受影响插件变更类型递增版本号（文档/测试/修复用 PATCH，新增功能用 MINOR，不兼容变更含协议切换用 MAJOR；未受影响的插件保持原版本）。
3. **清单同步**：同步更新受影响插件的 `package.json`、`plugin.json`、`.claude-plugin/plugin.json`、`.codex-plugin/plugin.json`、锁文件顶层与根包字段（不改第三方依赖条目）、根目录 `.claude-plugin/marketplace.json` 及相关 `README.md` / `CHANGELOG.md`。
4. **本地验证**：
   - `development-workflow`：运行 `npm --prefix plugins/development-workflow run check:skills` 与 `npm --prefix plugins/development-workflow test`。
   - `gpt-bridge`：运行 `npm --prefix plugins/gpt-bridge test`（离线替身回归，不发起真实付费模型调用）。
   - `deepseek-harness-bridge`：在 Node.js 24.18+ 环境安装锁定依赖后运行 `npm --prefix plugins/deepseek-harness-bridge test` 及 `npm --prefix plugins/deepseek-harness-bridge run test:package`。
5. **脱敏与格式要求**：禁止在提交中引入个人路径、私有邮箱、凭证或会话标识符；在 Markdown 文本中表示金额时统一写为 `10,000 USD` 或 `USD 10,000.00`，避免未转义美元符引发渲染或校验冲突。

---

## 6. 商业授权咨询 / Commercial Licensing Inquiries

如您或您的关联主体计划将 `plugins/development-workflow/` 或其衍生作品用于累计项目衍生总营收超过 `10,000 USD` 的商业用途，请通过官方仓库入口联系 `JocuperDARY`：`https://github.com/JocuperDARY/dw-marketplace`。
