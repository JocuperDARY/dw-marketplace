---
name: gpt-swarm-worker
description: Run or coordinate persistent GPT subagents inside Antigravity /swarm teams by binding each writable GPT agent to an isolated swarm share or branch workspace.
---

# GPT Swarm Worker Integration

Use this skill when combining Antigravity `/swarm` multi-agent teams with `gpt-bridge` persistent GPT subagents.

## Core Architecture

Antigravity's `swarm` router spawns native Antigravity workers (`inherit`, `share`, or `branch` workspaces). `gpt-bridge` exposes Codex `app-server` threads via MCP tools (`gpt_spawn_agent`, `gpt_fork_agent`, `gpt_wait_agents`, `gpt_steer`, `gpt_followup`, `gpt_result`, `gpt_close_agent`) so either the **Coordinator** or an **Antigravity Swarm Worker** can drive persistent GPT subagents safely inside a swarm.

## Write-Domain & Isolation Rules (Mandatory)

1. **Read-only (`mode: "ro"`) reviewers/auditors can share `cwd`**:
   - Pass `mode: "ro"` explicitly for read-only reviewers (note: `gpt_spawn_agent` defaults to `mode: "rw"` on `balanced`/`max` profiles). Multiple `ro` GPT subagents (security audit, architecture review, bug hunt) may run concurrently on the same repository path alongside native read-only swarm members.
2. **Writable (`mode: "rw"`) GPT workers MUST have an isolated directory**:
   - Do **not** spawn two writable GPT workers (or a writable GPT worker alongside an active native writer) on the same directory.
   - `gpt-bridge` enforces `WORKSPACE_BUSY` across active writable GPT agents (`cwd` overlap check via canonical realpath).
   - **Pattern A (Swarm Worker as GPT Driver)**: Coordinator spawns an Antigravity worker with `swarm(action: "add", workspace: "share")` (or `"branch"`). That worker gets its own isolated working copy, runs `gpt_spawn_agent` with `cwd: <its own share/branch root>` and `mode: "rw"`, monitors/steers GPT, runs local verification, and posts results back on the Swarm board before Coordinator merges and kills the worker.
   - **Pattern B (Coordinator-driven Read-Only Reviewers + Dedicated Worktree Writer)**: Coordinator spawns `ro` GPT reviewers on the main workspace while delegating edits to a single dedicated git worktree or `share` workspace.

   - **Pattern C (Warmed Context + `gpt_fork_agent` Parallel Branches)**: Run a single read-only (`mode: "ro"`) or coordinator parent thread with a stable `taskKey` to inspect the codebase and warm the prompt cache, then call `gpt_fork_agent({ sourceTaskKey, cwd: <each share/branch root>, prompt, taskKey: "<branch-key>" })` to spawn parallel branches that inherit the parent conversation and cache prefix without re-reading the entire repo.

## Execution Loop for a Swarm Worker Driving GPT

1. **Verify workspace & bridge**: Confirm you are inside an isolated `share`/`branch` workspace when using `mode: "rw"`, and call `gpt_doctor` if model catalog status is unknown.
2. **Spawn or fork with idempotency & durability**: Call `gpt_spawn_agent` with `requestId: "<swarm-worker>-<task>"`, `taskKey: "<swarm-task>"`, clear acceptance criteria, explicit `cwd`, and optional `reasoningEffort` (`max`/`ultra`/`persistent` when supported by the chosen model). Threads default to `ephemeral: false` and `taskKey` auto-persists `threadId` on disk, so later waves or post-restart sessions resume seamlessly via `gpt_spawn_agent({ taskKey })` or `gpt_followup({ taskKey, prompt })` (omit unchanged `mode`/`model`/`developerInstructions` on resume and avoid re-sending large `files` on follow-ups to preserve prompt-cache hits).
3. **Relay board direction**:
   - While GPT is `running`, use `gpt_wait_agents` + `gpt_steer` if another Swarm teammate posts an interface update or constraint on the board.
   - If GPT asks clarifying questions (`waiting_input`), escalate via the Swarm board if design-level, then pass the decision via `gpt_followup({ agentId, answers })`.
4. **Independent Verification Before Reporting**:
   - Inspect `gpt_result` (`fileChanges`, `commands`, text), inspect actual modified files in your workspace, and run your own test/build command. Never relay unverified claims to the Swarm board.
5. **Cleanup**: Call `gpt_close_agent` before posting final completion to `@coordinator`.
