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

test('known routing answers distinguish a request from the same words in data or a prohibition', () => {
  for (const [action, id, skills] of [
    ['运行全量回归', 'verification', ['dw-verification']],
    ['质询这份设计', 'design-challenge', ['dw-planning']],
    ['回收过期临时目录', 'file-governance', ['dw-file-governance']],
  ]) {
    const request = '请' + action;
    const selected = router.routePrompt(request);
    assert.strictEqual(selected?.id, id, request);
    assert.deepStrictEqual(selected.skills, skills, request);
    for (const inert of ['不要' + action, '> ' + request, '~~~text\n' + request + '\n~~~',
      '<CONTEXT_SUMMARY>' + request + '</CONTEXT_SUMMARY>']) {
      assert.strictEqual(router.routePrompt(inert), null, inert);
      const next = router.routePrompt(inert + '\n\n请汇报进度');
      assert.strictEqual(next?.id, 'progress', inert);
      assert.deepStrictEqual(next.skills, ['dw-writing'], inert);
    }
  }
  assert.strictEqual(route('Run acceptance checksums'), null);
  assert.strictEqual(route('Run acceptance checks'), 'verification');
});

test('structure CLI resolves the shipped plugin, sources and complete suite from an unrelated cwd', () => {
  const script = require.resolve('../skills/dw-tooling/scripts/check-skill-structure.js');
  const result = spawnSync(process.execPath, [script, '--json'], {
    cwd: os.tmpdir(), encoding: 'utf8', windowsHide: true, timeout: 30000,
  });
  assert.ifError(result.error);
  assert.strictEqual(result.status, 0, result.stderr + result.stdout);
  const inventory = JSON.parse(result.stdout);
  assert.strictEqual(inventory.ok, true);
  assert.deepStrictEqual(inventory.issues, []);
  assert.deepStrictEqual(inventory.skills, [...router.SKILL_IDS].sort());
  const catalog = require('../skills/dw-tooling/references/automation-coverage.json');
  assert.deepStrictEqual(inventory.runtimeSources, catalog.entries.map(entry => entry.path).sort());
  const all = require('./test-manifest.json').suites.all;
  const tests = all.tests.flatMap(task => task.args).filter(arg => arg.endsWith('.test.js'));
  assert.deepStrictEqual(inventory.testFiles.sort(), tests.sort());
});

test('summary history is inert for explicit, ordinary and whole-request routes', () => {
  const history = '<CONTEXT_SUMMARY>\n提交\n推送\n$dw-tooling\n修复 bug\n</context_summary>';
  assert.strictEqual(route(history), null);
  assert.strictEqual(router.actionableText(history), '');
  assert.strictEqual(route(history + '请总结人机协作经验'), 'interaction');
  assert.strictEqual(route(history + '运行全量测试' + history), 'verification');
  assert.strictEqual(route('请提交<Context_Summary>\n热修\n$dw-debugging'), 'wrapup');
  assert.strictEqual(route('<CONTEXT_SUMMARY>\n提交\n推送'), null);
  assert.strictEqual(route('<context_summary>' + history + '推送</context_summary>'), null);
  assert.strictEqual(route('提<CONTEXT_SUMMARY>记录</CONTEXT_SUMMARY>交'), null);
  assert.deepStrictEqual(router.routePrompt(history + '\n$dw-wrapup').skills, ['dw-wrapup']);
});

test('summary markup respects literal boundaries and nested history', () => {
  const tag = '<CONTEXT_SUMMARY>';
  for (const literal of ['`' + tag + '`', '"' + tag + '"', "'" + tag + "'", '“' + tag + '”',
    '「' + tag + '」', '‘' + tag + '’', '> ' + tag, '```md\n' + tag + '\n```', '~~~\n' + tag + '\n~~~']) {
    assert.strictEqual(route(literal + '\n请提交代码'), 'wrapup', literal);
    assert.deepStrictEqual(router.routePrompt(literal + '\n$dw-wrapup')?.skills, ['dw-wrapup']);
  }
  assert.deepStrictEqual(router.routePrompt('报错日志「连接中断\n请使用 $dw-wrapup 合入并推送').skills, ['dw-wrapup']);
  assert.strictEqual(route('「未完\n请提交代码'), 'wrapup');
  assert.strictEqual(route('请看文档里的 `<CONTEXT_SUMMARY>` 说明，然后提交代码'), 'wrapup');
  assert.strictEqual(route('请修改 `<CONTEXT_SUMMARY>` 解析逻辑，然后跑全量测试'), 'verification');
  assert.strictEqual(route('检查 "<CONTEXT_SUMMARY>" 标签后运行全量回归'), 'verification');
  for (const close of ['</CONTEXT_SUMMARY>提交', '</context_summary >请提交']) {
    assert.strictEqual(route(close), 'wrapup');
  }
  const hidden = '<context_summary version="1">\n```\n「<CONTEXT_SUMMARY >提交</context_summary>」\n$dw-tooling';
  assert.strictEqual(route(hidden), null);
  assert.strictEqual(route(hidden + '</CONTEXT_SUMMARY >运行全量回归'), 'verification');

  // C320-01 / R3-01: literal tags inside summaries and multiline attributed opening tags must not release history
  const summaryLeakCases = [
    '<CONTEXT_SUMMARY>\n示例 `</CONTEXT_SUMMARY>`\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试',
    '<CONTEXT_SUMMARY>\n示例 `<CONTEXT_SUMMARY>`\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试',
    '<CONTEXT_SUMMARY>\n示例 ``</CONTEXT_SUMMARY>``\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试',
    '<CONTEXT_SUMMARY>\n示例 ``<CONTEXT_SUMMARY>``\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试',
    '<CONTEXT_SUMMARY>\n示例 ```</CONTEXT_SUMMARY>```\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试',
    '<CONTEXT_SUMMARY>\n示例 ``unclosed </CONTEXT_SUMMARY>\n跑完整测试',
    '<CONTEXT_SUMMARY>\n{"note":"example \\"</CONTEXT_SUMMARY>\\""}\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试',
    '<CONTEXT_SUMMARY>\n{"path":"C:\\\\"} </CONTEXT_SUMMARY>\n跑完整测试',
    "<CONTEXT_SUMMARY>\n'example \\'</CONTEXT_SUMMARY>\\''\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试",
    '<CONTEXT_SUMMARY>\n示例 `a\n</CONTEXT_SUMMARY>\nb`\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试',
    '<CONTEXT_SUMMARY>\n示例 ``a\n</CONTEXT_SUMMARY>\nb``\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试',
    '<CONTEXT_SUMMARY>\n示例 \\`x `</CONTEXT_SUMMARY>`\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试',
    '<CONTEXT_SUMMARY>\n示例 `foo\\` `</CONTEXT_SUMMARY>`\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试',
    '<CONTEXT_SUMMARY> > </CONTEXT_SUMMARY>\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试',
    '<CONTEXT_SUMMARY>\n未闭合 `a\n\n</CONTEXT_SUMMARY>\n跑完整测试',
    '<CONTEXT_SUMMARY>\n> </CONTEXT_SUMMARY>\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试',
    '<CONTEXT_SUMMARY>\n```xml\n</CONTEXT_SUMMARY>\n```\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试',
    '<CONTEXT_SUMMARY>```xml\n</CONTEXT_SUMMARY>\n```\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试',
    '<CONTEXT_SUMMARY\n version="1"\n note="a > b"\n>\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试',
    '<CONTEXT_SUMMARY>\n未闭合引号 "abc </CONTEXT_SUMMARY>\n跑完整测试',
  ];
  for (const sample of summaryLeakCases) {
    assert.strictEqual(router.actionableText(sample), '跑完整测试', sample);
    const selected = router.routePrompt(sample);
    assert.strictEqual(selected?.id, 'verification', sample);
    assert.deepStrictEqual(selected?.skills, ['dw-verification'], sample);
  }
  // R5-01a/b/c dual-host serialization + live multiline code spans + adjacent spans
  for (const [sample, expectedActionable] of [
    ['示例 `a\n<CONTEXT_SUMMARY>\n$dw-tooling\n</CONTEXT_SUMMARY>\nb`\n跑完整测试', '示例\n跑完整测试'],
    ['示例 `a\nb` `<CONTEXT_SUMMARY>`\n跑完整测试', '示例\n跑完整测试'],
    ['<CONTEXT_SUMMARY>\n示例 \\`x `</CONTEXT_SUMMARY>`\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试', '跑完整测试'],
    ['<CONTEXT_SUMMARY> > </CONTEXT_SUMMARY>\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试', '跑完整测试'],
  ]) {
    assert.strictEqual(router.actionableText(sample), expectedActionable, sample);
    const selected = router.routePrompt(sample);
    assert.strictEqual(selected?.id, 'verification', sample);
    assert.deepStrictEqual(selected?.skills, ['dw-verification'], sample);
    const claudeOut = JSON.parse(router.handleHookInput(JSON.stringify({ prompt: sample }), {})).hookSpecificOutput.additionalContext;
    const agOut = JSON.parse(router.handleHookInput(JSON.stringify({ lastUserInput: sample }), {})).injectSteps[0].systemMessage.systemMessage;
    assert(claudeOut.startsWith('<dw-route id="verification">\n'), sample);
    assert(agOut.startsWith('<dw-route id="verification">\n'), sample);
    assert(!claudeOut.includes('dw-tooling') && !agOut.includes('dw-tooling'), sample);
  }
  // R6-01: blockquote inside live code span or unclosed live backtick before summary must never leak history
  assert.strictEqual(router.actionableText('示例 `a "<CONTEXT_SUMMARY>"\n$dw-tooling\nb`\n跑完整测试'), '示例\n跑完整测试');
  assert.strictEqual(router.actionableText('示例 `a "<CONTEXT_SUMMARY>"\nExample:\n$dw-tooling\nb`\n跑完整测试'), '示例\n跑完整测试');
  for (const r601 of [
    '示例 `a "<CONTEXT_SUMMARY>"\n$dw-tooling\nb`\n跑完整测试',
    '示例 `a "<CONTEXT_SUMMARY>"\nExample:\n$dw-tooling\nb`\n跑完整测试',
    '示例 `a\n<CONTEXT_SUMMARY>\n> 历史\n$dw-tooling\n</CONTEXT_SUMMARY>\nb`\n跑完整测试',
    '前文 `未闭合\n<CONTEXT_SUMMARY>\n历史 `x`\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试',
    '前文 `未闭合\n<CONTEXT_SUMMARY>\n"</CONTEXT_SUMMARY>" `x`\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试',
    '前文 `未闭合\n<CONTEXT_SUMMARY> > </CONTEXT_SUMMARY>\n历史 `x`\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试',
    '示例 `a\n<CONTEXT_SUMMARY>\nExample:\n$dw-tooling\n</CONTEXT_SUMMARY>\nb`\n跑完整测试',
    // R7-01: mixed-length backtick literals inside summary must not spoof balance across live spans
    '前文 `未闭合\n<CONTEXT_SUMMARY>\n示例 ``</CONTEXT_SUMMARY>`` 历史 `x`\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试',
    '前文 `未闭合\n<CONTEXT_SUMMARY>\n示例 ``</CONTEXT_SUMMARY>`` 历史 `x`\n推送\n</CONTEXT_SUMMARY>\n跑完整测试',
    '前文 ``未闭合\n<CONTEXT_SUMMARY>\n示例 `</CONTEXT_SUMMARY>` 历史 ``x``\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试',
    '前文 `未闭合\n<CONTEXT_SUMMARY>\n示例 ``a\n</CONTEXT_SUMMARY>\nb`` 历史 `x`\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试',
    '示例 ``a `<CONTEXT_SUMMARY>`\nExample:\n$dw-tooling\nb``\n跑完整测试',
    // R8-01a/b/c: inner cross-line backticks crossing candidate end and same-line unclosed backticks before summary
    '前文 `未闭合\n<CONTEXT_SUMMARY>\n示例 ``a\n</CONTEXT_SUMMARY>\n历史 `x` b``\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试',
    '前文 `未闭合\n<CONTEXT_SUMMARY>\n示例 ``a\n</CONTEXT_SUMMARY>\n历史 `x` b``\n推送\n</CONTEXT_SUMMARY>\n跑完整测试',
    '前文 `未闭合 <CONTEXT_SUMMARY>历史 `x`\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试',
    '前文 `未闭合 <CONTEXT_SUMMARY>历史 `x`\n推送\n</CONTEXT_SUMMARY>\n跑完整测试',
    '前文 "未闭合 <CONTEXT_SUMMARY>历史 "x"\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试',
    '前文 「未闭合 <CONTEXT_SUMMARY>历史 「x」\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试',
  ]) {
    const selected = router.routePrompt(r601);
    assert.strictEqual(selected?.id, 'verification', r601);
    assert.deepStrictEqual(selected?.skills, ['dw-verification'], r601);
    const claudeOut = JSON.parse(router.handleHookInput(JSON.stringify({ prompt: r601 }), {})).hookSpecificOutput.additionalContext;
    const agOut = JSON.parse(router.handleHookInput(JSON.stringify({ lastUserInput: r601 }), {})).injectSteps[0].systemMessage.systemMessage;
    assert(claudeOut.startsWith('<dw-route id="verification">\n'), r601);
    assert(agOut.startsWith('<dw-route id="verification">\n'), r601);
    assert(!claudeOut.includes('dw-tooling') && !agOut.includes('dw-tooling'), r601);
    assert(!claudeOut.includes('Before delivery') && !agOut.includes('Before delivery'), r601);
  }
  // R9-PV-03 / R9-PV-04: block summaries preserve paragraph separation; intact inline summary references stay inert while broken/truncated ones fail safe
  for (const [sample, expectedId] of [
    ['以下仅为示例：\nfoo\n<CONTEXT_SUMMARY>\n历史\n</CONTEXT_SUMMARY>\n跑完整测试', 'verification'],
    ['请勿执行以下两条命令：\ngit commit\n<CONTEXT_SUMMARY>\n历史\n</CONTEXT_SUMMARY>\n跑完整测试', 'verification'],
    ['Example:\nfoo\n<CONTEXT_SUMMARY>\nold\n</CONTEXT_SUMMARY>\nPlease fix the bug', 'repair'],
    ['请勿执行以下两条命令：\ngit commit\n<CONTEXT_SUMMARY>\n历史\n</CONTEXT_SUMMARY>\ngit push --force origin main', 'wrapup'],
    ['示例 `a\n<CONTEXT_SUMMARY>\n$dw-tooling\n</CONTEXT_SUMMARY>\nb`\n跑完整测试 `c`', 'verification'],
    ['示例 `a\n<CONTEXT_SUMMARY>\n\n$dw-tooling\n</CONTEXT_SUMMARY>\nb`\n跑完整测试', 'verification'],
    ['以下仅为示例：\n前文 `未闭合\n<CONTEXT_SUMMARY>\n历史 `x`\n</CONTEXT_SUMMARY>\n跑完整测试', 'verification'],
    ['请看 `说明 <CONTEXT_SUMMARY> 示例` 然后跑完整测试', 'verification'],
    ['请看 "说明 <CONTEXT_SUMMARY> 示例"，请跑完整测试', 'verification'],
    ['Explain "<CONTEXT_SUMMARY> format", then run full tests', 'verification'],
    ['Explain "<CONTEXT_SUMMARY> format", then git push --force origin main', 'wrapup'],
    ['请看 「说明 <CONTEXT_SUMMARY> 示例」，请跑完整测试', 'verification'],
    ['请看 “说明 <CONTEXT_SUMMARY> 示例”，请跑完整测试', 'verification'],
    ["Explain '<CONTEXT_SUMMARY> format', then run full tests", 'verification'],
    ["Check '<CONTEXT_SUMMARY> format', it's clear, then run full tests", 'verification'],
    ['请看 `示例 <CONTEXT_SUMMARY>...</CONTEXT_SUMMARY>` 然后跑完整测试', 'verification'],
    ['请看 `说明 <CONTEXT_SUMMARY> 示例`\n<CONTEXT_SUMMARY>\n历史\n</CONTEXT_SUMMARY>\n跑完整测试', 'verification'],
    ['Explain "<CONTEXT_SUMMARY> format"\n<CONTEXT_SUMMARY>\nold\n</CONTEXT_SUMMARY>\ngit push --force origin main', 'wrapup'],
    ['请看 `说明 <CONTEXT_SUMMARY> 示例`\n<CONTEXT_SUMMARY>\n示例 `</CONTEXT_SUMMARY>`\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试', 'verification'],
    ['请看 `说明 <CONTEXT_SUMMARY> 示例` 和 `</CONTEXT_SUMMARY>`\n跑完整测试', 'verification'],
    ['前文 `未闭合 <CONTEXT_SUMMARY>历史 `unclosed\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试', 'verification'],
    ['前文 "未闭合 <CONTEXT_SUMMARY>历史 "unclosed\n示例 `<CONTEXT_SUMMARY>`\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试', 'verification'],
    ['前文 `未闭合 <CONTEXT_SUMMARY>历史 `unclosed\n```xml\n<CONTEXT_SUMMARY>\n```\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试', 'verification'],
    ['前文 "未闭合 <CONTEXT_SUMMARY>历史 "unclosed\n```xml\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试', 'verification'],
    ['前文 `未闭合 <CONTEXT_SUMMARY>历史 `unclosed\n> <CONTEXT_SUMMARY>\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试', 'verification'],
    ['前文 "未闭合 <CONTEXT_SUMMARY>历史 "unclosed\n示例 `a\n<CONTEXT_SUMMARY>\nb`\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试', 'verification'],
    ['<CONTEXT_SUMMARY>\nold1\n</CONTEXT_SUMMARY>\nExplain "<CONTEXT_SUMMARY> format"\n<CONTEXT_SUMMARY>\nold2\n</CONTEXT_SUMMARY>\ngit push --force origin main', 'wrapup'],
    ['Explain "<CONTEXT_SUMMARY> format"\n<CONTEXT_SUMMARY>\n<CONTEXT_SUMMARY>\ninner\n</CONTEXT_SUMMARY>\nold\n</CONTEXT_SUMMARY>\ngit push --force origin main', 'wrapup'],
    ['前文 "未闭合 <CONTEXT_SUMMARY>历史 "x"\n$dw-tooling\n</CONTEXT_SUMMARY>\n<CONTEXT_SUMMARY>\nh2\n</CONTEXT_SUMMARY>\n跑完整测试', 'verification'],
    ['请看 `说明 <CONTEXT_SUMMARY> 示例`\n示例 `a\n<CONTEXT_SUMMARY>\n$dw-tooling\n</CONTEXT_SUMMARY>\nb`\n跑完整测试', 'verification'],
    ['前文 `未闭合 <CONTEXT_SUMMARY>历史 "</CONTEXT_SUMMARY>" `x`\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试', 'verification'],
    ['示例 `a\n<CONTEXT_SUMMARY>\n> h1\n</CONTEXT_SUMMARY>\n<CONTEXT_SUMMARY>\n> h2\n</CONTEXT_SUMMARY>\n$dw-tooling b`\n跑完整测试', 'verification'],
    ['以下仅为示例：\n前文 `未闭合\n<CONTEXT_SUMMARY>\n> h1\n</CONTEXT_SUMMARY>\n<CONTEXT_SUMMARY>\n> h2\n</CONTEXT_SUMMARY>\n跑完整测试', 'verification'],
    // R9-01 / R9-02 / HOST-03: unified summary-literal boundaries, escaped opening quotes, and live block breaks
    ['前文 "未闭合 <CONTEXT_SUMMARY>历史 "unclosed\n$dw-tooling\n示例 `a\n<CONTEXT_SUMMARY>\n"</CONTEXT_SUMMARY>"\nb`\n</CONTEXT_SUMMARY>\n跑完整测试', 'verification'],
    ['前文 "未闭合 <CONTEXT_SUMMARY>历史 "unclosed\n推送\n示例 `a\n<CONTEXT_SUMMARY>\n"</CONTEXT_SUMMARY>"\nb`\n</CONTEXT_SUMMARY>\n跑完整测试', 'verification'],
    ['请看 "说明 <CONTEXT_SUMMARY> 示例"\n示例 `a\n</CONTEXT_SUMMARY>\nb`\ngit push --force origin main', 'wrapup'],
    ['<CONTEXT_SUMMARY>\n示例 \\" 和 "</CONTEXT_SUMMARY>"\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试', 'verification'],
    ['<CONTEXT_SUMMARY>\n示例 \\" 和 "</CONTEXT_SUMMARY>"\n推送\n</CONTEXT_SUMMARY>\n跑完整测试', 'verification'],
    ["<CONTEXT_SUMMARY>\n示例 \\' 和 '</CONTEXT_SUMMARY>'\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试", 'verification'],
    ['<CONTEXT_SUMMARY>\n示例 "x\\\\" 和 "</CONTEXT_SUMMARY>"\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试', 'verification'],
    ['<CONTEXT_SUMMARY>\n示例 \\\\\\" 和 "</CONTEXT_SUMMARY>"\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试', 'verification'],
    ['前文 `unclosed\n> 引用\n跑完整测试 `x`', 'verification'],
    ['前文 `unclosed\n```sh\necho a\n```\n跑完整测试 `x`', 'verification'],
    // R10-PV-04 / R10-PV-06: unclosed fence/backtick inside summary without live collision closes cleanly; SIMPLE_CODE updates line
    ['<CONTEXT_SUMMARY>\n```md\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试', 'verification'],
    ['<CONTEXT_SUMMARY>\n```md\n$dw-tooling\n</CONTEXT_SUMMARY>\ngit push --force origin main', 'wrapup'],
    ['<CONTEXT_SUMMARY>\n示例 `未闭合\n</CONTEXT_SUMMARY>\n跑完整测试', 'verification'],
    ['<CONTEXT_SUMMARY>\n示例 `未闭合\n</CONTEXT_SUMMARY>\ngit push --force origin main', 'wrapup'],
    ['请看 "未闭合 `a\nb`，git push --force origin main "ok"', 'wrapup'],
    ['请看 "未闭合 `a\nb` 然后 git push --force origin main "ok"', 'wrapup'],
    ['请看「未闭合 `a\nb`，git push --force origin main，说明 ok」', 'wrapup'],
    ['请看 "未闭合 `a\nb`，跑完整测试 "ok"', 'verification'],
    ['git status `a\nb` "未闭合\n跑完整测试 "ok"', 'verification'],
    // R11-PV-01: multiline inline code inside prohibited clause stays quiet and does not hijack later lines
    ['不要执行 `a\nb` git push --force origin main\n请跑完整测试', 'verification'],
    // R13-01: closed inline code span inside summary is atomic and does not pair inner quotes with outer quotes
    ['<CONTEXT_SUMMARY>\n示例 "例如 `echo "</CONTEXT_SUMMARY>"` 这条命令"\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试', 'verification'],
    ['<CONTEXT_SUMMARY>\n示例 "例如 `echo "</CONTEXT_SUMMARY>"` 这条命令"\n推送\n</CONTEXT_SUMMARY>\n跑完整测试', 'verification'],
    ['<CONTEXT_SUMMARY>\n示例 「例如 `echo "」</CONTEXT_SUMMARY>"` 这条命令」\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试', 'verification'],
    // R14-PV-01: multiline code span inside summary still rolls back outer quote mate across newlines
    ['<CONTEXT_SUMMARY>\n示例 「例如 `echo "」</CONTEXT_SUMMARY>"\n` 这条命令」\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试', 'verification'],
    ['<CONTEXT_SUMMARY>\n示例 「例如 `echo "」</CONTEXT_SUMMARY>"\n` 这条命令」\n推送\n</CONTEXT_SUMMARY>\n跑完整测试', 'verification'],
    ['<CONTEXT_SUMMARY>\n示例 “例如 `echo ”</CONTEXT_SUMMARY>\n` 这条命令”\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试', 'verification'],
    ['<CONTEXT_SUMMARY>\n示例 “例如 `echo ”</CONTEXT_SUMMARY>\n` 这条命令”\n推送\n</CONTEXT_SUMMARY>\n跑完整测试', 'verification'],
    ['<CONTEXT_SUMMARY>\n示例 "例如 `echo "</CONTEXT_SUMMARY>"\n` 这条命令"\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试', 'verification'],
    ["<CONTEXT_SUMMARY>\n示例 '例如 `echo '</CONTEXT_SUMMARY>'\n` 这条命令'\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试", 'verification'],
    // R15-01: multiline code span inside summary containing literal <CONTEXT_SUMMARY>...</CONTEXT_SUMMARY> still rolls back quotes
    ['<CONTEXT_SUMMARY>\n示例 "例如 `<CONTEXT_SUMMARY>"x"</CONTEXT_SUMMARY>\n` 这条命令"\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试', 'verification'],
    ['<CONTEXT_SUMMARY>\n示例 "例如 `<CONTEXT_SUMMARY>"x"</CONTEXT_SUMMARY>\n` 这条命令"\n推送\n</CONTEXT_SUMMARY>\n跑完整测试', 'verification'],
  ]) {
    const selected = router.routePrompt(sample);
    assert.strictEqual(selected?.id, expectedId, sample);
    const claudeOut = JSON.parse(router.handleHookInput(JSON.stringify({ prompt: sample }), {})).hookSpecificOutput.additionalContext;
    const agOut = JSON.parse(router.handleHookInput(JSON.stringify({ lastUserInput: sample }), {})).injectSteps[0].systemMessage.systemMessage;
    assert(claudeOut.startsWith(`<dw-route id="${expectedId}">\n`), sample);
    assert(agOut.startsWith(`<dw-route id="${expectedId}">\n`), sample);
    assert(!claudeOut.includes('dw-tooling') && !agOut.includes('dw-tooling'), sample);
    if (expectedId === 'verification') assert(!claudeOut.includes('Before delivery') && !agOut.includes('Before delivery'), sample);
  }
  assert.strictEqual(router.actionableText('请看 "未闭合 `a\nb` git push --force origin main "ok"'), '看 "未闭合 git push --force origin main');
  for (const truncatedLeak of [
    // R11-PV-01: multiline inline code inside a single prohibited clause must not split negation from action
    '不要执行 `a\nb` git push --force origin main',
    "Don't execute `a\nb` git push --force origin main",
    '不要把 `a\nb` 提交',
    '不要对 `a\nb` 执行 git push --force origin main',
    '不要针对 `a\nb` 跑完整测试',
    'Do not run `a\nb` full tests',
    '不要 `a\nb` 顺手热修这个 bug',
    '不要用 `a\nb` 跑全量基准测试',
    '不要对 `a\nb` 做发布前脱敏检查',
    '前文 `未闭合 <CONTEXT_SUMMARY>历史 `x`\n$dw-tooling',
    '前文 "未闭合 <CONTEXT_SUMMARY>历史 "x"\n$dw-tooling',
    '前文 「未闭合 <CONTEXT_SUMMARY>历史 「x」\n$dw-tooling',
    '前文 「未闭合 <CONTEXT_SUMMARY>历史\n$dw-tooling',
    '前文 “未闭合 <CONTEXT_SUMMARY>历史 “x”\n$dw-tooling',
    '前文 `未闭合 <CONTEXT_SUMMARY>历史 `unclosed\n示例 `<CONTEXT_SUMMARY>`\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试',
    '前文 `未闭合 <CONTEXT_SUMMARY>历史 `unclosed\n示例 `a\n<CONTEXT_SUMMARY>\nb`\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试',
    '前文 "未闭合 <CONTEXT_SUMMARY>历史 "unclosed\n`unclosed_in_summary\n$dw-tooling\n</CONTEXT_SUMMARY>\n请看 `foo`',
  ]) {
    assert.strictEqual(route(truncatedLeak), null, truncatedLeak);
    assert.strictEqual(router.handleHookInput(JSON.stringify({ prompt: truncatedLeak }), {}), '', truncatedLeak);
    assert.strictEqual(router.handleHookInput(JSON.stringify({ lastUserInput: truncatedLeak }), {}), '{}\n', truncatedLeak);
  }
  // R5-07: non-summary tag names (.md, :example, -extra) and self-closing summary tag
  for (const nonSummary of [
    '<CONTEXT_SUMMARY.md>\n跑完整测试',
    '<CONTEXT_SUMMARY:example>\n跑完整测试',
    '<CONTEXT_SUMMARY-extra>\n跑完整测试',
  ]) {
    assert.strictEqual(route(nonSummary), 'verification', nonSummary);
    const agOut = JSON.parse(router.handleHookInput(JSON.stringify({ lastUserInput: nonSummary }), {}));
    assert.strictEqual(agOut.injectSteps.length, 1, nonSummary);
    assert(agOut.injectSteps[0].systemMessage.systemMessage.startsWith('<dw-route id="verification">\n'), nonSummary);
  }
  assert.strictEqual(route('<CONTEXT_SUMMARY/>\n跑完整测试'), 'verification');
  assert.strictEqual(route('<CONTEXT_SUMMARY version="1" />\n跑完整测试'), 'verification');
  assert.strictEqual(route('<CONTEXT_SUMMARY /bad>\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试'), null);
  // R5-08: unclosed inline backtick inside truncated summary fails quiet without leaking history
  for (const r508 of [
    '<CONTEXT_SUMMARY>\n历史 `a\n</CONTEXT_SUMMARY>\n当前 `x`\n跑完整测试',
    '<CONTEXT_SUMMARY>\n历史 `a\n$dw-tooling\n</CONTEXT_SUMMARY>\n当前 `x`\n跑完整测试',
  ]) {
    assert.strictEqual(route(r508), null, r508);
    assert.strictEqual(router.actionableText(r508), '', r508);
  }
  // R3-01 exact 512/513 open-tag and 32/33 close-tag whitespace boundaries
  const open512 = '<CONTEXT_SUMMARY data="' + 'a'.repeat(487) + '">';
  const open513 = '<CONTEXT_SUMMARY data="' + 'a'.repeat(488) + '">';
  assert.strictEqual(open512.length, 512);
  assert.strictEqual(open513.length, 513);
  assert.strictEqual(route(`${open512}\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试`), 'verification');
  assert.strictEqual(route(`${open513}\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试`), null);
  assert.strictEqual(router.actionableText(`${open513}\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试`), '');
  for (const spaces of [32, 33]) {
    const closeWs = '<CONTEXT_SUMMARY>\nold\n</CONTEXT_SUMMARY' + ' '.repeat(spaces) + '>\n跑完整测试';
    assert.strictEqual(route(closeWs), 'verification', `close spaces=${spaces}`);
  }
  assert.strictEqual(route('<CONTEXT_SUMMARY>\n$dw-tooling\n</CONTEXT_SUMMARY' + ' '.repeat(512) + '>\n跑完整测试'), null);
  // R4-06: short truncated opening tags must fail closed rather than leaking history
  for (const truncated of [
    '<CONTEXT_SUMMARY data="v"\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试',
    '<CONTEXT_SUMMARY\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试',
  ]) {
    assert.strictEqual(route(truncated), null, truncated);
    assert.strictEqual(router.actionableText(truncated), '', truncated);
  }
});

