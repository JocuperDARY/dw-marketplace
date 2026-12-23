# Task resource control

This reference explains the executable resource-control helpers carried forward from the 5.2.0 implementation. In the 5.3.0 package they remain a compatibility surface: they keep records and return decisions. They do not start agents, stop processes, delete directories, reserve a GPU, or call a remote service; the host still performs an approved action and reports what actually happened.

TaskResourceManager is the 5.3 operational facade for open, startCommand, observe, stop, and
close. It accepts an executable plus an argument array, registers before launch, persists recovery state below the host data root, re-observes identity before action, and leaves unresolved or drifted state at HOLD. Recovery after interruption is host-owned: reload the persisted record, re-observe identity, and invoke only a currently authorized manager operation. The manager coordinates these helpers; it does not widen their authority.

Manager journal operations are serialized: a pending start, observation or stop rejects a second operation before its adapter action. Started commands may continue running concurrently. Final close persists and reads back the real tracker close before releasing the recovery writer through the store. The durable reason `TRACKER_CLOSED_WRITER_RELEASE_PENDING` describes this ordering; the public manager returns `CLOSED` only after the store confirms release. Unverified final persistence or writer release returns public `HOLD`, with the evidence and any unreleased lease retained. A durable tracker `CLOSED` record alone does not prove writer-lease absence; recovery must observe the current lease separately. The package includes a [Windows command adapter](windows-command-adapter.md) as well as synthetic protocol fixtures; temporary-storage and other host adapters remain separate work.

The manager passes `timeoutMs` and `actionTimeoutMs` to the adapter and awaits its result. It does not independently interrupt a stuck third-party adapter or cancel late OS side effects. The Windows command adapter supplies its own native deadline, private Job cleanup and bounded control channel; other adapters need equivalent evidence for any hard deadline claim. The queue itself returns scheduling decisions; the opt-in [command dispatcher](resource-command-dispatcher.md) connects these decisions to prepared commands, their exact scope close results, and capacity release. It does not reserve physical GPU devices or dispatch arbitrary host agents. See the [automation coverage](../../dw-tooling/references/automation-coverage.md) for the distinction between libraries, connected entry points, and host validation.

## Managed dispatch and recovery

For managed identity, recovery or lifecycle verification, root accepts results and is the default sole writer. Each child receives an immutable packet with goals, inputs and hashes, exclusive paths and resources, permissions and prohibitions, output schema, validation, deadline, progress reports, cleanup and return channel. Parallel work requires independent inputs or safe shared reads and disjoint writes.

1. Open the plan and resource ledger. Inject trusted filesystem and observation resolvers when creating the tracker. Register a nonempty set of resources in one exact scope before admission. Append events for each acquisition and release with owner, parent, generation, quota, compound identity and teardown conditions. Bind actual identities from launch receipts. Never invent a reserved PID or adopt an existing process.
2. Use one decision per check. With only one-way delivery, use a complete one-result assignment or run serially. Serialize overlapping writes or isolate them. Reattach orphans only on a full identity match. A communication failure changes topology only. Keep route mismatches unverified. Process and storage findings apply to their own checks; if correctness and cleanup disagree, return overall hold.
3. Apply the cross-platform limit `K` below. Missing capacity evidence blocks admission. For non-thread-safe native bindings, prohibit `ThreadPoolExecutor`. Run serially if admitted or bound `ProcessPoolExecutor` to `K`. Stage inputs before publishing work to an atomic ready queue and require numerical equivalence across GPU capacities and clouds before moving work. Arrange automatic instance shutdown on lost supervision and verify release. Reserve one GPU exclusively for comparative benchmarks. Investigate sustained compute below `50%` and pursue `85%` of the schedulable pool only within peak KV-cache and safety limits.
4. Persist retry counters in a monotonic compare-and-swap (CAS) store. Stop on repeated immutable failure fingerprints or exhausted budgets. Preserve evidence and record a `LoopSummary`. If the one bounded exit attempt repeats the same failure family, stop. Restore capacity only on the exact tracker close result for that task and any required native release evidence.

Build the optional [Windows supervisor](process-supervisor.md) explicitly for stdio MCP or session commands. It binds Job Objects atomically and bounds teardown on transport or parent exit. Use the direct backend for bounded commands and the [adapter](windows-command-adapter.md) for persisted records; the Windows test runner shares this backend. Respect deadlines and output limits while keeping quiet connected sessions alive. The opt-in [POSIX process-group backend](posix-command-backend.md) has narrower containment.

