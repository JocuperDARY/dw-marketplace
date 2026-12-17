---
name: dw-collaboration
description: "Use when designing or running agent collaboration, defining roles, dependencies, communication and scheduling, selecting model/effort by live capabilities, or managing task-owned resources (多智能体协作、角色写域隔离、分层选模与受管资源生命周期)."
---

# Multi-agent collaboration
> **定位（L3）**：划分协作职责和写入范围，管理任务资源与独立验收。
> **Scope**: Coordinate agents, isolate writes and verify resource lifecycles.

## Ordinary collaboration
> **中文速览**：先确认能否委派，再按任务选人、隔离写入。根会话负责验收，独立会话通过交接包衔接。

- Apply [authorization and evidence rules](../development-workflow/SKILL.md). Planning alone neither authorizes launch nor adds an approval step. Schedule around contention and count retry costs.
- Use live tool declarations, then confirm execution on first use. Probe only uncertain capabilities.
- Delegate only when useful and permitted. Set goals, inputs, ownership, limits, output and return channel. Record results and uncertainty. Use native tools for routine work.
- Root coordinates and accepts. Combine roles where safe. Arrange independent review when risk or project rules require it.
- Check live support and prefer user-specified model lineups. Choose each worker’s model and effort independently of topology and root. Only host execution metadata proves actual settings.
- If unsure, confirm allowed options. Balance cost, capability and latency in a Pareto-optimal lineup across three general capability tiers (decisions/audits, design/build/review, routine execution/retrieval).
- Minimize cost subject to phase, dependencies, reversibility, failure cost and acceptance criteria. If quota runs out, notify the user and switch to an eligible adjacent tier.
- Assign independent paths in isolated working copies or branches. For complex work, consider 2–6 writers. For serial or exclusive phases, use one writer and one read-only verifier. Researchers, auditors and verifiers work without editing business files.
- Keep roles across development, debugging, batch runs and reporting. Simplify small tasks only outside strict team mode. Keep scarce advisors `waiting` until specification freeze or escalation.
- Confirm launch by `#seq` or `TaskId`. Send milestones only when asynchronous wakeup is safe. Delegate 15–30 minute liveness checks (PID, CPU delta, RSS, log mtime) to lightweight workers or scripts.
- Recover in order. Check idempotent local checkpoints, revive existing `stopped` workers by `@name`, verify remote activity and billing, then confirm credential cleanup. Enforce `unknown_hold_no_kill`. Keep credentials (≤60 minutes) out of `argv`, stdout and snapshots.
- Rule out shared causes before splitting failures. Specify interfaces and evidence in [work packages](../dw-reference/references/method-integration.md). Check acceptance criteria, prior findings and new risks.
- Stop and escalate after two consecutive identical failure signatures. Preserve evidence. For accepted branches, merge plus verify before releasing workers or workspaces.

**Two-tier collaboration boundary**

- **Tier 1, intra-tree**. Use parent–child messages or shared boards with wakeup receipts, explicit write ownership and root acceptance.
- **Tier 2, cross-session**. Assume no direct live write-injection, shared lock or implicit authorization between top-level sessions. Read metadata and untrusted history only for facts. Transfer state via checksummed [dw-handoff](../dw-handoff/SKILL.md) packets or persistent linked notes.

**Red-Blue-Purple adversarial topology**