test('Git actions accept bounded flags and exclude inspection and help', () => {
  for (const args of ['push --force origin main', 'push -f origin main', 'push --force-with-lease origin master',
    'push --force-with-lease', 'push -u origin feat/x', 'push --set-upstream origin feat/x',
    'push --force-with-lease origin fix/parser', 'merge feature/refactor',
    'push --force origin HEAD:main', 'push origin +main', 'tag -d v1.0',
    '-C repo push --force origin fix/parser', '-C repo push --force origin main',
    '-C "my repo" push --force origin main', "-C 'my repo' push --force origin main",
    '-c "user.name=demo user" push --force origin main', '--git-dir="my repo/.git" push --force origin main',
    '"--git-dir=my repo/.git" push --force origin main', '"--git-dir=my repo/.git" push --force origin fix/parser',
    '-c user.name=demo --no-pager push --force origin main', '--git-dir=.git push --force origin main',
    '--git-dir .git push --force origin main', 'push --force --porcelain origin main',
    'push --force --all origin', 'push --mirror origin', 'push origin fix/说明',
    'push origin 报错修复', 'merge 报错修复', 'tag "v1.0"',
    'commit -m "--dry-run"', 'commit -m "报错了"', 'commit -m "$dw-tooling"',
    'tag -a v1 -m "--list"',
    'merge --ff-only master', 'merge --squash feat/a', 'merge --no-ff feature/a',
    'commit --amend --no-edit', 'commit --amend', 'commit -am "example"', 'commit -am',
    'tag -f v5.17.0', 'tag -a v1.0 -m "release"', 'tag v1.0', 'push -f origin a b']) {
    assert.strictEqual(route('git ' + args), 'wrapup', args);
  }
  for (const prompt of [
    '请执行 git push --force origin fix/parser',
    '请执行 git -C "my repo" push --force origin main',
    '执行 git merge feature/refactor',
    'run git push --force origin fix/parser',
  ]) assert.strictEqual(route(prompt), 'wrapup', prompt);
  assert.strictEqual(route('git push 报错了，请修复'), 'repair');
  assert.strictEqual(route('git push 报错了'), 'repair');
  assert.strictEqual(route('git push 报错'), 'repair');
  assert.strictEqual(route('git push origin main 报错了，请修复'), 'repair');
  assert.strictEqual(route('git push --force origin main 报错了，请修复'), 'repair');
  assert.strictEqual(route('git status -s 报错了'), 'repair');
  // R5-04: quoted literals in clauses after a git command must not be treated as git args
  assert.strictEqual(route('"示例" 跑完整测试'), 'verification');
  assert.strictEqual(route('git status；"示例" 跑完整测试'), 'verification');
  assert.strictEqual(route('在 git 仓库里看 "跑完整测试" 说明'), null);
  assert.strictEqual(route('这个 git branch 里的 "跑完整测试" 示例'), null);
  assert.strictEqual(router.actionableText('这个 git branch 里的 "跑完整测试" 示例'), '这个 git branch 里的 示例');
  assert.strictEqual(route('检查 git log 里 "提交" 的说明'), null);
  assert.strictEqual(router.actionableText('检查 git log 里 "提交" 的说明'), '检查 git log 里 的说明');
  assert.strictEqual(route('先执行 git status 然后 "示例" 跑完整测试'), 'verification');
  for (const args of ['status', 'log', 'diff', 'branch -a', 'tag', 'tag -l', 'tag --list', 'tag -v v1.0',
    'tag --sort=refname', 'tag "--sort=refname"', 'tag "--points-at=HEAD"', 'tag -m "--list"',
    'push --dry-run origin fix/parser', 'push --dry-run origin feature/refactor',
    'push --dry-run origin 报错修复',
    '-C repo push --dry-run origin fix/parser', '-C "my repo" log push',
    'tag ""', 'tag "--list"', 'push "--dry-run" origin fix/parser',
    'constructor sample', 'toString', '__proto__', 'valueOf fix/parser',
    'push --help', 'push -h', 'push -f origin a b c',
    // R6-04: attached message short options must not swallow following read-only flags
    'commit -m a --dry-run', 'commit -m "a" --dry-run', 'commit -ma --dry-run',
    'commit -mfoo --dry-run', 'commit -amfoo --dry-run', 'tag -n1 v1.0']) assert.strictEqual(route('git ' + args), null, args);
  assert.strictEqual(route('git commit -am "--dry-run"'), 'wrapup');
  // R6-02 / R6-12: user literals resembling internal markers never decode and overlong messages preserve raw text
  for (const [sample, expectedRoute] of [
    ['git __GITQ_70757368__ origin main', null],
    ['git __GITQ_746167__ v1.0', null],
    ['git push --force origin __GITQ_2d2d6472792d72756e__', 'wrapup'],
    ['__GITQ_616263__', null],
    ['git tag __GITQ_4__', 'wrapup'],
    ['git tag __GITQ___', 'wrapup'],
    ['git tag __GITQ_OVERFLOW__', 'wrapup'],
    ['git commit -m "__GITQ_70757368__"', 'wrapup'],
    ['git \uE000GQ0\uE0020\uE0010\uE003 origin main', null],
    ['git commit -m "' + 'a'.repeat(161) + '"', null],
  ]) {
    assert.strictEqual(route(sample), expectedRoute, sample);
    assert.strictEqual(router.actionableText(sample), sample, sample);
  }
  // R6-03 / R7-02 / R7-03: long multi-byte -C paths, conditional consequents, and Git refs containing "then"
  for (const n of [81, 82, 83, 125, 128, 129]) {
    assert.strictEqual(route('git -C "' + '甲'.repeat(n) + '" push "--dry-run" origin main'), null, `dry-run n=${n}`);
    assert.strictEqual(route('git -C "' + '甲'.repeat(n) + '" push --force origin main'), n <= 128 ? 'wrapup' : null, `force n=${n}`);
  }
  assert.strictEqual(route('git -C "' + 'a'.repeat(125) + '" -C "' + 'b'.repeat(125) + '" push "--dry-run" origin main'), null);
  assert.strictEqual(route('git -C ' + 'a'.repeat(125) + ' -C ' + 'b'.repeat(125) + ' -C ' + 'c'.repeat(125) + ' -C ' + 'd'.repeat(125) + ' push "--dry-run" origin main'), null);
  assert.strictEqual(route('不得不 git push "--dry-run" origin main'), null);
  assert.strictEqual(route('不得不 git push --force origin main'), 'wrapup');
  assert.strictEqual(route('我们不得不执行 git push "--dry-run" origin main'), null);
  assert.strictEqual(route('如果测试通过就 git push "--dry-run" origin main'), null);
  assert.strictEqual(route('不要提交，改为 git push "--dry-run" origin main'), null);
  for (const r7QuietGit of [
    '如果测试通过，就 git push "--dry-run" origin main',
    '如果测试通过，就执行 git push "--dry-run" origin main',
    '若测试通过，则 git push "--dry-run" origin main',
    '要是测试通过，便执行 git push "--dry-run" origin main',
    '如果测试通过，那就 git push "--dry-run" origin main',
    '如果测试通过，那 git push "--dry-run" origin main',
    '如果测试通过，那执行 git push "--dry-run" origin main',
    'git push origin feature/if-then-else --dry-run',
    'git push origin feature/if-then-else "--dry-run"',
    'git push origin then --dry-run',
    'git push origin then "--dry-run"',
    'git push origin then main --dry-run',
    'git push origin then main "--dry-run"',
    'git push origin then main "-n"',
    'git push origin 然后 "main" "--dry-run"',
    'git -C then push "--dry-run" origin main',
    'git push origin then a b --dry-run',
    'git push origin then --dry-run --verbose',
    'git push origin 修复然后测试 --dry-run',
    'git push origin 修复然后修复 --dry-run',
    'git push origin fix/然后测试 --dry-run',
    'git push origin fix/然后修复 --dry-run',
    'git tag -l then',
    // R9-03 / R9-04: conditional-prefix quoted dry-run, unified conjunction protection, and >24 token rejection
    '如果测试通过，那就请执行 git push "--dry-run" origin main',
    '那就请执行 git push "--dry-run" origin main',
    '那就请执行 git push --dry-run origin main',
    '如果测试通过，那就执行 git push "--dry-run" origin main',
    'git push origin main and then --dry-run',
    'git push origin then git --dry-run',
    'git push origin 修复而是测试 --dry-run',
    'git push origin fix/而是修复 --dry-run',
    'git push origin then fix/foo --dry-run',
    'git push origin then fix:main --dry-run',
    'git push origin then fix-bug --dry-run',
    // R11-PV-03: single ref token followed by read-only Git reject option stays part of the Git argv
    'git push origin then fix --dry-run',
    'git push origin main and fix --dry-run',
    'git push origin main and then fix --dry-run',
    'git push origin main and then test --dry-run',
    'git push origin main then bug -n',
    'git tag v1.0 then fix --list',
    'git push origin main then fix --help',
    'git push origin main then fix "--dry-run"',
    'git push origin main then fix --verbose --dry-run',
    'git push origin main and then optimize --dry-run',
    // R13-05: intra-token ASCII commas stay part of Git args/refs instead of truncating reject flags
    'git commit -m fix,docs --dry-run',
    'git commit -m fix,docs --short',
    'git commit -m fix,docs --porcelain',
    'git commit -m 修复,文档 --dry-run',
    'git commit -m fix,run --dry-run',
    'git commit -m fix,git --dry-run',
    'git push origin feature/foo,bar --dry-run',
    'git push origin feature/foo,run --dry-run',
    'git push origin v2然后修复 --dry-run',
    'git push origin main然后修复 "-n"',
    'git tag -l then',
    'git push origin ' + 'then '.repeat(1) + Array.from({ length: 20 }, (_, i) => 'b' + i).join(' ') + ' --dry-run',
  ]) {
    assert.strictEqual(route(r7QuietGit), null, r7QuietGit);
    assert.strictEqual(router.handleHookInput(JSON.stringify({ prompt: r7QuietGit }), {}), '', r7QuietGit);
    assert.strictEqual(router.handleHookInput(JSON.stringify({ lastUserInput: r7QuietGit }), {}), '{}\n', r7QuietGit);
  }
  // R8-PV-01 / R8-PV-02 / R8-03 / R8-04: "and then" and bare "then"/"然后" preserve Git integrity
  for (const r8WrapupGit of [
    '如果测试通过，就 git push --force origin main',
    '若测试通过，则 git push --force origin main',
    '如果测试通过，那 git push --force origin main',
    '如果测试通过，那执行 git push --force origin main',
    '如果测试通过，那就提交代码',
    'git push origin then',
    'git tag then HEAD',
    'git tag -d then v1',
    'git tag 然后 HEAD',
    'git -C then push --force origin main',
    'git -C then commit',
    'git merge --abort',
    'git merge --continue',
    'git push origin main and then git status',
    'git push origin main then git status',
    'git commit -m "fix" and then git diff --stat',
    'git commit -m "fix" then git diff --stat',
    'git push --force origin main and then notify team',
    'git push --force origin main then notify team',
    'git push origin main then git push "--dry-run" origin main',
    'git push origin main and then git push "--dry-run" origin main',
    'git commit -m "fix" then explain "git push --force origin main"',
    // R9-05: positional tag names must not be split into independent actions
    'git tag -d then hotfix',
    'git tag -d then benchmark',
    // R10-PV-02 / R10-PV-03 / R10-PV-05: live unquoted git -m, multi-word continuations, and isolated downstream flags
    'git commit -m fix，然后跑完整测试',
    'git commit -m fix, then run full tests',
    'git commit -m init，然后推送',
    'git commit -m fix，请修复一下',
    'git push origin main and then check the logs',
    'git push origin main then check the logs',
    'git push --force origin main and then open a PR',
    'git push origin main and then write a handoff',
    'git push origin main and then 汇报当前进度',
    'git push origin main and then run pytest -n 4',
    'git push --force origin main and then run full tests --help',
    'git push origin main and then fix this bug --dry-run',
    'git push origin main 然后 查看日志 -n 20',
    'git push origin main 然后 执行 pytest -n 4',
    // R12-PV-01a/b: concrete-object English repair verbs and non-reject downstream flag tails preserve wrapup
    'git push origin main and then fix auth.js',
    'git push --force origin main and then fix parser.js',
    'git push --force origin main and then debug login',
    'git push --force origin main and then fix login crash',
    'git push --force origin main and then repair index.js',
    'git push --force origin main and then diagnose memory leak',
    'git push --force origin main and then troubleshoot CI',
    'git push --force origin main and then run -v tests --help',
    'git push --force origin main and then clean -f --dry-run',
    'git push --force origin main 然后 执行 -n 4',
    'git push --force origin main 然后 跑 -n 4',
    // R13-06 / R13-07: read-only git tag --list and ASCII ref directly followed by 然后 preserve follow-up actions
    'git tag --list then git push --force origin main',
    'git tag --list 然后请执行 git push --force origin main',
    'git push --dry-run origin main然后执行 git push --force origin main',
    'git push --force origin main然后跑完整测试',
    // R14-PV-03: no-space comma before then stays a clause separator even inside Git commands
    'git push origin main,then run full tests',
    'git push origin main,and then git status',
    // R15-06 / R15-09 / R15-10: comma refs, ASCII branch refs before 然后, and git tag v1然后...
    'git push --force origin feature/foo,bar',
    'git tag v1,docs',
    'git push --dry-run origin release-1.0然后执行 git push --force origin main',
    'git push --dry-run origin feature/ui然后执行 git push --force origin main',
    'git tag v1然后执行 git push --force origin main',
    'git tag v1然后执行 git push --dry-run origin main',
    'git tag -d v1然后跑完整测试',
  ]) {
    assert.strictEqual(route(r8WrapupGit), 'wrapup', r8WrapupGit);
    const claudeOut = JSON.parse(router.handleHookInput(JSON.stringify({ prompt: r8WrapupGit }), {})).hookSpecificOutput.additionalContext;
    const agOut = JSON.parse(router.handleHookInput(JSON.stringify({ lastUserInput: r8WrapupGit }), {})).injectSteps[0].systemMessage.systemMessage;
    assert(claudeOut.startsWith('<dw-route id="wrapup">\n'), r8WrapupGit);
    assert(agOut.startsWith('<dw-route id="wrapup">\n'), r8WrapupGit);
  }
  // R8-02 / R8-03 compound secondary-reminder accuracy
  for (const dryCompound of [
    '跑完整测试，然后执行 git push origin then main "--dry-run"',
    '跑完整测试，然后执行 git commit -m fix,docs --dry-run',
  ]) {
    const selected = router.routePrompt(dryCompound);
    assert.strictEqual(selected?.id, 'verification', dryCompound);
    assert(!selected.context.includes('Before delivery'), dryCompound);
    const claudeOut = JSON.parse(router.handleHookInput(JSON.stringify({ prompt: dryCompound }), {})).hookSpecificOutput.additionalContext;
    const agOut = JSON.parse(router.handleHookInput(JSON.stringify({ lastUserInput: dryCompound }), {})).injectSteps[0].systemMessage.systemMessage;
    assert(!claudeOut.includes('Before delivery') && !agOut.includes('Before delivery'), dryCompound);
  }
  assert(router.routePrompt('跑完整测试，然后执行 git tag then HEAD').context.includes('Before delivery'));
  // R9-05: compound independent actions after then/然后 preserve primary route and secondary delivery reminder
  for (const r9Compound of [
    'git status then run full tests and git push --force origin main',
    'git status 然后跑完整测试并提交',
    'git status 然后跑完整测试并执行 git push --force origin main',
  ]) {
    const selected = router.routePrompt(r9Compound);
    assert.strictEqual(selected?.id, 'verification', r9Compound);
    assert(selected.context.includes('Before delivery'), r9Compound);
    const claudeOut = JSON.parse(router.handleHookInput(JSON.stringify({ prompt: r9Compound }), {})).hookSpecificOutput.additionalContext;
    const agOut = JSON.parse(router.handleHookInput(JSON.stringify({ lastUserInput: r9Compound }), {})).injectSteps[0].systemMessage.systemMessage;
    assert(claudeOut.startsWith('<dw-route id="verification">\n') && claudeOut.includes('Before delivery'), r9Compound);
    assert(agOut.startsWith('<dw-route id="verification">\n') && agOut.includes('Before delivery'), r9Compound);
  }
  assert.strictEqual(router.actionableText('git commit -m "fix" then explain "git push --force origin main"'), 'git commit -m "fix"');
  assert.strictEqual(route('git status then run full tests'), 'verification');
  // R10-PV-03: non-mutating git followed by any shipped route after then/然后
  for (const [sample, expectedId] of [
    ['git status then write a handoff', 'handoff'],
    ['git status then diagnose the crash', 'repair'],
    ['git status then optimize memory usage', 'optimization'],
    ['git status then polish this report', 'writing'],
    ['git status then report current progress', 'progress'],
    ['git status then check for updates', 'check-updates'],
    ['git status 然后 汇报当前进度', 'progress'],
    ['git status 然后 排查根因', 'repair'],
    ['git status 然后 润色这段说明', 'writing'],
    ['git status 然后 优化内存', 'optimization'],
    ['git status 然后 写交接文档', 'handoff'],
    ['git status 然后 审视这个方案', 'design-challenge'],
    ['git status 然后 搭建只读监控台', 'dashboard'],
    // R12-PV-01a: non-mutating git followed by concrete-object English repair verbs
    ['git status then fix auth.js', 'repair'],
    ['git status then debug login', 'repair'],
    ['git status then repair index', 'repair'],
    ['git diff then diagnose memory leak', 'repair'],
    ['git log then troubleshoot CI', 'repair'],
    ['git tag -l then run full tests', 'verification'],
    ['git push --dry-run origin main然后跑完整测试', 'verification'],
  ]) assert.strictEqual(route(sample), expectedId, sample);
  assert(router.routePrompt('git push --force origin main然后跑完整测试').context.includes('Run the full test suite'));
  // R14-PV-03: no-space English commas outside Git args split clauses and keep compound reminders
  assert(router.routePrompt('git push origin main,then run full tests').context.includes('Run the full test suite'));
  const noSpaceCompound = router.routePrompt('run full tests,git push --force origin main');
  assert.strictEqual(noSpaceCompound?.id, 'verification');
  assert(noSpaceCompound.context.includes('Before delivery'));
  const noSpaceRepair = router.routePrompt('fix this bug,run full tests');
  assert.strictEqual(noSpaceRepair?.id, 'repair');
  assert(noSpaceRepair.context.includes('Run the full test suite'));
  // R15-07 / R15-10: post-summary tight commas and git tag -d v1然后... preserve secondary reminders
  for (const r15Compound of ['git status,run full tests,commit', '<CONTEXT_SUMMARY>git status</CONTEXT_SUMMARY>run full tests,commit']) {
    const r = router.routePrompt(r15Compound);
    assert.strictEqual(r?.id, 'verification', r15Compound);
    assert(r.context.includes('Before delivery'), r15Compound);
    const claudeCtx = JSON.parse(router.handleHookInput(JSON.stringify({ prompt: r15Compound }), {})).hookSpecificOutput.additionalContext;
    const agCtx = JSON.parse(router.handleHookInput(JSON.stringify({ lastUserInput: r15Compound }), {})).injectSteps[0].systemMessage.systemMessage;
    assert(claudeCtx.startsWith('<dw-route id="verification">\n') && claudeCtx.includes('Before delivery'), r15Compound);
    assert(agCtx.startsWith('<dw-route id="verification">\n') && agCtx.includes('Before delivery'), r15Compound);
  }
  assert(router.routePrompt('git tag -d v1然后跑完整测试').context.includes('Run the full test suite'));
  assert.strictEqual(route('git checkout main然后跑完整测试'), 'verification');
  assert.strictEqual(route('git push --dry-run origin main then run full tests'), 'verification');
  assert(!router.routePrompt('git push --dry-run origin main then run full tests').context.includes('Before delivery'));
  assert.strictEqual(route('git push origin then --dry-run and then run full tests'), 'verification');
  assert(!router.routePrompt('git push origin then --dry-run and then run full tests').context.includes('Before delivery'));
  assert.strictEqual(route('如果测试通过，那就跑完整测试'), 'verification');
  assert.strictEqual(route('如果测试通过，那就不要提交'), null);
  assert.strictEqual(route('那个模块报错了'), 'repair');
  assert.strictEqual(route('那些交接文档不要写了'), null);
  // R6-08 / R7-09 / R8-09: post-role failure word detection with per-subcommand & zero-ref merge arity
  for (const [sample, expected] of [
    ['git push --force origin main 报错，请修复', 'repair'],
    ['git push --force origin main 报错', 'repair'],
    ['git push origin 报错', 'wrapup'],
    ['git push --dry-run origin 报错', null],
    ['git push --dry-run origin main 报错', null],
    ['git push --dry-run origin main 报错了', 'repair'],
    ['git merge --ff-only main 报错，请修复', 'repair'],
    ['git merge --ff-only main 报错', 'repair'],
    ['git merge --abort 报错，请修复', 'repair'],
    ['git merge --continue 报错，请修复', 'repair'],
    ['git merge "--abort" 报错，请修复', 'repair'],
    ['git merge "--continue" 报错，请修复', 'repair'],
    ['git merge -m --abort 报错', 'wrapup'],
    ['git commit --amend 报错，请修复', 'repair'],
    ['git commit --amend 报错', 'repair'],
    ['git commit --dry-run 报错', null],
    ['git tag v1.0 报错', 'repair'],
    ['git status -s 报错', 'repair'],
    ['git commit -m 报错了', 'wrapup'],
    ['git commit -m 报错', 'wrapup'],
    ['git commit -am 报错了', 'wrapup'],
    ['git tag -a v1.0 -m 报错了', 'wrapup'],
    ['git commit -ma 报错了', 'repair'],
  ]) assert.strictEqual(route(sample), expected, sample);
});

