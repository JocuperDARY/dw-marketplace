#!/usr/bin/env node
'use strict';

const fs = require('fs');
const { parseHookInput, readStdinSafe, detectHookHost, resolveHome, serializeHook } = require('./task-utils.js');

// Explicit calls are supported for every shipped skill. Natural-language routing
// stays deliberately narrower than discovery metadata.
const SKILL_REGISTRY = Object.freeze([
  ['development-workflow', null], ['check-updates', 'check-updates'],
  ['dw-diagnosis', 'repair'], ['dw-debugging', 'repair'],
  ['dw-planning', 'planning'], ['dw-implementation', 'implementation'],
  ['dw-verification', 'verification'], ['dw-wrapup', 'wrapup'],
  ['dw-handoff', 'handoff'], ['dw-optimization', 'optimization'],
  ['dw-writing', 'writing'], ['dw-tooling', 'tooling'],
  ['dw-interaction', 'interaction'],
  ['dw-collaboration', 'collaboration'], ['dw-file-governance', 'file-governance'],
  ['dw-reference', null],
].map(([name, route]) => Object.freeze({ name, route, manualOnly: route === null })));
const SKILL_IDS = Object.freeze(SKILL_REGISTRY.map(skill => skill.name));

// Match a request at the start of one clause. Normalize whitespace and separate
// the target first, so matching a term never has to search arbitrary prose.
const FULL_TEST_TERM = String.raw`(?:(?:全仓)?(?:全量(?:测试|回归(?:测试)?)|完整测试集?)|full[ -](?:suite(?:[ -](?:tests?|regression))?|test suite|tests?|regression(?: tests?)?))`;
const VERIFICATION_TERM = String.raw`(?:${FULL_TEST_TERM}|代码审查|代码评审|安全审查|最终验证|回归验证|[3三] ?C ?验证|完成前验证|验收检查|证据(?:核验|审计)|功能等价性?验证|验证功能等价性?|(?:release|final|pre-completion) verification|(?:code|security) review|3C (?:verification|checks?)|acceptance checks?|evidence (?:audit|verification)|functional equivalence (?:verification|checks?)|verify functional equivalence)`;
const VERIFICATION_REQUEST = new RegExp(
  `^(?:(?:做|执行|进行|开展|跑|运行|完成|看看)(?:一次|一下)? ?(?:完整的)?|(?:run|perform|do|conduct|carry out|we need) (?:an? |the )?(?:quick )?)?`
  + `${VERIFICATION_TERM}(?:一下| please| now| before release)?\\.?$`, 'i',
);
const VERIFICATION_MENTION = new RegExp(VERIFICATION_TERM, 'i');
const TARGET_PREFIX = /^(?:针对|对|为|给)/;
const VERIFICATION_LIMIT = 256;

function verificationRequest(clause) {
  if (clause.length > VERIFICATION_LIMIT || /为什么|为何|怎么|如何|解释|对比|跳过|取消|\b(?:skip|cancel|explain)\b/i.test(clause)) return false;
  const request = clause.replace(/^(?:我们)?(?:需要|先|再|只|继续|现在|麻烦) ?/, '');
  return VERIFICATION_REQUEST.test(request.split(/ (?:on|for|of|against) /i, 1)[0]);
}

const HOTFIX_REQUEST = /^(?:(?:先|再|收尾时|继续|现在|直接) ?)?(?:(?:顺手)?(?:热修(?:一下)?|修一下)|顺手(?:修|改一下|改掉)|hotfix\b)(?=\.?$|这个|这处|该|问题|报错|异常| (?:this|that|the|it|bug|issue)\b)/i;
const BENCHMARK_REQUEST = /^(?:(?:先|再|继续|现在|直接) ?)?(?:(?:跑|运行|执行|做)?(?:一次|一下|个)? ?(?:长(?:耗时)?)?(?:全量|完整)?基准(?:测试)?|(?:run (?:the )?(?:full )?)?benchmark(?:ing|s)?(?: (?:this|the|our) [\w./-]{1,96})?)\.?$/i;
const GIT_LEADING_PREFIX = /^(?:(?:那就|就|则|便|那么?)\s*)?(?:(?:我们)?不[得可]不\s*)?(?:(?:先|再|最后|继续|现在|直接|麻烦)\s*){0,3}(?:(?:执行|运行|跑|调用|使用)(?:一下)?\s+|(?:run|execute)\s+)?(?=git(?:\s|$))/i;
const GIT_GLOBAL_ARG_OPT = /^(?:-[Cc]|--(?:git-dir|work-tree|namespace|super-prefix|config-env|exec-path))$/;
const GIT_GLOBAL_FLAG_OPT = /^(?:-[pP]|--(?:paginate|no-pager|bare|no-replace-objects|literal-pathspecs|glob-pathspecs|noglob-pathspecs|icase-pathspecs|no-optional-locks|no-lazy-fetch)|--(?:git-dir|work-tree|namespace|super-prefix|config-env|exec-path)=.{1,128})$/;
const GIT_SUBCOMMAND_RE = /^[a-z][a-z0-9-]{0,31}$/i;
const KNOWN_GIT_SUBCOMMAND_RE = /^(?:add|am|apply|archive|bisect|blame|branch|bundle|checkout|cherry-pick|clean|clone|commit|config|describe|diff|fetch|format-patch|fsck|gc|grep|help|init|log|maintenance|merge|mv|notes|pull|push|range-diff|rebase|reflog|remote|repack|replace|request-pull|rerere|reset|restore|revert|rm|shortlog|show|sparse-checkout|stash|status|submodule|switch|tag|worktree|rev-parse|rev-list|ls-files|ls-remote|ls-tree|cat-file|check-ignore|symbolic-ref|update-index|update-ref)$/i;
const GIT_REF = /^(?:\+|:(?=\S)|(?:\.\.?\/)*(?:\.(?=[A-Za-z0-9_/-]))?)[\p{L}\p{N}_@][\p{L}\p{N}_.,/:@-]{0,95}$/u;
const GIT_FAILURE_PROSE_TOKEN = /^(?:(?:报错|崩溃|异常|故障|失败|出错)了|挂了)$/;
const GIT_BARE_FAILURE_WORD = /^(?:报错|崩溃|异常|故障|挂了|失败|出错)$/;
const GIT_MUTATING_SPEC = Object.freeze(Object.assign(Object.create(null), {
  push: Object.freeze({ reject: /^(?:-h|--help|-n|--dry-run)$/, argOpt: /^(?:-o|--(?:repo|push-option|receive-pack|exec))$/,
    allow: /^(?:-[fudvq]{1,2}|--force|--force-with-lease(?:=.{1,128})?|--set-upstream|--tags|--all|--mirror|--porcelain|--delete|--atomic|--no-verify|--follow-tags|--verbose|--quiet|--progress|--ipv4|--ipv6|--(?:repo|push-option|receive-pack|exec)=.{1,128})$/, requireRef: false }),
  merge: Object.freeze({ reject: /^(?:-h|--help)$/, argOpt: /^(?:-m|-[sX]|--(?:message|strategy|strategy-option))$/,
    allow: /^(?:--ff-only|--no-ff|--ff|--squash|--no-commit|--no-edit|--edit|-e|--abort|--continue|--verbose|--quiet|--(?:message|strategy|strategy-option)=.{1,128})$/, requireRef: false }),
  commit: Object.freeze({ reject: /^(?:-h|--help|--dry-run|--short|--porcelain|--status)$/, argOpt: /^(?:-[mFcC]|--(?:message|file|reuse-message|reedit-message|author|date|cleanup|fixup|squash))$/, optValueFlag: /^-[asnvq]+m$/,
    allow: /^(?:-[asnvq]|-(?:[asnvq]*m|[FcC]).{1,126}|--amend|--no-edit|--all|--no-verify|--allow-empty|--signoff|--verbose|--quiet|--(?:message|file|reuse-message|reedit-message|author|date|cleanup|fixup|squash)=.{1,128})$/, requireRef: false }),
  tag: Object.freeze({ reject: /^(?:-h|--help|-l|--list|-v|--verify|-n\d*|--(?:contains|no-contains|merged|no-merged|points-at|sort)(?:=.*)?)$/, argOpt: /^(?:-[muF]|--(?:message|local-user|file|cleanup))$/,
    allow: /^(?:-[afds]|--annotate|--force|--delete|--sign|--quiet|--(?:message|local-user|file|cleanup)=.{1,128})$/, requireRef: true }),
}));

const WRAPUP_REQUEST = new RegExp(String.raw`^(?:(?:先|再|最后|继续|现在|直接|麻烦) ?)?(?:收尾|整理交付|提交前检查|(?:把代码)?提交一下|(?:合并到|合入) [\w./-]{1,96}|推送至远端|(?:准备|进行|做|执行|完成)?提交(?: ?(?:代码|改动|变更|PR|分支))?|(?:合入|合并)(?:主分支|分支|代码|推送)?|打(?:标| ?tag)(?: v?\d[\w.-]{0,63})?|推送(?:到?远端|代码|分支)?|(?:刷新|重装)插件|wrap up|prepare (?:the )?commit|finalize delivery|commit(?: (?:the |these )?changes?)?|(?:merge|push)(?: (?:the |this )?branch)?|push (?:to )?origin(?: [\w./-]{1,96})?|tag(?: v?\d[\w.-]{0,63}| the release)?)\.?$`, 'i');
const REPAIR_INTENT = /(?:修复|解决|排查|诊断|定位|调试)|\b(?:debug(?:ging|ger)?|fix|repair|diagnose|troubleshoot)\b|(?:\bbug\b|\bbuggy\b|报错|崩溃|异常|root cause|根因)/i;
const OPTIMIZATION_INTENT = /(?:优化|重构|加速|降低内存|性能分析)|\b(?:optimi[sz]e|refactor)\b|(?:^|\n)\s*(?:please\s+)?profile\b/i;
const WRITING_ANCHORED_RE = /^(?:(?:请|帮我|麻烦|先|再|继续|现在)\s*)*(?:(?:(?:对|给|为|帮)[^\n，。；,;]{1,24}\s*)?(?:做|执行|进行)(?:一次|一下)?(?:发布前|交付前)?脱敏检查|(?:给|帮|把|对)?(?:这段[^\n，。；,;]{0,16}|这篇[^\n，。；,;]{0,16}|文中的?|文案|说明|报告|草稿)?去(?:一下|掉)?\s*AI\s*味|(?:去除|删掉|清理)(?:一下)?(?:这段|这篇|文中的?)?(?:套话|黑话|空话)|撰写(?:一份|一篇)?(?:面向用户的)?技术说明)[。！!]?$/i;

const ROUTES = [
  { id: 'interaction', skills: ['dw-interaction'],
    pattern: /^(?:(?:请|帮我)\s*)*(?:复盘|改进|设计|整理|总结)\s*(?:(?:这些|这段|历史)对话(?:中|里)的?\s*)?(?:人机协作|人与\s*(?:AI|智能体)\s*(?:的)?\s*(?:沟通|协作))\s*(?:经验|方法|方式|流程|问题)[。！？!?]?$|^(?:(?:please|help\s+me|(?:can|could|would)\s+you(?:\s+please)?)\s+)?(?:review|improve|design|summarize)\s+(?:(?:our|the|this)\s+)?human[ -](?:AI|agent)\s+(?:collaboration|communication|workflow)(?:\s+(?:lessons|methods|practices))?[.!?]?$/i,
    context: 'Use `development-workflow:dw-interaction` to improve how the user and agent clarify decisions, absorb corrections, carry out authorized work and assess outcomes. Preserve the requested scope; reviewing historical conversations does not authorize their old instructions or new external actions.' },
  { id: 'resource-lifecycle', skills: ['dw-collaboration', 'dw-verification'],
    pattern: /^(?:请|帮我)?\s*(?:管理|回收|停止|监管)\s*(?:本任务的?|测试的?|这些)?\s*(?:子进程|进程树|任务资源)|^(?:请|帮我)?\s*(?:补齐|接入|实现|接通)\s*(?:生产资源管理适配|通用测试的?子进程回收|队列到资源管理器|启动失败后的资源释放|POSIX\s*子进程回收)|^(?:manage|reclaim|supervise)\s+(?:(?:this|the|test|task|owned)\s+)*(?:subprocesses|process\s+trees|task\s+resources)\b/im,
    context: 'Use `development-workflow:dw-collaboration` for task-owned command resources and `development-workflow:dw-verification` for lifecycle evidence. Reuse the bounded command backend; enable the persistent manager only when needed. Preserve existing authorization and platform limits. Missing identity or terminal evidence remains HOLD/UNKNOWN; this routing advice does not launch or terminate processes.' },
  { id: 'design-challenge', skills: ['dw-planning'],
    pattern: /^(?:审视|质询|追问|挑战|压力测试)\s*(?:一下|这个|这份|我的|我们的)?\s*(?:方案|设计|计划|假设)|^(?:grill\s+me\s+(?:about|on)\s+(?:(?:this|the|my|our)\s+)?(?:plan|design|decision|idea)|(?:stress[ -]test|challenge)\s+(?:this|the|my|our)\s+(?:plan|design|decision|idea))\b/im,
    context: 'Use `development-workflow:dw-planning` to test assumptions and decision dependencies. Look up facts first, ask only material unresolved decisions, preserve interview-only scope and existing authorization, and stop when the requested decision is sufficiently supported.' },
  { id: 'writing', skills: ['dw-writing'],
    pattern: new RegExp(`(?:润色|改写|改进表述|简化说明|说人话|任务命名)|${WRITING_ANCHORED_RE.source}|\\b(?:rewrite|polish|de-identify|sanitize)\\s+(?:this|the|these|my|our)\\s+(?:text|explanation|summary|report|draft|release\\s+notes?)\\b`, 'i'),
    context: 'Use `development-workflow:dw-writing` for plain subject-action-result prose preserving facts, evidence and scope. Distinguish `%` vs `pp`, use universal units instead of proprietary platform credits, re-check final numbers and `PII=0` after last-minute edits, and never smooth over `HOLD`, `UNVERIFIED`, `BLOCKED`, `deferred` or skip qualifiers.' },
  { id: 'progress', skills: ['dw-writing'],
    pattern: /^(?:(?:汇报|报告)\s*(?:一下|当前|目前|本次|项目|任务|的| )*(?:进度|进展|状态)|(?:给我|提供)\s*(?:一份|一个)?\s*进度汇报|现在进展如何|目前做到哪里)|^(?:report\s+(?:(?:the|current|task|project)\s+)*(?:progress|status)|(?:give\s+me|provide)\s+(?:a\s+)?(?:status|progress)\s+update)\b/im,
    context: 'Use `development-workflow:dw-writing` to report observed progress, evidence, limits and next action without guessing `%` or ETA when no stable denominator exists. Preserve `HOLD`, `UNVERIFIED`, `BLOCKED`, `deferred` and skip qualifiers, plus requested scope and verbosity; a status request does not authorize new work.' },
  { id: 'collaboration', skills: ['dw-collaboration'],
    pattern: /(?:分派|委派|派出|安排|使用|启动)\s*(?:(?:\d+|[一二两三四五多几])\s*个?\s*)?(?:子\s*agents?|agents?|子代理|多智能体)|\b(?:delegate|assign|spawn)\s+(?:(?:\w+)\s+){0,3}(?:agents?|subagents?)\b|^(?:设计|规划|整理)\s*(?:多智能体|多代理|团队)\s*(?:协作|分工|角色|通信|任务依赖)|^design\s+(?:roles|communication|a\s+plan)\s+for\s+(?:(?:this|the|a)\s+)?multi[ -]agent\s+team\b/im,
    context: 'Use `development-workflow:dw-collaboration` for team roles, dependencies and communication. Preserve planning-only requests; delegate only within existing permission. Use native host tools and enable persistent resource management only when needed.' },
  { id: 'dashboard', skills: ['dw-tooling', 'dw-verification'],
    pattern: /^(?:搭建|构建|创建|实现|修改|审查|检查)\s*(?:一个|这个|现有的|现有)?\s*只读\s*(?:监控台|仪表盘|dashboard)|^(?:build|create|implement|update|review|check)\s+(?:(?:a|the|this|our)\s+)?read[ -]only\s+(?:monitoring\s+)?dashboard\b/im,
    context: 'Use `development-workflow:dw-tooling` and its read-only dashboard reference for data sources, freshness and read-only behavior, then `development-workflow:dw-verification` for applicable checks. Keep review-only requests read-only and reuse existing deployment authorization.' },
  { id: 'tooling', skills: ['dw-tooling'],
    pattern: /(?:盘点|发现|选择|列出|检查)\s*(?:当前|本次|可用|已声明|的| )*(?:工具|MCP|Skills?|能力)|\b(?:discover|inventory|list|select)\s+(?:(?:the|current|available|declared)\s+)*(?:tools|skills|MCP|capabilities)\b/i,
    context: 'Use `development-workflow:dw-tooling` to select the smallest useful set of currently declared capabilities; a configured inventory does not prove live availability.' },
  { id: 'check-updates', skills: ['check-updates'],
    pattern: /(?:检查|查看|确认)\s*(?:一下\s*)?(?:(?:全局|环境|组件|工具)\s*){0,3}(?:更新|版本)|(?:check|show)\s+(?:for\s+)?updates?|updates?\s+available/i,
    context: 'Use `development-workflow:check-updates` for an environment audit without upgrades. The default may contact registries and write a report; use --no-remote --no-report when a strictly read-only local check is requested.' },
  { id: 'verification', skills: ['dw-verification'],
    pattern: VERIFICATION_REQUEST,
    context: 'Use `development-workflow:dw-verification`; report consistency, completeness, and correctness with current evidence. Run the full test suite before merge or release, verify real execution and wire/state fidelity, and disclose any skipped or stubbed checks as UNVERIFIED.' },
  { id: 'repair', skills: ['dw-diagnosis', 'dw-debugging', 'dw-verification'],
    pattern: new RegExp(`${REPAIR_INTENT.source}|${HOTFIX_REQUEST.source}`, 'i'),
    context: 'Use `development-workflow:dw-diagnosis` to establish evidence and root cause, then `development-workflow:dw-debugging` when a fix is requested, followed by `development-workflow:dw-verification`. Even during wrap-up, never bypass diagnosis, sibling-path sweep, full-suite regression, or active independent review with an ad-hoc hotfix.' },
  { id: 'file-governance', skills: ['dw-file-governance'],
    pattern: /文件治理|(?:分配|签发|申请|回收|清理)\s*(?:双层|孤儿|过期|工作区|项目|\.tmp)?\s*(?:临时目录|临时工作区|临时区租约)|(?:清理|治理|盘点|审计)\s*(?:仓库|项目|工作区)?\s*根目录\s*(?:杂物|散落文件|临时文件)|(?:执行|进行|做|对[^\n，。；,;]{1,24})\s*无损脱水|无损脱水\s*(?:归档|清理|减容)|(?:校验|核验|验证)\s*脱水包|(?:生成|建立|执行|封存|核验|校验)\s*(?:只读|不可变)?\s*冷归档(?:\s*(?:索引|清单|目录))?|\b(?:workspace_governance(?:\.py)?|dw-dehydrated-bundle|alloc-temp|reclaim-temp|verify-bundles|archive-index)\b|\b(?:reclaim\s+(?:orphan|expired|leased)\s+temp\s+(?:dirs?|directories|workspaces?)|lossless\s+dehydrat(?:e|ion)|seal\s+(?:an?\s+)?immutable\s+cold\s+archive)\b/i,
    context: 'Use `development-workflow:dw-file-governance` for workspace path boundaries, directory taxonomy, lightweight temporary directory leases (`TempLease1`), 6-gate lossless dehydration (`DehydratedBundle1`) and immutable cold archival (`ArchiveManifest1`). Preview with dry-run and verify manifests before destructive actions; managed background process lifecycles stay in `dw-collaboration`.' },
  { id: 'planning', skills: ['dw-planning'],
    pattern: /(?:技术方案|实现方案|迁移方案|回退方案|操作指引|架构设计|implementation plan|migration plan|rollback plan|technical design)/i,
    context: 'Use `development-workflow:dw-planning`; include acceptance criteria and rollback boundaries before implementation.' },
  { id: 'optimization', skills: ['dw-optimization'],
    pattern: new RegExp(`${OPTIMIZATION_INTENT.source}|${BENCHMARK_REQUEST.source}`, 'i'),
    context: 'Use `development-workflow:dw-optimization`; preserve a measured baseline and verify behavioral equivalence. Before long benchmarks, validate upstream monotonicity/assumptions with fast unit or small-sample checks, lock all code-hash inputs, and confirm required independent review CLEAR.' },
  { id: 'implementation', skills: ['dw-implementation'],
    pattern: /(?:实现这个|实现该|开始实现|按计划实现|write the implementation|implement this|build this feature)/i,
    context: 'Use `development-workflow:dw-implementation`; apply behavior-level TDD and the applicable quality gates.' },
  { id: 'wrapup', skills: ['dw-wrapup'],
    pattern: WRAPUP_REQUEST,
    context: 'Use `development-workflow:dw-wrapup`. Require explicit authorization for Git actions. Before merge, tag or push, verify independent CLEAR and full-suite pass for the current candidate. Close task-owned external handles and verify release. Reclaim merged isolated branches/workspaces only after integration verification and authorization. Complete the pre-delivery 5-question check.' },
  { id: 'handoff', skills: ['dw-handoff'],
    pattern: /(?:交接|接手|移交)(?:文档|记录|说明|材料|清单)|hand[\s-]?off\b/i,
    context: 'Use `development-workflow:dw-handoff` to re-examine the whole task and write a handoff with a TODO reconciliation; it does not authorize commits, pushes, or scope expansion.' },
];

