# gpt-bridge (`6.0.0`)

Use persistent GPT subagents from any compatible stdio MCP client. Codex `app-server` maintains the threads. The bridge manages task keys, branch isolation, account changes and checkpoint recovery.

## What `6.0.0` Changes

This release adopts the [MIT + No Capture License](./LICENSE) (`MITNC-1.1`). Review Section 2 before upgrading. MCP tools, client configuration and task recovery are unchanged.

## What `5.2.1` adds

- The [worker guide](./skills/gpt-swarm-worker/SKILL.md) explains how to check Windows worktree permissions and pin the model and effort through retries and checkpoint recovery.
- The Node.js example distinguishes zero counts from missing data and verifies each close receipt. The [lifecycle guide](./skills/gpt-swarm-worker/SKILL.md#three-layer-lifecycle-and-completion-gate) covers standby reuse, four conditions for retiring extra seats and two single-seat exceptions.

## What `5.2.0` adds

- Generate client configurations, discover MCP workspace roots and keep saved directories on resume and fork.
- Check canonical paths for attachments and outputs, including links and custom `CODEX_HOME` directories. Mask sensitive text in checkpoints, command previews and errors. Full answer text and user-requested output files can still contain private data.
- Bound discovery to 20 pages and 1,000 models. Incomplete catalogs are discarded. Each agent retains up to 50 turns, each with the latest 200 commands and 500 file changes. Use `gpt_result.nextOffset` to page through longer answers.

## Connect a client

Run these commands in the installed plugin directory. Merge the generated entry into the client's configuration and restart the server. Check the reported `serverInfo.version` against `package.json`.

```sh
node index.js --mcp-config --client generic
npm run --silent mcp:config '--' --client vscode --default-cwd /path/to/project
node index.js --print-mcp-config --client codex
```

The default `generic` profile and `claude`, `cursor`, `windsurf`, `gemini` and `antigravity` emit `mcpServers` JSON. VS Code uses `servers` with `type: "stdio"`. Codex uses TOML. The generator uses absolute executable and script paths and prints no environment values.

For plugin discovery, [mcp.json](./mcp.json) uses `${PLUGIN_ROOT}`, [mcp_config.json](./mcp_config.json) uses `${PLUGIN_DIR}` and [.mcp.json](./.mcp.json) retains `${CLAUDE_PLUGIN_ROOT}`. Use one registration per client. The compatibility manifest lists environment names and timeout hints. Support for these settings depends on the client.

For new work, pass an explicit `cwd` or configure `--cwd` / `--default-cwd` (space or `=` syntax). Otherwise the bridge checks `GPT_BRIDGE_DEFAULT_CWD`, the first valid `file://` directory in `roots/list`, then its process directory. Root changes invalidate the cached selection. Omit `cwd` on app-server resume or fork to inherit the thread workspace. Legacy `gpt` resume has no saved directory metadata and uses the process directory unless you pass `cwd`. Explicit invalid directories fail validation.

## Choose a workspace

Run `gpt_doctor` to confirm the available model, effort and capabilities. Give one authorized single-module change to one `mode: "rw"` agent for diagnosis, edits and tests. Give parallel writers disjoint worktrees. Concurrent read-only reviews can share a directory with `mode: "ro"`. Windows read-only sandboxes may deny fixture creation in `%TEMP%` with `EPERM`. Use a writable workspace for authorized tests.

Without MCP, see the [GptAgentManager ESM example](./skills/gpt-swarm-worker/SKILL.md#direct-nodejs-use-without-mcp).

## What `5.1.1` Fixes

- **OAuth Self-Refresh Hot-Reload Stabilization & Bounded Lineage**:
  - Replaced naive fingerprint comparison with a serialized refresh transaction (`F0`–`F5` metadata sampling, bounded notification settlement window, monotonic `workEpoch` / `hardInvalidationEpoch`, and bounded credential lineage capped at `32`) plus a strict one-per-generation absorption branch for `codex 0.180.0`'s initial `account/updated` (`reason: "workspaceRoutingReady"`) startup notification so controlled token rotations and initial routing discovery no longer trigger reload loops or kill `ephemeral` threads, while duplicate notifications, contested refreshes (`spawnAgent`/`forkAgent`/`followupAgent` returning `AUTH_RELOAD_DEFERRED` without dispatching work), `reason: "unknown"`, `auth/*`, and real account switches remain fail-closed.
  - Separated config-only `CODEX_HOME` (`config.toml` without `auth.json`/`.credentials.json`) into a self-describing `afp_cfg_<16hex>` fingerprint so config edits still trigger reloads without granting keychain identity or rotation exemptions (`resolveAuthRelation` returns `'unknown'` for `afp_none`, `afp_cfg_*`, malformed strings, and invalid inputs).
  - Hardened `shutdown()` with epoch fencing across `doctor()` and all business preparation paths (`_prepareWork`), concurrent-call coalescing, immediate `_pendingDrainWaiters` wakeup, single `agent_closed` notification per newly closed agent, and clean post-shutdown recovery; stripped caller-supplied `_authSync` from public `spawnAgent`.
- **Cold-Start Model Catalog Single-Flight Retry**:
  - Added per-`(client, generation, catalogEpoch)` single-flight coalescing with cancellable short backoff (`modelListRetryDelaysMs`, default `[80, 160]` ms, dense integer bounds `0..60000`, max length `10`) for cold empty `model/list` responses and transient errors (including `Temporary model service failure`), while sharing `catalogOutcome` with `gpt_doctor` to avoid duplicate fetches and avoiding thread orphaning when notifications arrive after thread RPCs.
- **Four-Sibling `config.toml` Model Pinning, Effort & Fork Sandbox Synchronization (`#407`)**:
  - Explicitly pins the known non-retired parent/thread model across `forkAgent`, `_resumeExistingThread`, and in-memory `followupAgent` restarts so retired defaults in `CODEX_HOME/config.toml` cannot silently take over, while preserving `passedModel: null` for cold raw `sourceThreadId`/`threadId` calls without local metadata and tracking `appliedTurnModel` via whitespace-safe server model extraction (without `|| resolved.model` masking) so `turn/start` repairs any retired or missing server default.
  - Preserved local `reasoningEffort` priority with safe fallback on implicit unsupported/malformed persisted efforts, enforced prototype-safe bidirectional least-privilege `mode` merging on omitted-mode `forkAgent` so read-only parents cannot be silently escalated, and updated `gpt-subagent`/`gpt-swarm-worker` skills and `app-server-tools.js` schemas accordingly.
  - Expanded offline regression coverage to `110` cases (`74` node runner tests: `36` legacy + `30` app-server + `44` in `test/live-auth-reload-511.test.js`) registered in `npm test` and `npm run test:app-server`.

## What `5.1.0` Adds

- **Background Account-Switch Hot Reload (Zero-Secret Metadata Fingerprint)**:
  - Tracks `CODEX_HOME` (`auth.json`, `.credentials.json`, `config.toml`) via `fs.statSync` metadata only (`size`/`mtimeMs`/`ctimeMs`, never reading credential file contents) plus server `account/updated` and `auth/*` notifications.
  - Serializes `app-server` restarts via monotonic client instance generations, calls `getAuthStatus({ refreshToken: true })` (with `includeToken: false` hardcoded), and refreshes live `model/list` automatically before model validation or session resumption.
  - Defers hot reload while active agents are `running` or `waiting_input` (`authReloadDeferred: true`) so in-flight work is never killed; supports explicit `gpt_doctor({ reloadAuth: true })` and `gpt_doctor({ reloadAuth: true, forceReload: true })` (gentle interrupt + checkpoint save + reload).
- **Quota Exhaustion Checkpointing & Cross-Account Rollover**:
  - Extended `TaskStore` (`{ schemaVersion: 1, tasks, checkpoints }`, checkpoint cap `200` evicted by oldest `checkpointSavedAt`, bounded UTF-16 safe fields, zero credentials) and added `classifyQuotaOrAuthError` (covering `QUOTA_EXHAUSTED` and `AUTH_REQUIRED`, extracting `quotaResetsAt` and finite non-negative `retryAfterSec`).
  - Atomically saves checkpoints before publishing turn/error events so `gpt_wait_agents`, `gpt_result`, `gpt_list_agents`, and `gpt_doctor().recoverableCheckpoints` expose persisted checkpoint and quota metadata immediately.
  - Supports prompt-less recovery (`gpt_followup({ taskKey })` / `gpt_spawn_agent({ taskKey })` with `resumeCheckpoint: true` default) and automatic cross-account thread rollover (`allowAccountRollover: true` default) using a compact `[Checkpoint Continuation Packet]` when the new account rejects native `thread/resume` or `thread/fork` (pass `allowAccountRollover: false` to fail closed).
  - Attaches `[QUOTA_EXHAUSTED]` hints on usage-limit failures in the legacy synchronous `gpt` tool.
- **Retired Model Inheritance Fix (`#407`) & Skill Docs**:
  - Skips retired model IDs returned as server defaults when inheriting models during `thread/fork` or `thread/resume` without an explicit `model` override.
  - Updated `gpt-subagent` and `gpt-swarm-worker` skills with hot-reload, quota-checkpoint resumption, Pattern C `ro -> rw` `developerInstructions` isolation, and Windows `%TEMP%` `--no-hardlinks` `EPERM` notes.

## What `5.0.0` Changes

- **License Switch to `MIT + NO CLAUDE License (MITNC-1.0)`**:
  - Switched package license from `Apache-2.0` to `MIT + NO CLAUDE License (MITNC-1.0)` (`SPDX-License-Identifier: LicenseRef-MITNC-1.0`, `"license": "SEE LICENSE IN LICENSE"`).
  - Bundled [`LICENSE`](./LICENSE) and [`NOTICE`](./NOTICE) in `package.json` `files` and aligned version metadata across `package.json`, `package-lock.json`, `plugin.json`, `.claude-plugin/plugin.json`, `.codex-plugin/plugin.json`, and marketplace registration. Runtime MCP tools and behavior are unchanged.

## What `4.2.0` Adds

- **Persistent Local `taskKey` Index (`TaskStore`)**:
  - Pass `taskKey` to `gpt_spawn_agent` or `gpt_followup` to automatically persist and look up `threadId` in an atomic local state index (`%LOCALAPPDATA%\gpt-bridge\tasks.json` on Windows, `$XDG_STATE_HOME/gpt-bridge/tasks.json` elsewhere, overridable via `GPT_BRIDGE_STATE_DIR`).
  - Survives `gpt_close_agent` and full MCP/`app-server` restarts without manually passing `threadId` (pass `resetTask: true` to start fresh, or `forgetTask: true` on `gpt_close_agent` to remove the binding).
- **Context & Prompt-Cache Branching via `gpt_fork_agent` (`thread/fork`)**:
  - Fork a warmed persisted thread (`sourceAgentId`, `sourceThreadId`, or `sourceTaskKey`) into one or more independent parallel branches (`share`/`branch` worktrees) inheriting the full prior conversation and prompt-cache prefix.
- **Prefix-Preserving Resume & Fork**:
  - `thread/resume` and `thread/fork` omit `sandbox`, `model`, `cwd`, and `developerInstructions` unless explicitly overridden, avoiding unnecessary prompt-cache prefix invalidation.

## What `4.1.0` Adds

- **Unrestricted `max` / `ultra` / `persistent` Reasoning Efforts**:
  - Removed the restrictive `reasoningEffort` / `effort` enum ceilings across `gpt_spawn_agent`, `gpt_followup`, and `gpt`; `app-server` tools dynamically validate against each model's live `supportedReasoningEfforts` from `model/list`.
- **Durable Disk Threads & Cross-Restart `threadId` Resume (`ephemeral: false` by default)**:
  - `gpt_spawn_agent` now defaults to `ephemeral: false` and `mode: "rw"` (`workspace-write`) for `balanced` and `max` profiles (pass `mode: "ro"` for concurrent read-only reviewers, or `ephemeral: true` for disposable in-memory threads).
  - Both `gpt_spawn_agent({ threadId, ... })` and `gpt_followup({ threadId, ... })` natively support resuming persisted Codex threads across MCP/app-server restarts via `thread/resume`, preserving full prior context and supporting mid-session `mode` overrides.

## What `4.0.0` Adds

- **Persistent Async Subagents (`codex app-server --listen stdio://`)**:
  - `gpt_doctor`: Zero-model-call check of local Codex CLI path, auth method (without returning tokens), live `model/list`, and resolved presets.
  - `gpt_spawn_agent`: Starts a persistent GPT thread (`approvalPolicy: "never"`) and initial turn with idempotency (`requestId`), exclusive write-domain guard (`WORKSPACE_BUSY`), and `thread/resume` recovery.
  - `gpt_wait_agents`: Event-driven wait across one or more agents without polling loops.
  - `gpt_result`: UTF-16-safe paginated full output plus structured telemetry (`commands`, `fileChanges`, `plan`, `tokenUsage`, `pendingQuestions`).
  - `gpt_steer` / `gpt_followup` / `gpt_interrupt` / `gpt_list_agents` / `gpt_close_agent`: Full mid-turn steering, multi-turn thread continuation, user-input responses, cancellation, and cleanup.
- **Dynamic Model Catalog + Presets**:
  - Queries live models from `codex app-server` (`model/list`, `includeHidden: false`) instead of restricting callers to a hardcoded list.
  - Retains `fast` (`gpt-6.1-terra`), `balanced` (`gpt-6.2-sol`), and `max` (`gpt-6.2-astra`) presets (overridable via `GPT_BRIDGE_FAST_MODEL`, `GPT_BRIDGE_BALANCED_MODEL`, `GPT_BRIDGE_MAX_MODEL`) while blocking retired legacy IDs unless `GPT_BRIDGE_ALLOW_RETIRED=1`.
- **Antigravity Native Plugin Manifests & Skills**:
  - Added [`plugin.json`](./plugin.json), [`mcp.json`](./mcp.json), [`.codex-plugin/plugin.json`](./.codex-plugin/plugin.json), [`skills/gpt-subagent/SKILL.md`](./skills/gpt-subagent/SKILL.md), and [`skills/gpt-swarm-worker/SKILL.md`](./skills/gpt-swarm-worker/SKILL.md).
- **Tightened Security & Windows Process Safety**:
  - `cwd`, `files`, `images`, and `outputFile` are confined away from sensitive credential directories (`.codex`, `.ssh`, `.gnupg`, `.aws`, `.cc-switch`, `.gemini/config`).
  - Unwraps Windows npm shims (`codex.cmd`) to `@openai/codex/bin/codex.js` when available and terminates only its own `child.pid` tree on shutdown.

## Quick Verification

```bash
cd plugins/gpt-bridge
npm test
npm run doctor
```

Note: `npm test` runs offline tests with local fake Codex fixtures; `npm run doctor` performs a zero-model `initialize` / `getAuthStatus` / `model/list` handshake against your local Codex CLI without consuming inference tokens.

## License

Licensed under the **MIT + No Capture License (`MITNC-1.1`)** (`SPDX-License-Identifier: LicenseRef-MITNC-1.1`). See [`LICENSE`](./LICENSE) for full terms, [`NOTICE`](./NOTICE) for trademark and upstream attribution notices, and [`CONTRIBUTING.md`](https://github.com/JocuperDARY/dw-marketplace/blob/master/CONTRIBUTING.md) for inbound contributor re-licensing terms. Versions `5.0.0`–`5.2.1` remain under `MITNC-1.0`. Versions before `5.0.0` retain their original Apache License 2.0 (`Apache-2.0`) terms.
