# Changelog

## 6.0.0 — 2026-12-27

- Adopt the MIT + No Capture License (`MITNC-1.1`, `LicenseRef-MITNC-1.1`) and update the package notices. The MCP tools, protocol 4 and third-party dependency versions are unchanged.
- Capture both child streams through anonymous pipes in the Windows PowerShell sandbox and retry transient Windows file conflicts during lock operations and published state reads.

## 5.0.0 — 2026-12-23

- Switch package license from `Apache-2.0` to `MIT + NO CLAUDE License (MITNC-1.0)` (`SPDX-License-Identifier: LicenseRef-MITNC-1.0`), setting `"license": "SEE LICENSE IN LICENSE"` across `package.json`, `npm-shrinkwrap.json` (root package metadata only), `plugin.json`, `.claude-plugin/plugin.json`, `.codex-plugin/plugin.json`, and marketplace metadata.
- Increment MAJOR version to `5.0.0` (including `src/server.js` `VERSION`) to reflect the incompatible license change, ship `NOTICE` alongside `LICENSE`, and require both `LICENSE` and `NOTICE` in `scripts/test-package.js` archive verification. Runtime tools, protocol 4 semantics, and third-party dependency entries are unchanged.

## 4.0.0 — 2026-10-27

- Add persistent worker operations: spawn, message, followup, interrupt, multi-agent wait and list. Bind control to the existing task capability; preserve original workspace, permissions and totals across activities and connections.
- Retain literal parent instructions separately from model summaries. Explicit revision-checked replacement/retraction, turn scope and frozen-input coverage survive native compaction and stage changes; acceptance remains a parent decision.
- Use official native inject/steer and a bound worker-to-parent tool for progress, questions and replies. Persist message identity and segmented events, refuse uncertain replay, retain idle messages, and fence old interrupt retries from new activities.
- Introduce explicit quiescent protocol 3 → 4 migration with exact head backups, publication intent and old-writer fencing. Startup never migrates or steals a lock. Historical task data and evidence remain intact.
- Settle journal state before releasing activity ownership, retain followups accepted during closing, and complete the worker's closing transaction before shutting down its SDK process. Observation retries for Windows publication ENOENT never replay execution or take a foreign lock.
- Add actual-SDK offline collaboration, context retention, native recovery, cross-connection interruption and protocol migration regression coverage. Offline fixtures establish mechanisms; real model quality and current desktop activation require separate evidence.

## 3.7.2 — 2026-10-26

- Deliver conditional implementation/test guidance to standard, reasoning and verification workers independently of native Shell selection, including source-only skills/files. Preserve mechanical/drafting overhead, selected capabilities, explicit effort and limits, and single-request no-retry semantics.
- Require generated tests to honor execution/device/RNG boundaries; cover semantic axes, silent equal-dimension broadcasting, padding before unsafe arithmetic, backward/parameter gradients, fixture validity and independently derived numerical expectations when relevant.
- Add a reusable parent acceptance template for exact unique-method/execution/error-record counts, scoped reruns, source binding and checkpoint/inference/export evidence. Preserve original failures and NOT_RUN; deterministic checks and complete delivery do not certify semantic or scientific acceptance. No paid model-quality claim.

## 3.7.1 — 2026-10-26

- Fix a confirmed offline Teams cancellation-test race: an empty/partial synthetic heartbeat while the fixture rewrites it is unobserved evidence, not PID0. Await a complete parsed heartbeat before capturing child identity; retain cancellation deadline, PID ownership, stream settlement and no-orphan assertions. Runtime execution behavior is unchanged.

## 3.7.0 — 2026-10-26

- Extend dsh_list with1–50 item pages, exact parent labels, latest-attempt status filters and UTC time bounds. Default connection scope and50 items remain.
- Retain immutable connection-local summary snapshots so insertion, continuation and status changes do not duplicate or omit later pages. Explicit nextRequest binds scope, filters and page size; cursors are authenticated and grant no task control.
- Keep history observation free of execution leases/state writes. Snapshot cache limits (10minutes,8 snapshots,16MiB) are separate from task budgets; unavailable or oversized snapshots fail explicitly. Legacy records remain read-only.