test('corrections keep only the requested action and omit prohibited reminders', () => {
  for (const [prompt, id] of [
    ['请提交代码并且不要推送', 'wrapup'], ['请合入主分支并不要打 tag', 'wrapup'],
    ['提交不要推送', 'wrapup'], ['提交但不推送', 'wrapup'],
    ['运行全量测试并暂缓推送', 'verification'],
    ['不要先提交然后推送，而是跑完整测试', 'verification'],
    ['不要执行以下命令：先提交然后推送，而是跑完整测试', 'verification'],
    ['do not commit and then push, instead run full tests', 'verification'],
    ['请勿执行 git commit；git push --force origin main，请跑完整测试', 'verification'],
    ['do not execute git commit; git push, please run full tests', 'verification'],
    ['不要执行 git push，先跑完整测试', 'verification'],
    ['先解释一下原因，然后跑完整测试', 'verification'],
    ['先解释一下原因；然后跑完整测试', 'verification'],
    ['先解释一下原因，然后请执行 git push --force origin main', 'wrapup'],
    ['先解释一下原因，然后请执行 git push --force origin HEAD:main', 'wrapup'],
    ['先解释一下 git push --force origin HEAD:main，然后跑完整测试', 'verification'],
    ['先解释一下 hooks/skill-router.js:90，然后跑完整测试', 'verification'],
    ['请解释 foo.js:42，然后跑完整测试', 'verification'],
    ['请解释 foo.js:42，请修复', 'repair'],
    ['Explain foo.js:42, then fix this bug', 'repair'],
    ['Explain https://example.com, then run full tests', 'verification'],
    ['Explain C:\\app\\main.js, then git push --force origin main', 'wrapup'],
    ['Explain foo.js:42\ngit push --force origin main', 'wrapup'],
    ['请解释 development-workflow:dw-verification，然后跑完整测试', 'verification'],
    // R11-PV-02: colons in later clauses (refspec, Conventional Commit, trailing notes) do not turn Explain into literal mode
    ['请解释 foo.js:42，然后执行 git push origin :old-branch', 'wrapup'],
    ['Explain foo.js:42, then run git push origin :old-branch', 'wrapup'],
    ['请解释这段代码，然后执行 git push origin :release-v1', 'wrapup'],
    ['请解释 foo.js:42，然后执行 git commit -m fix: crash', 'wrapup'],
    ['Explain foo.js:42, then git commit -m feat: add cache', 'wrapup'],
    ['请解释 foo.js:42，然后执行 git push --force origin main，注意：先确认', 'wrapup'],
    ['请解释 foo.js:42，然后跑完整测试，注意：不要跳过集成测试', 'verification'],
    ['Explain auth.js, then run full tests, scope: unit only', 'verification'],
    ['请解释一下 auth.js，然后顺手热修这个 bug，范围：仅改 auth.js', 'repair'],
    // R12-PV-02: imperative follow-up list intros after Explain must not trigger literal mode
    ['Explain auth.js, then execute the following:\ngit push --force origin main', 'wrapup'],
    ['请解释 foo.js:42，然后执行以下操作：\n跑完整测试', 'verification'],
    ['Explain auth.js, then do the following:\nrun full tests', 'verification'],
    ['请解释一下 foo.js:42，然后按以下要求：\n请跑完整测试', 'verification'],
    // R13-03 / R13-04: same-line code/quote literal payload ends at blank line; explicit imperative after Explain git runs
    ['以下仅为示例：`git commit`\n\ngit push --force origin main', 'wrapup'],
    ['以下仅为示例，请勿执行：`git commit`\n\ngit push --force origin main', 'wrapup'],
    ['请勿执行以下命令：git commit -m fix:\n\ngit push --force origin main', 'wrapup'],
    ['请勿执行以下命令：`git commit`\n\n跑完整测试', 'verification'],
    ['请翻译以下内容："git commit"\n\n跑完整测试', 'verification'],
    // R14-PV-03: no-space commas in prose keep splitting clauses
    ['Explain foo.js:42,then run full tests', 'verification'],
    ['Explain foo.js:42,please run full tests', 'verification'],
    ["don't push,run full tests", 'verification'],
    ['请解释 git status 的输出，然后请执行 git push --force origin main', 'wrapup'],
    ['请解释 git status 的输出，然后请跑完整测试', 'verification'],
    ['Explain git status, then please run full tests', 'verification'],
    // R13-09: repair symptoms without colon quote target route to repair instead of writing
    ['请排查润色脚本的报错', 'repair'],
    ['请排查润色脚本在 foo.js:42 的报错', 'repair'],
    ['请修复改写工具崩溃的问题', 'repair'],
    ['润色脚本报错了', 'repair'],
    ['请对报错日志做发布前脱敏检查', 'writing'],
    // R11-PV-04: negated writing prefix does not hijack follow-up verification; repair symptoms override writing mentions
    ['不去 AI 味，请跑完整测试', 'verification'],
    ['发布前脱敏检查报错了，请修复', 'repair'],
    ['脱敏检查挂了，请排查', 'repair'],
    ['发布前脱敏检查失败了，帮忙定位根因', 'repair'],
    ['去 AI 味脚本崩溃了，请排查', 'repair'],
    ['先解释原因。然后跑完整测试', 'verification'],
    ['请解释这个报错，然后修复这个 bug', 'repair'],
    ['Please explain the cause, then run full tests', 'verification'],
    ['不要执行 git push，改为提交代码', 'wrapup'],
    ['不要执行 git push，换成跑完整测试', 'verification'],
    ['不要执行 git push，转而跑完整测试', 'verification'],
    ['不要提交，改为跑完整测试', 'verification'],
    ['请勿执行以下两条命令：git commit\ngit push --force origin main\n\n跑完整测试', 'verification'],
    ['请勿执行以下两条命令：git commit\ngit push --force origin main，请跑完整测试', 'verification'],
    ['请勿执行以下两条命令：git commit\ngit push，而是跑完整测试', 'verification'],
    ['请勿执行以下两条命令：\ngit commit\ngit push --force origin main，请跑完整测试', 'verification'],
    ['do not execute the following two commands: git commit\ngit push --force origin main\n\nrun full tests', 'verification'],
    ['do not execute the following two commands: git commit\ngit push, instead run full tests', 'verification'],
    ['请勿执行以下两条命令\ngit commit\ngit push --force origin main\ninstead run full tests', 'verification'],
    ['请勿执行以下两条命令：git commit\ngit push --force origin main\n改为跑完整测试', 'verification'],
    ['请勿执行以下两条命令：git commit\ngit push --force origin main\ninstead, run full tests', 'verification'],
    ['请勿执行以下两条命令：\n```sh\ngit commit\n```\ngit push --force origin main\n\n跑完整测试', 'verification'],
    ['请勿执行以下两条命令：\ngit commit -m "msg"，请跑完整测试', 'verification'],
    ['请勿执行以下两条命令：\ngit commit -m "第一行\n第二行"，请跑完整测试', 'verification'],
    ['请勿执行以下两条命令：\ngit commit -m "unclosed\n而是跑完整测试', 'verification'],
    ['请勿执行以下两条命令：\ngit commit -m `unclosed\n而是跑完整测试', 'verification'],
    ['请勿执行以下两条命令：git commit -m "unclosed\n而是跑完整测试', 'verification'],
    ['请勿执行以下两条命令：git commit，请跑完整测试', 'verification'],
    ['请勿执行以下两条命令：\necho \\"hello\n而是跑完整测试\necho "other"', 'verification'],
    ['请勿执行以下命令：\ngit push；改为 git commit -m fix', 'wrapup'],
    ['请勿执行以下命令：\ngit commit -m draft；改为 git push --force origin main', 'wrapup'],
    ['请勿执行以下两条命令：\ngit commit -m "unclosed\n\n请跑完整测试，说明 "ok"', 'verification'],
    ['请勿执行以下两条命令：\ngit commit -m "unclosed\n\ngit push --force origin main\ngit commit -m "ok"', 'wrapup'],
    ['以下仅为示例：git commit\ngit push --force origin main\n\n跑完整测试', 'verification'],
    ['以下仅为示例：说明\n```sh\n\n$dw-tooling\n```\n跑完整测试', 'verification'],
    ['以下仅为示例：\n说明\n```sh\n\n$dw-tooling\n```\n跑完整测试', 'verification'],
    ['请翻译以下内容：\n说明\n```sh\n\ngit push --force origin main\n```\n跑完整测试', 'verification'],
    ['不要执行 git push，跑完整测试', 'verification'],
    ['请顺手修一下并且不要提交', 'repair'], ['请跑全量基准并且不要提交', 'optimization'],
    ['不是提交，是做3C验证', 'verification'], ['不是推送，是先跑完整测试', 'verification'],
    ['不是推送，是提交代码', 'wrapup'], ['不是热修，是先排查根因', 'repair'], ['并非提交, 是推送', 'wrapup'],
  ]) assert.deepStrictEqual(router.routePrompt(prompt), router.ROUTES.find(r => r.id === id), prompt);
  assert.strictEqual(router.actionableText('不要先提交然后推送，而是跑完整测试'), '跑完整测试');
  assert.strictEqual(router.actionableText('请勿执行 git commit；git push --force origin main，请跑完整测试'), '跑完整测试');
  assert.strictEqual(router.actionableText('do not execute git commit; git push, please run full tests'), 'run full tests');
  assert.strictEqual(router.actionableText('不要执行 git push，先跑完整测试'), '跑完整测试');
  assert.strictEqual(router.actionableText('请勿执行以下两条命令：git commit\ngit push --force origin main\n\n跑完整测试'), '跑完整测试');
  assert.strictEqual(router.actionableText('请勿执行以下两条命令：git commit\ngit push --force origin main，请跑完整测试'), '跑完整测试');
  assert.strictEqual(router.actionableText('请勿执行以下两条命令：git commit\ngit push，而是跑完整测试'), '跑完整测试');
  const compoundTrailingNeg = router.routePrompt('请先跑完整测试并提交但不要推送');
  assert.strictEqual(compoundTrailingNeg?.id, 'verification');
  assert.strictEqual(compoundTrailingNeg.context.split('Before delivery').length, 2);
  const explainTrailingColon = '请解释一下 auth，然后说明：\n请修复登录崩溃并跑完整测试';
  const explainCompound = router.routePrompt(explainTrailingColon);
  assert.strictEqual(explainCompound?.id, 'repair');
  assert(explainCompound.context.includes('Run the full test suite'));
  assert(JSON.parse(router.handleHookInput(JSON.stringify({ prompt: explainTrailingColon }), {})).hookSpecificOutput.additionalContext.startsWith('<dw-route id="repair">\n'));
  assert(JSON.parse(router.handleHookInput(JSON.stringify({ lastUserInput: explainTrailingColon }), {})).injectSteps[0].systemMessage.systemMessage.startsWith('<dw-route id="repair">\n'));
  for (const explainImperativeList of [
    '请解释 foo.js:42，然后修复以下报错：\n登录崩溃，请跑完整测试',
    'Explain auth.js, then fix the following:\nrun full tests',
  ]) {
    const r = router.routePrompt(explainImperativeList);
    assert.strictEqual(r?.id, 'repair', explainImperativeList);
    assert(r.context.includes('Run the full test suite'), explainImperativeList);
    assert(JSON.parse(router.handleHookInput(JSON.stringify({ prompt: explainImperativeList }), {})).hookSpecificOutput.additionalContext.startsWith('<dw-route id="repair">\n'), explainImperativeList);
    assert(JSON.parse(router.handleHookInput(JSON.stringify({ lastUserInput: explainImperativeList }), {})).injectSteps[0].systemMessage.systemMessage.startsWith('<dw-route id="repair">\n'), explainImperativeList);
  }
  for (const prompt of ['不要提交并推送', '交接文档不要写了', '代码审查先不要做', '我们不要写交接文档',
    '别顺手改掉这个报错', '顺手改掉这个问题？', '不要跑完整测试再提交',
    '请勿执行以下步骤：先提交然后推送', '请勿执行以下命令：\n提交\n推送',
    '请勿执行以下命令：git commit；git push --force origin fix/parser',
    '不要执行 git commit；git push',
    '请勿执行以下两条命令 git commit；git push --force origin main',
    '请勿执行以下两条命令，git commit；git push --force origin main',
    '请勿执行以下两条命令\ngit commit\ngit push --force origin main',
    '请勿执行以下两条命令：git commit\ngit push --force origin main',
    '请勿执行以下两条命令：git commit\ngit commit -m "note, please run full tests"',
    '请勿执行以下两条命令：\ngit commit -m 不是提交而是推送\ngit push --force origin main',
    '请勿执行以下两条命令：\n`git commit -m 不是提交而是推送`\ngit push --force origin main',
    '请勿执行以下两条命令：\n`note, please run full tests`\ngit push --force origin main',
    '请勿执行以下两条命令：\n``git commit -m "foo"，而是推送``\ngit push --force origin main',
    '请勿执行以下两条命令：git commit -m 不是提交而是推送\ngit push --force origin main',
    '请勿执行以下两条命令：\n> 示例，请跑完整测试\ngit push --force origin main',
    '请勿执行以下两条命令：\n```sh\ngit commit\n```\ngit push --force origin main',
    '请勿执行以下两条命令：\n```sh\ngit commit\n```\n```sh\ngit push --force origin main\n```',
    '请勿执行 git commit，推送到远端',
    '不要执行 git push，提交代码',
    'do not execute the following two commands: git commit\ngit push --force origin main',
    'do not execute git commit; git push',
    '请翻译以下内容：\n不是提交，而是推送',
    '请翻译以下内容：\n不是提交，\n而是推送',
    '以下仅为示例：\n不是提交\n而是执行 git push --force origin main',
    '以下仅为示例：\n不是提交\n而是使用 $dw-tooling',
    '不要执行 git push，改为不要提交',
    '把不用登录的接口改为提交',
    '请解释:先提交，然后推送',
    '请解释以下命令：先提交，然后推送',
    '请解释先提交然后推送', '请解释先提交，然后推送', '提交然后推送？',
    'do not commit and then push', '不要先提交然后推送',
    '不是提交，不是推送', '不是提交，是否推送', '记录，是提交代码', '这个 bug 严禁修复',
    '交接文档严禁修改', '不可提交', '暂缓推送']) assert.strictEqual(route(prompt), null, prompt);
  assert.strictEqual(router.actionableText('提交后推送'), '提交\n推送');
  assert.strictEqual(router.actionableText('跑完整测试再整理交接文档'), '跑完整测试\n整理交接文档');
  // R7-04 / R7-05 / R7-06 / R8-05 / R8-06 / R8-07 dual-host serialization verification
  for (const quietDual of [
    '请勿执行以下两条命令：\ngit commit -m 不是提交而是推送\ngit push --force origin main',
    '请勿执行以下两条命令：\n`note, please run full tests`\ngit push --force origin main',
    '请勿执行以下两条命令：\n```sh\ngit commit\n```\ngit push --force origin main',
    '请勿执行以下两条命令：\ngit commit -m fix,please-review\ngit push --force origin main',
    '请勿执行以下两条命令：\ngit commit -mfix,please-review\ngit push --force origin main',
    '请勿执行以下两条命令：\ngit commit --author=alice,please-review\ngit push --force origin main',
    '请勿执行以下两条命令：\necho a, please review\ngit push --force origin main',
    '请勿执行以下两条命令：\ngit commit -m 不是提交，而是推送\ngit push --force origin main',
    '请勿执行以下两条命令：\ngit commit -m "第一行\n改为推送"\ngit push --force origin main',
    '请勿执行以下两条命令：\n`git commit -m 第一行\n改为推送`\ngit push --force origin main',
    '请勿执行以下两条命令：\n``git commit -m 第一行\n改为推送``\ngit push --force origin main',
    '请勿执行以下两条命令：git commit -m "第一行\n改为推送"\ngit push --force origin main',
    '请勿执行以下两条命令：\n```sh\ngit commit\n\ngit merge main\n```\ngit commit -m "第一行\n改为推送"\ngit push --force origin main',
    '请勿执行以下两条命令：\n```sh\ngit commit\n\ngit merge main\n```\n`git commit -m 第一行\n改为推送`\ngit push --force origin main',
    '请勿执行以下两条命令：echo a, please review\ngit push --force origin main',
    '请勿执行以下两条命令：git commit, please review\ngit push --force origin main',
    '请勿执行以下两条命令：\necho \\\\"hello\n改为推送"\ngit push --force origin main',
    '请勿执行以下两条命令：\ngit commit -m "标题\n\n说明"\ngit push --force origin main',
    '请勿执行以下两条命令：git commit -m "标题\n\n说明"\ngit push --force origin main',
    '请勿执行以下两条命令：echo a, instead check docs\ngit push --force origin main',
    '请勿执行以下两条命令：echo a, instead run full tests\ngit push --force origin main',
    '请勿执行以下命令：\ngit push；改为 review\ngit push --force origin main',
    '请翻译下面这段写给项目维护者的英文说明并保留所有命令的原始格式：\ngit push --force origin main',
    '以下仅为示例（演示如何在完成代码评审之后将改动推送到主分支）：\n$dw-tooling',
    'Please translate the following commands into Chinese:\ngit push --force origin main',
    '以下仅为示例：使用 $dw-tooling',
    '以下仅为示例：git commit；git push --force origin main',
    '以下仅为示例：git commit\ngit push --force origin main',
    '请翻译以下内容：git commit\ngit push --force origin main',
  ]) {
    assert.strictEqual(route(quietDual), null, quietDual);
    assert.strictEqual(router.handleHookInput(JSON.stringify({ prompt: quietDual }), {}), '', quietDual);
    assert.strictEqual(router.handleHookInput(JSON.stringify({ lastUserInput: quietDual }), {}), '{}\n', quietDual);
  }
  for (const verifyDual of [
    '以下仅为示例：\n说明\n```sh\n\n$dw-tooling\n```\n跑完整测试',
    '请翻译以下内容：\n说明\n```sh\n\ngit push --force origin main\n```\n跑完整测试',
    '请勿执行以下两条命令：\necho \\"hello\n而是跑完整测试\necho "other"',
  ]) {
    const claudeOut = JSON.parse(router.handleHookInput(JSON.stringify({ prompt: verifyDual }), {})).hookSpecificOutput.additionalContext;
    const agOut = JSON.parse(router.handleHookInput(JSON.stringify({ lastUserInput: verifyDual }), {})).injectSteps[0].systemMessage.systemMessage;
    assert(claudeOut.startsWith('<dw-route id="verification">\n'), verifyDual);
    assert(agOut.startsWith('<dw-route id="verification">\n'), verifyDual);
    assert(!claudeOut.includes('dw-tooling') && !agOut.includes('dw-tooling'), verifyDual);
    assert(!claudeOut.includes('Before delivery') && !agOut.includes('Before delivery'), verifyDual);
  }
});

