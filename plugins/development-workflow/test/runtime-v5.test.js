#!/usr/bin/env node
'use strict';

const assert = require('assert');
const childProcess = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const pluginRoot = path.resolve(__dirname, '..');
const node = process.execPath;
const temporaryRoots = [];
const tests = [];

function test(name, fn) {
  tests.push({ name, fn });
}

function makeTempRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-v5-'));
  temporaryRoots.push(root);
  return root;
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function runScript(script, input, options = {}) {
  const home = options.home || makeTempRoot();
  const projectDir = options.projectDir || pluginRoot;
  return childProcess.spawnSync(node, [path.join(pluginRoot, 'hooks', script), ...(options.args || [])], {
    input: input === undefined ? undefined : JSON.stringify(input),
    encoding: 'utf8',
    cwd: projectDir,
    timeout: options.timeout || 10000,
    windowsHide: true,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      CLAUDE_PLUGIN_ROOT: pluginRoot,
      CLAUDE_PROJECT_DIR: projectDir,
      GIT_CEILING_DIRECTORIES: options.projectDir ? path.dirname(projectDir) : process.env.GIT_CEILING_DIRECTORIES,
    },
  });
}

function parseHook(result) {
  assert.strictEqual(result.status, 0, result.stderr);
  assert(result.stdout.trim(), 'expected hook JSON output');
  const parsed = JSON.parse(result.stdout);
  assert(parsed.hookSpecificOutput, 'expected hookSpecificOutput');
  return parsed.hookSpecificOutput;
}

function snapshotTree(root) {
  if (!fs.existsSync(root)) return [];
  const rows = [];
  function walk(current, relative) {
    const entries = fs.readdirSync(current, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const absolute = path.join(current, entry.name);
      const rel = path.join(relative, entry.name);
      const stat = fs.lstatSync(absolute);
      if (stat.isSymbolicLink()) {
        rows.push(`link:${rel}:${fs.readlinkSync(absolute)}`);
      } else if (stat.isDirectory()) {
        rows.push(`dir:${rel}`);
        walk(absolute, rel);
      } else if (stat.isFile()) {
        const hash = crypto.createHash('sha256').update(fs.readFileSync(absolute)).digest('hex');
        rows.push(`file:${rel}:${hash}`);
      }
    }
  }
  walk(root, '');
  return rows;
}

function seedRules(home) {
  const store = path.join(home, '.claude', 'rules-store');
  writeFile(path.join(store, 'common', 'safety.md'), '# COMMON-SAFETY\nKeep changes reversible.\n');
  writeFile(path.join(store, 'typescript', 'style.md'), '# TS-STYLE\nUse strict types.\n');
  writeFile(path.join(store, 'react', 'patterns.md'), '# REACT-PATTERN\nPrefer accessible components.\n');
  writeFile(path.join(store, 'web', 'security.md'), '# WEB-SECURITY\nEscape untrusted content.\n');
  writeFile(path.join(store, 'python', 'style.md'), '# PYTHON-STYLE\nUse type hints.\n');
  return store;
}

test('manifest registers only the two deliberate v5 hooks', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'hooks', 'hooks.json'), 'utf8'));
  const registrations = Object.entries(manifest.hooks).flatMap(([event, groups]) => (
    groups.flatMap(group => group.hooks.map(hook => ({ event, matcher: group.matcher, command: hook.command })))
  ));
  assert.deepStrictEqual(registrations, [
    {
      event: 'SessionStart',
      matcher: '',
      command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/session-start.js"',
    },
    {
      event: 'UserPromptSubmit',
      matcher: '',
      command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/skill-router.js"',
    },
  ]);
});

test('SessionStart selects relevant rules without mutating the rules library', () => {
  const root = makeTempRoot();
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  const store = seedRules(home);
  writeFile(path.join(project, 'package.json'), JSON.stringify({
    dependencies: { react: '^19.0.0' },
    devDependencies: { typescript: '^5.0.0', vite: '^7.0.0' },
  }));
  writeFile(path.join(project, 'src', 'App.tsx'), 'export function App() { return <main />; }\n');

  const before = snapshotTree(path.join(home, '.claude'));
  const result = runScript('session-start.js', { hook_event_name: 'SessionStart' }, { home, projectDir: project });
  const output = parseHook(result);
  const after = snapshotTree(path.join(home, '.claude'));

  assert.deepStrictEqual(after, before, 'SessionStart must be read-only over ~/.claude');
  assert.match(output.additionalContext, /COMMON-SAFETY/);
  assert.match(output.additionalContext, /TS-STYLE/);
  assert.match(output.additionalContext, /REACT-PATTERN/);
  assert.match(output.additionalContext, /WEB-SECURITY/);
  assert.doesNotMatch(output.additionalContext, /PYTHON-STYLE/);
  assert(fs.existsSync(store), 'rules store must remain intact');
});