## 3.6.0 — 2026-10-26

- Prepare labeled user prompts and manifests locally; internal entries require explicit selection, which is not transmission authorization. Preserve authority/assertion/fact roles and evidence requirements.
- Optional prompt SHA-256 binds plan/submit identity before state or credentials are accessed. SDK instructions, contracts, session context and tool results remain outside this digest.
- Store immutable parent-reported pre-admission rejection metadata separately from task history, usage and generation-quality denominators, without execution leases or model calls. Reports do not independently verify billing or admission.

## 3.5.0 — 2026-10-26

- New budgeted tasks use progress-v2 recovery eligibility. Parent-declared guarded JSON milestones can renew later text-only recovery after a successful ordinary checkpoint; existing matches, repeated IDs and recovery-only changes cannot.
- Persist progress identities and evidence hashes across restart/continuation. Preserve caller totals, original partials, safe cleanup/accounting gates and single-request no-retry. Existing bounded-v1 records keep their policy; omitted milestones retain one recovery episode.
- Bound milestone observation and preserve unknown baseline/error evidence. Matching a declared artifact is deterministic evidence only, never source-authority, semantic or scientific acceptance.

## 3.4.0 — 2026-10-26

- Add read-only `dsh_check_result` and a CLI for parent-owned literal/count/arithmetic/source-quote/execution-receipt checks over one pinned, fully retrieved result. Return PASS/FAIL/UNKNOWN; no semantic acceptance or retry.
- Missing, clipped, failed or conflicting evidence remains unknown. Source artifacts use workspace boundaries, byte limits and pinned SHA-256. A matching citation or receipt does not prove authority or entailment.
- Cover historical quote-line, unsupported-prerequisite and definition-versus-execution counterexamples, numeric intermediate overflow, immutable task state and real MCP/CLI observation with offline fixtures.

## 3.3.0 — 2026-10-26

- Add read-only `dsh_plan` with the same submission schema and normalization. Preview mode, effort, optional limits and their input origins, warnings, capability metadata and recovery/continuation constraints before spending.
- Planning never creates task state, opens task records, checks credentials, starts workers or acquires execution locks; it is not outbound authorization, admission reservation, replay validation or parent acceptance.
- Preserve explicit limits, omitted totals, legacy replay and single-request no-retry boundaries. Cover parity, safe schema/contract errors, UTF-8 prompt bounds, existing lock preservation and production stdio with no API key.
- Expose requested native component availability and separate explicit-null inputs from effective mode limits. Bound local preview metadata observation to 5 seconds. Reject inapplicable nativePlugins with safe field diagnostics before opening task state, including an empty array on inference-only tasks.

## 3.2.0 — 2026-10-20

- Add a parent-side complete-result reader and read-only CLI using only existing dsh_result calls. Keep the 32000 UTF-16 page ceiling and 16000 default; add saved-text page metadata to pin attempts and validate contiguous pages, length and digest before JSON parsing. Preserve task failures, unknown evidence, clipping and retrieval failures separately; never resubmit or repair output.
- Add per-axis shape/slice/reduction/broadcast checks, quantified-claim scope/counterexamples and existence/import/call/execution evidence levels to review guidance. Anonymous offline counterexamples retain supported clauses and original rejected drafts without semantic retries or automatic acceptance.
- Clarify substantive shape and cross-file reasoning before dispatch; preserve explicitly selected effort, original budgets and single-request restrictions.
- Fix success receipts emitted before output-stream disposal completed. Write, flush, disposal and runspace cancellation faults now cannot produce a successful receipt. Verify exact owned child identity and released log handles under PowerShell 5.1/7.
- Exercise the staged helper through the real SDK/native Shell with a synthetic offline model, retaining actual nonzero exits, output bytes and owned descendant cancellation. Offline fixtures do not establish general real-model quality or measured performance savings.

## 3.1.0 — 2026-10-20

