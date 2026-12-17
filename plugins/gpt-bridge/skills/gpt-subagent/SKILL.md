---
name: gpt-subagent
description: Delegate persistent multi-turn coding, code review, diagnosis, or independent sub-tasks to GPT via gpt-bridge app-server MCP subagents in Antigravity, Claude Code, or Codex.
---

# GPT Subagent (`gpt-bridge` 4.2+)

Use the `gpt-bridge` MCP server to run persistent, multi-turn GPT subagents backed by official `codex app-server --listen stdio://` threads instead of blocking on one-shot CLI calls.

## When to Use

- Second-opinion architecture/code review, bug localization, or differential diagnosis on tricky diffs.
- Isolated parallel investigation or implementation sub-tasks that benefit from a dedicated persistent GPT context window.
- Structured JSON extraction (`outputSchema`) or multimodal screenshot inspection (`images` inside `cwd`).

## Workflow (Persistent Async Subagent)

1. **Pre-flight check (zero model calls)**:
   - Call `gpt_doctor` once per session if availability or available models are uncertain.
   - It verifies local Codex binary resolution, ChatGPT/API auth status (without exposing tokens), and returns the live non-retired `model/list` catalog + resolved `fast`/`balanced`/`max` presets.

2. **Spawn or Resume (`gpt_spawn_agent`)**:
   - Required/key parameters:
     - `prompt`: Clear task brief and acceptance criteria (required for new threads; optional when attaching an existing `threadId`).
     - `cwd`: Target workspace directory (never pass `.codex`, `.ssh`, `.gemini/config`, `.cc-switch`, or `/`).
     - `mode`: `"rw"` (`workspace-write` — default for `balanced`/`max` profiles; strictly one active writer per overlapping directory), `"ro"` (`read-only` — pass explicitly for concurrent parallel reviewers/researchers), or `"full"`.
     - `profile` / `model` / `reasoningEffort`: Pick `"fast"` (`gpt-6.1-terra`), `"balanced"` (`gpt-6.2-sol`), or `"max"` (`gpt-6.2-astra`), OR specify any non-retired model returned by `gpt_doctor`. `reasoningEffort` dynamically supports `"max"`, `"ultra"`, `"persistent"`, and all levels advertised by the model in `gpt_doctor`.
     - `ephemeral`: Defaults to `false` so Codex persists thread history to disk; set `true` only for disposable in-memory threads.
     - `taskKey`: Optional persistent logical task name (e.g., `"repo-auth-refactor"`). Automatically remembers `threadId` on disk across `gpt_close_agent` and MCP restarts (pass `resetTask: true` to start fresh).
     - `threadId`: Pass a previously returned `threadId` to resume a durable session across MCP/app-server restarts via `thread/resume`.
     - `requestId`: Pass a stable ID when retrying so spawns stay idempotent.
     - `files` / `images`: Always workspace-relative paths inside `cwd` (`outputFile` and `images` outside `cwd` are rejected).
   - Returns `{ agentId, threadId, taskKey, turnId, state: "running", ephemeral, cursor }`.

3. **Wait & Monitor (`gpt_wait_agents` + `gpt_result`)**:
   - Do parallel host work first if available, then call `gpt_wait_agents({ agentIds: [...], sinceCursor })` to sleep on events without polling loops.
   - Inspect states:
     - `completed` / `interrupted` / `failed`: Read paginated full text and structured telemetry (`commands`, `fileChanges`, `plan`, `tokenUsage`) with `gpt_result({ agentId, offset, limit })`.
     - `waiting_input`: Read `pendingQuestions` from wait/result, then answer via `gpt_followup({ agentId, answers, prompt })` or `gpt_steer`.

4. **Guide, Fork, or Continue (`gpt_steer`, `gpt_followup`, `gpt_fork_agent`, `gpt_interrupt`)**:
   - Mid-turn course correction (while `state === "running"`): call `gpt_steer({ agentId, message })`.
   - Next turn on the same conversation thread (after `completed` or `interrupted`): call `gpt_followup({ agentId, prompt })`, or pass `taskKey` / `threadId` directly (`gpt_followup({ taskKey, prompt })`) after an MCP server restart. Supports optional `effort`, `mode`, and `model` overrides (omit `model`/`mode`/`cwd`/`developerInstructions` on resume when unchanged to maximize prompt-cache hit rate; do not re-inject large `files` on every turn).
   - Branch parallel explorations from a warmed parent context (`gpt_fork_agent`): call `gpt_fork_agent({ sourceAgentId | sourceThreadId | sourceTaskKey, cwd, prompt, taskKey })` to inherit parent conversation history and prompt-cache prefix into an isolated child branch.
   - Stop a runaway or superseded turn: call `gpt_interrupt({ agentId })`.

5. **Close cleanly (`gpt_close_agent`)**:
   - Always close agents when finished to release write-domain locks and child resources. Saved `taskKey -> threadId` bindings remain on disk for later resumption unless `forgetTask: true` is passed.

## Compatibility & Safety Rules

- `gpt` remains available for small, synchronous one-shot queries.
- All `app-server` threads run with `approvalPolicy: "never"`; unexpected command/file/permission approval requests are automatically declined, never silently granted.
- Never run two `mode: "rw"` (or `"full"`) GPT agents on the same or nested directories — `gpt_spawn_agent` enforces `WORKSPACE_BUSY`.
- Verify any code changes or test claims reported by GPT against actual files/commands in your workspace before reporting completion.
