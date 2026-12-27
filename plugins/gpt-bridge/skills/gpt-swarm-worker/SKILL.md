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
   - For a common starting point, inspect the project in a persistent parent thread, then call `gpt_fork_agent({ sourceTaskKey, cwd, mode: "rw", prompt, taskKey, model, reasoningEffort, ephemeral: false })` with a distinct key and directory for each branch.
     - **`ro -> rw` `developerInstructions` isolation note**: Keep read-only rules out of the parent thread's persistent `developerInstructions` (put read-only scope notes in the parent user prompt instead, or explicitly pass updated `developerInstructions` on writable forks) so writable child branches do not inherit a stale read-only restriction.
3. **Temporary Windows worktrees**
   - On Windows, directories under `%USERPROFILE%` outside `%TEMP%` may grant sandbox users only read and execute access `(RX)`. This includes host share worktrees. Check actual writability as the worker. Place each `mode: "rw"` worktree on an authorized writable root or under `%TEMP%`. Use `git clone --no-hardlinks` for local clones, especially across NTFS volumes or permission boundaries, to avoid `EPERM` during copying or cleanup.

## Background Account Switch & Quota Recovery (`gpt-bridge` 5.1+)

1. **Background Account-Switch Hot Reload & Automatic Rollover**:
   - `gpt-bridge` tracks a zero-secret metadata fingerprint via `fs.statSync` only (`size`/`mtimeMs`/`ctimeMs` on `CODEX_HOME` auth/config files; it never reads credential contents) plus server `account/updated` / `auth/*` notifications.
   - When idle, the next `gpt_doctor`, `gpt_spawn_agent`, `gpt_fork_agent`, or `gpt_followup` automatically restarts `codex app-server`, refreshes auth (`includeToken: false`, `refreshToken: true`), and reloads `model/list`.
   - When any GPT subagent is actively `running` or `waiting_input`, hot reload is deferred (`authReloadDeferred: true`) so in-flight turns are never killed; reload runs automatically once idle, or immediately via `gpt_doctor({ reloadAuth: true, forceReload: true })` (which gently interrupts active turns and saves checkpoints first).
   - If the newly switched account rejects native `thread/resume` or `thread/fork` for a persisted `taskKey` or checkpointed thread, `gpt-bridge` automatically rolls over (`allowAccountRollover: true` by default) to a fresh thread seeded with a compact `[Checkpoint Continuation Packet]`, preserving `agentId`, `taskKey`, and `previousThreadId`. Pass `allowAccountRollover: false` to fail closed instead.
2. **Quota Exhaustion Checkpoint Continuation**:
   - When a turn hits `QUOTA_EXHAUSTED` (or `AUTH_REQUIRED`), `gpt-bridge` atomically persists a bounded checkpoint (`taskKey`, `threadId`, `quotaResetsAt`, `retryAfterSec`, `interruptedPrompt`, `lastSummary`, `lastPlan`, `lastFileChanges`) before waking `gpt_wait_agents` and lists it in `gpt_doctor().recoverableCheckpoints`.
   - Keep the isolated worktree intact. Close the turn handle and wait without polling for `quotaResetsAt`, `retryAfterSec` or an account switch. Check the matching checkpoint for `promptlessRecoverable: true`. Call `gpt_followup({ taskKey, cwd, mode, model, reasoningEffort })` **without passing `prompt`** (`resumeCheckpoint: true` by default). The bridge restores `interruptedPrompt` with workspace and `git diff` inspection guidance to preserve edits. Verify `resumedFromCheckpoint: true` and a `turnId` before reporting resumed work.

## Execution loop

1. **Verify the workspace.** Check the assigned directory and `gpt_doctor` output, including `threadFork` for parallel branches. Explicitly pin `model` and `reasoningEffort` on every spawn, fork, retry and continuation, including prompt-free checkpoint recovery, to avoid lower `config.toml` defaults. Select an authorized effort advertised for that model.
2. **Start or resume a durable task.** Give `gpt_spawn_agent` a stable `requestId` for idempotent retries, a distinct `taskKey` per task, explicit `cwd` and `mode`, both pins and clear acceptance criteria. Use `ephemeral: false` on spawn and fork. To preserve prompt-cache prefixes, omit unchanged `developerInstructions` and avoid resending large `files`. Check that the task binding was saved. Reuse it across waves and restarts with `gpt_followup({ taskKey, cwd, mode, model, reasoningEffort, prompt })`.
3. **Relay updates**
   - Use `gpt_wait_agents` and send changes in requirements with `gpt_steer` while a turn runs.
   - If the agent enters `waiting_input`, obtain any required decision and pass it via `gpt_followup({ agentId, answers, model, reasoningEffort })`.
   - On `QUOTA_EXHAUSTED`, follow the checkpoint recovery steps above.
4. **Collect results and release the workspace.** Read all needed `gpt_result` pages. The first `mgr.getResult()` page stores `commands` and `fileChanges` arrays under `first.structured`. Count retained entries once per turn from `first.structured?.commands` and `first.structured?.fileChanges`. Only if an array is absent, use a wrapper's finite numeric `commandCount` or `fileChangeCount`. Preserve `0` (`0 !== null`). Report missing or non-numeric counts as `null` (unknown). Close the handle with `gpt_close_agent` and `forgetTask: false`, then verify the receipt as in Layer A.
5. **Verify independently.** Once the writer has closed, inspect the actual diff and run the relevant tests or build in the shared workspace. Report the evidence to the coordinator.

