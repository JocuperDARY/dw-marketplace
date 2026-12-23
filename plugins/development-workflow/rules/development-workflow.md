---
trigger: always_on
description: "Core risk-scaled development workflow invariants: auditable edits, sensitive-data protection, authorization boundaries, capability-based tool selection, fresh evidence, owned resource cleanup, and 3C verification."
---
# Development Workflow

[The hub](../skills/development-workflow/SKILL.md) defines the workflow. Load the relevant Skill for details.

## Invariants

1. **可审计修改 / Use auditable edits.** Use structured edits such as `Edit`/`Write`, `edit_file`/`write_file`, or `apply_patch`. Follow repository conventions for formatters and generators.
2. **保护敏感数据 / Protect sensitive data.** Never print secrets or send project data to unauthorized tools. Keep real PII out of scripts and tests. [Sanitize](../skills/dw-writing/SKILL.md#深度脱敏与公开发布关口) text, metadata, embedded assets, commit headers, private IDs, host details and unpublished work before release (`PII=0`).
   - Use only authorized official sign-in flows. Never read browser profiles, cookie stores or GUI keychains. Remove temporary credentials promptly.
   - At any CAPTCHA, anti-bot or proof-of-work gate, stop across all tools. Report `BLOCKED`, the exact URL and browser surface. Never bypass the gate.
3. **遵守授权 / Respect authorization.** Reuse valid permission within its repository, target and operation. Ask before expanding scope. Destructive Git commands require explicit command-level approval even on clean trees. This includes `git reset --hard`, `git clean -f/-fd/-fx/-fdx`, `git checkout --`, `git restore`, `git branch -D` and `git push --force`. Protect ignored files and unrelated edits.
4. **按需选工具 / Select tools by need.** Check declared capabilities. Verify official CLI/API docs before claiming a tool is unavailable. Prefer observable execution and plain uploads. Use CodeGraph first if `.codegraph/` exists, otherwise use `rg` and focused reads.
5. **核验证据 / Require fresh evidence.** Name the check, outcome, gaps and residual risk. Distinguish reused results from new runs.
   - Run the full repository test suite after changes to shared constants, comparison or threshold directions, merge or serialization logic, default configurations or presets, and before merge or release. Subsets and skip switches are for iteration only. Disclose `# SKIP`, conditional skips and stubs. Mark gaps `UNVERIFIED`.
   - Exercise the real path. Signatures, ASTs and static dictionaries alone cannot prove behavior. Prove state entry before bypassing cooldown, hysteresis, retry or fallback. Test distinct values `x - ε`, `x`, `x + ε` including exact equality. Independently deserialize real wire bytes and compare field by field with committed state.
   - Code, test, manifest, packaged doc or benchmark input edits invalidate affected test, review and benchmark evidence. Review the delta, rerun required checks and match release `HEAD` and input hashes to the tested commit and report.
6. **回收自有资源 / Reclaim owned child processes and development servers.** For ordinary commands, use the host's completion result and track resources created by this task. Stop only confirmed task-owned resources, prefer normal shutdown, and verify exit. Incident recovery and the executable resource-manager protocol retain their detailed identity and observation requirements. Missing required evidence remains `HOLD`/`UNVERIFIED`. Use [dw-file-governance](../skills/dw-file-governance/SKILL.md) for paths, temp leases and archives.
7. **按需协作 / Coordinate by task.** Use [dw-collaboration](../skills/dw-collaboration/SKILL.md) for delegation and managed resources. Serialize shared writes. Use persistent ledgers for lifecycle recovery.
   - Require independent review and `CLEAR` for every protected trigger: changes spanning `>= 2` modules or touching shared contracts, protocols, state machines, codecs, comparison or threshold directions, default presets, billing or evaluation definitions, and before `merge`, `tag`, `push` or long benchmarks. When multiple model families are available or cross-family review is agreed, require cross-family independent `CLEAR`. If a qualified independent reviewer is unavailable or an agreed cross-family requirement is unmet, keep the affected step on `HOLD` and mark gaps `UNVERIFIED`; an isolated same-family review may provide supplementary evidence and document residual same-family blind-spot risk, but cannot satisfy an explicitly required cross-family `CLEAR`, and self-review never grants `CLEAR`.
   - Once multi-agent, adversarial or cross-family review is active, never silently switch to solo editing or self-review on later waves, hotfixes, merges, tags, pushes or long benchmarks. Obtain explicit user approval before changing agreed staffing. This grants no permission to skip tests or reviews or to push. Missing qualified independent review capability or authorization puts the affected step on `HOLD`. Mark gaps `UNVERIFIED`. Self-review cannot grant independent `CLEAR`.
   - Stop and request scope expansion before exceeding `write_domain`. Close task-owned external handles each turn and verify release. For each isolated branch or workspace, verify ownership, merge status and explicit authorization, and protect unique uncommitted edits before reclamation. If unsure, `HOLD`. Respect invariant 3.
8. **Trace important changes.** When this workflow is active, use Git history and a readable diff. Review by impact and use hashes for transfer, release or recovery.
   - Before deletion or replacement, save otherwise unrecoverable content, including uncommitted edits and ignored files, with `SHA256SUMS` under `artifacts/archive/backups/<backup_run_id>/`. Keep `.tmp/` disposable. Exclude short-lived tokens and never traverse reparse points. External backups require explicit consent and `--allow-external-prefix`.
9. **说明下一步 / Make the next step clear.** Follow [dw-writing](../skills/dw-writing/SKILL.md) and reply in the user's language unless requested otherwise. Preserve facts, permissions, safety limits and machine statuses.
   - Use plain subject-action-result prose. Avoid hollow slogans, empty contrasts, repeated dashes, unescaped dollar signs and fabricated percent progress or ETA without a stable denominator. Never smooth over, soften or omit `HOLD`, `PAUSED`, `UNVERIFIED`, `BLOCKED`, `deferred`, `# SKIP` or scope exclusions.
   - Distinguish relative `%` from percentage points (`pp`), ratios and multiples. Use universal units (`tokens`, `GPU-h`, `ms`, `GiB`) instead of proprietary platform credits. After any final edit or hotfix, re-check prose, tables, headings, commit hashes and `PII=0` against the final deliverable.
10. **重锚定与兄弟路径横扫 / Re-anchor after compaction and sweep sibling paths.** After compaction (`<CONTEXT_SUMMARY>` or `/compact`) or resume, check disk, `HEAD`, `git diff`, `write_domain`, active roster and handles, latest tests and skips, valid authorization and push limits, `deferred` work and `UNVERIFIED` gaps. Never rely on summaries alone.
    - For fixes or contract changes, sweep equivalent callers repository-wide and all four sibling paths. Mark each `fixed`, `not applicable` or `deferred`. Give the impact, reason, owner and unblock condition for each deferral.
    - Check offline batch vs online/async, primary vs degraded/fallback (no fail-open), single vs overlap, conflict, empty, missing, valid zero/false, `NaN`, `Inf` or `bool` as integer, and state commit order vs wire serialization order. Never serialize before merge or ID reallocation, and propagate only the accepted merge result.

## Scale By Risk

Scale depth only for eligible tasks and never waive mandatory independent review or required tests.

- **Light** — For local, reversible edits without behavior changes, check the diff and relevant structure, links or schema.
- **Standard** — For behavior changes, plan acceptance, test regressions and verify all three Cs.
- **High** — For sensitive data, security, production, data loss, critical contracts, irreversible effects, or significant external side effects, document design, approvals, rollback and expanded checks. Urgency never removes recovery or correctness requirements.

## Route By Task

- Review or diagnosis alone stays read-only. For a fix, reproduce the failure, identify its cause, add a failing regression, fix and retest.
- For features, define behavior and test it before implementation. For performance, profile a local baseline, change one bottleneck and retest equivalence and speed.
- For incidents, document reversible containment separately from the permanent fix.

## Planning Contract

Define scope, risks, evidence and rollback with [dw-planning](../skills/dw-planning/SKILL.md). Ask only for material missing decisions.

## Verification Contract

Check consistency with the goal, completeness across affected paths and correctness against project tests and actual outputs. Mark missing environment evidence `UNVERIFIED`.

- No in-memory side channels. Consumers must reconstruct every sender field used solely from independently decoded wire bytes, isolated from sender references. Charge for every field.
- Count frame headers, metadata, decoding and inference on every round trip and retransmission. Feed bytes and time into downstream budgets and congestion control.
- On `HOLD` or failure, never weaken assertions, widen tolerances or enable skips to pass. Before long benchmarks, use fast unit or small-sample checks for upstream monotonicity and default preset assumptions. Lock all code-hash inputs before starting.

## Completion

Sync required docs, verify cleanup and scope authorized Git actions to this task. Prefer project docs for reusable knowledge. External memory requires availability, authorization and redaction.

Never silently narrow the agreed acceptance scope. Even during wrap-up, each hotfix requires diagnosis, the sibling sweep, full regression and required review. `CLEAR` grants no write or push authorization. Require both independent `CLEAR` and a full-suite pass before merge, tag or push.

Answer five questions before delivery. Use `PASS / NOT_APPLICABLE / HOLD / UNVERIFIED`. Justify exclusions. Any required item without `PASS` blocks delivery.

- Did staffing, independent review and authorization match the agreement?
- Did the tested snapshot pass the required suite, with skips and substitutes disclosed?
- Were callers and all four sibling paths checked and deferrals resolved where required?
- Did real execution, state entry, boundaries, wire reconstruction and total costs match the contract?
- Do release and benchmark hashes, prose, tables, `%` vs `pp` figures, safety qualifiers (`HOLD`, `UNVERIFIED`, `deferred`, `# SKIP`) and `PII=0` match the final snapshot, and are handles, isolated workspaces and branches accounted for?