Only platform adapters perform OS operations. Reject concatenated shell commands. On recovery reload the host record, recheck identity and authorization, then allow only bounded actions. Never stop or delete by PID, name, TTL or path alone. A request, projection or queue decision cannot establish execution or release; unknown identity or cleanup leaves the task on `HOLD`. The manager, tracker, store, validators and dispatcher maintain separate input and failure limits, and temporary roots, host messaging and installed-host integration require separate adapters or checks. Local and mock runs cannot verify native or installed-host behavior. Before `COMPLETE`, check [phase evidence and reclamation](evidence-and-artifacts.md); Git and external actions still require their own authorization.

## Scheduled audit gate

A scheduled audit is only a policy-timed trigger for another bounded read-only observation. It does not create, grant, inherit, refresh, or expand cleanup authority or termination authority. Cadence is host policy, not a universal interval. Each run must reacquire the current owner, run/session, scope, lease and manager generation, complete process identity, teardown condition, policy references, and action authorization; a prior run's PID, status, classification, or receipt is historical evidence only.

Give the audit itself a tracked resource scope, timeout, output bound, backoff, and teardown record. Prefer counters, hashes, and precise paths over an unbounded process, event, tracked-file, or untracked-file listing. Detect repeated source-control enumeration by observing existing commands and I/O; do not create the same polling loop as the measurement. Process names such as Git, Node, a renderer, an endpoint-security worker, or a GPU client may select observations but never a stop target.

If audits overlap, skip, coalesce, or `HOLD` the later run; never perform concurrent remediation. One audit may classify ownership, progress, task relevance, and next action, but an obsolete candidate or `SUSPECTED_HUNG` result only enters further diagnosis. It does not authorize a graceful request, force termination, deletion, configuration change, or capacity release. Unknown ownership, identity, generation, side effects, external waits, action state, or authority remains `OBSERVE_ONLY` or `HOLD`.

Use the pre-action, recovery, backup, and post-action comparison contract in [resource-lifecycle.md](resource-lifecycle.md). A textual report, timer firing, cleanup request, adapter return, or lower process count is not an execution or absence receipt.

## Track every resource created for a task

Use `TaskResourceTracker` for child agents, threads, process trees, terminal or command sessions, ports, temporary storage, artifacts, and limited compute resources.

Always register before launch. Open one root `ResourceScope`, then open a child scope for each delegated unit. A resource record includes its purpose, owner, parent, scope, generation, quota, close condition, acquisition order, and evidence references. After the host creates the resource, call `bind` with the observed compound identity. A name, PID, age, or path alone is not enough.

The owner and generation must match the original record. Process identity also checks the executable, arguments, start time, parent, launch nonce, and host run ID when they are observable. Temporary storage keeps its canonical root and path identity checks. A changed owner, parent, scope, generation, process identity, or path identity stops release and returns `HOLD`.

`observe` always uses the existing 5.1.0 process and temporary-storage safety functions retained by the 5.3.0 compatibility surface; callers cannot replace them with a function that simply says “released.” The tracker compares each process observation with the identity, scope and generation recorded by `bind`. A host-owned observation resolver must authenticate any observation that could authorize exact termination, exact temporary removal, or downstream release. The real-path filesystem resolver is injected once when the tracker is created. A resolver supplied inside an individual observation is ignored, so a child task cannot approve its own temporary-directory removal. The tracker records the decision but never carries it out. A request to stop or reclaim is not proof of success.

The resolvers, limits, resource records, scope records, history, counters, and hashes are private tracker state rather than writable instance properties. Tracker and scope objects expose only their public operations, and returned snapshots are detached and deeply immutable. Callers therefore cannot replace a trusted resolver or edit a record to manufacture a release.

Release also needs type-specific absence verification or retention proof. Examples include `child_closed` for an agent session, `terminal_absent` for a terminal session, `port_absent` for a port, and `compute_released` for constrained compute. A retained output artifact uses `confirmRetention` with a sealed-artifact proof and host-approved retention reference; it remains `RETAINED` rather than being reported as removed. A later unsafe observation cancels an earlier release decision.

When a scope closes, child scopes are checked before the parent. Within one scope, the most recently acquired resource is checked first. If a child is not confirmed absent, its parent remains active. Once a scope closes successfully, every later close returns the same frozen result without adding events, even when unrelated scopes change. If an unfinished close receives new evidence, only its unresolved release checks are reconsidered.

