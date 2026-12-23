---
name: dw-collaboration
description: "Use when designing or running agent collaboration, defining roles, dependencies, communication and scheduling, selecting model/effort by live capabilities, or managing task-owned resources (多智能体协作、角色写域隔离、分层选模与受管资源生命周期)."
---

# Multi-agent collaboration
> **定位（L3）**：划分协作职责和写入范围，管理任务资源与独立验收。
> **Scope**: Coordinate agents, isolate writes and verify resource lifecycles.

## Ordinary collaboration
> **中文速览**：先确认能否委派，再显式指定角色模型、思考深度与独占写域，匹配缓存留存与跨家族复核。根会话负责验收，独立会话通过交接包衔接。

- Apply [authorization and evidence rules](../development-workflow/SKILL.md). Planning alone neither authorizes launch nor adds an approval step. Schedule around contention and count retry costs.
- Use live tool declarations, then confirm execution on first use. Probe only uncertain capabilities.
- Delegate only when useful and permitted. Set goals, inputs, ownership, limits, output and return channel. Record results and uncertainty. Use native tools for routine work.
- Root coordinates and accepts. Combine roles where safe. Arrange independent review when risk or project rules require it.
- Check live support and prefer user-specified model lineups. Bind an explicit `(model, effort, write_domain)` triple for each seat independently of topology and root (use `read-only` for read-only seats and exclusive file/resource paths for writable seats); reject missing (`undefined`), blank strings, empty collections (`[]`/`{}`) and `null` (numeric `0` is valid only when explicitly supported by the interface and matching requirements), map to live host capabilities, verify write isolation before dispatch (stop if isolation cannot be established), and never omit parameters to rely on parent inheritance or default low-tier fallback. Only host execution metadata proves actual settings.
- If unsure, confirm allowed options. Balance cost, capability and latency in a Pareto-optimal lineup across three general capability tiers (decisions/audits, design/build/review, routine execution/retrieval).
- Minimize cost subject to phase, dependencies, reversibility, failure cost and acceptance criteria. If quota runs out, notify the user and—when authorized and supported by the host—switch to an eligible adjacent tier (verifying the actual setting; otherwise resume via handoff materials without altering the root model or user restrictions).
- Match server prompt-cache retention (`T_ttl`) to inter-call interval (`Δt`). Restrict short-`T_ttl` sprint models to single-wave continuous runs (`Δt < T_ttl`); never assume cache hits when `Δt >= T_ttl` or `T_ttl` is unknown, and never assign short-`T_ttl` models to minute-scale periodic stall inspection (`monitor`), cross-minute external RPC waits, human-paced alternating execution seats or cross-wave large-context seats. Before waking a large-context sprint seat that has idled at or beyond `T_ttl` for multi-turn rework, switch it in place to a long-`T_ttl` model only when authorized and the host preserves conversation history (verifying the actual setting); otherwise resume via handoff materials or budget for uncached input, and never silently alter the root session model or violate user-specified restrictions.
- Within the execution tier, separate compressed fast-converging models from thorough steady models. Subject to live capability, existing authorization and resource limits, lock high or highest effort when fast-converging models touch code, tests or probes, and hand them narrow work packages whose `file:symbol` call chains a thorough steady seat already traced. On the first unexpected executor miss—skipped step, missed edit or unexpected test failure (`1-Strike`, excluding expected TDD failing tests and successful reproductions)—first confirm the original seat released write ownership, then reassign horizontally to a thorough steady seat while retaining failure history instead of retrying blindly. After two consecutive identical failure signatures (`2-Strike`), stop retrying, preserve evidence and escalate to root to decide any cross-tier escalation. Neither execution profile replaces formal mid- or high-tier independent 3C verification.
- When multiple model families are available, prioritize cross-family challenge and 3C final review to catch shared-origin blind spots. Save scarce heterogeneous family quota by filtering routine work and reusing warm prefixes rather than lowering effort: keep repo-wide scouting, routine coding, test expansion, disposable probes and first-round build troubleshooting in the abundant primary pool; within live capability, authorization and resource limits, lock high or highest effort on the scarce pool with concurrency capped at `K = 1` (`K <= 2` for two orthogonal hard bottlenecks) and concentrate it on three stages: pre-code complex design/algorithm stress testing, authorized writable execution on the single hardest core problem or early takeover after primary core-tier `1-Strike` (without altering advisor activation or consultation limits), and cross-family blind-spot final review after primary 3C passes. Reuse cache via persistent task-key resumption or warm-prefix thread forking only when host-supported and verified (re-verifying task identity, version, permissions, `write_domain` and actual settings before resuming; when switching from `read-only` to writable or changing `write_domain`, never inherit prior read-only exemptions—re-verify exclusive isolated directory binding and write-lock status for the new `write_domain`); no member that participated in implementation may independently conduct final verification of its own work, and first-pass independent review must not inherit implementation discussion or other reviewers’ conclusions.
- Assign independent paths in isolated working copies or branches. For complex work, consider 2–6 writers. For serial or exclusive phases, use one writer and one read-only verifier. Researchers, auditors and verifiers work without editing business files.
- Keep roles across development, debugging, batch runs and reporting. Activate multi-seat team rosters on demand via an on-demand skill or self-contained kickoff prompt (supporting both shared-board and plain-subagent fallback), not global always-on `AGENTS.md`. Simplify small tasks only outside strict team mode, and keep scarce advisors `waiting` until contract confirmation or escalation.
- Once multi-agent, adversarial, or cross-family review is active, never silently downgrade to solo self-editing or self-review on later waves, hotfixes, merges, tags, pushes, or long benchmarks. Risk scaling adjusts review depth only and never exempts mandatory independent review triggers (changes spanning `>= 2` modules or touching shared contracts, protocols, state machines, codecs, comparison/threshold directions, default presets, or billing/evaluation definitions, or before `merge`/`tag`/`push` or long benchmarks); require cross-family independent `CLEAR` whenever multiple model families are available or cross-family review is agreed. Obtain explicit user approval before departing from agreed staffing; agreement to change staffing does not waive testing, independent review, or push authorization. When a qualified independent reviewer is unavailable or an explicitly required cross-family review cannot be satisfied, mark affected steps `HOLD` and record gaps as `UNVERIFIED` (an isolated same-family review may provide supplementary evidence only and cannot substitute for an explicitly required cross-family `CLEAR`, and self-review never counts as `CLEAR`). Stop and request scope expansion before editing outside assigned `write_domain`; close external handles each turn, and before reclaiming isolated workspaces or branches verify ownership, merge state, uncommitted unique edits, and destructive Git authorization (holding when unknown).
- Confirm launch by `#seq` or `TaskId`. Send milestones only when asynchronous wakeup is safe. Delegate 15–30 minute liveness checks (PID, CPU delta, RSS, log mtime) to lightweight workers or scripts.
- When sharing complex codebase context across isolated seats, if the host supports `fork`, warm the prompt cache in one read-only base session and `fork` isolated seats from that verified shared background while verifying each seat’s isolation (otherwise provide each seat the same concise shared background separately; for first-pass independent review, exclude other members’ judgments). On shared boards use peer-to-peer next-hop `@name` wakeups and `#seq` references instead of re-quoting full logs or waking unrelated seats; for plain subagents use native task identifiers and parent–child receipts.
- For heterogeneous external models accessed over MCP or a local service protocol, never block the root coordinator synchronously inside its own turn. When the host lacks an independent carrier seat or required capability, use an authorized native task or report the unverified/restricted portion instead. Otherwise wrap the external thread in a dedicated long-`T_ttl`, high-effort native carrier seat (`Carrier-Kernel Composite Seat`) with explicit `(model, effort)` locked on both layers: (1) distill necessary context, agreed contracts and real diffs before dispatch; (2) answer mid-flight questions and sync interfaces (or predefine pause and question-return channels when mid-flight messaging is unavailable); (3) independently verify cited `file:line` claims against the identified candidate, and run builds or tests only when relevant, authorized and supported by an isolated execution environment after confirming external writes have stopped (for read-only reviews, record checked evidence and unperformed checks; never write or build concurrently with the external executor; strictly bind a writable kernel’s `cwd` to that directory and declare read-only mode for concurrent read-only review, recognizing declarations alone do not replace isolation verification); (4) before reporting `[done]` (a status message, not acceptance proof), save results and resumption identifiers, explicitly close the external session handle (or record equivalent termination evidence) and verify execution stopped and write ownership is released—if state is unknown, hold isolation and forbid reassignment, merge or cleanup. Separate closing an active handle from retaining a recoverable task record (re-verify task identity, version, permissions, `write_domain` and actual settings before resuming via a persistent task key—and when switching from `read-only` to writable or changing `write_domain`, never inherit prior read-only exemptions, re-verifying exclusive isolated directory binding and write-lock status for the new `write_domain`—or start fresh with handoff materials); keep the carrier and isolated workspace until integration verification or an explicit abandonment decision.
- Recover in order. Check idempotent local checkpoints, revive existing `stopped` workers by `@name` on shared boards (or by native task/member identifier when supported), verify remote activity and billing, then confirm credential cleanup. Enforce `unknown_hold_no_kill`. Keep credentials (≤60 minutes) out of `argv`, stdout and snapshots.
- Rule out shared causes before splitting failures. Specify interfaces and evidence in [work packages](../dw-reference/references/method-integration.md). Check acceptance criteria, prior findings and new risks.
- Stop and escalate after two consecutive identical failure signatures. Preserve evidence. For accepted branches, merge plus verify before releasing workers or workspaces.

