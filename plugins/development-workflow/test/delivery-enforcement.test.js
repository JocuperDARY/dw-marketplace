'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { checkDeliveryText, checkHandoffDir } = require('../skills/dw-tooling/scripts/check-delivery');
const { SKILL_IDS } = require('../hooks/skill-router');

const plugin = path.resolve(__dirname, '..');
const cli = 'skills/dw-tooling/scripts/check-delivery.js';
const gate = 'hooks/delivery-gate.js';
const installer = 'skills/dw-tooling/scripts/install-antigravity-plugin.js';
const sha = data => crypto.createHash('sha256').update(data).digest('hex');
const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const write = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
};
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const link = (source, dest) => fs.symlinkSync(source, dest, process.platform === 'win32' ? 'junction' : 'dir');

function fixture(home) {
  const cwd = path.join(home, 'project');
  const artifact = path.join(home, '.gemini/brain/sample');
  fs.mkdirSync(cwd);
  fs.mkdirSync(artifact, { recursive: true });
  const env = { ...process.env, HOME: home, USERPROFILE: home, TEMP: home, TMP: home, TMPDIR: home,
    GIT_CEILING_DIRECTORIES: home, CLAUDE_PROJECT_DIR: cwd, CLAUDE_PLUGIN_ROOT: plugin, PLUGIN_ROOT: plugin };
  function run(script, args, input = '', expected = 0) {
    const result = spawnSync(process.execPath, [path.resolve(plugin, script), ...args], {
      input: typeof input === 'string' ? input : JSON.stringify(input),
      cwd, env, encoding: 'utf8', windowsHide: true, timeout: 30000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, expected, result.stderr + result.stdout);
    if (expected === 0) assert.equal(result.stderr, '');
    return result.stdout ? JSON.parse(result.stdout) : null;
  }
  const native = { cwd, artifactDirectoryPath: artifact, conversationId: 'sample' };
  const hook = (event, payload, root = plugin) => run(path.join(root, gate), ['--host=antigravity', '--event=' + event], { ...native, ...payload });
  const pre = (TargetFile, Content) => hook('PreToolUse', { toolName: 'write_file', toolInput: { TargetFile, Content } });
  const post = skill => hook('PostToolUse', { toolName: 'view_file', toolInput: { AbsolutePath: 'skills/' + skill + '/SKILL.md' } });
  return { cwd, home, artifact, run, native, hook, pre, post, state: path.join(artifact, 'scratch/.dw-turn-state.json') };
}

test('prose filters keep visible text and distinguish paired math, prices, escapes and skill calls', () => {
  const clean = [
    '~~~js\n$y$ [TODO]\n~~~', '  ```\n——\n  ```', '    [FIXME]', '   \t门禁', '`$x$` ``a ` [TODO]``',
    '[open](file:///' + 'Users/synthetic-id/a.md) file:///' + 'home/synthetic-id/a', '| :--- | ---: |',
    '\\$x\\$ $5 to $10 $dw-diagnosis $dw-writing', '微积分 定积分 PROPRIETARY_CREDITS=0',
    '@scope/pkg @name development-workflow@dw-marketplace',
    ...['example.com', 'example.org', 'example.net', 'users.noreply.github.com'].map(domain => 'sample@' + domain),
    ...['your-user', 'username', 'user', 'example', 'tester', 'alice', '<id>'].map(id => ['', 'Users', id].join('/')),
  ];
  for (const text of clean) {
    assert.equal(checkDeliveryText(text, { strictWarn: true }).ok, true, text);
  }
  for (const text of ['$T_ttl$', '$x + y$', '$$R/N$$', '$x$ms', '$$x\ny$$', '`x` $x$', '[TBD]', '[TODO]', '[FIXME]', '——',
    '“[FIXME]”', '[outside ——](file:///a)', 'sample' + '@' + 'synthetic.invalid',
    ['', 'Users', 'synthetic-id'].join('/'), ['', 'home', 'synthetic-id', 'x'].join('/'), ['C:', 'Users', 'synthetic-id', 'f'].join('\\'), 'conversation' + '://sample',
    'PROPRIETARY_CREDITS', 'PROPRIETARY_CREDITS=0.5', 'AI credits', 'compute credits', 'platform credits',
    '消耗积分', '平台积分', '17 积分', '-----BEGIN ' + 'RSA PRIVATE KEY-----',
    ...['sk-', 'sk-proj-', ...[...'pousr'].map(c => 'gh' + c + '_'), 'AIza', 'AKIA',
      ...[...'baprs'].map(c => 'xox' + c + '-')].map(prefix => prefix + 'A'.repeat(40)),
  ]) {
    const result = checkDeliveryText(text);
    assert.equal(result.ok, false, text);
    assert(result.errors.length > 0);
  }
});

test('warnings are scoped to prose, with domain exceptions and a bounded percentage context', () => {
  for (const term of '门禁 护栏 冻结 账本 统计口径 全量体检 闭环 抓手 赋能 高杠杆 看门狗 水位 兜底 台账 全绿 底座 拍板 单兵'.split(' ')) {
    assert(checkDeliveryText(term).warnings.length, term);
    assert.equal(checkDeliveryText('「' + term + '」 “' + term + '” "' + term + '"').warnings.length, 0);
  }
  for (const s of ['冻结权重 冻结参数 冻结层 权重冻结 参数冻结 梯度冻结 层冻结 门控网络 MoE 门控 门控单元 门控机制',
    '这不是甲而是乙', '不是甲，而是乙', '「不是甲而是乙」', 'from 30% to 31% (+1 pp)', '由 2% 升至 3%，提高 1 个百分点',
    '1 percentage point from 10% to 11%']) assert.equal(checkDeliveryText(s).warnings.length, 0, s);
  for (const s of ['不是甲而是乙', '，不是快而是慢', 'from 2.5% to 5%', 'pp' + ' '.repeat(61) + '从1%升至4%',
    '“由3%增加到6%”', ...'升至 降至 提高到 提升至 降到 增加到 减少到 变为 增至'.split(' ').map(v => '从 3% ' + v + ' 8%')]) {
    assert(checkDeliveryText(s).ok && checkDeliveryText(s).warnings.length > 0, s);
    assert.equal(checkDeliveryText(s, { strictWarn: true }).ok, false);
  }
});

test('CLI validates options, strict warnings, status counts, literal qualifiers and explicit files', ({ cwd, run }) => {
  const check = (args, input, status) => run(cli, ['--json', ...args], input, status);
  assert.deepEqual(Object.keys(check(['--stdin'], '全绿')).sort(), ['checked', 'errors', 'ok', 'warnings']);
  assert.equal(check(['--stdin', '--strict-warn'], '全绿', 1).ok, false);
  assert.equal(check(['--stdin'], '[TODO]', 1).ok, false);
  for (const args of [[], ['none.md'], ['--bad'], ['--handoff-dir'], ['--require-qualifiers', '']]) {
    assert.equal(check(args, '', 2).ok, false);
  }
  const args = ['--stdin', '--require-wrapup-checks', '--require-qualifiers', 'UNVERIFIED,# SKIP,HOLD'];
  const four = '`PASS` NOT_APPLICABLE HOLD UNVERIFIED';
  assert.equal(check(args, four + ' # SKIP', 1).ok, false);
  assert.equal(check(args, four + ' PASS # skip', 1).ok, false);
  assert.equal(check(args, four + ' PASS # SKIP').ok, true);
  write(path.join(cwd, 'a.md'), 'clean');
  write(path.join(cwd, 'b.md'), '——');
  assert.equal(check(['a.md', 'b.md'], '', 1).ok, false);
});

test('handoff checks cover hashes, snapshots, traversal, links and nested prose without rewriting files', ({ cwd, run }) => {
  const dir = path.join(cwd, 'docs/handoff');
  const sums = path.join(dir, 'SHA256SUMS');
  const snap = path.join(dir, 'snapshots');
  const item = path.join(snap, 'raw.md');
  const check = () => checkHandoffDir(dir).ok;
  assert(!check());
  write(sums, '');
  assert(!check());
  write(path.join(dir, 'notes/a.md'), 'clean');
  const record = sha('clean') + '  notes/a.md\n';
  write(sums, record);
  assert(check());
  fs.mkdirSync(snap);
  assert(!check());
  write(item, '[TODO]');
  assert(!check());
  for (const line of ['bad', sha('clean') + '  ../x', sha('clean') + ' *absent', sha('clean') + '  snapshots/raw.md',
    sha('clean') + '  notes/../notes/a.md', sha('clean') + '  ' + item]) {
    write(sums, record + sha('[TODO]') + ' *snapshots/raw.md\n' + line);
    assert(!check(), line);
  }
  write(sums, record + sha('[TODO]') + ' *snapshots/raw.md\n');
  assert.equal(run(cli, ['--json', '--handoff-dir', dir]).ok, true);
  write(path.join(dir, 'notes/unlisted.md'), '[FIXME]');
  assert(!check());
  write(path.join(dir, 'notes/unlisted.md'), 'ok');
  link(snap, path.join(dir, 'alias'));
  assert(!check());
  const linked = path.join(cwd, 'linked');
  link(dir, linked);
  assert(!checkHandoffDir(linked).ok);
  assert.equal(fs.readFileSync(item, 'utf8'), '[TODO]');
});

test('compaction is deterministic, limited to turn starts and unlocked by observed skill reads', ({ run, native, pre, post, state }) => {
  const route = fields => run('hooks/skill-router.js', ['--host=antigravity'], { ...native, invocationNum: 0, ...fields });
  post('dw-writing');
  assert.deepEqual(read(state).loadedSkills, ['dw-writing']);
  route({ source: 'compact', invocationNum: 1 });
  assert.equal(read(state).compacted, false);
  run('hooks/session-start.js', ['--host=antigravity'], { ...native, source: 'compact' });
  assert.equal(read(state).compacted, true);
  post('dw-writing');
  route({ lastUserInput: '<CONTEXT_SUMMARY>old</CONTEXT_SUMMARY>' });
  assert.deepEqual(read(state), { schemaVersion: 1, compacted: true, loadedSkills: [], warnedKeys: {},
    handoffTouched: false, lastTurnToken: '', stopErrorStrikes: 0, stopWarned: false });
  fs.utimesSync(state, 1000, 1000);
  const before = fs.statSync(state).mtimeMs;
  run('hooks/session-start.js', ['--host=antigravity'], { ...native, source: 'compact' });
  assert.equal(fs.statSync(state).mtimeMs, before);
  const handoff = pre('docs/handoff/notes/x.md', 'draft');
  assert.equal(handoff.decision, 'deny');
  assert.match(handoff.reason, /dw-writing.*dw-handoff/);
  assert.deepEqual(post('DW-WRITING'), {});
  assert.deepEqual(pre('README.md', 'clean'), { decision: 'allow' });
  assert.match(pre('CHANGELOG.md', 'draft').reason, /dw-wrapup/);
  assert.match(pre('RELEASE-v1.md', 'draft').reason, /dw-wrapup/);
  post('dw-wrapup');
  post('dw-handoff');
  assert.deepEqual(pre('docs/handoff/notes/x.md', 'ok'), { decision: 'allow' });
  assert(read(state).handoffTouched);
  run('hooks/session-start.js', ['--host=antigravity'], { ...native, source: 'startup' });
  assert.equal(read(state).loadedSkills.length, 3);
});

test('native pre-tool checks only deliverables, deduplicates warnings and plan omissions and never suppresses errors', ({ home, artifact, hook, pre, state }) => {
  for (const target of ['skills/README.md', 'test/CHANGELOG.md', 'docs/handoff/snapshots/a.md',
    path.join(artifact, 'scratch/a.md'), 'other.txt']) assert.deepEqual(pre(target, '[TODO]'), { decision: 'allow' });
  for (const target of ['README.md', 'docs/handoff/x.md', path.join(artifact, 'a.md')]) {
    const out = pre(target, '[TODO]');
    assert.deepEqual(Object.keys(out).sort(), ['decision', 'reason']);
    assert.equal(out.decision, 'deny');
  }
  assert.equal(pre('README.md', '全绿').decision, 'deny');
  assert(Object.keys(read(state).warnedKeys).some(key => /readme\.md::/i.test(key)));
  assert.deepEqual(pre('./README.md', '全绿'), { decision: 'allow' });
  assert.equal(pre('README.md', '[TODO]').decision, 'deny');
  assert.equal(pre('CHANGELOG.md', '全绿').decision, 'deny');
  const plan = Plan => hook('PreToolUse', { toolName: 'exit_plan_mode', toolInput: { Plan } });
  assert.equal(plan('merge dw-writing check:delivery Re-plan if').decision, 'allow');
  assert.equal(plan('交接').decision, 'deny');
  assert.deepEqual(plan('交接'), { decision: 'allow' });
  assert(read(state).warnedKeys['exit_plan_mode::plan-gate']);
  for (const [toolName, input] of [['edit_file', { Replacement: '——' }], ['edit_file', { Edits: [{ Replacement: '——' }] }],
    ['replace_file_content', { CodeContent: '——' }], ['multi_replace_file_content', { ReplacementChunks: [{ ReplacementContent: '——' }] }]]) {
    assert.equal(hook('PreToolUse', { toolName, toolInput: { TargetFile: 'README.md', ...input } }).decision, 'deny');
  }
  // Verify documented Antigravity hooks.md toolCall.{name, args} wire format for PreToolUse and PostToolUse
  const tcArt = path.join(home, '.gemini/brain/sample-hooks-md');
  fs.mkdirSync(tcArt, { recursive: true });
  const tcHook = (event, toolCall) => hook(event, { conversationId: 'sample-hooks-md', artifactDirectoryPath: tcArt, toolCall });
  assert.equal(tcHook('PreToolUse', { id: 'toolu_01', name: 'write_file', args: { Path: 'README.md', Content: '[TODO]' } }).decision, 'deny');
  assert.equal(tcHook('PreToolUse', { id: 'toolu_02', name: 'exit_plan_mode', args: { plan: 'release notes' } }).decision, 'deny');
  assert.deepEqual(tcHook('PreToolUse', { id: 'toolu_03', name: 'exit_plan_mode', args: { plan: 'release notes' } }), { decision: 'allow' });
  assert.deepEqual(tcHook('PostToolUse', { id: 'toolu_04', name: 'read_file', args: { Path: 'skills/dw-writing/SKILL.md' } }), {});
  assert(read(path.join(tcArt, 'scratch/.dw-turn-state.json')).loadedSkills.includes('dw-writing'));
});

test('standard hook wire output, temporary sessions, continuations and summary reset', ({ cwd, home, run }) => {
  for (const host of ['claude', 'codex']) {
    const send = (event, fields) => run(gate, ['--host=' + host], { cwd, session_id: host, hook_event_name: event, ...fields });
    const write = content => send('PreToolUse', { tool_name: 'Write', tool_input: { file_path: 'README.md', content } });
    const stop = (last_assistant_message, stop_hook_active = false) => send('Stop', { last_assistant_message, stop_hook_active });
    run('hooks/skill-router.js', ['--host=' + host], { cwd, session_id: host, prompt: '<CONTEXT_SUMMARY>old</CONTEXT_SUMMARY>' });
    const state = path.join(home, 'dw-turn-state', sha(host).slice(0, 24) + '.json');
    assert(read(state).compacted);
    const deny = write('clean').hookSpecificOutput;
    assert.match(deny.permissionDecisionReason, /dw-writing/);
    assert.deepEqual(deny, { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: deny.permissionDecisionReason });
    assert.deepEqual(send('PostToolUse', { tool_name: 'Read', tool_input: { file_path: 'dw-writing\\SKILL.md' } }), {});
    assert.deepEqual(write('clean'), { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } });
    assert.equal(send('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: 'README.md', new_string: '——' } }).hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(stop('——').decision, 'block');
    assert.equal(stop('——', true).decision, 'block');
    assert.deepEqual(stop('——', true), {});
    assert.equal(stop('全绿').decision, 'block');
    assert.deepEqual(stop('全绿', true), {});
    assert.deepEqual(stop('clean'), {});
  }
});

test('native Stop prefers a bounded full transcript tail, handles missing data and caps feedback', ({ hook, artifact, state, cwd }) => {
  const transcriptPath = path.join(artifact, 'transcript.jsonl');
  const full = path.join(artifact, 'transcript_full.jsonl');
  const entry = (content, tool_calls) => JSON.stringify({ type: 'PLANNER_RESPONSE', content, tool_calls }) + '\n';
  const stop = fields => hook('Stop', { transcriptPath, terminationReason: 'NO_TOOL_CALL', ...fields });
  assert.deepEqual(stop(), {});
  write(transcriptPath, entry('clean'));
  write(full, 'x'.repeat(1100000) + '\n' + entry('clean') + entry('——', []) + entry('ok', [{}]));
  assert.deepEqual(stop({ terminationReason: 'CANCELLED' }), {});
  const first = stop();
  assert.deepEqual(Object.keys(first).sort(), ['decision', 'reason']);
  assert.equal(first.decision, 'continue');
  assert.equal(stop({ executionNum: 1 }).decision, 'continue');
  assert.deepEqual(stop({ continuationActive: true }), {});
  assert.equal(read(state).stopErrorStrikes, 2);
  write(full, entry('全绿'));
  assert.equal(stop().decision, 'continue');
  assert.deepEqual(stop({ executionNum: 1 }), {});
  write(full, 'malformed');
  assert.deepEqual(stop(), {});
  write(full, entry('clean'));
  const edit = TargetFile => hook('PostToolUse', { toolName: 'edit_file', toolInput: { TargetFile } });
  edit('docs/handoff/snapshots/raw.md');
  assert(!read(state).handoffTouched);
  edit('docs/handoff/index.md');
  assert(read(state).handoffTouched);
  assert.equal(stop().decision, 'continue');
  const folder = path.join(cwd, 'docs/handoff');
  write(path.join(folder, 'index.md'), 'ok');
  write(path.join(folder, 'SHA256SUMS'), sha('ok') + '  index.md\n');
  assert.deepEqual(stop(), {});
});

test('state refuses configuration directories and linked scratch or temporary roots', ({ home, run, native, artifact }) => {
  const other = path.join(home, 'other');
  const config = path.join(home, '.gemini/config');
  fs.mkdirSync(config);
  fs.mkdirSync(other);
  link(other, path.join(artifact, 'scratch'));
  link(other, path.join(home, 'dw-turn-state'));
  for (const data of [native, { ...native, artifactDirectoryPath: config }, { session_id: 'linked' }]) {
    assert.deepEqual(run(gate, ['--event=PostToolUse'], { ...data, tool_name: 'Read', tool_input: { file_path: '/dw-writing/SKILL.md' } }), {});
  }
  assert.deepEqual(fs.readdirSync(other), []);
  assert.deepEqual(fs.readdirSync(config), []);
});

test('companion preview, archive verification, synchronized skills, installed hook and drift messages', ({ home, run, hook, native }) => {
  const config = path.join(home, '.gemini/config');
  const loose = path.join(config, 'skills');
  const target = path.join(config, 'plugins/development-workflow');
  const custom = path.join(loose, 'dw-writing/SKILL.md');
  const args = ['--json', '--skills-mode', 'companion'];
  const flag = '--sync-companion-skills';
  const session = () => run('hooks/session-start.js', ['--host=antigravity'], native).injectSteps[0].systemMessage.systemMessage;
  assert(!session().includes('Companion skills drift'));
  run(installer, ['--json', flag], '', 1);
  run(installer, [...args, flag, '--dedupe-loose-skills'], '', 1);
  write(custom, 'custom');
  assert.match(session(), /Companion skills drift: dw-writing — run install-antigravity-plugin\.js --skills-mode companion --sync-companion-skills --execute/);
  write(path.join(loose, 'unrelated/keep'), 'keep');
  const preview = run(installer, [...args, flag]);
  assert(preview.driftedLooseSkills.includes('dw-writing'));
  assert.equal(preview.missingLooseSkills.length, 15);
  assert(!fs.existsSync(target));
  assert(!fs.existsSync(path.join(config, 'skills-archive')));
  const result = run(installer, [...args, flag, '--execute']);
  assert.deepEqual(result.driftedLooseSkills, []);
  assert.deepEqual(result.missingLooseSkills, []);
  assert(!fs.existsSync(path.join(target, 'skills')));
  assert.equal(fs.readFileSync(path.join(loose, 'unrelated/keep'), 'utf8'), 'keep');
  assert.equal(fs.readFileSync(path.join(result.archive, 'dw-writing/SKILL.md'), 'utf8'), 'custom');
  assert.equal(read(path.join(result.archive, 'manifest.json')).skills[0].files[0].sha256, sha('custom'));
  for (const id of SKILL_IDS) assert.deepEqual(fs.readFileSync(path.join(loose, id, 'SKILL.md')), fs.readFileSync(path.join(plugin, 'skills', id, 'SKILL.md')));
  assert.equal(hook('PreToolUse', { toolName: 'write_file', toolInput: { TargetFile: 'README.md', Content: '[TODO]' } }, target).decision, 'deny');
  write(custom, fs.readFileSync(custom, 'utf8').replace(/\r?\n/g, '\r\n'));
  assert(!session().includes('Companion skills drift'));
  fs.copyFileSync(path.join(plugin, 'skills/dw-writing/SKILL.md'), custom);
  write(path.join(loose, 'dw-writing/__pycache__/a.pyc'), 'x');
  write(path.join(loose, 'dw-writing/.tmp/file'), 'x');
  assert.deepEqual(run(installer, args).driftedLooseSkills, []);
  write(path.join(loose, 'dw-writing/references/custom.md'), 'changed');
  assert.deepEqual(run(installer, args).driftedLooseSkills, ['dw-writing']);
  link(path.join(loose, 'unrelated'), path.join(loose, 'dw-writing/alias'));
  run(installer, [...args, flag, '--execute'], '', 1);
  assert.equal(fs.readFileSync(path.join(loose, 'unrelated/keep'), 'utf8'), 'keep');
});

test('companion sync restores prior skills if the final workspace update fails', ({ home, cwd }) => {
  const install = require('../skills/dw-tooling/scripts/install-antigravity-plugin');
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  const loose = path.join(home, '.gemini/config/skills');
  const custom = path.join(loose, 'dw-writing/SKILL.md');
  write(custom, 'must survive');
  const options = install.parse(['--skills-mode', 'companion', '--sync-companion-skills',
    '--workspace', cwd, '--execute'], env);
  const rename = fs.renameSync;
  const manifest = path.join(cwd, '.agents/plugins.json');
  let attempted = false;
  try {
    fs.renameSync = (from, to) => {
      if (to === manifest) {
        attempted = true;
        assert.notEqual(fs.readFileSync(custom, 'utf8'), 'must survive');
        throw new Error('workspace update failed');
      }
      return rename(from, to);
    };
    assert.throws(() => install.run(options, env), error =>
      error.message === 'workspace update failed' && error.details?.rollbackComplete === true);
  } finally { fs.renameSync = rename; }
  assert(attempted);
  assert.deepEqual(fs.readdirSync(loose), ['dw-writing']);
  assert.equal(fs.readFileSync(custom, 'utf8'), 'must survive');
  assert(!fs.existsSync(options.target));
  assert(!fs.existsSync(manifest));
});

for (const { name, fn } of tests) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-d-'));
  try {
    fn(fixture(home));
    console.log('PASS ' + name);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
}