- Add opt-in `stageRuntimeSupport` to NEW workspace preparation: package a Windows ProcessStart launcher and current Bridge Node path/version without probing tools, reading credentials or adopting existing workspaces. Partial staging fails with evidence preserved.
- Capture stdout/stderr concurrently to exclusive local files, preserve argv and actual exit status, and resolve relative logs against the declared cwd. Use the existing native Shell; add no executor, permission bypass, retry or resource cap.
- Give registered native Shell workers compact execution-reuse and evidence-ledger guidance. Clarify existing reasoning/high selection for geometric transforms, numerical boundaries and runtime diagnosis, preserving explicit effort, budgets and single-request rules.
- Require identity-aware reuse and independently scoped parent acceptance; separate smoke/synthetic checks, full training, frozen-model evaluation and failed launches. Preserve the measured long-task baseline without claiming an unmeasured speedup or paid-quality improvement.
- Add offline real PowerShell 5.1/7 launcher, new-workspace, SDK-patch, schema and packaging regressions. These do not establish the new helper's execution inside native confinement or real Flash behavior.

## 3.0.0 — 2026-10-20

- Allow independent tasks from multiple MCP chat connections to run concurrently in one store. Use short registry transactions, immutable committed snapshots, task leases and workspace overlap claims instead of a whole-store execution lock.
- Keep task sessions, worker homes, budgets, controllers and teardown independent. Cancel mailboxes target an exact attempt/lease; closing one connection does not stop another. Unconfirmed cleanup retains the affected claim without blocking unrelated workspaces.
- Return a private controlToken only on initial admission; require it for cross-connection continuation/cancellation. Default list/usage to the current connection; explicit store scope observes historical and other tasks without control or recovery.
- Preserve original explicit budgets, unspecified limits and single-request prohibitions. Preserve schema 1 records read-only, with a permanent protocol guard preventing old hosts from reopening protocol 3. Never steal a live or stale lock automatically.
- Add real two-process offline MCP tests, cold-start/idempotency/control/continuation/cancellation races, budget isolation and durable failure regressions. Offline synthetic runtime evidence is separate from real Flash verification.

## 2.1.0 — 2026-10-20

- Add optional parent-declared lifecycle contracts with ordered allowed outcomes, exact slot reuse, recomputed counts and bounded diagnostics; source truth and prose/parent acceptance remain unassessed.
- Publish uniqueness and nonblank basis constraints in JSON Schema; enforce cross-field membership, unique case IDs and normalized 16384-byte UTF-8 size before admission or credentials. Preserve raw failures and avoid semantic retries.
- Port onto 2.0.4 while preserving native file boundaries, nullable omitted limits, explicit-v2/v1 replay, report fingerprints and prerequisite-evidence rules.
- Cover the original S3 wrong-status case, network-blocked SDK/MCP, persistence, replay and explicit continuation. Offline evidence does not establish paid model quality or deployment.

## 2.0.4 — 2026-10-20

- Reserve native budgeted checkpoints for the captain, account concurrent prepared requests, drain exact owned descendants and preserve bounded terminal/late-notice evidence before checkpoint dispatch. Keep unrelated steering and single-request boundaries.
- Retry only transient Windows EPERM/EBUSY atomic receipt replacement failures within a finite window, using unique owned temporary files and preserving persistent errors.
- Exercise actual SDK file/skill/Shell/job/resume/Team execution with offline scripted model streams, shared request/output/tool/deadline accounting and owned cancellation. Add deterministic preparation/ownership/publication regressions.
- Make checkpoint fixtures truthful before work and startup-tolerant without expanding model/tool/output budgets; isolate default offline configuration from the operator profile. No paid provider or semantic quality claim.

## 2.0.3 — 2026-10-20

- Address OBS-1: verify same-name original-content backups are ordinary, nonlinked, single-link files with the expected SHA-256 before staging a replacement. Valid backups remain reusable; corrupt or partial backups block writes with BACKUP_INVALID and retain the original target and backup evidence. Preserve workspace writer lock ownership.
- Address OBS-2: hide and deny `.agent-teams-bridge` in built-in list/read/write and guarded ops_replace at every depth and case. Keep native Teams state paths and tools compatible; this file-tool policy does not constrain explicitly selected Shell or trusted third-party code.
- Add offline red/green coverage for backup integrity, links, lock ownership, shared ops_replace behavior, protected synthetic Teams state and ordinary project file controls. No paid provider call or real-model quality claim.