**Two-tier collaboration boundary**

- **Tier 1, intra-tree**. Use parent–child messages or shared boards with wakeup receipts, explicit write ownership and root acceptance.
- **Tier 2, cross-session**. Assume no direct live write-injection, shared lock or implicit authorization between top-level sessions. Read metadata and untrusted history only for facts. Transfer state via checksummed [dw-handoff](../dw-handoff/SKILL.md) packets or persistent linked notes.

**Red-Blue-Purple adversarial topology**

For high-risk, security-sensitive, concurrency-critical or irreversible multi-module changes, apply [ordinary collaboration](references/ordinary-collaboration.md#红蓝对抗与独立裁决编组) under root’s sole acceptance authority.

- **Blue Team** designs contracts read-only, then implements and hardens with TDD in isolated copies with disjoint write domains.
- **Red Team** reviews designs and candidates read-only. Divide checks across concurrency and rollback, trust and resources, and data invariants plus test validity (explicitly checking three fake-test anti-patterns: mirror tautological assertions, distorted stub self-verification and brittle fixed-`sleep` timing assertions).
- Run a double-blind first pass using separate channels or initial packets. Review immutable identified candidate snapshots. Commit only with authorization.
- Run probes only in disposable copies or [dw-file-governance](../dw-file-governance/SKILL.md) leases inside an OS-enforced or least-privilege execution sandbox. Restrict files, credentials, network and resources. Without isolation, skip execution and mark `UNVERIFIED`/`BLOCKED`. Executed sandbox minimal-reproducer probes emit a distinct three-state outcome—`REPRODUCED`, `BLOCKED_BY_GUARD` (only with evidence that an intended guard blocked the target behavior, never for timeouts or environment failures) or `UNVERIFIED`—kept separate from unexecuted `UNVERIFIED`/`BLOCKED` states and Purple Team’s final classification.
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