## Three-layer lifecycle and completion gate

**Layer A. Release each turn handle.** At every turn or wave boundary call `closeAgent({ agentId, forgetTask: false })` for each active handle. Verify the normalized `closed: true` receipt before reusing the directory. This releases the `WORKSPACE_BUSY` lock and keeps the resumable `taskKey` binding. A failed or unknown close blocks reuse. The host seat stays alive in `waiting`.

**Layer B. Reuse seats and worktrees.** A turn, stage, wave or branch merge shows local progress only. Keep the monitor, lead writer, independent reviewer and multi-wave workers in `waiting`. Wake the same seats for the next wave. Protect unique edits. After lock release and a clean status, fast-forward or safely rebase the authorized worktree onto the new `HEAD`. Stop on conflicts.

For a disposable reproduction probe, prefer `inherit` with `cwd` pointing to a dedicated `%TEMP%` copy managed under `TempLease1`. Capture evidence and confirm `closed: true` before deleting only that copy. Never merge it. Keep the seat available.

**Layer C. Verify all four conditions together before retiring expansion seats.** An empty queue at a stage, wave or branch merge never justifies retirement. Recheck the latest plan and revision whenever work changes.

1. All dynamic plans and TODOs are complete, including mid-run additions, splits, defect repairs, revisions, checklists and handoff items. Verify zero pending, zero in progress and zero unresolved `HOLD` or `BLOCKED` items. Exclude only formal cancellations or user-approved `deferred` records with scope, reason, owner and release condition.
2. Verify all expected outcomes, metrics and acceptance criteria with evidence. Require `P0/P1 = 0` and a disposition for each confirmed `P2/P3` (`fixed | accepted | deferred | follow-up`). Obtain independent cross-family `CLEAR` where applicable and pass the root integration regression. Recording a disposition alone cannot remove planned work.
3. All handles are confirmed closed, approved commits have landed, isolated trees have no unmerged unique changes, and wrap-up and handoff records are synchronized.
4. Keep the core monitor, lead writer or coordinator and independent reviewer in `waiting` unless the user explicitly requests full team teardown. Retire only unneeded expansion seats or losing candidate seats.

Only two single-seat exceptions apply during execution.

- **2-Strike.** Stop and escalate after two consecutive failures with the same signature. Retire only an unrecoverable or looping worker. Preserve its edits, record the reason and replace it if its role is still needed.
- **Disposable probe branch.** Only an unmerged, one-use `TempLease1` probe branch clone created without `inherit` plus a `%TEMP%` copy qualifies. Capture evidence and confirm `closed: true` before retiring that branch seat. Never merge the probe.

## Direct Node.js use without MCP

From the installed plugin directory, import the ESM manager. Use a private, stable state directory per workflow, outside the worktree. Separate managers do not share in-memory workspace locks. The coordinator must still assign disjoint directories. The example expects an authorized model and effort, a fresh task key for each branch and an optional source key in the same state directory.

```js
import { GptAgentManager } from './src/agent-manager.js';

const countOf = (arr, n) => Array.isArray(arr) ? arr.length : (typeof n === 'number' && Number.isFinite(n) ? n : null);

export async function runWorker({ cwd, taskKey, sourceTaskKey, prompt, model, reasoningEffort }) {
  if (![cwd, taskKey, prompt, model, reasoningEffort].every(s => typeof s === 'string' && s.trim())) {
    throw new Error('Workspace, task key, prompt, model and effort are required');
  }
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
    const { agentId } = started;
    let turnError;
    try {
      if (!started.ok) throw new Error(started.error);
      if (started.taskBindingSaved === false) throw new Error('Task binding was not saved');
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
      return {
        ...first, text: pages.join(''), hasMore: false, nextOffset: null,
        commandCount: countOf(first.structured?.commands, first.commandCount),
        fileChangeCount: countOf(first.structured?.fileChanges, first.fileChangeCount),
      };
    } catch (error) {
      turnError = error;
      throw error;
    } finally {
      if (agentId) {
        const receipt = await mgr.closeAgent({ agentId, forgetTask: false });
        const closed = {
          ok: receipt.ok === true,
          closed: receipt.agentId === agentId && receipt.state === 'closed' && receipt.forgotTask === false,
        };
        if (!(closed.ok && closed.closed === true)) {
          throw new Error('Closure unconfirmed', { cause: turnError });
        }
      }
    }
  } finally {
    await mgr.shutdown();
  }
}
```

This example collects all pages of a non-interactive task. `mgr.getResult()` returns the retained arrays in `first.structured`. The wrapper reports their lengths once, including `0` for an empty array. A missing array with no finite numeric fallback yields `null` (unknown). Check `state`, `structured.error`, commands and file changes after it returns.

The manager reports `state: 'closed'` and `forgotTask: false`. The example normalizes that receipt for the same agent in `finally`. Confirm `closed.ok && closed.closed === true` before reusing the workspace. Keep the host seat in `waiting` and independently verify the diff after release. For interactive tasks, handle `waiting_input` with `mgr.followupAgent({ agentId, answers, model, reasoningEffort })` inside the wait loop before closing the agent.
