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
const stateDir = process.platform === 'win32' ? 'dw-turn-state' : 'dw-turn-state-' + process.getuid();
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
  // Make each fixture workspace its own project even when TMP sits inside a checkout.
  fs.mkdirSync(path.join(home, '.git'));
  fs.mkdirSync(artifact, { recursive: true });
  const env = { ...process.env, HOME: home, USERPROFILE: home, TEMP: home, TMP: home, TMPDIR: home,
    GIT_CEILING_DIRECTORIES: home, CLAUDE_PROJECT_DIR: cwd, CLAUDE_PLUGIN_ROOT: plugin, PLUGIN_ROOT: plugin };
  function run(script, args, input = '', expected = 0, pluginRoot = plugin) {
    const result = spawnSync(process.execPath, [path.resolve(plugin, script), ...args], {
      input: typeof input === 'string' || Buffer.isBuffer(input) ? input : JSON.stringify(input),
      cwd, env: { ...env, PLUGIN_ROOT: pluginRoot }, encoding: 'utf8', windowsHide: true, timeout: 30000,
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
    '\uFEFF~~~md\n[TODO]\n~~~', '- ~~~md\n  [TODO]\n  ~~~', '10. ```\n    [TODO]\n    ```',
    '> ~~~bash\n> [TODO] ——\n> ~~~', 'https://api.example.com/' + 'users/42',
    '> - item\n\n    [TODO]', 'Notes\n\n    [FIXME]', 'GET /api/' + 'users/42', '[guide](docs/' + 'users/guide.md)',
    '$5', '$10', '$15', '$5M', '$10.50', '预算$5至$10', 'Compare ($5) vs ($10)', '|$5|$15|', '$5-$10',
    '``outer ` [TODO] ` end``', '`one\n[TODO]`', '    code\n    [TODO]', '| :--- | ---: |',
    '\\$x\\$ $5 to $10 $dw-diagnosis $dw-writing', '微积分 定积分 PROPRIETARY_CREDITS=0',
    '@scope/pkg @name development-workflow@dw-marketplace',
    ...['example.com', 'example.org', 'example.net', 'users.noreply.github.com'].map(domain => 'sample@' + domain),
    ...['your-user', 'username', 'user', 'example', 'tester', 'alice', '<id>'].map(id => ['', 'Users', id].join('/')),
    ['', 'Users', 'alice', 'a.md'].join('/'), ['C:', 'Users', 'user', 'x'].join('\\'),
  ];
  for (const text of clean) {
    assert.equal(checkDeliveryText(text, { strictWarn: true }).ok, true, text);
  }
  const spaced = ['alice', 'synthetic-id'].join(' ');
  for (const uri of ['[open](file:///' + 'Users/synthetic-id/a.md)', 'file:///' + 'home/synthetic-id/a',
    'file://localhost/' + 'home/synthetic-id/x', ['C:', 'Users', spaced, 'notes.md'].join('\\'),
    'file:///C:/' + ['Users', encodeURIComponent(spaced), 'private'].join('/'),
    ['', 'home', spaced].join('/'), ['', 'Users', spaced, ''].join('/'),
    '"' + ['', 'home', spaced].join('/') + '"',
    ...['alice.smith', 'alice-smith', 'alice_smith'].map(id => ['', 'Users', id, 'report.md'].join('/')),
    ...['file:///C:/', 'https://example.com/?source=file:///C:/', 'https://example.com/?source=C:/',
      'https://example.com/?source=C:\\'].map(prefix => prefix + 'Users/synthetic-id/x')]) {
    assert(checkDeliveryText(uri).errors.some(item => item.rule === 'home-path'), uri);
  }
  for (const text of ['- a `\n- [TODO] `', '> - a `\n> - [TODO] `', '> ~~~md\n> code\n\n[TODO]',
    '- item\n\n  > note\n\n    [TODO]', '- Example\n  ~~~md\n  code\n- [TODO]',
    '- ~~~\n  code\n  ~~~\n[TODO]', '- ~~~md\n  code\n- [TODO]', '- ~~~md\n  code\n\n[TODO]']) {
    assert(checkDeliveryText(text).errors.some(item => item.rule === 'placeholder'), text);
  }
  for (const text of ['$T_ttl$', '$x + y$', '$$R/N$$', '$x$ms', '$$x\ny$$', '`x` $x$', '[TBD]', '[TODO]', '[FIXME]', '——',
    '$1 + 2$', '$2x$', '$2 < 3$', '$2 \\times 3$', '`open\n\n[TODO]`', 'a ```x``\n\n[TODO]',
    'parent\n    [TODO]', '1. Notes\n\n    [FIXME]', ...['-', '+', '*', '1.', '2)'].map(marker => '    ' + marker + ' [TODO]'),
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
  for (const args of [[], ['--stdin', '--stdin'], ['none.md'], ['--bad'], ['--handoff-dir'], ['--require-qualifiers', '']]) {
    assert.equal(check(args, '', 2).ok, false);
  }
  const args = ['--stdin', '--require-wrapup-checks', '--require-qualifiers', 'UNVERIFIED,# SKIP,HOLD'];
  const four = '`PASS` NOT_APPLICABLE HOLD UNVERIFIED';
  assert.equal(check(args, four + ' # SKIP', 1).ok, false);
  assert.equal(check(args, four + ' PASS # skip', 1).ok, false);
  assert.equal(check(args, four + ' PASS # SKIP').ok, true);
  const repeated = ['--stdin', '--require-qualifiers', 'HOLD', '--require-qualifiers', 'PASS'];
  assert.equal(check(repeated, 'THRESHOLD HOLD_ACTIVE PASS', 1).errors[0].rule, 'qualifier');
  assert.equal(check(repeated, 'HOLD PASS').ok, true);
  const invalid = Buffer.from([0xc3, 0x28]);
  assert.equal(check(['--stdin'], invalid, 1).errors[0].rule, 'binary-or-encoding');
  for (const data of [invalid, Buffer.from([255, 254, 65, 0]), Buffer.from([254, 255, 0, 66]), Buffer.from('a\0b')]) {
    write(path.join(cwd, 'binary.md'), data);
    assert.equal(check(['binary.md'], '', 1).errors[0].rule, 'binary-or-encoding');
  }
  const missing = check([path.join(cwd, 'Users/synthetic-id/missing.md')], '', 2);
  assert(!JSON.stringify(missing).includes('synthetic-id'));
  write(path.join(cwd, 'a.md'), 'clean');
  write(path.join(cwd, 'b.md'), '——');
  const report = check(['a.md', path.join(cwd, 'b.md')], '', 1);
  assert.deepEqual(report.checked, ['a.md', 'b.md']);
  assert.equal(report.errors[0].file, 'b.md');
});

test('handoff checks cover hashes, snapshots, traversal, links and nested prose without rewriting files', ({ cwd, run }) => {
  const dir = path.join(cwd, 'docs/handoff');
  const sums = path.join(dir, 'SHA256SUMS');
  const snap = path.join(dir, 'snapshots');
  const item = path.join(snap, 'raw.md');
  const check = () => checkHandoffDir(dir).ok;
  assert(!check());
  fs.mkdirSync(dir, { recursive: true });
  assert.equal(checkHandoffDir(dir).errors[0].rule, 'handoff');
  write(sums, Buffer.from([0xff, 0xfe]));
  assert.equal(checkHandoffDir(dir).errors[0].rule, 'binary-or-encoding');
  write(sums, '');
  assert.equal(checkHandoffDir(dir).errors[0].rule, 'checksum-empty');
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
  const result = run(cli, ['--json', '--handoff-dir', dir]);
  assert(result.ok);
  assert.deepEqual(result.checked, ['SHA256SUMS', 'notes/a.md']);
  const other = path.join(cwd, 'other');
  write(path.join(other, 'notes.md'), 'ok');
  write(path.join(other, 'SHA256SUMS'), sha('ok') + '  notes.md\n');
  const both = run(cli, ['--json', '--handoff-dir', dir, '--handoff-dir', other,
    '--require-qualifiers', 'HOLD', '--stdin'], 'HOLD', 1);
  assert.equal(both.errors.filter(e => e.rule === 'qualifier').length, 2);
  const upper = path.join(other, 'SHA256SUMS');
  const lower = path.join(other, 'sha256sums');
  fs.renameSync(upper, lower);
  assert.equal(checkHandoffDir(other).ok, fs.existsSync(upper));
  if (!fs.existsSync(path.join(snap, 'RAW.md'))) {
    write(path.join(snap, 'RAW.md'), '[TODO]');
    assert(checkHandoffDir(dir).errors.some(e => e.rule === 'snapshot' && e.file === 'snapshots/RAW.md'));
    fs.unlinkSync(path.join(snap, 'RAW.md'));
  }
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

test('a root SHA256SUMS can cover both snapshot and backup bundles', ({ cwd }) => {
  const dir = path.join(cwd, 'docs/handoff');
  const snapshot = 'snapshots/v1/notes.md';
  const backup = 'backups/b1/notes.md';
  write(path.join(dir, snapshot), '[TODO]');
  write(path.join(dir, backup), '[FIXME]');
  const sums = path.join(dir, 'SHA256SUMS');
  const record = sha('[TODO]') + '  ' + snapshot + '\n';
  write(sums, record + sha('[FIXME]') + '  ' + backup + '\n');
  assert(checkHandoffDir(dir).ok);
  write(sums, record);
  assert(checkHandoffDir(dir).errors.some(e => e.rule === 'backup' && e.file === backup));
});

test('a valid snapshot does not excuse an empty sibling manifest', ({ cwd }) => {
  const dir = path.join(cwd, 'docs/handoff');
  write(path.join(dir, 'snapshots/v1/a.md'), 'ok');
  write(path.join(dir, 'snapshots/v1/SHA256SUMS'), sha('ok') + '  a.md\n');
  const empty = 'snapshots/v2/SHA256SUMS';
  write(path.join(dir, empty), '');
  const result = checkHandoffDir(dir);
  assert.equal(result.ok, false);
  assert.deepEqual(result.errors.map(e => [e.rule, e.file]), [['checksum-empty', empty]]);
});

test('bundle manifests seal archived files and sidecars while living Markdown stays visible', ({ cwd }) => {
  const dir = path.join(cwd, 'docs/handoff');
  const snap = path.join(dir, 'snapshots/v1');
  const backup = path.join(dir, 'backups/b1');
  const sidecar = sha('old') + '  historical.txt\n';
  write(path.join(dir, 'index.md'), 'ready');
  write(path.join(snap, 'notes.md'), '[TODO]');
  write(path.join(snap, 'root-uncommitted.SHA256SUMS'), sidecar);
  write(path.join(snap, 'SHA256SUMS'), sha('[TODO]') + '  notes.md\n' + sha(sidecar) + '  root-uncommitted.SHA256SUMS\n');
  write(path.join(backup, 'nested/file.md'), '[FIXME]');
  write(path.join(backup, 'SHA256SUMS'), sha('[FIXME]') + '  nested/file.md\n');
  const result = checkHandoffDir(dir);
  assert(result.ok);
  assert.deepEqual(result.checked.sort(), ['backups/b1/SHA256SUMS', 'index.md', 'snapshots/v1/SHA256SUMS']);
  const hasError = (rule, file) => checkHandoffDir(dir).errors.some(e => e.rule === rule && e.file === file);
  write(path.join(backup, 'nested/file.md'), 'tampered');
  assert(hasError('checksum', 'backups/b1/nested/file.md'));
  write(path.join(backup, 'nested/file.md'), '[FIXME]');
  write(path.join(snap, 'extra.txt'), 'unlisted');
  assert(hasError('snapshot', 'snapshots/v1/extra.txt'));
  fs.unlinkSync(path.join(snap, 'extra.txt'));
  fs.mkdirSync(path.join(dir, 'snapshots/v2'));
  assert(hasError('snapshot', 'snapshots/v2'));
  fs.rmdirSync(path.join(dir, 'snapshots/v2'));
  write(path.join(dir, 'index.md'), '[TODO]');
  assert(hasError('placeholder', 'index.md'));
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
    handoffTouched: false, handoffTouchedTurns: {}, lastTurnToken: '', stopErrorStrikes: 0, stopWarned: false });
  fs.utimesSync(state, 1000, 1000);
  const before = fs.statSync(state).mtimeMs;
  run('hooks/session-start.js', ['--host=antigravity'], { ...native, source: 'compact' });
  assert.equal(fs.statSync(state).mtimeMs, before);
  const handoff = pre('docs/handoff/notes/x.md', 'draft');
  assert.equal(handoff.decision, 'deny');
  assert.match(handoff.reason, /dw-writing.*dw-handoff/);
  assert.deepEqual(post('DW-WRITING'), {});
  assert.deepEqual(pre('README.md', 'clean'), {});
  assert.match(pre('CHANGELOG.md', 'draft').reason, /dw-wrapup/);
  assert.match(pre('RELEASE-v1.md', 'draft').reason, /dw-wrapup/);
  post('dw-wrapup');
  post('dw-handoff');
  assert.deepEqual(pre('docs/handoff/notes/x.md', 'ok'), {});
  assert.equal(read(state).handoffTouched, false);
  run('hooks/session-start.js', ['--host=antigravity'], { ...native, source: 'startup' });
  assert.equal(read(state).loadedSkills.length, 3);
});

test('native pre-tool checks only deliverables, deduplicates warnings and plan omissions and never suppresses errors', ({ home, artifact, hook, pre, state }) => {
  for (const target of ['skills/README.md', 'test/CHANGELOG.md', 'docs/handoff/snapshots/a.md',
    path.join(artifact, 'scratch/a.md'), 'other.txt']) assert.deepEqual(pre(target, '[TODO]'), {});
  for (const target of ['README.md', 'docs/handoff/x.md', path.join(artifact, 'a.md')]) {
    const out = pre(target, '[TODO]');
    assert.deepEqual(Object.keys(out).sort(), ['decision', 'reason']);
    assert.equal(out.decision, 'deny');
  }
  const backup = 'docs/handoff/backups/b1/notes.md';
  assert.deepEqual(pre(backup, '[TODO]'), {});
  hook('PostToolUse', { toolName: 'write_file', toolInput: { TargetFile: backup } });
  assert.equal(read(state).handoffTouched, false);
  assert.equal(pre('README.md', '全绿').decision, 'deny');
  assert(Object.keys(read(state).warnedKeys).some(key => /readme\.md::/i.test(key)));
  assert.deepEqual(pre('./README.md', '全绿'), {});
  assert.equal(pre('README.md', '[TODO]').decision, 'deny');
  assert.equal(pre('CHANGELOG.md', '全绿').decision, 'deny');
  const plan = Plan => hook('PreToolUse', { toolName: 'exit_plan_mode', toolInput: { Plan } });
  assert.deepEqual(plan('merge dw-writing check:delivery Re-plan if'), {});
  assert.equal(plan('交接').decision, 'deny');
  assert.deepEqual(plan('交接'), {});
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
  assert.deepEqual(tcHook('PreToolUse', { id: 'toolu_03', name: 'exit_plan_mode', args: { plan: 'release notes' } }), {});
  assert.deepEqual(tcHook('PostToolUse', { id: 'toolu_04', name: 'read_file', args: { Path: 'skills/dw-writing/SKILL.md' } }), {});
  assert(read(path.join(tcArt, 'scratch/.dw-turn-state.json')).loadedSkills.includes('dw-writing'));
});

test('only Stop links and local artifact prose may reference active roots', ({ home, hook, pre, artifact, run }) => {
  const { pathToFileURL } = require('node:url');
  const cwd = path.join(home, 'Users', 'synthetic-id', 'project');
  fs.mkdirSync(cwd, { recursive: true });
  const doc = path.join(artifact, 'plan.md');
  const local = path.join(cwd, 'notes.md');
  const url = pathToFileURL(local).href;
  const stop = text => hook('Stop', { cwd, last_assistant_message: text });
  const save = Content => hook('PreToolUse', { cwd, toolName: 'write_file', toolInput: { Path: doc, Content } });
  assert.deepEqual(stop('[notes](' + url + ')'), {});
  assert.deepEqual(save(local + '\n' + url + '\n' + pathToFileURL(doc).href), {});
  for (const file of ['README.md', 'CHANGELOG.md', 'RELEASE-1.md', 'docs/handoff/a.md']) {
    assert.match(pre(file, url).reason, /home-path/);
  }
  assert.equal(run(cli, ['--stdin', '--json'], url, 1).errors[0].rule, 'home-path');
  const foreign = 'file:///' + 'Users/other-person/secret';
  link(artifact, path.join(cwd, 'linked'));
  for (const text of [foreign, 'https://example.com/?source=' + foreign, url + '/../../secret',
    url.replace('project/', 'project-other/'), pathToFileURL(path.join(cwd, 'linked/x')).href]) {
    assert.match(stop(text).reason, /home-path/);
    assert.match(save(text).reason, /home-path/);
  }
});

test('standard hook wire output, temporary sessions, continuations and summary reset', ({ cwd, home, run }) => {
  for (const host of ['claude', 'codex']) {
    const send = (event, fields) => run(gate, ['--host=' + host], { cwd, session_id: host, hook_event_name: event, ...fields });
    const write = content => send('PreToolUse', host === 'codex'
      ? { tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Add File: README.md\n+' + content + '\n*** End Patch' } }
      : { tool_name: 'Write', tool_input: { file_path: 'README.md', content } });
    assert.deepEqual(send('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'rm -rf /' } }), {});
    assert.deepEqual(send('PreToolUse', { tool_name: 'Edit', tool_input: '{' }), {});
    const stop = (last_assistant_message, stop_hook_active = false) => send('Stop', { last_assistant_message, stop_hook_active });
    run('hooks/skill-router.js', ['--host=' + host], { cwd, session_id: host, prompt: '<CONTEXT_SUMMARY>old</CONTEXT_SUMMARY>' });
    const state = path.join(home, stateDir, sha(host).slice(0, 24) + '.json');
    assert(read(state).compacted);
    if (host === 'claude') {
      const deny = write('clean').hookSpecificOutput;
      assert.match(deny.permissionDecisionReason, /dw-writing/);
      assert.deepEqual(deny, { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: deny.permissionDecisionReason });
      assert.deepEqual(send('PostToolUse', { tool_name: 'Read', tool_input: { file_path: 'dw-writing\\SKILL.md' } }), {});
      const plan = { tool_name: 'ExitPlanMode', tool_input: { plan: 'release' } };
      assert.equal(send('PreToolUse', plan).hookSpecificOutput.permissionDecision, 'deny');
      assert.deepEqual(send('PreToolUse', plan), {});
      const edit = { tool_name: 'MultiEdit', tool_input: { file_path: 'README.md', edits: [{ new_string: 'ok' }, { new_string: '——' }] } };
      assert.equal(send('PreToolUse', edit).hookSpecificOutput.permissionDecision, 'deny');
      edit.tool_input.file_path = 'docs/handoff/a.md';
      send('PostToolUse', edit);
      assert(read(state).handoffTouched);
      send('Stop', { terminationReason: 'CANCELLED' });
      assert(read(state).handoffTouched);
    } else {
      const command = '*** Begin Patch\n*** Delete File: docs/handoff/a.md\n*** End Patch';
      send('PostToolUse', { tool_name: 'apply_patch', tool_input: { command }, turn_id: 'turn-a' });
      assert.equal(read(state).handoffTouched, false);
      assert.deepEqual(read(state).handoffTouchedTurns, { 'turn-a': true });
      assert.deepEqual(stop('clean'), {});
      assert.match(send('Stop', { turn_id: 'turn-a', last_assistant_message: 'clean' }).reason, /handoff/);
    }
    assert.deepEqual(write('clean'), {});
    assert.equal(write('——').hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(stop('——').decision, 'block');
    assert.equal(stop('——', true).decision, 'block');
    run('hooks/skill-router.js', ['--host=' + host], { cwd, session_id: host, source: 'compact' });
    assert.deepEqual(stop('——', true), {});
    assert.equal(stop('全绿').decision, 'block');
    run('hooks/skill-router.js', ['--host=' + host], { cwd, session_id: host, source: 'compact' });
    assert(read(state).stopWarned);
    assert.deepEqual(stop('全绿', true), {});
    assert.deepEqual(stop('clean'), {});
  }
});

test('interrupted Claude prompts do not block unrelated Stops with the same input', ({ cwd, run }) => {
  const send = (hook_event_name, fields) => run(gate, ['--host=claude'], {
    cwd, session_id: 'shared', lastUserInput: 'same', hook_event_name, ...fields,
  });
  const file_path = 'docs/handoff/draft.md';
  write(path.join(cwd, file_path), 'incomplete');
  send('PostToolUse', { prompt_id: 'a', tool_name: 'Write', tool_input: { file_path } });
  send('Stop', { prompt_id: 'a', terminationReason: 'CANCELLED' });
  assert.deepEqual(send('Stop', { prompt_id: 'b', last_assistant_message: 'clean' }), {});
  assert.match(send('Stop', { promptId: 'a', last_assistant_message: 'clean' }).reason, /handoff/);
});

test('patches inspect additions per destination and track only successful handoff writes', ({ hook, run, cwd, native, state }) => {
  run('hooks/skill-router.js', ['--host=antigravity'], { ...native, source: 'compact' });
  assert(read(state).compacted);
  const send = (event, input, extra) => hook(event, { tool_name: 'apply_patch', tool_input: input, ...extra });
  const clean = ['*** Begin Patch', '*** Add File: other.md', '+[TODO]', '*** Update File: README.md',
    '@@ [TODO]', ' [TODO]', '-[TODO]', '+ok', '*** End Patch'].join('\n');
  assert.deepEqual(send('PreToolUse', clean), {});
  const hunks = clean.replace('+ok', '+~~~\n@@ visible\n+[TODO]');
  assert.match(send('PreToolUse', hunks).reason, /placeholder/);
  const bad = clean.replace('*** End Patch', '*** Update File: source.txt\n*** Move to: docs/handoff/n.md\n@@\n+[TODO]\n*** End Patch');
  for (const input of [bad, { command: bad }, { patch: bad }, { input: bad }, { command: "apply_patch <<'PATCH'\n" + bad + '\nPATCH' }]) {
    assert.match(send('PreToolUse', input).reason, /placeholder/);
  }
  const moved = '*** Begin Patch\n*** Update File: README.md\n*** Move to: notes.txt\n@@\n+[TODO]\n*** End Patch';
  assert.deepEqual(send('PreToolUse', { command: moved }), {});
  assert.deepEqual(hook('PreToolUse', { toolName: 'Bash', toolInput: { command: 'rm -rf /' } }), {});
  const good = bad.replace('@@\n+[TODO]', '@@\n+done');
  for (const failure of [{ error: 'cancelled' }, { tool_response: { is_error: true } }, { tool_result: { isError: true } },
    { tool_response: { isError: true } }, { tool_response: { error: 'failed' } },
    { tool_response: { exit_code: 1 } }, { tool_result: { exit_code: -1 } }]) {
    send('PostToolUse', good, failure);
    hook('PostToolUse', { ...failure, toolName: 'read_file', toolInput: { Path: 'dw-writing/SKILL.md' } });
    assert(!read(state).handoffTouched);
    assert.deepEqual(read(state).loadedSkills, []);
  }
  send('PostToolUse', good, { lastUserInput: 'sample', tool_response: { exit_code: 0 } });
  assert.deepEqual(read(state).handoffTouchedTurns, { [sha('sample')]: true });
  assert(!read(state).handoffTouched);
  const stop = executionNum => hook('Stop', { cwd, executionNum, lastUserInput: 'sample', last_assistant_message: 'done' });
  for (const i of [0, 1]) assert.equal(stop(i).decision, 'continue');
  assert.deepEqual(stop(2), {});
  assert.deepEqual(read(state).handoffTouchedTurns, {});
  assert.deepEqual(stop(0), {});
});

test('Codex EOF context selects the final occurrence outside the earlier fence', ({ cwd, run }) => {
  const command = '*** Begin Patch\n*** Update File: README.md\n@@\n old\n+[TODO]\n*** End of File\n*** End Patch';
  for (const ending of ['', '\n']) {
    write(path.join(cwd, 'README.md'), '~~~\nold\n~~~\nold' + ending);
    const out = run(gate, ['--host=codex'], { cwd, hook_event_name: 'PreToolUse',
      tool_name: 'apply_patch', tool_input: { command } }).hookSpecificOutput;
    assert.equal(out.permissionDecision, 'deny');
    assert.match(out.permissionDecisionReason, /placeholder/);
  }
});

test('each edit uses the original Markdown fence at its match or start line', ({ cwd, hook }) => {
  const file = path.join(cwd, 'README.md');
  write(file, '> ~~~js\n> sample\n> ~~~\nvisible\n');
  for (const [toolName, args] of [
    ['Edit', { old_string: 'sample', new_string: '[TODO]' }],
    ['MultiEdit', { edits: [{ old_string: 'sample', new_string: '——' }] }],
    ['edit_file', { Path: file, Target: 'sample', Replacement: '[TODO]' }],
    ['edit_file', { Path: file, Edits: [{ Target: 'sample', Replacement: '[TODO]' }] }],
    ['replace_file_content', { TargetContent: 'sample', ReplacementContent: '——' }],
    ['multi_replace_file_content', { ReplacementChunks: [{ StartLine: 2, ReplacementContent: '——' }] }],
  ]) assert.deepEqual(hook('PreToolUse', { toolName, toolInput: args.Path ? args : { TargetFile: file, ...args } }), {});
  const patch = hunk => hook('PreToolUse', { tool_name: 'apply_patch', tool_input: {
    command: '*** Begin Patch\n*** Update File: README.md\n@@\n' + hunk + '\n*** End Patch',
  } });
  assert.deepEqual(patch('-> sample\n+> [TODO]'), {});
  assert.deepEqual(patch(' > sample\n+> [TODO]\n > ~~~'), {});
  assert.match(patch(' > ~~~\n-visible\n+[TODO]').reason, /placeholder/);
  assert.match(patch('-> ~~~js\n@@\n-> sample\n+[TODO]\n@@\n-> ~~~').reason, /placeholder/);
  const command = '*** Begin Patch\n*** Update File: source.md\n*** Move to: README.md\n@@\n-sample\n+[TODO]\n*** End Patch';
  write(path.join(cwd, 'source.md'), '~~~\nsample\n~~~');
  assert.deepEqual(hook('PreToolUse', { tool_name: 'apply_patch', tool_input: { command } }), {});
  const edits = [{ old_string: 'sample', new_string: '——' }, { old_string: 'visible', new_string: '[TODO]' }];
  assert.match(hook('PreToolUse', { toolName: 'MultiEdit', toolInput: { file_path: file, edits } }).reason, /placeholder/);
  write(file, '~~~\nrepeat\n~~~\nrepeat');
  assert.equal(hook('PreToolUse', { toolName: 'Edit', toolInput: {
    file_path: file, old_string: 'repeat', new_string: '[TODO]', replace_all: true,
  } }).decision, 'deny');
  assert.equal(hook('PreToolUse', { toolName: 'edit_file', toolInput: {
    Path: file, Target: 'repeat', Replacement: '[TODO]',
  } }).decision, 'deny');
  for (const [source, Target, Replacement] of [
    ['    repeat\n\n1. Notes\n\n    repeat', '    repeat', '    [TODO]'],
    ['- item\n\n  > note\n  > old', '  > old', '  > updated\n\n    [TODO]'],
  ]) {
    write(file, source);
    assert.match(hook('PreToolUse', { toolName: 'edit_file', toolInput: { Path: file, Target, Replacement } }).reason, /placeholder/);
  }
  write(file, '~~~\nrepeat\n~~~\n```\nrepeat\n```');
  for (const toolName of ['Edit', 'edit_file']) {
    for (const new_string of ['[TODO]', '```\n[TODO]\n```']) {
      assert.match(hook('PreToolUse', { toolName, toolInput: {
        file_path: file, old_string: 'repeat', new_string, replace_all: toolName === 'Edit',
      } }).reason, /placeholder/);
    }
  }
  write(file, '> ~~~md\n> code\nvisible');
  assert.match(hook('PreToolUse', { toolName: 'Edit', toolInput: {
    file_path: file, old_string: 'visible', new_string: '[TODO]',
  } }).reason, /placeholder/);
  write(file, '> > ~~~md\n> > sample\n> > ~~~');
  assert.deepEqual(hook('PreToolUse', { toolName: 'Edit', toolInput: {
    file_path: file, old_string: 'sample', new_string: '> [TODO]',
  } }), {});
});

test('a literal quote in a list fence leaves subsequent placeholders visible', () => {
  const text = '- Example\n  ~~~md\n  > quote\n  ~~~\n\n[TODO] [link](missing.md)\n\n~~~md\nfoo\n~~~';
  assert(checkDeliveryText(text).errors.some(issue => issue.rule === 'placeholder'));
});

test('multiline edits and patch additions inspect prose that exits a list or quote fence', ({ cwd, run, hook }) => {
  const file = path.join(cwd, 'README.md');
  const pre = (host, tool_name, tool_input) => run(gate, ['--host=' + host], {
    cwd, hook_event_name: 'PreToolUse', tool_name, tool_input,
  });
  for (const [opener, indent, tail, deny, fence = '~~~md'] of [
    ['1. Notes\n    ', '    ', '    ~~~\n\n    Summary [TODO]', true, '~~~'],
    ['1. Notes\n    ', '    ', '    ~~~\n\nParagraph\n\n    code [TODO]', false, '~~~'],
    ['- ', '  ', '  [TODO]\n  ~~~', false],
    ['- ', '  ', '- [TODO]', true],
    ['- ', '  ', '\n[TODO]', true],
    ['> > ', '> > ', '> > [TODO]\n> > ~~~', false],
    ['> > ', '> > ', '> [TODO]', true],
  ]) {
    const edit = { old_string: 'code\n' + indent + '~~~', new_string: 'ok\n' + tail };
    write(file, opener + fence + '\n' + indent + edit.old_string);
    const command = ['*** Begin Patch', '*** Update File: README.md', '@@',
      '-' + indent + 'code', '-' + indent + '~~~', '+' + indent + 'ok',
      ...tail.split('\n').map(line => '+' + line), '*** End Patch'].join('\n');
    for (const result of [
      pre('claude', 'Edit', { file_path: file, ...edit }),
      pre('claude', 'MultiEdit', { file_path: file, edits: [edit] }),
      pre('codex', 'apply_patch', { command }),
    ]) {
      if (!deny) assert.deepEqual(result, {});
      else {
        assert.equal(result.hookSpecificOutput?.permissionDecision, 'deny');
        assert.match(result.hookSpecificOutput.permissionDecisionReason, /placeholder/);
      }
    }
    const native = hook('PreToolUse', { toolName: 'edit_file', toolInput: {
      Path: file, Target: edit.old_string, Replacement: edit.new_string,
    } });
    if (!deny) assert.deepEqual(native, {});
    else {
      assert.equal(native.decision, 'deny');
      assert.match(native.reason, /placeholder/);
    }
  }
});

test('Stop consumes each handoff warning once and only clears normally completed turns', ({ cwd, hook, pre, state }) => {
  const file = 'docs/handoff/notes.md';
  const stop = fields => hook('Stop', { last_assistant_message: 'ok', ...fields });
  const save = text => {
    write(path.join(cwd, file), text);
    write(path.join(cwd, 'docs/handoff/SHA256SUMS'), sha(text) + '  notes.md\n');
    hook('PostToolUse', { toolName: 'write_file', toolInput: { TargetFile: file } });
  };
  assert.equal(pre(file, '全绿').decision, 'deny');
  assert.deepEqual(pre(file, '全绿'), {});
  save('全绿');
  assert.deepEqual(stop(), {});
  assert(!read(state).handoffTouched);
  save('门禁');
  assert.equal(stop().decision, 'continue');
  assert.deepEqual(stop({ continuationActive: true }), {});
  assert(!read(state).handoffTouched);
  assert.deepEqual(pre(file, '门禁'), {});
  save('[TODO]');
  for (const terminationReason of ['CANCELLED', 'ERROR']) {
    assert.deepEqual(stop({ terminationReason }), {});
    assert(read(state).handoffTouched);
  }
  assert.equal(stop().decision, 'continue');
});

test('Stop releases the lock for checks and preserves a handoff written during the scan', ({ home, native, cwd, state }) => {
  const { handleDelivery } = require('../hooks/delivery-gate');
  const env = { HOME: home, USERPROFILE: home };
  const send = fields => handleDelivery({ ...native, ...fields }, env, ['--host=antigravity']);
  const post = () => send({ hookEventName: 'PostToolUse', toolName: 'write_file', toolInput: { Path: 'docs/handoff/a.md' } });
  const dir = path.join(cwd, 'docs/handoff');
  write(path.join(dir, 'a.md'), 'ok');
  write(path.join(dir, 'SHA256SUMS'), sha('ok') + '  a.md\n');
  post();
  const list = fs.readdirSync;
  let locked, scans = 0;
  try {
    fs.readdirSync = (folder, ...args) => {
      if (folder === dir && ++scans === 1) {
        locked = fs.existsSync(state + '.lock');
        if (!locked) {
          write(path.join(dir, 'a.md'), 'changed');
          post();
        }
      }
      return list(folder, ...args);
    };
    assert.match(send({ hookEventName: 'Stop', last_assistant_message: 'ok' }).reason, /checksum/);
  } finally { fs.readdirSync = list; }
  assert.equal(locked, false);
  assert.equal(scans, 2);
  assert(read(state).handoffTouched);
  write(path.join(dir, 'a.md'), 'ok');
  assert.deepEqual(send({ hookEventName: 'Stop', last_assistant_message: 'ok' }), {});
  assert(!read(state).handoffTouched);
});

test('a delayed post from A during the unlocked B scan leaves both turns pending for retry', ({ hook, native, home, cwd, state }) => {
  const checks = require('../skills/dw-tooling/scripts/check-delivery');
  const { handleDelivery } = require('../hooks/delivery-gate');
  const file = 'docs/handoff/a.md';
  const post = turn_id => hook('PostToolUse', { turn_id, toolName: 'write_file', toolInput: { Path: file } });
  const stop = turn_id => hook('Stop', { turn_id, last_assistant_message: 'ok' });
  write(path.join(cwd, file), 'draft');
  write(path.join(cwd, 'docs/handoff/SHA256SUMS'), sha('ok') + '  a.md\n');
  post('b');
  const scan = checks.checkHandoffDir;
  let scans = 0, locked;
  try {
    checks.checkHandoffDir = dir => {
      if (++scans === 1) {
        locked = fs.existsSync(state + '.lock');
        post('a');
      }
      return scan(dir);
    };
    assert.match(handleDelivery({ ...native, hookEventName: 'Stop', turn_id: 'b', last_assistant_message: 'ok' },
      { HOME: home, USERPROFILE: home }, ['--host=antigravity']).reason, /checksum/);
  } finally { checks.checkHandoffDir = scan; }
  assert.equal(locked, false);
  assert.equal(scans, 2);
  assert.deepEqual(read(state).handoffTouchedTurns, { a: true, b: true });
  write(path.join(cwd, file), 'ok');
  assert.deepEqual(stop('b'), {});
  assert.deepEqual(read(state).handoffTouchedTurns, { a: true });
  assert.deepEqual(stop('a'), {});
  assert.deepEqual(read(state).handoffTouchedTurns, {});
});

test('invalid state resets and stale lock recovery keeps delivery checks active', ({ pre, state }) => {
  pre('README.md', 'ok');
  const malformed = JSON.stringify({ ...read(state), warnedKeys: [] });
  for (const invalid of ['{', 'null', malformed]) {
    write(state, invalid);
    assert.equal(pre('README.md', '[TODO]').decision, 'deny');
    assert.deepEqual(read(state).warnedKeys, {});
  }
  for (const handoffTouchedTurns of [null, [], { a: false }]) {
    write(state, JSON.stringify({ ...read(state), handoffTouchedTurns }));
    assert.equal(pre('README.md', '[TODO]').decision, 'deny');
    assert.deepEqual(read(state).handoffTouchedTurns, {});
  }
  fs.mkdirSync(state + '.lock');
  write(path.join(state + '.lock', 'next'), 'interrupted');
  fs.utimesSync(state + '.lock', 1, 1);
  assert.equal(pre('README.md', '[TODO]').decision, 'deny');
  assert(!fs.existsSync(state + '.lock'));
  write(state + '.lock', 'busy');
  assert.match(pre('README.md', '[TODO]').reason, /placeholder/);
});

test('failed state replacement preserves errors without repeating warnings or Stop indefinitely', ({ native, home, state }) => {
  const { handleDelivery } = require('../hooks/delivery-gate');
  const send = fields => handleDelivery({ ...native, ...fields }, { HOME: home, USERPROFILE: home }, ['--host=antigravity']);
  const pre = Content => send({ hookEventName: 'PreToolUse', toolName: 'write_file', toolInput: { Path: 'README.md', Content } });
  const stop = executionNum => send({ hookEventName: 'Stop', last_assistant_message: '[TODO]', executionNum });
  const rename = fs.renameSync;
  try {
    fs.renameSync = (from, to) => {
      if (to === state) throw new Error('state unavailable');
      return rename(from, to);
    };
    assert.match(pre('[TODO]').reason, /placeholder/);
    assert.deepEqual(pre('全绿'), {});
    assert.equal(stop(0).decision, 'continue');
    assert.deepEqual(stop(1), {});
  } finally { fs.renameSync = rename; }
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
  write(transcriptPath, entry('[TODO]'));
  for (const text of ['', 'malformed', entry('ok', [{}])]) {
    write(full, text);
    assert.equal(stop().decision, 'continue');
  }
  for (const boundary of [entry(), entry(''), entry('  '), JSON.stringify({ type: 'USER_INPUT' })]) {
    write(full, entry('[TODO]') + boundary);
    assert.deepEqual(stop(), {});
  }
  write(full, entry('[TODO]') + 'malformed\n');
  write(transcriptPath, entry('ok'));
  assert.equal(stop().decision, 'continue');
  write(full, entry('[TODO]') + JSON.stringify({ type: 'USER_INPUT' }));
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
  assert(!read(state).handoffTouched);
});

test('state refuses configuration directories and linked scratch or temporary roots', ({ home, run, native, artifact }) => {
  const other = path.join(home, 'other');
  const config = path.join(home, '.gemini/config');
  fs.mkdirSync(config);
  fs.mkdirSync(other);
  link(other, path.join(artifact, 'scratch'));
  link(other, path.join(home, stateDir));
  for (const data of [native, { ...native, artifactDirectoryPath: config }, { session_id: 'linked' }]) {
    assert.deepEqual(run(gate, ['--event=PostToolUse'], { ...data, tool_name: 'Read', tool_input: { file_path: '/dw-writing/SKILL.md' } }), {});
  }
  assert.deepEqual(fs.readdirSync(other), []);
  assert.deepEqual(fs.readdirSync(config), []);
});

test('companion install reports CC Switch ownership without touching the loose skill', ({ home, run }) => {
  const config = path.join(home, '.gemini/config');
  const loose = path.join(config, 'skills/dw-writing/SKILL.md');
  write(loose, 'local edits\r\n');
  const original = fs.statSync(loose, { bigint: true });
  fs.mkdirSync(path.join(home, '.cc-switch/skills/dw-writing'), { recursive: true });
  const plan = run(installer, ['--json', '--skills-mode', 'companion', '--execute']);
  assert.equal(plan.ccSwitchDetected, true);
  assert.deepEqual(plan.ccSwitchManagedSkills, ['dw-writing']);
  assert(!Object.hasOwn(plan, 'allowCcSwitchDrift'));
  assert(!Object.hasOwn(plan, 'overriddenCcSwitchSkills'));
  assert(fs.existsSync(path.join(plan.target, 'hooks/session-start.js')));
  assert.equal(fs.readFileSync(loose, 'utf8'), 'local edits\r\n');
  assert.equal(fs.statSync(loose, { bigint: true }).ino, original.ino);
  assert(!fs.existsSync(path.join(config, 'skills-archive')));
});

const skillOperations = [
  ['companion', '--sync-companion-skills'],
  ['bundled', '--dedupe-loose-skills'],
];

test('CC Switch entries block sync and dedupe before preview or installation changes any files', ({ home }) => {
  const install = require('../skills/dw-tooling/scripts/install-antigravity-plugin');
  for (const kind of ['directory', 'file', 'link', 'dangling']) {
    const profile = path.join(home, kind);
    const env = { HOME: profile, USERPROFILE: profile };
    const entry = path.join(profile, '.cc-switch/skills/dw-writing');
    const config = path.join(profile, '.gemini/config');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    if (kind === 'directory') fs.mkdirSync(entry);
    else if (kind === 'file') write(entry, 'managed');
    else {
      const source = path.join(profile, 'source');
      fs.mkdirSync(source);
      link(source, entry);
      if (kind === 'dangling') fs.rmdirSync(source);
    }
    write(path.join(config, 'plugins/development-workflow/plugin.json'), '{"name":"development-workflow"}');
    write(path.join(config, 'skills/dw-writing/SKILL.md'), 'local edits');
    const before = install.snapshot(config);
    for (const [mode, flag] of skillOperations) {
      for (const action of ['--dry-run', '--execute']) {
        const options = install.parse(['--skills-mode', mode, flag, action], env);
        assert.throws(() => install.run(options, env), {
          message: 'Refusing ' + flag + ' because cc-switch manages: dw-writing. '
            + 'Run --skills-mode companion without --sync-companion-skills to update hooks/rules only '
            + 'and update skills in CC Switch, or pass --allow-cc-switch-drift to override.',
        }, kind + ' ' + flag + ' ' + action);
        assert.deepEqual(install.snapshot(config), before);
        assert(!fs.existsSync(path.join(config, 'skills-archive')));
      }
    }
  }
});

for (const [mode, flag] of skillOperations) {
  test('CC Switch registration during preview prevents the first write for ' + flag, ({ home }) => {
    const install = require('../skills/dw-tooling/scripts/install-antigravity-plugin');
    const env = { HOME: home, USERPROFILE: home };
    const options = install.parse(['--skills-mode', mode, flag, '--execute'], env);
    const config = path.join(home, '.gemini/config');
    const file = path.join(config, 'skills/dw-writing/SKILL.md');
    const marker = path.join(home, '.cc-switch/skills/dw-writing');
    write(file, 'local edits');
    const before = install.snapshot(config);
    const readFile = fs.readFileSync, mkdir = fs.mkdirSync;
    const created = [];
    try {
      fs.readFileSync = (name, ...args) => {
        const data = readFile(name, ...args);
        if (name === file) mkdir(marker, { recursive: true });
        return data;
      };
      fs.mkdirSync = (dir, ...args) => {
        created.push(dir);
        return mkdir(dir, ...args);
      };
      assert.throws(() => install.run(options, env), error =>
        error.message.startsWith('Refusing ' + flag + ' because cc-switch manages: dw-writing.'));
    } finally {
      fs.readFileSync = readFile;
      fs.mkdirSync = mkdir;
    }
    assert(fs.existsSync(marker));
    assert.deepEqual(created, []);
    assert.deepEqual(install.snapshot(config), before);
  });

  test('CC Switch override metadata is absent for a no-op ' + flag, ({ home, run }) => {
    const loose = path.join(home, '.gemini/config/skills');
    if (mode === 'companion') fs.cpSync(path.join(plugin, 'skills'), loose, { recursive: true });
    write(path.join(home, '.cc-switch/skills/dw-writing'), 'managed');
    const plan = run(installer, ['--json', '--skills-mode', mode, flag, '--allow-cc-switch-drift', '--execute']);
    assert.deepEqual(plan.ccSwitchManagedSkills, ['dw-writing']);
    assert.deepEqual(mode === 'companion' ? plan.syncedLooseSkills : plan.dedupe, []);
    assert(!Object.hasOwn(plan, 'allowCcSwitchDrift'));
    assert(!Object.hasOwn(plan, 'overriddenCcSwitchSkills'));
  });
}

const registrationTimings = ['after an earlier swap', 'between the two renames'];
if (process.platform === 'win32') registrationTimings.push('during a rename retry');
for (const timing of registrationTimings) {
  test('CC Switch registration ' + timing + ' rolls back companion skills and target', ({ home }) => {
    const install = require('../skills/dw-tooling/scripts/install-antigravity-plugin');
    const env = { HOME: home, USERPROFILE: home };
    const options = install.parse(['--skills-mode', 'companion', '--sync-companion-skills', '--execute'], env);
    const loose = path.join(home, '.gemini/config/skills');
    const first = path.join(loose, 'dw-optimization');
    const second = path.join(loose, 'dw-writing');
    const marker = path.join(home, '.cc-switch/skills/dw-writing');
    fs.cpSync(path.join(plugin, 'skills'), loose, { recursive: true });
    write(path.join(first, 'SKILL.md'), 'first original\r\n');
    write(path.join(second, 'SKILL.md'), 'second original\n');
    write(path.join(options.target, 'plugin.json'), '{"name":"development-workflow","version":"old"}');
    const before = install.snapshot(loose), targetBefore = install.snapshot(options.target);
    const rename = fs.renameSync;
    const published = [];
    let movedSecond = false;
    try {
      fs.renameSync = (from, to) => {
        if (from === second && timing === 'during a rename retry' && !fs.existsSync(marker)) {
          write(marker, 'managed');
          throw Object.assign(new Error('transient lock'), { code: 'EBUSY' });
        }
        rename(from, to);
        if (path.basename(path.dirname(from)) === 'next' && path.dirname(to) === loose) {
          published.push(to);
          if (to === first && timing === 'after an earlier swap') write(marker, 'managed');
        }
        if (from === second) {
          movedSecond = true;
          if (timing === 'between the two renames') write(marker, 'managed');
        }
      };
      assert.throws(() => install.run(options, env), error => {
        assert.match(error.message, /Refusing --sync-companion-skills because cc-switch manages: dw-writing/);
        assert.equal(error.details.rollbackComplete, true);
        assert.equal(error.details.installed, false);
        assert.deepEqual(error.details.rollbackErrors, []);
        return true;
      });
    } finally { fs.renameSync = rename; }
    assert.deepEqual(published, [first]);
    assert.equal(movedSecond, timing === 'between the two renames');
    assert.deepEqual(install.snapshot(loose), before);
    assert.deepEqual(install.snapshot(options.target), targetBefore);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'managed');
  });
}

test('CC Switch registration during final archive verification prevents loose deletion', ({ home }) => {
  const install = require('../skills/dw-tooling/scripts/install-antigravity-plugin');
  const env = { HOME: home, USERPROFILE: home };
  const options = install.parse(['--dedupe-loose-skills', '--execute'], env);
  const config = path.join(home, '.gemini/config');
  const archive = path.join(config, 'skills-archive');
  const file = path.join(config, 'skills/dw-writing/SKILL.md');
  const marker = path.join(home, '.cc-switch/skills/dw-writing');
  const earlier = path.join(config, 'skills/dw-optimization');
  write(path.join(earlier, 'SKILL.md'), 'dedupe before registration');
  write(file, 'keep these bytes\r\n');
  const readFile = fs.readFileSync;
  try {
    fs.readFileSync = (name, ...args) => {
      const data = readFile(name, ...args);
      if (typeof name === 'string' && name.startsWith(archive + path.sep)
        && name.endsWith(path.join('dw-writing', 'SKILL.md')) && !name.includes('.archive-tmp-')) {
        write(marker, 'managed');
      }
      return data;
    };
    assert.throws(() => install.run(options, env), error => {
      assert.equal(error.message, 'Loose skill dedupe partially failed');
      assert.equal(error.details.dedupeComplete, false);
      assert.equal(error.details.failedSkills.length, 1);
      assert.equal(error.details.failedSkills[0].id, 'dw-writing');
      assert.match(error.details.failedSkills[0].error, /Refusing --dedupe-loose-skills because cc-switch manages: dw-writing/);
      return true;
    });
  } finally { fs.readFileSync = readFile; }
  assert(fs.existsSync(marker));
  assert(!fs.existsSync(earlier));
  assert.equal(fs.readFileSync(file, 'utf8'), 'keep these bytes\r\n');
  assert(fs.existsSync(path.join(options.target, 'plugin.json')));
});

test('non-boolean CC Switch overrides are rejected before disk access', ({ home }) => {
  const install = require('../skills/dw-tooling/scripts/install-antigravity-plugin');
  const env = { HOME: home, USERPROFILE: home };
  const options = install.parse(['--skills-mode', 'companion', '--sync-companion-skills', '--execute'], env);
  const before = install.snapshot(home);
  const lstat = fs.lstatSync;
  try {
    fs.lstatSync = () => { throw new Error('unexpected filesystem access'); };
    for (const allowCcSwitchDrift of ['false', '0', [], 1, null]) {
      assert.throws(() => install.run({ ...options, allowCcSwitchDrift }, env), /Invalid allowCcSwitchDrift/i);
    }
  } finally { fs.lstatSync = lstat; }
  assert.deepEqual(install.snapshot(home), before);
});

for (const [mode, flag] of skillOperations) {
  test('explicit CC Switch override archives the outgoing skill for ' + flag, ({ home, run }) => {
    const loose = path.join(home, '.gemini/config/skills/dw-writing');
    const entry = path.join(home, '.cc-switch/skills/dw-writing/SKILL.md');
    write(entry, 'managed');
    write(path.join(home, '.cc-switch/skills/dw-tooling'), 'managed');
    if (mode === 'companion') {
      fs.cpSync(path.join(plugin, 'skills/dw-tooling'), path.join(home, '.gemini/config/skills/dw-tooling'), { recursive: true });
    }
    const original = 'edited ' + mode + '\r\n';
    write(path.join(loose, 'SKILL.md'), original);
    const plan = run(installer, ['--json', '--skills-mode', mode, flag, '--allow-cc-switch-drift', '--execute']);
    assert.deepEqual(plan.ccSwitchManagedSkills, ['dw-writing', 'dw-tooling']);
    assert.equal(plan.allowCcSwitchDrift, true);
    assert.deepEqual(plan.overriddenCcSwitchSkills, ['dw-writing']);
    assert.equal(fs.readFileSync(path.join(plan.archive, 'dw-writing/SKILL.md'), 'utf8'), original);
    const record = read(path.join(plan.archive, 'manifest.json')).skills.find(item => item.name === 'dw-writing');
    assert.equal(record.files.find(file => file.path === 'SKILL.md').sha256, sha(original));
    assert.equal(fs.readFileSync(entry, 'utf8'), 'managed');
    if (mode === 'companion') {
      assert.deepEqual(fs.readFileSync(path.join(loose, 'SKILL.md')), fs.readFileSync(path.join(plugin, 'skills/dw-writing/SKILL.md')));
    } else {
      assert(!fs.existsSync(loose));
    }
  });
}

test('Antigravity drift guidance separates CC Switch and standalone skills', ({ home }) => {
  const { buildSessionContext } = require('../hooks/session-start');
  const loose = path.join(home, '.gemini/config/skills');
  const drift = () => buildSessionContext({ host: 'antigravity', home, pluginRoot: plugin })
    .context.split('\n').find(line => line.startsWith('Companion skills drift'));
  const suffix = ' --source-root <bundled-plugin-root> --target ' + (/[$`"%!]/.test(plugin) ? '.' : '"' + plugin + '"');
  const sync = ' — run node ' + installer + ' --skills-mode companion --sync-companion-skills --execute' + suffix;
  const managed = 'Companion skills drift (cc-switch managed): dw-writing — update skills in CC Switch after git push; '
    + 'refresh hooks/rules only with node ' + installer + ' --skills-mode companion --execute' + suffix;
  write(path.join(loose, 'dw-writing/SKILL.md'), 'custom');
  assert.equal(drift(), 'Companion skills drift: dw-writing' + sync);
  const entry = path.join(home, '.cc-switch/skills/dw-writing');
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  link(loose, entry);
  assert.equal(drift(), managed);
  write(path.join(loose, 'dw-tooling/SKILL.md'), 'custom');
  const mixed = drift();
  assert(mixed.startsWith(managed + '; standalone drift: dw-tooling'));
  assert(mixed.includes('update standalone skills manually'));
  assert(!mixed.includes('--sync-companion-skills'));
});

test('current or unreadable CC Switch ownership suppresses sync for standalone drift', ({ home }) => {
  const { buildSessionContext } = require('../hooks/session-start');
  const loose = path.join(home, '.gemini/config/skills');
  const marker = path.join(home, '.cc-switch/skills/dw-writing');
  write(path.join(loose, 'dw-writing/SKILL.md'), fs.readFileSync(path.join(plugin, 'skills/dw-writing/SKILL.md')));
  write(path.join(loose, 'dw-tooling/SKILL.md'), 'custom');
  const check = context => {
    const line = context.split('\n').find(item => item.startsWith('Companion skills drift'));
    assert.match(line, /standalone in cc-switch workspace\): dw-tooling — update standalone skills manually/);
    assert(line.includes('--skills-mode companion --execute --source-root <bundled-plugin-root>'));
    assert(!line.includes('dw-writing'));
    assert(!line.includes('--sync-companion-skills'));
  };
  const context = () => buildSessionContext({ host: 'antigravity', home, pluginRoot: plugin }).context;
  const lstat = fs.lstatSync;
  try {
    fs.lstatSync = (file, ...args) => {
      if (file === marker) throw Object.assign(new Error('access denied'), { code: 'EACCES' });
      return lstat(file, ...args);
    };
    check(context());
  } finally { fs.lstatSync = lstat; }
  write(marker, 'managed');
  check(context());
});

test('CC Switch ownership covers canonical and manifest-only IDs with a partial hash list', ({ home, run, native }) => {
  const { buildSessionContext } = require('../hooks/session-start');
  const pluginRoot = path.join(home, 'companion');
  const skills = { 'dw-tooling': sha('original'), 'extra-skill': sha('current') };
  write(path.join(pluginRoot, 'hooks/skill-hashes.json'), JSON.stringify({ skills }));
  write(path.join(home, '.gemini/config/skills/extra-skill/SKILL.md'), 'current');
  for (const id of ['dw-writing', 'extra-skill']) {
    const marker = path.join(home, '.cc-switch/skills', id);
    write(marker, 'managed');
    const { context } = buildSessionContext({ host: 'antigravity', home, pluginRoot });
    const line = context.split('\n').find(item => item.startsWith('Companion skills drift'));
    assert.match(line, /standalone in cc-switch workspace\): dw-tooling /);
    assert(!line.includes(id));
    assert(!line.includes('--sync-companion-skills'));
    if (id === 'dw-writing') {
      const lazy = run('hooks/skill-router.js', ['--host=antigravity'], { ...native, invocationNum: 0 }, 0, pluginRoot);
      assert(lazy.injectSteps[0].systemMessage.systemMessage.includes(line));
    }
    fs.unlinkSync(marker);
  }
});

test('a non-directory skills root does not reserve any IDs or record a needless override', ({ home, run }) => {
  write(path.join(home, '.cc-switch/skills'), 'file');
  const plan = run(installer, ['--json', '--skills-mode', 'companion', '--sync-companion-skills', '--allow-cc-switch-drift']);
  assert.equal(plan.ccSwitchDetected, false);
  assert.deepEqual(plan.ccSwitchManagedSkills, []);
  assert(!Object.hasOwn(plan, 'allowCcSwitchDrift'));
  assert(!Object.hasOwn(plan, 'overriddenCcSwitchSkills'));
});

test('inaccessible CC Switch skill entries are treated as managed', ({ home }) => {
  const install = require('../skills/dw-tooling/scripts/install-antigravity-plugin');
  const { buildSessionContext } = require('../hooks/session-start');
  const env = { HOME: home, USERPROFILE: home };
  const entry = path.join(home, '.cc-switch/skills/dw-writing');
  write(path.join(home, '.gemini/config/skills/dw-writing/SKILL.md'), 'custom');
  const lstat = fs.lstatSync;
  try {
    fs.lstatSync = (file, ...args) => {
      if (file === entry) throw Object.assign(new Error('access denied'), { code: 'EACCES' });
      return lstat(file, ...args);
    };
    const options = install.parse(['--skills-mode', 'companion', '--sync-companion-skills'], env);
    assert.throws(() => install.run(options, env), /Refusing --sync-companion-skills because cc-switch manages: dw-writing/);
    const { context } = buildSessionContext({ host: 'antigravity', home, pluginRoot: plugin });
    assert(context.includes('Companion skills drift (cc-switch managed): dw-writing'));
    assert(!context.includes('--sync-companion-skills'));
  } finally { fs.lstatSync = lstat; }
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
  assert.match(session(), /Companion skills drift: dw-writing — run node skills\/dw-tooling\/scripts\/install-antigravity-plugin\.js --skills-mode companion --sync-companion-skills --execute/);
  const bundledRepair = session();
  assert(bundledRepair.includes('--source-root'));
  assert(bundledRepair.includes('--target "' + plugin + '"'));
  write(path.join(loose, 'unrelated/keep'), 'keep');
  const preview = run(installer, [...args, flag]);
  assert(preview.driftedLooseSkills.includes('dw-writing'));
  assert.equal(preview.missingLooseSkills.length, 15);
  assert(!fs.existsSync(target));
  assert(!fs.existsSync(path.join(config, 'skills-archive')));
  const original = fs.statSync(custom, { bigint: true });
  const result = run(installer, [...args, flag, '--execute']);
  const replaced = path.join(result.archive, 'replaced', 'dw-writing/SKILL.md');
  assert.equal(fs.readFileSync(replaced, 'utf8'), 'custom');
  assert.equal(fs.statSync(replaced, { bigint: true }).ino, original.ino);
  assert.deepEqual(result.driftedLooseSkills, []);
  assert.deepEqual(result.missingLooseSkills, []);
  assert(!fs.existsSync(path.join(target, 'skills')));
  const local = path.join(target, 'lib/dw-tooling/scripts/install-antigravity-plugin.js');
  assert.deepEqual(run(local, [...args, flag, '--source-root', plugin]).driftedLooseSkills, []);
  for (const cwd of [plugin, target]) {
    const script = read(path.join(cwd, 'package.json')).scripts['check:delivery'];
    const [, expression] = /^node -e "([^"]+)" --$/.exec(script);
    const cli = spawnSync(process.execPath, ['-e', expression, '--', '--json', '--stdin', '--strict-warn'],
      { cwd, encoding: 'utf8', input: '全绿', windowsHide: true });
    assert.equal(cli.status, 1, cli.stderr);
    assert.equal(JSON.parse(cli.stdout).warnings[0].rule, 'informal-全绿');
  }
  const { buildSessionContext } = require('../hooks/session-start');
  const context = host => buildSessionContext({ host, home, pluginRoot: target }).context;
  const manifest = path.join(target, 'hooks/skill-hashes.json');
  const hashes = read(manifest);
  hashes.skills['dw-writing'] = hashes.skills['dw-writing'].toUpperCase();
  write(manifest, JSON.stringify(hashes));
  assert(!context('antigravity').includes('Companion skills drift'));
  fs.unlinkSync(custom);
  assert.match(context('antigravity'), /drift: dw-writing .*lib\/dw-tooling\/scripts\/install-antigravity-plugin\.js --skills-mode companion --sync-companion-skills --execute/);
  const customTarget = path.join(home, 'custom plugin');
  fs.cpSync(target, customTarget, { recursive: true });
  const repair = buildSessionContext({ host: 'antigravity', home, pluginRoot: customTarget }).context;
  assert(repair.includes('--target "' + customTarget + '"'));
  for (const host of ['claude', 'codex']) assert(!context(host).includes('Companion skills drift'));
  fs.copyFileSync(path.join(plugin, 'skills/dw-writing/SKILL.md'), custom);
  assert.equal(fs.readFileSync(path.join(loose, 'unrelated/keep'), 'utf8'), 'keep');
  assert.equal(fs.readFileSync(path.join(result.archive, 'dw-writing/SKILL.md'), 'utf8'), 'custom');
  assert.equal(read(path.join(result.archive, 'manifest.json')).skills[0].files[0].sha256, sha('custom'));
  for (const id of SKILL_IDS) assert.deepEqual(fs.readFileSync(path.join(loose, id, 'SKILL.md')), fs.readFileSync(path.join(plugin, 'skills', id, 'SKILL.md')));
  assert.equal(hook('PreToolUse', { toolName: 'write_file', toolInput: { TargetFile: 'README.md', Content: '[TODO]' } }, target).decision, 'deny');
  write(custom, fs.readFileSync(custom, 'utf8').replace(/\r?\n/g, '\r\n'));
  assert(!session().includes('Companion skills drift'));
  assert.deepEqual(run(installer, args).driftedLooseSkills, []);
  write(custom, fs.readFileSync(custom, 'utf8').replace(/\r\n/g, '\n'));
  for (const name of ['dw-collaboration/scripts/process-supervisor/DwProcessSupervisor.cs',
    'dw-collaboration/scripts/process-supervisor/.npmignore', 'dw-planning/scripts/.gitattributes']) {
    const file = path.join(loose, name);
    if (name.endsWith('.npmignore') && !fs.existsSync(file)) continue; // Omitted from npm archives.
    const text = fs.readFileSync(file, 'utf8');
    write(file, text.replace(/\r?\n/g, text.includes('\r\n') ? '\n' : '\r\n'));
  }
  assert.deepEqual(run(installer, args).driftedLooseSkills, []);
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

test('companion sync quarantines a late EOL edit of the outgoing skill', ({ home }) => {
  const install = require('../skills/dw-tooling/scripts/install-antigravity-plugin');
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  const dir = path.join(home, '.gemini/config/skills/dw-writing');
  write(path.join(dir, 'SKILL.md'), 'original\n');
  const options = install.parse(['--skills-mode', 'companion', '--sync-companion-skills', '--execute'], env);
  const rename = fs.renameSync;
  try {
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (from === dir) write(path.join(to, 'SKILL.md'), 'original\r\n');
    };
    const plan = install.run(options, env);
    const saved = path.join(plan.archive + '-quarantine', 'dw-writing-original');
    assert.equal(plan.rollbackComplete, false);
    assert(plan.quarantined.includes(saved));
    assert(plan.rollbackErrors.some(message => message.includes(saved)));
    assert.equal(fs.readFileSync(path.join(saved, 'SKILL.md'), 'utf8'), 'original\r\n');
    assert.equal(fs.readFileSync(path.join(plan.archive, 'dw-writing/SKILL.md'), 'utf8'), 'original\n');
  } finally { fs.renameSync = rename; }
});

test('installer cleans only owned ancestors and partially written workspace manifests', ({ home, cwd }) => {
  const install = require('../skills/dw-tooling/scripts/install-antigravity-plugin');
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  const parent = path.join(home, 'nested');
  const options = install.parse(['--target', path.join(parent, 'plugins/dw'), '--workspace', cwd, '--execute'], env);
  const mkdir = fs.mkdirSync, writeFile = fs.writeFileSync;
  try {
    fs.mkdirSync = (dir, ...args) => {
      if (dir === path.dirname(options.target)) throw new Error('mkdir interrupted');
      return mkdir(dir, ...args);
    };
    assert.throws(() => install.run(options, env), /mkdir interrupted/);
    assert(!fs.existsSync(parent));
    fs.mkdirSync = mkdir;
    fs.writeFileSync = (file, ...args) => {
      if (typeof file !== 'number') return writeFile(file, ...args);
      writeFile(file, 'partial');
      throw new Error('write interrupted');
    };
    assert.throws(() => install.run(options, env), /write interrupted/);
    assert(!fs.existsSync(path.join(cwd, '.agents')));
    assert(!fs.existsSync(parent));
  } finally { fs.mkdirSync = mkdir; fs.writeFileSync = writeFile; }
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

test('fresh rollback preserves the installed replacement directory after staging cleanup', ({ home, cwd }) => {
  const install = require('../skills/dw-tooling/scripts/install-antigravity-plugin');
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  const options = install.parse(['--skills-mode', 'companion', '--sync-companion-skills',
    '--workspace', cwd, '--execute'], env);
  const config = path.join(home, '.gemini/config');
  const live = path.join(config, 'skills/dw-writing');
  const manifest = path.join(cwd, '.agents/plugins.json');
  const rename = fs.renameSync;
  let inode, saved;
  try {
    fs.renameSync = (from, to) => {
      if (to !== manifest) return rename(from, to);
      inode = fs.statSync(live, { bigint: true }).ino;
      const runId = from.slice(manifest.length + 1);
      saved = path.join(config, 'skills-archive', runId + '-rolled-back', 'dw-writing');
      throw new Error('manifest failure');
    };
    assert.throws(() => install.run(options, env), error =>
      error.message === 'manifest failure' && error.details.rollbackComplete && error.details.archive === null
      && error.details.rolledBack === path.dirname(saved));
  } finally { fs.renameSync = rename; }
  assert(!fs.existsSync(live));
  assert.equal(fs.statSync(saved, { bigint: true }).ino, inode);
  assert.deepEqual(fs.readFileSync(path.join(saved, 'SKILL.md')),
    fs.readFileSync(path.join(plugin, 'skills/dw-writing/SKILL.md')));
  assert(!fs.readdirSync(config).some(name => name.startsWith('.dw-sync-')));
});

for (const both of [false, true]) test('rollback restores the archive and quarantines ' +
  (both ? 'both edited directories' : 'the edited replacement'), ({ home, cwd }) => {
  const install = require('../skills/dw-tooling/scripts/install-antigravity-plugin');
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  const config = path.join(home, '.gemini/config');
  const custom = path.join(config, 'skills/dw-writing/SKILL.md');
  write(custom, 'original');
  const options = install.parse(['--skills-mode', 'companion', '--sync-companion-skills',
    '--workspace', cwd, '--execute'], env);
  const rename = fs.renameSync;
  try {
    fs.renameSync = (from, to) => {
      if (both && from === path.dirname(custom) && path.basename(path.dirname(to)) === 'previous') {
        rename(from, to);
        write(path.join(to, 'SKILL.md'), 'late original');
        return;
      }
      if (to === path.join(cwd, '.agents/plugins.json')) {
        write(custom, 'newer edit');
        throw new Error('manifest failure');
      }
      return rename(from, to);
    };
    assert.throws(() => install.run(options, env), error => {
      assert.equal(error.message, 'manifest failure');
      assert.equal(error.details.rollbackComplete, false);
      const quarantine = error.details.archive + '-quarantine';
      const saved = path.join(quarantine, 'dw-writing-replacement');
      if (both) {
        const outgoing = path.join(quarantine, 'dw-writing-original');
        assert(error.details.quarantined.includes(outgoing));
        assert.equal(fs.readFileSync(path.join(outgoing, 'SKILL.md'), 'utf8'), 'late original');
      }
      assert(error.details.quarantined.includes(saved));
      assert(error.details.rollbackErrors.some(message => message.includes(saved)));
      assert.equal(fs.readFileSync(path.join(saved, 'SKILL.md'), 'utf8'), 'newer edit');
      return true;
    });
  } finally { fs.renameSync = rename; }
  assert.equal(fs.readFileSync(custom, 'utf8'), 'original');
  assert(!fs.existsSync(path.dirname(options.target)));
  assert(!fs.existsSync(path.join(cwd, '.agents')));
});

test('fresh sync avoids an empty archive and reports post-commit cleanup failures', ({ home }) => {
  const install = require('../skills/dw-tooling/scripts/install-antigravity-plugin');
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  const options = install.parse(['--skills-mode', 'companion', '--sync-companion-skills', '--execute'], env);
  const remove = fs.rmSync;
  try {
    fs.rmSync = (dir, ...args) => {
      if (path.basename(dir).startsWith('.dw-sync-')) throw new Error('cleanup failed');
      return remove(dir, ...args);
    };
    const plan = install.run(options, env);
    assert(plan.cleanupErrors.some(message => message.includes('cleanup failed')));
    assert(!fs.existsSync(path.join(home, '.gemini/config/skills-archive')));
    assert(fs.existsSync(path.join(options.target, 'lib/dw-tooling/scripts/install-antigravity-plugin.js')));
  } finally { fs.rmSync = remove; }
});

for (const { name, fn } of tests) {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'dw-d-'));
  try {
    fn(fixture(home));
    console.log('PASS ' + name);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
}