test('active rules are acknowledged but never duplicated into hook context', () => {
  const root = makeTempRoot();
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  writeFile(path.join(project, 'index.ts'), 'export const value = 1;\n');
  writeFile(path.join(home, '.claude', 'rules', 'typescript', 'active.md'), '# ACTIVE-RULE-SENTINEL\n');
  writeFile(path.join(home, '.claude', 'rules-store', 'typescript', 'stored.md'), '# STALE-STORED-SENTINEL\n');
  const output = parseHook(runScript('session-start.js', { hook_event_name: 'SessionStart' }, { home, projectDir: project }));
  assert.match(output.additionalContext, /active: typescript\/active\.md/);
  assert.doesNotMatch(output.additionalContext, /ACTIVE-RULE-SENTINEL/);
  assert.doesNotMatch(output.additionalContext, /STALE-STORED-SENTINEL/);
});

test('concurrent SessionStart runs are deterministic and read-only', () => {
  const root = makeTempRoot();
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  seedRules(home);
  writeFile(path.join(project, 'src', 'index.ts'), 'export const value: number = 1;\n');
  const before = snapshotTree(path.join(home, '.claude'));
  const children = Array.from({ length: 8 }, () => childProcess.spawn(node, [path.join(pluginRoot, 'hooks', 'session-start.js')], {
    cwd: project,
    windowsHide: true,
    env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_ROOT: pluginRoot, CLAUDE_PROJECT_DIR: project, GIT_CEILING_DIRECTORIES: path.dirname(project) },
    stdio: ['ignore', 'pipe', 'pipe'],
  }));
  return Promise.all(children.map(child => new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) reject(new Error(stderr || `child exited ${code}`));
      else resolve(JSON.parse(stdout).hookSpecificOutput.additionalContext);
    });
  }))).then(outputs => {
    assert(outputs.every(output => output === outputs[0]), 'concurrent outputs must match');
    assert.deepStrictEqual(snapshotTree(path.join(home, '.claude')), before);
  });
});

test('rules migration defaults to a byte-for-byte read-only dry run', () => {
  const root = makeTempRoot();
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  writeFile(path.join(home, '.claude', 'rules', 'typescript', 'style.md'), '# ACTIVE-TS\n');
  const before = snapshotTree(path.join(home, '.claude'));
  const result = runScript('rules-migrate.js', undefined, { home, projectDir: project, args: ['--dry-run'] });
  assert.strictEqual(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout);
  assert.strictEqual(plan.mode, 'dry-run');
  assert.strictEqual(plan.safeToApply, true);
  assert.deepStrictEqual(plan.candidates.map(item => item.language), ['typescript']);
  assert.deepStrictEqual(snapshotTree(path.join(home, '.claude')), before);
});

test('rules migration fails closed on divergent rules-store content', () => {
  const root = makeTempRoot();
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  writeFile(path.join(home, '.claude', 'rules', 'typescript', 'style.md'), '# ACTIVE-TS\n');
  writeFile(path.join(home, '.claude', 'rules-store', 'typescript', 'style.md'), '# DIFFERENT-TS\n');
  const before = snapshotTree(path.join(home, '.claude'));
  const result = runScript('rules-migrate.js', undefined, { home, projectDir: project, args: ['--apply'] });
  assert.strictEqual(result.status, 2);
  assert.match(result.stderr, /conflicts/i);
  assert.deepStrictEqual(snapshotTree(path.join(home, '.claude')), before);
});

