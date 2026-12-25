---
name: gpt-swarm-worker
description: Coordinate GPT workers from MCP clients or Node.js, with one owner per writable workspace and shared read-only reviews.
---

# GPT workers across hosts

Use this skill for a single delegated change, parallel worktrees, or concurrent audits. A coordinator or worker can drive Codex app-server threads with the same MCP tools. Clients with native team support can assign a share or branch to each writer.

## Capability-verified autonomous work

Run `gpt_doctor` first. Check authentication, model, supported effort and the thread features you plan to use. For an authorized single-module task, delegate diagnosis, implementation and tests directly to one `mode: "rw"` worker with an explicit `cwd` and file list. Windows `mode: "ro"` can deny test fixture creation in `%TEMP%` with `EPERM`. Check actual filesystem access before reporting a successful run.

## Write-Domain & Isolation Rules (Mandatory)

1. **Read-only (`mode: "ro"`) reviewers/auditors can share `cwd`**:
   - Pass `mode: "ro"` explicitly for read-only reviewers (note: `gpt_spawn_agent` defaults to `mode: "rw"` on `balanced`/`max` profiles). Multiple `ro` GPT subagents (security audit, architecture review, bug hunt) may run concurrently on the same repository path alongside native read-only swarm members.
2. **Give each writable worker exclusive use of its directory**
   - Do **not** spawn two writable GPT workers (or a writable GPT worker alongside an active native writer) on the same directory.
   - `gpt-bridge` enforces `WORKSPACE_BUSY` across active writable GPT agents (`cwd` overlap check via canonical realpath).
   - For parallel writes, allocate a separate Git worktree or host-provided share or branch for each task. A host can launch the agents directly. Supply the worktree root as `cwd`.
   - Keep reviewers in `ro` on a stable snapshot. Each writer should verify its own branch before the coordinator reviews the diff.
   - For a common starting point, inspect the project in a persistent parent thread, then call `gpt_fork_agent({ sourceTaskKey, cwd, mode: "rw", prompt, taskKey })` with a distinct key and directory for each branch.
     - **`ro -> rw` `developerInstructions` isolation note**: Keep read-only rules out of the parent thread's persistent `developerInstructions` (put read-only scope notes in the parent user prompt instead, or explicitly pass updated `developerInstructions` on writable forks) so writable child branches do not inherit a stale read-only restriction.
3. **Temporary Windows worktrees**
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

## Execution loop

1. **Verify the workspace** — Check the assigned directory and `gpt_doctor` output, including `threadFork` for parallel branches.
2. **Spawn or fork with idempotency & durability**: Call `gpt_spawn_agent` with `requestId: "<swarm-worker>-<task>"`, `taskKey: "<swarm-task>"`, clear acceptance criteria, explicit `cwd`, and optional `reasoningEffort` (`max`/`ultra`/`persistent` when supported by the chosen model). Threads default to `ephemeral: false` and `taskKey` auto-persists `threadId` on disk, so later waves or post-restart sessions resume seamlessly via `gpt_spawn_agent({ taskKey })` or `gpt_followup({ taskKey, prompt })` (keep `model` explicit — e.g., `"gpt-6.3-astra"` matching the parent — to prevent `config.toml` fallback without breaking prompt-cache prefixes, while omitting unchanged `mode`/`developerInstructions` and avoiding re-sending large `files` on follow-ups).
3. **Relay updates**
   - Use `gpt_wait_agents` and send changes in requirements with `gpt_steer` while a turn runs.
   - If the agent enters `waiting_input`, obtain any required decision and pass it via `gpt_followup({ agentId, answers })`.
   - If GPT stops with `errorCode: "QUOTA_EXHAUSTED"`, keep the workspace untouched, wait non-polling until reset or account switch, and continue via `gpt_followup({ taskKey })`.
4. **Collect results and release the workspace** — Read `gpt_result`, including all needed pages, commands and file changes. Call `gpt_close_agent` with `forgetTask: false` to retain the thread binding.
5. **Verify independently** — Once the writer has closed, inspect the actual diff and run the relevant tests or build in the shared workspace. Report the evidence to the coordinator.

## Direct Node.js use without MCP

From the installed plugin directory, import the ESM manager. Use a private, stable state directory per workflow, outside the worktree. Separate managers do not share in-memory workspace locks. The coordinator must still assign disjoint directories. The example expects an authorized model and effort, a fresh task key for each branch and an optional source key in the same state directory.

```js
import { GptAgentManager } from './src/agent-manager.js';

export async function runWorker({ cwd, taskKey, sourceTaskKey, prompt, model, reasoningEffort }) {
  const env = { ...process.env, GPT_BRIDGE_STATE_DIR: '/path/to/private/bridge-state' };
  const mgr = new GptAgentManager({ env });
  try {
    const report = await mgr.doctor();
    const supported = report.models?.some(m => (m.id === model || m.model === model)
      && m.supportedReasoningEfforts.includes(reasoningEffort));
    if (!report.ok || !supported || (sourceTaskKey && !report.capabilities.threadFork)) {
      throw new Error('Check model, effort and thread capabilities');
    }
    const task = { cwd, taskKey, prompt, model, reasoningEffort, mode: 'rw', ephemeral: false };
    const started = sourceTaskKey
      ? await mgr.forkAgent({ ...task, sourceTaskKey })
      : await mgr.spawnAgent(task);
    if (!started.ok) throw new Error(started.error);
    const { agentId } = started;
    try {
      let waited;
      do {
        waited = await mgr.waitAgents({ agentIds: [agentId], timeoutMs: 30000 });
        if (!waited.ok) throw new Error(waited.error);
      } while (waited.timedOut);
      const first = mgr.getResult({ agentId });
      if (!first.ok) throw new Error(first.error);
      const pages = [first.text];
      let offset = first.nextOffset;
      while (offset !== null) {
        const page = mgr.getResult({ agentId, turnId: first.turnId, offset });
        if (!page.ok) throw new Error(page.error);
        pages.push(page.text);
        offset = page.nextOffset;
      }
      return { ...first, text: pages.join(''), hasMore: false, nextOffset: null };
    } finally {
      const closed = await mgr.closeAgent({ agentId, forgetTask: false });
      if (!closed.ok) throw new Error(closed.error);
    }
  } finally {
    await mgr.shutdown();
  }
}
```

This example collects all pages of a non-interactive task. Check `state`, `structured.error`, commands and file changes after it returns. Verify the workspace independently once the writer has closed. For interactive tasks, handle `waiting_input` with `mgr.followupAgent` inside the wait loop before closing the agent.
