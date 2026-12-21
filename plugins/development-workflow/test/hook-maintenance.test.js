#!/usr/bin/env node
'use strict';

const assert = require('assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const router = require('../hooks/skill-router.js');
const rules = require('../hooks/session-rules.js');
const migration = require('../hooks/rules-migrate.js');
const inventory = require('../hooks/tool-inventory.js');
const roots = [];
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
function temp() { const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-maintenance-')); roots.push(root); return root; }
function write(file, content) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); }
function link(target, destination) { fs.symlinkSync(target, destination, process.platform === 'win32' ? 'junction' : 'dir'); }
function route(prompt) { const selected = router.routePrompt(prompt); return selected && selected.id; }

const routingRegressions = [
  ...[
    '```eval``` is forbidden.\n请做3C验证',
    'If the bug is fixed,\nrun acceptance checks', '如果发现 bug，\n请做3C验证', '如果发现 bug\n请做3C验证',
    'Please do a code review and do not fix the bug', 'Please perform a code review. Do not fix the bug.',
    'Please perform a code review. Then fix the bug.', '请对本次修复做代码审查（只读，不改文件）',
    '请做3C验证，不要提交，但请先修复 bug', 'Please do a code review?', '请对还没有重构的模块执行最终验证',
    '如果交接文档准备好了，请做代码审查', 'If a handoff is ready, perform a code review',
    'If the implementation plan is ready then perform a code review', '如果发现 bug，请做3C验证',
    '只要做一次代码审查就行', '只要做一次代码审查就可以', '先做3C验证，再写交接文档',
    '先做3C验证再写交接文档', 'Run acceptance checks and then fix the bug',
    '请对不要提交的改动做3C验证', '请对不改代码的PR做3C验证', '请做3C验证并且不要改代码',
    '请对本次修复进行代码审查（只读）', '请对这个 bug 修复做代码审查并给出建议',
    'Please perform a code review without fixing the bug.', '请做一次代码审查并给出建议',
    'Please do a code review and report findings', '请帮我做一次完整的回归验证',
    '帮我看看这个PR的代码审查', '帮我做一下登录模块的代码审查', '请做当前分支的最终验证',
    'Run a quick code review', 'We need a code review', 'Run final verification now',
    'Run final verification before release', '请进行代码审查并列出风险',
    '请对这个 bug 修复做代码审查（只读）并列出风险', '请做3C验证并给出建议（只读）',
    'Please perform a code review and report findings without modifying files.',
    'Run acceptance checks without modifying files', '请做3C验证并请勿删除文件',
    '我已经修复了这个 bug，请做回归验证', '实现方案已经确定了，请做代码审查',
    '交接文档已经写好了，请做最终验证', '准备提交前，请做一次最终验证', '代码重构完成了，请做回归验证',
    '以下仅为示例：\n先写交接文档\n修复 bug\n\n请做最终验证',
  ].map(prompt => [prompt, 'verification']),
  ...[
    ...['\r', '\n', '\r\n', '\u2028', '\u2029'].map(eol => 'Example:' + eol + 'Use $dw-verification'),
    'Do not execute the following example:\n\nUse $dw-verification', '请翻译以下内容：\n\n$dw-verification',
    'Example:\n\nRun acceptance checks', 'Example:\n \n\t\nUse $dw-verification\nRun acceptance checks',
    'code review?', '请对这个模块还没有执行最终验证', '请对还没有重构的模块不要执行最终验证',
    'If the bug is fixed,\ndo not run acceptance checks', '如果发现 bug\n请不要做3C验证',
    '请解释以下内容：\n$dw-verification', 'Explain the following:\nRun acceptance checks',
    'If the bug is fixed, do not run acceptance checks', 'Cancel the evidence audit for the handoff.',
    'Skip acceptance checks on the fix.', '请取消对这次修复的验收检查',
    ...['针对', '对', '为', '给'].flatMap(prefix => ['别', '不用', '请勿', '不要', '禁止'].map(negation =>
      '请' + prefix + ' hooks/skill-router.js:90 ' + negation + '做3C验证')),
    '请对本次修复不需要做额外的验证功能等价', '请对这项修复无需做额外的验证功能等价',
    '请对 hooks/skill-router.js:90 不要做3C验证', '对这个接口不用做额外的验证功能等价',
    '验证功能等价性暂不考虑', '我们需要做3C验证？', 'Run acceptance checks?',
    'Run acceptance checks on the fix?', '请对' + '长'.repeat(40) + '禁止做3C验证',
    ...['禁止', '免', '还没', '暂停'].map(word => '请对这个模块' + word + '做验收检查'),
  ].map(prompt => [prompt, null]),
  ['Example:\nRun acceptance checks\n\nPlease fix the bug', 'repair'],
  ['Example:\n\nRun acceptance checks\n\nPlease fix the bug', 'repair'],
  ['Example:\n\n~~~md\nUse $dw-verification\n~~~\nPlease fix the bug', 'repair'],
  ['只要修复这个 bug 就行', 'repair'], ['先按计划实现该功能，然后做3C验证', 'implementation'],
  ['请先写交接文档，然后做3C验证', 'handoff'],
];

test('route only the requested action across examples, conditions, qualifiers and status reports', () => {
  const mismatches = [];
  for (const [prompt, expected] of routingRegressions) {
    const actual = route(prompt);
    if (actual !== expected) mismatches.push({ prompt, expected, actual });
  }
  assert.deepStrictEqual(mismatches, []);
});

test('literal paragraphs end at a blank line and preserve later explicit requests', () => {
  for (const gap of ['\n', '\n\n']) {
    const selected = router.routePrompt('下面引用报错日志：' + gap + 'TypeError: boom\n\n请使用 $dw-debugging');
    assert.strictEqual(selected && selected.id, 'explicit');
    assert.deepStrictEqual(selected.skills, ['dw-debugging']);
  }
  const result = router.routePrompt('下面引用报错日志：\nTypeError: boom\n$dw-verification\n\n请使用 $dw-debugging 排查根因');
  assert.deepStrictEqual(result && result.skills, ['dw-debugging']);
  assert.strictEqual(route('下面引用报错日志：\nTypeError: boom\n\n请使用 $dw-debugging 排查根因'), 'explicit');
});

test('verification target boundary uses the last action offset independently of total length', () => {
  for (const last of [96, 97]) {
    const prompt = '对' + '项'.repeat(last - 1) + '做3C验证';
    assert.strictEqual(prompt.lastIndexOf('做'), last);
    assert(prompt.length <= 256);
    assert.strictEqual(route(prompt), last === 96 ? 'verification' : null);
  }
});

test('route matching stays bounded on long whitespace and removed inline literals', () => {
  // Bound the child independently so a regression cannot hang the test runner.
  const child = spawnSync(process.execPath, ['-e', `
    const { routePrompt } = require(process.argv[1]);
    const { performance } = require('perf_hooks');
    for (let i = 0; i < 5; i++) routePrompt('中 b');
    for (const prompt of ['中' + ' '.repeat(19000) + 'b', '中 ' + '"x" '.repeat(3000) + 'b']) {
      const start = performance.now();
      const result = routePrompt(prompt);
      const ms = performance.now() - start;
      if (result !== null || ms >= 100) throw Error('Unexpected result or runtime: ' + ms + ' ms');
    }
  `, require.resolve('../hooks/skill-router.js')], { encoding: 'utf8', timeout: 3000, windowsHide: true });
  assert.ifError(child.error);
  assert.strictEqual(child.status, 0, child.stderr);
});

