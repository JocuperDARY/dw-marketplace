---
name: gpt-swarm-worker
description: Run or coordinate persistent GPT subagents inside Antigravity /swarm teams by binding each writable GPT agent to an isolated swarm share or branch workspace.
---

# GPT Swarm Worker Integration

Use this skill when combining Antigravity `/swarm` multi-agent teams with `gpt-bridge` persistent GPT subagents.

## Core Architecture

Antigravity's `swarm` router spawns native Antigravity workers (`inherit`, `share`, or `branch` workspaces). `gpt-bridge` exposes Codex `app-server` threads via MCP tools (`gpt_doctor`, `gpt_spawn_agent`, `gpt_fork_agent`, `gpt_wait_agents`, `gpt_steer`, `gpt_followup`, `gpt_result`, `gpt_close_agent`) so either the **Coordinator** or an **Antigravity Swarm Worker** can drive persistent GPT subagents safely inside a swarm.

## Write-Domain & Isolation Rules (Mandatory)

1. **Read-only (`mode: "ro"`) reviewers/auditors can share `cwd`**:
   - Pass `mode: "ro"` explicitly for read-only reviewers (note: `gpt_spawn_agent` defaults to `mode: "rw"` on `balanced`/`max` profiles). Multiple `ro` GPT subagents (security audit, architecture review, bug hunt) may run concurrently on the same repository path alongside native read-only swarm members.
2. **Writable (`mode: "rw"`) GPT workers MUST have an isolated directory**:
   - Do **not** spawn two writable GPT workers (or a writable GPT worker alongside an active native writer) on the same directory.
   - `gpt-bridge` enforces `WORKSPACE_BUSY` across active writable GPT agents (`cwd` overlap check via canonical realpath).
   - **Pattern A (Swarm Worker as GPT Driver)**: Coordinator spawns an Antigravity worker with `swarm(action: "add", workspace: "share")` (or `"branch"`). That worker gets its own isolated working copy, runs `gpt_spawn_agent` with `cwd: <its own share/branch root>` and `mode: "rw"`, monitors/steers GPT, runs local verification, and posts results back on the Swarm board before Coordinator merges and kills the worker.
   - **Pattern B (Coordinator-driven Read-Only Reviewers + Dedicated Worktree Writer)**: Coordinator spawns `ro` GPT reviewers on the main workspace while delegating edits to a single dedicated git worktree or `share` workspace.
   - **Pattern C (Warmed Context + `gpt_fork_agent` Parallel Branches)**: Run a single read-only (`mode: "ro"`) or coordinator parent thread with a stable `taskKey` to inspect the codebase and warm the prompt cache, then call `gpt_fork_agent({ sourceTaskKey, cwd: <each share/branch root>, mode: "rw", prompt, taskKey: "<branch-key>" })` to spawn parallel branches that inherit the parent conversation and cache prefix without re-reading the entire repo.
     - **`ro -> rw` `developerInstructions` isolation note**: Keep read-only rules out of the parent thread's persistent `developerInstructions` (put read-only scope notes in the parent user prompt instead, or explicitly pass updated `developerInstructions` on writable forks) so writable child branches do not inherit a stale read-only restriction.
3. **Windows `/swarm` Worktree `%TEMP%` `--no-hardlinks` Note**:
   - On Windows, when creating isolated git clones or staging temporary worktree copies under `%TEMP%` (or across NTFS volumes/ACLs), pass `--no-hardlinks` (for example `git clone --no-hardlinks`) or use standalone worktrees without hardlink shortcuts so file copies and cleanup do not fail with NTFS `EPERM` errors.

## Background Account Switch & Quota Recovery (`gpt-bridge` 5.1+)