test('explicit rules migration verifies copies and archives originals for rollback', () => {
  const root = makeTempRoot();
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  writeFile(path.join(project, 'index.ts'), 'export const value = 1;\n');
  writeFile(path.join(home, '.claude', 'rules', 'typescript', 'style.md'), '# MIGRATED-TS\n');
  const result = runScript('rules-migrate.js', undefined, { home, projectDir: project, args: ['--apply'] });
  assert.strictEqual(result.status, 0, result.stderr);
  const applied = JSON.parse(result.stdout);
  assert.strictEqual(applied.mode, 'apply');
  assert.strictEqual(applied.applied.length, 1);
  assert(!fs.existsSync(path.join(home, '.claude', 'rules', 'typescript')));
  assert.strictEqual(
    fs.readFileSync(path.join(home, '.claude', 'rules-store', 'typescript', 'style.md'), 'utf8'),
    '# MIGRATED-TS\n',
  );
  assert(fs.existsSync(applied.manifest));
  assert.strictEqual(
    fs.readFileSync(path.join(path.dirname(applied.manifest), 'typescript', 'style.md'), 'utf8'),
    '# MIGRATED-TS\n',
  );
  const session = parseHook(runScript('session-start.js', { hook_event_name: 'SessionStart' }, { home, projectDir: project }));
  assert.match(session.additionalContext, /MIGRATED-TS/);
});

test('rule loading rejects symlinks and respects the 96 KiB context budget', () => {
  const root = makeTempRoot();
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  const store = seedRules(home);
  fs.mkdirSync(project, { recursive: true });
  writeFile(path.join(project, 'index.ts'), 'export const x = 1;\n');
  writeFile(path.join(root, 'outside.md'), 'OUTSIDE-SENTINEL\n');
  try {
    fs.symlinkSync(path.join(root, 'outside.md'), path.join(store, 'typescript', 'escape.md'));
  } catch (error) {
    if (process.platform !== 'win32') throw error;
  }
  writeFile(path.join(store, 'typescript', 'large.md'), `LARGE-RULE\n${'x'.repeat(160 * 1024)}`);

  const output = parseHook(runScript('session-start.js', { hook_event_name: 'SessionStart' }, { home, projectDir: project }));
  assert(Buffer.byteLength(output.additionalContext, 'utf8') <= 96 * 1024);
  assert.doesNotMatch(output.additionalContext, /OUTSIDE-SENTINEL/);
  assert.match(output.additionalContext, /truncated|deferred|budget/i);
});