Use `exportHistory()` to retain the ordered records. Every entry contains the owner, run, generation, previous-entry hash and its own hash. Before changing live state, the tracker reserves all history entries needed by that operation; the first close reserves both its request and evaluation entries. If the count, event-size, history-size, input-size, or state-size limit would be exceeded, the operation leaves both live state and history unchanged. `TaskResourceTracker.fromHistory()` applies the same configured limits and accepts only a complete ordered history for the same owner, run and generation. It also requires a host-owned history resolver to authenticate the expected final hash. The hashes detect content changes but do not establish who supplied the history. After a crash or host restart, rebuild the tracker and obtain fresh observations before deciding whether anything may be stopped or removed.

`exportLedgerProjection()` returns conservative hints taken from events that actually occurred in tracker history. It does not invent start, quiesce, exit, reclaim, or retention actions, and it sets `projectionIsResourceLedger: false`. The host must build the real `ResourceLedger1` events from action receipts, add timestamps, actor and identity references, validate that ledger, and only then produce `ExecutionReceipt1`. A tracker result, hint set, or queue snapshot never replaces that completion record.

## Stop a repeated error cycle

`FailureLoopGuard` computes its own versioned failure identity from the phase, checkpoint, error class and code, canonical command or test ID, relevant hashes, observable environment, and side-effect state. It ignores caller-provided fingerprints, wrapper wording, log paths, prompt wording, and unrelated timestamps. A simple canonical operation ID can be used directly. A shell-wrapped or otherwise ambiguous observed command must be mapped by a host-owned `operationIdentityResolver` to an immutable `canonicalOperationId` and `bindingRef`; missing, malformed, or drifting bindings stop the operation. The library does not guess by stripping shell prefixes.

Retry and repair have separate budgets. A temporary failure may use a retry only when side effects are known to be absent and an idempotency key plus named retry policy are present. A code repair needs host-verified evidence for a code defect, a stated hypothesis, a narrow change hash and scope, and a validation method. Permission, network, disk, driver, sandbox, service, or unavailable-hardware problems do not authorize code changes. Classification and evidence come through host-owned resolvers rather than caller labels alone.

When the same failure returns, or a budget is exhausted, stop new retry, repair, and delegation for that work unit. Only a stop condition recorded by the guard makes the current generation eligible for a `LoopSummary`; a caller cannot summarize a first repair early to obtain an extra attempt. The summary contains the common failure identity, trigger, first and latest occurrence, attempts, hypotheses, changes, unchanged observations, new evidence, environment status, side effects, last successful state, resources still running, and any user decision needed. The same failure generation reuses the same summary, and exit selection accepts only the failure's current generation.

After the summary, choose one supported exit method with verified evidence and a current authorization reference: minimize the reproduction, change the observation method, use a justified implementation path, restore a known working state when separately authorized and reversible, wait for an external change, ask the user, or stop and preserve evidence. At most one bounded next attempt is allowed for the stable failure family. Changing an output-artifact hash does not create another allowance. If that attempt produces the same failure without new evidence, stop immediately and reuse the existing summary; do not start another summary-attempt cycle.

The guard requires a host store keyed by run and guard ID plus a host-owned state resolver. Every saved state carries a monotonic revision, the previous state hash, and its own hash. Saving uses compare-and-swap against the expected revision and hash, requires an exact acknowledgement, reads the state back, and asks the host resolver to confirm that it is current. A stale writer, replayed old snapshot, no-op save, or conflicting writer stops the operation. If saving fails, the guard restores its in-memory budgets, summaries, generations, evidence, and consumed exit state to the last saved version. Failure count, records per generation, generations per failure, evidence references, and serialized state bytes all have configured limits.

## Schedule parallel work from observed resources

`ResourceAwareQueue` uses four active states:

- `ready`: the profile, dependencies, authorization, and root scope are valid;
- `running`: capacity has been assigned to the task and its resource scope remains active; the dispatcher's phase and host receipt distinguish selected work from a confirmed process start;
- `blocked`: information, authorization, a dependency, or a safe resource fit is missing;
- `draining`: the task has ended or was cancelled, but its resources are still being checked and released.

A completed, failed, or cancelled result does not free capacity. Each profile contains an authorization reference, a non-empty `trackedResourceIds` list, and the exact tracker `{ ownerId, runId, scopeId, generation }`. The existing bound-resource path requires active, unreleased identities in that scope. The command dispatcher instead uses a formal prepared-resource claim: declarations remain unbound until the real start receipt arrives. A reservation is not a process identity. The scope belongs to one task; missing resources, a stale claim, or a second task using the same scope are rejected. `confirmReleased` consumes that task's exact close result. A literal `{ status: "CLOSED" }`, another task's result, a modified copy, or a result for untracked resources is rejected. The Windows host additionally requires native release before capacity can be returned. Until verification succeeds, the task stays `draining`, its resource use remains reserved, and conflicting work cannot start.