## 2.0.2 — 2026-10-20

- Separate authoritative rules/facts from claims under review and proposed prerequisites in the reusable verification assignment and worker delivery instructions. Require every asserted or newly added prerequisite to cite an explicit rule or a checkable derivation with its operation scope. A valid locator alone, like a known rule ID, does not establish that the text supports the conclusion.
- Distinguish explaining a general rule from executing a numerical instance, identity metadata from decision variables, and arbitrary optimal choices from requested unique/deterministic selectors. Review compound claims clause by clause.
- Parent acceptance must independently check source roles, entailment and requested operation; valid rule IDs and complete JSON never certify content. Keep the existing strict schema and no-retry/budget behavior.
- Synthetic offline counterexamples and controls verify delivery, preservation and non-acceptance boundaries only; no paid model test or accuracy claim. Integrate the released 2.0.1 native file-boundary changes without altering their behavior. Document all six counterexamples and four controls, and explicitly assert preserved terminal and usage receipts across restart/replay.


## 2.0.1 — 2026-10-20

- Promote PR #24 candidate 233ea09 after DSH independently verified native file boundaries, capability consistency and SDK startup. The promotion changes release metadata and disclosure documentation only; functionality and tests retain the verified candidate implementation.
- Reuse the verified candidate's 204/204 offline suite, 16/16 native regressions and 3/3 package checks as implementation evidence; rerun release packaging and zero-model installed MCP checks. No paid model test.
- Disclose OBS-1 (an existing corrupt same-name backup can be reused) and OBS-2 (Teams state resides inside the workspace and is not protected by WorkspaceFiles names). Both remain non-blocking follow-up work, with impact and acceptance conditions in docs/capabilities.md. No claim that these behaviors were fixed or that real Teams execution was validated.


## 2.0.1-rc.1 — candidate, 2026-10-20

- DSH-FIT-001: stop mounting raw dsh-ops file tools in both access modes. Native file selection uses the existing workspace path, protected-name and link policy instead of host absolute paths/session cwd.
- DSH-FIT-002: read-only no longer advertises ops_replace. Workspace-write retains a bridge-owned, single-file literal adapter with whole-file SHA-256, UTF-8 size checks, CAS and backup; recursive/regex/glob/dryRun behavior is not supported.
- DSH-FIT-003: add actual offline sdk-minimal native read-only/workspace-write startup, asynchronous capability confirmation and component file-boundary regressions. No provider request or real task state; startup evidence is separate from model tool-loop quality.
- Candidate only. Preserve raw failure evidence, existing installation/configuration, budget contracts and single-request no-retry; no paid test or release promotion.

## 2.0.0 — 2026-10-20

- Promote the independently verified 2.0.0-native.1 candidate from PR #23. Release promotion changes version metadata and documentation only; implementation and test behavior remain the verified ec15bd2 candidate.
- DSH independently passed 188/188 offline tests, 3/3 package checks and interface/lock/fingerprint probes. Preserve omitted limits, native capabilities, safe field diagnostics and historical request replay.
- No additional paid model test. Browser/approval integration, team reassignment and live Flash content quality remain outside the interface acceptance evidence.

## 2.0.0-native.1 — candidate, 2026-10-19

- Interface follow-up, 2026-10-20: publish execution-status string/nonblank constraints and review ID uniqueness in JSON Schema. Disclose report ID uniqueness and serialized UTF-8 size as separate admission checks. Return bounded, safe field-level diagnostics in both MCP result channels, before task ownership for invalid report/review contracts. No coercion, lock takeover, retry or paid test.
- Candidate follow-up, 2026-10-20: discover omitted official preset skills, distinguish catalog/source availability from zero query matches, and support explicit paged inventory. Preserve native-first and explained supplemental fallback.
- Add zero-model `dsh_prepare_workspace` for a new worker-owned directory and native Shell preflight. Preserve existing owner/ACLs and upstream confinement; reject foreign ownership, reparse ancestry and state overlap before paid work.
- Account for attempted tool calls without post-execute receipts as unobserved. Keep runtime completion, tool outcomes and content acceptance separate. Follow-up validation uses offline fixtures and preserved evidence, with no new paid model calls.

