import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import childProcess, { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { autoCollectFiles, buildStdin, readFiles, resolveProjectFilePath as legacyFile, runCodex } from '../index.js';
import { resolveProjectFilePath, resolveScopedPath, validateWorkspaceCwd } from '../src/path-policy.js';
import { TaskStore } from '../src/task-store.js';
import { AppServerClient } from '../src/app-server-client.js';
import { GptAgentManager } from '../src/agent-manager.js';
import { handleAppServerToolCall } from '../src/app-server-tools.js';

const root = path.resolve(import.meta.dirname, '..');
const readJson = file => JSON.parse(fs.readFileSync(path.resolve(root, file), 'utf8'));
const secret = 'SYNTHETIC_VALUE_0123456789';
const sensitive = 'password=' + secret;
const windows = process.platform === 'win32';

function workspace(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-test-')));
  const links = [];
  t.after(() => {
    for (const link of links.reverse()) {
      if (windows) fs.rmdirSync(link);
      else fs.unlinkSync(link);
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  function dir(name) {
    const target = path.join(tmp, name);
    fs.mkdirSync(target, { recursive: true });
    return target;
  }
  function junction(target, link) {
    fs.symlinkSync(target, link, windows ? 'junction' : 'dir');
    links.push(link);
  }
  return { tmp, cwd: dir('project #1'), dir, junction,
    env: { CODEX_HOME: dir('profile'), GPT_BRIDGE_STATE_DIR: dir('state') } };
}

test('legacy rejects model and session before cwd, then cwd before files or schema', async t => {
  const { cwd } = workspace(t);
  const restricted = path.join(cwd, '.ssh');
  fs.mkdirSync(restricted);
  const args = { cwd: restricted, files: ['missing.txt'], prompt: 'offline', outputSchema: {} };
  const write = t.mock.method(fs.promises, 'writeFile');
  syncBuiltinESMExports();
  t.after(() => {
    write.mock.restore();
    syncBuiltinESMExports();
  });
  assert.match((await runCodex({ ...args, model: 'gpt-6-astra' })).error, /Unsupported model ID/);
  assert.equal((await runCodex({ ...args, sessionId: '-' })).error, 'Invalid sessionId');
  assert.match((await runCodex(args)).error, /protected/);
  assert.match((await runCodex({ ...args, cwd: null })).error, /non-empty directory/);
  assert.equal((await runCodex({ ...args, cwd })).error, 'Files not found: missing.txt');
  assert.equal((await runCodex({ ...args, cwd, files: ['missing.txt', '../escape'] })).error,
    'File path escapes project root: ../escape');
  assert.throws(() => legacyFile(path.join(cwd, 'a'), cwd), /Absolute file paths are not allowed/);
  let calls = 0;
  const resolve = () => { calls++; return restricted; };
  const omitted = { ...args, cwd: undefined };
  assert.match((await runCodex({ ...omitted, sessionId: '-' }, resolve)).error, /Invalid sessionId/);
  assert.match((await runCodex({ ...omitted, model: 'gpt-6-astra' }, resolve)).error, /Unsupported model/);
  assert.match((await runCodex({ ...omitted, sessionId: 'resume', files: ['../escape'] }, resolve)).error, /escapes project root/);
  assert.equal(calls, 0);
  assert.match((await runCodex(omitted, resolve)).error, /protected/);
  assert.equal(calls, 1);
  assert.equal(write.mock.calls.length, 0, 'validation failure must precede schema writes');
});

test('legacy explicit and glob reads share protected and canonical boundaries', async t => {
  const { cwd, dir, junction } = workspace(t);
  const sibling = dir('sibling');
  fs.writeFileSync(path.join(sibling, 'outside.txt'), 'outside');
  junction(sibling, path.join(cwd, 'linked'));
  for (const name of ['.credentials.json', 'auth.json', '..not-parent.txt', 'explicit.txt']) {
    fs.writeFileSync(path.join(cwd, name), name);
  }
  assert.equal(legacyFile('..not-parent.txt', cwd), path.join(cwd, '..not-parent.txt'));
  assert.equal(resolveProjectFilePath(cwd, '..not-parent.txt').normalized, '..not-parent.txt');
  assert.throws(() => legacyFile('linked/outside.txt', cwd), /File path escapes project root:/);
  const reads = await readFiles(['linked/outside.txt', 'auth.json', '.credentials.json', 'absent'], cwd);
  assert.deepEqual(reads.contents, [null, null, null, null]);
  assert.deepEqual(reads.missing, ['absent']);
  assert.equal(reads.invalid.length, 3);
  const collected = await autoCollectFiles({
    cwd, explicitFiles: ['explicit.txt'],
    patterns: ['linked/*.txt', '../sibling/*.txt', 'auth.json', '.credentials.json', 'explicit.txt', '..not-parent.txt'],
  });
  assert.deepEqual(collected, [{ path: '..not-parent.txt', content: '..not-parent.txt' }]);
});

test('glob only enumerates directories inside the workspace policy', async t => {
  const { cwd, dir, junction } = workspace(t);
  const inside = dir('project #1/local');
  const outside = dir('other');
  dir('project #1/.ssh');
  junction(outside, path.join(cwd, 'alias'));
  fs.writeFileSync(path.join(inside, 'ok.txt'), 'ok');
  const readdir = t.mock.method(fs, 'readdir');
  syncBuiltinESMExports();
  try {
    const collected = await autoCollectFiles({
      cwd, patterns: ['../other/*', 'alias/*', '.ssh/*', 'local/*'],
    });
    assert.deepEqual(collected, [{ path: 'local/ok.txt', content: 'ok' }]);
    const visited = readdir.mock.calls.map(call => fs.realpathSync(call.arguments[0]));
    assert.ok(visited.includes(inside));
    assert.ok(visited.every(dir => dir === cwd || dir === inside));
  } finally {
    readdir.mock.restore();
    syncBuiltinESMExports();
  }
});

test('custom home covers canonical and configured paths in every policy and manager attachments', async t => {
  const { tmp, cwd, dir, env, junction } = workspace(t);
  const profile = dir('project #1/profile-data');
  const alias = path.join(tmp, 'alias');
  junction(profile, alias);
  env.CODEX_HOME = alias;
  fs.writeFileSync(path.join(profile, 'settings.txt'), 'fixture');
  for (const location of [profile, alias]) {
    assert.equal(validateWorkspaceCwd(location, env).errorCode, 'FORBIDDEN_CWD');
  }
  assert.throws(() => resolveProjectFilePath(cwd, 'profile-data/settings.txt', env), /protected/);
  assert.throws(() => resolveScopedPath(cwd, 'profile-data/settings.txt', {}, env), /protected/);
  assert.throws(() => resolveScopedPath(cwd, 'profile-data/new', { allowCreate: true }, env), /protected/);
  const manager = new GptAgentManager({ env, clientFactory: () => assert.fail('unexpected launch') });
  try {
    const spawn = opts => manager.spawnAgent({ cwd, prompt: 'offline', ...opts });
    assert.equal((await spawn({ cwd: profile })).errorCode, 'FORBIDDEN_CWD');
    assert.equal((await spawn({ cwd: null })).errorCode, 'INVALID_CWD');
    for (const field of ['files', 'images']) {
      assert.equal((await spawn({ [field]: ['profile-data/settings.txt'] })).errorCode, 'INVALID_ATTACHMENT');
    }
  } finally {
    await manager.shutdown();
  }
});

test('create paths distinguish missing suffix, dangling junction, outside and protected targets', t => {
  const { cwd, dir, env, junction } = workspace(t);
  const output = name => resolveScopedPath(cwd, name, { allowCreate: true, label: 'outputFile' }, env).fullPath;
  const local = dir('project #1/local');
  junction(local, path.join(cwd, 'inside'));
  junction(dir('outside'), path.join(cwd, 'out'));
  junction(env.CODEX_HOME, path.join(cwd, 'profile'));
  const gone = dir('deleted');
  junction(gone, path.join(cwd, 'dangling'));
  fs.rmdirSync(gone);
  fs.writeFileSync(path.join(cwd, 'plain'), 'local');
  assert.equal(output('inside/new/file'), path.join(local, 'new', 'file'));
  assert.equal(output('plain'), path.join(cwd, 'plain'));
  assert.equal(output('..file'), path.join(cwd, '..file'));
  for (const bad of ['out', 'out/file', 'dangling', 'dangling/new/file', 'plain/child', '.CREDENTIALS.JSON',
    'profile', 'profile/new', 'new/.credentials.json', 'new/.ssh/key']) {
    assert.throws(() => output(bad), undefined, bad);
  }
});

test('file symlinks to protected or missing targets are rejected', t => {
  const { cwd } = workspace(t);
  const name = path.join(cwd, 'masked');
  const target = path.join(cwd, '.credentials.json');
  fs.writeFileSync(target, 'fixture');
  try {
    fs.symlinkSync(target, name, 'file');
  } catch (err) {
    if (windows && err.code === 'EPERM') return t.skip('Windows file symlink permission unavailable, junctions covered separately');
    throw err;
  }
  const output = () => resolveScopedPath(cwd, 'masked', { allowCreate: true });
  assert.throws(output, /protected/);
  fs.unlinkSync(target);
  assert.throws(output);
});

test('serialized checkpoint masks direct and inherited text, preserves SHA and truncation metadata', t => {
  const { env } = workspace(t);
  const store = new TaskStore({ env });
  const digest = '11a2d4c7e4c105ed16da836d2d5e931607be6b7320e52e9b8eb63e696c9f8522';
  const commit = '5aba1f0596fe8d9ca86552810b63f87af0391f3b';
  const text = 'SHA-256: ' + digest + ' commit ' + commit + ' ' + sensitive + ' Bearer ' + digest;
  const fields = ['interruptedPrompt', 'lastPlan', 'lastSummary'];
  const record = { threadId: 'saved', ...Object.fromEntries(fields.map(k => [k, text])) };
  store.upsertCheckpoint(record);
  function check() {
    const raw = fs.readFileSync(store.storePath, 'utf8');
    assert.ok(!raw.includes(secret));
    const saved = JSON.parse(raw).checkpoints.saved;
    for (const field of fields) {
      assert.equal(saved[field], 'SHA-256: ' + digest + ' commit ' + commit + ' password=[REDACTED] Bearer [REDACTED_TOKEN]');
    }
    assert.equal(saved.interruptedPromptTruncated, false);
  }
  check();
  fs.writeFileSync(store.storePath, JSON.stringify({ schemaVersion: 1, tasks: {}, checkpoints: { saved: record } }));
  store.upsertCheckpoint({ threadId: 'saved', retryAfterSec: 0 });
  check();
  for (const prompt of ['x'.repeat(15996) + ' ' + sensitive, 'x'.repeat(15987) + ' password=x']) {
    const saved = store.upsertCheckpoint({ threadId: 'long', interruptedPrompt: prompt, interruptedPromptTruncated: false });
    assert.equal(saved.interruptedPromptTruncated, true);
    assert.ok(saved.interruptedPrompt.length <= 16000);
  }
  assert.equal(store.upsertCheckpoint({ threadId: 'long', lastSummary: '' }).interruptedPromptTruncated, true);
  assert.equal(store.upsertCheckpoint({ threadId: 'long', interruptedPrompt: 'short' }).interruptedPromptTruncated, false);
  const cleared = store.upsertCheckpoint({ threadId: 'long', interruptedPrompt: null, lastSummary: '', lastPlan: null });
  assert.equal(cleared.interruptedPromptTruncated, false);
  assert.equal(cleared.lastSummary, '');
  assert.equal(cleared.lastPlan, null);
});

function notificationFixture(t) {
  const { cwd, env } = workspace(t);
  const manager = new GptAgentManager({ env });
  const agent = { agentId: 'agent', threadId: 'thread', cwd, mode: 'ro', ephemeral: true,
    events: [], turns: new Map(), cumulativeFileChanges: [] };
  const sent = [];
  manager.client = { steerTurn: async request => { sent.push(request); return {}; } };
  manager.agents.set(agent.agentId, agent);
  manager.threadToAgent.set(agent.threadId, agent.agentId);
  function notify(method, params) {
    manager._handleNotification({ method, params: { threadId: agent.threadId, ...params } });
  }
  const start = id => notify('turn/started', { turn: { id } });
  const item = (type, fields) => notify('item/completed', { item: { type, ...fields } });
  const result = opts => manager.getResult({ agentId: agent.agentId, ...opts });
  start('initial');
  return { manager, agent, notify, start, item, result, sent };
}

test('telemetry masks before clipping and retains raw delivery, numeric zero and false', async t => {
  const { manager, agent, notify, item, result, sent } = notificationFixture(t);
  const message = 'a'.repeat(170) + ' ' + sensitive;
  await manager.steerAgent({ agentId: agent.agentId, message });
  assert.equal(sent[0].input[0].text, message);
  item('agentMessage', { text: sensitive + ' ' + 'x'.repeat(470) });
  item('plan', { text: sensitive });
  item('commandExecution', { command: 'echo ' + sensitive, exitCode: 0, durationMs: 0,
    aggregatedOutput: sensitive + ' ' + 'a'.repeat(571) });
  notify('error', { error: { message: sensitive }, willRetry: false });
  const waited = await manager.waitAgents({ timeoutMs: 0 });
  assert.ok(!JSON.stringify(waited).includes(secret));
  const command = result().structured.commands[0];
  assert.match(command.command, /REDACTED/);
  assert.ok(!command.outputTail.includes(secret));
  assert.equal(command.exitCode, 0);
  assert.equal(command.durationMs, 0);
  assert.equal(waited.events.at(-1).data.willRetry, false);
  assert.match(agent.lastPlan, /REDACTED/);
  assert.match(agent.lastSummary, /REDACTED/);
  assert.match(result().structured.error, /REDACTED/);
  assert.ok(result().text.includes(secret), 'full response remains available to the caller');
  notify('turn/completed', { turn: { id: 'initial', status: 'failed',
    error: { message: 'UsageLimitExceeded ' + sensitive, retry_after_sec: 0 } } });
  assert.equal(result().quotaExhausted, true);
  assert.equal(result().retryAfterSec, 0);
  assert.ok(!JSON.stringify(result().structured).includes(secret));
  agent.state = 'running';
  manager._handleClientExit({ reason: sensitive });
  assert.match(agent.lastError, /REDACTED/);
  const reply = await handleAppServerToolCall('gpt_doctor', {}, { doctor() { throw new Error(sensitive); } });
  assert.match(reply.content[0].text, /REDACTED/);
});

test('history keeps newest records within per-turn and per-agent limits', t => {
  const { agent, start, item, result, notify } = notificationFixture(t);
  for (let i = 1; i <= 51; i++) {
    notify('turn/completed', { turn: { id: agent.activeTurnId, status: 'completed' } });
    start('turn-' + i);
  }
  assert.equal(agent.turns.size, 50);
  assert.ok(!agent.turns.has('turn-1'));
  assert.ok(agent.turns.has('turn-51'));
  for (const turnId of ['turn-1', 'unknown']) {
    const missing = result({ turnId });
    assert.equal(missing.ok, false);
    assert.equal(missing.errorCode, 'TURN_NOT_FOUND');
  }
  assert.equal(result({ turnId: 'turn-2' }).ok, true);
  assert.equal(result().turnId, 'turn-51');
  for (let i = 0; i < 203; i++) item('commandExecution', { command: 'cmd' + i });
  item('fileChange', { changes: Array.from({ length: 550 }, (_, i) => ({ path: 'file' + i })) });
  assert.equal(agent.events.at(-1).data.changes.length, 500);
  item('fileChange', { changes: [{ path: 'last' }] });
  const { commands, fileChanges } = result().structured;
  assert.equal(commands.length, 200);
  assert.equal(commands[0].command, 'cmd3');
  assert.equal(fileChanges.length, 500);
  assert.equal(fileChanges.at(-1).path, 'last');
  assert.equal(agent.cumulativeFileChanges.length, 80);
});

test('result pages normalize non-numbers and always advance across surrogate pairs', t => {
  const { result, item } = notificationFixture(t);
  const text = '🚀a🐳' + 'b'.repeat(65000);
  item('agentMessage', { text });
  for (const bad of [NaN, Infinity, -Infinity, '12', null, {}, false, 2n]) {
    const page = result({ offset: bad, limit: bad });
    assert.equal(page.offset, 0);
    assert.equal(page.nextOffset, 16000);
  }
  assert.equal(result({ offset: -5, limit: 70000 }).text.length, 64000);
  assert.equal(result({ offset: 2.9, limit: -2 }).text, 'a');
  assert.equal(result({ offset: 99999 }).offset, text.length);
  let offset = 0;
  let joined = '';
  while (offset !== null) {
    const page = result({ offset, limit: offset < 5 ? 1 : 64000 });
    assert.ok(page.nextOffset === null || page.nextOffset > offset);
    assert.ok(page.text.isWellFormed());
    joined += page.text;
    offset = page.nextOffset;
  }
  assert.equal(joined, text);
});

test('catalog accepts exact bounds and stops cycles or overflow without publishing partial data', async () => {
  const client = new AppServerClient();
  client.ensureReady = async () => {};
  client.isRunning = () => true;
  let calls;
  async function list(page) {
    calls = 0;
    client.request = async (method, params) => {
      assert.equal(method, 'model/list');
      assert.ok(++calls <= 21, 'pagination failed to stop');
      return page(calls, params.cursor);
    };
    return client.listModels();
  }
  const batch = (n, nextCursor) => ({ data: Array(n).fill({ id: 'sample' }), nextCursor });
  assert.equal((await list(i => batch(50, i === 20 ? null : String(i)))).length, 1000);
  await assert.rejects(list(i => batch(1, i % 2 ? 'a' : 'b')), /cursor/i);
  assert.equal(calls, 3);
  await assert.rejects(list(i => batch(1, String(i))), /page/i);
  assert.equal(calls, 20);
  await assert.rejects(list(() => batch(1001, null)), /limit/i);
  await assert.rejects(list(i => batch(100, String(i))), /limit/i);
  assert.equal(calls, 10);
});

test('portable, compatibility and host manifests ship the right entry points', () => {
  const pkg = readJson('package.json');
  const server = file => readJson(file).mcpServers['gpt-bridge'];
  assert.equal(readJson('mcp.json').$schema, 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json');
  assert.deepEqual(server('mcp.json'), { command: 'node', type: 'stdio', args: ['${PLUGIN_ROOT}/index.js'], cwd: '${PLUGIN_ROOT}' });
  assert.deepEqual(server('mcp_config.json'), { command: 'node', args: ['${PLUGIN_DIR}/index.js'] });
  const compat = server('.mcp.json');
  assert.deepEqual(compat.args, ['${CLAUDE_PLUGIN_ROOT}/index.js']);
  assert.equal(compat.startup_timeout_sec, 30);
  assert.equal(compat.tool_timeout_sec, 300);
  assert.deepEqual(compat.env_vars.slice().sort(), [
    'CODEX_PATH', 'CODEX_HOME', 'GPT_BRIDGE_STATE_DIR', 'GPT_BRIDGE_DEFAULT_CWD',
    'GPT_BRIDGE_MAX_MODEL', 'GPT_BRIDGE_BALANCED_MODEL', 'GPT_BRIDGE_FAST_MODEL', 'GPT_BRIDGE_ALLOW_RETIRED',
    'OPENAI_API_KEY', 'PATH', 'HOME', 'USERPROFILE',
    'SYSTEMROOT', 'APPDATA', 'LOCALAPPDATA', 'TEMP',
    'TMP', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY',
    'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE',
  ].sort());
  assert.equal(readJson('plugin.json').mcpServers, './mcp.json');
  for (const dir of ['.claude-plugin', '.codex-plugin']) {
    const manifest = readJson(dir + '/plugin.json');
    assert.equal(manifest.skills, './skills/');
    assert.equal(manifest.mcpServers, './.mcp.json');
  }
  for (const file of ['mcp.json', '.mcp.json', 'mcp_config.json']) assert.ok(pkg.files.includes(file));
  assert.equal(pkg.scripts['mcp:config'], 'node index.js --mcp-config');
  for (const script of ['test', 'test:app-server']) assert.ok(pkg.scripts[script].includes('test/release-520.test.js'));
  assert.ok(fs.readFileSync(path.join(root, 'README.md'), 'utf8').startsWith('# gpt-bridge (`' + pkg.version + '`)'));
  const repoReadme = fs.readFileSync(path.resolve(root, '../../README.md'), 'utf8');
  assert.ok(repoReadme.includes('**gpt-bridge ' + pkg.version + '**：'));
  assert.ok(repoReadme.includes('[gpt-bridge](./plugins/gpt-bridge/) | ' + pkg.version + ' |'));
});

test('the bridge license and attribution agree with the marketplace Part II', () => {
  const text = file => fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n?/g, '\n');
  const license = text('LICENSE');
  const title = 'MIT + No Capture License (MITNC-1.1)';
  const spdx = 'SPDX-License-Identifier: LicenseRef-MITNC-1.1';
  assert.ok(license.startsWith(title + '\n' + spdx + '\n'));
  assert.ok(license.includes('\nCopyright (c) 2026 JocuperDARY\n'));
  const notice = text('NOTICE');
  assert.ok(notice.includes(spdx));
  assert.ok(notice.includes('LicenseRef-MITNC-1.0'));
  assert.ok(notice.includes('Copyright (c) 2026 The Shop'));
  let marketplace;
  try { marketplace = text('../../LICENSE'); }
  catch (error) {
    if (error.code === 'ENOENT' && !fs.existsSync(path.join(root, '../../.claude-plugin/marketplace.json'))) return;
    throw error;
  }
  const banner = marketplace.match(/^PART II: .*\n[^\n]+\n[^\n]+\n=+\n/m);
  assert.ok(banner && banner[0].startsWith('PART II: ' + title + '\n'));
  assert.equal(marketplace.slice(banner.index + banner[0].length), license);
});

const workerSkill = () => fs.readFileSync(path.join(root, 'skills/gpt-swarm-worker/SKILL.md'), 'utf8').replace(/\r\n/g, '\n');

test('worker guidance separates per-turn release, standby reuse and expansion retirement', () => {
  const skill = workerSkill();
  assert.match(skill, /^# GPT workers across hosts$/m);
  const windowsRule = skill.split('\n').find(line => line.includes('%USERPROFILE%'));
  assert.match(windowsRule, /Windows.*\(RX\).*share.*writab/i);
  assert.match(windowsRule, /%USERPROFILE%.*%TEMP%.*mode: "rw".*git clone --no-hardlinks/i);
  assert.match(skill, /`model` and `reasoningEffort`.*spawn, fork, retry.*continuation.*config\.toml/);
  assert.match(skill, /ephemeral: false.*omit unchanged `developerInstructions`/i);
  assert.match(skill, /gpt_followup\(\{ taskKey, cwd, mode, model, reasoningEffort \}\).*without.*`prompt`/);
  const step = skill.match(/^4\. \*\*Collect results.*(?:\n   .*)*/m)?.[0];
  assert.ok(step);
  assert.match(step, /structured.*commands.*fileChanges.*commandCount.*fileChangeCount.*0.*null/);
  const gate = skill.split('## Three-layer lifecycle and completion gate\n')[1]?.split('\n## ')[0];
  assert.ok(gate);
  assert.match(gate, /Layer A.*closeAgent\(\{ agentId, forgetTask: false \}\).*closed: true.*WORKSPACE_BUSY.*taskKey/);
  assert.match(gate, /Layer B.*waiting.*lock.*clean.*fast-forward.*rebase.*conflict/i);
  assert.match(gate, /inherit.*%TEMP%.*TempLease1.*evidence.*closed: true.*never merge/i);
  assert.match(gate, /Layer C.*four conditions.*expansion/i);
  const conditions = gate.split('\n').filter(line => /^\d+\. /.test(line));
  assert.equal(conditions.length, 4);
  assert.match(conditions[0], /dynamic plans.*TODOs.*mid-run.*HOLD.*BLOCKED.*deferred/i);
  assert.match(conditions[1], /outcomes.*P0\/P1 = 0.*P2\/P3.*fixed \| accepted \| deferred \| follow-up.*CLEAR.*integration regression/);
  assert.match(conditions[2], /handles.*closed.*commits.*landed.*unique.*handoff/i);
  assert.match(conditions[3], /core.*waiting.*user.*teardown/i);
  assert.match(gate, /only two single-seat exceptions/i);
  const exceptions = gate.split('\n').filter(line => /^- /.test(line));
  assert.equal(exceptions.length, 2);
  assert.match(exceptions[0], /2-Strike.*two consecutive failures.*unrecoverable.*preserve.*replace/i);
  assert.match(exceptions[1], /unmerged.*TempLease1.*probe branch.*without.*inherit.*%TEMP%.*evidence.*closed: true.*never merge/i);
});

test('documented Node worker counts retained events once and requires a confirmed close', async t => {
  const direct = workerSkill().split('## Direct Node.js use without MCP\n')[1];
  assert.ok(direct);
  const code = direct.match(/^```js\n([\s\S]+?)\n```$/m)?.[1];
  assert.ok(code);
  assert.match(code, /export async function runWorker\([\s\S]*new GptAgentManager/);
  // Replace only the module boundary. Run the published function against an offline manager.
  const source = code.replace("import { GptAgentManager } from './src/agent-manager.js';", '')
    .replace('export async function runWorker', 'async function runWorker');
  const example = manager => runInNewContext(source + '\n({ countOf, runWorker })', {
    GptAgentManager: function () { return manager; }, process: { env: {} },
  }, { timeout: 1000 });
  const { manager, agent, notify, item } = notificationFixture(t);
  const { countOf, runWorker } = example(manager);
  assert.equal(countOf([], undefined), 0);
  assert.equal(countOf(undefined, 0), 0);
  for (const missing of [undefined, null, NaN, Infinity, '0', false]) {
    assert.equal(countOf(undefined, missing), null);
  }
  assert.equal(countOf(['one'], 7), 1);
  assert.equal(countOf(undefined, 7), 7);
  assert.match(code, /finally \{[^}]*mgr\.closeAgent\(\{ agentId, forgetTask: false \}\)/);
  assert.match(code, /closed\.ok && closed\.closed === true/);
  const task = { cwd: agent.cwd, taskKey: 'example', prompt: 'offline', model: 'sample', reasoningEffort: 'max' };
  const text = 'page'.repeat(5000);
  manager.client.close = async () => {};
  manager.doctor = async () => ({ ok: true, models: [{ id: task.model, supportedReasoningEfforts: ['max'] }] });
  manager.spawnAgent = async options => {
    assert.deepEqual({ ...options }, { ...task, mode: 'rw', ephemeral: false });
    Object.assign(agent, options);
    assert.equal(manager._persistTaskBinding(agent).saved, true);
    item('agentMessage', { text });
    item('commandExecution', { command: 'echo example', exitCode: 0 });
    notify('turn/completed', { turn: { id: 'initial', status: 'completed' } });
    return { ok: true, agentId: agent.agentId };
  };
  for (const key of ['cwd', 'taskKey', 'model', 'reasoningEffort', 'prompt']) {
    await assert.rejects(runWorker({ ...task, [key]: undefined }), /required/i);
  }
  const close = t.mock.method(manager, 'closeAgent');
  const pages = t.mock.method(manager, 'getResult');
  const result = await runWorker(task);
  assert.ok(pages.mock.callCount() > 1);
  assert.equal(result.text, text);
  assert.equal(result.commandCount, 1);
  assert.equal(result.fileChangeCount, 0);
  assert.equal(close.mock.callCount(), 1);
  assert.equal(manager.taskStore.get(task.taskKey).threadId, agent.threadId);
  const receipt = { ok: true, agentId: 'failed', state: 'closed', forgotTask: false };
  for (const invalid of [{ state: undefined }, { state: 'running' }, { ok: false },
    { agentId: 'other' }, { forgotTask: true }]) {
    const failed = {
      doctor: manager.doctor,
      spawnAgent: async () => ({ ok: false, agentId: 'failed', error: 'Turn start failed' }),
      closeAgent: async () => ({ ...receipt, ...invalid }),
      shutdown: t.mock.fn(),
    };
    await assert.rejects(example(failed).runWorker(task), error =>
      error.message === 'Closure unconfirmed' && error.cause?.message === 'Turn start failed');
    assert.equal(failed.shutdown.mock.callCount(), 1);
  }
});

test('worker skill and bridge README exclude personal paths, identifiers and private model policies', () => {
  for (const doc of [workerSkill(), fs.readFileSync(path.join(root, 'README.md'), 'utf8')]) {
    assert.doesNotMatch(doc, /[a-z]:[\\/]users[\\/]|\/(?:home|Users)\/[^/\s]+\/|~[\\/]\.|%USERPROFILE%[\\/]\./i);
    assert.doesNotMatch(doc, /\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b|\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/i);
    assert.doesNotMatch(doc, /(?:model|provider)[ _-]*(?:ban|deny|block)[ _-]*list|(?:ban(?:ned)?|forbidden|excluded)[ _-]*(?:families|models?)|(?:quota|配额)[^\n%]{0,60}\d+%/i);
  }
});

test('generator emits parseable client snippets, no server startup, invalid options fail', t => {
  const { cwd } = workspace(t);
  const cli = (...args) => {
    const run = spawnSync(process.execPath, [path.join(root, 'index.js'), ...args],
      { encoding: 'utf8', cwd, timeout: 10000, windowsHide: true });
    assert.ifError(run.error);
    return run;
  };
  for (const name of ['generic', 'claude', 'codex', 'cursor', 'vscode', 'windsurf', 'gemini', 'antigravity']) {
    const run = cli('--print-mcp-config', '--client', name, '--default-cwd', cwd);
    assert.equal(run.status, 0, run.stderr);
    const args = [path.join(root, 'index.js'), '--default-cwd', cwd];
    if (name === 'codex') {
      const lines = run.stdout.trimEnd().split(/\r?\n/);
      assert.equal(lines.length, 3);
      assert.equal(lines[0], '[mcp_servers.gpt-bridge]');
      assert.match(lines[1], /^command = ".*"$/);
      assert.match(lines[2], /^args = \[.*\]$/);
      assert.equal(JSON.parse(lines[1].slice('command = '.length)), process.execPath);
      assert.deepEqual(JSON.parse(lines[2].slice('args = '.length)), args);
    } else {
      const server = JSON.parse(run.stdout)[name === 'vscode' ? 'servers' : 'mcpServers']['gpt-bridge'];
      if (name === 'vscode') assert.equal(server.type, 'stdio');
      assert.deepEqual(server.args, args);
      assert.ok(path.isAbsolute(server.command) || server.command === 'node');
    }
  }
  for (const flag of ['--cwd=', '--default-cwd=']) {
    const config = JSON.parse(cli('--mcp-config', flag + cwd).stdout);
    assert.equal(config.mcpServers['gpt-bridge'].args.at(-1), cwd);
  }
  for (const args of [['--client', 'unknown'], ['--client'], ['--cwd'], ['--default-cwd', '--client', 'generic']]) {
    const run = cli('--mcp-config', ...args);
    assert.ok(run.status > 0);
    assert.equal(run.stdout, '');
  }
});

test('roots default respects configuration, rejects invalid directories and discards stale flights', async t => {
  const { cwd, dir, env } = workspace(t);
  const { createDefaultCwdResolver, parseOptions } = await import('../src/mcp-config.js');
  const url = file => ({ uri: pathToFileURL(file).href });
  const other = dir('other');
  const file = path.join(cwd, 'file');
  fs.writeFileSync(file, 'text');
  let invalidate, calls = 0, release;
  const server = {
    getClientCapabilities: () => ({ roots: { listChanged: true } }),
    setNotificationHandler: (_, fn) => { invalidate = fn; },
    listRoots() {
      calls++;
      if (calls === 1) return new Promise(resolve => { release = resolve; });
      return { roots: [{ uri: 'file:///%XX' }, url(file),
        url(env.CODEX_HOME), url(cwd), url(other)] };
    },
  };
  const resolve = createDefaultCwdResolver(server, { env });
  const stale = resolve();
  invalidate();
  assert.deepEqual(await Promise.all([resolve(), resolve()]), [cwd, cwd]);
  release({ roots: [url(other)] });
  assert.equal(await stale, cwd);
  assert.equal(await resolve(), cwd);
  assert.equal(calls, 2);
  invalidate();
  for (const result of [null, { roots: [] }, { roots: [{ uri: 'https://example.invalid' }] }]) {
    let attempts = 0;
    server.listRoots = () => {
      attempts++;
      if (result === null) throw new Error('client unavailable');
      return result;
    };
    assert.deepEqual(await Promise.all([resolve(), resolve()]), [process.cwd(), process.cwd()]);
    assert.equal(attempts, 1);
  }
  server.getClientCapabilities = () => undefined;
  assert.equal(Object.hasOwn(env, 'GPT_BRIDGE_DEFAULT_CWD'), false);
  assert.equal(await resolve(), process.cwd());
  env.GPT_BRIDGE_DEFAULT_CWD = '';
  assert.equal(await resolve(), '');
  assert.equal(validateWorkspaceCwd(await resolve(), env).errorCode, 'INVALID_CWD');
  env.GPT_BRIDGE_DEFAULT_CWD = other;
  assert.equal(await resolve(), other);
  for (const alias of ['--cwd', '--default-cwd']) {
    for (const args of [[alias, cwd], [alias + '=' + cwd]]) {
      assert.equal(await createDefaultCwdResolver(server, { env, ...parseOptions(args) })(), cwd);
    }
  }
});

test('roots without change notifications share only the current lookup', async t => {
  const { cwd, dir, env } = workspace(t);
  const other = dir('other');
  const { createDefaultCwdResolver } = await import('../src/mcp-config.js');
  for (const roots of [{}, { listChanged: false }]) {
    const gate = Promise.withResolvers();
    let calls = 0;
    const resolve = createDefaultCwdResolver({
      getClientCapabilities: () => ({ roots }),
      setNotificationHandler() {},
      async listRoots() {
        const selected = ++calls === 1 ? cwd : other;
        await gate.promise;
        return { roots: [{ uri: pathToFileURL(selected).href }] };
      },
    }, { env });
    const first = Promise.all([resolve(), resolve(), resolve()]);
    gate.resolve();
    assert.deepEqual(await first, [cwd, cwd, cwd]);
    assert.equal(calls, 1);
    assert.equal(await resolve(), other);
    assert.equal(calls, 2);
  }
});

test('notifying roots revalidate the cached workspace and share a replacement lookup', async t => {
  const { cwd, dir, env } = workspace(t);
  const other = dir('other');
  const { createDefaultCwdResolver } = await import('../src/mcp-config.js');
  let calls = 0;
  const resolve = createDefaultCwdResolver({
    getClientCapabilities: () => ({ roots: { listChanged: true } }),
    setNotificationHandler() {},
    listRoots() {
      calls++;
      return { roots: [cwd, other].map(p => ({ uri: pathToFileURL(p).href })) };
    },
  }, { env });
  assert.equal(await resolve(), cwd);
  assert.equal(await resolve(), cwd);
  assert.equal(calls, 1);
  fs.rmdirSync(cwd);
  assert.deepEqual(await Promise.all([resolve(), resolve()]), [other, other]);
  assert.equal(await resolve(), other);
  assert.equal(calls, 2);
  fs.mkdirSync(cwd);
  assert.equal(await resolve(), cwd);
  assert.equal(calls, 2, 'recheck the earlier candidate without another list request');
  fs.rmdirSync(cwd);
  assert.equal(await resolve(), other);
  assert.equal(calls, 3, 'losing the selected root still refetches the list');
});

test('file names retain significant whitespace, empty files and zero auto-context limits', async t => {
  const { cwd } = workspace(t);
  const file = ' report.txt';
  fs.writeFileSync(path.join(cwd, file), '');
  fs.writeFileSync(path.join(cwd, file.trim()), 'different file');
  assert.equal(resolveProjectFilePath(cwd, file).fullPath, path.join(cwd, file));
  assert.equal(resolveScopedPath(cwd, file).fullPath, path.join(cwd, file));
  const trailing = 'nested/data.txt ';
  assert.equal(resolveScopedPath(cwd, trailing, { allowCreate: true }).fullPath, path.join(cwd, trailing));
  assert.throws(() => resolveProjectFilePath(cwd, '   '));
  assert.throws(() => resolveScopedPath(cwd, '   '));
  const { contents } = await readFiles([file], cwd);
  assert.deepEqual(contents, ['']);
  const input = buildStdin({ prompt: 'test', files: [file, 'missing'], fileContents: ['', null] });
  assert.equal(input.match(/file not readable/g)?.length, 1);
  const auto = { cwd, patterns: ['*.txt'] };
  assert.deepEqual(await autoCollectFiles({ ...auto, maxFiles: 0 }), []);
  assert.deepEqual(await autoCollectFiles({ ...auto, maxSizeKB: 0 }), [{ path: file, content: '' }]);
});

test('invalid auto-context limits cannot silently disable the defaults', async t => {
  const { cwd } = workspace(t);
  for (let i = 0; i < 12; i++) fs.writeFileSync(path.join(cwd, i + '.txt'), 'a');
  fs.writeFileSync(path.join(cwd, 'large.bin'), Buffer.alloc(51 * 1024));
  for (const invalid of [NaN, Infinity, -1, '12', false]) {
    assert.equal((await autoCollectFiles({ cwd, patterns: ['*.txt'], maxFiles: invalid })).length, 10);
    assert.deepEqual(await autoCollectFiles({ cwd, patterns: ['*.bin'], maxSizeKB: invalid }), []);
  }
  assert.equal((await autoCollectFiles({ cwd, patterns: ['*.txt'], maxFiles: 1.5 })).length, 10);
  assert.equal((await autoCollectFiles({ cwd, patterns: ['*.txt'], maxSizeKB: 0.5, maxFiles: 1 })).length, 1);
  assert.deepEqual(await autoCollectFiles({ cwd, patterns: ['*.bin'], maxSizeKB: 0.5 }), []);
});

test('question events mask the projection and keep live questions usable for answers', async t => {
  const { manager, agent } = notificationFixture(t);
  const questions = [{ id: 'choice', question: sensitive, header: sensitive, isOther: false,
    options: [{ label: 'keep', description: sensitive }] }];
  await manager._handleServerRequest({ id: 17, method: 'item/tool/requestUserInput',
    params: { threadId: agent.threadId, questions } });
  const event = agent.events.at(-1);
  assert.equal(event.type, 'user_input_requested');
  assert.ok(!JSON.stringify(event.data).includes(secret));
  assert.match(event.data.questions[0].question, /REDACTED/);
  assert.equal(event.data.questions[0].isOther, false);
  assert.equal(agent.pendingUserInput.questions[0].question, sensitive);
  let reply;
  manager.client.respondSuccess = (id, payload) => { reply = { id, payload }; return true; };
  const sent = await manager.steerAgent({ agentId: agent.agentId, answers: { choice: ['keep'] } });
  assert.equal(sent.ok, true);
  assert.deepEqual(reply, { id: 17, payload: { answers: { choice: { answers: ['keep'] } } } });
});

test('steering acknowledges the original turn after a newer turn starts', async t => {
  const { manager, agent, start, notify } = notificationFixture(t);
  const gate = Promise.withResolvers();
  manager.client.steerTurn = request => {
    assert.equal(request.threadId, 'thread');
    assert.equal(request.expectedTurnId, 'initial');
    return gate.promise;
  };
  const steered = manager.steerAgent({ agentId: agent.agentId, message: sensitive });
  notify('turn/completed', { turn: { id: 'initial', status: 'completed' } });
  start('newer');
  agent.threadId = 'replacement';
  gate.resolve({});
  const result = await steered;
  assert.equal(result.turnId, 'initial');
  assert.equal(result.threadId, 'thread');
  assert.equal(agent.events.at(-1).turnId, 'initial');
  assert.equal(agent.activeTurnId, 'newer');
});

test('model pagination stops on shutdown, exit and generation replacement', async () => {
  for (const change of ['close', 'exit', 'replace']) {
    const client = new AppServerClient();
    let running = true;
    client.ensureReady = async () => {};
    client.isRunning = () => running;
    let calls = 0;
    client.request = async () => {
      calls++;
      if (change === 'close') client.closing = true;
      if (change === 'exit') running = false;
      if (change === 'replace') client.generation++;
      return { data: [], nextCursor: calls === 1 ? 'more' : null };
    };
    await assert.rejects(client.listModels(), /closed|changed|stopped/i);
    assert.equal(calls, 1);
  }
});

test('legacy progress and stdin errors settle without leaking diagnostics or losing a valid answer', async t => {
  const { cwd } = workspace(t);
  const original = process.env.CODEX_PATH;
  process.env.CODEX_PATH = process.execPath;
  const broken = () => new Writable({
    write(_chunk, _encoding, done) { done(new Error(sensitive)); },
  });
  const log = t.mock.method(fs, 'createWriteStream', broken);
  syncBuiltinESMExports();
  let failInput = false;
  t.mock.method(childProcess, 'spawn', () => {
    const proc = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(),
      stdin: failInput ? broken() : new PassThrough(),
    });
    proc.stdin.once(failInput ? 'error' : 'finish', () => {
      proc.stdout.end('{"type":"thread.started","thread_id":"fixture"}\n');
      setImmediate(() => proc.emit('close', 0));
    });
    return proc;
  });
  try {
    const outputFile = 'answer.txt';
    fs.writeFileSync(path.join(cwd, outputFile), 'offline answer');
    const args = { cwd, prompt: 'offline', outputFile, timeout: 5 };
    const logged = await runCodex(args);
    assert.equal(logged.success, true);
    assert.match(logged.result, /offline answer/);
    assert.match(logged.result, /progress log unavailable/);
    failInput = true;
    const failed = await runCodex(args);
    assert.equal(failed.success, false);
    assert.match(failed.error, /stdin.*REDACTED/);
    assert.ok(!failed.error.includes(secret));
  } finally {
    log.mock.restore();
    syncBuiltinESMExports();
    if (original === undefined) delete process.env.CODEX_PATH;
    else process.env.CODEX_PATH = original;
  }
});