Only a command that was never dispatched, or an exact trusted launch-failure receipt proving no resource was acquired and the supervisor closed, may follow the formal no-start release path. An exception, missing identity, or unknown launch outcome is insufficient. Preparation, release and no-start events remain in manager history; a restarted caller does not automatically replay queued work. See [command dispatch](resource-command-dispatcher.md) for the bounded API and batch-failure behavior.

Each task profile states GPU count and capabilities, whether devices are exclusive or explicitly shareable, soft and hard VRAM needs, CPU, RAM, I/O, duration estimate and confidence, dependencies, priority, wait time, and resources reserved for foreground or external work. Host observations include GPU capabilities. Without stable device IDs, shared and exclusive work are conservatively kept apart: an active shared claim blocks an exclusive claim, and an active exclusive claim blocks shared work. Missing required values place the task in `blocked`; the queue does not guess.

Admission checks all resource dimensions together and honors the host concurrency limit. If the first long task cannot fit yet, another task may use the gap only when its declared maximum duration ends before both the backfill limit and the waiting task's remaining reservation time. The 5.3.0 package retains the 5.2.0 implementation boundary and does not implement checkpoint or pause commands, so `preemptible: true` does not relax this rule. The queue records a reservation for the waiting task. Once its maximum wait is reached, it is promoted ahead of fresh high-priority work; later work cannot keep taking that reservation. This prevents long-term starvation. A policy-defined maximum task count and explicit removal of unreferenced terminal entries keep queue memory bounded.

Any start, completion, timeout, failure, or cancellation moves the task toward `draining`. New work fills released space only after the tracker verifies release. An out-of-memory risk, unsafe temperature or power condition, foreground slowdown, or unprotected external lease reduces concurrency or stops scheduling before utilization is considered.

Queue state-changing operations are synchronous and non-reentrant. If an authorization callback tries to schedule or mutate the same queue, the nested operation is rejected and cannot produce a second start decision. After every host callback, the queue also rechecks the operation version and task state before publishing a result.

### Cross-platform concurrency admission and host throttling

Prohibit unbounded automatic worker fan-out (such as `pytest -n auto` or unconstrained solver pools) for heavy test suites, numerical solvers, or multi-agent subprocess runs on both Windows and POSIX hosts. Measure single-worker peak memory or OS commit delta (`peak_worker_mem = single-worker ΔCommitTotal / PeakPagefileUsage` on Windows, or peak RSS on POSIX) against available host commit headroom (`free_mem_or_commit = CommitLimit - CommitTotal` on Windows, or available RAM on POSIX), then size concurrency dynamically with the fail-closed admission formula:

```text
raw_K = min(free_licenses, floor((free_mem_or_commit - safety_reserve) / peak_worker_mem))
K = 0 (HOLD / blocked in queue)  if free_licenses < 1 or raw_K < 1
K = 1                            if raw_K >= 1 and heterogeneous_heavy_mutex is active
K = raw_K                        otherwise
```

Never force `K = 1` when `free_licenses < 1` or `raw_K < 1`; queue admission must fail closed (`K = 0` / `blocked` / `HOLD`) until sufficient licenses and memory/commit headroom are observed. Admit `K = 1` under `heterogeneous_heavy_mutex` (such as shared-memory or solver contention) only when `raw_K >= 1`. Prohibit `ThreadPoolExecutor` (or multi-threaded in-process pools) around non-thread-safe C/C++/Fortran/FFI extensions, native solvers, or runtime bindings to prevent silent deadlocks or memory corruption; use `ProcessPoolExecutor` bounded by `K` or serial execution instead. Pin native math and threading pools (`OMP_NUM_THREADS`, `MKL_NUM_THREADS`, and equivalent runtime variables) to avoid thread oversubscription across concurrent workers, coordinate multi-agent host load through a global host semaphore (plus OS job or commit limits where available), pass `-p no:cacheprovider` on heavy test runs when cache contention occurs, and never terminate unverified external processes (`unknown_hold_no_kill`).

### Pre-staged cloud queues, numerically equivalent spillover, and dead-man shutdown

When running multi-stage workloads on contested cloud compute pools, overlap local preparation (coding, validation, and artifact staging) for stage `N+1` while remote compute executes stage `N`, feeding an atomic claim-based ready queue so acquired GPUs transition to the next unit within seconds without releasing capacity back into contested queues.