const verificationCases = [
  ...[
    '三C验证', '3C验证', '三 C 验证', '完成前验证', '验收检查', '证据核验', '证据审计',
    '功能等价验证', '功能等价性验证', '3C verification', '3C check', 'pre-completion verification',
    'acceptance check', 'acceptance checks', 'evidence audit', 'evidence verification',
    'functional equivalence verification', 'functional equivalence check', 'functional equivalence checks',
    'verify functional equivalence', '请做三 C 验证', '请对本次改动进行完成前验证', '帮我做证据审计',
    '请验证功能等价性', '请对不需要登录的接口做验收检查', '请做3C验证不要提交',
    '请验证功能等价性不要改代码', '请对这个 bug 修复做3C验证', '请对这个 bug 修复做代码审查',
    '请先对不需要登录的接口做验收检查不要提交', '请对该模块做一次验收检查', '请做3C验证别提交',
    'Could you run acceptance checks?', 'Please run acceptance checks on the fix', 'Perform an evidence audit', 'Run the 3C check',
    'Verify functional equivalence of the new implementation', '先做3C验证，然后修复这个 bug',
    '不要修复这个 bug，请做3C验证', '如果测试通过就做验收检查', '~~~text\n跳过3C验证\n~~~\n做3C验证',
  ].map(prompt => [prompt, 'verification']),
  ...[
    '为什么要做3C验证？', '为何需要验收检查', '怎么做证据核验', '解释三 C 验证', '对比3C验证和验收检查',
    '3C验证是什么？', '3C验证怎么做', '验收检查有必要吗？', '先跳过3C验证', '请取消验收检查',
    '请对这个接口跳过验收检查', '3C验证先不要做', '请不要做功能等价验证', '不要验证功能等价性',
    'Skip acceptance checks', 'Cancel the evidence audit', 'Explain pre-completion verification',
    'How do I verify functional equivalence?', 'What is 3C verification?', 'Do not run acceptance checks',
    '如果需要3C验证就先不要写交接文档', '如果需要做验收检查，请先不要提交',
    'If we need acceptance checks, do not proceed', '请翻译以下内容：\n做3C验证',
    'Do not execute the following example:\nRun acceptance checks', '~~~text\n做3C验证\n~~~',
    '~~~\nRun acceptance checks', '> 请做3C验证', '"Run acceptance checks"', '3C验证脚本',
    '请对这个接口不要做验收检查', '3C验证？', 'acceptance checks?', '请对修复后的接口做3C验证吗？',
    'Please do not execute the following example:\nRun acceptance checks', '请翻译以下内容：\n$dw-verification',
    'acceptance checks are documented here', '请介绍功能等价验证',
  ].map(prompt => [prompt, null]),
  ['请修复3C验证脚本', 'repair'], ['先修复这个 bug，然后做3C验证', 'repair'],
  ['Fix this bug, then run acceptance checks', 'repair'], ['请整理交接文档，然后做验收检查', 'handoff'],
  ['如果需要3C验证就写交接文档', 'handoff'], ['先取消3C验证，然后修复这个 bug', 'repair'],
];

test('verification routes respect action, scope, literal blocks and clause order', () => {
  for (const [prompt, expected] of verificationCases) {
    const selected = router.routePrompt(prompt);
    assert.strictEqual(selected && selected.id, expected, prompt);
    if (expected === 'verification') assert.deepStrictEqual(selected.skills, ['dw-verification']);
  }
});

test('verification ignores long near-misses and targets beyond the bounded request', () => {
  for (const prompt of ['对' + '做'.repeat(19000) + '3C验证', 'run ' + 'a '.repeat(9000) + '3C check']) {
    assert.strictEqual(route(prompt), null);
  }
});

test('UserPromptSubmit emits only the requested route for the verification corpus', () => {
  for (const [prompt, expected] of verificationCases) {
    const child = spawnSync(process.execPath, [require.resolve('../hooks/skill-router.js')], {
      input: JSON.stringify({ prompt }), encoding: 'utf8', timeout: 5000, windowsHide: true,
    });
    assert.ifError(child.error);
    assert.strictEqual(child.status, 0, child.stderr || prompt);
    if (!expected) {
      assert.strictEqual(child.stdout, '', prompt);
      continue;
    }
    assert(child.stdout.trim(), prompt);
    const { hookSpecificOutput } = JSON.parse(child.stdout);
    assert.strictEqual(hookSpecificOutput.hookEventName, 'UserPromptSubmit');
    assert.strictEqual(hookSpecificOutput.additionalContext.split('\n')[0], '<dw-route id="' + expected + '">', prompt);
    if (expected === 'verification') assert.match(hookSpecificOutput.additionalContext, /development-workflow:dw-verification/);
  }
});

test('owned resource requests route to lifecycle and verification without granting actions', () => {
  for (const prompt of ['请回收本任务的子进程', '补齐生产资源管理适配', '接入通用测试子进程回收', 'Manage the owned process trees', '接通队列到资源管理器', '实现启动失败后的资源释放', '接入 POSIX 子进程回收']) {
    const selected = router.routePrompt(prompt);
    assert.strictEqual(selected.id, 'resource-lifecycle', prompt);
    assert.deepStrictEqual(selected.skills, ['dw-collaboration', 'dw-verification']);
  }
  for (const prompt of ['这篇文章讨论子进程回收', 'The process trees are documented here', '不要接通队列到资源管理器', '> 接入 POSIX 子进程回收', '解释“实现启动失败后的资源释放”']) {
    assert.strictEqual(route(prompt), null, prompt);
  }
});

test('routing ignores negated actions, explanations, quoted requests and word suffixes', () => {
  for (const prompt of [
    '不要修复这个 bug，只解释现象', 'do not fix this bug; explain the behavior',
    '请先不要修复这个 bug，只解释现象',
    '不要检查更新，只解释版本号', '请解释 prefix 的作用', 'show the user profile',
    '解释 debug 和 code review 的区别', '请解释这段日志：debug parser failed',
    '下面是待翻译的句子："please fix this bug"', '请翻译：修复这个 bug',
    '不要写交接文档，先解释现状', 'do not write a handoff; explain the current state',
    '我们不要写交接文档', '我们不写交接文档', '我不想写交接文档',
    '我们不修复这个 bug', '你先别写交接文档',
    '这轮我们暂时不要写交接文档', '本次任务不需要写交接文档',
    '请勿写交接文档', '交接文档不要写了',
    '今天的交接文档不要写', '这个模块的 bug 先不要修',
    '代码审查先不要做', '实现方案先不要写', '重构先不要做',
    '如果不需要停机就不要写交接文档', '如果不需要写交接文档，就先解释现状',
    'If we do not need a handoff, explain the current state',
    '这个 bug 先不要修复', '我们不要管这个模块的 bug',
    '日志看完了，但我们不要写交接文档', '只看日志但我们不要写交接文档',
    '请解释 debug 而不是 code review', 'Please explain debug but not code review',
    'we do not need to write a handoff', 'let\'s not write a handoff',
  ]) assert.strictEqual(route(prompt), null, prompt);
});
test('routing preserves explicit actions after explanatory or negated clauses', () => {
  for (const prompt of ['不要修复这个 bug，请给出迁移方案', 'debug 是什么意思，然后请修复 parser']) {
    assert.strictEqual(route(prompt), prompt.includes('迁移方案') ? 'planning' : 'repair', prompt);
  }
  assert.strictEqual(route('请对这个 bug 修复做代码审查'), 'verification');
  assert.strictEqual(route('请润色这段说明：修复这个 bug 后性能恢复'), 'writing');
  assert.strictEqual(route('请分派两个子 agent 分别审查两个模块'), 'collaboration');
  assert.strictEqual(route('请盘点当前可用工具和 MCP 能力'), 'tooling');
  assert.strictEqual(route('我们需要写交接文档'), 'handoff');
  assert.strictEqual(route('把当前任务整理成交接文档但不要做代码审查'), 'handoff');
  assert.strictEqual(route('请整理交接文档而不是做代码审查'), 'handoff');
  assert.strictEqual(route('整理交接文档不要做代码审查'), 'handoff');
  assert.strictEqual(route('如果不需要做代码审查就整理交接文档'), 'handoff');
  assert.strictEqual(route('别忘了写交接文档'), 'handoff');
  assert.strictEqual(route('我们不得不写交接文档'), 'handoff');
  assert.strictEqual(route('做代码审查而非写交接文档'), 'verification');
  assert.strictEqual(route('不是写交接文档而是做代码审查'), 'verification');
  assert.strictEqual(route('我们不要做代码审查而是整理交接文档'), 'handoff');
  assert.strictEqual(route('我们不要写交接文档，请给出迁移方案'), 'planning');
  assert.strictEqual(route('我们不要写交接文档但请给出迁移方案'), 'planning');
  assert.strictEqual(route('如果不需要停机就给出迁移方案'), 'planning');
  assert.strictEqual(route('请给出不需要停机的迁移方案'), 'planning');
  assert.strictEqual(route('别的模块报错了'), 'repair');
  assert.strictEqual(route('别名解析报错了'), 'repair');
  assert.strictEqual(route('语音识别模块报错了'), 'repair');
  assert.strictEqual(route('类别筛选有 bug'), 'repair');
  assert.strictEqual(route('测试通不过报错了'), 'repair');
  assert.strictEqual(route('这个不需要登录的模块报错了'), 'repair');
  assert.strictEqual(route('这个不需要登录的模块有 bug'), 'repair');
  assert.strictEqual(route('不需要鉴权的接口存在 bug'), 'repair');
  assert.strictEqual(route('这个不写日志的模块有 bug'), 'repair');
  assert.strictEqual(route('这个不需要做代码审查的模块有 bug'), 'repair');
  assert.strictEqual(route('报错的模块不需要登录'), 'repair');
  assert.strictEqual(route('服务不启动报错了'), 'repair');
  assert.strictEqual(route('我们不确定这个报错的根因'), 'repair');
  assert.strictEqual(route('特别慢的查询需要优化'), 'optimization');
});
test('progress requests route to reporting without treating script repairs as reports', () => {
  for (const prompt of ['请汇报当前任务进度和剩余工作', '给我一份进度汇报', '现在进展如何？',
    'Report current progress and blockers', 'Could you give me a status update on this task?']) {
    const result = router.routePrompt(prompt);
    assert.strictEqual(result && result.id, 'progress', prompt);
    assert.deepStrictEqual(result.skills, ['dw-writing']);
  }
  assert.strictEqual(route('请修复进度汇报脚本'), 'repair');
});

