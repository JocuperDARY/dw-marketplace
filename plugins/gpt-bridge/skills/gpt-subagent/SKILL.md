---
name: gpt-subagent
description: Delegate persistent coding, review and diagnosis tasks to GPT through a compatible MCP client or the local Node.js manager.
---

# GPT Subagent (`gpt-bridge` 5.2+)

Use the `gpt-bridge` MCP tools to drive persistent Codex app-server threads. Without MCP, follow the [GptAgentManager ESM example](../gpt-swarm-worker/SKILL.md#direct-nodejs-use-without-mcp).

## Capability-verified autonomous work

Check `gpt_doctor` for the requested model, effort and thread capabilities before delegation. For one authorized module, give a single `mode: "rw"` agent the exact directory, permitted files, tests and acceptance criteria. Let it diagnose, edit and verify in one assignment. Keep the host and other writers off that directory until the worker closes. Inspect the resulting diff and rerun relevant checks.

Use separate worktrees for parallel writers. Concurrent auditors may share the same directory with explicit `mode: "ro"`. On Windows, tests that create fixtures in `%TEMP%` can fail with `EPERM` in a read-only sandbox. Schedule those tests on an authorized writable worker. An MCP root identifies a directory and does not grant write access.

## When to Use

- Second-opinion architecture/code review, bug localization, or differential diagnosis on tricky diffs.
- Isolated parallel investigation or implementation sub-tasks that benefit from a dedicated persistent GPT context window.
- Structured JSON extraction (`outputSchema`) or multimodal screenshot inspection (`images` inside `cwd`).

## Workflow (Persistent Async Subagent)

1. **Pre-flight check & auth refresh (zero model calls)**:
   - Call `gpt_doctor` before selecting a model or workspace strategy.
   - It verifies local Codex binary resolution, ChatGPT/API auth status (always `includeToken: false`, never exposing tokens), live non-retired `model/list` + resolved `fast`/`balanced`/`max` presets, and any persisted `recoverableCheckpoints`.
   - After a background account switch, `gpt-bridge` detects auth metadata changes via `fs.statSync` only (never reading credential contents) and hot-reloads `codex app-server` automatically when idle. You can also call `gpt_doctor({ reloadAuth: true })` explicitly, or `gpt_doctor({ reloadAuth: true, forceReload: true })` to gently interrupt active turns, save checkpoints, and restart immediately.

2. **Spawn or Resume (`gpt_spawn_agent`)**:
   - Required/key parameters:
     - `prompt`: Clear task brief and acceptance criteria (required for new threads; optional when attaching an existing `threadId` or resuming a saved interrupted/quota checkpoint).
     - `cwd`: Target workspace directory (never pass `.codex`, `.ssh`, `.gemini/config`, `.cc-switch`, or `/`).
     - `mode`: `"rw"` (`workspace-write`, default for `balanced`/`max` profiles; strictly one active writer per overlapping directory), `"ro"` (`read-only`, pass explicitly for concurrent parallel reviewers/researchers), or `"full"`.
     - `profile` / `model` / `reasoningEffort`: Pick `"fast"` (`gpt-6.1-terra`), `"balanced"` (`gpt-6.2-sol`), or `"max"` (`gpt-6.2-astra`), OR specify any non-retired model returned by `gpt_doctor`. `reasoningEffort` dynamically supports `"max"`, `"ultra"`, `"persistent"`, and all levels advertised by the model in `gpt_doctor`.
     - `ephemeral`: Defaults to `false` so Codex persists thread history and bounded checkpoints to disk; set `true` only for disposable in-memory threads.
     - `taskKey`: Optional persistent logical task name (e.g., `"repo-auth-refactor"`). Automatically remembers `threadId` and checkpoints on disk across `gpt_close_agent` and MCP restarts (pass `resetTask: true` to start fresh).
     - `threadId`: Pass a previously returned `threadId` to resume a durable session across MCP/app-server restarts via `thread/resume`.
     - `reloadAuth` / `resumeCheckpoint` / `allowAccountRollover`: Control auth hot-reload checks (`false` default; automatic on fingerprint change), prompt-less checkpoint resumption (`true` default), and automatic cross-account thread rollover (`true` default; set `false` to fail closed).
     - `requestId`: Pass a stable ID when retrying so spawns stay idempotent.
     - `files` / `images`: Always workspace-relative paths inside `cwd` (`outputFile` and `images` outside `cwd` are rejected).
   - Returns `{ agentId, threadId, taskKey, turnId, state: "running", ephemeral, cursor }`.

3. **Wait & Monitor (`gpt_wait_agents` + `gpt_result`)**:
   - Do parallel host work first if available, then call `gpt_wait_agents({ agentIds: [...], sinceCursor })` to sleep on events without polling loops.
   - Inspect states:
     - `completed` / `interrupted` / `failed`: Read paginated full text and structured telemetry (`commands`, `fileChanges`, `plan`, `tokenUsage`, `errorCode`, `quotaExhausted`, `quotaResetsAt`, `retryAfterSec`, `checkpoint`) with `gpt_result({ agentId, offset, limit })`.
     - `waiting_input`: Read `pendingQuestions` from wait/result, then answer via `gpt_followup({ agentId, answers, prompt })` or `gpt_steer`.

4. **Quota Exhaustion & Background Account-Switch Recovery**:
   - **Quota exhaustion (`errorCode: "QUOTA_EXHAUSTED"`)**: `gpt-bridge` atomically persists a checkpoint (`interruptedPrompt`, `lastSummary`, `lastPlan`, `lastFileChanges`, `quotaResetsAt`, `retryAfterSec`) before waking `gpt_wait_agents`. Keep the workspace untouched, wait without polling (e.g., one-shot timer until `quotaResetsAt` or after switching account), then call `gpt_followup({ taskKey })` omitting `prompt` to continue from the checkpoint with workspace/`git diff` checks.
   - **Cross-account rollover**: If the active account changed in the background and native `thread/resume` or `thread/fork` is rejected by the new account, `gpt-bridge` automatically creates a fresh thread seeded with a compact `[Checkpoint Continuation Packet]` (`rolledOver: true`, `previousThreadId`) and updates `taskKey`/`agentId` in place unless `allowAccountRollover: false` is specified.

5. **Guide, Fork, or Continue (`gpt_steer`, `gpt_followup`, `gpt_fork_agent`, `gpt_interrupt`)**:
   - Mid-turn course correction (while `state === "running"`): call `gpt_steer({ agentId, message })`.
   - Next turn on the same conversation thread (after `completed`, `interrupted`, or recoverable `failed`): call `gpt_followup({ agentId, prompt })`, `gpt_followup({ taskKey, prompt })`, or omit `prompt` (`gpt_followup({ taskKey })`) to resume a saved interrupted/quota checkpoint. Supports optional `effort`, `mode`, `model`, `reloadAuth`, `resumeCheckpoint`, and `allowAccountRollover` overrides (keep `model` explicit when pinning a model different from `~/.codex/config.toml` such as `gpt-6.3-astra` — matching the parent model preserves prompt-cache prefix hits while blocking `config.toml` fallback; omit unchanged `mode`/`cwd`/`developerInstructions` and do not re-inject large `files` on every turn).
   - Branch parallel explorations from a warmed parent context (`gpt_fork_agent`): call `gpt_fork_agent({ sourceAgentId | sourceThreadId | sourceTaskKey, cwd, prompt, taskKey })` to inherit parent conversation history and prompt-cache prefix into an isolated child branch.
     - **Pattern C `ro -> rw` `developerInstructions` isolation**: Avoid putting read-only bans inside persistent `developerInstructions` on a `ro` parent thread that will later be forked into `rw` child branches (or override `developerInstructions` explicitly on the writable fork).
   - Stop a runaway or superseded turn: call `gpt_interrupt({ agentId })`.

6. **Close cleanly (`gpt_close_agent`)**:
   - Always close agents when finished to release write-domain locks and child resources. Saved `taskKey -> threadId` bindings remain on disk for later resumption unless `forgetTask: true` is passed.

## Compatibility & Safety Rules

- `gpt` remains available for small, synchronous one-shot queries (and tags usage-limit exits with `[QUOTA_EXHAUSTED]`).
- All `app-server` threads run with `approvalPolicy: "never"`; unexpected command/file/permission approval requests are automatically declined, never silently granted.
- Never run two `mode: "rw"` (or `"full"`) GPT agents on the same or nested directories; `gpt_spawn_agent` enforces `WORKSPACE_BUSY`.
- For temporary Windows clones, use `git clone --no-hardlinks` when NTFS permissions or volume boundaries prevent hard links.
- Verify any code changes or test claims reported by GPT against actual files/commands in your workspace before reporting completion.