- Preserve omitted resource limits as unspecified for new tasks; keep explicit caps, historical budgets, single-request no-retry and unknown usage semantics.
- Prefer DSH-native skill discovery/loading and adapt installed Skills Manager, dsh-ops, sandboxed PowerShell and in-process Agent Teams with task-owned state and actual registration/use evidence. Bind native SDK peers to the locked runtime graph.
- Prefer native repeated context compaction and meter auxiliary calls. Support durable checkpoint chains without a fixed stage/attempt ceiling; preserve cancellation, no-progress and failure boundaries.
- Offline SDK fixtures cover repeated compaction, native tools/child execution and shared limits. No paid model test; candidate only, not a public marketplace release.

## 1.3.1 — 2026-10-19

- Address DSH-001: deny common credential filenames and directories in built-in resolve/read/write/list at every depth, including Windows names and SSH private-key variants. Preserve ordinary project and public-key files. Describe this as a known-name policy, not arbitrary secret detection or a boundary for trusted custom modules.
- Address DSH-002: validate nonempty bounded attempt arrays and their identity/lifecycle fields before registering saved tasks. Malformed state returns INVALID_STATE, retains the original task file and ownership lock, and launches no worker; later connections remain STATE_LOCKED pending reconciliation. Preserve legacy replay and continuation records.
- Add synthetic regressions and connection-layer coverage without changing budgets, reasoning defaults, single-request no-retry rules, dependencies, or third-party profiles. No paid model test.

## 1.3.0 — 2026-10-19

- Prefer independently reviewable work packages and account for handoff/review cost without minimum-spend rules or expanded authorization.
- Add typed reportContract facts, strict literal role/value/unit/source coverage checks, and separate unassessed prose acceptance. Limits never imply measurements; writing instructions are not experiment facts. No semantic retry.
- Add read-only dsh_usage across all retained tasks or one task. Persist each stage receipt, avoid double counting attempt tails, and preserve legacy gaps/unfinished usage separately from conservative budget charges.
- Keep fixed caps, single-request no-retry, legacy fingerprints, source evidence and desktop conversation isolation. Doctor's zero calls describe diagnostics only; no automatic desktop accounting export or currency estimate.
- Validate with offline unit, persistence, MCP, network-blocked SDK and package tests. No paid inference or real-model quality claim.

## 1.2.0 — 2026-10-19

- Add drafting/off for bounded prose from supplied facts; preserve explicit effort/caps and warn that single-request reasoning, including low, may exhaust output without a visible answer.
- Add explicit outputFormat json-object, strict final response/summary validation and format-only status separate from runtime, review coverage and parent acceptance. Never strip prose/fences, normalize paths or repair JSON implicitly.
- New budgeted tasks keep a soft request/token reserve while work plus checkpoint fits. Share one tool-free/off recovery across confirmed truncation and explicitly checked JSON format failure, charged to the original totals and deadline; save original failed text before recovery.
- Preserve single-request prohibition on retry/continuation, old fingerprints, saved task allocation policy and all hard caps. No automatic semantic, transport, cleanup, denied-call or persistence recovery.
- Add network-blocked SDK/MCP regressions for zero-visible reasoning, summary prose and single-request stopping. Withdrawn path-escaping claims are excluded; valid decoded Windows paths remain unchanged. No paid inference or dependency change.

## 1.1.0 — 2026-10-19

- Add verification workload for path classification, exception rules and test expectations, defaulting to high/16384. Preserve explicit effort/caps and warn on low/off overrides; no automatic escalation or new authorization.
- Require a bounded reviewContract for verification: named cases, rules and mandatory checks; inject concise per-item evidence, classification/accounting separation and completeness instructions.
- Publish structural delivery validation separately from runtime completion and parent acceptance. Detect omitted/duplicate/unknown items, missing evidence fields and malformed JSON without repair or quality-triggered retries. Structure-complete wrong answers remain unaccepted.
- Retain old fingerprints and receipts; carry review contracts through checkpoints and continuations. Add synthetic failure regressions and a real-SDK/MCP offline integration with network blocked. No paid test or dependency upgrade.