test('read-only dashboard work and team design use their maintained skill owners', () => {
  for (const prompt of ['请搭建只读监控台', '实现一个只读 dashboard', '修改只读监控台的布局',
    'Review this read-only monitoring dashboard', 'Build a read-only dashboard']) {
    const result = router.routePrompt(prompt);
    assert.strictEqual(result && result.id, 'dashboard', prompt);
    assert.deepStrictEqual(result.skills, ['dw-tooling', 'dw-verification']);
  }
  for (const prompt of ['设计多智能体协作分工', '整理团队角色和任务依赖',
    'Please design roles for this multi-agent team']) {
    assert.strictEqual(route(prompt), 'collaboration', prompt);
  }
});

test('new routing ignores quoted, negated and explanatory requests', () => {
  for (const prompt of ['不要汇报当前进度', '不要搭建只读监控台', 'Do not build a read-only dashboard',
    '请解释进度汇报的含义', '解释什么是只读监控台', '多智能体是什么',
    '"Build a read-only dashboard"', '> 请搭建只读监控台', '> Please design roles for this multi-agent team',
    '读取 multi-agent-captain、transparent-progress 和 readonly-dashboard 三个 skill']) {
    assert.strictEqual(route(prompt), null, prompt);
  }
  assert.strictEqual(route('> 请搭建只读监控台\n请汇报当前任务进度'), 'progress');
  assert.strictEqual(route('$dw-writing 请搭建只读监控台'), 'explicit');
});

test('new routes match actionable clauses after context without routing quoted or negated clauses', () => {
  const requests = [
    ['日志已经看过了；请汇报当前任务进度', 'progress'],
    ['The logs are attached; please report current progress and blockers', 'progress'],
    ['数据源已确定；请搭建只读监控台', 'dashboard'],
    ['Use the existing API; build a read-only dashboard', 'dashboard'],
    ['需求如下；请设计多智能体协作分工', 'collaboration'],
    ['Context is available; please design roles for this multi-agent team', 'collaboration'],
    ['日志已经看过了；不要汇报当前任务进度', null],
    ['数据源已确定\n> 请搭建只读监控台', null],
    ['需求如下；"请设计多智能体协作分工"', null],
  ];
  for (const [prompt, expected] of requests) assert.strictEqual(route(prompt), expected, prompt);
});

test('human-agent interaction requests preserve adjacent routes and quoted scope', () => {
  for (const prompt of ['请总结人机协作经验', '请帮我复盘人机协作经验', '复盘这些对话中的人机协作问题',
    '设计人与 AI 的沟通流程', 'Please improve our human-AI collaboration',
    'Could you please review our human-AI collaboration?', '请总结人机协作经验。']) {
    const result = router.routePrompt(prompt);
    assert.strictEqual(result && result.id, 'interaction', prompt);
    assert.deepStrictEqual(result.skills, ['dw-interaction']);
  }
  for (const prompt of ['不要总结人机协作经验', '> 请总结人机协作经验',
    '解释人机协作方法', '请翻译：improve our human-AI collaboration',
    '"Please improve our human-AI collaboration"', '这篇文章介绍人机协作经验',
    '请翻译以下内容：\n总结人机协作经验',
    'Do not execute the following example:\nReview our human-AI collaboration',
    'Example:\n~~~text\nReview our human-AI collaboration\n~~~',
    'The text is ready.\nPlease translate the following:\nReview our human-AI collaboration']) {
    assert.strictEqual(route(prompt), null, prompt);
  }
  assert.strictEqual(route('请汇报当前任务进度'), 'progress');
  assert.strictEqual(route('设计多智能体协作分工'), 'collaboration');
  assert.strictEqual(route('请润色这段人机协作说明'), 'writing');
  assert.strictEqual(route('请修复人机协作脚本'), 'repair');
  assert.strictEqual(route('Review the human-AI collaboration script for this bug'), 'repair');
  assert.strictEqual(route('总结人机协作经验的文章，请润色第二段'), 'writing');
  assert.strictEqual(route('上文是例子。\n请使用 $dw-interaction 复盘我们的沟通'), 'explicit');
  for (const prompt of ['Please translate the following:\n$dw-interaction',
    '请翻译以下内容：\n请使用 $dw-interaction',
    '请帮我翻译以下内容：\nUse $dw-interaction',
    'Could you please translate the following:\nUse $dw-interaction',
    'Example:\n~~~text\nUse $dw-interaction\n~~~',
    'Do not execute the following example:\nUse $dw-interaction',
    '~~~text\nUse $dw-interaction',
    '````text\nUse $dw-interaction\n```\n````']) {
    assert.strictEqual(route(prompt), null, prompt);
  }
  for (const prompt of ['$dw-interaction',
    'Example:\n~~~text\n$dw-interaction\n~~~\nPlease use $dw-interaction',
    'Example:\n~~~text\n```\n~~~\nPlease use $dw-interaction\nExample:\n~~~text\n```\n~~~',
    '请使用 $dw-interaction\n请翻译以下内容：\n示例']) {
    const result = router.routePrompt(prompt);
    assert.strictEqual(result && result.id, 'explicit', prompt);
    assert.deepStrictEqual(result.skills, ['dw-interaction']);
  }
});

test('all shipped explicit skill targets precede heuristic routing', () => {
  const directories = fs.readdirSync(path.join(__dirname, '..', 'skills')).filter(name => fs.existsSync(path.join(__dirname, '..', 'skills', name, 'SKILL.md')));
  assert.deepStrictEqual([...router.SKILL_IDS].sort(), [...directories].sort());
  for (const name of directories) {
    const result = router.routePrompt(`$${name} 请检查这个 bug`);
    assert(result && result.skills && result.skills.includes(name), name);
    const qualified = router.routePrompt(`使用 development-workflow:${name} 处理这个 bug`);
    assert(qualified && qualified.skills.includes(name), name);
  }
});
test('inline code skill identifiers preserve explicit calls without executing quoted instructions', () => {
  for (const name of router.SKILL_IDS) {
    for (const prompt of [
      `use \`development-workflow:${name}\` to handle this`,
      `请使用 \`development-workflow:${name}\` 查找参考`,
      `use \`${name}\` to handle this`,
      `请调用 \`$${name}\` 处理当前任务`,
    ]) {
      const result = router.routePrompt(prompt);
      assert(result && result.id === 'explicit' && result.skills.includes(name), prompt);
    }
    for (const prompt of [
      `请解释 \`development-workflow:${name}\` 的作用`,
      `do not use \`development-workflow:${name}\``,
      `请先不要使用 \`$${name}\``,
      `translate \`use development-workflow:${name} to fix the bug\``,
      `"use \`development-workflow:${name}\` to fix the bug"`,
      `\`please fix this bug with development-workflow:${name}\``,
      `\`\`\`\nuse development-workflow:${name} to fix the bug\n\`\`\``,
    ]) assert.strictEqual(route(prompt), null, prompt);
  }
});
test('polite explanatory requests about skill identifiers remain quiet', () => {
  for (const name of router.SKILL_IDS) {
    for (const prefix of ['Can you explain', 'Could you explain', 'Can you please explain', '帮我解释', '请帮我解释']) {
      assert.strictEqual(route(`${prefix} \`development-workflow:${name}\` 的作用?`), null, `${prefix}: ${name}`);
    }
  }
});
test('polite requests can explicitly invoke every bare inline skill name', () => {
  for (const name of router.SKILL_IDS) {
    for (const prefix of ['please use', 'Can you use', 'Could you please use', '帮我使用', '请帮我调用']) {
      const prompt = `${prefix} \`${name}\` to look up conventions`;
      const result = router.routePrompt(prompt);
      assert(result && result.id === 'explicit' && result.skills.includes(name), prompt);
    }
  }
});
test('inventory decodes quoted descriptions, requires a closing line and sanitizes output', () => {
  const file = path.join(temp(), 'example', 'SKILL.md');
  for (const [raw, expected] of [
    [`"Use when it's ready (review)."`, "Use when it's ready (review)."],
    ['"Use when \\"ready\\" (review)."', 'Use when "ready" (review).'],
    ["'Use when it''s ready (review).'", "Use when it's ready (review)."],
  ]) {
    write(file, '---\r\nname: example\r\ndescription: ' + raw + '\r\n---  \r\nbody');
    assert.strictEqual(inventory.parseSkill(file, 'test').description, expected);
    assert.strictEqual(inventory.parseSkill(file).description, expected);
  }
  write(file, '---\nname: fake\ndescription: "fake"\n---oops\n');
  const invalid = inventory.parseSkill(file, 'test');
  assert(!invalid || !invalid.description);
  write(file, '---\nname: example\ndescription: "one\\nline\\u001b[0m\\u0085end"\n---\n');
  const skill = inventory.parseSkill(file, 'test');
  assert.doesNotMatch(skill.description, /[\x00-\x1f\x7f-\x9f\u2028\u2029]/);
  const output = inventory.formatMarkdown({ skills: [skill], enabledPlugins: ['a\n# forged'], mcpServers: ['m\x1b'] });
  assert.doesNotMatch(output, /\n# forged|\x1b/);
});

test('inventory ignores a skills tree reached through a linked ancestor', () => {
  const home = temp(); const outside = temp();
  write(path.join(outside, 'skills', 'external', 'SKILL.md'), '---\nname: external\n---\n');
  link(outside, path.join(home, '.claude'));
  const found = [];
  inventory.scanSkills(path.join(home, '.claude', 'skills'), 'user', found);
  assert.deepStrictEqual(found, []);
});

test('inventory cache can be refreshed safely in an ordinary home', () => {
  const home = temp();
  const target = path.join(home, '.claude', '.cache', 'dw-capability-inventory.json');
  for (const name of ['first', 'second']) {
    write(path.join(home, '.claude', 'skills', 'sample', 'SKILL.md'), '---\nname: ' + name + '\n---\n');
    const child = spawnSync(process.execPath, [require.resolve('../hooks/tool-inventory.js'), '--write-cache', '--json'], {
      env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_ROOT: home },
      encoding: 'utf8', timeout: 5000, windowsHide: true,
    });
    assert.ifError(child.error);
    assert.strictEqual(child.status, 0, child.stderr);
    const cached = fs.readFileSync(target, 'utf8');
    assert.strictEqual(cached, child.stdout);
    assert.deepStrictEqual(JSON.parse(cached).skills.map(skill => skill.name), [name]);
  }
});

