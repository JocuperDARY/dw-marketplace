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
6. **回收自有资源 / Reclaim owned child processes and development servers.** For ordinary commands, use the host's completion result and track resources created by this task. Stop only confirmed task-owned resources, prefer normal shutdown, and verify exit. Incident recovery and the executable resource-manager protocol retain their detailed identity and observation requirements. Missing required evidence remains `HOLD`/`UNVERIFIED`. Use [dw-file-governance](../skills/dw-file-governance/SKILL.md) for paths, temp leases and archives.
7. **按需协作 / Coordinate by task.** Use [dw-collaboration](../skills/dw-collaboration/SKILL.md) for delegation and managed resources. Serialize shared writes. Use persistent ledgers for lifecycle recovery.
8. **Trace important changes.** When this workflow is active, use Git history and a readable diff. Review by impact and use hashes for transfer, release or recovery.
   - Before deletion or replacement, save otherwise unrecoverable content, including uncommitted edits and ignored files, with `SHA256SUMS` under `artifacts/archive/backups/<backup_run_id>/`. Keep `.tmp/` disposable. Exclude short-lived tokens and never traverse reparse points. External backups require explicit consent and `--allow-external-prefix`.
9. **说明下一步 / Make the next step clear.** Follow [dw-writing](../skills/dw-writing/SKILL.md). Preserve facts, permissions, safety limits and machine statuses.

## Scale By Risk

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

## Completion

Sync required docs, verify cleanup and scope authorized Git actions to this task. Prefer project docs for reusable knowledge. External memory requires availability, authorization and redaction.