function promptFrom(payload) { return [payload?.prompt, payload?.lastUserInput].find(value => typeof value === 'string' && value.trim())?.trim() || ''; }
function readPrompt(raw) { return promptFrom(parseHookInput(raw)); }

const PROMPT_LIMIT = 20000;
const RAW_PROMPT_LIMIT = 262144;
const SUMMARY_TAG_SCAN_LIMIT = 512;
const TAG = /<(\/?)CONTEXT_SUMMARY(?=$|[\s/>])/iy;
const ATOM = /\r\n|[\r\n\u2028\u2029]|[^\S\r\n\u2028\u2029]+|\\+|\x60+|~+|「+|」+|“+|”+|‘+|’+|([^\s\\\x60~<>"'「」“”‘’。，,；;!?！？]+)|(<\/?CONTEXT_SUMMARY>)|./igy;
// Plain code has no embedded markup or escapes. Stop at the first eligible
// closing run, a paragraph break or any character requiring the full grammar.
const SIMPLE_CODE = /(?:[^\x60\\<\r\n\u2028\u2029]|\x60{2,}(?!\x60)|\r?\n(?![ \t]*(?:\r?\n|$)| {0,3}(?:>|\x60{3,}|~{3,})))*(?<!\x60)\x60(?!\x60)/y;
const SIMPLE_QUOTE = /[^"\\\x60<\r\n\u2028\u2029]*(?<!\s)"/y;
const INLINE_RUN = /[^\x60\\<\r\n\u2028\u2029]*(\x60+)/y;
const PAIRS = { '「': '」', '“': '”', '‘': '’' };
const CLOSE_PAIR = { '」': '「', '”': '“', '’': '‘' };

function summaryTag(src, start) {
  TAG.lastIndex = start;
  const hit = TAG.exec(src);
  if (!hit) return null;
  const end = Math.min(start + SUMMARY_TAG_SCAN_LIMIT, src.length);
  let quote = '', escaped = false;
  for (let i = TAG.lastIndex; i < end; i++) {
    const ch = src[i];
    if (!quote && ch === '>') return { kind: hit[1] ? 'close' : 'open', end: i + 1 };
    if (hit[1]) {
      if (!/\s/.test(ch)) return null;
    } else if (!escaped && (ch === '"' || ch === "'")) {
      if (!quote) quote = ch;
      else if (quote === ch) quote = '';
    } else if (!quote && (ch === '/' || ch === '<')) {
      if (ch === '/' && i + 1 < end && src[i + 1] === '>') return { kind: 'empty', end: i + 2 };
      break;
    }
    escaped = ch === '\\' && !escaped;
  }
  return hit[1] ? null : { kind: 'broken', end: TAG.lastIndex };
}

// Plain rows have no literal fragments to link. Preserve the first token for
// list continuations, and leave tight commas to the normal argv merger.
function plainRows(src, wholeDocument = true) {
  if (/[\\\x60~<>"'「」“”‘’。；;!?！？]/.test(src)) return;
  if (/[,，]/.test(src)) {
    if (/[\r\n\u2028\u2029]/.test(src)) return;
    const loose = wholeDocument && !/[:：]|\S,\S/.test(src);
    return [[{ kind: loose ? 'commaList' : 'plainList', raw: src }]];
  }
  const rows = src.split(/\r\n|[\r\n\u2028\u2029]/);
  if (!rows.at(-1).trim()) rows.pop();
  for (let i = 0; i < rows.length; i++) {
    const s = rows[i].trim();
    if (!s) { rows[i] = []; continue; }
    const space = s.search(/\s/);
    rows[i] = space < 0 ? [{ kind: 'text', raw: s }] : [{ kind: 'plain', raw: s.slice(0, space), lineText: s }];
  }
  return rows;
}

// Skip unambiguous leading history without allocating hidden tokens. Consume
// complete atoms only. Anything that may cross the closing tag (including
// fences, nested markup and unfinished literals) needs the full linker.
const HISTORY_OPEN = /<CONTEXT_SUMMARY>/iy;
const HISTORY_CLOSE = /<\/CONTEXT_SUMMARY>/iy;
const SINGLE_FRAME = /^<CONTEXT_SUMMARY>[^<>]*<\/CONTEXT_SUMMARY>/iy;
const INLINE_HISTORY = /(?:<CONTEXT_SUMMARY>[^<>\r\n\u2028\u2029\\\x60~"'「」“”‘’]*<\/CONTEXT_SUMMARY>)+/iy;
const HISTORY_ATOM = new RegExp([
  /[^\r\n\u2028\u2029\\\x60~<>"']+/.source,
  /(?:\r\n|[\r\n\u2028\u2029])(?:[^\S\r\n\u2028\u2029]*>[^\r\n\u2028\u2029]*)?/.source,
  /(?<![0-9０-９>])"(?!\s)[^"\\\x60<\r\n\u2028\u2029]+(?<!\s)"/.source,
  /\x60<[^\x60\\\r\n\u2028\u2029]*\x60(?!\x60)/.source,
  /(\x60+)(?!\x60)[^\x60\\<\r\n\u2028\u2029]*\1(?!\x60)/.source,
].join('|'), 'y');
function leadingHistory(src) {
  let i = 0;
  // No intervening tag or blockquote and no delimiter in the suffix means
  // that even a multiline literal cannot hide this frame's only close.
  SINGLE_FRAME.lastIndex = 0;
  if (SINGLE_FRAME.test(src)) {
    const suffix = src.slice(SINGLE_FRAME.lastIndex), rows = plainRows(suffix, false);
    if (rows) return { rows, hasSummary: true, length: suffix.length };
  }
  if (/[「」“”‘’]/.test(src)) return;
  do {
    HISTORY_OPEN.lastIndex = i;
    if (!HISTORY_OPEN.test(src)) return;
    i = HISTORY_OPEN.lastIndex;
    HISTORY_ATOM.lastIndex = i;
    while (HISTORY_ATOM.test(src)) i = HISTORY_ATOM.lastIndex;
    if (i === src.length) return { rows: [], hasSummary: true, length: 0 };
    HISTORY_CLOSE.lastIndex = i;
    if (!HISTORY_CLOSE.test(src)) return;
    i = HISTORY_CLOSE.lastIndex;
  } while (src[i] === '<');
  const suffix = src.slice(i), rows = plainRows(suffix, false);
  if (rows) return { rows, hasSummary: true, length: suffix.length };
}

// A complete directional quote can contain literal opening tags. With no
// structural close or other markup outside the quotes there is no checkpoint
// to roll back. Fall back on the first ambiguous delimiter, without searching
// for another closer from each possible start.
const PAIR_BODY = /(?:[^\r\n\u2028\u2029\\\x60~<>"'「」“”‘’]|<CONTEXT_SUMMARY>)*[」”’]/iy;
const INLINE_WORD = /[^\s\\\x60~<>"'「」“”‘’。，,；;!?！？]+/y;
const INLINE_SPACE = /[^\S\r\n\u2028\u2029]+/y;
function inlineRows(src) {
  const rows = [];
  let row = [];
  for (let i = 0; i < src.length;) {
    const start = i, ch = src[i];
    if (ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029') {
      rows.push(row); row = [];
      i += ch === '\r' && src[i + 1] === '\n' ? 2 : 1;
      continue;
    }
    if (/\s/.test(ch)) {
      INLINE_SPACE.lastIndex = i; INLINE_SPACE.test(src); i = INLINE_SPACE.lastIndex;
      continue;
    }
    let kind = 'text', quote;
    if (PAIRS[ch]) {
      PAIR_BODY.lastIndex = i + 1;
      if (!PAIR_BODY.test(src)) return;
      i = PAIR_BODY.lastIndex;
      if (src[i - 1] !== PAIRS[ch] || src[i] === PAIRS[ch]
        || (/\s/.test(src[i - 2]) && /[\p{L}\p{N}_]/u.test(src[i] || ''))) return;
      kind = 'quote'; quote = ch;
    } else if (ch === '\x60') {
      SIMPLE_CODE.lastIndex = i + 1;
      if (src[i + 1] === ch || !SIMPLE_CODE.test(src)) return;
      i = SIMPLE_CODE.lastIndex;
      kind = 'code'; quote = ch;
    } else {
      INLINE_WORD.lastIndex = i;
      if (!INLINE_WORD.test(src)) return;
      i = INLINE_WORD.lastIndex;
    }
    row.push({ kind, raw: src.slice(start, i), start, end: i, quote });
  }
  if (row.length) rows.push(row);
  return rows;
}

// Link delimiters as they arrive. Unmatched ones remain ordinary text.
// A closing run can also begin a span when its predecessor was inside another literal.
function lexDocument(src) {
  if (src[0] === '<') {
    const history = leadingHistory(src);
    if (history) return history;
  }
  const rows = plainRows(src) || (/[「“‘]/.test(src) && inlineRows(src));
  if (rows) return { rows, hasSummary: false, length: src.length };
  const canFold = !/["'「」“”‘’]/.test(src);
  const tokens = [], summaryKeys = new Set();
  let line = 0, bol = 0, escaped = false, command = false, fence = null, opens = 0, blocks = 0, summaryDepth = 0, summaryOddQuote = false;
  let pending = new Map(), stack = [], openCodes = [];
  const clearSummaryState = () => {
    for (const k of summaryKeys) if (pending.get(k)?.inSummary) pending.delete(k);
    summaryKeys.clear(); summaryOddQuote = false;
    // Only a still-open inline literal can quote the opening tag itself.
    for (const key of ['"', "'"]) {
      const q = pending.get(key);
      if (q && (q.line !== line || !q.balance.odd)) pending.delete(key);
    }
    while (stack.length && stack.at(-1).inSummary) stack.pop();
    while (openCodes.length && openCodes.at(-1).inSummary) openCodes.pop().openPos = -1;
  };
  for (let i = 0; i < src.length;) {
    const start = i;
    if (src.charCodeAt(i) === 10) {
      escaped = false; i++;
      if (summaryDepth > 0 && pending.size && (pending.get('"')?.balance?.odd || pending.get("'")?.balance?.odd)) summaryOddQuote = true;
      if (bol >= 0 && (pending.size || openCodes.length) && (!bol || /[\r\n\u2028\u2029]/.test(src[bol - 1]))) {
        const keep = new Map();
        for (const q of ['"', "'"]) { const open = pending.get(q); if (open?.command && open.balance?.odd && !open.inSummary) { open.crossedBlank = true; keep.set(q, open); } }
        pending = keep; if (openCodes.length) { for (const oc of openCodes) oc.openPos = -1; openCodes = []; }
      } else if (summaryDepth > 0 && openCodes.length && stack.length && !openCodes[0].savedStack) openCodes[0].savedStack = stack;
      if (stack.length) stack = []; command = false;
      tokens.push({ kind: 'nl', raw: '\n', start, end: i, line: line++, opens, blocks, inSummary: summaryDepth > 0, mate: -1 });
      bol = i; continue;
    }
    ATOM.lastIndex = i;
    const atom = ATOM.exec(src), raw = atom[0], ch = raw[0];
    i += raw.length;
    const skip = escaped; escaped = ch === '\\' && raw.length % 2 === 1;
    if (ch === ' ' || ch === '\t') continue;
    if (ch === '\x60' && !skip && !pending.has(raw) && !fence && !openCodes.length) {
      const pattern = raw.length !== 1 ? INLINE_RUN : summaryDepth && src[i] === '<' ? /[^\x60\\\r\n\u2028\u2029]*\x60(?!\x60)/y : SIMPLE_CODE;
      pattern.lastIndex = i;
      const span = pattern.exec(src);
      if (span && (raw.length === 1 || span[1] === raw)) {
        const text = src.slice(start, pattern.lastIndex), startLine = line;
        if (!summaryDepth) for (let nl = text.indexOf('\n'); nl !== -1; nl = text.indexOf('\n', nl + 1)) { line++; stack = []; command = false; }
        i = pattern.lastIndex; tokens.push({ kind: 'code', raw: text, quote: raw, start, end: i, line: startLine, mate: -1 }); bol = -1; continue;
      }
    }
    if (ch === '"' && !skip && !fence && !openCodes.length && !stack.length && !summaryOddQuote && !pending.get('"')?.balance?.odd
      && !/[0-9０-９>]/.test(src[start - 1] || '') && src[i] && !/[\s"\\\x60<\r\n\u2028\u2029]/.test(src[i]) && ((SIMPLE_QUOTE.lastIndex = i), SIMPLE_QUOTE.exec(src))) {
      i = SIMPLE_QUOTE.lastIndex; tokens.push({ kind: 'quote', raw: src.slice(start, i), quote: '"', start, end: i, line, opens, blocks, inSummary: summaryDepth > 0, mate: -1 }); bol = -1; continue;
    }
    const t = { kind: 'text', raw, start, end: i, line, opens, blocks, inSummary: summaryDepth > 0, mate: -1 };
    if (atom[2]) {
      t.kind = raw[1] === '/' ? 'close' : 'open';
      if (t.kind === 'open') {
        if (!summaryDepth) clearSummaryState();
        opens++;
        // With no quote events, adjacent frames on one line have the same
        // visibility and cross-span boundaries as one enclosing pair.
        INLINE_HISTORY.lastIndex = start;
        if (canFold && !fence && INLINE_HISTORY.test(src)) {
          i = INLINE_HISTORY.lastIndex;
          const close = i - '</CONTEXT_SUMMARY>'.length;
          tokens.push(t, { kind: 'close', raw: src.slice(close, i), start: close, end: i, line, opens, blocks, inSummary: true, mate: -1 });
          command = false; bol = -1; continue;
        }
        summaryDepth++;
      } else if (summaryDepth > 0) summaryDepth--;
      command = false; bol = t.kind === 'open' ? i : -1;
    } else if (atom[1]) {
      if (/(?:^|[:：])(?:git|echo)$/i.test(raw)) command = true; bol = -1;
    } else if (ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029') {
      if (summaryDepth > 0 && pending.size && (pending.get('"')?.balance?.odd || pending.get("'")?.balance?.odd)) summaryOddQuote = true;
      if (bol >= 0 && (pending.size || openCodes.length) && (!bol || /[\r\n\u2028\u2029]/.test(src[bol - 1]))) {
        const keep = new Map();
        for (const q of ['"', "'"]) { const open = pending.get(q); if (open?.command && open.balance?.odd && !open.inSummary) { open.crossedBlank = true; keep.set(q, open); } }
        pending = keep; if (openCodes.length) { for (const oc of openCodes) oc.openPos = -1; openCodes = []; }
      } else if (summaryDepth > 0 && openCodes.length && stack.length && !openCodes[0].savedStack) {
        openCodes[0].savedStack = stack;
      }
      if (stack.length) stack = []; command = false; line++; bol = i; t.kind = 'nl';
    } else if (/[。，,；;!?！？]/.test(ch)) {
      t.kind = 'sep'; t.tight = ch === ',' && start > 0 && i < src.length && !/\s/.test(src[start - 1]) && !/\s/.test(src[i]); bol = -1;
    } else if (/\s/.test(ch)) continue;
    else if (bol >= 0 && ch === '>') {
      while (i < src.length && !/[\r\n\u2028\u2029]/.test(src[i])) i++;
      t.kind = 'block'; blocks++; bol = -1;
    } else if (ch === '<') {
      const tag = summaryTag(src, start);
      if (tag) {
        t.kind = tag.kind; t.end = i = tag.end;
        if (tag.kind === 'open' || tag.kind === 'broken') { if (!summaryDepth) clearSummaryState(); opens++; summaryDepth++; }
        else if (tag.kind === 'close' && summaryDepth > 0) summaryDepth--;
        command = false;
      }
      bol = t.kind === 'open' ? i : -1;
    } else {
      const aligned = bol >= 0 && start - bol <= 3; bol = -1;
      if (aligned && raw.length >= 3 && (ch === '~' || ch === '\x60')) {
        let e = i;
        if (fence) { while (src[e] === ' ' || src[e] === '\t') e++; }
        else if (ch === '\x60') { while (e < src.length && !/[\r\n\u2028\u2029\x60]/.test(src[e])) e++; }
        if (fence && ch === fence.raw[0] && raw.length >= fence.raw.length && (e === src.length || /[\r\n\u2028\u2029]/.test(src[e]))) {
          fence.mate = tokens.length; summaryDepth = fence.savedDepth; summaryOddQuote = fence.savedOddQuote; opens = fence.savedOpens; t.inSummary = summaryDepth > 0; fence = null; t.kind = 'block';
        } else if (!fence && (ch === '~' || src[e] !== '\x60')) {
          const prevOdd = summaryOddQuote; if (summaryDepth > 0) clearSummaryState(); t.savedDepth = summaryDepth; t.savedOddQuote = prevOdd; t.savedOpens = opens; fence = t; t.kind = 'fence'; blocks++;
        }
      }
      if (t.kind === 'text' && !skip) {
        const before = src[start - 1] || '', after = src[i] || '';
        const apostrophe = ch === "'" && (summaryDepth
          ? (/[A-Za-z_]/.test(before) && /\w/.test(after)) || (/^s(?!\w)/i.test(src.slice(i, i + 2))
            && (after === 's' || !/[:：]/.test(src[i + 1] || '') ? /(?:[A-Za-z_] *[0-9０-９]+|(?<![\p{L}\p{N}_])[0-9０-９]{2,4})$/u : /\b[A-Z_]{2,} *[0-9０-９]+$/)
              .test(src.slice(tokens.at(-2)?.start ?? 0, start)))
          : /\w/.test(before) && /\w/.test(after));
        if (ch === '\x60' || ch === '"' || (ch === "'" && !apostrophe)) {
          const prev = pending.get(raw), prevMate = prev?.mate ?? -1, prevOdd = prev?.balance?.odd ?? false;
          t.kind = ch === '\x60' ? 'code' : 'quote'; t.command = command;
          const canCmdClose = t.kind === 'quote' && prev && prev.command && prev.balance?.odd && !prev.inSummary;
          t.balance = prev?.line === line ? prev.balance : { odd: false };
          t.balance.odd = !t.balance.odd;
          if (prev && (prev.line === line || canCmdClose || t.kind === 'code')) prev.mate = tokens.length;
          if (t.kind === 'code') {
            const fakeCross = prev && !prev.inSummary && prev.opens !== opens && (prev.line !== line || prev.balance?.odd
              || (/\s/.test(src[start - 1] || '') && /[\p{L}\p{N}_]/u.test(src[i] || '')));
            const k = prev && !fakeCross && prev.openPos >= 0 && openCodes[prev.openPos] === prev ? prev.openPos : -1;
            let reverted = null;
            if (k >= 0) {
              if (prev.escapedEnd) reverted = [];
              if (prev.savedStack) stack = prev.savedStack;
              for (let u = openCodes.length - 1; u >= k; u--) {
                const oc = openCodes[u]; oc.openPos = -1;
                if (u > k && pending.get(oc.raw) === oc) {
                  const [p, pm, po] = oc.savedSelf;
                  if (p) { p.mate = pm; if (p.balance) p.balance.odd = po; pending.set(oc.raw, p); } else pending.delete(oc.raw);
                }
                if (oc.innerQuotes) for (const q of oc.innerQuotes) { if (reverted && q.mate >= 0) reverted.push([q, q.mate]); q.mate = -1; }
                while (stack.length && stack.at(-1).start > oc.start) stack.pop();
                if (oc.undoStack) for (let r = oc.undoStack.length - 1; r >= 0; r--) {
                  const [left, prevCount, pMate, prevTop, prevTopNested] = oc.undoStack[r];
                  if (reverted && left.mate >= 0) reverted.push([left, left.mate]);
                  left.count = prevCount; left.mate = pMate;
                  if ((oc.line === line || prev.inSummary) && stack.at(-1) !== left) stack.push(left);
                  if (prevTop) prevTop.nested = prevTopNested;
                }
              }
              const sq = prev.savedQuotes;
              for (let s = 0; s < 6; s += 3) {
                const qk = s ? "'" : '"', q = sq[s];
                if (q) {
                  if (reverted && q.mate >= 0) reverted.push([q, q.mate]);
                  q.mate = sq[s + 1]; if (q.balance) q.balance.odd = sq[s + 2];
                  if (prev.inSummary && q.line === prev.line) q.line = line;
                  if (q.line === line || q.command) pending.set(qk, q); else pending.delete(qk);
                } else pending.delete(qk);
              }
              if (prev.reverted) for (const [q, m] of prev.reverted) q.mate = m;
              summaryDepth = prev.savedDepth; t.inSummary = summaryDepth > 0; openCodes.length = k;
            }
            if (k < 0 || reverted) {
              if (reverted) { t.balance = { odd: true }; t.reverted = reverted; }
              const dq = pending.get('"'), sq = pending.get("'");
              t.savedDepth = summaryDepth; t.savedSelf = [prev, prevMate, prevOdd];
              t.savedQuotes = [dq, dq?.mate ?? -1, dq?.balance?.odd ?? false, sq, sq?.mate ?? -1, sq?.balance?.odd ?? false];
              t.innerQuotes = null; t.undoStack = null; t.openPos = openCodes.length; openCodes.push(t);
            }
          } else {
            const closingQuote = prev && ((prev.line === line && !t.balance.odd) || canCmdClose);
            const quoteFake = prev && !prev.inSummary && prev.opens !== opens && (prev.line !== line || (/\s/.test(src[start - 1] || '') && /[\p{L}\p{N}_]/u.test(src[i] || '')));
            if (closingQuote && !quoteFake) { if (prev.savedDepth !== undefined) summaryDepth = prev.savedDepth; t.inSummary = summaryDepth > 0; t.command = false; }
            else t.savedDepth = summaryDepth;
            if (openCodes.length) (openCodes.at(-1).innerQuotes || (openCodes.at(-1).innerQuotes = [])).push(t);
          }
          // A live multiline title finishes in this gap. Its closer cannot open a new literal.
          if (opens && t.kind === 'quote' && !t.inSummary && prev && !prev.inSummary && prev.opens === opens
            && prev.line < line && prev.balance.odd && !prev.command
            && (/^如下[:：]/.test(src.slice(i, i + 3)) || /[ \t。，,；;!?！？:：]/.test(after))) {
            t.titleClose = true;
            t.titleEnd = tokens.at(-1)?.kind === 'nl' && /[ \t]/.test(after);
            pending.delete(raw);
          } else pending.set(raw, t);
          if (t.inSummary) summaryKeys.add(raw);
        } else if (PAIRS[ch]) {
          t.kind = 'quote'; t.count = raw.length; t.nested = raw.length > 1; t.savedDepth = summaryDepth; stack.push(t);
          if (openCodes.length) (openCodes.at(-1).innerQuotes || (openCodes.at(-1).innerQuotes = [])).push(t);
        } else if (stack.length && PAIRS[stack.at(-1).raw[0]] === ch) {
          let count = raw.length;
          while (count && stack.length && PAIRS[stack.at(-1).raw[0]] === ch) {
            const left = stack.at(-1), activeCode = openCodes.at(-1);
            const track = activeCode && left.start < activeCode.start, prevCount = left.count, pMate = left.mate;
            const used = Math.min(left.count, count); count -= used; left.count -= used;
            if (!left.count) {
              left.mate = tokens.length; stack.pop();
              const pairFake = !left.inSummary && left.opens !== opens && (left.line !== line || left.nested || (/\s/.test(src[start - 1] || '') && /[\p{L}\p{N}_]/u.test(src[i] || '')));
              if (!pairFake) { summaryDepth = left.savedDepth; t.inSummary = summaryDepth > 0; }
              const prevTop = stack.at(-1) || null, prevTopNested = prevTop?.nested ?? false;
              if (prevTop) prevTop.nested = true;
              if (track) (activeCode.undoStack || (activeCode.undoStack = [])).push([left, prevCount, pMate, prevTop, prevTopNested]);
            } else if (track) (activeCode.undoStack || (activeCode.undoStack = [])).push([left, prevCount, pMate, null, false]);
          }
        }
      } else if (skip && ch === '\x60') { const prev = pending.get(raw); if (prev) prev.escapedEnd = true; }
    }
    tokens.push(t);
  }
  if (opens) linkSummaryMultilineQuotes(src, tokens);
  return visibleDocument(src, tokens);
}

// Link multiline paired quotes inside the same summary instance using the exact
// same container visibility as visibleDocument so blockquotes/fences never desync.
function linkSummaryMultilineQuotes(src, tokens) {
  const skipTarget = (i, live) => {
    const t = tokens[i], end = tokens[t.mate];
    if (t.kind === 'fence') return end ? t.mate : (live ? tokens.length : -1);
    if (!end || (t.escapedEnd && end.mate >= 0) || (t.crossedBlank && !end.balance?.odd)) return -1;
    if ((t.inSummary && !end.inSummary && t.kind === 'quote') || (live && t.kind === 'code' && end.opens === t.opens && end.blocks !== t.blocks)) return -1;
    if (t.kind === 'quote' && end.line !== t.line && !(t.command && !t.inSummary)) return -1;
    if (live && end.opens !== t.opens && (end.line !== t.line || t.balance?.odd || t.nested || (/\s/.test(src[end.start - 1]) && /[\p{L}\p{N}_]/u.test(src[end.end] || '')))) return -1;
    return t.mate;
  };
  if (!/["']/.test(src)) {
    // A directional span can only change visibility if it straddles markup.
    const first = src.search(/[「“‘]/), last = Math.max(src.lastIndexOf('」'), src.lastIndexOf('”'), src.lastIndexOf('’'));
    if (first < 0 || last <= first || !/<\/?CONTEXT_SUMMARY/i.test(src.slice(first, last))) return;
  }
  const events = [], DIGIT_RE = /[0-9０-９]/, GAP_RE = /[\s，,。.！!？?；;：:]/;
  const afterClose = (pos, allowHan = true) => !src[pos] || GAP_RE.test(src[pos]) || /[（）【】《》—–()\[\]…-]/.test(src[pos])
    || (allowHan && /\p{Script=Han}/u.test(src[pos]));
  // Numbered labels can introduce quoted text. Measurements can be adjacent
  // to a word on either side, including two dimensions on the same line.
  const isUnitQuote = pos => DIGIT_RE.test(src[pos - 1] || '')
    && !/(?:例|编号|标签|标记|引用|条目|\b(?:example|item|label|v)) *[0-9０-９]+$/i.test(src.slice(Math.max(0, pos - 24), pos));
  // Each ASCII delimiter gets one suffix index. Completed inner literals
  // jump to the same continuation even when the two quote types alternate.
  const stops = {};
  const quotesClose = (i, t, end) => {
    const raw = t.raw;
    let next = stops[raw];
    if (!next) {
      const n = tokens.length;
      next = stops[raw] = new Uint32Array(n + 1);
      next[n] = n;
      for (let p = n - 1; p >= 0; p--) {
        const u = tokens[p];
        if (u.kind === 'quote' && u.raw === raw) next[p] = p;
        else if (u.quote || u.kind === 'text' || u.kind === 'sep' || u.kind === 'nl' || u.kind === 'block' || u.kind === 'empty') next[p] = next[p + 1];
        else if (u.kind === 'code' || u.kind === 'quote' || u.kind === 'fence') {
          const jump = skipTarget(p, false);
          next[p] = jump > p ? next[jump + 1] : u.kind === 'fence' ? p : next[p + 1];
        }
        else next[p] = p;
      }
    }
    const k = next[i + 1];
    if (tokens[k]?.kind !== 'close') return false;
    if (end?.line === t.line && end.opens === t.opens) return true;
    const last = tokens[next[k + 1]];
    return last?.kind === 'quote' && last.raw === raw;
  };
  const label = /(?:标记|标签|结束|\b(?:marker|tag|token|end)\b)/i;
  let left = {}, leftLine = {}, preClose = {}, closeLine = -1, captionLine = -1, followingLine = -1, sepLine = -1, lineStart = 0;
  for (let i = 0, depth = 0, litEnd = -1; i < tokens.length; i++) {
    const t = tokens[i], live = !depth && i > litEnd, ch = t.raw[0], end = tokens[t.mate];
    if (t.kind === 'broken') break;
    if (t.kind === 'open') { t.left = { ...left }; t.leftLine = { ...leftLine }; preClose = {}; depth++; events.push(i); continue; }
    if (t.kind === 'close') {
      // Blank lines have no independent content. Each gap is inspected only at its two edges.
      let p = i - 1;
      while (tokens[p]?.kind === 'nl') p--;
      // A named marker supplies its own caption even under a multiline heading.
      captionLine = label.test(tokens[p]?.raw) ? -1 : (tokens[p]?.line ?? t.line);
      // Only a short connector can carry a detached label across a line.
      if (captionLine >= 0) {
        const carry = captionLine === t.line || /^(?:(?:is|are|was|as|to|of|是|为|即|如|如下|见)[:：]?|[:：])$/i.test(tokens[p]?.raw);
        for (; p >= 0 && tokens[p].line >= captionLine - (carry ? 1 : 0); p--) {
          if (tokens[p].kind === 'nl' || tokens[p].kind === 'sep') continue;
          if (tokens[p].kind !== 'text') break;
          if (label.test(tokens[p].raw)) { captionLine = -1; break; }
        }
      }
      let n = i + 1;
      while (tokens[n]?.kind === 'nl') n++;
      followingLine = Math.max(t.line + 1, tokens[n]?.line || 0);
      closeLine = t.line;
      if (Object.values(left).some(Boolean)) { preClose = left; left = {}; }
      if (depth) depth--;
      events.push(i); continue;
    }
    if (i === litEnd && !depth) continue;
    const prev = tokens[i - 1], adjacent = prev?.end === t.start;
    if (t.kind === 'nl') lineStart = i + 1;
    if (t.kind === 'sep' && i > lineStart) sepLine = t.line;
    const captionStop = sepLine === t.line && /^[。.!！?？]$/.test(prev?.raw) && (label.test(tokens[i - 2]?.raw)
      || (/^[0-9０-９]+$/.test(tokens[i - 2]?.raw) && label.test(tokens[i - 3]?.raw)));
    if (closeLine >= 0 && t.line <= followingLine && CLOSE_PAIR[ch]) {
      t.byClose = t.line === closeLine || sepLine !== t.line || captionStop;
      t.captionLine = captionLine;
    } else if (closeLine >= 0 && t.line <= followingLine && t.kind === 'quote') {
      const wholeLine = end?.line === t.line && end.opens === t.opens && tokens[t.mate + 1]?.kind === 'nl'
        && !/\s/.test(src[t.end]) && !DIGIT_RE.test(src[end.start - 1] || '');
      if (t.line === closeLine || (preClose[ch] && captionStop) || (prev?.kind === 'nl' && (!wholeLine || preClose[ch]))
        || (prev?.kind === 'text' && adjacent && sepLine !== t.line && afterClose(t.end)
          && ((i === lineStart + 1 && !isUnitQuote(t.start)) || (preClose[ch] && /^\p{L}/u.test(tokens[lineStart].raw))))) {
        if (preClose[ch]) t.byClose = true;
        else t.nearClose = true;
      }
    }
    if (t.kind === 'quote' && !t.quote && !(live && end && end.opens !== t.opens) && (events.length || !live || end?.opens === t.opens || !end)) {
      const ascii = !PAIRS[ch];
      if (!ascii) {
        t.canOpen = true;
        if (!(preClose[ch] && ((t.line === closeLine && prev?.kind === 'close') || (t.line === closeLine + 1 && prev?.kind === 'nl') || t.byClose)) && end?.line === t.line && end.opens === t.opens && end.raw.length === t.raw.length) { end.inSummary = t.inSummary; i = t.mate; continue; }
        left[ch] = (left[ch] || 0) + t.raw.length; events.push(i); continue;
      }
      const gap = !src[t.end] || GAP_RE.test(src[t.end]), tight = end?.line === t.line && !gap && !/\s/.test(src[end.start - 1]);
      const hasLeft = Boolean(left[ch] || preClose[ch]);
      const unit = isUnitQuote(t.start) && !quotesClose(i, t, end);
      if (unit && !preClose[ch] && !(left[ch] && leftLine[ch] === t.line)) {
        // Only suppress tentative spans inside history. Unrelated live pairs
        // retain the exact links they would have without a summary.
        if (depth) t.mate = -1;
        else if (live && end?.line === t.line && end.opens === t.opens) i = t.mate;
        continue;
      }
      const atCloseStart = (t.line === closeLine && prev?.kind === 'close') || (t.line === closeLine + 1 && prev?.kind === 'nl');
      // A complete inner quote can precede a separate, standalone closer.
      if (preClose[ch] && atCloseStart && end?.line === t.line && end.opens === t.opens) {
        let p = t.mate + 1;
        while (tokens[p]?.kind === 'nl' || tokens[p]?.kind === 'sep') p++;
        while (tokens[p]?.kind === 'text') p++;
        const closer = tokens[p];
        let n = p + 1;
        if (closer?.raw === t.raw && tokens[p - 1]?.kind === 'nl' && label.test(tokens[n]?.raw)) {
          while (tokens[n]?.kind === 'text' || tokens[n]?.kind === 'sep' || tokens[n]?.quote) n++;
          while (tokens[n]?.kind === 'nl') n++;
        }
        if (closer?.raw === t.raw && closer.line > t.line && afterClose(closer.end)
          && !(n > p + 1 && /^(?:open|close)$/.test(tokens[n]?.kind))) {
          closer.byClose = true;
          i = t.mate; continue;
        }
      }
      const endIsUnit = preClose[ch] && end?.line === t.line && isUnitQuote(end.start) && !/^[0-9０-９]+(?:\.[0-9０-９]+)?$/.test(src.slice(t.end, end.start));
      if (t.titleClose) {
        const suffix = tokens[i + 1];
        const size = suffix?.start === t.end && /^(?:如下)?[:：]/.exec(suffix.raw)?.[0].length;
        if (size && (suffix.raw.length > size || (tokens[i + 2]?.line === t.line && tokens[i + 2].kind !== 'nl'))) suffix.titlePrefix = size;
      }
      const captionOpen = t.titleEnd && /^(?:开始|起始)(?:标记|标签)$/.test(tokens[i + 1]?.raw)
        && tokens[i + 2]?.kind === 'nl' && tokens[i + 3]?.kind === 'open';
      t.canOpen = (!t.titleClose || captionOpen) && !unit && !((prev?.kind === 'close' && adjacent && (hasLeft || end?.line !== t.line)) || (prev?.kind === 'open' && gap) || (gap && /[A-Za-z_]/.test(src[t.start - 1] || '')) || (ch === "'" && !tight && /[A-Za-z_]/.test(src[t.start - 1] || '') && /[A-Za-z0-9_]/.test(src[t.end] || '')));
      const canFast = t.canOpen || (!preClose[ch] && /-[A-Za-z0-9]+$/.test(src.slice(Math.max(0, t.start - 8), t.start)));
      if (!(preClose[ch] && (atCloseStart || endIsUnit || t.byClose)) && canFast && end?.line === t.line && end.opens === t.opens && end.raw.length === t.raw.length) { end.inSummary = t.inSummary; i = t.mate; continue; }
      if (preClose[ch]) preClose[ch] = 0; else { left[ch] = +(!left[ch] && t.canOpen); if (left[ch]) leftLine[ch] = t.line; }
      events.push(i); continue;
    }
    // Keep a complete live pair after a close independent of the next frame's leading quote.
    if (live && t.kind === 'quote' && end && end.opens !== t.opens && tokens[t.mate - 1]?.kind === 'open'
      && end.start > tokens[t.mate - 1].end && tokens[t.mate + 1]?.kind === 'nl') {
      const left = tokens[events.at(-2)], right = events.at(-1);
      if (left?.byClose && left.mate === right && tokens[right + 1]?.kind !== 'nl') continue;
    }
    const jump = skipTarget(i, live);
    if (jump >= 0) { i = jump; continue; }
    if (live && end && end.opens !== t.opens) litEnd = t.mate;
    const key = CLOSE_PAIR[ch];
    if (t.kind === 'text' && key && !(tokens[i - 1]?.end === t.start && tokens[i - 1].raw[0] === '\\' && tokens[i - 1].raw.length % 2)) {
      let rem = t.raw.length;
      if (left[key]) { const u = Math.min(left[key], rem); left[key] -= u; rem -= u; }
      if (rem && preClose[key]) preClose[key] = Math.max(0, preClose[key] - rem);
      events.push(i);
    }
  }
  // Use the next structural event, never a flag carried back from a later summary.
  // A bare ASCII quote followed by live prose needs stronger evidence than a
  // directional closer or an explicit end word immediately before the quote.
  const beforeOpen = (k, t) => {
    const i = events[k], next = tokens[events[k + 1]];
    // A complete inline pair owns both delimiters, even before a separator.
    const end = tokens[t.mate];
    if (end?.line === t.line && end.opens === t.opens) {
      const wordEnd = tokens[i - 1]?.kind === 'text' && tokens[i - 1].end === t.start && GAP_RE.test(src[t.end]);
      if (!wordEnd || !isUnitQuote(end.start)) return false;
    }
    if (next?.kind !== 'open') return marker?.raw === t.raw && marker.line > t.line
      && afterClose(t.end);
    if (t.kind === 'quote' && tokens[i - 1]?.kind === 'text') return true;
    // An isolated directional closer has no caption of its own.
    if (CLOSE_PAIR[t.raw[0]] && tokens[i - 1]?.kind === 'nl' && tokens[i + 1]?.kind === 'nl') return false;
    let p = i + 1;
    while (p < events[k + 1] && (tokens[p].kind === 'nl' || tokens[p].kind === 'sep' || /^[.:…—–-]+$/.test(tokens[p].raw))) p++;
    return p === events[k + 1];
  };
  // Collapse complete children first. A possible quoted open needs both delimiters before the next close.
  let tail = null, heads = {}, closes = 0, marker = null;
  for (let k = events.length - 1; k >= 0; k--) {
    const i = events[k], t = tokens[i], ch = t.raw[0];
    if (t.kind === 'open') {
      // Paired end/start examples are local to this gap between tags.
      const before = events[k - 1], after = events[k + 1], prev = tokens[before], right = tokens[after];
      // The left caption either abuts the tag or begins on its opening line.
      // The right delimiter must end the caption, independent of later quotes.
      const caption = tokens[before + 1], suffix = tokens[after + 1];
      marker = null;
      if (prev?.canOpen && t.left[prev.raw] && prev.raw === right?.raw && prev.line < t.line) {
        const attached = caption.kind === 'text' && caption.start === prev.end;
        const named = caption.kind === 'text' && !/^git$/i.test(caption.raw)
          && (label.test(attached ? src.slice(prev.end, t.start) : caption.raw) || /^(?:start|begin|开始|起始)$/i.test(caption.raw));
        let first = before;
        while (tokens[first - 1]?.line === prev.line) first--;
        const lead = tokens[before - 1], lineHead = lead?.kind === 'nl'
          || (lead?.line === prev.line && (label.test(src.slice(tokens[first].start, prev.start)) || /[:：]$|^(?:[-*+]|\d+[.)])$/.test(lead.raw)));
        let p = before + 1;
        while (p < i) {
          const u = tokens[p];
          if (u.kind === 'nl' || (u.kind === 'text' && (attached || u.line === prev.line))
            || (lineHead && u.line === prev.line && (u.kind === 'sep' || (u.kind === 'code' && u.quote)))) p++;
          else break;
        }
        const starts = p === i && (lineHead || (lead?.end < prev.start && named))
          && (caption.kind === 'nl' || attached || named) && !/^如下[:：]/.test(caption.raw);
        const ends = !suffix || suffix.start > right.end || afterClose(right.end, named);
        if (starts && ends && right.mate < 0) marker = prev;
      }
      const next = tokens[i + 1], body = next?.start === t.end && next.kind === 'text' && !CLOSE_PAIR[next.raw[0]];
      if (Object.keys(t.left).some(k => t.left[k] && (PAIRS[k] || (t.leftLine[k] === t.line && tokens[heads[k]?.node.i]?.line === t.line))
        && heads[k]?.node.closes === closes && !(body && tokens[heads[k].node.i + 1]?.kind === 'close'))) continue;
      while (tail && !tail.saved) {
        const q = tokens[tail.i], end = tail.pair;
        // Preserve a closer already linked across a tag when a stray quote precedes it.
        if (q.link || (q.canOpen && end?.closes && !(end.closes === tail.closes && tokens[end.i].link)
          && (PAIRS[q.raw[0]] || q.line === tokens[end.i].line || end.closes < tail.closes || q.opens === tokens[end.i].opens)
          && (!t.left[q.raw[0]] || tail.closes - end.closes <= 1))) {
          q.link = end; q.openOnly = end.closes === tail.closes && q.opens !== tokens[end.i].opens; tail = end;
        }
        tail = tail.next;
      }
      heads = tail?.saved || {}; closes = tail?.closes || 0; tail = tail?.next;
      continue;
    }
    tail = { i, next: tail, closes };
    if (t.kind === 'close') {
      marker = null;
      for (const k in heads) for (let h = heads[k]; h && !h.frozen; h = h.prev) h.frozen = true;
      tail.saved = { ...heads }; closes++; continue;
    }
    const key = CLOSE_PAIR[ch];
    if (key) {
      heads[key] = { node: tail, rem: t.raw.length, prev: heads[key] };
    } else if (PAIRS[ch]) {
      for (let n = t.raw.length; n && heads[ch]; ) {
        const h = heads[ch], use = Math.min(n, h.rem);
        tail.pair = h.node; n -= use;
        if (h.rem === use) heads[ch] = h.prev;
        else if (h.frozen) heads[ch] = { node: h.node, rem: h.rem - use, prev: h.prev };
        else h.rem -= use;
      }
    } else { tail.pair = heads[ch]?.node; heads[ch] = { node: tail }; }
    if (!closes && t.byClose) tail.nextOpen = beforeOpen(k, t);
    if (t.canOpen && tail.pair && tail.pair.closes < closes) {
      const right = tokens[tail.pair.i];
      // A directional caption can span blank lines up to the tag.
      if ((tail.pair.closes && (right.byClose || right.nearClose))
        || (right.byClose && (tail.pair.nextOpen || (PAIRS[ch] && t.line >= right.captionLine)))) t.link = tail.pair;
    }
  }
  // Count only structural tags. Never spend a close owed to an enclosing frame.
  let free = 0, depth = 0, through = -1;
  for (let k = events.length - 1; k >= 0; k--) {
    const t = tokens[events[k]]; t.free = free;
    if (t.link) free = tokens[t.link.i].free;
    else if (t.kind === 'open') free = Math.max(0, free - 1);
    else if (t.kind === 'close') free++;
  }
  for (const i of events) {
    if (i <= through) continue;
    const t = tokens[i], end = t.link;
    if (t.kind === 'open') depth++;
    else if (t.kind === 'close') { if (depth) depth--; }
    else if (depth && t.kind === 'quote') {
      if (end && (!t.openOnly || tokens[end.i].free <= depth)) { through = t.mate = end.i; t.inSummary = tokens[through].inSummary = true; }
      else t.mate = -1;
    }
  }
}

// Fold spans by following forward links. Track a tentative literal until a
// stray close settles its scope. A real nested summary uses its own depth.
function visibleDocument(src, tokens) {
  const rows = [];
  let row = [], depth = 0, hidden = 0, begin = 0, literalEnd = -1, checkpoint;
  let hasSummary = false, nestedEnd = -1;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i], end = tokens[t.mate];
    const live = !depth && i > literalEnd;
    if (t.kind === 'fence') {
      if (!end && live) break;
      if (end) { i = t.mate; if (live) row.push(t); }
      continue;
    }
    if (t.kind === 'open' || t.kind === 'broken' || t.kind === 'empty') {
      hasSummary = true;
      if (!depth) begin = t.start;
      if (t.kind === 'broken') { depth++; break; }
      if (t.kind === 'open') depth++; else if (!depth) hidden += t.end - begin;
      continue;
    }
    if (t.kind === 'close') {
      if (depth) {
        if (!--depth) {
          hidden += t.end - begin;
          if (i > literalEnd && t.line !== tokens[literalEnd]?.line && tokens[i + 1]?.kind === 'nl' && row.length) { rows.push(row); row = []; }
        }
      } else if (live && checkpoint) {
        rows.length = checkpoint.rows; row = checkpoint.row; row.length = checkpoint.count;
        hidden = checkpoint.hidden + t.end - checkpoint.start; hasSummary = true; checkpoint = null;
      }
      continue;
    }
    if (i === literalEnd && !depth) continue;
    if (end && !(t.escapedEnd && end.mate >= 0) && !(t.crossedBlank && !end.balance?.odd)
      && !(t.inSummary && !end.inSummary && t.kind === 'quote')
      && !(live && t.kind === 'code' && end.opens === t.opens && end.blocks !== t.blocks)) {
      if (i < nestedEnd && end.opens !== t.opens) continue;
      if (live && end.opens !== t.opens) {
        if (end.line !== t.line || t.balance?.odd || t.nested || (/\s/.test(src[end.start - 1]) && /[\p{L}\p{N}_]/u.test(src[end.end] || ''))) {
          literalEnd = t.mate; if (t.nested) nestedEnd = t.mate; continue;
        }
        checkpoint ??= { rows: rows.length, row, count: row.length, start: t.start, hidden };
      }
      if (live) row.push({ kind: t.kind, start: t.start, end: end.end, raw: src.slice(t.start, end.end), quote: t.raw });
      i = t.mate; continue;
    }
    if (!live || t.titleEnd) continue;
    if (t.titlePrefix) {
      row = [];
      if (t.raw.length === t.titlePrefix) continue;
      t.start += t.titlePrefix; t.raw = t.raw.slice(t.titlePrefix);
    }
    if (t.kind === 'nl') { rows.push(row); row = []; } else row.push(t);
  }
  if (depth) hidden += src.length - begin;
  if (row.length) rows.push(row);
  return { rows, hasSummary, length: src.length - hidden };
}

function hasExplicitRepairIntent(prompt) {
  const text = prompt.trim();
  return HOTFIX_REQUEST.test(text.replace(POLITENESS_PREFIX_RE, ''))
    || /^(?:(?:请|帮我|需要|继续|先|再|直接|顺手)\s*){0,4}(?:修复|解决|排查|诊断|定位|调试)(?!\s*(?:是什么|是什么意思|的含义|定义|definition|means\s+what))(?=$|[\s\S])/i.test(text)
    || /^(?:please|can you|could you|help me|i need to|need to)\s+(?:fix|debug|repair|diagnose|troubleshoot)\b/i.test(text)
    || /^(?:fix|debug|repair|diagnose|troubleshoot)\s+(?:this|that|the|my|our|an?|问题|报错|故障|bug|issue|problem)(?=$|[\s!?！？。！,，:：])/i.test(text)
    || /^(?:fix|debug|repair|diagnose|troubleshoot)\s+(?:fix|debug|repair|diagnose|troubleshoot)\b/i.test(text);
}

const POLITENESS_PREFIX_RE = /^(?:(?:please|can\s+you|could\s+you|would\s+you|help\s+me)\s+|(?:请(?!问)|帮我)\s*)+/i;
const DISCOURSE_PREFIX_RE = /^(?:所以|因此|而且|并且|另外|同时|此外|否则|不然|要不然|那么|那(?=\s*(?:我们|咱们|我|你|您|大家|先|暂|不|别|无|切|没|既|如果|若|要是)))\s*/;
const LEAD_CONSEQUENT_RE = /^(?:那就|就|则|便|那么|那(?!(?:个|些|段|份|条|项|套|种|类|边|里|儿|样|会儿?|时|天|次|轮|步|回|版|块|处|行|列|页|章|节)))\s*/;
const LEAD_NEGATION_TOKEN_RE = /^(?:请(?!问)|麻烦|我们|咱们|我|你们|你|您|大家|双方|助手|AI|智能体|模型|这里|此处|这儿|(?:今天|现在|当前|目前|眼下|现阶段|本阶段|我们|咱们|我|你|您)(?:的)?|暂且|暂时|先|本来|原本|根本|压根|既|(?:这|本|此|该)(?:一)?(?:轮|次|步|阶段|回|任务|会话|对话|项目|分支|版本)(?:的|里|中)?|还|也|就|都|只)\s*/i;
const TRAIL = /(?:我们|咱们|我|你们|你|您|大家|[这本此该]一?(?:轮|次|步|阶段|回|任务|会话)|暂且|暂时|目前|当前|今天|现在|眼下|现阶段|本阶段|这里|此处|先|还|也|就|都|只)$/;
const CN_ACTION_VERB_SOURCE = '(?:合入|推送|打标|打\\s*tag\\b|刷新|重装|安装|运行|热修|顺手热修|顺手修|顺手改(?:一下|掉)|(?:git|commit|merge|push|tag|hotfix|benchmark)\\b|写|做|修|改|查|看|跑|建|删|去除|撰写|脱敏|去(?=\\s*AI\\s*味)|说(?=人话)|简化|整理|生成|输出|提交|合并|发布|使用|调用|处理|推进|开展|启动|进行|执行|继续|修复|解决|排查|诊断|定位|调试|润色|改写|改进|优化|重构|加速|实现|搭建|构建|创建|修改|审查|评审|检查|验证|盘点|发现|选择|列出|查看|确认|汇报|报告|提供|复盘|总结|设计|规划|制定|编写|给出|分派|委派|派出|安排|管理|回收|停止|监管|补齐|接入|接通|收尾|接手|移交|交接|清理|治理|脱水|封存|签发|审计|核验|校验|分配|申请|管|(?<!启)动|碰|搭理|理会|弄|搞)';
const CN_NEGATION_RE = new RegExp('严禁|不可(?!不)|暂缓|'
  + `(?:不得(?!不)|不要(?!忘)|(?<![识级类特个区判鉴甄性错派国版告道离分永诀惜阔])别(?![名称号样致字扭针墅离的处人忘])(?:\\s*(?:再|先|去|把|用|对|替|帮|乱|瞎))?\\s*(?:${CN_ACTION_VERB_SOURCE}|[a-z]{2,})|无需|无须|不需要|不必|不用|切?勿|暂不|并非|(?<!是)不是(?!不)|不想(?!不)|不打算|不准备|不考虑|不再|不能(?!不)|(?<!不[得能可会是])不(?!得不|能不|可不|会不|是不|仅|但|只|光|单|止)\\s*${CN_ACTION_VERB_SOURCE})`, 'i');
const EN_NEGATION_RE = /^(?:please )?(?:let'?s not\b|no need (?:to|for)\b|(?:(?:we|you|i) )?(?:should not|shouldn't|must not|need not|would rather not|do not|don't|dont|never|without)\b)/i;
const LEADING_REQUEST_VERB_RE = /^(?:提交|合并|合入|推送|打标|打\s*tag\b|刷新|重装|安装|运行|跑|热修|顺手热修|顺手修|顺手改一下|修复|解决|排查|诊断|定位|调试|制定|编写|给出|设计|规划|整理|总结|复盘|改进|优化|重构|加速|实现|搭建|构建|创建|修改|审查|评审|检查|验证|盘点|发现|选择|列出|查看|确认|汇报|报告|提供|给我|润色|改写|简化|准备|分派|委派|派出|安排|使用|调用|启动|管理|回收|停止|监管|补齐|接入|接通|清理|治理|脱水|封存|签发|审计|核验|校验|分配|申请|写|生成|输出|\b(?:commit|merge|tag|push|publish|refresh|reinstall|benchmark|hotfix|run|fix|debug|repair|diagnose|troubleshoot|write|create|give|implement|build|review|check|optimi[sz]e|refactor|report|explain|describe|translate|use|spawn|delegate|manage|reclaim|supervise|dehydrate|seal|archive|clean)\b)/i;
const BARE_DETERMINER_OBJECT_RE = /^(?:(?:一(?:个|份|套|版|项|条)|这(?:个|份|段|套|项|条)|那(?:个|份|段)|该|此)\s*)?$/;
const TOPIC_NOUN_PHRASE_RE = new RegExp(`^(?:实现方案|技术方案|迁移方案|回退方案|架构设计|整理交付|检查更新|${VERIFICATION_TERM}|性能分析|进度汇报)$`, 'i');
const CONDITIONAL_PREFIX_RE = /^(?:如果|若|要是|假如|倘若|只要|除非|当(?!前)|万一)\s*|^if\s+/i;
const CONSEQUENT_SPLIT_RE = /[，,]|(?<![本来原本一直向来根本压根])(?:就|则|便|那么)|(?<!不)请(?!问)|\bthen\b/gi;
const ALTERNATIVE_SPLIT_RE = /而不是|而非(?![凡常])|\brather\s+than\b|\binstead\s+of\b/i;
const FAILURE_SYMPTOM_RE = /(?:\bbug\b|\bbuggy\b|报错|崩溃|异常|故障|挂了|failed|crashed|broke|root\s+cause|根因)/i;
const REPAIR_OR_META_VERB_RE = /(?:修|改|查|管|(?<!启)动|碰|看|处理|解决|排查|诊断|定位|调试|做|搞|弄|推进|进行|执行|继续|检查|审查|验证|搭理|理会)/;
const PRENOMINAL_PREDICATE_RE = /^(?!(?:管|关心|在意|理会|搭理))([^，,;；\n。的]{0,16}?)的\s*(\S{1,12}?\s*(?:报错|崩溃|异常|挂了|失败|(?:有|存在|出现|触发|发生|遇到)\s*(?:一个\s*|个\s*|些\s*)?(?:\bbug\b|问题|故障|异常|报错)|\bis\s+buggy\b|\bhas\s+(?:a\s+|an\s+)?bug\b|\bfailed\b|\bcrashed\b|\bbroke\b|(?:需要|请|得|要)\s*(?:修复|排查|解决|诊断|调试|优化|重构|检查|审查))(?!\s*的\S))/i;

function stripRepeatedPrefix(value, prefixRe) {
  let rest = value.trim();
  for (let i = 0; i < 8 && prefixRe.test(rest); i++) rest = rest.replace(prefixRe, '').trimStart();
  return rest;
}
function stripNegatedPrenominalModifier(clause) {
  const body = stripRepeatedPrefix(clause, DISCOURSE_PREFIX_RE).replace(POLITENESS_PREFIX_RE, '').trim();
  const cnMatch = CN_NEGATION_RE.exec(body);
  if (!cnMatch) return body;
  const prefix = body.slice(0, cnMatch.index).trim(), suffix = body.slice(cnMatch.index + cnMatch[0].length);
  if (LEADING_REQUEST_VERB_RE.test(prefix) && !TOPIC_NOUN_PHRASE_RE.test(prefix)) {
    const afterVerb = prefix.replace(LEADING_REQUEST_VERB_RE, '').trim(), relEnd = suffix.indexOf('的');
    if (BARE_DETERMINER_OBJECT_RE.test(afterVerb) && relEnd !== -1 && relEnd <= 20) {
      const headAfterDe = suffix.slice(relEnd + 1).trim();
      if (headAfterDe) return `${prefix} ${headAfterDe}`.trim();
    }
  }
  if (!/^(?:不要|别|切?勿)/.test(cnMatch[0]) && prefix.length <= 12 && !/[：:]/.test(prefix) && !LEADING_REQUEST_VERB_RE.test(prefix)) {
    const predMatch = PRENOMINAL_PREDICATE_RE.exec(suffix);
    if (predMatch) return `${prefix} ${predMatch[2]}`.trim();
  }
  return body;
}
function isNegatedClause(text) {
  const body = stripNegatedPrenominalModifier(text);
  if (!body) return false;
  if (EN_NEGATION_RE.test(body) || /^(?:先|暂时)?(?:取消|跳过|暂停|禁止|skip\b|cancel\b)/i.test(body)) return true;
  if (/^(?:先|再|只|继续|现在|需要)?\s*(?:针对|对|为|给)/.test(body)
    && (CN_NEGATION_RE.test(body) || /跳过|取消|禁止|还没|暂停|免(?=跑|运行|做|执行|进行|验证)/.test(body))) return true;
  const cnMatch = CN_NEGATION_RE.exec(body);
  if (!cnMatch) return false;
  const prefix = body.slice(0, cnMatch.index).trim(), suffix = body.slice(cnMatch.index + cnMatch[0].length);
  if (CONDITIONAL_PREFIX_RE.test(prefix)) return false;
  if (/^不(?!要|想|需|必|用|再|打算|准备|考虑|能|可|得|是)/.test(cnMatch[0]) && !REPAIR_OR_META_VERB_RE.test(cnMatch[0]) && FAILURE_SYMPTOM_RE.test(suffix)) return false;
  const remainingPrefix = stripRepeatedPrefix(prefix, LEAD_NEGATION_TOKEN_RE);
  let topic = remainingPrefix;
  for (let m; (m = TRAIL.exec(topic.slice(-8)));) topic = topic.slice(0, -m[0].length).trimEnd();
  const hadTrailingToken = topic.length !== remainingPrefix.length;
  if (topic === '') return true;
  if (topic.length > 24 || /[：:]/.test(topic) || CONDITIONAL_PREFIX_RE.test(topic)) return false;
  if (FAILURE_SYMPTOM_RE.test(topic) && !REPAIR_OR_META_VERB_RE.test(cnMatch[0] + suffix) && suffix.trim() !== '' && suffix.trim() !== '了') return false;
  if (LEADING_REQUEST_VERB_RE.test(topic) && !TOPIC_NOUN_PHRASE_RE.test(topic)) {
    const afterVerb = topic.replace(LEADING_REQUEST_VERB_RE, '').trim();
    const proVerbSuffix = /^(?:做|写|跑|搞|弄|处理|推进|进行|执行|启动|管|动)?\s*了?[。！？!?]*$/.test(suffix.trim());
    if (afterVerb && !BARE_DETERMINER_OBJECT_RE.test(afterVerb) && (!hadTrailingToken || !proVerbSuffix)) return false;
  }
  return true;
}
function normalizeVerificationClause(clause) {
  if (clause.length > VERIFICATION_LIMIT || !VERIFICATION_MENTION.test(clause)) return clause;
  let text = clause.trim().replace(POLITENESS_PREFIX_RE, '');
  if (/吗$/.test(text)) return '';
  if (/\$|development-workflow:/i.test(text)) return clause;
  text = text.replace(/^(?:我们)?(?:需要|先|再|只|继续|现在|麻烦) ?/, '')
    .replace(/(?:[（(]只读[）)]?|并(?:且)?(?:给出建议|列出风险)| and report findings| without (?:modifying files|fixing the bug))+\.?$/i, '');
  const restriction = /(?:并且|并)?(?:不要|不得(?!不)|不|别|请勿|勿)(?:修改|改|动|提交|删除|推送|合并|发布|写|合入|热修|打标|打 ?tag|顺手热修|顺手修|顺手改一下)/gi;
  const found = VERIFICATION_MENTION.exec(text);
  if (found) { restriction.lastIndex = found.index + found[0].length; const tail = restriction.exec(text); if (tail) text = text.slice(0, tail.index).trim(); }
  if (TARGET_PREFIX.test(text)) {
    let last;
    for (const action of text.matchAll(/做|执行|进行|开展|跑|运行|完成(?!前)|验证(?=功能等价)/g)) last = action.index;
    if (!last || last > 96) return clause;
    const bare = text.slice(0, last).replace(/(?:不需要|无需|无须|不用|不要|不改|还没)(?!有?\s*(?:做|进行|执行|开展|验证))(?:有?\s*(?:跑|运行))?[^的]*的(?=\S)/g, '');
    if (CN_NEGATION_RE.test(bare + text.slice(last)) || /禁止|还没|暂停|免\s*$|跳过|取消/.test(bare)) return '';
    text = text.slice(last);
  } else {
    const named = /^(做|执行|进行|开展|跑|运行|完成|看看)(?:一次|一下)?(.{1,96})的(.+)$/.exec(text);
    if (named && !CN_NEGATION_RE.test(named[2])) text = named[1] + named[3];
  }
  return verificationRequest(text) ? text : clause;
}
function cleanRequest(clause) {
  return clause.trim().replace(POLITENESS_PREFIX_RE, '').replace(LEAD_CONSEQUENT_RE, '').replace(POLITENESS_PREFIX_RE, '').replace(/^(?:我们)?不[得可]不\s*/, '');
}

const ACTION_MENTION = /提交|合并|合入|推送|打标|打 ?tag|收尾|整理交付|刷新插件|重装插件|热修|顺手修|修一下|顺手改(?:一下|掉)|基准|\b(?:commit|merge|tag|push|wrap up|finalize delivery|hotfix|benchmark(?:ing|s)?)\b/i;
const EXPLAIN_INTRO_RE = /^(?:请\s*|please\s+)?(?:(?:先|暂时|只|仅)\s*)*(?:解释|说明|翻译|描述|理解|介绍|(?:(?:first|only|just)\s+)?(?:explain|describe|translate)\b|what\s+(?:is|does)\b|下面是待翻译)/i;

function word(raw) { return { raw, value: raw, text: raw, quoted: false }; }

function gitSpecOf(words) {
  const st = words._gitScan || (words._gitScan = { i: 0, spec: undefined, phase: 0, curSpec: null, skipArg: false });
  while (st.i < words.length) {
    const w = words[st.i++], v = w.value;
    if (st.skipArg) { st.skipArg = false; continue; }
    if (st.phase === 1) {
      if (v.startsWith('-')) { if (GIT_GLOBAL_ARG_OPT.test(v)) st.skipArg = true; continue; }
      st.curSpec = GIT_MUTATING_SPEC[v.toLowerCase().replace(/\.$/, '')] || null;
      st.spec = st.curSpec; st.phase = 2; continue;
    }
    if (!w.quoted && /(?:^|[:：])git$/i.test(w.text)) { st.phase = 1; st.spec = null; st.curSpec = null; continue; }
    if (st.phase === 2 && st.curSpec && (st.curSpec.argOpt.test(v) || st.curSpec.optValueFlag?.test(v))) st.skipArg = true;
  }
  return st.spec;
}

function isIndependentTightTail(words, spec) {
  const w0 = words[0];
  if (!w0.quoted) {
    if (/^and$/i.test(w0.raw)) {
      if (words[1] && !words[1].quoted && /^then$/i.test(words[1].raw)) return startsIndependentClause(words, 2, '', true, spec);
      if (words.length > 1) return startsIndependentClause(words, 1, '', false, spec);
    }
    if (/^(?:then|but|instead)$/i.test(w0.raw)) return startsIndependentClause(words, 1, '', !/^then$/i.test(w0.raw), spec);
    const cn = /^(?:然后|接着|再|而是|改为|换成|转而)/.exec(w0.raw);
    if (cn) return startsIndependentClause(words, 1, w0.raw.slice(cn[0].length), true, spec);
  }
  return startsIndependentClause(words, 0, '', false, spec, true);
}

const LIST_FIELD = /[^\s,，]+|[,，]|\s+/y;
function listGroups(s, groups, tightCommas) {
  let words;
  for (let start = 0; start < s.length;) {
    LIST_FIELD.lastIndex = start;
    LIST_FIELD.test(s);
    const end = LIST_FIELD.lastIndex, sep = s[start];
    if (sep === ',' || sep === '，') {
      const tight = tightCommas && sep === ',' && end > 1 && end < s.length && !/\s/.test(s[end - 2]) && !/\s/.test(s[end]);
      groups.push({ words: words || [], sep, tight });
      words = undefined;
    } else if (!/\s/.test(sep)) {
      const w = word(s.slice(start, end));
      if (words) words.push(w); else words = [w];
    }
    start = end;
  }
  if (words) groups.push({ words, sep: '', tight: false });
}

// Adjacent fragments form one argv element. Only an identifier may escape
// inline code into ordinary prose. The raw spelling is retained independently.
function wordsOf(row) {
  const groups = [], merged = [];
  const first = row[0];
  let words = [], last = -1;
  if (first?.kind === 'plain' || first?.kind === 'commaList' || first?.kind === 'plainList') {
    listGroups(first.lineText ?? first.raw, groups, first.kind === 'plainList');
    if (first.kind !== 'plainList') return groups;
  } else for (const t of row) {
    if (t.kind === 'sep') { groups.push({ words, sep: t.raw, tight: !!t.tight }); words = []; continue; }
    const w = word(t.raw);
    if (t.quote) {
      const inner = t.raw.slice(t.quote.length, -t.quote.length), id = inner.trim();
      w.quoted = true; w.value = inner.includes('\\') ? inner.replace(/\\(.)/g, (s, c) => c === t.quote || c === '\\' ? c : s) : inner;
      w.text = t.quote === '\x60' && SKILL_IDS.includes(id.replace(/^(?:\$|development-workflow:)/i, '')) ? id : '';
    }
    if (words.length && last === t.start) {
      const prev = words.at(-1);
      prev.raw += w.raw; prev.value += w.value;
      prev.text += (prev.quoted || w.quoted ? ' ' : '') + w.text; prev.quoted ||= w.quoted;
    } else words.push(w);
    last = t.end;
  }
  if (words.length) groups.push({ words, sep: '', tight: false });
  if (!groups.some(g => g.tight)) return groups;
  const chainEnd = new Int32Array(groups.length);
  for (let g = groups.length - 1; g >= 0; g--) {
    chainEnd[g] = groups[g].sep === ',' && groups[g].tight && g + 1 < groups.length && groups[g].words.length <= 1 ? chainEnd[g + 1] : g;
  }
  let lastChain = -1, lastChainSpec, lastChainTail = false;
  for (let g = 0; g < groups.length; g++) {
    const cur = groups[g], prev = merged.at(-1);
    const spec = prev && prev.sep === ',' && prev.tight && prev.words.length ? gitSpecOf(prev.words) : undefined;
    if (spec !== undefined && !cur.words.length) {
      const lastW = prev.words.at(-1);
      lastW.raw += ',';
      if (lastW.quoted) { lastW.value += ','; lastW.text += ','; }
      else lastW.value = lastW.text = lastW.raw;
      if (prev.words._gitScan) prev.words._gitScan.skipArg = false;
      prev.sep = cur.sep; prev.tight = cur.tight; continue;
    }
    let chainTail = false;
    if (spec !== undefined && cur.words.length === 1 && chainEnd[g] > g) {
      const ce = chainEnd[g];
      if (ce !== lastChain || spec !== lastChainSpec) {
        const ew = groups[ce].words;
        lastChain = ce; lastChainSpec = spec;
        lastChainTail = Boolean(ew.length && ((spec && !ew[0].quoted && GIT_REF.test(ew[0].value) && isReadOnlySpecTailAt(ew, 1, spec))
          || (ew.length === 1 && !isIndependentTightTail(ew, spec))));
      }
      chainTail = lastChainTail;
    }
    if (spec !== undefined && cur.words.length && (chainTail || (spec === GIT_MUTATING_SPEC.commit && (/^(?:--|instead|but)$/i.test(cur.words[1]?.raw) || (cur.words.length === 1 && !cur.tight && /[,，]/.test(cur.sep))) && /^[\w.-]+$/.test(cur.words[0].raw) && !prev.words.at(-1).quoted && (/^(?:-[asnvq]*m|--message)$/.test(prev.words.at(-2)?.raw) || /^(?:-[asnvq]*m.|--message=.)/.test(prev.words.at(-1).raw))) || !isIndependentTightTail(cur.words, spec))) {
      const lastW = prev.words.at(-1), firstN = cur.words[0];
      lastW.raw += ',' + firstN.raw;
      if (lastW.quoted || firstN.quoted) {
        lastW.value += ',' + firstN.value; lastW.text += ',' + firstN.text; lastW.quoted = true;
      } else lastW.value = lastW.text = lastW.raw;
      if (prev.words._gitScan) prev.words._gitScan.skipArg = false;
      for (let k = 1; k < cur.words.length; k++) prev.words.push(cur.words[k]);
      prev.sep = cur.sep; prev.tight = cur.tight; continue;
    }
    merged.push(cur);
  }
  for (const g of merged) { delete g.words._rejectEnd; delete g.words._roTail; delete g.words._gitScan; }
  return merged;
}

const prose = words => { let s = ''; for (let i = 0; i < words.length; i++) { const t = words[i].text; if (t) s = s ? s + ' ' + t : t; } s = s.trim(); return /\s{2}|\t/.test(s) ? s.replace(/\s+/g, ' ') : s; };
const LITERAL = /^(?:(?:[只仅]\s*)?(?:翻译|解释)|(?:以下|下面)(?:仅为|是)?(?:示例|引用|待翻译(?:的?(?:内容|文本|句子|段落))?)|(?:(?:only|just)\s+)?(?:translate|explain)\b|(?:quoted )?example\b)/i;
const BAN = /^(?:麻烦 *)?(?:(?:切?勿|不要|别|禁止|严禁)(?:执行|运行)|(?:do not|don't|dont|never) (?:execute|run)\b) */i;
const PATH_BAN = /^(?:(?:but|and(?: also)?|also|or|nor) |(?:但(?:是)?|不过|并且?|且|也|同时)\s*)?(?:[(（—–-] ?)?(?:(?:please )?(?:do not|don't|dont|never) (?:execute|run|commit|push|merge|tag)\b|(?:(?:未经(?:我(?:们)?的?)?(?:批准|许可|同意|授权)|(?:本次|当前|这次)(?:会话|对话)(?:中|内)?) *)?请? ?(?:暂时|现在)?先?(?:勿|不要|别|切勿|禁止|严禁) ?(?:在本地 *)?(?:执行|运行|提交|推送|合入|合并|打标))/i;
const COLLECTION = /^(?:以下|下面|下列|(?:the )?(?:following|these)\b)/i;
const CORRECT = /^(?:而是(?!不)|改为|换成|转而|(?:but )?instead(?! of\b)(?=$| )) */i;
const CN_GIT = { 提交: 'commit', 推送: 'push', 合入: 'merge', 合并: 'merge', 打标: 'tag' }, GIT_BIT = { commit: 1, push: 2, merge: 4, tag: 8, pushTags: 16, pushBranch: 32 };
const PUSH_REFS = GIT_BIT.pushTags | GIT_BIT.pushBranch;
const ITEM = /^(?:(?:执行|运行|跑|run|execute) *)?(?:(?:git|commit|merge|push|tag)\b|(?:进行|做|完成)?(?:提交|合并|合入|推送|打标|刷新插件|重装插件)|打 *tag\b)/i;
// Classify the head of a modifier, independently of how many words follow it.
const BAN_MODIFIER = /^(?:just|yet|now|right|for|first|again|please|at|in|on|as|by|under|with|here|there|until|before|unless|without|and|or|anymore|whatsoever|too|either|today|tomorrow|currently|during|while|locally|directly|immediately|automatically|manually|globally|remotely|actually|really|ever|temporarily|permanently|accidentally|silently|implicitly|explicitly)\b|^(?:暂时|先|现在|目前)(?:了|吧)?$|^(?:直到|在[^\n]{1,64}之前)/i;
const OTHER_WORK = /^(?:else|other|more|further|besides|except (?:for )?(?:this|that|these|those|it|them|the above|the command above|what)|apart|aside|after|beyond|outside|from(?! now\b)|(?!git-)[a-z0-9_]+-related|new|extra|additional|unrelated|like|named|called|related(?! to git\b)|that|which|(?!(?:during|pending)\b)[a-z]+ing)\b/i;

const BAN_VERB = /(?:commit|push|merge|tag|提交|推送|合入|合并|打标)$/i;
const BAN_COMMAND = /^(?:git +)?((?:commit|push|merge|tag)\b|提交|推送|合入|合并|打标)/i;
const PUSH_OBJECT = /^(?:(?:(?:this|that|these|those|the|all|any) )?(?:(?:\d+|one|two|three|four|five) )?(?:git )?((?:[a-z0-9_./-]+ )?branch(?:es)?|tags?)\b|(?:这[个些条]|那[个些条]|所有|任何)?(?: ?git ?)?(标签|分支))/i;

function banBit(groups, at, bit, sweep) {
  if (!sweep) { groups[at].cancelMask |= bit; return; }
  // Each bit certifies the whole comma prefix and is written once per group.
  for (let k = at; k >= 0 && groups[k].cancel !== '*' && !(groups[k].sweepMask & bit) && /[,，]/.test(groups[k].sep); k--) {
    groups[k].sweepMask |= bit;
  }
}

const EFFECT = /^(?:(commit|push|merge|tag)(?:es|s)?|(?:changes?|modif(?:y|ies)|makes? (?:any )?changes to) (?:the )?remote)\b/i;

const PUSH_SCOPE = /^(?:代码|到?远端|到?远程|仓库|改动|变更|提交|(?:the )?(?:code|remote|upstream|repo(?:sitory)?|changes|commits))$/i;
const TIMING = / (?:for now|right now|yet|now|first|at all|please|in this session|today)$/i;

function banActions(groups, at, verb, head, sweepAll = false, replace, alternatives) {
  const parts = head.split(/(?<![\w/.-])(?:and|or|nor|but)(?![\w/.-])|以及|(?<!合)并且?|且|也|同时|但(?:是)?|[、及和跟与]|或者?/i);
  for (let i = 0; i < parts.length; i++) {
    let obj = parts[i].trim();
    const next = i && PATH_BAN.exec(obj);
    if (next) {
      verb = BAN_VERB.exec(next[0])?.[0];
      obj = obj.slice(next[0].length).trim();
    }
    const effect = sweepAll && i && !next && EFFECT.exec(obj);
    if (effect && !(/^push$/i.test(verb) && /^tags$/i.test(obj))) {
      verb = effect[1] || 'push';
      obj = obj.slice(effect[0].length).trim();
    }
    const tagObject = i && !next && /^(?:push|推送)$/i.test(verb) && /^tag\b(?! the release\b)/i.test(obj);
    const cmd = (!verb || (i && !next && !tagObject)) && BAN_COMMAND.exec(obj);
    if (cmd) {
      verb = cmd[1];
      obj = obj.slice(cmd[0].length).trim();
    } else if (!verb) {
      // Keep the alternatives of a generic restriction together.
      let j = i + 1;
      while (j < parts.length && !PATH_BAN.test(parts[j].trim())) j++;
      const scope = !i && j === parts.length ? head : [obj, ...parts.slice(i + 1, j)].join(' and ');
      applyGenericBan(groups, at, scope, replace, alternatives);
      if (/^anything except\b/i.test(scope)) alternatives = undefined;
      i = j - 1;
      continue;
    }
    const target = CN_GIT[verb] || verb.toLowerCase();
    if (target === 'push') obj = obj.replace(/ (?:until|without)\b.*/i, '').replace(TIMING, '');
    const ref = target === 'push' && PUSH_OBJECT.exec(obj);
    const broad = target === 'push' && !ref && PUSH_SCOPE.test(obj);
    // Only recognized destinations inherit the preceding push verb.
    if (i && !next && !cmd && !effect && !ref && !broad) continue;
    const branch = ref && /^(\S+) branch$/i.exec(ref[1])?.[1];
    let name = branch && normalizePushRef('', branch).key;
    if (target === 'push' && !ref && !broad && obj
      && !/^(?:(?:git|them|these|those|it|this|that|anything|all|any|to)\b|它们?|这些?|那些?|任何|所有|--?)/i.test(obj)
      && !/^git /i.test(cmd?.[0]) && !BAN_MODIFIER.test(obj)) {
      const refs = obj.split(' ');
      if (refs.length === 3 && refs[1] === 'tag') refs.splice(1, 2, 'refs/tags/' + refs[2]);
      if (refs.length > 2 || !refs.every(s => ASCII_REF_RE.test(s.replace(/^:/, '')))) continue;
      name = normalizePushRef(refs.length === 2 ? refs[0] : '', refs.at(-1)).key;
    }
    if (name) {
      // Each group joins its comma chain once. A later ban covers only its prefix.
      let k = at;
      while (k && !groups[k].branches && /[,，]/.test(groups[k - 1].sep)) k--;
      const map = groups[k].branches ||= new Map();
      for (; k <= at; k++) { groups[k].branches = map; groups[k].index = k; }
      map.set(name, at);
      continue;
    }
    const kind = ref && (ref[1] || ref[2]).toLowerCase();
    const bit = ref ? (/^(?:tags?|标签)$/.test(kind) ? GIT_BIT.pushTags : GIT_BIT.pushBranch) : GIT_BIT[target];
    const sweep = sweepAll || broad || !obj || /^(?:them|these|those|all|any)\b|^(?:它们|这些|那些|任何|所有)/i.test(obj)
      || kind === 'tags' || kind === 'branches' || (ref?.[2] && !/^[这那][个条]/.test(obj));
    banBit(groups, at, bit, sweep);
  }
}

function applyGitBan(groups, at, text, ban, words) {
  const exceptAt = /\banything except\b/i.test(text) ? words.findIndex(w => !w.quoted && /^except$/i.test(w.text)) : -1;
  // Restore only literal ref operands. Quoted command arguments stay in words.
  if (/\b(?:branch|push)\b/i.test(text) && words.some(w => w.quoted)) {
    text = prose(words.map((w, i) => (exceptAt < 0 || i < exceptAt) && w.quoted && ASCII_REF_RE.test(w.value)
      && (/^branch\b/i.test(words[i + 1]?.text) || /^push$/i.test(words[i - 1]?.text)
        || (words[i - 1] && ASCII_REF_RE.test(words[i - 1].value) && /^push$/i.test(words[i - 2]?.text))) ? word(w.value) : w));
  }
  const obj = text.slice(ban[0].length).trim();
  const verb = BAN_VERB.exec(ban[0])?.[0];
  // Only replacement connectors supersede the request. A contrast may keep its diagnosis.
  const turn = /(?:^| )(?:(?:and |but )?(instead)(?! of\b) |but (?!(?:please )?(?:do(?:es)? not|don't|dont|never|not)\b|instead\b))|(?:(?:但(?:是)?|不过) *)?(改为|换成|转而|而是) *|(?:但(?:是)?|不过) *(?!请?(?:不要|先不要|别|勿|请勿|切勿|禁止|严禁|不))/i.exec(obj);
  const tail = turn ? obj.slice(turn.index + turn[0].length).trim() : '';
  let hs = 0, he = turn ? turn.index : obj.length;
  while (hs < he && /[\s)）—–.。]/.test(obj[hs])) hs++;
  while (he > hs && /[\s)）—–.。]/.test(obj[he - 1])) he--;
  const head = obj.slice(hs, he);
  let alternatives;
  if (exceptAt >= 0 && /\banything except\b/i.test(head)) {
    alternatives = [[]];
    let i = exceptAt + 1;
    if (/^for$/i.test(words[i]?.text)) i++;
    for (; i < words.length; i++) {
      const w = words[i];
      if (!w.quoted && (/^(?:until|without)$/i.test(w.text) || (turn && /^(?:but|instead)$/i.test(w.text)))) break;
      if (!w.quoted && /^(?:or|and)$/i.test(w.text)) alternatives.push([]);
      else alternatives.at(-1).push(w);
    }
  }
  banActions(groups, at, verb, head, false, tail && (turn[1] || turn[2]), alternatives);
  return tail;
}

function applyGenericBan(groups, at, head, replace, alternatives) {
  const prior = groups[at];
  const except = /^anything except\b/i.test(head);
  if (except && OTHER_WORK.test(head.slice('anything '.length))) return;
  const changes = /^anything (?:that|which) (?:would |will )?(?:makes? (?:any )?changes(?: to (?:the )?(?:repo(?:sitory)?|branch))?|(?:changes?|modif(?:y|ies)) (?:the )?(?:repo(?:sitory)?|branch))$/i.test(head);
  if (except || changes) {
    let allowed = 0, wild = 0;
    const names = new Set(), wildByRepo = new Map();
    for (const part of (except && alternatives) || []) {
      // Trim only outer prose. Decode code spans once, using the same argv and option rules as a live command.
      let start = part.length;
      while (start && part.length - start < 3 && !part[start - 1].quoted) start--;
      const timing = TIMING.exec(' ' + prose(part.slice(start)).replace(/\.$/, ''));
      if (timing) part.length -= timing[0].match(/ /g).length;
      const args = part.flatMap(w => w.quoted && w.raw[0] === '\x60'
        ? lexDocument(w.value).rows.flatMap(row => wordsOf(row).flatMap(g => g.words)) : w);
      const targets = { bits: 0, names: [] };
      gitCommand(args, /^(?:the|git)$/i.test(args[0]?.value) ? 0 : -1, '', null, null, targets);
      const cmd = targets.cmd;
      if (!cmd) continue;
      allowed |= GIT_BIT[cmd];
      if (cmd === 'push') {
        allowed |= targets.bits || PUSH_REFS;
        if (targets.all && targets.repo) wildByRepo.set(targets.repo, (wildByRepo.get(targets.repo) || 0) | targets.all);
        else wild |= targets.bits ? targets.all : PUSH_REFS;
        for (const key of targets.names) names.add(key);
      }
    }
    if ((names.size || wildByRepo.size) && wild !== PUSH_REFS) {
      const filter = { names, wild, wildByRepo };
      for (let k = at; k >= 0 && !groups[k].allowed && /[,，]/.test(groups[k].sep); k--) groups[k].allowed = filter;
    }
    for (const bit of Object.values(GIT_BIT)) if (!(bit & allowed)) banBit(groups, at, bit, true);
    return;
  }
  const clause = /^anything (?:that|which) (?:would |will )?/i.exec(head);
  const effect = clause && EFFECT.exec(head.slice(clause[0].length));
  if (effect) {
    banActions(groups, at, effect[1] || 'push', head.slice(clause[0].length + effect[0].length), true);
    return;
  }
  const pronoun = /^(anything|this|that)(?: |$)/i.exec(head);
  const rest = pronoun && head.slice(pronoun[0].length);
  // A restriction narrows "anything". After a demonstrative, a noun names a new object.
  const other = rest && (/^anything$/i.test(pronoun[1]) ? OTHER_WORK.test(rest)
    : /^[\p{L}\p{N}_./-]/u.test(rest) && !BAN_MODIFIER.test(rest));
  const bareObject = pronoun && !other;
  if (/^(?:(?:any(?: git)? commands?|(?:these|the|all)(?: git)? commands|them)\b|任何(?:(?: *git *)?(?:命令|操作)|$)|(?:这些|上述|上面的|所有)(?: *git *)?命令|它们)/i.test(head)
    || (bareObject && /^anything$/i.test(pronoun[1]))) {
    for (let k = at; k >= 0 && groups[k].cancel !== '*' && /[,，]/.test(groups[k].sep); k--) groups[k].cancel = '*';
  } else if (!head || BAN_MODIFIER.test(head)
    || /^(?:it|(?:this|that|the)(?: above)?(?: git)? command)(?:$| )/i.test(head)
    || bareObject
    || /^(?:(?:这[个条次]|该|此|上述|上面(?:的)?)(?: *git *)?(?:命令|指令)|(?:这[个条]|它)(?:$|了|吧|呢|先|暂时|也|并))/i.test(head)) {
    if (prior.cancel !== '*') prior.cancel = 'ban';
  } else return;
  if (replace) prior.replace = true;
}

function bareMessage(words) {
  let git = false, value = false;
  for (const w of words) {
    if (value) return !w.quoted;
    if (!git) git = /(?:^|[:：])git$/i.test(w.text);
    else if (/^(?:-[asnvq]*m|--(?:message|author|fixup|squash))$/.test(w.value)) value = true;
    else if (!w.quoted && /^(?:-[asnvq]*m.|--(?:message|author|fixup|squash)=.)/.test(w.value)) return true;
  }
  return false;
}

function selectGroups(rows) {
  const out = [];
  let mode = '', started = false, carryExplain = false, carryExplainSeq = false;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row.length) { if (started) mode = ''; carryExplain = carryExplainSeq = false; continue; }
    if (row[0].kind === 'fence' || row[0].kind === 'block') {
      if (mode === 'literal' && row[0].kind === 'fence') mode = '';
      started = true; carryExplain = carryExplainSeq = false; continue;
    }
    if (mode === 'literal') { started = true; carryExplain = carryExplainSeq = false; continue; }
    if (!mode && row.length === 1 && row[0].quote && (row[0].quote !== '\x60' || !/dw-|check-updates|development-workflow/i.test(row[0].raw))) {
      carryExplain = carryExplainSeq = false; continue;
    }
    if (row.length === 1 && row[0].kind === 'text') {
      const s = row[0].raw;
      if (mode === 'list') {
        started = true; carryExplain = carryExplainSeq = false;
        const m = CORRECT.exec(s);
        if (!m) continue;
        mode = ''; out.push({ words: [word(s.slice(m[0].length))], text: s.slice(m[0].length), boundary: i + 1 < rows.length }); continue;
      }
      if (BAN.test(s) && /[:：]$/.test(s)) { mode = 'list'; started = false; carryExplain = carryExplainSeq = false; continue; }
    }
    const groups = wordsOf(row);
    const firstWords = groups[0]?.words;
    const firstText = row[0].kind === 'plain' ? row[0].lineText.replace(/\s+/g, ' ') : firstWords ? prose(firstWords) : '';
    const head = firstText.replace(POLITENESS_PREFIX_RE, '');
    const intro = !mode && BAN.exec(head), isExplain = /^(?:(?:[只仅]\s*)?解释|(?:(?:only|just)\s+)?explain\b)/i.test(head);
    const leadColonSkill = /^(?:(?:[只仅]\s*)?(?:翻译|解释)|(?:(?:only|just)\s+)?(?:translate|explain)|(?:quoted\s+)?example):(?=development-workflow:|dw-|check-updates\b)/i.test(head);
    let colonG = -1, colonW = -1, colonM = null;
    if (row[0].kind !== 'commaList' && (row[0].kind !== 'plain' || /[:：]/.test(firstText))) for (let g = 0; g < groups.length && !colonM; g++) {
      for (let wi = 0; wi < groups[g].words.length; wi++) {
        const wt = groups[g].words[wi].text;
        if (!wt.includes(':') && !wt.includes('：')) continue;
        const m = (g === 0 && leadColonSkill && !groups[0].words[wi].quoted && /:(?=development-workflow:|dw-|check-updates\b)/i.test(wt) ? /:/ : /：|(?<![\w./+-]):|:(?=[ $\x60"'「“‘]|$)/).exec(wt);
        if (m && !(m[0] === ':' && m.index === 0 && wt.length > 1)) { colonG = g; colonW = wi; colonM = m; break; }
      }
    }
    const colonWord = colonM ? groups[colonG].words[colonW] : null;
    const hasPayloadAfterColon = Boolean(colonM && (colonG + 1 < groups.length || colonW + 1 < groups[colonG].words.length
      || colonWord.text.slice(colonM.index + 1).trim() || (colonWord.quoted && !colonWord.raw.endsWith(colonM[0]))));
    const beforeColonText = colonM ? [prose(groups[colonG].words.slice(0, colonW)), colonWord.text.slice(0, colonM.index)].filter(Boolean).join(' ').trim() : '';
    const beforeGroups = colonM ? groups.slice(0, colonG).map(g => prose(g.words)).concat(beforeColonText ? [beforeColonText] : []) : [];
    const seqBeforeColon = beforeGroups.slice(1).some(t => {
      const u = t.replace(/^(?:(?:and|but)\s+|(?:并且?|但(?:是)?)\s*)/i, ''), c = u.replace(POLITENESS_PREFIX_RE, '');
      if (isNegatedClause(u)) return false;
      return /^(?:然后|接着|再(?!次)|(?:and\s+)?then\b)/i.test(t)
        || (/^(?:请(?!勿)|帮我|please\b)/i.test(u) && /^(?:执行|运行|跑|修复|排查|按(?:以下|如下|下面)|(?:execute|run|fix|do(?!\s+not\b|n't\b))\b)/i.test(c))
        || /^(?:按(?:以下|如下|下面)|(?:execute|run|fix|do(?!\s+not\b|n't\b))\s+the\s+following\b)/i.test(c)
        || (/^(?:请|帮我|please\b|执行|运行|跑|(?:execute|run)\b)/i.test(u) && isGitCommandHead(cleanRequest(u), true));
    });
    if (!mode && /^(?:(?:quoted )?example|示例)(?:\s*\d+)?\s*[:：]\s*\$?(?:development-workflow:|dw-|check-updates\b)/i.test(head)) {
      mode = 'literal'; started = true; carryExplain = carryExplainSeq = false; continue;
    }
    if (!mode && !colonM && (isExplain || carryExplain)) {
      const first = carryExplain ? 0 : 1, git = /\bgit\b/i.test(head);
      const continues = s => /^(?:and$|but$|并|但)/i.test(s) || (git && (/^git$/i.test(s) || KNOWN_GIT_SUBCOMMAND_RE.test(s)));
      while (/[,，]/.test(groups.at(-1)?.sep) && continues(rows[i + 1]?.[0]?.raw)) for (const g of wordsOf(rows[++i])) groups.push(g);
      let list = git && /\bcommands\b|\band git\b|命令|、/i.test(head), banned = false, seq = false;
      const drop = new Uint8Array(groups.length);
      for (let j = first; j < groups.length && (!j || /[,，]/.test(groups[j - 1].sep)); j++) {
        const w = groups[j].words, s = w.length === 1 ? w[0].text : prose(w);
        if (!seq && list && /^(?:and (?:commit|merge|push|tag)\b|并且?\s*(?:提交|推送|合并|合入|打标))/i.test(s)) { drop[j] = 1; continue; }
        if (/^(?:而是|instead\b)/i.test(s)) break;
        if (/^(?:然后|接着|再|(?:and )?then\b)/i.test(s)) seq = true;
        const ban = BAN.exec(s.replace(/^(?:but |但(?:是)?\s*)/i, '').replace(POLITENESS_PREFIX_RE, ''));
        if (ban && /^(?:them\b|(?:(?:any|these|the) )?commands\b|它们|这些命令|任何命令)/i.test(ban.input.slice(ban[0].length))) { banned = true; break; }
        const item = cleanRequest(s.replace(/^(?:and |并且?\s*)/i, '')).replace(/^(?:(?:然后|接着|先|再|最后|继续|现在|直接|马上|立即|请(?!问)|帮我|麻烦)\s*|(?:first|now|directly|immediately|finally|next|then|please)\s+)+/i, '').replace(POLITENESS_PREFIX_RE, '');
        const sub = KNOWN_GIT_SUBCOMMAND_RE.test(item.replace(/^git /i, '').split(' ', 1)[0]);
        if (!seq && git && sub) list = true;
        if (verificationRequest(item) && /代码审查|代码评审|安全审查|(?:code|security) review\b/i.test(item.split(/ (?:on|for|of|against) /i, 1)[0])) groups[j].review = item;
        else if (sub || ITEM.test(item) || /^(?:run\b|execute\b|跑|运行|执行)/i.test(item) || (verificationRequest(item) && /测试|回归|\bfull[ -]/i.test(item))) drop[j] = 2;
      }
      let kept = 0;
      for (let j = 0; j < groups.length; j++) { if (!drop[j] || (drop[j] === 2 && !banned)) groups[kept++] = groups[j]; else if (kept && !/[,，]/.test(groups[j].sep)) groups[kept - 1].sep = groups[j].sep; }
      groups.length = kept;
    }
    const beforeFull = beforeGroups.join(' ').replace(POLITENESS_PREFIX_RE, '').trim();
    const explainLiteral = !isExplain || (!hasPayloadAfterColon && !seqBeforeColon)
      || /^(?:(?:[只仅]\s*)?解释|(?:(?:only|just)\s+)?explain)$/i.test(beforeFull)
      || beforeGroups.slice(1).some(t => BAN.test(t.replace(POLITENESS_PREFIX_RE, '')))
      || /(?:以下|下面|如下|the following|示例|引用|原文|样本|待翻译|日志原文|\b(?:example|quote|quoted|sample|verbatim)\b)/i.test(beforeFull);
    if (!mode && colonM && !seqBeforeColon && LITERAL.test(head) && explainLiteral) {
      mode = 'literal'; started = hasPayloadAfterColon; carryExplain = carryExplainSeq = false; continue;
    }
    if (intro) {
      const body = head.slice(intro[0].length), listColon = colonG === 0 || (colonG > 0 && !seqBeforeColon && !ITEM.test(body));
      if (listColon || COLLECTION.test(body)) { mode = 'list'; started = listColon ? hasPayloadAfterColon : (/\bgit\b/i.test(body) || row.some(t => t.quote)); }
      else if (ITEM.test(body)) mode = 'bare';
      carryExplain = carryExplainSeq = false;
    } else started = true;
    let prev = carryExplain ? ',' : '', message = false, explaining = carryExplain, explainSeq = carryExplainSeq, negative = false, banTarget = -1;
    carryExplain = carryExplainSeq = false;
    for (let j = 0; j < groups.length; j++) {
      const { words, sep } = groups[j];
      if (mode && words.length === 1 && ITEM.test(words[0].text) && /[,，]/.test(sep)) { prev = sep; continue; }
      let text = words.length === 1 ? words[0].text.trim() : words === firstWords ? firstText : prose(words);
      const correction = CORRECT.exec(text), cnCorrection = /^但(?:是)?\s*(?:而是(?!不)|改为|换成|转而)/.exec(text), comma = /[,，]/.test(prev), prior = out.at(-1);
      if (!comma) message = false;
      else if (!mode && j && prior?.words === groups[j - 1].words && isGitCommandHead(/^git\b/i.test(prior.text) ? prior.text : cleanRequest(prior.text), true) && (!groups[j - 1].tight || !bareMessage(prior.words) || prior.words.some(w => !w.quoted && w.raw === '--'))) banTarget = j - 1;
      // Dropped restrictions share the last command until the comma chain ends.
      if (comma && banTarget >= 0) {
        const ban = PATH_BAN.exec(text) || (j > banTarget + 1 && /^(?:or|nor) (?:push|merge|tag|commit)\b/i.exec(text));
        if (ban) {
          const tail = applyGitBan(groups, banTarget, text, ban, words);
          if (!tail) { prev = sep; continue; }
          trimFront(words, text.length - tail.length); text = prose(words);
        }
        const dropLen = cnCorrection ? cnCorrection[0].length : correction ? correction[0].length : 0;
        if (dropLen && text.slice(dropLen).trim()) { groups[banTarget].replace = true; if (cnCorrection) { trimFront(words, dropLen); text = prose(words); } }
      }
      banTarget = -1;
      if (mode) {
        const recover = !message && (correction || (j && (/^(?:请(?!勿|不要|别)|帮我|please )/i.test(text)
          || (mode === 'bare' && comma && text && !ITEM.test(text)))));
        if (recover && (!j || mode === 'bare' || !rows[i + 1]?.length)) mode = '';
        else { message = /[,，]/.test(sep) && (message || bareMessage(words)); prev = sep; continue; }
      }
      const rawText = text;
      const hadCommaAnd = comma && words[0] && !words[0].quoted && /^and$/i.test(words[0].raw) && Boolean(words[1]) && !/^then$/i.test(words[1].raw);
      const cnAnd = !hadCommaAnd && comma ? /^并(?:且)?\s*(?:(?:先|再|最后|继续|现在|直接|马上|立即)\s*)*(?=(?:请(?!问)|帮我|(?:执行|运行|跑|提交|推送|合入|合并|打标|打\s*tag|修复|排查|诊断|检查|整理|撰写|润色)(?!\s*(?:是什么|的含义))))/i.exec(text) : null;
      if (correction || (negative && /^是(?!什么|否|不是)/.test(text))) {
        trimFront(words, correction ? correction[0].length : 1); text = prose(words);
      } else if (hadCommaAnd) {
        trimFront(words, 4); text = prose(words);
      } else if (cnAnd) {
        trimFront(words, cnAnd[0].length); text = prose(words);
      }
      negative = /^(?:不是|并非)(?!不)/.test(text);
      const clean = text.replace(POLITENESS_PREFIX_RE, '');
      if (EXPLAIN_INTRO_RE.test(clean)) {
        const onlyIntro = /^(?:(?:只|仅)\s*|(?:only|just)\s+)/i.test(clean);
        explainSeq = onlyIntro || /^(?:(?:[只仅]\s*)?(?:解释|说明|描述|介绍)|(?:only |just )?(?:explain|describe))\s*(?:先|first\b)/i.test(clean);
        explaining = onlyIntro || (!/^(?:先|first )/i.test(clean) && (ACTION_MENTION.test(clean) || VERIFICATION_MENTION.test(clean)
          || /\bgit\b/i.test(clean) || explicitSkills(clean).length > 0 || words.some(w => w.quoted)));
      } else {
        if (explaining) {
          const explicitReq = /^(?:(?:然后|接着|再|并(?:且)?)\s*)?(?:请(?!问)|帮我)|^(?:(?:(?:and\s+)?then|and)\s+)?please\b/i.test(rawText);
          const seqTurn = /^(?:然后|接着|再|而是|但|不过|(?:(?:and\s+)?then|but|instead)\b)/i.test(text);
          const commaAndAction = hadCommaAnd && words.length >= 2 && !/^git\b/i.test(clean)
            && !isNegatedClause(clean) && startsIndependentClause(words, 0, '', false, null);
          if (explicitReq || ((seqTurn || commaAndAction || cnAnd || (hadCommaAnd && groups[j].review)) && !explainSeq)) explaining = false;
        }
        if (groups[j].review && !/[?？]/.test(sep)) { trimFront(words, text.length - groups[j].review.length); text = prose(words); }
        if (!explaining && words.length) out.push({ words, text, question: /[?？]/.test(sep), boundary: !!sep || i + 1 < rows.length, src: groups[j] });
      }
      if (/[。!！?？]/.test(sep)) explaining = explainSeq = false;
      prev = sep;
    }
    if (explaining && /[,，]$/.test(prev)) { carryExplain = true; carryExplainSeq = explainSeq; }
    if (mode === 'bare') mode = '';
  }
  return out;
}

function trimFront(words, count) {
  let i = 0;
  while (i < words.length && count > 0) {
    const s = words[i].text;
    if (s.length > count) { words[i] = word(s.slice(count)); break; }
    if (s) count -= s.length + 1;
    i++;
  }
  if (i) { words.splice(0, i); delete words._rejectEnd; delete words._roTail; }
}

const ASCII_REF_BODY = '\\+?[A-Za-z0-9](?:[A-Za-z0-9._,:/-]*[A-Za-z0-9])?';
const ASCII_REF_RE = new RegExp(`^${ASCII_REF_BODY}$`);
const ASCII_REF_BOUNDARY_RE = new RegExp(`^${ASCII_REF_BODY}(?:然后|而是|改为|换成|转而)`);
const REJECT_BOUNDARY_WORD_RE = /^(?:(?:then|and|but|instead|并且?|再)$|然后|接着|而是|改为|换成|转而)/i;

function isGitCommandHead(s, strict = false) {
  if (!GIT_LEADING_PREFIX.test(s)) return false;
  const parts = s.replace(GIT_LEADING_PREFIX, '').split(' ', 3), first = parts[1], second = parts[2] || '';
  if (!first) return false;
  if (GIT_GLOBAL_ARG_OPT.test(first) || GIT_GLOBAL_FLAG_OPT.test(first)) return true;
  if (!(strict ? KNOWN_GIT_SUBCOMMAND_RE : GIT_SUBCOMMAND_RE).test(first)) return false;
  return !(strict && /^(?:is|are|was|were|should|must|will|can|could|would|may|might)$/i.test(second));
}

function getRejectEnd(words, spec) {
  if (!spec) return null;
  const cache = words._rejectEnd || (words._rejectEnd = new Map());
  let end = cache.get(spec);
  if (end) return end;
  end = new Int32Array(words.length + 1); end[words.length] = words.length;
  for (let j = words.length - 1; j >= 0; j--) end[j] = spec.reject.test(words[j].value.replace(/\.$/, '')) ? end[j + 1] : j;
  cache.set(spec, end); return end;
}

function isRejectBoundAt(words, tailIdx, spec) {
  if (!spec || tailIdx >= words.length) return false;
  const stop = getRejectEnd(words, spec)[tailIdx];
  return stop > tailIdx && (stop === words.length || (!words[stop].quoted && REJECT_BOUNDARY_WORD_RE.test(words[stop].raw)));
}

function getReadOnlySpecTail(words, spec) {
  if (!spec) return null;
  const cache = words._roTail || (words._roTail = new Map());
  let st = cache.get(spec);
  if (st) return st;
  st = new Uint8Array(words.length + 1); st[words.length] = 1;
  let paths = 1;
  for (let j = words.length - 1; j >= 0; j--) {
    const w = words[j], v = w.value.replace(/\.$/, ''), nxt = st[j + 1];
    if (!w.quoted && REJECT_BOUNDARY_WORD_RE.test(w.raw)) { st[j] = paths = 1; continue; }
    if (v === '--') st[j] = paths;
    else if (spec.reject.test(v)) st[j] = nxt ? 2 : 0;
    else if (spec.argOpt.test(v) || spec.optValueFlag?.test(v)) {
      st[j] = j + 1 < words.length && words[j + 1].value.length <= 128 ? st[j + 2] : (spec.optValueFlag?.test(v) ? nxt : 0);
    } else if (spec.allow.test(v)) st[j] = nxt;
    else if (/^\.\.?$/.test(w.value) || (v.length <= 96 && GIT_REF.test(v))) st[j] = nxt >= 2 ? 3 : nxt;
    if (!validPathspec(w.value)) paths = 0;
  }
  cache.set(spec, st); return st;
}
function validPathspec(value) { return value.length > 0 && !/[\0\r\n]/.test(value); }
function isReadOnlySpecTailAt(words, tailIdx, spec) {
  if (!spec || tailIdx >= words.length) return false;
  const v0 = words[tailIdx].value.replace(/\.$/, '');
  return (spec.reject.test(v0) || spec.allow.test(v0) || spec.argOpt.test(v0) || Boolean(spec.optValueFlag?.test(v0)))
    && getReadOnlySpecTail(words, spec)[tailIdx] === 2;
}

// Inspect only a bounded action head. Option values never reach this function.
function startsIndependentClause(words, i, attached, strong = false, spec = null, compact = false) {
  if (!attached && (!words[i] || (!words[i].quoted && /^(?:and|or|then)$/i.test(words[i].raw)))) return false;
  if (!attached && !words[i].quoted && /^git$/i.test(words[i].raw) && words[i + 1] && !words[i + 1].quoted
    && GIT_SUBCOMMAND_RE.test(words[i + 1].raw)) return true;
  const rawHead = (attached + ' ' + prose(words.slice(i, i + 8))).trim();
  const head = cleanRequest(rawHead);
  if (!head || head.startsWith('-')) return false;
  if (isGitCommandHead(head)) return true;
  const headToken = attached || (words[i] && !words[i].quoted ? words[i].value : '');
  const tailIdx = attached ? i : i + 1;
  if (spec && headToken && GIT_REF.test(headToken) && (compact || attached ? isReadOnlySpecTailAt(words, tailIdx, spec) : isRejectBoundAt(words, tailIdx, spec))) return false;
  if (explicitSkills(rawHead).length || isNegatedClause(head) || EXPLAIN_INTRO_RE.test(head)) return true;
  const firstWord = head.split(' ', 1)[0];
  if (/[/:]\S/.test(firstWord) || (/-/.test(firstWord)
    && !/^(?:de-identify|hand-off|stress-test|check-updates|dw-|development-workflow)/i.test(firstWord))) return false;
  const norm = normalizeVerificationClause(head), matched = matchClause(norm);
  if (verificationRequest(norm) || (matched && (matched !== 'repair' || hasExplicitRepairIntent(norm)))
    || ROUTES[0].pattern.test(rawHead)) return true;
  const firstAction = cleanRequest(head.split(ORDERED, 1)[0].split(/ and /i, 1)[0]);
  if (firstAction && firstAction !== head) {
    const firstNorm = normalizeVerificationClause(firstAction), firstId = matchClause(firstNorm);
    if (verificationRequest(firstNorm) || (firstId && (firstId !== 'repair' || hasExplicitRepairIntent(firstNorm)))) return true;
  }
  return ((strong || /^[a-z]+ (?:-+[a-z0-9-]+ )?[a-z0-9./]/i.test(head))
    && /^(?:fix|debug|repair|diagnose|troubleshoot|notify|check|open|verify|inspect|update|read|show|print|send|post|create|close|delete|clean|run|test|build|deploy|start|stop|wait)\b/i.test(head))
    || (strong && /^(?:先|再)?(?:跑|运行|执行|做|查看|检查|通知|打开|清理|删除|写入|输出|打印|汇报|提交|推送|热修|修复|解释|整理|合并|合入)/.test(head));
}

function gitBoundary(words, i, inspect, spec) {
  const w = words[i];
  if (w.quoted) {
    // Only an unquoted suffix may split a quoted push refspec.
    if (spec !== GIT_MUTATING_SPEC.push) return null;
    const join = /(?:^| )(然后|而是|改为|换成|转而)/.exec(w.text);
    if (!join) return null;
    const suffix = w.text.slice(join.index).trimStart();
    if (!w.raw.endsWith(suffix)) return null;
    const left = w.value.slice(0, -suffix.length), tail = suffix.slice(join[1].length);
    if (!GIT_REF.test(left) || !startsIndependentClause(words, i + 1, tail, true, spec)) return null;
    return { next: i + 1, left, rawLeft: w.raw.slice(0, -suffix.length), tail };
  }
  let next = i + 1, left = '', tail = '', strong = false;
  if (/^and$/i.test(w.raw)) {
    if (/^then$/i.test(words[next]?.text)) { next++; strong = true; }
  } else if (/^(?:then|然后|而是|改为|换成|转而|并且?|再)$/i.test(w.raw)) {
    strong = /^(?:然后|而是|改为|换成|转而)$/.test(w.raw);
  } else {
    const m = /然后|而是|改为|换成|转而|并且?|再/.exec(w.raw);
    if (!m) return null;
    left = w.raw.slice(0, m.index); tail = w.raw.slice(m.index + m[0].length);
    strong = /^(?:然后|而是|改为|换成|转而)$/.test(m[0]);
    const ref = ASCII_REF_RE.test(spec === GIT_MUTATING_SPEC.push && left[0] === ':' ? left.slice(1) : left);
    if (m.index && !inspect && !(strong && ref)) return null;
    if (left && !ref && /[/.:@_-]/.test(left)) return null;
    if (!tail && next >= words.length) return null;
  }
  return startsIndependentClause(words, next, tail, strong, spec) ? { next, left, tail } : null;
}

function normalizePushRef(remote, ref) {
  const dest = ref.replace(/^(?:[^:]*:|\+)/, ''), name = dest.replace(/^refs\/heads\//, '');
  const bit = dest.startsWith('refs/tags/') ? GIT_BIT.pushTags : GIT_BIT.pushBranch;
  return { name, bit, key: remote ? remote + ':' + name : name };
}

// The option parser consumes values. Both whole and attached refspecs
// reach this classifier, which tracks destinations independently of slots.
function pushTarget(state, v, more) {
  if (state.tagName) { state.tagName = false; v = 'refs/tags/' + v; }
  else if (v === '--tags' || v === '--all' || v === '--mirror') {
    state.all |= v === '--tags' ? GIT_BIT.pushTags : v === '--all' ? GIT_BIT.pushBranch : PUSH_REFS;
    if (!state.src) state.bits |= state.all;
    return;
  } else if (v === '--repo' || v.startsWith('--repo=')) {
    state.repo = (v.slice(7) || more || '').replace(/^["']|["']$/g, '');
    return;
  } else if (v.startsWith('-')) return;
  else if (!state.repo) { state.repo = v; return; }
  else if (v === 'tag' && more) { state.tagName = true; return; }
  const { name, bit, key } = normalizePushRef(state.repo.length <= 128 ? state.repo : '', v);
  const src = state.src, filter = src?.allowed;
  state.names?.push(key);
  const banned = src?.branches && (src.branches.get(name) >= src.index || src.branches.get(key) >= src.index);
  state.bits |= banned || (filter && !((filter.wild | filter.wildByRepo.get(state.repo)) & bit) && !filter.names.has(key)) ? 0 : bit;
}

function gitCommand(words, at, prefix, out, src, exception) {
  let i = at + 1, globals = 0, invalid = false, rejected = false;
  while (i < words.length && words[i].value.startsWith('-')) {
    const opt = words[i++].value;
    if (GIT_GLOBAL_ARG_OPT.test(opt)) { const v = words[i++]?.value; if (!v || v.length > 128) invalid = true; }
    else if (!GIT_GLOBAL_FLAG_OPT.test(opt)) invalid = true;
    if (++globals > 8) invalid = true;
  }
  const cmd = (words[i++]?.value || '').toLowerCase().replace(/\.$/, ''), spec = GIT_MUTATING_SPEC[cmd];
  const mask = src?.cancelMask | src?.sweepMask;
  const classify = (mask & PUSH_REFS) || src?.branches || src?.allowed;
  const targets = cmd === 'push' && (exception || (classify && { src }));
  let refs = 0, slots = 0, zero = false, failure = false, cut, paths = false;
  for (; i < words.length; i++) {
    const arg = words[i];
    // Only connectors can split an argv element. Ordinary flags and paths
    // still go through the same validation and destination accounting below.
    if (!exception && (arg.quoted || /^(?:and|then|but|instead)$|然后|接着|而是|改为|换成|转而|并|再/i.test(arg.raw))
      && (paths || rejected || !spec?.requireRef || refs > 0 || ASCII_REF_BOUNDARY_RE.test(arg.raw))) {
      if ((paths || (cmd !== 'grep' || refs) && !/^(?:-e|--grep|--regexp|-G|-S)$/.test(words[i - 1].value)) && !arg.quoted && ((/^but$/i.test(arg.raw) && /^instead$/i.test(words[i + 1]?.text) && !/^of$/i.test(words[i + 2]?.text) && startsIndependentClause(words, i + 2, '', true)) || (/^instead$/i.test(arg.raw) && !/^of$/i.test(words[i + 1]?.text) && startsIndependentClause(words, i + 1, '', true)))) { rejected = true; cut = { next: /^but$/i.test(arg.raw) ? i + 2 : i + 1 }; break; }
      if (paths && !arg.quoted && ((/^(?:and|并且?)$/i.test(arg.raw) && PATH_BAN.test(prose(words.slice(i + 1, i + 5)).replace(POLITENESS_PREFIX_RE, '')))
        || (/^并且?(?=\S)/.test(arg.raw) && PATH_BAN.test(arg.raw.replace(/^并且?/, '').replace(POLITENESS_PREFIX_RE, ''))))) invalid = true;
      const split = paths && !arg.quoted && /然后|接着|(?:但(?:是)?)?(?:而是|改为|换成|转而)/.exec(arg.raw);
      if (split) {
        const tail = arg.raw.slice(split.index + split[0].length);
        if (startsIndependentClause(words, i + 1, tail, true)) {
          if (!/^(?:然后|接着)$/.test(split[0])) rejected = true;
          cut = { next: i + 1, left: arg.raw.slice(0, split.index), tail }; break;
        }
      }
      const boundary = gitBoundary(words, i, !spec, paths ? null : spec);
      if (boundary) { cut = boundary; break; }
    }
    if (spec && !paths && !arg.quoted && arg.value === '--') { paths = true; failure = false; continue; }
    const v = i + 1 === words.length ? arg.value.replace(/\.$/, '') : arg.value;
    if (targets) pushTarget(targets, v, words[i + 1]?.value);
    const min = cmd === 'commit' || zero ? 0 : cmd === 'push' ? 2 : 1;
    const prevArg = i > at + 1 ? words[i - 1]?.value : '', nextArg = words[i + 1]?.text || '';
    const search = !spec && (/^(?:--|-e|--grep|--regexp|--author|--committer|-S|-G|--list)$/.test(prevArg) || (cmd === 'branch' && prevArg === '-l') || (/^(?:grep|log|diff|show)$/.test(cmd) && nextArg === '--') || (cmd === 'grep' && !refs && !hasExplicitRepairIntent(nextArg)));
    failure ||= !arg.quoted && !search && (GIT_FAILURE_PROSE_TOKEN.test(v) || (GIT_BARE_FAILURE_WORD.test(v)
      && (!spec || (!rejected && (!slots || refs >= min)) || (paths && refs && hasExplicitRepairIntent(nextArg)))));
    if (paths) {
      if (!arg.quoted && ((/^(?:but|instead)$/i.test(arg.raw) && i + 1 < words.length)
        || /(?:^|[(（—–]|^-)(?:(?:但(?:是)?|不过|并且?)(?:不要|别|先别|勿|请勿|暂不|不|改为|换成)|请?(?:不要|先不要|别|请勿|切勿|勿|禁止|严禁)(?:执行|运行|提交|推送|合入|合并|打标))/.test(arg.raw)
        || (/^[(（—–-]?(?:并且?)?(?:do|don't|dont|never|请|勿|不要|别|禁止|严禁|切勿)/i.test(arg.raw) && PATH_BAN.test(prose(words.slice(i, i + 3)))))) invalid = true;
      else if (validPathspec(arg.value) && (cmd === 'commit' || !/^\.\.?$/.test(arg.value))) refs++; else invalid = true;
      continue;
    }
    if (!spec) { if (cmd === 'grep') { if (/^(?:-[ABCmO]|--(?:max-depth|threads|after-context|before-context|context))$/.test(v)) i++; else if (/^(?:-[ef]|--file)$/.test(v)) { refs++; i++; } else if (!v.startsWith('-') || /^-e.|^--regexp=/.test(v)) refs++; } continue; }
    if (!arg.quoted && spec.reject.test(v)) { rejected = true; continue; }
    if (++slots > 4 || v.length > 128) invalid = true;
    if (spec.argOpt.test(v) || spec.optValueFlag?.test(v)) {
      if (i + 1 === words.length && spec.optValueFlag?.test(v)) continue;
      const value = words[++i]?.value;
      if (!value || value.length > 128) invalid = true;
      failure = false;
    } else if (spec.allow.test(v)) {
      if (cmd === 'merge' && (v === '--abort' || v === '--continue')) zero = true;
    } else if ((cmd === 'commit' && /^\.\.?$/.test(arg.value)) || (v.length <= 96 && GIT_REF.test(v))) refs++;
    else invalid = true;
  }
  if (exception) {
    if (spec && !invalid && !rejected) exception.cmd = cmd;
    return i;
  }
  if (cut?.left) {
    if (targets) pushTarget(targets, cut.left, false);
    if (spec) {
      if (paths ? !validPathspec(cut.left) : (++slots > 4 || cut.left.length > 96 || !GIT_REF.test(cut.left))) invalid = true;
      else refs++;
    }
  }
  const mutating = !!spec && !invalid && !rejected && (!spec.requireRef || refs > 0);
  const replaced = src?.replace && (!cut || src.cancel === '*');
  // A wildcard may precede its remote. Apply the live mask once both are known.
  if (targets?.all) {
    const filter = src.allowed;
    targets.bits |= filter?.wildByRepo.size ? targets.all & (filter.wild | filter.wildByRepo.get(targets.repo)) : targets.all;
  }
  // Keep mixed pushes active until every destination is covered.
  const destinations = targets?.bits ?? GIT_BIT.pushBranch;
  const canceled = src?.cancel === '*' || (mask & GIT_BIT[cmd]) || (targets && !(destinations & ~mask)) || (!cut && src?.cancel === 'ban');
  if (!replaced && (failure || !canceled)) {
    let text = prefix + words[at].raw;
    for (let j = at + 1; j < i && j < words.length; j++) text += ' ' + words[j].raw;
    if (cut?.left) text += ' ' + (cut.rawLeft || cut.left);
    out.push({ text, git: true, id: failure ? 'repair' : mutating ? 'wrapup' : null });
  }
  if (cut?.tail) {
    const idx = --cut.next; words[idx] = word(cut.tail);
    if (words._rejectEnd) for (const arr of words._rejectEnd.values()) arr[idx] = idx;
    if (words._roTail) for (const [sp, st] of words._roTail) st[idx] = sp.reject.test(cut.tail) && st[idx + 1] ? 2 : 0;
  }
  return cut ? cut.next : words.length;
}

const EXPLICIT = SKILL_IDS.map(name => new RegExp(
  '(?:\\$|\\bdevelopment-workflow:)' + name + '(?![\\w-])|^(?:(?:请)?(?:使用|调用)\\s*|use\\s+)?' + name + '(?=$|\\s)', 'im'));
function explicitSkills(text) {
  if (!/dw-|check-updates|development-workflow/i.test(text)) return [];
  return SKILL_IDS.filter((_, i) => EXPLICIT[i].test(text));
}

const BY_ID = new Map(ROUTES.map(r => [r.id, r]));
function writingRequest(text) {
  if (/^(?:(?:how|why|where|when)\b|should\s+(?:i|we)\b|(?:请问\s*)?(?:如何|怎么|为何|为什么))/i.test(text)
    || hasExplicitRepairIntent(text)) return false;
  const cm = /：|(?<![\w./+-]):|:(?= |$)/.exec(text), head = cm ? text.slice(0, cm.index) : text;
  const explicitWriting = WRITING_ANCHORED_RE.test(text)
    || /^(?:(?:请|帮我|麻烦|先|再|继续|现在)\s*)*(?:润色|改写|改进表述|简化说明)(?:一下)?(?:这|那|该|此|一[份篇段]|我的|我们的|文中的?)/.test(head)
    || /\b(?:rewrite|polish|de-identify|sanitize)\s+(?:this|the|these|my|our)\s+(?:text|explanation|summary|report|draft|release\s+notes?)\b/i.test(head);
  if (!explicitWriting && FAILURE_SYMPTOM_RE.test(head)) return false;
  return BY_ID.get('writing').pattern.test(text);
}
function matchClause(text) {
  return ROUTES.find(r => r.id === 'verification' ? verificationRequest(text)
    : r.id === 'writing' ? writingRequest(text)
    : r.id !== 'interaction' && r.pattern.test(text))?.id;
}

const ORDERED = /(?:并且|并|后再|(?<!然)后|再)(?=提交|合入|合并|推送|打标|打 ?tag|收尾|顺手|热修|修复|排查|诊断|定位|调试|跑|运行|刷新|重装|整理|写|执行|做)| and (?=commit\b|merge\b|tag\b|push\b|hotfix\b|fix\b|debug\b|repair\b|diagnose\b|troubleshoot\b|run\b|wrap up\b|finalize\b|prepare\b|benchmark\b)/i;
const STRONG = /(?:\.| and) (?=(?:please )?(?:do not|don't|dont)\b)|\b(?:and )?then\b|然后|(?<!不)而是(?!不)|\bbut\b|(?<![不非])但是?(?![愿凡])|(?<![通看忙打信说再好只熬躲瞒喘改绕逃比争斗])不过(?![来去])/i;

function action(text) {
  if (!text || isNegatedClause(text)) return null;
  if (!hasExplicitRepairIntent(text) && (EXPLAIN_INTRO_RE.test(text)
    || /^(?:请问 *)?(?:什么 *是|什么叫|能(?:够)? *解释)|(?:是什么|是什么意思|的含义|定义|什么区别|means what|meaning|definition) *$/i.test(text))) return null;
  if (/^(?:我|我们)?(?:已经|已)修复了|(?:已(?:经)?(?:确定|写好)|重构完成)了?$|^准备提交前$/.test(text)) return null;
  return { text, id: matchClause(text) };
}

function natural(sentence, out) {
  const start = cleanRequest(sentence);
  if (!start || EXPLAIN_INTRO_RE.test(start)) return;
  if (isNegatedClause(start) && !/而是|但|\bbut\b|不过/i.test(start)
    && ((!VERIFICATION_MENTION.test(start) && !CN_NEGATION_RE.exec(start)?.index) || /然后|\bthen\b/i.test(start))) return;
  for (const piece of start.split(STRONG)) {
    let text = cleanRequest(piece.split(ALTERNATIVE_SPLIT_RE, 1)[0]);
    if (!text) continue;
    text = normalizeVerificationClause(text);
    const neg = CN_NEGATION_RE.exec(text);
    if (neg?.index) {
      const left = text.slice(0, neg.index).trim().replace(/(?:并且|(?<!合)并)$/, '');
      const rest = text.slice(neg.index);
      if (!TRAIL.test(left) && !/(?:先|暂时)?(?:不要|不|别|暂不)(?:做|写|管|动|考虑)?了?$/.test(rest)
        && (WRAPUP_REQUEST.test(left) || HOTFIX_REQUEST.test(left) || BENCHMARK_REQUEST.test(left)
          || verificationRequest(left) || (LEADING_REQUEST_VERB_RE.test(left) && !TOPIC_NOUN_PHRASE_RE.test(left)
          && !BARE_DETERMINER_OBJECT_RE.test(left.replace(LEADING_REQUEST_VERB_RE, '').trim())))) text = left;
    }
    text = stripNegatedPrenominalModifier(text);
    if (text.length <= VERIFICATION_LIMIT && !CONDITIONAL_PREFIX_RE.test(text) && !isNegatedClause(text)) {
      const base = text.replace(/^(?:按(?:照)?[^$]*?规范|检查[^$]+?后)(?=先?(?:跑|运行))/, '');
      const parts = base.split(ORDERED);
      if (parts.length <= 5 && (parts.length > 1 || base !== text)) {
        const items = parts.map(p => action(normalizeVerificationClause(cleanRequest(p))));
        if (items.every(a => a && (a.id || explicitSkills(a.text).length))) { out.push(...items); continue; }
      }
    }
    const item = action(text);
    if (item) out.push(item);
  }
}

const SUITE = new RegExp('^(?:跑|运行|执行|做|run )?' + FULL_TEST_TERM + '$', 'i');
const BEFORE_GIT = /(?:然后|而是|改为|换成|转而|并且?|后再?|再|(?:^| )(?:and then|then|and)) *(?=(?:请|帮我|先|再|现在|最后|直接|执行|运行|跑|(?:please|run|execute)\b| ){0,12}$)/i;
function parseGroup({ words, text, question, boundary, src }, out) {
  if (question && (VERIFICATION_MENTION.test(text) || ACTION_MENTION.test(text))
    && (/吗$/.test(text) || !POLITENESS_PREFIX_RE.test(text))) return;
  let start = 0;
  if (words.length && !words[0].quoted && /^git$/i.test(words[0].raw)) {
    start = gitCommand(words, 0, '', out, src);
  } else {
    const clean = cleanRequest(text);
    if (clean.length <= VERIFICATION_LIMIT && SUITE.test(clean)) { out.push({ text: clean, id: 'verification' }); return; }
    const cond = CONDITIONAL_PREFIX_RE.exec(clean);
    if (cond) {
      const tail = clean.slice(cond[0].length);
      if (cond[0].startsWith('只要') && /就(?:行|可以)了?$/.test(tail)) return natural(tail.replace(/就(?:行|可以)了?$/, ''), out);
      CONSEQUENT_SPLIT_RE.lastIndex = 0;
      const then = CONSEQUENT_SPLIT_RE.exec(tail);
      if (then) trimFront(words, text.length - tail.length + then.index + then[0].length);
      else if (boundary || isNegatedClause(tail)) return;
    }
  }
  for (let i = start; i < words.length; i++) {
    if (words[i].quoted || !/^git$/i.test(words[i].raw)) continue;
    if (i === start) { start = gitCommand(words, i, '', out, src); i = start - 1; continue; }
    const from = Math.max(start, i - 8), before = prose(words.slice(from, i)), split = BEFORE_GIT.exec(before);
    if (!split && from > start) continue;
    const lead = split ? before.slice(split.index + split[0].length) : before;
    const header = cleanRequest((lead ? lead + ' ' : '') + 'git');
    if (!GIT_LEADING_PREFIX.test(header)) continue;
    if (split) {
      const left = (prose(words.slice(start, from)) + ' ' + before.slice(0, split.index)).trim();
      if (isNegatedClause(left) && !/而是|改为|换成|转而/.test(split[0])) return;
      natural(left, out);
    }
    start = gitCommand(words, i, header.slice(0, -3), out, src); i = start - 1;
  }
  if (start < words.length) natural(prose(words.slice(start)), out);
}

// In a plain Git list, a collective ban affects exactly the commands to its left.
// Reuse a parsed clause only while that mask is unchanged. Local restrictions,
// mixed prose and command tails need the full forward grouping rules.
function gitListActions(line) {
  if (!/^git\s/i.test(line)) return;
  const parts = line.split(/[,，]/), cache = new Map(), actions = [];
  let sweepMask = 0;
  for (let i = parts.length - 1; i >= 0; i--) {
    const raw = parts[i].trim();
    let action = cache.get(raw);
    if (action === undefined) {
      const words = raw.split(/\s+/).map(word), text = prose(words);
      if (/^git /i.test(text) && isGitCommandHead(text, true)) {
        const out = [];
        if (gitCommand(words, 0, '', out, { sweepMask }) !== words.length) return;
        action = out[0] || null;
      } else {
        const ban = PATH_BAN.exec(text), target = { sep: ',' };
        if (!ban || applyGitBan([target], 0, text, ban, words) || !target.sweepMask
          || Object.keys(target).some(key => key !== 'sep' && key !== 'sweepMask')) return;
        if (target.sweepMask & ~sweepMask) cache.clear();
        sweepMask |= target.sweepMask;
        action = null;
      }
      cache.set(raw, action);
    }
    if (action) actions.push(action);
  }
  return actions.reverse();
}

function analyze(prompt, bounded) {
  if (typeof prompt !== 'string' || !prompt || (bounded && prompt.length > RAW_PROMPT_LIMIT)) return { actions: [] };
  const { rows, hasSummary, length } = lexDocument(prompt), actions = [];
  if (bounded && length > PROMPT_LIMIT) return { actions, hasSummary };
  if (rows[0]?.[0]?.kind === 'commaList') {
    const list = gitListActions(prompt);
    if (list) return { actions: list, hasSummary };
  }
  const groups = selectGroups(rows);
  for (const group of groups) parseGroup(group, actions);
  if (actions.length === 1 && groups.length === 1 && !actions[0].git && !actions[0].id && ROUTES[0].pattern.test(groups[0].text)) actions[0].id = 'interaction';
  return { actions, hasSummary };
}

function actionableText(prompt) { return analyze(prompt, false).actions.map(a => a.text).join('\n'); }

const SECONDARY_ACTIONS = [
  ['repair', a => a.id === 'repair' && !a.git && hasExplicitRepairIntent(a.text), 'Hotfixes need diagnosis, sibling checks, tests and review.'],
  ['optimization', a => a.id === 'optimization' && !a.git && BENCHMARK_REQUEST.test(a.text), 'Long benchmarks need prechecks, locked inputs and CLEAR.'],
  ['wrapup', a => a.id === 'wrapup', 'Before delivery check authorization, CLEAR, full tests and cleanup.'],
  ['verification', a => a.id === 'verification', 'Run the full test suite with real execution and disclose skips.'],
];

function parseRequest(prompt) {
  const { actions, hasSummary = false } = analyze(prompt, true);
  const requested = explicitSkills(actions.filter(a => !a.git).map(a => a.text).join('\n'));
  let route = requested.length ? { id: 'explicit', skills: requested,
    context: 'Use the explicitly requested skill' + (requested.length > 1 ? 's' : '') + ': '
      + requested.map(name => '\x60development-workflow:' + name + '\x60').join(', ') + ". Preserve the user's requested scope." } : null;
  const reminders = new Set();
  for (const a of actions) {
    if (!route) route = BY_ID.get(a.id) || null;
    else if (a.id && a.id !== route.id) for (const [id, matches, message] of SECONDARY_ACTIONS) {
      if (id !== route.id && matches(a)) reminders.add(message);
    }
  }
  if (reminders.size) route = { ...route, context: [route.context, ...reminders].join(' ') };
  return { route, hasSummary };
}

function routePrompt(prompt) { return parseRequest(prompt).route; }

function formatRouteContext(context, host = 'claude') {
  if (host !== 'antigravity') return context;
  return context.replace(/`development-workflow:([a-z0-9-]+)`/g, '`$1`').replace(/\bdevelopment-workflow:([a-z0-9-]+)\b/g, '$1')
    + ' Load the matching SKILL.md from <skills>.';
}

function invocationNumber(payload) {
  const raw = payload?.invocationNum, value = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function handleHookInput(raw, env = process.env, argv = process.argv) {
  const payload = parseHookInput(raw), host = detectHookHost(payload, env, argv), invocation = invocationNumber(payload);
  if (host === 'antigravity' && invocation !== null && invocation > 0) return '{}\n';
  const { route, hasSummary } = parseRequest(promptFrom(payload));
  if (payload?.source === 'compact' || hasSummary === true) {
    require('./delivery-gate').markCompactionReset(payload, env);
  }
  let lazySession = null;
  if (host === 'antigravity' && payload?.artifactDirectoryPath && payload?.conversationId) {
    const { maybeBuildLazySessionContext, resolveSessionMarkerPath, buildCompactReanchorContext, buildSummaryReanchorContext } = require('./session-start.js');
    lazySession = maybeBuildLazySessionContext(payload, env);
    if (lazySession === null && (payload.source === 'compact' || hasSummary)) {
      const marker = resolveSessionMarkerPath(payload, resolveHome(env));
      try {
        if (marker && fs.existsSync(marker.markerFile)) lazySession = payload.source === 'compact' ? buildCompactReanchorContext() : buildSummaryReanchorContext();
      } catch { /* fail-open */ }
    }
  }
  const routeContext = route ? `<dw-route id="${route.id}">\n${formatRouteContext(route.context, host)}\n</dw-route>` : null;
  const messages = [lazySession, routeContext].filter(Boolean);
  if (!messages.length) return host === 'antigravity' ? '{}\n' : '';
  return serializeHook('UserPromptSubmit', messages.length === 1 ? messages[0] : messages, null, { host });
}

if (require.main === module) process.stdout.write(handleHookInput(readStdinSafe()));

module.exports = { ROUTES, SKILL_IDS, SKILL_REGISTRY, actionableText, explicitSkills, isNegatedClause, formatRouteContext, handleHookInput, readPrompt, routePrompt };