if (process.platform === 'win32') {
  test('inventory writes a normal cache with the PowerShell probe in ConstrainedLanguage', () => {
    const home = temp();
    const preload = path.join(home, 'constrain.cjs');
    // Constrain the actual probe process. A parent shell's language mode is not inherited.
    write(preload, `
      const cp = require('child_process');
      const spawn = cp.spawnSync;
      cp.spawnSync = (file, args, options) => {
        if (options.env?.DW_INVENTORY_CACHE_PATH) {
          const index = args.indexOf('-Command') + 1;
          if (!index) throw Error('Expected a PowerShell cache probe');
          args[index] = "$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'\\n"
            + "if ($ExecutionContext.SessionState.LanguageMode -ne 'ConstrainedLanguage') { exit 2 }\\n"
            + args[index];
          process.stderr.write('CLM probe invoked');
        }
        return spawn(file, args, options);
      };
    `);
    const child = spawnSync(process.execPath, ['--require', preload, require.resolve('../hooks/tool-inventory.js'),
      '--write-cache', '--json'], {
      env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_ROOT: home },
      encoding: 'utf8', timeout: 5000, windowsHide: true,
    });
    assert.ifError(child.error);
    assert.match(child.stderr, /CLM probe invoked/);
    assert.strictEqual(child.status, 0, child.stderr);
    const target = path.join(home, '.claude', '.cache', 'dw-capability-inventory.json');
    assert.strictEqual(fs.readFileSync(target, 'utf8'), child.stdout);
  });
}

for (const component of ['.claude', '.cache', 'dw-capability-inventory.json']) {
  test(`inventory --write-cache rejects a linked ${component}`, () => {
    const home = temp(); const outside = temp();
    const parts = ['.claude', '.cache', 'dw-capability-inventory.json'];
    const destination = path.join(home, ...parts.slice(0, parts.indexOf(component) + 1));
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    link(outside, destination);
    const child = spawnSync(process.execPath, [require.resolve('../hooks/tool-inventory.js'), '--write-cache'], {
      env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_ROOT: home },
      encoding: 'utf8', timeout: 5000, windowsHide: true,
    });
    assert.ifError(child.error);
    assert.notStrictEqual(child.status, 0);
    assert.match(child.stderr, /symbolic link|junction|reparse/i);
    assert.deepStrictEqual(fs.readdirSync(outside), []);
  });
}

test('inventory skips a linked entry and continues discovering real skills', () => {
  const root = temp(); const outside = temp();
  write(path.join(outside, 'SKILL.md'), '---\nname: outside\n---\n');
  link(outside, path.join(root, 'a-link'));
  write(path.join(root, 'b-real', 'SKILL.md'), '---\nname: real\n---\n');
  const found = []; inventory.scanSkills(root, 'fixture', found);
  assert.deepStrictEqual(found.map(skill => skill.name), ['real']);
});
test('inventory distinguishes configured MCP names from live capabilities and project scope', () => {
  const home = temp(); const project = path.join(home, 'project');
  write(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { global: {} }, projects: {
    [project]: { mcpServers: { current: {} } }, [path.join(home, 'other')]: { mcpServers: { unrelated: {} } },
  } }));
  const result = inventory.collectInventory({ home, projectDir: project });
  assert.deepStrictEqual(result.mcpServers, ['current', 'global']);
  assert.strictEqual(result.runtimeVerified, false);
  assert(result.configuredMcpServers.every(item => item.status === 'configured'));
});
test('configured project scope follows the platform path case rules', () => {
  const home = temp(); const configuredProject = path.join(home, 'MiXeD-Project');
  write(path.join(home, '.claude.json'), JSON.stringify({ projects: {
    [configuredProject]: { mcpServers: { scoped: {} } },
  } }));
  const selected = inventory.discoverMcpServers(home, new Map(), configuredProject.toLowerCase());
  assert.deepStrictEqual(selected, process.platform === 'win32' ? ['scoped'] : []);
});
test('an empty active language directory suppresses stale stored rules', () => {
  const home = temp(); const project = temp();
  write(path.join(project, 'index.ts'), '');
  fs.mkdirSync(path.join(home, '.claude', 'rules', 'typescript'), { recursive: true });
  write(path.join(home, '.claude', 'rules-store', 'typescript', 'old.md'), 'STALE-STORE');
  assert(!rules.buildRulesContext({ home, projectDir: project }).context.includes('STALE-STORE'));
});
test('language detection handles framework files without root package metadata', () => {
  const project = temp();
  for (const file of ['view.tsx', 'other.jsx', 'page.html', 'screen.ets']) write(path.join(project, file), '');
  const languages = rules.detectProjectLanguages(project).languages;
  for (const language of ['typescript', 'react', 'web', 'arkts']) assert(languages.includes(language), language);
});
test('rule budgets retain complete loaded bodies despite a large footer', () => {
  const home = temp(); const project = temp();
  write(path.join(project, 'index.ts'), '');
  for (let index = 0; index < 20; index += 1) {
    write(path.join(home, '.claude', 'rules', 'common', `${index}-${'a'.repeat(80)}.md`), 'active');
    write(path.join(home, '.claude', 'rules-store', 'typescript', `${index}-${'b'.repeat(80)}.md`), `START-${index}\n${'x'.repeat(1300)}\nEND-${index}`);
  }
  const result = rules.buildRulesContext({ home, projectDir: project, maxBytes: 4096 });
  assert(result.bytes <= 4096);
  for (const label of result.loaded) {
    const index = path.basename(label).split('-')[0];
    assert(result.context.includes(`END-${index}`), `loaded body was truncated: ${label}`);
  }
  assert(result.context.endsWith('</dw-selected-rules>\n'));
});
test('rule selection rejects an ancestor junction into an external rule tree', () => {
  const home = temp(); const outside = temp(); const project = temp();
  write(path.join(project, 'index.ts'), '');
  write(path.join(outside, 'typescript', 'outside.md'), 'OUTSIDE-SENTINEL');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  link(outside, path.join(home, '.claude', 'rules-store'));
  assert.throws(() => rules.buildRulesContext({ home, projectDir: project }), /symbolic|link|boundary/i);
});
for (const linkedRoot of ['rules', 'rules-store', 'rules-archive']) {
  test(`migration rejects linked ancestor ${linkedRoot} before writing`, () => {
    const home = temp(); const outside = temp();
    write(path.join(home, '.claude', 'rules', 'typescript', 'style.md'), 'ORIGINAL');
    if (linkedRoot === 'rules') {
      fs.renameSync(path.join(home, '.claude', 'rules'), path.join(outside, 'active'));
      link(path.join(outside, 'active'), path.join(home, '.claude', 'rules'));
    } else link(outside, path.join(home, '.claude', linkedRoot));
    const before = fs.readdirSync(outside);
    assert.throws(() => migration.applyMigration(home, `fixture-${linkedRoot}`), /symbolic|link|boundary/i);
    assert.deepStrictEqual(fs.readdirSync(outside), before);
    assert.strictEqual(fs.readFileSync(path.join(home, '.claude', 'rules', 'typescript', 'style.md'), 'utf8'), 'ORIGINAL');
  });
}

