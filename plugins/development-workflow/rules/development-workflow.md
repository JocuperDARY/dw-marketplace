# Development Workflow

> The `development-workflow` Skill is authoritative. This always-loaded rule keeps only the cross-stage invariants; load the relevant child Skill for detailed execution.

## Invariants

1. **Use auditable edits.** Manual changes use the current runtime's structured mechanism, such as Claude Code `Edit`/`Write` or Codex `apply_patch`. Repository formatters and generators remain valid deterministic tools.
2. **Protect sensitive data.** Do not print secrets or send project data to an unauthorized external tool.
   - **Container `PII=0` & public sanitization:** Strip hidden metadata (`PII=0` across PDF `/Info`/XMP, Office `docProps`/comments, PNG/EXIF, SVG `<metadata>`, HTML comments, `data:` inline assets, `SourceMap`, notebook outputs, and Git commit headers; see [dw-writing](../skills/dw-writing/SKILL.md#深度脱敏与公开发布关口)). Keep tracked scripts/tests free of literal PII and sanitize private session IDs, host fingerprints, and unpublished codenames before public merge.
   - **Official credentials & anti-bot stop:** Obtain credentials strictly through user-authorized official flows (never read local browser profiles, cookie stores, or GUI keychains) and scrub temporary credential files/tokens promptly after use. On any CAPTCHA, Turnstile, reCAPTCHA, hCaptcha, proof-of-work (PoW), or anti-bot gate, halt unconditionally across all tools, report `BLOCKED` with the exact URL and browser surface, and never attempt any bypass.
3. **Respect authorization.** Reuse the user's existing authorization for its specified repository, target, and operation. Ask for a decision when a new action exceeds that scope. Never run destructive Git commands (`git reset --hard`, `git clean -f/-fd/-fx/-fdx`, `git checkout --`, `git restore`, `git branch -D`, `git push --force`) without explicit command-level user approval on either clean or dirty trees, protecting `.gitignore`d artifacts.
4. **Choose a minimal sufficient tool set.** Discover declared capabilities instead of assuming names, and verify current official CLI/API documentation before claiming an external platform lacks native tooling; prefer cleartext upload and direct observable execution over opaque `base64` one-liners when supported (never for bypassing anti-bot gates). Use CodeGraph first only when `.codegraph/` exists; otherwise use `rg` and focused file reads.
5. **Require fresh evidence.** A completion claim names the command/check, outcome, and any unverified residual risk.
6. **Reclaim owned child processes and development servers.** For ordinary commands, use the host's completion result and track resources created by this task. Stop only confirmed task-owned resources, prefer normal shutdown, and verify exit. Incident recovery and the executable resource-manager protocol retain their detailed identity and observation requirements; missing required evidence remains `HOLD`/`UNVERIFIED`. For workspace path boundaries, lightweight temp leases (`TempLease1`), lossless dehydration, and cold archival, use [dw-file-governance](../skills/dw-file-governance/SKILL.md).
7. **Choose collaboration by task need.** Use [dw-collaboration](../skills/dw-collaboration/SKILL.md) for ordinary native-tool delegation or optional managed resource tracking. Keep shared writes serial, and use the detailed ledger and schema protocol when persisted lifecycle recovery is actually needed.
8. **Trace important changes.** When this workflow is active, use Git history and a readable diff for reversible source changes.
   - **Blast-radius backup:** Before destructive edits or replacement, save a byte snapshot with `SHA256SUMS` for unique content absent from committed history or saved copies (including pre-existing uncommitted edits and `.gitignore`d artifacts) under `artifacts/archive/backups/<backup_run_id>/` (reserve `.tmp/` strictly for disposable scratch). Backups outside the repository root require explicit user consent and `--allow-external-prefix`, with reparse-point non-traversal checks and exclusion of short-lived tokens.
   - **Proportionate review & integrity:** Select review by actual impact, reuse existing user authorization, and use hashes for release, transfer, or recovery when content integrity matters.
9. **Make the next step clear.** Use [dw-writing](../skills/dw-writing/SKILL.md) for user-facing wording, evidence explanations, and task names. State results and concrete next actions; preserve facts, authorization, safety requirements, and machine-readable statuses from the applicable workflow.


## Scale By Risk

| Level | Typical conditions | Minimum process |
|-------|--------------------|-----------------|
| Light | Local, reversible, no runtime behavior change | Goal + focused edit + static check + diff review |
| Standard | Behavior change, bug fix, or multiple related files | Traceable plan + regression evidence + relevant gates + 3C |
| High | Security, sensitive data, data loss, production impact, critical cross-module contracts, irreversible changes, or significant external side effects | Written design + rollback/backup + expanded tests/review + explicit authorization points |

File count informs impact but does not determine risk by itself. An urgent change may shorten explanation, but it does not remove rollback and correctness evidence.

## Route By Task

- **Diagnose/review only:** gather evidence and report findings; do not modify files unless fixing was requested.
- **Bug fix:** reproduce -> identify the root cause -> add a failing regression -> fix -> verify.
- **Feature:** clarify contract -> choose a plan proportional to risk -> test behavior -> implement -> verify.
- **Performance:** establish a representative local baseline -> profile -> change one bottleneck -> verify equivalence and performance.
- **Docs/config/Skill:** reuse relevant structure, link, schema, or static checks; a simple wording edit can use a diff review.
- **Incident:** reversible containment may precede root-cause work; record containment separately from the permanent fix.

## Planning Contract

Before implementation, know the goal, scope, affected surfaces, risks, acceptance evidence, and rollback needs. Compare multiple solutions only when a real tradeoff exists. Pause for user input only when a missing decision materially changes scope, risk, authority, or external state. Use [dw-planning](../skills/dw-planning/SKILL.md) for risk-scaled operation guides and optional cross-harness `todo-plan` tracking.

## Verification Contract

Apply all three checks:

| Check | Question |
|-------|----------|
| Consistency | Does the result match the agreed goal and plan? |
| Completeness | Are affected paths, edge cases, docs, cleanup, and rollback needs handled? |
| Correctness | Do project-native tests and observed outputs support the claim? |

Unavailable hardware, credentials, dependencies, or network access are `UNVERIFIED`, not green. State the missing check and residual risk.

## Completion

- Update existing documentation only when behavior, contracts, operations, or repository policy require it.
- Store reusable knowledge in repository docs first; external memory requires an available capability, authorization, and redaction.
- Verify owned processes and ports are gone, not merely signaled.
- Preserve unrelated user changes. If Git actions were requested, scope them to this task and follow repository conventions.