1. **Background Account-Switch Hot Reload & Automatic Rollover**:
   - `gpt-bridge` tracks a zero-secret metadata fingerprint via `fs.statSync` only (`size`/`mtimeMs`/`ctimeMs` on `CODEX_HOME` auth/config files; it never reads credential contents) plus server `account/updated` / `auth/*` notifications.
   - When idle, the next `gpt_doctor`, `gpt_spawn_agent`, `gpt_fork_agent`, or `gpt_followup` automatically restarts `codex app-server`, refreshes auth (`includeToken: false`, `refreshToken: true`), and reloads `model/list`.
   - When any GPT subagent is actively `running` or `waiting_input`, hot reload is deferred (`authReloadDeferred: true`) so in-flight turns are never killed; reload runs automatically once idle, or immediately via `gpt_doctor({ reloadAuth: true, forceReload: true })` (which gently interrupts active turns and saves checkpoints first).
   - If the newly switched account rejects native `thread/resume` or `thread/fork` for a persisted `taskKey` or checkpointed thread, `gpt-bridge` automatically rolls over (`allowAccountRollover: true` by default) to a fresh thread seeded with a compact `[Checkpoint Continuation Packet]`, preserving `agentId`, `taskKey`, and `previousThreadId`. Pass `allowAccountRollover: false` to fail closed instead.
2. **Quota Exhaustion Checkpoint Continuation**:
   - When a turn hits `QUOTA_EXHAUSTED` (or `AUTH_REQUIRED`), `gpt-bridge` atomically persists a bounded checkpoint (`taskKey`, `threadId`, `quotaResetsAt`, `retryAfterSec`, `interruptedPrompt`, `lastSummary`, `lastPlan`, `lastFileChanges`) before waking `gpt_wait_agents` and lists it in `gpt_doctor().recoverableCheckpoints`.
   - Keep the isolated worktree intact, wait without polling (e.g., schedule a one-shot timer for `quotaResetsAt` / `retryAfterSec` or wait for a background account switch), and then call `gpt_followup({ taskKey })` **without passing `prompt`** (`resumeCheckpoint: true` by default). `gpt-bridge` automatically resumes the saved `interruptedPrompt` with workspace/`git diff` inspection guidance so completed edits are preserved.

## Execution Loop for a Swarm Worker Driving GPT

1. **Verify workspace & bridge**: Confirm you are inside an isolated `share`/`branch` workspace when using `mode: "rw"`, and call `gpt_doctor` (or `gpt_doctor({ reloadAuth: true })` after a manual account switch) if model catalog or auth state is unknown.
2. **Spawn or fork with idempotency & durability**: Call `gpt_spawn_agent` with `requestId: "<swarm-worker>-<task>"`, `taskKey: "<swarm-task>"`, clear acceptance criteria, explicit `cwd`, and optional `reasoningEffort` (`max`/`ultra`/`persistent` when supported by the chosen model). Threads default to `ephemeral: false` and `taskKey` auto-persists `threadId` on disk, so later waves or post-restart sessions resume seamlessly via `gpt_spawn_agent({ taskKey })` or `gpt_followup({ taskKey, prompt })` (keep `model` explicit — e.g., `"gpt-6.3-astra"` matching the parent — to prevent `config.toml` fallback without breaking prompt-cache prefixes, while omitting unchanged `mode`/`developerInstructions` and avoiding re-sending large `files` on follow-ups).
3. **Relay board direction**:
   - While GPT is `running`, use `gpt_wait_agents` + `gpt_steer` if another Swarm teammate posts an interface update or constraint on the board.
   - If GPT asks clarifying questions (`waiting_input`), escalate via the Swarm board if design-level, then pass the decision via `gpt_followup({ agentId, answers })`.
   - If GPT stops with `errorCode: "QUOTA_EXHAUSTED"`, keep the workspace untouched, wait non-polling until reset or account switch, and continue via `gpt_followup({ taskKey })`.
4. **Independent Verification Before Reporting**:
   - Inspect `gpt_result` (`fileChanges`, `commands`, text), inspect actual modified files in your workspace, and run your own test/build command. Never relay unverified claims to the Swarm board.
5. **Cleanup**: Call `gpt_close_agent` before posting final completion to `@coordinator`.