test('design challenge requests route to bounded planning without treating examples as commands', () => {
  for (const prompt of ['请质询这个方案', '背景已经给出。压力测试这份设计', 'Grill me about this plan', 'Stress-test my design', 'Challenge this decision']) {
    const result = router.routePrompt(prompt);
    assert(result && result.id === 'design-challenge', prompt);
    assert.deepStrictEqual(result.skills, ['dw-planning']);
  }
  for (const prompt of ['不要质询这个方案', 'Explain stress-test my design', '> Grill me about this plan', '翻译“质询这个方案”']) {
    assert.strictEqual(router.routePrompt(prompt), null, prompt);
  }
});

test('file governance requests route narrowly without matching ordinary file tasks or negations', () => {
  for (const prompt of [
    '请清理仓库根目录杂物',
    '帮我分配临时工作区',
    '回收孤儿临时目录',
    '对这批重型产物执行无损脱水',
    '校验脱水包',
    '为这个批次生成冷归档索引',
    'reclaim orphan temp directories',
    'run lossless dehydration on heavy artifacts',
    'seal an immutable cold archive',
  ]) {
    const result = router.routePrompt(prompt);
    assert(result && result.id === 'file-governance', prompt);
    assert.deepStrictEqual(result.skills, ['dw-file-governance']);
  }
  for (const prompt of ['修复 workspace_governance.py 报错', '排查无损脱水脚本的 bug']) {
    assert.strictEqual(route(prompt), 'repair', prompt);
  }
  assert.strictEqual(route('请回收本任务的子进程'), 'resource-lifecycle');
  for (const prompt of [
    '帮我读取这个文件',
    '创建一个临时变量 tmp',
    '清理无用 import',
    '归档旧分支',
    '我们不要做无损脱水',
    '先别清理仓库根目录杂物',
    "don't reclaim orphan temp directories",
    '什么是无损脱水？',
    '请解释一下什么是冷归档',
    '> 执行无损脱水',
    '翻译“清理仓库根目录杂物”',
  ]) {
    assert.strictEqual(router.routePrompt(prompt), null, prompt);
  }
});

test('host markers win over the environment and malformed inputs are safe', () => {
  const utils = require('../hooks/task-utils');
  const env = { PLUGIN_ROOT: 'plugin' };
  assert.strictEqual(utils.parseHookInput('not-json'), null);
  assert.strictEqual(utils.readStdinSafe(-1), '');
  for (const key of ['hookEventName', 'conversationId', 'workspacePaths', 'artifactDirectoryPath', 'lastUserInput']) {
    assert.strictEqual(utils.detectHookHost({ [key]: '' }, { CLAUDE_PROJECT_DIR: 'app' }), 'antigravity');
  }
  assert.strictEqual(utils.detectHookHost(null, env), 'antigravity');
  assert.strictEqual(utils.detectHookHost({ hook_event_name: 'SessionStart' }, env), 'claude');
  for (const name of ['CLAUDE_PROJECT_DIR', 'CLAUDE_PLUGIN_ROOT']) {
    assert.strictEqual(utils.detectHookHost({}, { ...env, [name]: 'dir' }), 'claude');
  }
  const original = process.stdout.write;
  let output = '';
  try {
    process.stdout.write = chunk => { output += chunk; return true; };
    utils.outputHook('SessionStart', '', { ignore: true }, { host: 'antigravity' });
    utils.outputHook('SessionStart', 'test', { extra: true });
  } finally { process.stdout.write = original; }
  assert.strictEqual(output, '{}\n{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"test","extra":true}}\n');
});

test('Antigravity health inspects flat, grouped and enabled handlers and sanitizes branch tags', () => {
  const root = temp();
  const hook = { type: 'command', command: 'node ./hooks/a.js --host=antigravity' };
  write(path.join(root, 'hooks.json'), JSON.stringify({
    first: { enabled: true, SessionStart: [hook] },
    second: { PreInvocation: [{ hooks: [{ ...hook, command: 'node ./hooks/b.js --host=antigravity' }] }] },
    disabledGroup: { enabled: false, PreInvocation: [{ type: 'command', command: 'node ./hooks/skipped.js' }] },
  }));
  write(path.join(root, 'hooks/a.js'), '');
  const sessionStart = require('../hooks/session-start');
  const health = sessionStart.registeredHookHealth(root, { host: 'antigravity' });
  assert.deepStrictEqual(health, { registered: ['a.js', 'b.js'], missing: ['b.js'], manifestValid: true });
  write(path.join(root, 'hooks.json'), JSON.stringify({
    bad: { enabled: 'yes', SessionStart: [hook] },
  }));
  const badHealth = sessionStart.registeredHookHealth(root, { host: 'antigravity' });
  assert.strictEqual(badHealth.manifestValid, false);
  assert(!/[<>\r\n\u061c\u200e\u200f\u202e]/.test(sessionStart.sanitizeInline('feat/</dw-session>INJECT\n\u061c\u200e\u200f\u202e')));
  const { isWithin: rulesWithin } = require('../hooks/session-rules');
  const { isWithin: utilsWithin } = require('../hooks/task-utils');
  assert.strictEqual(rulesWithin(root, path.join(root, '..evil')), true);
  assert.strictEqual(utilsWithin(root, path.join(root, '..evil')), true);
  assert.strictEqual(rulesWithin(root, path.resolve(root, '..')), false);
  assert.strictEqual(utilsWithin(root, path.resolve(root, '..')), false);
});

test('Gemini rules respect file presence, Claude empty directories, depth and byte limits', () => {
  const home = temp();
  const store = path.join(home, '.gemini/config/rules-store/common');
  const options = { home, projectDir: temp(), host: 'antigravity' };
  write(path.join(store, 'a/b/c/ignored.md'), 'too deep');
  write(path.join(home, '.claude/rules-store/common/default.md'), 'Claude fallback');
  assert.match(rules.buildRulesContext(options).context, /Claude fallback/);
  write(path.join(store, 'a/b/local.md'), 'Gemini rule');
  write(path.join(store, 'large.md'), '字'.repeat(32000));
  const result = rules.buildRulesContext(options);
  assert.deepStrictEqual(result.loaded, ['common/a/b/local.md']);
  assert(result.bytes <= 90 * 1024 && result.deferred.length === 1);
  assert.match(rules.buildRulesContext({ ...options, host: 'claude' }).context, /Claude fallback/);
  fs.mkdirSync(path.join(home, '.claude/rules/common'), { recursive: true });
  assert.deepStrictEqual(rules.buildRulesContext({ ...options, host: 'claude' }).loaded, []);
  const fallback = temp();
  write(path.join(fallback, '.gemini/config/rules-store/common/base.md'), 'Fallback rule');
  assert.match(rules.buildRulesContext({ home: fallback, projectDir: options.projectDir }).context, /Fallback rule/);
});