For high-risk, security-sensitive, concurrency-critical or irreversible multi-module changes, apply [ordinary collaboration](references/ordinary-collaboration.md#红蓝对抗与独立裁决编组) under root’s sole acceptance authority.

- **Blue Team** designs contracts read-only, then implements and hardens with TDD in isolated copies with disjoint write domains.
- **Red Team** reviews designs and candidates read-only. Divide checks across concurrency and rollback, trust and resources, data invariants and test validity.
- Run a double-blind first pass using separate channels or initial packets. Review immutable identified candidate snapshots. Commit only with authorization.
- Run probes only in disposable copies or [dw-file-governance](../dw-file-governance/SKILL.md) leases inside an OS-enforced or least-privilege execution sandbox. Restrict files, credentials, network and resources. Without isolation, skip execution and mark `UNVERIFIED`/`BLOCKED`.
- Destroy the disposable probe sandbox immediately once its PoC evidence is captured. Never merge it or wait for Blue cleanup.
- **Purple / Independent Verifier** independently classifies evidence as `Confirmed P0–P3` under shared criteria, `Disproved` or `UNVERIFIED`/`BLOCKED`. Run [3C verification](../dw-verification/SKILL.md) without editing business files.
- A reproducible counterexample outweighs a vote. Forbid fixes that pass by weakening assertions or tolerances.
- Stop after two consecutive identical failure signatures or one unresolved post-review deadlock on a technical fact and escalate to root.
- Require `P0`/`P1` clearance and explicit accept/defer/follow-up disposition of every confirmed `P2`/`P3` finding. For accepted Blue branches, merge plus verify before removing their workspaces.

## Optional managed resource protocol
> **中文速览**：需要持久记录、恢复或核验资源时才启用。先登记再派发，归属或回收结果不明时暂停。

- Build the optional Windows [process supervisor](references/process-supervisor.md) explicitly for stdio MCP or session commands. It binds Job Objects atomically and handles transport or parent exit with bounded teardown.
- Use the direct backend for bounded commands and the [Windows command adapter](references/windows-command-adapter.md) for persisted records. The test runner shares the backend. Respect deadlines, retain quiet connected sessions and never adopt existing processes.
- Apply all rules below when using or implementing managed identity, recovery or lifecycle verification.

Choose one topology.

- `single` runs one chain.
- `assignment_only` sends a complete immutable packet for one result.
- `interactive_shared` requires freshly verified two-way messaging and liveness.
- `serial_fallback` handles missing, stale or conflicting capabilities and failed communication.

**Before dispatch**

- Root alone accepts and is the default sole writer. Parallelize independent work with exclusive paths and resources. Child packets specify goals, inputs and hashes, ownership, prohibitions, permissions, schema, validation, timeout, progress, cleanup and return channel.
- Open the plan and ledger. Log children, processes, terminals, ports, storage, artifacts and constrained compute. Record owner, parent, generation, compound identity, quota and teardown conditions in append-only events.
- Decisions alone prove no execution. Unknown identity or cleanup requires `HOLD`. Never kill or delete by PID, name, TTL or path alone.

Use one fail-closed token per machine decision.

```text
single_or_serial serial_fallback assignment_only_or_serial
stop_and_supersede reject_submission serialize_or_isolate
unknown_hold_no_kill continue_observation hold_no_delete
quarantine_hold reattach_only_on_full_identity
stop_dispatch_retain_evidence route_unverified hold
```

- Use `assignment_only_or_serial` for one-way iterative dispatch, `serialize_or_isolate` for overlapping writes and `reattach_only_on_full_identity` for orphans.
- Use `route_unverified` for route mismatch. If correctness and cleanup disagree, return overall `hold`. Process and storage outcomes apply only to their own checks.
- Stop on repeated immutable failure fingerprints or exhausted retry budgets. Preserve evidence. Communication failure changes topology only.

Follow [resource-control.md](references/resource-control.md) and [command dispatch](references/resource-command-dispatcher.md).

- Enforce fail-closed concurrency limit `K` across platforms. For non-thread-safe native libraries, prohibit `ThreadPoolExecutor`. Run serially or use `ProcessPoolExecutor` bounded by `K`. Never stop unverified external processes.
- Stage atomic ready queues. Require numerical equivalence across GPU capacities and clouds, with automatic instance shutdown on lost supervision. Reserve single-GPU benchmarks exclusively.
- Investigate sustained GPU compute below `50%`. Target `>=85%` of the schedulable pool within peak KV-cache limits when safe.
- Inject filesystem and observation checks at tracker creation. Declare a nonempty resource set in one exact scope before admission. Bind observed identities after launch. Never invent reserved PIDs.
- Keep retry budgets in a monotonic compare-and-swap store. Stop if one bounded, summarized exit attempt repeats a failure family. Refill capacity only on that task’s exact tracker close result.

## 5.3 resource manager entry point
> **中文速览**：由平台适配器执行系统操作。中断后重新核实身份和授权，验收与资源回收均通过才能完成。

- Use `TaskResourceManager` for execution. Follow `open` → `startCommand` → `observe`/`stop` → `close`. Only platform adapters perform OS actions.
- To resume, reload the host record and verify identity and authorization before bounded action. Reject concatenated shell commands, PID- or name-only ownership and cleanup claims based on requests or projections.
- The package includes the manager, tracker, store, validators and dispatcher. Windows uses retained native process/Job handles, finite deadlines and output caps without managing temporary roots. The opt-in [POSIX process-group backend](references/posix-command-backend.md) has narrower containment.
- Temporary-storage adapters, host messaging and installed-host integration remain separate. Check input and failure limits. Local and mock runs cannot prove native or installed-host acceptance.
- Before `COMPLETE`, require root acceptance, review, independent verification for each required phase, exact plan and ledger references, resolved contradictions and verified reclamation. Subsequent Git and external actions still require existing authority.

Read only the relevant references.

- [Runtime probes and fallbacks](references/runtime-adapters.md)
- [Roles, models and isolation](references/ordinary-collaboration.md)
- [State transitions](references/state-machines.md)
- [Lifecycle and retry](references/resource-lifecycle.md)
- [Evidence and acceptance](references/evidence-and-artifacts.md)
- [Executable schemas](references/schemas/)