- **Official CLI/SDK 3-layer `HTTP 503` diagnosis**: On repeated capacity denials, diagnose strictly via official CLI/SDK status commands across three redacted layers—(1) session validity, (2) account quota or entitlement eligibility, and (3) official endpoint reachability. Never send undocumented XSRF or private-API probes.
- **Numerically equivalent multi-VRAM and multi-cloud spillover**: Never hard-bind scheduling to a single high-VRAM tier (for example, 80 GiB GPU tiers). Spill eligible jobs onto available lower-VRAM tiers (for example, 40 GiB GPU tiers) or other authorized cloud pools strictly through numerically equivalent techniques—activation checkpointing, tensor/pipeline sharding, gradient accumulation, or non-timed parameter offloading. Never apply unapproved precision downgrades or quantization without explicit user approval and controlled ablation.
- **Elastic scaling, dead-man fuse, and spend caps**: Scale active GPU counts dynamically with queue depth and verify billing drops to zero (`0.00/hr`) upon drain. Equip every remote compute instance with an in-instance dead-man auto-shutdown fuse (idle self-termination) plus explicit maximum GPU-count and spend caps so local restarts or network disconnects cannot cause runaway billing.

### GPU measurements

The schedulable VRAM pool is physical VRAM minus driver use, desktop use, external tasks, foreground reserve, and the host safety reserve. Report task use as a fraction of that pool, not as a fraction of physical VRAM.

Measure useful GPU compute separately. Allocated memory does not prove useful computation, and a brief utilization spike does not prove sustained throughput. Version 1 of the executable window contains 3 to 120 strictly time-ordered samples over 1 to 60 seconds; its final timestamp equals the observation time. Every sample reports schedulable VRAM bytes, task VRAM bytes, and useful compute utilization. A missing, single-point, stale, oversized, or malformed window cannot report the target as met. A valid window reports success only when every sample and the aggregate averages meet both configured targets.

When useful queued or already-running GPU work exists, the workload can run in parallel, host policy allows it, and foreground and external work remain protected, schedulable VRAM occupancy and useful GPU compute utilization of at least 85% are a good operating target over that window. This target is not an admission rule or a completion test.

The target is not applicable to short samples, low-parallelism work, I/O or memory bottlenecks, data-loading limits, or compute-bound work that naturally uses little VRAM. Never create filler allocations, duplicate work, or idle GPU jobs to raise a number. Hard limits, out-of-memory risk, throttling, useful throughput, failures, and foreground response always take priority.

For throughput-oriented GPU workloads observed across a valid sampling window (for example, 2-second cadence over 3 to 30 samples spanning 6–60 s, staying within the 1–60 s v1 executable window, or 0.5-second cadence up to 120 samples), treat sustained GPU compute utilization below `50%` as an underutilization diagnostic trigger. First inspect and remove redundant CPU offload hooks or avoidable host synchronization stalls on single-device runs; then scale safe concurrency within the worst-case long-sequence KV-cache peak VRAM bound (preserving the host safety reserve and foreground headroom) toward the `>=85%` schedulable-pool operating target.

Whenever measuring wall-clock latency, throughput speedup, power (`W`), or energy (`Wh`) for comparative A/B benchmarks—on either local or cloud GPUs—enforce strict single-GPU exclusivity for the entire benchmark run. Never co-locate other inference, training, or evaluation workloads on the benchmarked device.

## Choose work level without weakening cleanup

The work level changes reporting and review effort, not ownership or cleanup rules:

- `light`: one short, low-risk task; check the root scope at start and end and run the direct automated test.
- `standard`: normal multi-step work; use phase scopes, bounded progress checks, focused tests, and failure budgets.
- `high`: long, parallel, expensive, or high-consequence work; use time-window observations, independent release review, and explicit residual-risk evidence.

All three levels require exact process identity and safe temporary-path checks. No level grants additional permission.

## Tell the user what is happening

Use four short reports:

1. Start: state task scope, resource profile, concurrency cap, capacity reserved for foreground or external work, and stop conditions.
2. Progress: report completed, failed, and pending counts, observed throughput, resource sampling window, latest artifacts, queue state, and next checkpoint. Do not report percentages alone.
3. Failure: state failure classification, consumed and remaining budget, newly observed evidence, selected exit method, and whether user authorization is required.
4. Completion: report outcomes and verification evidence, which resources are confirmed released versus still unconfirmed, any remaining processes, directories, ports, or handles, and recovery or manual remediation steps.

## Compatibility boundary retained from 5.2.0

The compatibility layer does not include paid-model consultation, provider API adapters, credential registries, or remote model-list refresh. Those remain optional future extensions. Implementing them requires clarifying the objective, credential purpose, and call/spend limits upfront; existing authorization continues to apply within its agreed scope and validity period. Re-confirm only when expanding scope, exceeding limits, changing credential purpose, or missing a required decision, rather than turning every call into repeated approval.