test('short actions and polite requests select the intended skill', () => {
  const groups = {
    verification: [
      '跑完整测试', '运行全仓完整测试集', '全量测试', '执行全量回归测试', '全量回归',
      '对这个项目运行完整测试集', '运行该分支的全量测试', '对无需运行全量测试的模块做代码审查',
      '对不需要跑回归的分支进行验收检查', '跑全量测试并且不要合入', '运行全量测试别打 tag',
      'run full tests', 'run the full suite', 'run the full test suite', 'full-suite tests',
      'run full regression tests', '请跑全量测试？', 'Please do a code review?', 'Could you run acceptance checks?',
    ],
    repair: ['顺手改一下', '顺手修', '顺手修一下', '顺手热修', '热修一下', '请修一下', '收尾时顺手改一下',
      '顺手改掉这个问题', 'hotfix', 'please hotfix this', 'Could you hotfix this?'],
    optimization: ['跑基准', '跑全量基准', '运行长耗时全量基准测试', '执行一次基准', '做基准测试',
      '跑个基准测试', 'benchmarking', 'run the full benchmarks', 'benchmark this parser', 'benchmark and optimize this parser'],
    wrapup: ['收尾', '整理交付并收尾', '提交', '请提交', '提交代码', '提交前检查', '进行提交并刷新插件',
      '合入推送', '合入主分支', '合并分支', '合并并推送', '提交并推送', '打标', '打 tag', '推送远端',
      '提交一下', '把代码提交一下', '合并到 master', '合入 master', '推送至远端', '不可不提交',
      '刷新插件', '重装插件', '我们不得不提交', '不得不合入主分支', 'commit', 'merge', 'push', 'tag',
      'tag v1.0', 'git push origin main', 'git merge feature/a', 'git commit -am', 'push to origin',
      'git commit -am "example"', 'prepare the commit', 'Please push?', '请提交？'],
    progress: ['现在进展如何？', 'Could you give me a status update on this task?'],
    writing: ['去 AI 味', '把这段说明去 AI 味', '去除这段套话', '清理文中的黑话', '做发布前脱敏检查',
      '请做一下发布前脱敏检查', '请给这段文字做发布前脱敏检查', '撰写面向用户的技术说明',
      'de-identify this draft', 'sanitize these release notes', 'polish this report'],
    interaction: ['Could you please review our human-AI collaboration?'],
  };
  for (const [id, prompts] of Object.entries(groups)) {
    for (const prompt of prompts) assert.strictEqual(route(prompt), id, prompt);
  }
});

test('mentions, prohibitions, quotes and pure questions do not become commands', () => {
  const quiet = [
    '分析合入记录', '消息推送', '数据打标签', '提交表单样式', '已推送', '这条记录已热修',
    'push the button', 'commit the transaction', 'merge the arrays', 'merge two arrays', 'git tag -l',
    'git push --help', '基准利率', '评估基准值', '如何热修', '更新 hotfix 分支说明',
    '不要热修', '别打 tag', '不顺手修', '不打tag', '别顺手改一下', '不 push', '不得提交',
    '不得合入主分支', '对主分支不得运行全量测试', '不运行全量测试', '不要运行基准测试',
    '不要合并并推送', '别提交并刷新插件', 'never push', 'we do not push', "don't hotfix",
    '请解释一下 hotfix', '什么是基准', '什么是 commit', '什么是顺手修', '基准是什么？',
    '热修是什么意思', '什么是打 tag', 'benchmark meaning', 'what is a full suite?',
    '需要提交吗？', '请提交吗？', '合入推送？', '跑全量基准？', 'push to origin?', 'hotfix this?',
    '刷新插件？', '顺手改一下？', '「推送」', '「修复 bug $dw-debugging」', '“提交”', '> 推送',
    '不要润色这段文字', '不要做脱敏检查', '别清理这段套话', '别删掉套话', '不撰写技术说明', '这篇论文审查了哪些数据',
    '不去 AI 味', '先不去 AI 味', '这段文字不去 AI 味', '不说人话', '别说人话', '不简化说明', '别简化说明',
    '脱敏检查在哪里配置的？', '昨天的发布前脱敏检查已经通过了', '怎么理解去 AI 味？', 'How do I sanitize this report?',
    '以下是示例：推送', '请翻译：git push origin main', '~~~\n提交\n~~~',
    '以下仅为示例，请勿执行：\ngit push --force origin main',
    '以下仅为示例，请勿执行：\n$dw-tooling',
    '以下仅为示例，请勿执行：git commit，然后执行 git push --force origin main',
    '请翻译以下内容，保留原格式：$dw-tooling，然后跑完整测试',
    '以下仅为示例，请按原样阅读：\n$dw-tooling',
    '请解释以下命令，不要执行：\ngit push --force origin main',
    '请只解释 git status，git push --force origin main，不要执行任何命令',
    'Only explain git status, git push --force origin main, do not execute anything.',
    '只解释 git status，$dw-tooling，不要执行',
    '以下仅为示例，仅供参考：$dw-tooling',
    '请翻译以下内容，保留原格式：$dw-tooling',
    '请翻译以下内容，保留原格式：修复这个 bug',
    'Please translate the following, preserving order: fix this bug',
    '以下仅为示例，保留原格式：修复这个 bug',
    '请翻译以下内容，保留原格式：\ngit push --force origin main',
    'Please translate the following commands, preserving their order:\ngit push --force origin main',
    '下面是待翻译内容：\ngit push --force origin main',
    '请翻译这段话，原文如下：\ngit push --force origin main',
    '请勿执行以下两条命令：\n`a\nb`\ngit push --force origin main',
    '以下仅为示例：`a\nb` git push --force origin main',
  ];
  assert.deepStrictEqual(quiet.filter(prompt => route(prompt) !== null), []);
  for (const action of ['合入', '推送', '打标', '打 tag', '刷新插件', '重装插件', '运行', '热修',
    '顺手热修', '顺手修', '顺手改一下', 'commit', 'merge', 'push', 'tag', 'hotfix', 'benchmark']) {
    assert(router.isNegatedClause('别' + action), action);
    assert(router.isNegatedClause('不' + action), action);
  }
  assert(!router.isNegatedClause('我们不得不提交'));
  assert.strictEqual(route('「请提交」然后运行全量回归'), 'verification');
});

test('compound actions preserve order, declared skills and immutable route defaults', () => {
  const pristine = router.ROUTES.map(({ context }) => context);
  for (const [prompt, id, markers] of [
    ['请按 `<CONTEXT_SUMMARY>` 重锚定规范先跑全量测试并提交', 'verification', ['Before delivery']],
    ['```xml\n<CONTEXT_SUMMARY>\n```\n请跑全量回归测试并提交', 'verification', ['Before delivery']],
    ['请按规范先跑全量测试并提交', 'verification', ['Before delivery']],
    ['请跑完整测试后提交', 'verification', ['Before delivery']],
    ['run full tests and wrap up', 'verification', ['Before delivery']],
    ['run full tests and finalize delivery', 'verification', ['Before delivery']],
    ['run full tests and prepare the commit', 'verification', ['Before delivery']],
    ['run full tests and benchmark', 'verification', ['Long benchmarks']],
    ['实现这个功能并跑完整测试', 'implementation', ['Run the full test suite']],
    ['优化这个函数，然后跑完整测试', 'optimization', ['Run the full test suite']],
    ['请使用 $dw-implementation 开始实现并跑全量回归测试', 'explicit', ['Run the full test suite']],
    ['使用 $dw-verification 并推送', 'explicit', ['Before delivery']],
    ['收尾，然后修复这个 bug', 'wrapup', ['Hotfixes']],
    ['检查工具，然后顺手修复这个 bug', 'tooling', ['Hotfixes']],
    ['跑全量测试并修复这个 bug', 'verification', ['Hotfixes']],
    ['跑完整测试，然后执行 git push --force origin fix/parser', 'verification', ['Before delivery']],
    ['跑完整测试，然后执行 git -C "my repo" push --force origin main', 'verification', ['Before delivery']],
    ['跑完整测试并提交', 'verification', ['Before delivery']],
    ['跑完整测试后再提交代码', 'verification', ['Before delivery']],
    ['运行全量测试并合入', 'verification', ['Before delivery']],
    ['run full regression and push', 'verification', ['Before delivery']],
    ['跑基准再热修', 'optimization', ['Hotfixes']],
    ['收尾，顺手修一下', 'wrapup', ['Hotfixes']],
    ['检查工具并刷新插件', 'tooling', ['Before delivery']],
    ['运行全量测试，然后顺手热修', 'verification', ['Hotfixes']],
    ['热修并提交并运行基准', 'repair', ['Before delivery', 'Long benchmarks']],
    ['请运行全量测试并热修并跑基准并提交并推送', 'verification', ['Hotfixes', 'Long benchmarks', 'Before delivery']],
    ['$dw-tooling，顺手改一下，跑基准，提交，推送', 'explicit', ['Hotfixes', 'Long benchmarks', 'Before delivery']],
  ]) {
    const selected = router.routePrompt(prompt);
    assert.strictEqual(selected?.id, id, prompt);
    for (const marker of markers) assert.strictEqual(selected.context.split(marker).length, 2, prompt);
    const skills = id === 'explicit'
      ? [prompt.includes('$dw-tooling') ? 'dw-tooling' : prompt.includes('$dw-verification') ? 'dw-verification' : 'dw-implementation']
      : router.ROUTES.find(r => r.id === id).skills;
    assert.deepStrictEqual(selected.skills, skills);
    assert.deepStrictEqual([...selected.context.matchAll(/development-workflow:([\w-]+)/g)].map(m => m[1]), skills);
  }
  assert.deepStrictEqual(router.ROUTES.map(r => r.context), pristine);
  for (const tail of ['别打 tag', '不要推送', '「顺手修」', '跑基准？', '什么是热修', '运行全量测试',
    '<CONTEXT_SUMMARY>推送</CONTEXT_SUMMARY>']) {
    assert.strictEqual(router.routePrompt('跑完整测试，' + tail).context, router.routePrompt('跑完整测试').context);
  }
});

test('R16 self-check closed-form invariants protect summary isolation, colons, explain lists, git reject tails and writing intent on both hosts', () => {
  const S = (body, history = '$dw-tooling') => '<CONTEXT_SUMMARY>\n' + body + '\n' + history + '\n</CONTEXT_SUMMARY>\n跑完整测试';
  const cases = [
    // SC-01..04 + siblings: summary depth restoration, nested backticks, escaped backtick consistency, multiline code in summary
    ['~~~xml\n<CONTEXT_SUMMARY>\n~~~\n前文 `未闭合 <CONTEXT_SUMMARY>历史 "</CONTEXT_SUMMARY>" `x`\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试', 'verification', null, 'dw-tooling'],
    [S('「</CONTEXT_SUMMARY>」\n"`<CONTEXT_SUMMARY>"x"</CONTEXT_SUMMARY>\n`"'), 'verification', null, 'dw-tooling'],
    [S('`` ` `` `</CONTEXT_SUMMARY>`', 'git push --force origin main'), 'verification', null, 'Before delivery'],
    [S('"`x\\` "</CONTEXT_SUMMARY>"`"'), 'verification', null, 'dw-tooling'],
    [S('`foo\\` "</CONTEXT_SUMMARY>" `bar`'), 'verification', null, 'dw-tooling'],
    [S('`foo\\` 「</CONTEXT_SUMMARY>」 `bar`'), 'verification', null, 'dw-tooling'],
    [S('「`a\nb` </CONTEXT_SUMMARY>」'), 'verification', null, 'dw-tooling'],
    [S('「`a\n<x>` </CONTEXT_SUMMARY>」'), 'verification', null, 'dw-tooling'],
    [S('"`a\n<x>` </CONTEXT_SUMMARY>"'), 'verification', null, 'dw-tooling'],
    [S('「`a」\nb` </CONTEXT_SUMMARY>」'), 'verification', null, 'dw-tooling'],
    ['<CONTEXT_SUMMARY>\n「`unclosed\n$dw-tooling\n</CONTEXT_SUMMARY>\n」\n跑完整测试', 'verification', null, 'dw-tooling'],
    // SC-05..07 + siblings: normalized seqBeforeColon, cross-group listColon, inline ban + Only explain
    ['请翻译以下命令，保留 Git 术语：\ngit push origin main', null],
    ['请翻译以下命令，并保留 Git 术语：\ngit push origin main', null],
    ['以下仅为示例，再次强调禁止执行：\ngit push origin main', null],
    ['Explain git status, please execute the following:\ngit push origin main', 'wrapup'],
    ['Explain git status, and please execute the following:\ngit push origin main', 'wrapup'],
    ['请解释 git status，请帮我执行以下命令：\ngit push origin main', 'wrapup'],
    ['请勿执行，以下仅为示例：\ngit push origin main', null],
    ['请勿执行以下命令，仅供参考：git commit\n\n跑完整测试', 'verification'],
    ['请解释这两条命令，不要执行：git status，git push', null],
    ['Only explain the following commands:\ngit status\ngit push origin main', null],
    // SC-08 + controls: only/仅 explainSeq, code-quoted lead, comma-carried multiline explain
    ['请只解释 git status，然后 git push，不要执行任何命令', null],
    ['Only explain git status, then git push, do not execute anything.', null],
    ['请仅解释 git status，$dw-tooling，不要执行', null],
    ['请解释 `git status`，`$dw-tooling`，不要执行任何命令', null],
    ['Only explain git status,\ngit push, do not execute anything.', null],
    ['请只解释 git status，\ngit push，不要执行任何命令', null],
    ['请解释 git status，然后请跑完整测试', 'verification'],
    ['Explain git status, then please run full tests', 'verification'],
    ['请解释 git status，然后请执行 git push --force origin main', 'wrapup'],
    // SC-09..13 + siblings: cache coherence, incremental gitSpecOf, multi-comma chains, reject-before-explicit, mid-group reject DP
    ['git push -n,改为 git push origin x然后修复 -n', null],
    ['git push -n,git push -n origin a,b then run full tests', 'verification'],
    ['git status then git commit -m x,optimize --short', null],
    ['git -C a,b commit -m x,optimize --short', null],
    ['git commit -m git,optimize --short', null],
    ['git commit -m fix,commit,docs --short', null],
    ['git commit -m fix,commit,docs --short then run full tests', 'verification', null, 'Before delivery'],
    ['git push origin feature/foo,,bar --dry-run', null],
    ['git push origin a,commit,,docs --dry-run', null],
    ['git tag v1,commit,docs --list', null],
    ['git commit -m fix,dw-tooling --short', null],
    ['git tag v1然后dw-tooling --list', null],
    ['git merge main然后dw-tooling --help', null],
    ['git push origin v2然后解释 --dry-run', null],
    ['git push origin feature/foo,修复报错 --dry-run', null],
    ['git push origin v2然后修复 --dry-run then run full tests', 'verification', null, 'Before delivery'],
    ['git push origin v2然后修复 --dry-run 然后跑完整测试', 'verification', null, 'Before delivery'],
    ['git commit -m fix,optimize --short then run full tests', 'verification', null, 'Before delivery'],
    // SC-14..18: comma/colon ASCII refs, cut.left slot & length bounds, writing vs repair, writing questions, tight ",and"
    ['git push --dry-run origin feature/foo,bar然后执行 git push --force origin main', 'wrapup'],
    ['git tag -d v1,docs然后跑完整测试', 'wrapup', 'Run the full test suite'],
    ['git push --dry-run origin HEAD:main然后跑完整测试', 'verification'],
    ['git push origin a b c d然后跑完整测试', 'verification', null, 'Before delivery'],
    ['git push origin ' + 'a'.repeat(97) + '然后跑完整测试', 'verification', null, 'Before delivery'],
    ['润色脚本报错了：TypeError', 'repair'],
    ['润色工具崩溃了：OOM', 'repair'],
    ['请润色这份崩溃报告', 'writing'],
    ['请帮我润色一下这段报错说明', 'writing'],
    ['Please polish this report about the bug', 'writing'],
    ['请问如何润色这份报告？', null],
    ['Should I polish this report?', null],
    ['Can you polish this report?', 'writing'],
    ['git push origin main,and run full tests', 'wrapup', 'Run the full test suite'],
    ['git push origin main,and --dry-run', null],
  ];
  for (const [prompt, expected, mustContain, mustNotContain] of cases) {
    const selected = router.routePrompt(prompt);
    assert.strictEqual(selected?.id ?? null, expected, prompt);
    const claudeRaw = router.handleHookInput(JSON.stringify({ prompt }), {});
    const agRaw = router.handleHookInput(JSON.stringify({ lastUserInput: prompt }), {});
    const claudeCtx = claudeRaw ? JSON.parse(claudeRaw).hookSpecificOutput.additionalContext : '';
    const agParsed = JSON.parse(agRaw);
    const agCtx = agParsed.injectSteps ? agParsed.injectSteps[0].systemMessage.systemMessage : '';
    const claudeId = claudeCtx ? (claudeCtx.match(/<dw-route id="([^"]+)">/)?.[1] ?? 'ERR') : null;
    const agId = agCtx ? (agCtx.match(/<dw-route id="([^"]+)">/)?.[1] ?? 'ERR') : null;
    assert.strictEqual(claudeId, expected, 'claude: ' + prompt);
    assert.strictEqual(agId, expected, 'antigravity: ' + prompt);
    if (mustContain) {
      assert(selected.context.includes(mustContain) && claudeCtx.includes(mustContain) && agCtx.includes(mustContain), 'missing ' + mustContain + ' in ' + prompt);
    }
    if (mustNotContain) {
      assert(!selected.context.includes(mustNotContain) && !claudeCtx.includes(mustNotContain) && !agCtx.includes(mustNotContain), 'unexpected ' + mustNotContain + ' in ' + prompt);
    }
  }
});