## 1.0.0 — 2026-10-19

- New long/multi-step submissions require preauthorized total budgets. Explicit single-request inference remains available without tools or continuation; persisted legacy records keep replay compatibility.
- Workload-aware off/low/high defaults and per-request allocation reserve up to 2048 tokens for tool-free/off checkpoints. Explicit token caps remain binding.
- Preserve max-tokens, visible partial text and reasoning-only metadata; save partial artifacts before at most one tool-free/off recovery from the same remaining total.
- Retry short observation-only lock conflicts with bounded backoff, preserve mutation ownership and report safe read-retry metadata.
- Offline tests use the pinned SDK with fake streams and blocked network. No paid smoke test was run for this release.

## 0.2.0 — 2026-10-18

- Add opt-in task-wide request, output-token, tool-call and elapsed-time authorization, with stage allocations and durable accounting shared by automatic stages and later continuations.
- Reserve a checkpoint response before stage limits, using SDK prompt assembly rather than mutating frozen model requests. Persist progress and confirm teardown before restoring a new isolated stage.
- Pause on budget exhaustion or repeated progress. Keep unknown usage conservatively reserved, and never auto-retry failed, truncated, cancelled or unclean execution.
- Verify the complete MCP/real-SDK checkpoint chain with a synthetic model and network-blocked subprocess, plus budget, restart, cancellation and persistence regression tests. No dependency upgrades or repeated paid smoke test.

## 0.1.3 — 2026-10-18

- Keep MCP discovery and diagnostics available across simultaneous desktop connections by acquiring task-store ownership only when a task tool needs it.
- Release ownership after a confirmed terminal result and idle readers, preserving active-worker exclusion and unresolved cleanup locks. A later connection can retrieve or continue the saved session.
- Add production stdio discovery regression coverage and connection lifecycle checks for continuation, replay, cancellation, unpolled completion and unverified cleanup.

## 0.1.2 — 2026-10-18

- Add portable Agent Plugins manifests so Codex expands `${PLUGIN_ROOT}` before starting the MCP server; retain legacy compatibility manifests.
- Include the portable manifests in npm packages and test their supported fields and onboarding path.
- Clarify that marketplace source metadata does not identify the installed runtime directory. Verified nine MCP tools through the local Codex desktop engine; paid inference is a separate check.

## 0.1.1 — 2026-10-18

- Add explicit installed-DSH capability inventory and pinned headless module/skill profiles.
- Enforce per-attempt model-request and request-byte limits before provider dispatch; publish provider usage receipts and allow zero-tool inference profiles.
- Add an existing-Node launcher and Windows DPAPI API-key setup helper.
- Fix the SDK event-pump/drain race that could discard a tool-limit failure or reorder assistant text at completion.
- Address review findings with atomic file publication, a shared bridge write lock, protected configuration paths and Windows alias rejection, and bounded read pages.
- Validate pinned module source at load time, reject duplicate profile IDs, and test actual readiness ordering and denied credential-file access.
- Publish task/request receipts only after the first durable save, retain successful attempts on continuation-save failure, and resolve idempotent retries before credential preflight.
- Honor the configured credential directory and forward catchable launcher shutdown signals; document host authorization and cooperative-writer limits.

## 0.1.0 — unreleased PR candidate

- 新增独立 Codex 插件及 DW Marketplace 条目，通过锁定版本的官方 SDK 启动 DeepSeek Flash 工作者。
- 提供提交、状态、任务列表、等待、分页结果、成功后续接、取消和配置诊断。
- 增加持久任务记录、幂等请求、独占所有权、时间/工具/单请求输出限制及明确清理状态。
- 默认只读文件工具，可显式启用有界写入；提供路径检查、内容冲突检查与原内容备份。
- 提供设置/委派技能和无需付费模型调用的协议、MCP、文件边界及官方运行时初始化测试。
- 本候选未通过付费 Flash 推理或真实 Codex 插件安装验证，未验证桌面会话复用或吞吐量提升。