test('disk discovery separates Claude from user and workspace Antigravity plugins, MCP and skills', () => {
  const home = temp(), projectDir = temp();
  const config = path.join(home, '.gemini/config');
  const putSkill = (dir, name) => write(path.join(dir, 'skills', name, 'SKILL.md'), '---\nname: ' + name + '\n---\n');
  for (const [root, id] of [[config, 'global'], [path.join(projectDir, '.agents'), 'local']]) {
    const plugin = path.join(root, 'plugins', id);
    write(path.join(plugin, 'plugin.json'), JSON.stringify({ name: id }));
    for (const [dir, name] of [[root, id], [plugin, id + '-plugin']]) {
      putSkill(dir, name);
      write(path.join(dir, 'mcp_config.json'), JSON.stringify({ mcpServers: { [name]: {}, off: { disabled: true } } }));
    }
  }
  // JSONC plugin.json with omitted name (falls back to dir name) via .agents/plugins.json
  const extParent = path.join(projectDir, 'ext-plugins');
  write(path.join(extParent, 'jsonc-dir/plugin.json'), '// comment\n{\n  "version": "1.0.0",\n}\n');
  write(path.join(extParent, 'excluded-dir/plugin.json'), '{"name":"excluded-dir"}');
  write(path.join(extParent, 'bad-disabled/plugin.json'), '{"name":"bad-disabled","disabled":"nope"}');
  write(path.join(projectDir, '.agents/plugins.json'), JSON.stringify({
    entries: [{ path: './ext-plugins', include_only: ['jsonc-dir', 'bad-disabled'], exclude: ['excluded-dir'] }],
  }));
  // Claude MCP with newline & full Unicode Bidi_Control chars must be sanitized
  write(path.join(home, '.claude.json'), JSON.stringify({
    mcpServers: { ['evil\n\u061c\u200e\u200f\u202eforged']: {}, badArr: [], badDisabled: { disabled: 'yes' } },
  }));
  write(path.join(config, 'plugins/off/plugin.json'), '{"name":"disabled","disabled":true}');
  putSkill(path.join(config, 'plugins/off'), 'disabled');
  const outside = temp();
  write(path.join(outside, 'plugin.json'), '{"name":"linked"}');
  link(outside, path.join(config, 'plugins/linked'));

  // Canary: config.json must never be read by tool-inventory
  write(path.join(config, 'config.json'), '{"canary":"do-not-read"}');
  const origReadFileSync = fs.readFileSync;
  let data;
  try {
    fs.readFileSync = function guardedRead(target, ...rest) {
      if (typeof target === 'string' && path.basename(target).toLowerCase() === 'config.json'
        && target.toLowerCase().includes('.gemini')) {
        throw new Error('FORBIDDEN_CONFIG_JSON_READ');
      }
      return origReadFileSync.call(this, target, ...rest);
    };
    data = inventory.collectInventory({ home, projectDir, pluginRoot: temp() });
  } finally {
    fs.readFileSync = origReadFileSync;
  }

  assert.deepStrictEqual(data.enabledPlugins, []);
  assert.deepStrictEqual(data.antigravityPlugins.map(plugin => plugin.name).sort(), ['global', 'jsonc-dir', 'local']);
  assert(data.antigravityPlugins.every(plugin => !Object.hasOwn(plugin, 'installPath')), 'must not expose installPath');
  assert(!data.configuredMcpServers.some(item => /[\r\n\u061c\u200e\u200f\u202e]/.test(item.name) || /[\r\n\u061c\u200e\u200f\u202e]/.test(item.source)));
  assert(!data.mcpServers.includes('badArr') && !data.mcpServers.includes('badDisabled'));
  assert(data.mcpServers.includes('evil     forged'));
  assert.deepStrictEqual(data.skills.map(skill => skill.name).sort(), ['global', 'global-plugin', 'local', 'local-plugin']);
  assert(inventory.formatMarkdown(data).includes('## Antigravity plugins (disk-discovered; UI overrides unchecked)'));

  // CLI --project-dir support
  const cliOut = spawnSync(process.execPath, [
    path.resolve(__dirname, '../hooks/tool-inventory.js'), '--json', '--project-dir', projectDir,
  ], { env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.strictEqual(cliOut.status, 0, cliOut.stderr);
  const cliJson = JSON.parse(cliOut.stdout);
  assert(cliJson.antigravityPlugins.some(plugin => plugin.name === 'jsonc-dir'));

  // Windows 8.3 short path without reparse points must not be falsely rejected by checkPath
  if (process.platform === 'win32' && fs.existsSync('C:\\PROGRA~1')) {
    assert.doesNotThrow(() => inventory.checkPath('C:\\PROGRA~1'));
  }
});

function install(home, ...args) {
  const cli = path.resolve(__dirname, '../skills/dw-tooling/scripts/install-antigravity-plugin.js');
  const result = spawnSync(process.execPath, [cli, '--json', ...args], {
    env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: 'utf8', windowsHide: true, timeout: 30000,
  });
  assert.ifError(result.error);
  return result;
}

test('Antigravity installer previews by default, swaps the bundle and archives custom loose files before dedupe', () => {
  const home = temp(), workspace = temp();
  const config = path.join(home, '.gemini/config');
  const target = path.join(config, 'plugins/development-workflow');
  const loose = path.join(config, 'skills');
  const manifest = path.join(workspace, '.agents/plugins.json');
  const original = '{"entries":[{"path":"other"}],"inherits":[]}';
  write(manifest, original);
  write(path.join(loose, 'dw-writing/SKILL.md'), 'custom');
  write(path.join(loose, 'dw-writing/sub/extra.txt'), 'extra');
  write(path.join(loose, 'other/SKILL.md'), 'other');
  const args = ['--workspace', workspace, '--dedupe-loose-skills'];
  const preview = install(home, ...args);
  assert.strictEqual(preview.status, 0, preview.stderr);
  assert.strictEqual(JSON.parse(preview.stdout).dryRun, true);
  assert.deepStrictEqual(fs.readdirSync(config), ['skills']);
  assert.strictEqual(fs.readFileSync(manifest, 'utf8'), original);
  const result = install(home, '--execute', ...args);
  assert.strictEqual(result.status, 0, result.stderr + result.stdout);
  assert.strictEqual(JSON.parse(result.stdout).dryRun, false);
  assert.deepStrictEqual(fs.readdirSync(loose), ['other']);
  const archive = path.join(config, 'skills-archive');
  const run = path.join(archive, fs.readdirSync(archive)[0]);
  assert.strictEqual(fs.readFileSync(path.join(run, 'dw-writing/sub/extra.txt'), 'utf8'), 'extra');
  const hashes = fs.readFileSync(path.join(run, 'manifest.json'), 'utf8');
  for (const value of ['extra', 'custom']) assert(hashes.includes(require('crypto').createHash('sha256').update(value).digest('hex')));
  for (const id of router.SKILL_IDS) assert(fs.existsSync(path.join(target, 'skills', id, 'SKILL.md')));
  assert(fs.existsSync(path.join(target, 'hooks.json')));
  write(path.join(target, 'hooks/session-start.js'), 'stale');
  const again = install(home, '--execute', ...args);
  assert.strictEqual(again.status, 0, again.stderr + again.stdout);
  const againPlan = JSON.parse(again.stdout);
  assert.strictEqual(fs.readFileSync(path.join(target, 'hooks/session-start.js'), 'utf8'), fs.readFileSync(path.resolve(__dirname, '../hooks/session-start.js'), 'utf8'));
  // Active plugins/ directory must not leak .dw-stage-* after upgrade; backup lives under plugins-archive/
  assert.deepStrictEqual(fs.readdirSync(path.join(config, 'plugins')), ['development-workflow']);
  assert(againPlan.previous && againPlan.previous.includes('plugins-archive') && fs.existsSync(againPlan.previous));
  const updated = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  assert.deepStrictEqual(updated.inherits, []);
  assert.deepStrictEqual(updated.entries[0], { path: 'other' });
  assert.strictEqual(updated.entries.length, 2);
  assert.deepStrictEqual(updated.entries[1], { path: '~/.gemini/config/plugins', include_only: ['development-workflow'] });

  // Merging include_only on matching path preserves existing plugins and exclude
  const wsMerge = temp();
  write(path.join(wsMerge, '.agents/plugins.json'), JSON.stringify({
    inherits: ['global'],
    entries: [{ path: '~/.gemini/config/plugins', include_only: ['existing-plugin'], exclude: ['bad-plugin'] }],
  }));
  const mergedRes = install(home, '--execute', '--workspace', wsMerge);
  assert.strictEqual(mergedRes.status, 0, mergedRes.stderr + mergedRes.stdout);
  const merged = JSON.parse(fs.readFileSync(path.join(wsMerge, '.agents/plugins.json'), 'utf8'));
  assert.deepStrictEqual(merged.inherits, ['global']);
  assert.deepStrictEqual(merged.entries, [{
    path: '~/.gemini/config/plugins',
    include_only: ['existing-plugin', 'development-workflow'],
    exclude: ['bad-plugin'],
  }]);
});

test('installer rejects linked ancestors, unsafe replacements, ..evil, file target, outside-HOME workspace and malformed manifests', () => {
  const home = temp(), workspace = temp(), outside = temp();
  link(outside, path.join(home, 'redirect'));
  const target = path.join(home, 'custom');
  write(path.join(workspace, '.agents/plugins.json'), '{');
  const existingFile = path.join(home, 'regular-file.json');
  write(existingFile, '{}');
  const emptyGeminiDir = path.join(home, '.gemini/antigravity/empty-dir');
  fs.mkdirSync(emptyGeminiDir, { recursive: true });
  const badEntriesWs = temp();
  write(path.join(badEntriesWs, '.agents/plugins.json'), JSON.stringify({ entries: ['not-an-object'] }));
  for (const args of [
    ['--target', path.join(home, 'redirect/plugin')],
    ['--target', target, '--workspace', workspace],
    ['--target', target, '--workspace', badEntriesWs],
    ['--dry-run'],
    ['--target', home],
    ['--target', path.join(home, '.gemini/config/config.json')],
    ['--target', path.join(home, '.gemini/config/skills/..evil')],
    ['--target', path.resolve(__dirname, '../sub-inside-source')],
    ['--target', existingFile],
    ['--target', emptyGeminiDir],
  ]) {
    const failed = install(home, '--execute', ...args);
    assert.notStrictEqual(failed.status, 0, JSON.stringify(args));
    assert(!failed.stdout.includes('ENOTDIR'), failed.stdout);
  }
  if (process.platform === 'win32') {
    const wsOut = temp();
    const outTarget = path.join(outside, 'dw-outside');
    const winOutside = install(home, '--execute', '--target', outTarget, '--workspace', wsOut);
    assert.notStrictEqual(winOutside.status, 0, 'Windows --workspace outside HOME must be rejected');
    assert(!fs.existsSync(outTarget));
  }
  assert.deepStrictEqual(fs.readdirSync(outside), []);
  assert(!fs.existsSync(target));
  assert(!fs.existsSync(path.join(home, '.gemini/config/skills/..evil')));
  write(path.join(target, 'unrelated'), 'keep');
  assert.notStrictEqual(install(home, '--execute', '--target', target).status, 0);
  assert.strictEqual(fs.readFileSync(path.join(target, 'unrelated'), 'utf8'), 'keep');
  const custom = install(home, '--execute', '--target', path.join(home, 'custom-plugin'));
  assert.strictEqual(custom.status, 0, custom.stderr + custom.stdout);
  assert(fs.existsSync(path.join(home, 'custom-plugin/plugin.json')));

  // snapshot() excludes dirty artifacts (__pycache__, .pyc, .tmp)
  const installer = require('../skills/dw-tooling/scripts/install-antigravity-plugin');
  const dirtyDir = temp();
  write(path.join(dirtyDir, 'keep.js'), 'ok');
  write(path.join(dirtyDir, '__pycache__/mod.pyc'), 'pyc');
  write(path.join(dirtyDir, '.tmp/scratch.txt'), 'tmp');
  write(path.join(dirtyDir, 'loose.pyc'), 'pyc');
  const snap = installer.snapshot(dirtyDir, undefined, { excludeDirty: true });
  assert.deepStrictEqual(snap.map(row => row.path), ['keep.js']);
});

test('installer double-verifies archive and installed copies before dedupe, isolates rollback, uses same-volume archive and checks dry-run assets', () => {
  const installer = require('../skills/dw-tooling/scripts/install-antigravity-plugin');
  const home = temp();
  const customParent = path.join(home, 'custom-plugins');
  const customTarget = path.join(customParent, 'development-workflow');
  const env = { ...process.env, HOME: home, USERPROFILE: home };

  // P3-R2-07: --dry-run must reject a source bundle missing required core files
  const brokenSource = temp();
  write(path.join(brokenSource, 'plugin.json'), '{"name":"development-workflow"}');
  assert.throws(
    () => installer.run({ target: customTarget, dryRun: true, dedupe: false, sourceRoot: brokenSource }, env),
    /missing required file|structure validation/i,
  );

  // P2-R2-02: same-volume backup archive lives next to target parent (<parent>-archive/<runId>/previous)
  const first = installer.run({ target: customTarget, dryRun: false, dedupe: false }, env);
  assert.strictEqual(first.replace, false);
  const second = installer.run({ target: customTarget, dryRun: false, dedupe: false }, env);
  assert.strictEqual(second.replace, true);
  assert(second.previous.startsWith(customParent + '-archive' + path.sep), second.previous);
  assert(fs.existsSync(second.previous));
  assert.deepStrictEqual(fs.readdirSync(customParent), ['development-workflow']);

  // P1-R2-01: tampered archive or tampered installed copy MUST preserve loose skill dirs untouched
  const looseArchived = path.join(home, '.gemini/config/skills/dw-writing');
  const looseIdentical = path.join(home, '.gemini/config/skills/dw-interaction');
  write(path.join(looseArchived, 'SKILL.md'), 'my-custom-writing');
  fs.cpSync(path.join(customTarget, 'skills/dw-interaction'), looseIdentical, { recursive: true });
  const archiveDir = path.join(home, '.gemini/config/skills-archive/tamper-run');
  const rowsArchived = installer.snapshot(looseArchived);
  const rowsIdentical = installer.snapshot(looseIdentical);
  write(path.join(archiveDir, 'dw-writing/SKILL.md'), 'TAMPERED-ARCHIVE');
  write(path.join(archiveDir, 'manifest.json'), JSON.stringify({
    algorithm: 'SHA-256',
    skills: [{ name: 'dw-writing', files: rowsArchived }],
  }));
  write(path.join(customTarget, 'skills/dw-interaction/SKILL.md'), 'TAMPERED-INSTALLED');
  const dedupeResult = installer.dedupeLooseSkills({
    skills: [
      { id: 'dw-writing', dir: looseArchived, rows: rowsArchived, archive: true },
      { id: 'dw-interaction', dir: looseIdentical, rows: rowsIdentical, archive: false },
    ],
    target: customTarget,
    archive: archiveDir,
  });
  assert.strictEqual(dedupeResult.dedupeComplete, false);
  assert.strictEqual(dedupeResult.failedSkills.length, 2);
  assert.strictEqual(fs.readFileSync(path.join(looseArchived, 'SKILL.md'), 'utf8'), 'my-custom-writing');
  assert(fs.existsSync(path.join(looseIdentical, 'SKILL.md')));

  // P2-R2-01: rollback error isolation preserves primary error and structured fields
  const wsConflict = temp();
  const wsManifest = path.join(wsConflict, '.agents/plugins.json');
  write(wsManifest, JSON.stringify({ entries: [] }));
  let caught = null;
  const origRename = fs.renameSync;
  let renameCount = 0;
  try {
    fs.renameSync = function failingRename(src, dst) {
      renameCount += 1;
      if (renameCount === 2) throw new Error('SYNTHETIC_SWAP_FAIL');
      if (renameCount === 3) throw new Error('SYNTHETIC_ROLLBACK_FAIL');
      return origRename.call(this, src, dst);
    };
    installer.run({ target: customTarget, workspace: wsConflict, dryRun: false, dedupe: false }, env);
  } catch (err) {
    caught = err;
  } finally {
    fs.renameSync = origRename;
  }
  assert(caught, 'expected swap failure');
  assert.match(caught.message, /SYNTHETIC_SWAP_FAIL/);
  assert(caught.details && caught.details.rollbackComplete === false, JSON.stringify(caught.details));
  assert(caught.details.rollbackErrors.some(msg => msg.includes('SYNTHETIC_ROLLBACK_FAIL')));
  assert(caught.details.previous, 'must retain previous backup path when rollback fails');
});

test('installer dedupes identical copies without archiving and refuses linked skill contents', () => {
  const home = temp(), outside = temp();
  const config = path.join(home, '.gemini/config');
  const loose = path.join(config, 'skills/dw-interaction');
  const source = path.join(__dirname, '../skills/dw-interaction');
  fs.cpSync(source, loose, { recursive: true });
  const args = ['--execute', '--dedupe-loose-skills'];
  const result = install(home, ...args);
  assert.strictEqual(result.status, 0, result.stderr);
  assert(!fs.existsSync(loose));
  assert(!fs.existsSync(path.join(config, 'skills-archive')));
  write(path.join(loose, 'SKILL.md'), 'keep');
  link(outside, path.join(loose, 'nested'));
  assert.notStrictEqual(install(home, ...args).status, 0);
  assert.strictEqual(fs.readFileSync(path.join(loose, 'SKILL.md'), 'utf8'), 'keep');
});

test('installer companion mode installs hooks/rules without duplicating skills and coexists with cc-switch', () => {
  const home = temp(), workspace = temp();
  const config = path.join(home, '.gemini/config');
  const target = path.join(config, 'plugins/development-workflow');
  const loose = path.join(config, 'skills');
  for (const id of router.SKILL_IDS) {
    write(path.join(loose, id, 'SKILL.md'), `---\nname: ${id}\n---\ncustom-${id}\n`);
  }
  fs.mkdirSync(path.join(home, '.cc-switch/skills'), { recursive: true });

  // Dry-run bundled mode hints companion coexistence when loose DW skills exist
  const bundledPreview = install(home);
  assert.strictEqual(bundledPreview.status, 0, bundledPreview.stderr);
  const bundledPlan = JSON.parse(bundledPreview.stdout);
  assert.strictEqual(bundledPlan.skillsMode, 'bundled');
  assert.strictEqual(bundledPlan.coexistingLooseSkills.length, router.SKILL_IDS.length);
  assert.match(bundledPlan.coexistenceHint || '', /--skills-mode companion/);

  // Combining companion with --dedupe-loose-skills must be refused
  const conflict = install(home, '--skills-mode', 'companion', '--dedupe-loose-skills', '--execute');
  assert.notStrictEqual(conflict.status, 0);
  assert.match(conflict.stdout + conflict.stderr, /Cannot combine/i);

  // Dry-run companion preview reports cc-switch and loose skills without touching disk
  const preview = install(home, '--skills-mode=companion', '--workspace', workspace);
  assert.strictEqual(preview.status, 0, preview.stderr);
  const previewPlan = JSON.parse(preview.stdout);
  assert.strictEqual(previewPlan.dryRun, true);
  assert.strictEqual(previewPlan.skillsMode, 'companion');
  assert.strictEqual(previewPlan.ccSwitchDetected, true);
  assert.strictEqual(previewPlan.coexistingLooseSkills.length, router.SKILL_IDS.length);
  assert.deepStrictEqual(previewPlan.missingLooseSkills, []);
  assert(!fs.existsSync(target));

  // Execute companion install: hooks, rules and manifests exist; skills/ and test/ are absent; loose skills untouched
  const res = install(home, '--execute', '--skills-mode', 'companion', '--workspace', workspace);
  assert.strictEqual(res.status, 0, res.stderr + res.stdout);
  const installedPlan = JSON.parse(res.stdout);
  assert.strictEqual(installedPlan.dryRun, false);
  assert.strictEqual(installedPlan.skillsMode, 'companion');
  assert(fs.existsSync(path.join(target, 'plugin.json')));
  assert(fs.existsSync(path.join(target, 'hooks.json')));
  assert(fs.existsSync(path.join(target, 'hooks/session-start.js')));
  assert(fs.existsSync(path.join(target, 'rules/development-workflow.md')));
  assert(!fs.existsSync(path.join(target, 'skills')), 'companion install must not duplicate skills/');
  assert(!fs.existsSync(path.join(target, 'test')), 'companion install must not copy test/');
  assert(!fs.existsSync(path.join(config, 'skills-archive')));
  for (const id of router.SKILL_IDS) {
    assert.match(fs.readFileSync(path.join(loose, id, 'SKILL.md'), 'utf8'), new RegExp(`custom-${id}`));
  }

  // tool-inventory in companion mode reports plugin + user skills cleanly without plugin-skill duplicates
  const inv = inventory.collectInventory({ home, projectDir: workspace, pluginRoot: target });
  assert(inv.antigravityPlugins.some(p => p.name === 'development-workflow'));
  const dwWritingMatches = inv.skills.filter(s => s.name === 'dw-writing');
  assert.strictEqual(dwWritingMatches.length, 1);
  assert.strictEqual(dwWritingMatches[0].source, 'antigravity-user');
});

test('installer retries transient Windows rename locks and leaves no empty archive on fresh install', () => {
  const installer = require('../skills/dw-tooling/scripts/install-antigravity-plugin');
  const home = temp();
  const customParent = path.join(home, 'fresh-plugins');
  const customTarget = path.join(customParent, 'development-workflow');
  const env = { ...process.env, HOME: home, USERPROFILE: home };

  // (a) renameSyncWithRetry retries transient EPERM/EBUSY errors and succeeds, while non-retryable errors throw immediately
  const origRename = fs.renameSync;
  let transientCalls = 0;
  try {
    fs.renameSync = () => {
      transientCalls += 1;
      if (transientCalls === 1) throw Object.assign(new Error('transient EPERM'), { code: 'EPERM' });
      if (transientCalls === 2) throw Object.assign(new Error('transient EBUSY'), { code: 'EBUSY' });
    };
    installer.renameSyncWithRetry('a', 'b', { attempts: 5, baseDelayMs: 1 });
    assert.strictEqual(transientCalls, 3);

    let fatalCalls = 0;
    fs.renameSync = () => {
      fatalCalls += 1;
      throw Object.assign(new Error('fatal ENOENT'), { code: 'ENOENT' });
    };
    assert.throws(
      () => installer.renameSyncWithRetry('a', 'b', { attempts: 5, baseDelayMs: 1 }),
      /fatal ENOENT/,
    );
    assert.strictEqual(fatalCalls, 1);
  } finally {
    fs.renameSync = origRename;
  }

  // (b) Fresh install (replace: false) leaves no leftover <parent>-archive directory
  const fresh = installer.run({ target: customTarget, dryRun: false, dedupe: false, skillsMode: 'companion' }, env);
  assert.strictEqual(fresh.replace, false);
  assert.strictEqual(fs.existsSync(customTarget), true);
  assert.strictEqual(fs.existsSync(customParent + '-archive'), false, 'fresh install must not leave an empty archive directory');
  assert.deepStrictEqual(fs.readdirSync(customParent), ['development-workflow']);
});

test('installer falls back to verified in-place sync and rollback when subdirectory watchers lock target rename', () => {
  const installer = require('../skills/dw-tooling/scripts/install-antigravity-plugin');
  const home = temp();
  const customParent = path.join(home, 'watched-plugins');
  const customTarget = path.join(customParent, 'development-workflow');
  const env = { ...process.env, HOME: home, USERPROFILE: home };

  // Initial install (bundled), then mutate a tracked file and add an obsolete file
  installer.run({ target: customTarget, dryRun: false, dedupe: false, skillsMode: 'bundled' }, env);
  write(path.join(customTarget, 'hooks/session-start.js'), '// stale-v0\n');
  write(path.join(customTarget, 'hooks/obsolete-helper.js'), '// remove-me\n');

  // Hold a live subdirectory watcher on rules/ (blocks parent rename with EPERM on Windows);
  // also wrap fs.renameSync so POSIX platforms deterministically exercise the same EPERM path.
  const subWatcher = fs.watch(path.join(customTarget, 'rules'), () => {});
  const origRename = fs.renameSync;
  try {
    fs.renameSync = function watchedRename(src, dst) {
      if (path.resolve(src) === path.resolve(customTarget)) {
        throw Object.assign(new Error(`EPERM: directory locked, rename '${src}' -> '${dst}'`), { code: 'EPERM' });
      }
      return origRename.call(this, src, dst);
    };

    // (a) Upgrade bundled -> companion in place under active subdirectory watcher lock
    const upgraded = installer.run({ target: customTarget, dryRun: false, dedupe: false, skillsMode: 'companion' }, env);
    assert.strictEqual(upgraded.replace, true);
    assert(upgraded.previous && fs.existsSync(upgraded.previous), 'expected verified previous backup in archive');
    assert.strictEqual(fs.readFileSync(path.join(upgraded.previous, 'hooks/session-start.js'), 'utf8'), '// stale-v0\n');
    assert(fs.existsSync(path.join(upgraded.previous, 'hooks/obsolete-helper.js')));
    assert.strictEqual(
      fs.readFileSync(path.join(customTarget, 'hooks/session-start.js'), 'utf8'),
      fs.readFileSync(path.resolve(__dirname, '../hooks/session-start.js'), 'utf8'),
    );
    assert(!fs.existsSync(path.join(customTarget, 'hooks/obsolete-helper.js')), 'obsolete file must be pruned');
    assert(!fs.existsSync(path.join(customTarget, 'skills')), 'obsolete skills/ tree must be pruned in companion mode');

    // (b) Rollback restores previous target contents cleanly if post-sync workspace manifest swap fails
    write(path.join(customTarget, 'hooks/session-start.js'), '// pre-failure-sentinel\n');
    const wsRollback = temp();
    const wsManifest = path.join(wsRollback, '.agents/plugins.json');
    write(wsManifest, JSON.stringify({ entries: [] }));
    fs.renameSync = function failingManifestRename(src, dst) {
      if (path.resolve(src) === path.resolve(customTarget)) {
        throw Object.assign(new Error(`EPERM: directory locked, rename '${src}' -> '${dst}'`), { code: 'EPERM' });
      }
      if (path.resolve(dst) === path.resolve(wsManifest)) {
        throw new Error('SYNTHETIC_MANIFEST_SWAP_FAIL');
      }
      return origRename.call(this, src, dst);
    };
    let rollbackErr = null;
    try {
      installer.run({ target: customTarget, workspace: wsRollback, dryRun: false, dedupe: false, skillsMode: 'companion' }, env);
    } catch (err) {
      rollbackErr = err;
    }
    assert(rollbackErr && /SYNTHETIC_MANIFEST_SWAP_FAIL/.test(rollbackErr.message));
    assert.strictEqual(rollbackErr.details?.installed, false);
    assert.strictEqual(rollbackErr.details?.rollbackComplete, true);
    assert.strictEqual(fs.readFileSync(path.join(customTarget, 'hooks/session-start.js'), 'utf8'), '// pre-failure-sentinel\n');
  } finally {
    fs.renameSync = origRename;
    subWatcher.close();
  }
});

let failures = 0;
try {
  for (const { name, fn } of tests) {
    try { fn(); console.log(`ok - ${name}`); }
    catch (error) { failures += 1; console.error(`not ok - ${name}\n${error.stack}`); }
  }
} finally {
  for (const root of roots) {
    const relative = path.relative(path.resolve(os.tmpdir()), path.resolve(root));
    assert(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    fs.rmSync(root, { recursive: true, force: true });
  }
}
console.log(`${tests.length - failures}/${tests.length} tests passed`);
if (failures) process.exitCode = 1;