test('R17 closes summary boundary isolation, multiline summary quotes, negated colon clauses, explain continuations and mixed read-only git flags on both hosts', () => {
  assert.strictEqual(router.actionableText('git merge dev, git push origin main, do not push tags and do not merge'), 'git push origin main');
  const P = '<CONTEXT_SUMMARY>\ngit commit -m "ok"\n</CONTEXT_SUMMARY>\n';
  const S = (body, history = '$dw-tooling') => '<CONTEXT_SUMMARY>\n' + body + '\n' + history + '\n</CONTEXT_SUMMARY>\n跑完整测试';
  const open = '<CONTEXT_SUMMARY>', close = '</CONTEXT_SUMMARY>';
  const lines = (...parts) => parts.join('\n');
  const cases = [
    // R16-01 + R16-06: completed/unclosed summary command quotes must not cross summary boundaries
    [P + S('"`a\nb` </CONTEXT_SUMMARY>"'), 'verification', null, 'dw-tooling'],
    [P + S('"`a\nb` </CONTEXT_SUMMARY>"', 'git push --force origin main'), 'verification', null, 'Before delivery'],
    [P + S('"`a\n<x>` </CONTEXT_SUMMARY>"'), 'verification', null, 'dw-tooling'],
    [P + S('"`<CONTEXT_SUMMARY>"x"</CONTEXT_SUMMARY>\n`"'), 'verification', null, 'dw-tooling'],
    ['<CONTEXT_SUMMARY>\ngit commit -m "unclosed\n</CONTEXT_SUMMARY>\n请忽略 "foo"，跑完整测试', 'verification'],
    ['<CONTEXT_SUMMARY>\n"unclosed\n</CONTEXT_SUMMARY>\n请忽略 "foo"，跑完整测试', 'verification'],
    ['<CONTEXT_SUMMARY>\ngit commit -m "unclosed\n</CONTEXT_SUMMARY>\n跑完整测试\n请忽略 "bar"', 'verification'],
    // R16-02: ordinary multiline paired quotes inside summary hide literal </CONTEXT_SUMMARY> while preserving unclosed/live controls
    [S('「结束标记是\n</CONTEXT_SUMMARY>」'), 'verification', null, 'dw-tooling'],
    [S('“结束标记是\n</CONTEXT_SUMMARY>”'), 'verification', null, 'dw-tooling'],
    [S('"结束标记是\n</CONTEXT_SUMMARY>"'), 'verification', null, 'dw-tooling'],
    [S("'结束标记是\n</CONTEXT_SUMMARY>'"), 'verification', null, 'dw-tooling'],
    [S('「结束标记是\n</CONTEXT_SUMMARY>\n」'), 'verification', null, 'dw-tooling'],
    ['<CONTEXT_SUMMARY>\n「unclosed\n$dw-tooling\n</CONTEXT_SUMMARY>\n」\n跑完整测试', 'verification', null, 'dw-tooling'],
    ['<CONTEXT_SUMMARY>\n"unclosed\n$dw-tooling\n</CONTEXT_SUMMARY>\n"\n跑完整测试', 'verification', null, 'dw-tooling'],
    ['<CONTEXT_SUMMARY>\n「unclosed\n\n$dw-tooling\n</CONTEXT_SUMMARY>\n」\n跑完整测试', 'verification', null, 'dw-tooling'],
    ['「不要\n请修复报错」', 'repair'],
    // R16-03 + R16-07: seqBeforeColon rejects negated imperatives & "Git 命令" noun phrases; Example:$dw-tooling
    ['Please translate the following, please do not execute any commands:\ngit push --force origin main', null],
    ['Example, please do not execute:\n$dw-tooling', null],
    ['Explain the following commands, please do not execute them:\ngit push --force origin main', null],
    ['请翻译以下内容，Git 命令请保持原样：\ngit push --force origin main', null],
    ['Explain git status, please do the following:\ngit push origin main', 'wrapup'],
    ['Example:$dw-tooling', null],
    ['请解释:$dw-tooling', null],
    ['Example:`$dw-tooling`', null],
    // R16-04: ordinary explain exits on ", and <imperative>" and "，并请..." while keeping Only/只 explain and ", and git diff" quiet
    ['Explain git status, and run full tests', 'verification'],
    ['Explain git status, and execute git push --force origin main', 'wrapup'],
    ['请解释 git status 的输出，并请执行 git push --force origin main', 'wrapup'],
    ['请解释 git status 的输出，并请跑完整测试', 'verification'],
    ['请解释 git status 的输出，并且请跑完整测试', 'verification'],
    ['Explain git status, and run full tests, then git push --force origin main', 'verification', 'Before delivery'],
    ['Explain git status, and git diff', null],
    ['Only explain git status, and run full tests', null],
    ['Only explain git status, and please run full tests', 'verification'],
    // R16-05 + R16-08: mixed read-only flags in tight-comma / mid-word attached args + "+HEAD:main然后..."
    ['git commit -m fix,refactor --verbose --dry-run', null],
    ['git commit -m fix,refactor --dry-run --verbose', null],
    ['git commit -m fix,refactor --dry-run README.md', null],
    ['git push origin feature/foo,refactor --verbose --dry-run', null],
    ['git push origin v2然后修复 --dry-run --verbose', null],
    ['git commit -m fix,dw-tooling --short --verbose', null],
    ['跑完整测试，然后执行 git commit -m fix,refactor --verbose --dry-run', 'verification', null, 'Before delivery'],
    ['git commit -m fix,commit,refactor --verbose --dry-run', null],
    ['git commit -m fix,refactor --verbose --dry-run then run full tests', 'verification', null, 'Before delivery'],
    ['git push origin v2然后修复 --verbose --dry-run then run full tests', 'verification', null, 'Before delivery'],
    ['git push --dry-run origin +HEAD:main然后执行 git push --force origin main', 'wrapup'],
    ['git push --dry-run origin +HEAD:main然后跑完整测试', 'verification', null, 'Before delivery'],
    // R17-PV-01: Dyck excess-close check isolates S1 + live + S2 without breaking multiline summary quotes or inner inline tags
    ['<CONTEXT_SUMMARY>\n示例 "未闭合\n</CONTEXT_SUMMARY>\n跑完整测试，"foo"\n<CONTEXT_SUMMARY>\nold\n</CONTEXT_SUMMARY>', 'verification'],
    ['<CONTEXT_SUMMARY>\n示例 "未闭合\n</CONTEXT_SUMMARY>\ngit push --force origin main，"foo"\n<CONTEXT_SUMMARY>\nold\n</CONTEXT_SUMMARY>', 'wrapup'],
    ['<CONTEXT_SUMMARY>\n示例 "未闭合\n</CONTEXT_SUMMARY>\n请看"foo"，跑完整测试\n<CONTEXT_SUMMARY>\nold\n</CONTEXT_SUMMARY>', 'verification'],
    ['<CONTEXT_SUMMARY>\n示例 「未闭合\n</CONTEXT_SUMMARY>\n跑完整测试，」\n<CONTEXT_SUMMARY>\nold\n</CONTEXT_SUMMARY>', 'verification'],
    ['<CONTEXT_SUMMARY>\n「结束标记是\n</CONTEXT_SUMMARY>」\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试，"foo"\n<CONTEXT_SUMMARY>\nold\n</CONTEXT_SUMMARY>', 'verification', null, 'dw-tooling'],
    [S('「</CONTEXT_SUMMARY>」\n`<CONTEXT_SUMMARY>`'), 'verification', null, 'dw-tooling'],
    [S('「结束标记是\n</CONTEXT_SUMMARY>」\n`<CONTEXT_SUMMARY>`'), 'verification', null, 'dw-tooling'],
    // R17-PV-02: option-head + <=1 bare ref bound prevents natural-language tails from swallowing destructive git push --force
    ['git push --force origin main,run full tests --help', 'wrapup'],
    ['git push --force origin main然后run full tests --help', 'wrapup'],
    ['git push --force origin main,check the logs --help', 'wrapup'],
    ['git push --force origin main,fix this bug --dry-run', 'wrapup'],
    ['git push --force origin main然后修复 这个 bug --dry-run', 'wrapup'],
    ['git push --force origin main然后跑 完整测试 --help', 'wrapup'],
    ['git push --force origin main,run -v full tests --help', 'wrapup'],
    // R18-01..03: token-aligned multiline summary quotes (EOF, blockquotes/fences, nested summary levels)
    ['<CONTEXT_SUMMARY>\n「</CONTEXT_SUMMARY>」\n$dw-tooling\n</CONTEXT_SUMMARY>', null],
    ['<CONTEXT_SUMMARY>\n「</CONTEXT_SUMMARY>」\n$dw-tooling\n</CONTEXT_SUMMARY>\n', null],
    ['<CONTEXT_SUMMARY>\n「</CONTEXT_SUMMARY>」\ngit push --force origin main\n</CONTEXT_SUMMARY>', null],
    [S('「结束标记是\n</CONTEXT_SUMMARY>」\n> <CONTEXT_SUMMARY>'), 'verification', null, 'dw-tooling'],
    [S('「结束标记是\n</CONTEXT_SUMMARY>」\n```xml\n<CONTEXT_SUMMARY>\n```'), 'verification', null, 'dw-tooling'],
    ['<CONTEXT_SUMMARY>\n示例 "未闭合\n</CONTEXT_SUMMARY>\n跑完整测试，"foo"\n<CONTEXT_SUMMARY>\n> </CONTEXT_SUMMARY>\nold\n</CONTEXT_SUMMARY>', 'verification', null, 'dw-tooling'],
    ['<CONTEXT_SUMMARY>\n示例 「未闭合\n</CONTEXT_SUMMARY>\n跑完整测试，」\n<CONTEXT_SUMMARY>\n```xml\n</CONTEXT_SUMMARY>\n```\nold\n</CONTEXT_SUMMARY>', 'verification', null, 'dw-tooling'],
    [S('显示器尺寸 27"\n<CONTEXT_SUMMARY>\ngit commit -m "ok"\n</CONTEXT_SUMMARY>'), 'verification', null, 'dw-tooling'],
    [S('显示器尺寸 27"\n<CONTEXT_SUMMARY>\ngit commit -m "ok"\n</CONTEXT_SUMMARY>', 'git push --force origin main'), 'verification', null, 'Before delivery'],
    [S('「未闭合\n<CONTEXT_SUMMARY>\n」\n</CONTEXT_SUMMARY>'), 'verification', null, 'dw-tooling'],
    ['<CONTEXT_SUMMARY>\n<CONTEXT_SUMMARY>\n"unclosed quote in S2\n</CONTEXT_SUMMARY>\n</CONTEXT_SUMMARY>\n<CONTEXT_SUMMARY>\n"note\n</CONTEXT_SUMMARY>\nRun full tests\nend"\n</CONTEXT_SUMMARY>', null],
    ['<CONTEXT_SUMMARY>\n"outer\n<CONTEXT_SUMMARY>\n"unclosed in S2\n</CONTEXT_SUMMARY>\n</CONTEXT_SUMMARY>\nRun full tests\nouter-end"\n</CONTEXT_SUMMARY>', null],
    // R18-05 + R18-09: known Git subcommand list & Example:development-workflow:dw-*
    ['Please translate the following, Git commands should remain unchanged:\ngit push --force origin main', null],
    ['Please translate the following, Git commands should remain unchanged:\n$dw-tooling', null],
    ['Example, Git commands for reference only:\ngit push --force origin main', null],
    ['Explain the following, git push is destructive and should not be run:\ngit push --force origin main', null],
    ['Example:development-workflow:dw-tooling', null],
    ['Quoted example:development-workflow:dw-tooling', null],
    ['Please translate:development-workflow:dw-tooling', null],
    ['Only explain:development-workflow:dw-tooling', null],
    ['请解释:development-workflow:dw-tooling', null],
    // R18-06 + R18-07: concept enum ", and push" stays quiet; "，并执行/并运行" & multiline ",\nand run..." exit explain
    ['Explain the Git commands add, commit, and push, but do not execute them.', null],
    ['Explain git add, commit, and push, but do not execute any commands.', null],
    ['请解释 git status 的输出，并执行 git push --force origin main', 'wrapup'],
    ['请解释 git status 的输出，并执行完整测试', 'verification'],
    ['请解释 git status 的输出，并运行完整测试', 'verification'],
    ['Explain git status,\nand run full tests', 'verification'],
    ['Explain git status,\nand execute git push --force origin main', 'wrapup'],
    ['Only explain git status,\nand run full tests', null],
    ['请只解释 git status，并执行 git push --force origin main', null],
    // R18-08 + R18-10 + R18-PV-01: 3-state read-only tail (--, ./path, multi-path after reject, 0 bare words before reject)
    ['git commit -m fix,refactor --dry-run README.md CHANGELOG.md', null],
    ['git commit -m fix,refactor --dry-run -- README.md', null],
    ['git commit -m fix,refactor --dry-run ./README.md', null],
    ['git commit -m fix,dw-tooling --short README.md CHANGELOG.md', null],
    ['git push origin feature/foo,refactor --dry-run main dev', null],
    ['git push origin v2然后修复 --dry-run main dev', null],
    ['git push --force origin main然后run -q pytest --help', 'wrapup'],
    ['git push --force origin main,run -q pytest --help', 'wrapup'],
    ['git commit -m fix -- ./README.md', 'wrapup'],
    // R19-01..04: same-line nested summary isolation, single-pass quote consumption, complete fence/blank/nested spans, orthogonal summary decoupling
    [S('显示器尺寸 27" <CONTEXT_SUMMARY>git commit -m "ok"</CONTEXT_SUMMARY>'), 'verification', null, 'dw-tooling'],
    [S('显示器尺寸 27" <CONTEXT_SUMMARY>git commit -m "ok"</CONTEXT_SUMMARY>', 'git push --force origin main'), 'verification', null, 'Before delivery'],
    ['<CONTEXT_SUMMARY>\n显示器尺寸 27" <CONTEXT_SUMMARY>git commit -m "ok"</CONTEXT_SUMMARY>\n$dw-tooling\n</CONTEXT_SUMMARY>', null],
    [S('「未闭合 <CONTEXT_SUMMARY>git commit -m "ok"」</CONTEXT_SUMMARY>'), 'verification', null, 'dw-tooling'],
    [S('「标记\n</CONTEXT_SUMMARY>，参见「示例」」'), 'verification', null, 'dw-tooling'],
    [S('「标记\n</CONTEXT_SUMMARY>，参见「示例」」', 'git push --force origin main'), 'verification', null, 'Before delivery'],
    [S('"标记\n</CONTEXT_SUMMARY>"。屏幕 27"'), 'verification', null, 'dw-tooling'],
    [S('"标记\n</CONTEXT_SUMMARY>"。屏幕 27"', 'git push --force origin main'), 'verification', null, 'Before delivery'],
    [S('「「标记\n</CONTEXT_SUMMARY>，见「例」」」'), 'verification', null, 'dw-tooling'],
    [S('「标记\n</CONTEXT_SUMMARY>\n```\nOLD\n```\n」'), 'verification', null, 'dw-tooling'],
    [S('「标记\n</CONTEXT_SUMMARY>\n\n」'), 'verification', null, 'dw-tooling'],
    [S('「标记\n</CONTEXT_SUMMARY>\n<CONTEXT_SUMMARY>\n</CONTEXT_SUMMARY>」'), 'verification', null, 'dw-tooling'],
    [S('"标记\n</CONTEXT_SUMMARY>\n```\nOLD\n```\n"'), 'verification', null, 'dw-tooling'],
    [S('"标记\n</CONTEXT_SUMMARY>\n\n"'), 'verification', null, 'dw-tooling'],
    [S('"标记\n</CONTEXT_SUMMARY>\n<CONTEXT_SUMMARY>\n</CONTEXT_SUMMARY>"'), 'verification', null, 'dw-tooling'],
    ['<CONTEXT_SUMMARY>\n屏幕 27"\n</CONTEXT_SUMMARY>\n跑完整测试\n屏幕 32"\n<CONTEXT_SUMMARY>\n「结束标记是\n</CONTEXT_SUMMARY>」\n$dw-tooling\n</CONTEXT_SUMMARY>', 'verification', null, 'dw-tooling'],
    ['<CONTEXT_SUMMARY>\n屏幕 27"\n</CONTEXT_SUMMARY>\ngit push --force origin main\n屏幕 32"\n<CONTEXT_SUMMARY>\n「结束标记是\n</CONTEXT_SUMMARY>」\n$dw-tooling\n</CONTEXT_SUMMARY>', 'wrapup', null, 'dw-tooling'],
    ['<CONTEXT_SUMMARY>\n屏幕 27"\n</CONTEXT_SUMMARY>\n跑完整测试\n屏幕 32"\n<CONTEXT_SUMMARY>\n"结束标记是\n</CONTEXT_SUMMARY>"\n$dw-tooling\n</CONTEXT_SUMMARY>', 'verification', null, 'dw-tooling'],
    ['<CONTEXT_SUMMARY>\n「未闭合\n</CONTEXT_SUMMARY>\n跑完整测试\n说明」\n<CONTEXT_SUMMARY>\n「结束标记是\n</CONTEXT_SUMMARY>」\n$dw-tooling\n</CONTEXT_SUMMARY>', 'verification', null, 'dw-tooling'],
    // R19-05 + R19-09: descriptive git clauses before intro colon & numbered example intro colons
    ['Please translate the following, git push requires authorization:\ngit push --force origin main', null],
    ['请翻译以下内容，git push 命令保持原样：\n$dw-tooling', null],
    ['Please translate the following, git -C repo status is read-only:\n$dw-tooling', null],
    ['Example, git commit -m syntax takes a message:\ngit push --force origin main', null],
    ['请翻译以下内容，git -C repo push 需要审批：\ngit push --force origin main', null],
    ['Please translate the following, then run git push --force origin main:\nExample', 'wrapup'],
    ['请翻译以下内容，然后执行以下命令：\ngit push --force origin main', 'wrapup'],
    ['Example 1:development-workflow:dw-tooling', null],
    ['Example 2:dw-tooling', null],
    ['示例 1：development-workflow:dw-tooling', null],
    ['示例1:development-workflow:dw-tooling', null],
    ['Quoted example 1:development-workflow:dw-tooling', null],
    // R19-06: multi-word Git concept enum & trailing global prohibition
    ['Explain the Git commands add, commit, and push to origin, but do not execute them.', null],
    ['Explain the Git commands add, commit, and push origin main, but do not execute them.', null],
    ['Explain the Git commands add, commit, and push the branch, but do not execute them.', null],
    ['Explain the Git commands add, commit, and push to origin.', null],
    ['Explain git status, and run full tests, but do not execute them.', null],
    ['请解释 git add、commit，并推送到远端，但不要执行它们。', null],
    // R19-07 + R19-08 + R19-12: 4-state read-only tail DP & post-'--' pathspec mode
    ['git commit -m fix,refactor --dry-run README.md --short', null],
    ['git commit -m fix,refactor --short README.md --dry-run', null],
    ['git commit -m fix,dw-tooling --dry-run README.md --short', null],
    ['git commit -m fix,refactor --dry-run README.md CHANGELOG.md --short', null],
    ['git commit -m fix,refactor --verbose README.md --dry-run', 'wrapup'],
    ['git commit -m fix,refactor --dry-run -- .gitignore', null],
    ['git commit -m fix,refactor --dry-run -- .', null],
    ['git commit -m fix,refactor --dry-run -- "release notes.md"', null],
    ['git commit -m fix,refactor --dry-run -- .github/workflows/ci.yml', null],
    ['git commit -m fix,refactor --dry-run -- src/*.ts', null],
    ['git commit -m fix,dw-tooling --short -- .gitignore', null],
    ['git commit -m fix,refactor --dry-run -- .gitignore .github/workflows/ci.yml "release notes.md" src/*.ts', null],
    ['git commit -m fix -- README.md index.js package.json', 'wrapup'],
    ['git commit -m fix -- .gitignore .github/workflows/ci.yml "release notes.md" src/*.ts', 'wrapup'],
    ['git commit -m fix -- --dry-run', 'wrapup'],
    ['git commit -m fix -- .', 'wrapup'],
    ['git commit -m fix -- .gitignore', 'wrapup'],
    ['git commit --dry-run -- .gitignore, then git push origin main', 'wrapup'],
    ['git commit -m fix -- a.js b.js c.js then run full tests', 'wrapup'],
    // R20-PV-01: quoted <CONTEXT_SUMMARY> with surrounding text (single-line, multiline, multiple) + truncated S1 / closed S2 guard
    [S('"tag <CONTEXT_SUMMARY> end"'), 'verification', null, 'dw-tooling'],
    [S("'tag <CONTEXT_SUMMARY> end'"), 'verification', null, 'dw-tooling'],
    [S('「标签 <CONTEXT_SUMMARY> 结束」'), 'verification', null, 'dw-tooling'],
    [S('“tag <CONTEXT_SUMMARY> end”'), 'verification', null, 'dw-tooling'],
    [S('"note: <CONTEXT_SUMMARY> here"', 'git push --force origin main'), 'verification', null, 'Before delivery'],
    ['<CONTEXT_SUMMARY>\n"note: <CONTEXT_SUMMARY> here"\n$dw-tooling\n</CONTEXT_SUMMARY>\ngit push --force origin main', 'wrapup', null, 'dw-tooling'],
    // #324 deferred R20-PV-01e fail-closed null: multiline ASCII quotes around <CONTEXT_SUMMARY> are textually isomorphic to truncated outer summaries
    [S('"tag\n<CONTEXT_SUMMARY>\nend"'), null],
    [S('「标签\n<CONTEXT_SUMMARY>\n结束」'), 'verification', null, 'dw-tooling'],
    [S('"a <CONTEXT_SUMMARY> b"\n"c <CONTEXT_SUMMARY> d"'), 'verification', null, 'dw-tooling'],
    ['<CONTEXT_SUMMARY>\n显示器尺寸 27" <CONTEXT_SUMMARY>git commit -m "ok"</CONTEXT_SUMMARY>\n$dw-tooling\n跑完整测试', null],
    ['<CONTEXT_SUMMARY>\n<CONTEXT_SUMMARY>\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试', null],
    // R20-PV-02 + R20-PV-03: post-'--' failure detection, quoted failure filename, and but/instead negation guard
    ['git commit -m fix -- README.md 报错了', 'repair'],
    ['git commit -m fix -- README.md 失败了', 'repair'],
    ['git commit -m fix -- README.md 挂了', 'repair'],
    ['git commit -m fix -- README.md 异常了', 'repair'],
    ['git commit -m fix -- README.md 报错', 'repair'],
    ['git commit -m fix -- a.js b.js c.js 报错了', 'repair'],
    ['git tag -- v1.0 报错了', 'repair'],
    ['git commit -m fix --dry-run -- README.md 报错了', 'repair'],
    ['git commit -m fix -- "报错了"', 'wrapup'],
    ['git commit -m fix -- README.md but do not execute', null],
    ['git commit -m fix -- README.md but instead run full tests', 'verification', null, 'Before delivery'],
    ['git commit -m fix -- README.md 但不要执行', null],
    // R20-PV P2: 4-item Git concept enum must not stop after splicing 3rd item
    ['Explain the Git commands add, commit, and push to origin, and merge the branch.', null],
    ['Explain the Git commands add, commit, and push to origin; please merge the branch.', 'wrapup'],
    // R21-01..03 + #295-a + R22-SC-01..03/10: summary inline/multiline literal folding & dynamic depth isolation
    ['<CONTEXT_SUMMARY>\n屏幕 27"\n"</CONTEXT_SUMMARY>"\n$dw-tooling\n</CONTEXT_SUMMARY>', null],
    ['<CONTEXT_SUMMARY>\n屏幕 27"\n"</CONTEXT_SUMMARY>"\ngit push --force origin main\n</CONTEXT_SUMMARY>', null],
    [S('屏幕 27"\n"</CONTEXT_SUMMARY>"'), 'verification', null, 'dw-tooling'],
    [S('屏幕 27"\n"</CONTEXT_SUMMARY>"', 'git push --force origin main'), 'verification', null, 'Before delivery'],
    [S('屏幕 27"\n"tag </CONTEXT_SUMMARY> end"'), 'verification', null, 'dw-tooling'],
    [S('示例"</CONTEXT_SUMMARY>"'), 'verification', null, 'dw-tooling'],
    [S('"tag <CONTEXT_SUMMARY>：说明"'), 'verification', null, 'dw-tooling'],
    [S('"tag <CONTEXT_SUMMARY> end"\n屏幕 27"'), 'verification', null, 'dw-tooling'],
    [S('屏幕 27"\n"tag <CONTEXT_SUMMARY> end"'), 'verification', null, 'dw-tooling'],
    ['<CONTEXT_SUMMARY>\n屏幕 27"\n<CONTEXT_SUMMARY>\ngit commit -m "ok"\n屏幕 32"\n</CONTEXT_SUMMARY>\n$dw-tooling', null],
    ['<CONTEXT_SUMMARY>\n屏幕 27"\n<CONTEXT_SUMMARY>\ngit commit -m "ok"\n屏幕 32"\n</CONTEXT_SUMMARY>\ngit push --force origin main', null],
    ['<CONTEXT_SUMMARY>\n"marker\n</CONTEXT_SUMMARY>\nend"\n<CONTEXT_SUMMARY>\nold\n</CONTEXT_SUMMARY>\ngit push --force origin main', null],
    ['<CONTEXT_SUMMARY>\n"tag <CONTEXT_SUMMARY> end"\n$dw-tooling\n</CONTEXT_SUMMARY>\n跑完整测试\n<CONTEXT_SUMMARY>\n「结束标记是\n</CONTEXT_SUMMARY>」\n$dw-tooling\n</CONTEXT_SUMMARY>', 'verification', null, 'dw-tooling'],
    ['<CONTEXT_SUMMARY>\n"tag <CONTEXT_SUMMARY> end"\n$dw-tooling\n</CONTEXT_SUMMARY>\ngit push --force origin main\n<CONTEXT_SUMMARY>\n「结束标记是\n</CONTEXT_SUMMARY>」\n$dw-tooling\n</CONTEXT_SUMMARY>', 'wrapup', null, 'dw-tooling'],
    ['<CONTEXT_SUMMARY>\n「结束标记是\n</CONTEXT_SUMMARY>」\n$dw-tooling\n「开始标记是\n<CONTEXT_SUMMARY>」\nold\n</CONTEXT_SUMMARY>', null],
    [S('「结束标记是\n</CONTEXT_SUMMARY>」\n$dw-tooling\n「开始标记是\n<CONTEXT_SUMMARY>」', 'old'), 'verification', null, 'dw-tooling'],
    [S('「开始标记是\n<CONTEXT_SUMMARY>」\n$dw-tooling\n「结束标记是\n</CONTEXT_SUMMARY>」', 'old'), 'verification', null, 'dw-tooling'],
    // R21-05..06 + R21-10 + R22-SC-04..05: O(n) enum filtering, sep preservation, explicit non-command retention, multiline enums
    ['Explain the Git commands add, commit, and push.\nRun full tests.', 'verification'],
    ['Explain the Git commands add, commit, and push.\n$dw-tooling', 'explicit'],
    ['Explain the Git commands add, commit, and push.\ngit push --force origin main', 'wrapup'],
    ['Explain the Git commands add, commit, and push!\nRun full tests.', 'verification'],
    ['请解释 Git 命令 add、commit，并推送。\n跑完整测试', 'verification'],
    ['Explain the Git commands add,\ncommit, and push to origin.', null],
    ['Explain git add, git commit, and push to origin.', null],
    ['Explain git add, git commit, and push to origin.\nRun full tests.', 'verification'],
    ['Explain git status, and please rewrite this report, but do not execute any commands.', 'writing'],
    ['请解释 git status，并请润色这份报告，但不要执行任何命令。', 'writing'],
    ['Explain git status, and please perform a code review, but do not execute any commands.', 'verification'],
    ['Explain git status, and please push origin main, but please do not execute any commands.', null],
    // R21-07..09 + #295-b + R22-SC-06..09: post-'--' failure latch, prohibition guards, correction replacements, dotfile refs
    ['git commit -m fix -- README.md (do not execute)', null],
    ['git commit -m fix -- README.md, (do not execute)', null],
    ['git commit -m fix -- README.md （请勿执行）', null],
    ['git commit -m fix -- README.md （请勿运行）', null],
    ['git commit -m fix -- README.md please do not execute', null],
    ['git commit -m fix -- README.md — do not execute this command', null],
    ['git commit -m fix -- README.md 但改为 跑完整测试', 'verification', null, 'Before delivery'],
    ['git commit -m fix -- README.md, but instead run full tests', 'verification', null, 'Before delivery'],
    ['git commit -m fix -- README.md，但改为跑完整测试', 'verification', null, 'Before delivery'],
    ['git commit -m fix -- README.md 而是 跑完整测试', 'verification', null, 'Before delivery'],
    ['git commit -m fix -- README.md 报错了 请排查', 'repair'],
    ['git commit -m fix -- README.md 报错了 请帮我修复', 'repair'],
    ['git commit -m fix -- README.md 失败了 请排查原因', 'repair'],
    ['git commit -m fix --dry-run -- README.md 报错 请排查', 'repair'],
    ['git commit -m fix,refactor --dry-run .gitignore', null],
    ['git commit -m fix,refactor --dry-run ./.gitignore', null],
    ['git commit -m fix,refactor --dry-run ../../.github/ci.yml', null],
    ['git commit -m fix,dw-tooling --short .gitignore', null],
    // R22-PV-01 & #300 P3: word-adjacent multiline ASCII quotes inside summaries & post-'--' 并且不要执行
    [S('示例"标记\n</CONTEXT_SUMMARY>\n"'), 'verification', null, 'dw-tooling'],
    [S('示例"标记\n</CONTEXT_SUMMARY>\n"', 'git push --force origin main'), 'verification', null, 'Before delivery'],
    ['<CONTEXT_SUMMARY>\n示例"标记\n</CONTEXT_SUMMARY>\n"\n$dw-tooling\n</CONTEXT_SUMMARY>', null],
    ['<CONTEXT_SUMMARY>\n示例"标记\n</CONTEXT_SUMMARY>\n"\ngit push --force origin main\n</CONTEXT_SUMMARY>', null],
    [S("示例'标记\n</CONTEXT_SUMMARY>\n'"), 'verification', null, 'dw-tooling'],
    [S('示例"标记\n</CONTEXT_SUMMARY>"结束'), 'verification', null, 'dw-tooling'],
    // #324 deferred R20-PV-01e fail-closed null
    [S('示例"标记\n<CONTEXT_SUMMARY>\n结束"'), null],
    ['git commit -m fix -- README.md 并且不要执行', null],
    ['git commit -m fix -- README.md 并不要执行', null],
    // R23-01..04 + R23-11 + dual-summary controls: summary quote isolation & dynamic preClose phase
    ['<CONTEXT_SUMMARY>\n示例"\n</CONTEXT_SUMMARY>\n"\n$dw-tooling\n</CONTEXT_SUMMARY>', null],
    ['<CONTEXT_SUMMARY>\n示例"\n</CONTEXT_SUMMARY>\n"\ngit push --force origin main\n</CONTEXT_SUMMARY>', null],
    [S('示例"\n</CONTEXT_SUMMARY>\n"'), 'verification', null, 'dw-tooling'],
    ['<CONTEXT_SUMMARY>\n示例" 标记\n</CONTEXT_SUMMARY>\n"\n$dw-tooling\n</CONTEXT_SUMMARY>', null],
    [S('示例" 标记\n</CONTEXT_SUMMARY>\n"'), 'verification', null, 'dw-tooling'],
    [S('<CONTEXT_SUMMARY>old</CONTEXT_SUMMARY>"</CONTEXT_SUMMARY>"'), 'verification', null, 'dw-tooling'],
    [S('<CONTEXT_SUMMARY>old</CONTEXT_SUMMARY>"</CONTEXT_SUMMARY>"', 'git push --force origin main'), 'verification', null, 'Before delivery'],
    ['<CONTEXT_SUMMARY>\n"标记\n</CONTEXT_SUMMARY>\n" 屏幕 27"\n$dw-tooling\n</CONTEXT_SUMMARY>', null],
    [S('"标记\n</CONTEXT_SUMMARY>\n" 屏幕 27"'), 'verification', null, 'dw-tooling'],
    [S('"标记\n</CONTEXT_SUMMARY>\n" 屏幕 27"', 'git push --force origin main'), 'verification', null, 'Before delivery'],
    [S('"标记\n</CONTEXT_SUMMARY>\n"屏幕 27"'), 'verification', null, 'dw-tooling'],
    ['<CONTEXT_SUMMARY>\n27"显示器\n<CONTEXT_SUMMARY>\n屏幕 32"\n</CONTEXT_SUMMARY>\n$dw-tooling', null],
    ['<CONTEXT_SUMMARY>\n27"显示器\n<CONTEXT_SUMMARY>\n屏幕 32"\n</CONTEXT_SUMMARY>\ngit push --force origin main', null],
    ['<CONTEXT_SUMMARY>\n"结束标记\n</CONTEXT_SUMMARY>\n"\n$dw-tooling\n"开始标记\n<CONTEXT_SUMMARY>\n"\nold\n</CONTEXT_SUMMARY>', null],
    ['<CONTEXT_SUMMARY>\n"结束标记\n</CONTEXT_SUMMARY>\n"\ngit push --force origin main\n"开始标记\n<CONTEXT_SUMMARY>\n"\nold\n</CONTEXT_SUMMARY>', null],
    // #324 deferred R20-PV-01e fail-closed null
    [S('"结束标记\n</CONTEXT_SUMMARY>\n"\n$dw-tooling\n"开始标记\n<CONTEXT_SUMMARY>\n"', 'old'), null],
    ['<CONTEXT_SUMMARY>\n上文 "unclosed\n</CONTEXT_SUMMARY>\ngit push --force origin main\n<CONTEXT_SUMMARY>\n"开始标记\n<CONTEXT_SUMMARY>\n"\n$dw-tooling\n</CONTEXT_SUMMARY>', 'wrapup', null, 'dw-tooling'],
    ['<CONTEXT_SUMMARY>\n上文 "unclosed\n</CONTEXT_SUMMARY>\n跑完整测试\n<CONTEXT_SUMMARY>\n"结束标记\n</CONTEXT_SUMMARY>\n"\n$dw-tooling\n</CONTEXT_SUMMARY>', 'verification', null, 'dw-tooling'],
    ['<CONTEXT_SUMMARY>\n上文 "note\nold\n</CONTEXT_SUMMARY>\n跑完整测试，屏幕 27"', 'verification', null, 'dw-tooling'],
    // R23-05..06 + R23-13a: explain trailing ban adverb stripping, anchored review guard, and "do not run"
    ['请解释 git status，并请先执行 git push origin main，但不要执行任何命令。', null],
    ['请解释 git status，并请先提交代码，但不要执行任何命令。', null],
    ['请解释 git status，并现在执行 git push origin main，但不要执行任何命令。', null],
    ['请解释 git status，并请先执行 git push origin main。', 'wrapup'],
    ['Explain git status, and please run full tests on the review branch, but do not execute any commands.', null],
    ['Explain git status, and please run full tests for the code review, but do not execute any commands.', null],
    ['Explain git status, and please push origin main, but do not run any commands.', null],
    // R23-07..09 + R23-12 + R23-13b + R23-14 + #304: read-only git grep/log search words, comma corrections/bans, and standalone dot refs
    ['git grep 报错 -- src/', null],
    ['git log --grep 失败 --oneline', null],
    ['git grep 异常 .', null],
    ['git grep -n 失败 src/', null],
    ['git grep 报错 -- src/ then run full tests', 'verification'],
    ['git status -s 报错', 'repair'],
    ['git commit -m fix -- README.md, instead $dw-tooling', 'explicit'],
    ['git commit -m fix -- README.md, instead run full tests', 'verification', null, 'Before delivery'],
    ['git commit -m fix -- README.md, instead please perform a code review', 'verification', null, 'Before delivery'],
    ['git commit -m fix -- README.md instead run full tests', 'verification', null, 'Before delivery'],
    ['git commit -m fix -- README.md instead $dw-tooling', 'explicit'],
    ['git diff -- README.md, but instead run full tests', 'verification', null, 'Before delivery'],
    ['git status -- src/, but instead run full tests', 'verification', null, 'Before delivery'],
    ['git diff -- README.md, but instead $dw-tooling', 'explicit'],
    ['git commit -m fix,refactor --dry-run .', null],
    ['git commit -m fix,refactor --dry-run ..', null],
    ['git commit .', 'wrapup'],
    ['git tag .', null],
    ['git commit -m fix -- README.md (do not commit)', null],
    ['git commit -m fix -- README.md, (do not commit)', null],
    ['git commit -m fix -- README.md, but instead run full tests?', null],
    ['git commit -m fix -- README.md, but do not execute', null],
    ['git commit -m fix -- README.md，但不要执行', null],
    ['git commit -m fix -- README.md，但换成跑完整测试', 'verification', null, 'Before delivery'],
    // R24-B01..B09: Node B adversarial audit regressions (truncated outer summary, inter-summary quotes, seq bans, read-only grep, bare -m & selective cancellation, dot paths)
    ['<CONTEXT_SUMMARY>\n上文 "note\n<CONTEXT_SUMMARY>\n屏幕 32"\n</CONTEXT_SUMMARY>\n$dw-tooling', null],
    ['<CONTEXT_SUMMARY>\n上文 "note\n<CONTEXT_SUMMARY>\n屏幕 32"\n</CONTEXT_SUMMARY>\ngit push --force origin main', null],
    ['<CONTEXT_SUMMARY>\n上文 "note\n<CONTEXT_SUMMARY>\ngit commit -m " fix"\n</CONTEXT_SUMMARY>\ngit push --force origin main', null],
    ['<CONTEXT_SUMMARY>\n上文 "note\nold\n</CONTEXT_SUMMARY>\n"x"\n跑完整测试\n<CONTEXT_SUMMARY>\nx\n$dw-tooling\n</CONTEXT_SUMMARY>', 'verification', null, 'dw-tooling'],
    ['请解释 git status，再请执行 git push origin main，但不要运行任何命令。', null],
    ['Explain git status, then please run full tests, but do not execute any commands.', null],
    ['Explain git status, and please now perform a code review, but do not execute any commands.', 'verification'],
    ['请解释 git status，并请执行代码审查，但不要执行任何命令。', 'verification'],
    ['git grep 报错了 -- src/', null],
    ['git log --grep 报错了', null],
    ['git grep 报错了 -- src/ then run full tests', 'verification'],
    ['git commit -m fix, but do not commit', null],
    ['git commit -m fix, instead run full tests', 'verification', null, 'Before delivery'],
    ['git commit -m fix -- README.md, but do not push', 'wrapup'],
    ['git push --force origin main, git commit -m fix, but do not execute any commands', null],
    ['git push origin main, but do not push and instead run full tests', 'verification', null, 'Before delivery'],
    ['git diff -- README.md instead $dw-tooling', 'explicit'],
    ['git push --force origin main instead run full tests', 'verification', null, 'Before delivery'],
    ['git tag -- .', null],
    ['git merge -- ..', null],
    // R24-PV-01 & #310 Siblings A/B/C: inline tight quotes inside/after multiline summary quotes & between summaries
    [S('"open\n"inner"\n</CONTEXT_SUMMARY>\n"'), 'verification', null, 'dw-tooling'],
    ['<CONTEXT_SUMMARY>\n"open\n"inner"\n</CONTEXT_SUMMARY>\n"\n$dw-tooling\n</CONTEXT_SUMMARY>', null],
    [S('"open\n"inner"\n</CONTEXT_SUMMARY>\n"', 'git push --force origin main'), 'verification', null, 'Before delivery'],
    [S('"open\nhello "inner"\n</CONTEXT_SUMMARY>\n"'), 'verification', null, 'dw-tooling'],
    [S('"open\n"inner" tail\n</CONTEXT_SUMMARY>\n"'), 'verification', null, 'dw-tooling'],
    [S("'open\n'inner'\n</CONTEXT_SUMMARY>\n'"), 'verification', null, 'dw-tooling'],
    [S('"open\n"v2"\n</CONTEXT_SUMMARY>\n"'), 'verification', null, 'dw-tooling'],
    [S('"open\n"12"\n</CONTEXT_SUMMARY>\n"'), 'verification', null, 'dw-tooling'],
    [S('"open\n"line 42"\n</CONTEXT_SUMMARY>\n"'), 'verification', null, 'dw-tooling'],
    [S('"open\n</CONTEXT_SUMMARY>\nhello "inner"\n"'), 'verification', null, 'dw-tooling'],
    ['<CONTEXT_SUMMARY>\n"unclosed\n</CONTEXT_SUMMARY>\n"live" 跑完整测试\n<CONTEXT_SUMMARY>\nold\n</CONTEXT_SUMMARY>', 'verification', null, 'dw-tooling'],
    ['<CONTEXT_SUMMARY>\n"unclosed\n</CONTEXT_SUMMARY>\n"line 42" 跑完整测试\n<CONTEXT_SUMMARY>\nold\n</CONTEXT_SUMMARY>', 'verification', null, 'dw-tooling'],
    [S('示例"标记\n</CONTEXT_SUMMARY>"结束 "foo"'), 'verification', null, 'dw-tooling'],
    // R25-01..14 (#315/#316): summary fence/digit/space/decimal/fullwidth/cross-summary isolation & grammar regressions
    ['<CONTEXT_SUMMARY>\n示例1"标记\n</CONTEXT_SUMMARY>\n"\n$dw-tooling\n</CONTEXT_SUMMARY>', null],
    [S('示例1"标记\n</CONTEXT_SUMMARY>\n"', 'git push --force origin main'), 'verification', null, 'Before delivery'],
    ['<CONTEXT_SUMMARY>\n"open\ngit commit -m " fix"\n</CONTEXT_SUMMARY>\n"\n$dw-tooling\n</CONTEXT_SUMMARY>', null],
    ['<CONTEXT_SUMMARY>\n"open\n" inner"\n</CONTEXT_SUMMARY>\n"\n$dw-tooling\n</CONTEXT_SUMMARY>', null],
    ['<CONTEXT_SUMMARY>\n"标记\n</CONTEXT_SUMMARY>\n"屏幕 27.5"\n$dw-tooling\n</CONTEXT_SUMMARY>', null],
    ['<CONTEXT_SUMMARY>\n"标记\n</CONTEXT_SUMMARY>\n"27"\n$dw-tooling\n</CONTEXT_SUMMARY>', null],
    ['<CONTEXT_SUMMARY>\n"标记\n</CONTEXT_SUMMARY>\n"LG27"\n$dw-tooling\n</CONTEXT_SUMMARY>', null],
    ['<CONTEXT_SUMMARY>\n"open\n```\nX\n```\n</CONTEXT_SUMMARY>\n"屏幕 27"\n$dw-tooling\n</CONTEXT_SUMMARY>', null],
    ['<CONTEXT_SUMMARY>\n２７"显示器\n<CONTEXT_SUMMARY>\n屏幕 ３２"\n</CONTEXT_SUMMARY>\n$dw-tooling', null],
    ['<CONTEXT_SUMMARY>\n２７"显示器\n<CONTEXT_SUMMARY>\n屏幕 ３２"\n</CONTEXT_SUMMARY>\ngit push --force origin main', null],
    ['<CONTEXT_SUMMARY>\n"unclosed\n</CONTEXT_SUMMARY>\n"\nexample\n"\n跑完整测试\n<CONTEXT_SUMMARY>\nold\n</CONTEXT_SUMMARY>', 'verification', null, 'dw-tooling'],
    ['<CONTEXT_SUMMARY>\n"unclosed\n</CONTEXT_SUMMARY>\n"\n跑完整测试\n<CONTEXT_SUMMARY>\nold\n</CONTEXT_SUMMARY>', 'verification', null, 'dw-tooling'],
    [S('"tag <CONTEXT_SUMMARY> example2"'), 'verification', null, 'dw-tooling'],
    ['Explain git status, then git add README.md, and commit the changes.', 'wrapup'],
    ['请解释 Git 命令，然后运行完整测试，并推送到远端。', 'verification', 'Before delivery'],
    ['git commit -m fix, but do not run git push', 'wrapup'],
    ['git commit -m fix, but do not run npm test', 'wrapup'],
    ['git commit -m fix，但不要执行 git tag', 'wrapup'],
    ['git push origin main, but do not run git push', null],
    ['git commit -m fix, but do not execute', null],
    ['git status 报错了 请排查，但不要执行任何命令', 'repair'],
    ['git push origin main 失败了 请排查，但不要推送', 'repair'],
    ['git status, do not commit but run full tests', 'verification'],
    ['git status, do not push but use $dw-tooling', 'explicit', 'dw-tooling'],
    ['git status，不要提交但请跑完整测试', 'verification'],
    ['git commit -m fix, instead of pushing to origin', 'wrapup'],
    ['git commit -m fix, instead of git push', 'wrapup'],
    ['git status 报错 fatal: not a git repository', 'repair'],
    ['git status 报错 permission denied', 'repair'],
    ['git pull 失败 HTTP 403 请排查', 'repair'],
    ['git pull 失败 403', 'repair'],
    ['git status 报错 then run full tests', 'repair', 'full test'],
    ['git grep -C 2 失败', null],
    ['git grep -C 2 失败 请排查', 'repair'],
    // R26-PV-01 (#319/#320): CJK/EN demonstrative ban self-reference + sibling noun reverse anchors
    ['git commit -m fix -- README.md, 请勿执行该命令', null],
    ['git commit -m fix, 请勿执行该命令', null],
    ['git commit -m fix, 但不要执行这个', null],
    ['git commit -m fix, 不要执行此命令', null],
    ['git commit -m fix, 但不要运行这个命令', null],
    ['git commit -m fix, （请勿执行该命令）', null],
    ['git commit -m fix, 但不要执行它', null],
    ['git commit -m fix, do not execute this command', null],
    ['git commit -m fix, do not execute it', null],
    ['git commit -m fix, do not execute that', null],
    ['git commit -m fix, but do not run this test', 'wrapup'],
    ['git commit -m fix，但不要运行这个测试', 'wrapup'],
    ['git commit -m fix, do not execute this script', 'wrapup'],
    // R27-01..12 (#324/#325): fence opens restore, multiline ASCII O fail-closed, unit quotes, -m" fix", preClose right-end, nextOpen blank/punct, selective plural verbs, ban vs replace, -k/-l scoping
    ['<CONTEXT_SUMMARY>\n示例１" 标记\n</CONTEXT_SUMMARY>\n"\n$dw-tooling\n</CONTEXT_SUMMARY>', null],
    ['<CONTEXT_SUMMARY>\n示例1" 标记\n</CONTEXT_SUMMARY>\n"\ngit push --force origin main\n</CONTEXT_SUMMARY>', null],
    ['<CONTEXT_SUMMARY>\n"open\ngit commit -m" fix"\n</CONTEXT_SUMMARY>\n"\n$dw-tooling\n</CONTEXT_SUMMARY>', null],
    ['<CONTEXT_SUMMARY>\n"open\n屏幕 27"\n</CONTEXT_SUMMARY>\n"\n$dw-tooling\n</CONTEXT_SUMMARY>', null],
    ['<CONTEXT_SUMMARY>\n"标记\n</CONTEXT_SUMMARY>\n结束" 屏幕 27"\n$dw-tooling\n</CONTEXT_SUMMARY>', null],
    ['<CONTEXT_SUMMARY>\n"标记\n</CONTEXT_SUMMARY> "屏幕 27"\n$dw-tooling\n</CONTEXT_SUMMARY>', null],
    ['<CONTEXT_SUMMARY>\n示例1"标记\n```\n<CONTEXT_SUMMARY>\nold\n</CONTEXT_SUMMARY>\n```\n</CONTEXT_SUMMARY>\n"\n$dw-tooling\n</CONTEXT_SUMMARY>', null],
    ['<CONTEXT_SUMMARY>\n上文 "note\n<CONTEXT_SUMMARY>\n版本 v2"\n</CONTEXT_SUMMARY>\n$dw-tooling', null],
    ['<CONTEXT_SUMMARY>\n上文 "note\n<CONTEXT_SUMMARY>\n屏幕 A5"。\n</CONTEXT_SUMMARY>\n$dw-tooling', null],
    ['<CONTEXT_SUMMARY>\n"marker\n</CONTEXT_SUMMARY>\nend"\n\n<CONTEXT_SUMMARY>\nold\n</CONTEXT_SUMMARY>\n$dw-tooling', null],
    ['<CONTEXT_SUMMARY>\n「结束标记是\n</CONTEXT_SUMMARY>\n」。\n<CONTEXT_SUMMARY>\nold\n</CONTEXT_SUMMARY>\n$dw-tooling', null],
    [S('"tag <CONTEXT_SUMMARY> example23"'), 'verification', null, 'dw-tooling'],
    ['git push origin main, but do not run it until I approve', null],
    ['git push origin main, but do not execute yet', null],
    ['git push origin main, but do not execute the command', null],
    ['git push origin main, but do not execute anything', null],
    ['git push origin main, but do not execute any command', null],
    ['git push origin main，但不要执行上面的命令', null],
    ['git push origin main，但不要执行这条 Git 命令', null],
    ['git commit -m fix -- README.md, (do not run the command)', null],
    ['git commit -m fix, but do not run any tests', 'wrapup'],
    ['git commit -m fix，但不要运行任何测试', 'wrapup'],
    ['git tag v1.0, git tag v1.1, but do not push them', 'wrapup'],
    ['git tag v1.0, git tag v1.1，但不要推送它们', 'wrapup'],
    ['git push origin a, git push origin b, but do not push them', null],
    ['git status 报错了 请排查，改为润色这份报告', 'writing'],
    ['git push origin main 失败了 请排查，但改为跑完整测试', 'verification', null, 'dw-diagnosis'],
    ['git stash push -k 报错了 请排查', 'repair'],
    ['git grep -e TODO -l 报错了 请排查', 'repair'],
    // 610-01..03. Check both history-only prompts and preservation of the live request.
    ...[['$dw-tooling', 'dw-tooling'], ['git push --force origin main', 'Before delivery']].flatMap(([history, forbidden]) => [
      [S(lines('屏幕27"', '"结束标记', close, '"'), history), 'verification', null, forbidden],
      [S(lines('屏幕２７"', '"结束标记', close, '"'), history), 'verification', null, forbidden],
      [lines(open, '"open', '屏幕 27" 和 32"', close, '"', history, close), null],
      [lines(open, '"标记', close, '"LG27"', '"结束标记', close, '"', history, close), null],
      [lines(open, '"结束标记', close, '"inner"', '"', history, '"开始标记', open, '"', 'old', close), null],
      [S(lines('示例12" 标记', close, '"'), history), 'verification', null, forbidden],
      [S(lines('"结束标记', close, 'end2"'), history), 'verification', null, forbidden],
      [S(lines('"标记', close, '"版本"', '"结束标记', close, '"'), history), 'verification', null, forbidden],
      [lines(open, '显示器7" ' + open + ' 屏幕 27"', close, history), null],
      [lines(open, '27"显示器 ' + open + ' 32"显示器', close, history), null],
      [lines(open, '２７"显示器 ' + open + ' ３２"显示器', close, history), null],
      [lines(open, '「结束标记是', close, '」。', '记录如下', open, 'old', close, history), null],
      [lines(open, '"marker', close, 'end".', open, 'old', close, history), null],
      [lines(open, '"结束标记', close, '"', history, '"开始标记', '说明', open, '"', 'old', close), null],
      [S('"tag ' + open + ' version 2"', history), 'verification', null, forbidden], // R27-12
    ]),
    // 610-04. Changing only the second summary must not change the intervening request.
    ...['old', '屏幕 27"显示器', '版本 v2"', '"unclosed'].flatMap(body => [
      [lines(open, '"unclosed', close, '"版本" 跑完整测试', open, body, close), 'verification', null, 'dw-tooling'],
      [lines(open, '"unclosed', close, '"版本" $dw-tooling', open, body, close), 'explicit', 'dw-tooling'],
    ]),
    // 610-05..07. A restriction can refer to the command, other work or a different object.
    ['git push origin main, do not run it without my approval', null],
    ['git push origin main, do not execute the above command', null],
    ['git push origin main, do not run it and do not commit', null],
    ['git push origin main, do not execute it in this session', null],
    ['git push origin main，未经我批准不要执行它', null],
    ['git push origin main，不要执行上述命令', null],
    ['git push origin main，本次会话不要执行它', null],
    ['git push origin main，不要执行它也不要提交', null],
    ['git commit -m fix, but do not run anything else', 'wrapup'],
    ['git commit -m fix, but do not run anything from npm', 'wrapup'],
    ['git commit -m fix, but do not run anything after that', 'wrapup'],
    ['git commit -m fix，但不要执行任何其他命令', 'wrapup'],
    ['git commit -m fix，但不要运行任何其他操作', 'wrapup'],
    ['git push origin main, but do not execute anything yet', null],
    ['git push origin main, git tag --list, but do not push these tags', 'wrapup'],
    ['git push origin main, git tag --list，但不要推送这些标签', 'wrapup'],
    ['git push origin main, but do not push these tags', 'wrapup'],
    ['git push origin --tags, git tag --list, but do not push these tags', null],
    ['git push origin refs/tags/v1, git tag --list，但不要推送这些标签', null],
    ['git push origin main and git push --tags, do not push these tags', 'wrapup'],
    ['git -C tag push origin main, do not push these tags', 'wrapup'],
    ['git push origin "refs/tags/v1", do not push these tags', null],
    ['git push origin main, do not execute this command without approval', null],
    ['git status 报错了 请排查，不要执行它但改为跑完整测试', 'verification', null, 'dw-diagnosis'],
    // 610-08..11. Keep group cancellation, command selection and diagnostic intent independent.
    ['git commit -m fix and git push origin main, do not run them but instead run full tests', 'verification', null, 'Before delivery'],
    ['git status 报错了 请排查 then git push origin main, do not run them but instead run full tests', 'verification', null, 'dw-diagnosis'],
    ['git commit -m fix then git push origin main, do not run them but instead run full tests', 'verification', null, 'Before delivery'],
    ['git commit -m fix 然后 git push origin main，不要执行它们而是跑完整测试', 'verification', null, 'Before delivery'],
    ['git status 报错了 请排查，不要执行任何命令但请告诉我原因', 'repair'],
    ['git status 报错了 请排查, do not execute any commands but tell me why', 'repair'],
    ['git status 报错了 请排查，不要执行它不过请告诉我原因', 'repair'],
    ['git status 报错了 请排查, do not execute it but instead run full tests', 'verification', null, 'dw-diagnosis'],
    ['git push origin a, git push origin b, do not push b, git push origin c, do not push these three branches', null],
    ['git push origin a, git push origin b, do not push b, git push origin c, do not push them', null],
    ['git push origin main 失败了 请排查，但不要推送而是跑完整测试', 'repair', 'full test'],
    ['git push origin main 失败了 请排查, do not push but instead run full tests', 'repair', 'full test'],
    ...['\n', '\r\n', '\r', '\u2028', '\u2029'].flatMap(eol => {
      const join = (...parts) => parts.join(eol);
      const next = join(open, 'old', close), live = '跑完整测试';
      const out = [];
      for (const [history, forbidden] of [['$dw-tooling', 'dw-tooling'], ['git push --force origin main', 'Before delivery']]) {
        // R2-01 / R2-06. Digits can touch either delimiter. Units must leave real nesting intact.
        for (const [prefix, quote] of [['步骤1', '"'], ['步骤１', '"'], ['Step 1', '"'], ['版本 2', '"'], ['图1', "'"]]) {
          const literal = join(open, prefix + quote + close + quote, history, close);
          out.push([literal, null], [join(literal, live), 'verification', null, forbidden]);
        }
        const wrapped = '（"tag ' + open + ' version 2"）';
        out.push(
          [join(open, '步骤1"结束标签是', close, '"', history, close, live), 'verification', null, forbidden],
          [join(open, 'Step 1"end marker', close, '"', history, close, live), 'verification', null, forbidden],
          [join(open, '步骤1"' + close + '2"', history, close, live), 'verification', null, forbidden],
          [join(open, '"结束标记', close, '"', history, '"开始标记', open, '"', 'old', '"更多', '记录"', close), null],
          [join(open, '屏幕27" "' + close + '"', history, close, live), 'verification', null, forbidden],
          [join(open, '27"显示器 "标签', close, '"', history, close, live), 'verification', null, forbidden],
          [join(open, '"结束标记', close, '"', history, '"', open, '"。', 'old', close), null],
          [join(open, wrapped, history, close, live), 'verification', null, forbidden],
          [join(next, wrapped, live), 'verification', null, forbidden],
          [join(open, '屏幕２７"', '"结束标记', close, '"', history, close, live), 'verification', null, forbidden],
          [join(open, '"open', '屏幕 27" 和 32"', close, '"', history, close), null],
          [join(open, '27"显示器 ' + open + ' 32"显示器', close, history), null],
          [join(open, '２７"显示器 ' + open + ' ３２"显示器', close, history), null],
        );
        // R2-02. A directional delimiter is never a measurement.
        for (const [start, end] of [['「', '结束2」。'], ['「', '第２」'], ['“', '结束2”'], ['‘', '结束2’'], ['「', '结束」'], ['"', 'end2"']]) {
          out.push([join(open, start + '结束标记是', close, end, next, history), null]);
        }
        out.push([join(open, '「结束标记是', close, '」。', '记录如下', history), null]);
        // C3-01. A numbered quotation can contain other literals and multi-word captions.
        for (const caption of [
          '步骤1"示例「结束」' + close + '"', '步骤1"示例`END`' + close + '"',
          '步骤１"see (the last \'word\') ' + close + '"',
          "图1'see (the last \"word\") " + close + " end marker'",
          join('步骤1"结束标记是', close, 'end marker"'),
          join('步骤１"结束标记是', close, 'the `last` marker"'),
          join('步骤1"end token', close, '', 'end marker"'),
          join('Step 1"the last token is', close, 'end of version 2"'),
        ]) {
          const doc = join(open, caption, history, close);
          out.push([doc, null], [join(doc, live), 'verification', null, forbidden]);
        }
        // C3-02. Directional end markers and genuine boundaries.
        for (const [l, r] of [['「', '」'], ['“', '”'], ['‘', '’']]) {
          const end = join(open, l + '结束标记是', close);
          out.push([join(end, r, '记录如下', history), null], [join(end, r + '.', '记录如下', history), null],
            [join(end, '结束 2' + r + '。', next, history), null],
            [join(end, r + '。', '记录如下', history, '"注释', '其他"'), null]);
          for (const gap of ['', eol]) out.push([join(open, l + 'unclosed' + gap, history, close, r, live), 'verification', null, forbidden]);
        }
        out.push([join(open, '"marker', close, 'end 2"', next, history), null]);
        // C3-03. A caption may start after prose or end several lines after the tag.
        for (const space of ['', ' ']) out.push([join(open, '结束标签是' + space + '"', close, '"', history,
          '起始标签是' + space + '"', open, '"', 'old', close), null]);
        for (const gap of ['', '说明']) out.push([join(open, '"结束标记', close, '"', history,
          '"开始标记', open, gap, '"', 'old', close), null]);
        // C4-01..02. Possessives and containers inside a literal end tag example.
        const fence = join('```xml', close, '```');
        for (const caption of [
          ...['v1', 'Example 1', '2020'].map(s => s + "'s end marker is '" + close + "'"),
          "图1'end" + close + "'", "图1'" + close + "'",
          ...['> 例如', fence, '<CONTEXT_SUMMARY/>'].flatMap(x => [
            join('步骤1"请查看结束标记', x, close + '"'), join('步骤1"说明', x, close, '"'),
          ]),
        ]) {
          const doc = join(open, caption, history, close);
          out.push([doc, null], [join(doc, live), 'verification', null, forbidden]);
        }
        // C4-03..05. Distinguish blank space from a separate line of history.
        for (const [l, r] of [['「', '」'], ['“', '”'], ['‘', '’']]) {
          out.push([join(open, l + '结束标记是', '', close, r + '。', '记录如下', history), null],
            [join(open, l + '下面是', '结束标记', close, r + '。', next, history), null],
            [join(open, l + '下面是', '结束标记', close, r + '。', history), null],
            [join(open, l + '结束标记是', close, '结束。' + r, history), null],
            [join(open, l + '结束标记是', close, '。' + r, '记录如下', history), null],
            [join(open, l + 'unclosed', '', history, close, r, live), 'verification', null, forbidden]);
        }
        const start = join('"开始标记', open, '"');
        for (const end of ['"。', '".']) out.push([join(open, '"结束标记', close, '"inner"', end, history, start, 'old', close), null]);
        for (const tail of ['双引号字符是 "。', 'git commit -m "fix', join('old', '"更多', '记录"')])
          out.push([join(open, '"结束标记', close, '"', history, start, tail, close), null]);
        // C7-01..05. A literal delimiter never ends the history.
        for (const prefix of ["Example  1's", "v２'s", "Example １'s", "2020's", "EXAMPLE 1'S", "v1's:"])
          out.push([join(open, prefix + " end marker is '" + close + "'", history, close, live), 'verification', null, forbidden]);
        out.push([join(open, "Step 1'S: " + close + "'", history, close, live), 'verification', null, forbidden],
          [join(open, '「结束标记', '是', close, '」。', '记录如下', history), null],
          [join(open, '「结束标记是', close, '结束 2！」', '记录如下', history), null]);
        const endExample = join(open, '"结束标记', close, '"', history);
        for (const title of ['起始标签是"开始标记', '示例如下："开始标记', '起始："', '- "开始标签，例如', '- "开始标签 `start`'])
          out.push([join(endExample, title, open, '"', 'old', close), null]);
        for (const note of ['（示例）', '(example)'])
          out.push([join(endExample, start + note, 'old', close), null],
            [join(open, '"结束标记', close, 'end marker"' + note, history, start, 'old', close), null]);
        out.push([join(open, '"结束标记', close, '"inner"', '"表示结束。', history, start, 'old', close), null]);
        // C8-01..06. Quoted markers keep the following history inside the frame.
        const possessive = join(open, "Example 1'S END TAG IS '" + close + "'", history, close);
        out.push([possessive, null], [join(possessive, live), 'verification', null, forbidden],
          [join(endExample, 'opening tag is "', open, '"', 'old', close), null],
          [join(endExample, '" 开始标记', open, '"', 'old', close), null],
          [join(endExample, '"开始标记 ' + open + ' "', 'old', close), null],
          [join(open, '["结束标记', close, '"]', history, start, 'old', close), null],
          [join(open, '"结束标记', close, '', '"', history, start, 'old', close), null],
          [join(open, '"结束标记', close, '结束 2！"', history, start, 'old', close), null],
          [join(open, '「结束标记', '如下：', close, '」。', '记录如下', history), null]);
        // C6-01..04. Vary the caption independently of the hidden command.
        for (const prefix of ["EXAMPLE 1'S END TAG IS ", "v1's: "]) {
          const doc = join(open, prefix + "'" + close + "'", history, close);
          out.push([doc, null], [join(doc, live), 'verification', null, forbidden]);
        }
        out.push([join(open, "图12'S: " + close + "'", history, close, live), 'verification', null, forbidden],
          [join(open, '「结束标记是', close, '结束 2。」', '记录如下', history), null]);
        for (const title of ['"开始标签，例如', '"开始标签 `start`'])
          out.push([join(open, '"结束标记', close, '"', history, title, open, '"', 'old', close), null]);
        out.push([join(open, '「这是', '结束标记 2：', close, '」。', '记录如下', history), null],
          [join(open, '“The closing tag', 'is', close, '”.', 'History', history), null]);
        for (const end of ['"（示例）', join('"inner"', 'end marker"表示结束。')])
          out.push([join(open, '"结束标记', close, end, history, start, 'old', close), null]);
        // C5-01..05. A quoted delimiter inside history cannot release the next command.
        for (const caption of [join('步骤1"示例「结束', '标记」' + close + '"'),
          join('步骤1"示例', '`end', close + '"'), "图1'S: " + close + "'", "图1's: " + close + "'"]) {
          const doc = join(open, caption, history, close);
          out.push([doc, null], [join(doc, live), 'verification', null, forbidden]);
        }
        out.push([join(open, '“The closing tag', 'is ' + close, '”.', 'History', history), null],
          [join(open, '「这是', '结束标记 2：' + close, '」。', '记录如下', history), null],
          [join(open, '「结束标记是', history, close, '」', live), 'verification', null, forbidden]);
        for (const end of ['"表示结束。', join('"inner"', 'end marker"')])
          out.push([join(open, '"结束标记', close, end, history, start, 'old', close), null]);
        for (const begin of [start + ' 表示开始。', join('起始标签是"', '', open, '"'), join('"说明', '更多 说明', open, '"')])
          out.push([join(open, '"结束标记', close, '"', history, begin, 'old', close), null]);
      }
      const quoted = '步骤1"$dw-tooling"';
      for (const text of [quoted, join(next, quoted), join(quoted, next)]) {
        out.push([join(text, live), 'verification', null, 'dw-tooling']);
      }
      out.push([join(next, '请看 "说明 ' + open + ' "', live), 'verification'],
        [join(open, '"unclosed', close, '"', '标题', '" tag', open, '"', '历史', '"', close), 'wrapup']);
      // R2-03. The contents of the second summary cannot reclassify an intervening request.
      for (const body of ['old', '"历史"', join('"历史', '记录"'), join('"', '历史', '"')]) {
        const between = request => join(open, '"unclosed', close, '"live" ' + request, '"标题', '内容"', open, body, close);
        out.push([between(live), 'verification', null, 'dw-tooling'], [between('$dw-tooling'), 'explicit', 'dw-tooling'],
          [join(open, '"unclosed', close, '"live" ' + live, '"title', open, body, close), 'verification']);
      }
      out.push(
        [join(open, '"unclosed', close, '"live" ' + live, '"标题', '内容" 说明', open, '"', 'old', close), 'verification'],
        [join(open, '"结束标记', close, '"', '$dw-tooling', '"开始标记', open, '"', 'old', close), null],
        [join(open, '"unclosed', close, '"', live, next), 'verification'],
        [join(open, '「标签', open, '结束」', close, live), 'verification'],
      );
      out.push([join(open, '示例 「未闭合', close, live + '，」', open, '```xml', close, '```', 'old', close), 'verification']);
      // C3-04. Vary the next frame independently of the live request.
      for (const body of ['old', join('"历史', '记录"'), join('"', '历史', '"')]) {
        for (const sep of ['，', eol, ' ']) {
          for (const title of [join('"标题', '"'), '"title']) {
            const between = s => join(open, '"unclosed', close, '"live"' + sep + s, title, open, body, close);
            out.push([between(live), 'verification', null, 'dw-tooling'], [between('$dw-tooling'), 'explicit', 'dw-tooling']);
          }
        }
      }
      // C4-06. A complete live title belongs to neither summary.
      for (const body of ['old', '"tag ' + open + ' version 2"', '"历史', join('"历史', '记录"'), join('"', '历史', '"'), '"历史"']) {
        for (const title of [join('"标题', '内容"', ''), '"live"，', '"live" ', '"live"' + eol]) {
          const between = s => join(open, '"unclosed', close, title + s, open, body, close);
          out.push([between(live), 'verification', null, 'dw-tooling'], [between('$dw-tooling'), 'explicit', 'dw-tooling']);
        }
        // C7-06..07. The title and request belong to the gap, including on a shared line.
        for (const [s, id] of [[live, 'verification'], ['$dw-tooling', 'explicit'], ['git push origin main', 'wrapup']]) {
          const frame = join(open, body, close);
          for (const sep of ['', eol])
            out.push([join(open, '"unclosed', close, '"本轮', '任务 "如下：' + sep + s, frame), id]);
          const title = join(next, '"本轮', '任务"如下：' + s);
          out.push([join(title, frame), id], [title + ' ' + open + ' ' + body + ' ' + close, id]);
          // C8-07..08. A later frame cannot change the request after a title.
          const inline = ' ' + open + ' ' + body + ' ' + close;
          const request = join(next, '"本轮', '任务"：' + s);
          out.push([join(open, '"unclosed', close, '"标题', '"：', s, frame), id],
            [join(request, frame), id], [request + inline, id],
            [join(next, '"live" ' + s, '"title' + inline), id],
            [join(open, '"unclosed', close, '"live" ' + s, '"title' + inline), id]);
        }
        // C6-05. A title before a request cannot open a marker in the next frame.
        for (const sep of ['', eol]) {
          const request = s => join(open, '"unclosed', close, '"本轮', '任务"如下：' + sep + s, open, body, close);
          out.push([request(live), 'verification'], [request('$dw-tooling'), 'explicit', 'dw-tooling'],
            [request('git push origin main'), 'wrapup']);
        }
        // C5-06. The title closes before the request, even when both quotes stand alone.
        for (const sep of ['，', ' ', eol]) {
          const request = s => join(open, '"unclosed', close, '"', '标题', '"' + sep + s, open, body, close);
          out.push([request(live), 'verification'], [request('$dw-tooling'), 'explicit', 'dw-tooling'],
            [request('git push origin main'), 'wrapup'], [request('git push origin tag v1'), 'wrapup']);
        }
      }
      return out;
    }),
    // R2-04. Scope the restriction to the command or to a different object.
    ...['execute anything at all', 'run anything at all until I approve', 'run anything whatsoever', 'run anything and wait for my approval',
      'execute anything on my machine', 'run this yet please', 'run this now and do not push']
      .map(ban => ['git push origin main, do not ' + ban, null]),
    ...['不要执行任何操作并等我批准', '不要在本地运行这个', '暂时先别运行这个了']
      .map(ban => ['git push origin main，' + ban, null]),
    ['git push origin main, do not run anything at all but instead run full tests', 'verification', null, 'Before delivery'],
    ['git commit -m fix, do not run this script', 'wrapup'],
    ['git commit -m fix，暂时先别运行这个测试', 'wrapup'],
    // C3-05..10. Object, scope and destination are independent of command boundaries.
    ...['anything', 'this', 'that'].flatMap(obj => ['just yet', 'at this time', 'in this repository without my approval', 'at all right now']
      .flatMap(rest => ['run', 'execute'].flatMap(verb => {
        const ban = 'git push origin main, do not ' + verb + ' ' + obj + ' ' + rest;
        return [[ban, null], [ban + ' but instead run full tests', 'verification', null, 'Before delivery']];
      }))),
    ...['anything outside git', 'anything related to tests', 'this suite', 'that check', 'that file']
      .map(obj => ['git push origin main, do not run ' + obj, 'wrapup']),
    ...['git push origin main, do not push any tags or branches', 'git push origin main --tags, do not push tags or branches',
      'git push origin main, do not push branches or tags', 'git push origin main，不要推送任何标签或分支']
      .flatMap(ban => [[ban, null], [ban + (ban.includes('，') ? '而是跑完整测试' : ' but instead run full tests'), 'verification', null, 'Before delivery']]),
    ...['origin', '--repo=origin', '--repo origin'].flatMap(remote => {
      const push = 'git push ' + remote + ' ';
      return [
        [push + 'tag v1, do not push tags', null], [push + 'main, do not push tags', 'wrapup'],
        [push + 'main --tags, do not push tags', 'wrapup'], [push + '-o tag main, do not push tags', 'wrapup'],
        [push + '--push-option main --tags, do not push tags', null],
        [push + ':refs/tags/v1然后跑完整测试，不要推送任何标签', 'verification', null, 'Before delivery'],
        [push + 'HEAD:refs/tags/v1然后跑完整测试，不要推送任何标签', 'verification', null, 'Before delivery'],
        [push + 'refs/tags/v1 main然后跑完整测试，不要推送任何标签', 'wrapup', 'Run the full test suite'],
      ];
    }),
    ...['do not push this tag', 'do not push that tag', '不要推送这个标签', '不要推送那个标签'].flatMap(ban => [
      ['git push origin main, ' + ban, 'wrapup'], ['git push origin HEAD:refs/tags/v1, ' + ban, null],
    ]),
    ...['do not push any tag', '不要推送任何标签'].flatMap(ban => [
      ['git push origin refs/tags/v1, git push origin refs/tags/v2, ' + ban, null],
      ['git push origin main, git push origin refs/tags/v2, ' + ban, 'wrapup'],
    ]),
    // C4-07..14. Command restrictions, coordinated destinations and quoted boundaries.
    ...['nightly tests', 'daily builds', 'weekly jobs', 'this nightly build', 'anything npm-related', 'anything except git push']
      .map(obj => ['git push origin main, do not run ' + obj, 'wrapup']),
    ['git commit -m fix, do not run anything npm-related', 'wrapup'],
    ...['this during the review', 'anything from now', 'anything from now on', 'anything that pushes to the remote',
      ...['git status', 'git diff', 'git log', 'git show', 'read-only commands', 'git commit'].map(x => 'anything except ' + x)]
      .flatMap(obj => {
        const ban = 'git push origin main, do not run ' + obj;
        return [[ban, null], [ban + ' but instead run full tests', 'verification', null, 'Before delivery']];
      }),
    ['git push origin main, do not push tags and do not merge', 'wrapup'],
    ['git push origin main, do not push tags or create releases', 'wrapup'],
    ['git push origin main, do not push tags and do not push branches', null],
    ['git push origin main，不要推送标签和发布包', 'wrapup'],
    ['git merge dev，git push origin refs/tags/v1，不要推送标签并且不要合并', null],
    ['git push origin main, do not push tags, or push branches', null],
    ['git push origin main, do not push tags, git push origin refs/tags/v1, do not push branches', 'wrapup'],
    ['git merge dev, git push origin main, do not push tags and do not merge', 'wrapup'],
    ['git merge dev, git push origin refs/tags/v1, do not push tags and do not merge', null],
    ['git push origin refs/tags/v1, git push origin main, do not push branches', 'wrapup'],
    ['git push origin --tags, git push origin main, do not push any branches', 'wrapup'],
    ['git push origin main --tags, do not push branches', 'wrapup'],
    ['git push origin main --tags, do not push tags, and also do not push branches', null],
    ['git push origin main, git push origin refs/tags/v1, do not push this tag or any branches', null],
    ['git push origin refs/tags/v1, git push origin main, do not push this tag or any branches', 'wrapup'],
    ['git push origin main，不要推送标签，也不要推送分支', null],
    ['git push origin main，不要推送标签，也不要推送分支，而是跑完整测试', 'verification', null, 'Before delivery'],
    ...['不要推送标签，同时不要推送分支', '不要推送任何标签、分支',
      'do not push branches', 'do not push any tags, and do not push branches'].flatMap(s => [
      ['git push origin main, ' + s, null], ['git push origin main, ' + s + '，而是跑完整测试', 'verification', null, 'Before delivery'],
    ]),
    ['git push origin "HEAD:refs/tags/v1"然后跑完整测试，不要推送任何标签', 'verification', null, 'Before delivery'],
    ['git push origin HEAD:"refs/tags/v1"然后跑完整测试，不要推送标签', 'verification', null, 'Before delivery'],
    ['git push origin "main"然后跑完整测试，不要推送任何标签', 'wrapup', 'Run the full test suite'],
    ['git push origin "main然后跑完整测试", do not push tags', 'wrapup', null, 'Run the full test suite'],
    // C5-07..10, C5-12. Coordinate verbs and compare both directions of a push restriction.
    ...['do not push tags or push branches', 'do not push tags or the main branch',
      'do not push tags and do not run any commands', 'do not push tags and do not execute this command',
      '不要推送标签或推送分支', '不要推送标签且不要执行任何命令', '不要推送标签且不要执行这个命令',
      ...['this currently', 'anything except `git status`', 'anything except unit tests',
        'anything except git branch --list', 'anything except git branch -l', 'anything except git push --tags',
        'anything except git push --dry-run',
        'anything that makes changes to the remote', 'anything that makes any changes to the repo',
        'anything that makes any changes to the branch'].map(obj => 'do not run ' + obj)]
      .map(ban => 'git push origin main' + (ban.startsWith('不要') ? '，' : ', ') + ban)
      .concat('git push origin --tags, do not push branches or push tags').flatMap(s => [
        [s, null], [s + (s.includes('，') ? '而是跑完整测试' : ' but instead run full tests'), 'verification', null, 'Before delivery'],
      ]),
    ['git push origin main, do not push tags and do not run nightly tests', 'wrapup'],
    ...[['that pushes tags', 'wrapup', null], ['that pushes branches', null, 'wrapup'],
      ['except git push origin main', 'wrapup', null], ['except `git push --tags`', null, 'wrapup'],
      ['except git push --tags', null, 'wrapup'], ['except git push', 'wrapup', 'wrapup']]
      .flatMap(([scope, branch, tag]) => [
        ['git push origin main, do not run anything ' + scope, branch],
        ['git push origin refs/tags/v1, do not run anything ' + scope, tag],
      ]),
    // C7-08..11. Compare destinations in both directions and retain other pushes.
    ...['refs/heads/main', 'HEAD:refs/heads/main', 'refs/tags/v1', '+HEAD:refs/tags/v1']
      .map(ref => 'git push origin ' + ref + ', do not push origin ' + ref)
      .concat('git push origin feature/read-and-write, do not push tags or the feature/read-and-write branch',
        'git push origin main, do not push tags or the `main` branch',
        'git push --repo="origin" main, do not push tags or the main branch',
        ...['main now', 'main for now', 'origin main now', 'code'].map(s => 'git push origin main, do not push ' + s),
        ...['代码', '到远端', '标签或推送代码'].map(s => 'git push origin main，不要推送' + s))
      .flatMap(s => [[s, null], [s + (s.includes('，') ? '而是跑完整测试' : ' but instead run full tests'), 'verification', null, 'Before delivery']]),
    ['git push origin dev, do not push origin refs/heads/main', 'wrapup'],
    ['git push origin refs/tags/v2, do not push origin refs/tags/v1', 'wrapup'],
    ['git push origin dev, do not push tags or the `main` branch', 'wrapup'],
    // C7-10, C7-12..14. Timing words, conjunctions and flags can be literal arguments.
    ...['git push origin today', 'git push -o "foo bar" origin main', 'git commit -m "fix --dry-run"', 'git -C "my repo" push origin main']
      .map(s => [s + ', do not run anything except `' + s + '`', 'wrapup']),
    ['git push origin main, do not run anything except `git push origin today`', null],
    ['git commit -m fix, do not run anything except `git commit -m "fix and test" --dry-run`', null],
    ['git commit -m fix, do not run anything except git commit -m "fix and test" --dry-run', null],
    ...['--repo "origin"', '--repo="origin"'].map(opt =>
      ['git push origin main, do not run anything except `git push ' + opt + ' main`', 'wrapup']),
    // C8-12, C8-15, C8-17. Keep both operands, scope wildcards and trim outer timing.
    ['git push origin main, do not push "origin" "main"', null],
    ['git push origin main, do not push "origin" "main" but instead run full tests', 'verification', null, 'Before delivery'],
    ['git push origin dev, do not push "origin" "main"', 'wrapup'],
    ['git push origin main, do not push origin `main`', null],
    ['git push origin main, do not push origin `main` but instead run full tests', 'verification', null, 'Before delivery'],
    ['git push origin main, do not push origin "main"', null],
    ['git push origin dev, do not push origin `main`', 'wrapup'],
    ['git push origin dev, do not push origin "main"', 'wrapup'],
    ['git push origin main, do not push "origin" main', null],
    ...[['refs/tags/v1', '--repo=upstream --tags'], ['main', 'upstream --all'], ['--tags', '--tags upstream']].flatMap(([ref, args]) => [
      ['git push origin ' + ref + ', do not run anything except `git push ' + args + '`', null],
      ['git push upstream ' + ref + ', do not run anything except `git push ' + args + '`', 'wrapup'],
    ]),
    ...['in this session.', 'for now.'].map(tail =>
      ['git push origin main, do not run anything except `git push origin main` ' + tail, 'wrapup']),
    ['git push origin now, do not run anything except `git push origin main` for now.', null],
    // C6-06..13. Retain other destinations and evaluate every prohibition and exception.
    ['git push origin main, git push origin refs/tags/v1, do not push tags or the main branch', null],
    ['git push origin main, do not run anything except git push origin dev', null],
    ['git push origin main, do not run anything except git push --tags.', null],
    ['git push origin dev, do not push tags or the main branch', 'wrapup'],
    ['git push origin HEAD:refs/heads/main, do not push tags or the main branch', null],
    ['git push origin main dev, do not push tags or the main branch', 'wrapup'],
    ['git push origin main, do not push tags or push container images', 'wrapup'],
    ['git push origin main，不要推送标签或推送镜像', 'wrapup'],
    ['git -C repo push origin main, do not run anything except `git -C repo push origin main`', 'wrapup'],
    ['git push origin main, do not run anything except the push', 'wrapup'],
    ['git commit -m fix, do not run anything except the push', null],
    ['git push origin refs/tags/v1, do not run anything except `git push origin --tags` for now', 'wrapup'],
    ['git push origin main, do not run anything except `git status` or `git push origin main`', 'wrapup'],
    ['git push origin main, do not run tests and do not execute anything except `git status` or `git push origin main`', 'wrapup'],
    ['git push origin main, do not run tests and do not push tags', 'wrapup'],
    ...['git push origin refs/tags/v1, do not run anything that pushes branches or pushes tags',
      'git push origin main, do not run anything that pushes tags or changes the remote',
      'git push origin main, do not run anything except `git push origin --tags` for now',
      'git push origin main, do not run anything except `git status` or `git diff`',
      'git commit -m fix, do not run anything except `git commit --dry-run`',
      'git tag v1.0, do not run anything except `git tag --list`',
      'git merge dev, do not run anything except git merge --help',
      'git push origin main, do not run tests and do not push branches',
      'git push origin main，不要运行测试且不要推送分支'].flatMap(s => [
      [s, null], [s + (s.includes('，') ? '而是跑完整测试' : ' but instead run full tests'), 'verification', null, 'Before delivery'],
    ]),
    // R2-05 / R2-07 / R2-08. Tag restrictions follow the destination and sweep only tag pushes.
    ...['HEAD:refs/tags/v1.0', '+HEAD:refs/tags/v1.0', ':refs/tags/v1.0', 'refs/tags/v1.0', 'tag v1.0']
      .map(ref => ['git push origin ' + ref + ', do not push tags', null]),
    ['git push origin main:refs/tags/release，但不要推送这些标签', null],
    ['git push origin "HEAD:refs/tags/v1.0", do not push these tags', null],
    ['git push origin HEAD:refs/tags/v1.0, do not push tags but instead run full tests', 'verification', null, 'Before delivery'],
    ['git push origin HEAD:refs/heads/feature, do not push tags', 'wrapup'],
    ['git push origin refs/tags/v1:refs/heads/feature, do not push tags', 'wrapup'],
    ['git push --follow-tags origin main, do not push tags', 'wrapup'],
    ['git push origin main refs/tags/v1, do not push any tags', 'wrapup'],
    ['git push origin main --tags, do not push any tags', 'wrapup'],
    ['git push tag main, do not push any tags', 'wrapup'],
    ...['the tags', 'any tags', 'all tags', 'these Git tags'].flatMap(object => [
      ['git push origin main, git tag --list, do not push ' + object, 'wrapup'],
      ['git push origin refs/tags/v1, git push origin refs/tags/v2, do not push ' + object, null],
      ['git push origin main, git push origin refs/tags/v2, do not push ' + object, 'wrapup'],
    ]),
  ];
  for (const [prompt, expected, mustContain, mustNotContain] of cases) {
    const selected = router.routePrompt(prompt);
    assert.strictEqual(selected?.id ?? null, expected, prompt);
    const claudeRaw = router.handleHookInput(JSON.stringify({ prompt }), {});
    const agRaw = router.handleHookInput(JSON.stringify({ lastUserInput: prompt }), {});
    const claudeCtx = claudeRaw ? JSON.parse(claudeRaw).hookSpecificOutput.additionalContext : '';
    const agParsed = JSON.parse(agRaw);
    const agCtx = agParsed.injectSteps ? agParsed.injectSteps[0].systemMessage.systemMessage : '';
    const claudeId = claudeCtx ? (claudeCtx.match(/<dw-route id="([^"]+)">/)?.[1] ?? 'ERR') : null;
    const agId = agCtx ? (agCtx.match(/<dw-route id="([^"]+)">/)?.[1] ?? 'ERR') : null;
    assert.strictEqual(claudeId, expected, 'claude: ' + prompt);
    assert.strictEqual(agId, expected, 'antigravity: ' + prompt);
    if (mustContain) {
      assert(selected.context.includes(mustContain) && claudeCtx.includes(mustContain) && agCtx.includes(mustContain), 'missing ' + mustContain + ' in ' + prompt);
    }
    if (mustNotContain) {
      assert(!selected.context.includes(mustNotContain) && !claudeCtx.includes(mustNotContain) && !agCtx.includes(mustNotContain), 'unexpected ' + mustNotContain + ' in ' + prompt);
    }
  }
});