test('project root never escapes CLAUDE_PROJECT_DIR into a home-level repository', () => {
  const root = makeTempRoot();
  const home = path.join(root, 'home');
  const project = path.join(home, 'work', 'plain-project');
  fs.mkdirSync(path.join(home, '.git'), { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  const output = parseHook(runScript('session-start.js', { hook_event_name: 'SessionStart' }, { home, projectDir: project }));
  assert.match(output.additionalContext, new RegExp(project.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(output.additionalContext, /ALL SYSTEMS ACTIVE/);
  assert.doesNotMatch(output.additionalContext, /mcp__codegraph|mcp__context7|mcp__memory/);
});

test('skill router is quiet for ambiguous prompts and routes explicit repair intent', () => {
  const quiet = runScript('skill-router.js', { hook_event_name: 'UserPromptSubmit', prompt: '请解释一下这个概念' });
  assert.strictEqual(quiet.status, 0, quiet.stderr);
  assert.strictEqual(quiet.stdout, '');

  const routed = parseHook(runScript('skill-router.js', {
    hook_event_name: 'UserPromptSubmit',
    prompt: '请修复这个 bug，先做根因分析',
  }));
  assert.match(routed.additionalContext, /dw-diagnosis/);
  assert.match(routed.additionalContext, /dw-debugging/);
  assert(Buffer.byteLength(routed.additionalContext, 'utf8') < 1024);

  const fileGov = parseHook(runScript('skill-router.js', {
    hook_event_name: 'UserPromptSubmit',
    prompt: '请清理仓库根目录杂物并回收孤儿临时目录',
  }));
  assert.match(fileGov.additionalContext, /<dw-route id="file-governance">/);
  assert.match(fileGov.additionalContext, /development-workflow:dw-file-governance/);

  const fileGovNegated = runScript('skill-router.js', {
    hook_event_name: 'UserPromptSubmit',
    prompt: '我们不要清理仓库根目录杂物',
  });
  assert.strictEqual(fileGovNegated.status, 0, fileGovNegated.stderr);
  assert.strictEqual(fileGovNegated.stdout, '');
});

test('skill router corpus has high precision across positive, negative, negated, and quoted intents', () => {
  const { routePrompt } = require('../hooks/skill-router.js');
  const cases = [
    ['请修复登录模块并定位根因', 'repair'],
    ['Please fix the failing parser after diagnosing it', 'repair'],
    ['检查全局工具更新', 'check-updates'],
    ['check for updates to the environment', 'check-updates'],
    ['请给出迁移方案和回退方案', 'planning'],
    ['write a technical design for this migration', 'planning'],
    ['帮我优化这个慢查询', 'optimization'],
    ['benchmark and optimize this parser', 'optimization'],
    ['请做最终验证', 'verification'],
    ['perform a code review', 'verification'],
    ['按计划实现该功能', 'implementation'],
    ['implement this feature', 'implementation'],
    ['请整理交付并收尾', 'wrapup'],
    ['prepare the commit', 'wrapup'],
    ['把当前任务整理成交接文档', 'handoff'],
    ['write a handoff note for the next session', 'handoff'],
    ['整理接手记录，列出未完成项', 'handoff'],
    ['不要写交接文档，先解释现状', null],
    ['我们不要写交接文档', null],
    ['我们不写交接文档', null],
    ['今天的交接文档不要写', null],
    ['代码审查先不要做', null],
    ['如果不需要写交接文档，就先解释现状', null],
    ['交接文档先不要写', null],
    ['我们需要写交接文档', 'handoff'],
    ['请整理交接文档而不是做代码审查', 'handoff'],
    ['把当前任务整理成交接文档但不要做代码审查', 'handoff'],
    ['这个不需要登录的模块有 bug', 'repair'],
    ['语音识别模块报错了', 'repair'],
    ['handoff 是什么意思', null],
    ['do not write a handoff; explain the current state', null],
    ['what does handoff mean?', null],
    ['请解释一下这个概念', null],
    ['不要修复，只解释现象', null],
    ['do not fix this; explain the behavior', null],
    ['字符串 "fix" 是什么意思', null],
    ['什么是 debug', null],
    ['请解释一下什么是 debug', null],
    ['什么是修复', null],
    ['修复是什么意思', null],
    ['请修复是什么意思', null],
    ['请修复的含义', null],
    ['请修复定义', null],
    ['请诊断是什么意思', null],
    ['请解释一下什么是修复', null],
    ['什么是诊断', null],
    ['诊断定义', null],
    ['什么是加速', null],
    ['什么是降低内存', null],
    ['什么是性能分析', null],
    ['性能分析的含义', null],
    ['what is debug', null],
    ['what is debugger', null],
    ['what is a debugger', null],
    ['debugger definition', null],
    ['buggy definition', null],
    ['debugging issue', 'repair'],
    ['debugging failed', 'repair'],
    ['the debugging process broke', 'repair'],
    ['debugger crashed', 'repair'],
    ['buggy parser', 'repair'],
    ['debug 这个问题', 'repair'],
    ['please debug this issue', 'repair'],
    ['请修复 debug 是什么意思', 'repair'],
    ['请修复 debug 的含义', 'repair'],
    ['请修复 repair 是什么意思', 'repair'],
    ['please fix debug definition', 'repair'],
    ['fix debug means what', 'repair'],
    ['debug 是什么意思，然后请修复 parser', 'repair'],
    ['debug definition; fix parser', 'repair'],
    ['what is a debug?', null],
    ['what is debugging?', null],
    ['this bug needs fixing', 'repair'],
    ['what is the debug?', null],
    ['what is a code review?', null],
    ['what is an implementation plan?', null],
    ['what is a handoff?', null],
    ['please explain what is debug', null],
    ['can you explain what is debug?', null],
    ['explain what is debug', null],
    ['please explain what is a code review?', null],
    ['什么是 debug?', null],
    ['请解释一下什么是 debug?', null],
    ['debug 是什么', null],
    ['debug 是什么？', null],
    ['什么叫 debug', null],
    ['能解释一下什么是 debug吗', null],
    ['请问 debug 是什么？', null],
    ['请解释 debug 是什么', null],
    ['what is repair', null],
    ['repair definition', null],
    ['repair 是什么意思', null],
    ['什么是 bug', null],
    ['什么是 code review', null],
    ['请修复什么是 debug', 'repair'],
    ['请修复：什么是 debug', 'repair'],
    ['修复什么是 debug', 'repair'],
    ['请修复 debug 这个问题：什么是 debug', 'repair'],
    ['帮我理解 codegraph 的调用链', null],
    ['这篇论文审查了哪些数据', null],
    ['性能是什么意思', null],
    ['我计划明天看文档', null],
  ];
  for (const [prompt, expected] of cases) {
    const route = routePrompt(prompt);
    assert.strictEqual(route && route.id, expected, prompt);
  }
});

test('tool inventory reports only discovered capabilities and writes no cache by default', () => {
  const root = makeTempRoot();
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  writeFile(path.join(home, '.claude', 'settings.json'), JSON.stringify({
    enabledPlugins: { 'sample@local': true, 'disabled@local': false },
  }));
  writeFile(path.join(home, '.claude.json'), JSON.stringify({
    mcpServers: { 'actual-mcp': { command: 'example' } },
  }));
  writeFile(path.join(home, '.claude', 'skills', 'only-real', 'SKILL.md'), '---\nname: only-real\ndescription: real\n---\n');

  const result = runScript('tool-inventory.js', undefined, { home, projectDir: project, args: ['--json'] });
  assert.strictEqual(result.status, 0, result.stderr);
  const inventory = JSON.parse(result.stdout);
  assert(inventory.skills.some(skill => skill.name === 'only-real'));
  assert(inventory.mcpServers.includes('actual-mcp'));
  assert.deepStrictEqual(inventory.enabledPlugins, ['sample@local']);
  assert(!JSON.stringify(inventory).includes('mcp__tavily__tavily_search'));
  assert(!fs.existsSync(path.join(home, '.claude', '.cache')), 'on-demand inventory must not create cache files');
});

test('Antigravity session prefers cwd then workspace and wraps context in protojson', () => {
  const home = makeTempRoot();
  const project = path.join(home, 'app');
  writeFile(path.join(project, 'app.py'), '');
  writeFile(path.join(home, '.gemini/config/rules-store/python/example.md'), 'Python marker');
  const before = snapshotTree(home);
  for (const location of [{ cwd: project, workspacePaths: [home] }, { workspacePaths: [project] }]) {
    const result = runScript('session-start.js', { conversationId: 'conv-agy-01', ...location }, { home, projectDir: home });
    assert.strictEqual(result.status, 0, result.stderr);
    const context = JSON.parse(result.stdout).injectSteps[0].systemMessage.systemMessage;
    assert.strictEqual(result.stdout, JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: context } }] }) + '\n');
    assert(context.includes('Project root: ' + project));
    assert.match(context, /2 registered, 0 missing/);
    assert.match(context, /Python marker/);
  }
  assert.deepStrictEqual(snapshotTree(home), before);
});