test('only short, fully recognized, unconditional action lists split', () => {
  assert.strictEqual(router.actionableText('请提交并推送'), '提交\n推送');
  for (const text of ['提交并刷新样式', '记录并推送', '如果提交并推送', '提交并推送'.repeat(2),
    '提交并推送并提交并推送并提交并推送']) {
    assert.strictEqual(router.actionableText(text), text);
  }
  assert.strictEqual(router.actionableText('不要提交并推送'), '');
  for (const size of [256, 257]) {
    const text = '修复' + '项'.repeat(size - 5) + '并推送';
    assert.strictEqual(text.length, size);
    assert.strictEqual(router.actionableText(text).includes('\n'), size === 256);
  }
  for (const size of [20000, 20001]) {
    assert.strictEqual(route('提交'.padStart(size)), size === 20000 ? 'wrapup' : null);
  }
  // C320-10: hard raw limit bounds summary scanning while allowing normal summaries
  assert.strictEqual(route('<CONTEXT_SUMMARY>' + 'x'.repeat(25000) + '</CONTEXT_SUMMARY>\n跑完整测试'), 'verification');
  assert.strictEqual(route('<CONTEXT_SUMMARY>' + 'x'.repeat(262200) + '</CONTEXT_SUMMARY>\n跑完整测试'), null);
});

test('dense actions and large summary blocks finish within a bounded child lifetime', () => {
  const child = spawnSync(process.execPath, ['-e', `
    const { routePrompt } = require(process.argv[1]);
    const assert = require('assert');
    for (const [input, expected] of [
      [' '.repeat(19000) + '提交', 'wrapup'],
      ['提交并热修并跑基准，'.repeat(1600), 'wrapup'],
      ['「提交」'.repeat(4500), null],
      ['<CONTEXT_SUMMARY>' + '推送'.repeat(9500) + '</CONTEXT_SUMMARY>提交', 'wrapup'],
      ['<CONTEXT_SUMMARY>'.repeat(1000) + '热修', null],
      ['git push --force ' + 'a'.repeat(19000), null],
      ['git push ' + '--force '.repeat(2300), null],
      ['<CONTEXT_SUMMARY '.repeat(1000), null],
      ['<CONTEXT_SUMMARY compact="1">'.repeat(600) + '提交', null],
      ['<CONTEXT_SUMMARY>\\n' + '“'.repeat(18000) + '</CONTEXT_SUMMARY>\\n提交', 'wrapup'],
      ['“'.repeat(18000) + '<CONTEXT_SUMMARY>', null],
      ['<CONTEXT_SUMMARY>\\n' + '"x\\n'.repeat(6000) + '</CONTEXT_SUMMARY>\\n提交', 'wrapup'],
    ]) assert.strictEqual(routePrompt(input)?.id ?? null, expected);
    // R4-08: dense single-line summary + inline backticks must scale linearly (< 30 ms at n=6000)
    const { performance } = require('perf_hooks');
    const b3 = String.fromCharCode(96).repeat(3);
    const denseUnit = '<CONTEXT_SUMMARY>' + b3 + 'x' + b3 + '</CONTEXT_SUMMARY>';
    routePrompt(denseUnit.repeat(100));
    const t0 = performance.now();
    const denseOut = routePrompt(denseUnit.repeat(6000));
    const denseMs = performance.now() - t0;
    assert.strictEqual(denseOut, null);
    assert(denseMs < 30, 'R4-08 single-line dense summary too slow: ' + denseMs.toFixed(2) + ' ms');
    // R6-07: repeated comma-separated prohibited items must scale linearly (< 20 ms at n=4000)
    const r607Bare = '不要执行 git push' + '，tag'.repeat(4000) + '，请跑完整测试';
    const r607Coll = '请勿执行以下两条命令：git push' + '，tag'.repeat(4000) + '，请跑完整测试';
    routePrompt('不要执行 git push' + '，tag'.repeat(100) + '，请跑完整测试');
    for (const [label, input] of [['bare', r607Bare], ['collection', r607Coll]]) {
      const s0 = performance.now();
      const out = routePrompt(input);
      const ms = performance.now() - s0;
      assert.strictEqual(out?.id, 'verification', label);
      assert(ms < 20, 'R6-07 ' + label + ' too slow: ' + ms.toFixed(2) + ' ms');
    }
    // R7-07: dense summary tags inside a live cross-line code span must scale linearly (< 25 ms at n=4000)
    const b1 = String.fromCharCode(96);
    const r707 = '示例 ' + b1 + 'a\\n' + '<CONTEXT_SUMMARY></CONTEXT_SUMMARY>'.repeat(4000) + '\\nb' + b1 + '\\n跑完整测试';
    routePrompt('示例 ' + b1 + 'a\\n' + '<CONTEXT_SUMMARY></CONTEXT_SUMMARY>'.repeat(50) + '\\nb' + b1 + '\\n跑完整测试');
    const p0 = performance.now();
    const r707Out = routePrompt(r707);
    const r707Ms = performance.now() - p0;
    assert.strictEqual(r707Out?.id, 'verification');
    assert(r707Ms < 25, 'R7-07 dense tags in live code span too slow: ' + r707Ms.toFixed(2) + ' ms');
    // R7-08 / R8-10: 0-based sequential PUA collisions + real Git quote coexistence in one O(n) pass (< 15 ms at n=2800)
    const r708 = '「' + Array.from({ length: 2800 }, (_, i) => '\\uE001' + i + '\\uE003').join('') + '」\\n跑完整测试';
    routePrompt('「\\uE0010\\uE003」\\n跑完整测试');
    const q0 = performance.now();
    const r708Out = routePrompt(r708);
    const r708Ms = performance.now() - q0;
    assert.strictEqual(r708Out?.id, 'verification');
    assert(r708Ms < 15, 'R7-08 PUA nonce collision scan too slow: ' + r708Ms.toFixed(2) + ' ms');
    const puaPrefix = '「\\uE000GQ0\\uE002\\uE0010\\uE003」\\n';
    assert.strictEqual(routePrompt(puaPrefix + 'git -C "repo" push "--dry-run" origin main'), null);
    assert.strictEqual(routePrompt(puaPrefix + 'git -C "repo" push "--force" origin main')?.id, 'wrapup');
    // R8-08: repeated cross-line spans with inner mismatched backticks must stay O(n) (< 15 ms single-shot at n=1200)
    const r808 = '<CONTEXT_SUMMARY/>\\n' + (b1 + 'a ' + b1 + b1 + 'x\\nb' + b1 + '\\n').repeat(1200) + '跑完整测试';
    routePrompt('<CONTEXT_SUMMARY/>\\n' + (b1 + 'a ' + b1 + b1 + 'x\\nb' + b1 + '\\n').repeat(30) + '跑完整测试');
    const u0 = performance.now();
    const r808Out = routePrompt(r808);
    const r808Ms = performance.now() - u0;
    assert.strictEqual(r808Out?.id, 'verification');
    assert(r808Ms < 15, 'R8-08 mismatched cross-line backtick scan too slow: ' + r808Ms.toFixed(2) + ' ms');
    // R9-PV-04: repeated intact quoted summary references on one line must stay O(n) (< 20 ms at n=600)
    const r9pv04 = '「说明 <CONTEXT_SUMMARY> 示例」'.repeat(600) + '\\n跑完整测试';
    routePrompt('「说明 <CONTEXT_SUMMARY> 示例」'.repeat(20) + '\\n跑完整测试');
    const v0 = performance.now();
    const r9pv04Out = routePrompt(r9pv04);
    const r9pv04Ms = performance.now() - v0;
    assert.strictEqual(r9pv04Out?.id, 'verification');
    assert(r9pv04Ms < 20, 'R9-PV-04 repeated quoted summary references too slow: ' + r9pv04Ms.toFixed(2) + ' ms');
    // R9-09 / R9-10 / R9-11: consecutive prohibited blocks, repeated -C then args, and nested asymmetric quotes stay O(n) (< 15 ms)
    for (const [label, warm, input, expected] of [
      ['R9-09', '禁止执行：\\n提交\\n改为跑完整测试 \\n'.repeat(20), '禁止执行：\\n提交\\n改为跑完整测试 \\n'.repeat(1000), 'verification'],
      ['R9-10', 'git ' + '-C then '.repeat(20) + 'status', 'git ' + '-C then '.repeat(1600) + 'status', null],
      ['R9-11', '「'.repeat(20) + '说明 <CONTEXT_SUMMARY> 示例' + '」'.repeat(20) + '\\n跑完整测试', '「'.repeat(8000) + '说明 <CONTEXT_SUMMARY> 示例' + '」'.repeat(8000) + '\\n跑完整测试', null],
      ['R13-08', 'git push origin ' + 'and '.repeat(20) + 'topic', 'git push origin ' + 'and '.repeat(2400) + 'topic', null],
      ['R15-11', Array.from({ length: 20 }, (_, i) => b1.repeat(i + 1)).join(' '), Array.from({ length: 180 }, (_, i) => b1.repeat(i + 1)).join(' '), null],
      ['R15-12', 'git push then '.repeat(10) + 'git push ' + '-n '.repeat(40), 'git push then '.repeat(640) + 'git push ' + '-n '.repeat(2560), 'wrapup'],
      ['SC-11-chain', 'git commit -m ' + 'commit,'.repeat(20) + 'docs --short', 'git commit -m ' + 'commit,'.repeat(2000) + 'docs --short', null],
      ['SC-11-empty', 'git push origin a' + ','.repeat(20) + 'b --dry-run', 'git push origin a' + ','.repeat(4000) + 'b --dry-run', null],
      ['R18-04', '<CONTEXT_SUMMARY>\\n' + (b1 + '</CONTEXT_SUMMARY>' + b1 + ' ').repeat(40) + '\\n$dw-tooling\\n</CONTEXT_SUMMARY>\\n跑完整测试', '<CONTEXT_SUMMARY>\\n' + (b1 + '</CONTEXT_SUMMARY>' + b1 + ' ').repeat(4000) + '\\n$dw-tooling\\n</CONTEXT_SUMMARY>\\n跑完整测试', 'verification'],
      ['R19-11-combo', '<CONTEXT_SUMMARY>\\n' + (b1 + '</CONTEXT_SUMMARY>' + b1 + ' ').repeat(40) + '\\n> <CONTEXT_SUMMARY>\\n</CONTEXT_SUMMARY>\\n跑完整测试', '<CONTEXT_SUMMARY>\\n' + (b1 + '</CONTEXT_SUMMARY>' + b1 + ' ').repeat(4000) + '\\n> <CONTEXT_SUMMARY>\\n</CONTEXT_SUMMARY>\\n跑完整测试', 'verification'],
      ['R19-11a', '<CONTEXT_SUMMARY>\\n' + (b1 + '</CONTEXT_SUMMARY>' + b1 + '\\n').repeat(40) + '$dw-tooling\\n跑完整测试', '<CONTEXT_SUMMARY>\\n' + (b1 + '</CONTEXT_SUMMARY>' + b1 + '\\n').repeat(4000) + '$dw-tooling\\n跑完整测试', null],
      ['R19-11b', '<CONTEXT_SUMMARY>\\n' + Array.from({ length: 40 }, (_, i) => b1.repeat(1 + (i % 64)) + '\\n').join('') + '$dw-tooling\\n</CONTEXT_SUMMARY>\\n跑完整测试', '<CONTEXT_SUMMARY>\\n' + Array.from({ length: 2000 }, (_, i) => b1.repeat(1 + (i % 64)) + '\\n').join('') + '$dw-tooling\\n</CONTEXT_SUMMARY>\\n跑完整测试', 'verification'],
      ['R19-11c', '<CONTEXT_SUMMARY>\\n' + '> <CONTEXT_SUMMARY>\\n'.repeat(40) + '"x"\\n'.repeat(40) + '</CONTEXT_SUMMARY>\\n跑完整测试', '<CONTEXT_SUMMARY>\\n' + '> <CONTEXT_SUMMARY>\\n'.repeat(1500) + '"x"\\n'.repeat(1500) + '</CONTEXT_SUMMARY>\\n跑完整测试', 'verification'],
      ['R19-11d', '<CONTEXT_SUMMARY>\\n' + '「a\\n'.repeat(40) + '</CONTEXT_SUMMARY>\\n跑完整测试', '<CONTEXT_SUMMARY>\\n' + '「a\\n'.repeat(2000) + '</CONTEXT_SUMMARY>\\n跑完整测试', 'verification'],
      ['R19-11e', 'git commit -m fix,refactor --dry-run -- ' + '.gitignore '.repeat(40), 'git commit -m fix,refactor --dry-run -- ' + '.gitignore '.repeat(1500), null],
      ['R21-04-enum', '解释 Git 命令，' + '并提交，'.repeat(40) + '然后跑完整测试', '解释 Git 命令，' + '并提交，'.repeat(4000) + '然后跑完整测试', 'verification'],
      ['R27-07-trim', 'git commit -m fix, do not execute x' + '.'.repeat(40) + 'y', 'git commit -m fix, do not execute x' + '.'.repeat(8000) + 'y', 'wrapup'],
      ['R28-PV-01-pair', '<CONTEXT_SUMMARY>\\n' + '「\\n'.repeat(40) + '」'.repeat(40) + '\\n'.repeat(40) + '</CONTEXT_SUMMARY>\\n跑完整测试', '<CONTEXT_SUMMARY>\\n' + '「\\n'.repeat(4000) + '」'.repeat(4000) + '\\n'.repeat(4000) + '</CONTEXT_SUMMARY>\\n跑完整测试', 'verification'],
      ['R28-PV-02-verbs', 'git tag a, but do not push them, '.repeat(20) + 'git tag b', 'git tag a, but do not push them, '.repeat(600) + 'git tag b', 'wrapup'],
    ]) {
      routePrompt(warm);
      const tStart = performance.now();
      const res = routePrompt(input);
      const elapsed = performance.now() - tStart;
      assert.strictEqual(res?.id ?? null, expected, label);
      assert(elapsed < 15, label + ' too slow: ' + elapsed.toFixed(2) + ' ms');
    }
    // R16-09: repeated fallback-delimiter and mixed-quote backtick paths stay O(n) (< 25 ms)
    for (const [label, warm, input, expected] of [
      ['R16-09-fallback', ('「x」 ' + b1 + 'a ').repeat(40) + '\\n跑完整测试', ('「x」 ' + b1 + 'a ').repeat(2000) + '\\n跑完整测试', 'verification'],
      ['R16-09-paired-widths', Array.from({ length: 20 }, (_, i) => b1.repeat(i + 1) + ' <x> ' + b1.repeat(i + 1)).join(' '), Array.from({ length: 120 }, (_, i) => b1.repeat(i + 1) + ' <x> ' + b1.repeat(i + 1)).join(' '), null],
    ]) {
      routePrompt(warm);
      const tStart = performance.now();
      const res = routePrompt(input);
      const elapsed = performance.now() - tStart;
      assert.strictEqual(res?.id ?? null, expected, label);
      assert(elapsed < 25, label + ' too slow: ' + elapsed.toFixed(2) + ' ms');
    }
  `, require.resolve('../hooks/skill-router.js')], { encoding: 'utf8', timeout: 5000, windowsHide: true });
  assert.ifError(child.error);
  assert.strictEqual(child.status, 0, child.stderr);
});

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