test('PreInvocation debounces numeric and string-digit invocations and translates all routes', () => {
  const { ROUTES, formatRouteContext, handleHookInput, routePrompt, readPrompt } = require('../hooks/skill-router');
  const prompt = '请修复这个 bug';
  const payload = { hookEventName: 'PreInvocation', lastUserInput: prompt, invocationNum: 0 };
  const route = routePrompt(prompt);
  const context = route.context.replaceAll('development-workflow:', '') + ' Load the matching SKILL.md from <skills>.';
  const message = '<dw-route id="repair">\n' + context + '\n</dw-route>';
  const expected = JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: message } }] }) + '\n';
  assert.strictEqual(readPrompt(JSON.stringify(payload)), prompt);
  assert.strictEqual(runScript('skill-router.js', payload, { args: ['--host=antigravity'] }).stdout, expected);
  assert.strictEqual(handleHookInput(JSON.stringify({ ...payload, invocationNum: '0' })), expected);
  assert.strictEqual(handleHookInput(JSON.stringify({ ...payload, invocationNum: '1' })), '{}\n');
  assert.strictEqual(handleHookInput(JSON.stringify({ ...payload, invocationNum: '1e0' })), '{}\n');
  assert.strictEqual(runScript('skill-router.js', { ...payload, invocationNum: 1 }, { args: ['--host=antigravity'] }).stdout, '{}\n');
  assert.strictEqual(handleHookInput('{"lastUserInput":"hi"}'), '{}\n');
  assert.strictEqual(handleHookInput('{', { PLUGIN_ROOT: pluginRoot }), '{}\n');
  assert.strictEqual(handleHookInput('{', { CLAUDE_PLUGIN_ROOT: pluginRoot }, ['node', 'skill-router.js', '--host=antigravity']), '{}\n');
  assert.strictEqual(handleHookInput('{}', {}), '');
  assert.strictEqual(handleHookInput(JSON.stringify({ prompt }), {}), JSON.stringify({
    hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: '<dw-route id="repair">\n' + route.context + '\n</dw-route>' },
  }) + '\n');
  for (const item of ROUTES) {
    const formatted = formatRouteContext(item.context, 'antigravity');
    assert(!formatted.includes('development-workflow:'), `route ${item.id} leaked Claude prefix: ${formatted}`);
  }
  const handoffOut = JSON.parse(handleHookInput(JSON.stringify({
    hookEventName: 'PreInvocation',
    lastUserInput: '请整理交接文档',
    invocationNum: 0,
  })));
  assert(!handoffOut.injectSteps[0].systemMessage.systemMessage.includes('development-workflow:'));
});

test('Antigravity session handles no-workspace, file URI, Claude rule body fallback and linked .claude', () => {
  const { pathToFileURL } = require('url');
  const root = makeTempRoot();
  const home = path.join(root, 'home');
  const project = path.join(root, 'py-app');
  const outside = path.join(root, 'outside-claude');
  writeFile(path.join(project, 'main.py'), 'print(1)\n');
  writeFile(path.join(home, '.gemini/config/rules-store/common/base.md'), 'COMMON-AGY-BASE');
  writeFile(path.join(home, '.claude/rules/python/cl.md'), 'CLAUDE-ACTIVE-FALLBACK-BODY');

  // 1) No active workspace: must NOT fall back to pluginRoot/process.cwd()
  const noWs = childProcess.spawnSync(node, [path.join(pluginRoot, 'hooks', 'session-start.js'), '--host=antigravity'], {
    input: JSON.stringify({ conversationId: 'conv-empty', workspacePaths: [] }),
    encoding: 'utf8',
    cwd: pluginRoot,
    timeout: 10000,
    windowsHide: true,
    env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_ROOT: path.join(root, 'wrong-plugin'), CLAUDE_PROJECT_DIR: project },
  });
  assert.strictEqual(noWs.status, 0, noWs.stderr);
  const noWsCtx = JSON.parse(noWs.stdout).injectSteps[0].systemMessage.systemMessage;
  assert(noWsCtx.includes('Project root: none (no active workspace)'), noWsCtx);
  assert(noWsCtx.includes('Technology: Unknown'), noWsCtx);
  assert(noWsCtx.includes('Git branch: not-a-repository'), noWsCtx);
  assert(noWsCtx.includes('2 registered, 0 missing'), noWsCtx);
  assert(noWsCtx.includes('COMMON-AGY-BASE'), noWsCtx);

  // 2) file:// URI workspace + fallback to ~/.claude/rules injects body (not autoLoaded)
  const uriRes = childProcess.spawnSync(node, [path.join(pluginRoot, 'hooks', 'session-start.js'), '--host=antigravity'], {
    input: JSON.stringify({ conversationId: 'conv-uri', workspacePaths: [pathToFileURL(project).href] }),
    encoding: 'utf8',
    cwd: pluginRoot,
    timeout: 10000,
    windowsHide: true,
    env: { ...process.env, HOME: home, USERPROFILE: home, GIT_CEILING_DIRECTORIES: root },
  });
  assert.strictEqual(uriRes.status, 0, uriRes.stderr);
  const uriCtx = JSON.parse(uriRes.stdout).injectSteps[0].systemMessage.systemMessage;
  assert(uriCtx.includes('Project root: ' + project), uriCtx);
  assert(uriCtx.includes('CLAUDE-ACTIVE-FALLBACK-BODY'), uriCtx);
  assert(uriCtx.includes('Active rules already auto-loaded: 0'), uriCtx);

  // 3) Linked ~/.claude must NOT break Antigravity ~/.gemini/config/rules-store
  const homeLinked = path.join(root, 'home-linked');
  writeFile(path.join(homeLinked, '.gemini/config/rules-store/python/g.md'), 'GEMINI-SURVIVES-LINKED-CLAUDE');
  writeFile(path.join(outside, 'rules/python/evil.md'), 'EVIL-OUTSIDE-CLAUDE');
  fs.symlinkSync(outside, path.join(homeLinked, '.claude'), process.platform === 'win32' ? 'junction' : 'dir');
  const linkedRes = childProcess.spawnSync(node, [path.join(pluginRoot, 'hooks', 'session-start.js'), '--host=antigravity'], {
    input: JSON.stringify({ conversationId: 'conv-linked', workspacePaths: [project] }),
    encoding: 'utf8',
    cwd: pluginRoot,
    timeout: 10000,
    windowsHide: true,
    env: { ...process.env, HOME: homeLinked, USERPROFILE: homeLinked, GIT_CEILING_DIRECTORIES: root },
  });
  assert.strictEqual(linkedRes.status, 0, linkedRes.stderr);
  const linkedCtx = JSON.parse(linkedRes.stdout).injectSteps[0].systemMessage.systemMessage;
  assert(!linkedCtx.includes('degraded'), linkedCtx);
  assert(linkedCtx.includes('GEMINI-SURVIVES-LINKED-CLAUDE'), linkedCtx);
  assert(!linkedCtx.includes('EVIL-OUTSIDE-CLAUDE'), linkedCtx);
});

test('Antigravity PreInvocation lazily backfills session context once for pre-existing conversations and skips after SessionStart', () => {
  const root = makeTempRoot();
  const home = path.join(root, 'home');
  const project = path.join(root, 'py-app');
  writeFile(path.join(project, 'main.py'), 'print(1)\n');
  writeFile(path.join(home, '.gemini/config/rules-store/python/lazy.md'), 'LAZY-PYTHON-RULE');

  const runAgyHook = (script, payload) => childProcess.spawnSync(
    node,
    [path.join(pluginRoot, 'hooks', script), '--host=antigravity'],
    {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      cwd: pluginRoot,
      timeout: 10000,
      windowsHide: true,
      env: { ...process.env, HOME: home, USERPROFILE: home, PLUGIN_ROOT: pluginRoot, GIT_CEILING_DIRECTORIES: root },
    },
  );

  // (a) Pre-existing conversation, ordinary non-routed prompt
  const oldArtifact1 = path.join(home, '.gemini/antigravity/brain/conv-old-1');
  fs.mkdirSync(oldArtifact1, { recursive: true });
  const oldPayload1 = {
    hookEventName: 'PreInvocation',
    conversationId: 'conv-old-1',
    artifactDirectoryPath: oldArtifact1,
    workspacePaths: [project],
    lastUserInput: '继续刚才的分析',
    invocationNum: 0,
  };
  const oldRes1 = runAgyHook('skill-router.js', oldPayload1);
  assert.strictEqual(oldRes1.status, 0, oldRes1.stderr);
  const oldOut1 = JSON.parse(oldRes1.stdout);
  assert.strictEqual(oldOut1.injectSteps.length, 1);
  const oldMsg1 = oldOut1.injectSteps[0].systemMessage.systemMessage;
  assert(oldMsg1.includes('<dw-session>'), oldMsg1);
  assert(oldMsg1.includes('Project root: ' + project), oldMsg1);
  assert(oldMsg1.includes('LAZY-PYTHON-RULE'), oldMsg1);
  const marker1 = path.join(oldArtifact1, 'scratch', '.dw-session-state.json');
  assert(fs.existsSync(marker1), 'expected scratch marker file');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(marker1, 'utf8')), {
    schemaVersion: 1,
    conversationId: 'conv-old-1',
    source: 'PreInvocation',
  });
  // Second turn on same pre-existing conversation must not duplicate <dw-session>
  const oldRes1Again = runAgyHook('skill-router.js', oldPayload1);
  assert.strictEqual(oldRes1Again.status, 0, oldRes1Again.stderr);
  assert.strictEqual(oldRes1Again.stdout, '{}\n');

  // (b) Pre-existing conversation, routable prompt -> [session, route], then [route]
  const oldArtifact2 = path.join(home, '.gemini/antigravity/brain/conv-old-2');
  fs.mkdirSync(oldArtifact2, { recursive: true });
  const oldPayload2 = {
    hookEventName: 'PreInvocation',
    conversationId: 'conv-old-2',
    artifactDirectoryPath: oldArtifact2,
    workspacePaths: [project],
    lastUserInput: '请修复这个 bug',
    invocationNum: 0,
  };
  const oldRes2 = runAgyHook('skill-router.js', oldPayload2);
  assert.strictEqual(oldRes2.status, 0, oldRes2.stderr);
  const oldOut2 = JSON.parse(oldRes2.stdout);
  assert.strictEqual(oldOut2.injectSteps.length, 2);
  const firstStep = oldOut2.injectSteps[0].systemMessage.systemMessage;
  const secondStep = oldOut2.injectSteps[1].systemMessage.systemMessage;
  assert(firstStep.startsWith('<dw-session>') && firstStep.includes('LAZY-PYTHON-RULE'), firstStep);
  assert(secondStep.startsWith('<dw-route id="repair">'), secondStep);
  const oldRes2Again = runAgyHook('skill-router.js', oldPayload2);
  assert.strictEqual(oldRes2Again.status, 0, oldRes2Again.stderr);
  const oldOut2Again = JSON.parse(oldRes2Again.stdout);
  assert.strictEqual(oldOut2Again.injectSteps.length, 1);
  assert(oldOut2Again.injectSteps[0].systemMessage.systemMessage.startsWith('<dw-route id="repair">'));

  // (c) New conversation: SessionStart writes marker, subsequent PreInvocation emits only route
  const brainParent = path.join(home, '.gemini/antigravity/brain');
  fs.mkdirSync(brainParent, { recursive: true });
  const newArtifact = path.join(brainParent, 'conv-new-1');
  const startRes = runAgyHook('session-start.js', {
    hookEventName: 'SessionStart',
    conversationId: 'conv-new-1',
    artifactDirectoryPath: newArtifact,
    workspacePaths: [project],
  });
  assert.strictEqual(startRes.status, 0, startRes.stderr);
  const startOut = JSON.parse(startRes.stdout);
  assert(startOut.injectSteps[0].systemMessage.systemMessage.includes('<dw-session>'));
  const newMarker = path.join(newArtifact, 'scratch', '.dw-session-state.json');
  assert.strictEqual(JSON.parse(fs.readFileSync(newMarker, 'utf8')).source, 'SessionStart');
  const newPreRes = runAgyHook('skill-router.js', {
    hookEventName: 'PreInvocation',
    conversationId: 'conv-new-1',
    artifactDirectoryPath: newArtifact,
    workspacePaths: [project],
    lastUserInput: '请修复这个 bug',
    invocationNum: 0,
  });
  assert.strictEqual(newPreRes.status, 0, newPreRes.stderr);
  const newPreOut = JSON.parse(newPreRes.stdout);
  assert.strictEqual(newPreOut.injectSteps.length, 1);
  assert(newPreOut.injectSteps[0].systemMessage.systemMessage.startsWith('<dw-route id="repair">'));

  // (d) Boundary & symlink rejection (fail-open, zero writes)
  const badConfigArtifact = path.join(home, '.gemini/config/plugins/bad');
  fs.mkdirSync(badConfigArtifact, { recursive: true });
  const outsideArtifact = path.join(root, 'outside-dir');
  fs.mkdirSync(outsideArtifact, { recursive: true });
  const symlinkedArtifact = path.join(brainParent, 'conv-symlink-1');
  const symlinkTarget = path.join(root, 'symlink-outside');
  fs.mkdirSync(symlinkedArtifact, { recursive: true });
  fs.mkdirSync(symlinkTarget, { recursive: true });
  fs.symlinkSync(symlinkTarget, path.join(symlinkedArtifact, 'scratch'), process.platform === 'win32' ? 'junction' : 'dir');

  for (const [convId, artDir] of [
    ['conv-bad-cfg', badConfigArtifact],
    ['conv-outside', outsideArtifact],
    ['../evil', path.join(brainParent, 'conv-trav-1')],
    ['conv-symlink-1', symlinkedArtifact],
  ]) {
    if (convId === '../evil') fs.mkdirSync(artDir, { recursive: true });
    const rejected = runAgyHook('skill-router.js', {
      hookEventName: 'PreInvocation',
      conversationId: convId,
      artifactDirectoryPath: artDir,
      workspacePaths: [project],
      lastUserInput: '继续',
      invocationNum: 0,
    });
    assert.strictEqual(rejected.status, 0, rejected.stderr);
    assert.strictEqual(rejected.stdout, '{}\n', convId);
    assert(!fs.existsSync(path.join(artDir, 'scratch', '.dw-session-state.json')), convId);
  }
  assert(!fs.existsSync(path.join(symlinkTarget, '.dw-session-state.json')));
});

(async () => {
  let passed = 0;
  try {
    for (const { name, fn } of tests) {
      await fn();
      passed += 1;
      console.log(`ok - ${name}`);
    }
    console.log(`${passed}/${tests.length} tests passed`);
  } catch (error) {
    console.error(`not ok - ${tests[passed] ? tests[passed].name : 'unknown test'}`);
    console.error(error && error.stack ? error.stack : error);
    process.exitCode = 1;
  } finally {
    for (const root of temporaryRoots) {
      const resolved = path.resolve(root);
      if (resolved.startsWith(path.resolve(os.tmpdir()) + path.sep)) {
        fs.rmSync(resolved, { recursive: true, force: true });
      }
    }
  }
})();
