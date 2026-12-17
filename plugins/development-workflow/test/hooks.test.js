#!/usr/bin/env node
'use strict';

const assert = require('assert');
const childProcess = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { frontmatter } = require('../skills/dw-tooling/scripts/check-skill-structure.js');

const pluginRoot = path.resolve(__dirname, '..');
const checkoutRoot = path.resolve(pluginRoot, '..', '..');
const checkoutPluginRoot = path.join(checkoutRoot, 'plugins', 'development-workflow');
const isRepositoryCheckout = fs.existsSync(checkoutPluginRoot)
  && fs.realpathSync(checkoutPluginRoot) === fs.realpathSync(pluginRoot);
const repoRoot = isRepositoryCheckout ? checkoutRoot : pluginRoot;
const node = process.execPath;
const tempHomes = [];

function makeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-hooks-'));
  tempHomes.push(home);
  return home;
}

function mkdirp(p) {
  fs.mkdirSync(p, { recursive: true });
}

function writeFile(p, content) {
  mkdirp(path.dirname(p));
  fs.writeFileSync(p, content, 'utf8');
}

function powershellExecutable() {
  if (process.platform !== 'win32') return null;
  return path.join(
    process.env.SystemRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
}

function checkUpdatesScript() {
  return path.join(
    pluginRoot,
    'skills',
    'check-updates',
    'scripts',
    'check-updates.ps1',
  );
}

function writeCheckUpdateCliStubs(bin, npmMode) {
  for (const [name, version] of [
    ['claude', 'claude 1.0.0'],
    ['codegraph', 'codegraph 1.0.0'],
    ['openspec', 'openspec 1.0.0'],
    ['codex', 'codex 1.0.0'],
  ]) {
    writeFile(path.join(bin, `${name}.cmd`), `@echo off\r\necho ${version}\r\nexit /b 0\r\n`);
  }
  writeFile(path.join(bin, 'python.cmd'), '@echo off\r\nexit /b 0\r\n');

  const dependencies = JSON.stringify({
    dependencies: {
      '@colbymchenry/codegraph': { version: '1.0.0' },
      '@fission-ai/openspec': { version: '1.0.0' },
      '@openai/codex': { version: '1.0.0' },
    },
  });
  const outdated = JSON.stringify({
    '@openai/codex': {
      current: '1.0.0',
      wanted: '1.1.0',
      latest: '2.0.0',
    },
  });
  const npm = [
    '@echo off',
    'if /I "%1"=="list" (',
    `  echo ${dependencies}`,
    '  exit /b 0',
    ')',
    'if /I "%1"=="outdated" (',
    `  if /I "${npmMode}"=="empty" exit /b 0`,
    `  if /I "${npmMode}"=="empty-error" exit /b 1`,
    `  if /I "${npmMode}"=="outdated" (echo ${outdated} & exit /b 1)`,
    `  if /I "${npmMode}"=="empty-object" (echo {} & exit /b 1)`,
    `  if /I "${npmMode}"=="outdated-stderr" (echo ${outdated} & echo npm WARN registry degraded 1>&2 & exit /b 1)`,
    `  if /I "${npmMode}"=="error-json" (echo {"error":{"code":"EAI_AGAIN","summary":"network unavailable"}} & exit /b 1)`,
    `  if /I "${npmMode}"=="error-json-zero" (echo {"error":{"code":"EAI_AGAIN","summary":"network unavailable"}} & exit /b 0)`,
    `  if /I "${npmMode}"=="malformed" (echo {not-json & exit /b 1)`,
    `  if /I "${npmMode}"=="stderr" (echo npm ERR! network unavailable 1>&2 & exit /b 1)`,
    `  if /I "${npmMode}"=="stderr-zero" (echo npm ERR! network unavailable 1>&2 & exit /b 0)`,
    ')',
    'exit /b 0',
    '',
  ].join('\r\n');
  writeFile(path.join(bin, 'npm.cmd'), npm);
}

function runCheckUpdatesWithFakeNpm(npmMode, options = {}) {
  const home = makeHome();
  const bin = path.join(home, 'bin');
  writeCheckUpdateCliStubs(bin, npmMode);
  const args = [
    '-NoProfile',
    '-ExecutionPolicy', 'Bypass',
    '-File', checkUpdatesScript(),
    '-CommandTimeoutSec', '3',
  ];
  if (options.noReport !== false) args.push('-NoReport');
  if (options.reportDirectory) args.push('-ReportDirectory', options.reportDirectory);
  return childProcess.spawnSync(options.powershell || powershellExecutable(), args, {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      PATH: `${bin}${path.delimiter}${process.env.PATH || ''}`,
    },
    encoding: 'utf8',
    timeout: 45000,
    windowsHide: true,
  });
}

let cachedPowerShellRuntimes;
function powerShellRuntimes() {
  if (cachedPowerShellRuntimes) return cachedPowerShellRuntimes;
  const runtimes = [];
  const windowsPowerShell = powershellExecutable();
  if (windowsPowerShell && fs.existsSync(windowsPowerShell)) {
    runtimes.push({ name: 'Windows PowerShell 5.1', command: windowsPowerShell });
  }
  const pwshProbe = childProcess.spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0'], {
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  });
  if (!pwshProbe.error && pwshProbe.status === 0) {
    runtimes.push({ name: 'PowerShell 7', command: 'pwsh' });
  } else {
    skipTest('PowerShell 7 is not installed; fake npm matrix ran on Windows PowerShell only');
  }
  cachedPowerShellRuntimes = runtimes;
  return runtimes;
}

function skipTest(reason) {
  console.log(`# SKIP ${reason}`);
}

function npmCli() {
  const candidates = [process.env.npm_execpath, path.join(path.dirname(node), 'node_modules', 'npm', 'bin', 'npm-cli.js')];
  const resolved = candidates.find(candidate => candidate && fs.existsSync(candidate) && /npm-cli\.js$/i.test(candidate));
  assert(resolved, 'Run the package checks through npm so its CLI is available');
  return resolved;
}

function unpackPublishedPlugin(home) {
  const env = { ...process.env, npm_config_cache: path.join(home, 'npm-cache'), GIT_CEILING_DIRECTORIES: home };
  const pack = childProcess.spawnSync(node, [npmCli(), 'pack', '--ignore-scripts', '--json', '--pack-destination', home], {
    cwd: pluginRoot, env, encoding: 'utf8', timeout: 60000, windowsHide: true,
  });
  assert.strictEqual(pack.error, undefined, pack.error && pack.error.message);
  assert.strictEqual(pack.status, 0, pack.stderr || pack.stdout);
  const [archive] = JSON.parse(pack.stdout);
  assert(archive && path.basename(archive.filename) === archive.filename && archive.filename.endsWith('.tgz'));
  const installRoot = path.join(home, 'installed');
  writeFile(path.join(installRoot, 'package.json'), JSON.stringify({ name: 'dw-package-fixture', private: true }));
  const install = childProcess.spawnSync(node, [npmCli(), 'install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--package-lock=false', path.join(home, archive.filename)], {
    cwd: installRoot, env, encoding: 'utf8', timeout: 60000, windowsHide: true,
  });
  assert.strictEqual(install.error, undefined, install.error && install.error.message);
  assert.strictEqual(install.status, 0, install.stderr || install.stdout);
  const packagedRoot = path.join(installRoot, 'node_modules', 'development-workflow');
  const assets = ['plugin.json', '.codex-plugin/plugin.json', '.claude-plugin/plugin.json', 'hooks.json', 'hooks/hooks.json',
    'skills/dw-tooling/scripts/install-antigravity-plugin.js', ...fs.readdirSync(path.join(pluginRoot, 'rules')).map(name => 'rules/' + name)];
  for (const file of assets) {
    assert(archive.files.some(entry => entry.path === file), file);
    assert.deepStrictEqual(fs.readFileSync(path.join(packagedRoot, file)), fs.readFileSync(path.join(pluginRoot, file)), file);
  }
  assert(!archive.files.some(entry => /(^|\/)(?:\.tmp|skills-archive|node_modules)\//.test(entry.path)));
  const check = childProcess.spawnSync(node, ['skills/dw-tooling/scripts/check-skill-structure.js'], {
    cwd: packagedRoot, env, encoding: 'utf8', timeout: 30000, windowsHide: true,
  });
  assert.strictEqual(check.status, 0, check.stderr + check.stdout);
  for (const skill of readSkillDirectories()) {
    const target = path.join(packagedRoot, 'skills', skill.name, 'SKILL.md');
    assert(fs.existsSync(target), `actual npm archive omits ${skill.name}`);
    assert.deepStrictEqual(fs.readFileSync(target), fs.readFileSync(skill.file), `archived skill differs: ${skill.name}`);
  }
  console.log(`# actual npm archive ${archive.filename}: ${archive.entryCount} files; all skills match source`);
  return packagedRoot;
}

function remoteUpdateSection(stdout) {
  const start = stdout.indexOf('7. Remote npm update check');
  assert(start >= 0, 'expected remote npm update section');
  const end = stdout.indexOf('8. Summary', start);
  return stdout.slice(start, end >= 0 ? end : undefined);
}

function probeMarkerProcesses(marker) {
  return childProcess.spawnSync(powershellExecutable(), [
    '-NoProfile',
    '-Command',
    `$ErrorActionPreference='Stop'; $marker='${marker}'; @(
      Get-CimInstance Win32_Process -OperationTimeoutSec 3 -ErrorAction Stop | Where-Object {
        $_.ProcessId -ne $PID -and $_.CommandLine -like "*$marker*"
      }
    ).Count`,
  ], { encoding: 'utf8', timeout: 10000, windowsHide: true });
}

// Markers support read-only diagnostics only. The checker owns and closes its Job;
// matching command text never authorizes this test to terminate a process.
function observeMarkerProcesses(marker) {
  try {
    return probeMarkerProcesses(marker);
  } catch (error) {
    return { error };
  }
}

function assertOwnedProcessResult(result, probe, marker, expectTimeout = false) {
  const cleanupUnknown = 'CLEANUP_UNKNOWN: marker observation does not prove owned Job cleanup';
  assert.strictEqual(result.error, undefined, cleanupUnknown + ': ' + result.error);
  assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  if (expectTimeout) assert.match(result.stdout, /timed out/);
  if (processObservationUnavailable(probe)) {
    skipTest('HOLD: Win32_Process observation unavailable; ' + cleanupUnknown);
    return;
  }
  assert.strictEqual(probe.error, undefined, cleanupUnknown + ': ' + probe.error);
  assert.strictEqual(probe.status, 0, cleanupUnknown + ': ' + probe.stderr);
  assert.strictEqual(probe.stdout.trim(), '0', cleanupUnknown + ': matching process still running: ' + marker);
}

function processObservationUnavailable(result) {
  if (!result) return true;
  const text = `${result.error ? result.error.message : ''}\n${result.stdout || ''}\n${result.stderr || ''}`;
  return Boolean(result.error && ['EACCES', 'EPERM'].includes(result.error.code))
    || (result.status !== 0 && /access[\s-]?is[\s-]?denied|accessdenied|permission[\s-]?denied|not[\s-]?authorized|80041003/i.test(text));
}

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

test('development-workflow package includes check-updates skill assets', () => {
  const packageJson = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'package.json'), 'utf8'));
  const pluginJson = JSON.parse(fs.readFileSync(path.join(pluginRoot, '.claude-plugin', 'plugin.json'), 'utf8'));
  const hub = fs.readFileSync(path.join(pluginRoot, 'skills', 'development-workflow', 'SKILL.md'), 'utf8');
  const skillPath = path.join(pluginRoot, 'skills', 'check-updates', 'SKILL.md');
  const scriptPath = path.join(pluginRoot, 'skills', 'check-updates', 'scripts', 'check-updates.ps1');
  const commonJsPath = path.join(pluginRoot, 'skills', 'check-updates', 'scripts', 'check-updates.js');

  assert(packageJson.files.includes('skills/check-updates/'));
  const skillCount = readSkillDirectories().length;
  assert(pluginJson.description.includes(`${skillCount}个 Skill（1个总纲 + ${skillCount - 1}个子 Skill）`));
  assert.match(hub, /check-updates/);
  assert(fs.existsSync(skillPath), 'expected check-updates skill');
  assert(fs.existsSync(scriptPath), 'expected check-updates compatibility wrapper');
  assert(fs.existsSync(commonJsPath), 'expected check-updates CommonJS implementation');
});

test('check-updates defaults to remote checking and has explicit local-only opt-out', () => {
  const skill = fs.readFileSync(path.join(pluginRoot, 'skills', 'check-updates', 'SKILL.md'), 'utf8');
  const script = fs.readFileSync(path.join(pluginRoot, 'skills', 'check-updates', 'scripts', 'check-updates.js'), 'utf8');

  assert.match(skill, /默认.*联网|默认.*远程/);
  assert.match(skill, /-NoRemote/);
  assert.match(skill, /check-updates\.js/);
  assert.doesNotMatch(skill, /默认模式只做本地检查/);
  assert.match(script, /noRemote/);
  assert.match(script, /--no-remote/);
  assert.doesNotMatch(script, /shell:\s*true/);
});test('task-utils does not export an automatic git commit helper', () => {
  const utils = require('../hooks/task-utils.js');
  assert.strictEqual(utils.autoCommitTask, undefined);
});

test('hook self-check covers every JavaScript command in hooks.json', () => {
  const taskUtils = fs.readFileSync(path.join(pluginRoot, 'hooks', 'task-utils.js'), 'utf8');
  for (const manifestFile of [path.join(pluginRoot, 'hooks', 'hooks.json'), path.join(pluginRoot, 'hooks.json')]) {
    const manifest = fs.readFileSync(manifestFile, 'utf8');
    const scripts = new Set([...manifest.matchAll(/hooks[\\/]([^"\s]+\.js)/g)].map(match => match[1]));
    assert(scripts.size > 0, `expected JavaScript hook commands in ${manifestFile}`);
    for (const script of scripts) {
      assert(taskUtils.includes(`'${script}'`), `verifyHookScripts is missing ${script}`);
    }
  }
});

test('native manifests, named hooks and all progressive rules agree with package metadata', () => {
  const get = file => JSON.parse(fs.readFileSync(path.join(pluginRoot, file), 'utf8'));
  const { name, version, description, author, license, scripts, keywords } = get('package.json');
  const repository = 'https://github.com/JocuperDARY/dw-marketplace';
  const plugin = get('plugin.json');
  assert.deepStrictEqual(plugin, { name, version, description, author, repository, homepage: repository,
    displayName: 'Development Workflow', suggestedPrompts: plugin.suggestedPrompts });
  assert.strictEqual(plugin.suggestedPrompts.length, 3);
  assert(plugin.suggestedPrompts.every(prompt => /\p{Script=Han}/u.test(prompt)));
  assert.deepStrictEqual(get('.codex-plugin/plugin.json'), { name, version, description, author, repository, license, skills: './skills/' });
  assert.strictEqual(scripts['install:antigravity'], 'node skills/dw-tooling/scripts/install-antigravity-plugin.js');
  assert(keywords.includes('antigravity') && keywords.includes('codex'));
  assert.deepStrictEqual(get('hooks.json'), {
    'dw-session-start': { SessionStart: [{ type: 'command', command: 'node ./hooks/session-start.js --host=antigravity', timeout: 10 }] },
    'dw-skill-router': { PreInvocation: [{ type: 'command', command: 'node ./hooks/skill-router.js --host=antigravity', timeout: 5 }] },
  });
  for (const file of fs.readdirSync(path.join(pluginRoot, 'rules')).filter(name => name.endsWith('.md'))) {
    const text = fs.readFileSync(path.join(pluginRoot, 'rules', file), 'utf8');
    const { trigger, description } = frontmatter(text);
    assert.strictEqual(trigger, file === 'development-workflow.md' ? 'always_on' : file === 'rules-selection.md' ? 'manual' : 'model_decision');
    assert.match(text, /^description: ".+"$/m);
    if (trigger === 'model_decision') assert.match(description, /^Use when /);
    assert(Buffer.byteLength(text) <= 24000);
  }
});

test('published package can run its own npm test without repository-only files', () => {
  if (process.env.DW_PACKAGE_TEST) {
    if (isRepositoryCheckout) unpackPublishedPlugin(makeHome());
    else skipTest('nested package test does not recursively repack itself');
    return;
  }

  const home = makeHome();
  const packagedRoot = unpackPublishedPlugin(home);
  const platformSandboxRoot = path.join(home, 'platform-sandbox');
  mkdirp(platformSandboxRoot);
  // Forward the explicit portable mode through the leaf npm script; the normal
  // Windows npm test still exercises the public default entry point.
  const testArgs = process.platform === 'win32' ? [npmCli(), 'test']
    : [npmCli(), 'run', 'test:all', '--', ...(process.env.DW_TEST_COMMAND_BACKEND === 'posix-process-group'
      ? ['--posix-process-group', '--python-path', process.env.DW_TEST_PYTHON_PATH || ''] : ['--portable-direct'])];
  const result = childProcess.spawnSync(node, testArgs, {
    cwd: packagedRoot,
    env: {
      ...process.env,
      DW_PACKAGE_TEST: '1',
      DW_PLATFORM_SANDBOX_ROOT: platformSandboxRoot,
      DW_PLATFORM_NATIVE_RUN_ID: 'package-archive-test',
      GIT_CEILING_DIRECTORIES: home,
      npm_config_cache: path.join(home, 'npm-cache'),
    },
    encoding: 'utf8',
    timeout: 1200000,
    windowsHide: true,
  });
  assert.strictEqual(result.error, undefined, `packaged npm test timed out: ${result.error}`);
  const details = [result.stderr, result.stdout && result.stdout.slice(-4000)].filter(Boolean).join('\n--- stdout tail ---\n');
  assert.strictEqual(result.status, 0, details);
  assert.match(result.stdout, /\d+\/\d+ tests passed/);
});

function readSkillDirectories() {
  const skillsRoot = path.join(pluginRoot, 'skills');
  return fs.readdirSync(skillsRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => ({
      name: entry.name,
      file: path.join(skillsRoot, entry.name, 'SKILL.md'),
    }))
    .filter(entry => fs.existsSync(entry.file));
}

function parseSkillFrontmatter(content, file) {
  try {
    return frontmatter(content);
  } catch (error) {
    error.message = `${file}: ${error.message}`;
    throw error;
  }
}

test('all skills expose concise trigger-only discovery metadata', () => {
  const skills = readSkillDirectories();
  assert.deepStrictEqual(skills.map(skill => skill.name).sort(),
    [...require('../hooks/skill-router.js').SKILL_IDS].sort());

  const unquoted = [];
  for (const skill of skills) {
    const content = fs.readFileSync(skill.file, 'utf8');
    const frontmatter = parseSkillFrontmatter(content, skill.file);
    const metadata = content.split(/\r?\n---(?:\r?\n|$)/, 1)[0];
    if (!/^description: +"Use when [^\r\n]+ \([^\r\n]+\)\."$/m.test(metadata)) unquoted.push(skill.name);
    if (skill.name === 'dw-verification') {
      assert.match(frontmatter.description, /3C verification: Consistency/);
      assert.doesNotMatch(frontmatter.description, /^["']|["']$/);
    }
    assert.strictEqual(frontmatter.name, skill.name, `name must match directory for ${skill.name}`);
    assert.match(frontmatter.description || '', /^Use when\b/,
      `${skill.name} description must start with "Use when"`);
    assert((frontmatter.description || '').length <= 500,
      `${skill.name} description should stay under 500 characters`);
    assert.doesNotMatch(frontmatter.description || '', /触发词|本技能(会|将)|流程[:：]/,
      `${skill.name} description should contain triggers, not a workflow summary`);
  }
  assert.deepStrictEqual(unquoted, [], 'descriptions must be single-line double-quoted strings ending in )."');
});

test('skill cross-references resolve to files inside the plugin', () => {
  for (const skill of readSkillDirectories()) {
    const content = fs.readFileSync(skill.file, 'utf8');
    const links = [...content.matchAll(/\[[^\]]+\]\(([^)]+\.md)\)/g)];
    for (const [, target] of links) {
      assert(!target.includes('\\'), `${skill.name} uses a Windows-style link: ${target}`);
      const resolved = path.resolve(path.dirname(skill.file), target);
      assert(resolved.startsWith(pluginRoot + path.sep),
        `${skill.name} link escapes plugin root: ${target}`);
      assert(fs.existsSync(resolved), `${skill.name} has a broken link: ${target}`);
    }
  }
});

test('collaboration integration exposes one canonical discovery path', () => {
  const packageJson = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'package.json'), 'utf8'));
  const hub = fs.readFileSync(path.join(pluginRoot, 'skills', 'development-workflow', 'SKILL.md'), 'utf8');
  const tooling = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-tooling', 'SKILL.md'), 'utf8');
  const domains = JSON.parse(fs.readFileSync(
    path.join(pluginRoot, 'skills', 'dw-reference', 'references', 'domains.json'),
    'utf8',
  ));
  const agentRule = fs.readFileSync(path.join(pluginRoot, 'rules', 'ai-agent-dev.md'), 'utf8');
  const workflowRule = fs.readFileSync(path.join(pluginRoot, 'rules', 'development-workflow.md'), 'utf8');
  const hooks = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'hooks', 'hooks.json'), 'utf8'));
  const expectedScript = 'npm run test:all';

  assert(packageJson.files.includes('skills/dw-collaboration/'));
  assert(packageJson.files.includes('test/'));
  assert.strictEqual(packageJson.scripts.test, expectedScript);
  assert.strictEqual(packageJson.scripts.validate, expectedScript);
  for (const script of ['test:core', 'test:platform:windows', 'test:platform:linux', 'test:hooks', 'test:package', 'test:all']) {
    assert.strictEqual(typeof packageJson.scripts[script], 'string', `missing ${script}`);
  }
  assert.match(hub, /\.\.\/dw-collaboration\/SKILL\.md/);
  assert.match(tooling, /\.\.\/dw-collaboration\/SKILL\.md/);
  assert.match(tooling, /子代理|child|协作/);
  assert.match(tooling, /消息|messag|资源.*账本|生命周期|evidence/i);

  const agentDomain = domains.domains.find(domain => domain.name === 'Agent开发');
  assert(agentDomain, 'expected Agent development domain');
  assert.match(agentDomain.text, /Read rules\/ai-agent-dev\.md/);
  assert.match(agentRule, /\.\.\/skills\/dw-collaboration\/SKILL\.md/);
  assert.match(workflowRule, /\.\.\/skills\/dw-collaboration\/SKILL\.md/);
  assert.deepStrictEqual(Object.keys(hooks.hooks).sort(), ['SessionStart', 'UserPromptSubmit']);
  assert(!fs.existsSync(path.join(pluginRoot, 'hooks', 'subagent-context.js')),
    'deleted subagent-context.js must stay absent');

  if (!isRepositoryCheckout) {
    skipTest('repository allowlist and contributor guidance are not in the published package');
    return;
  }

  const agents = fs.readFileSync(path.join(repoRoot, 'AGENTS.md'), 'utf8');
  assert.match(agents, /SessionStart, UserPromptSubmit/);
  assert.doesNotMatch(agents, /PreToolUse|PostToolUse/);

  const requiredPaths = [
    'plugins/development-workflow/skills/dw-collaboration/SKILL.md',
    'plugins/development-workflow/skills/dw-collaboration/references/evidence-and-artifacts.md',
    'plugins/development-workflow/skills/dw-collaboration/references/state-machines.md',
    'plugins/development-workflow/skills/dw-collaboration/references/resource-lifecycle.md',
    'plugins/development-workflow/skills/dw-collaboration/references/runtime-adapters.md',
    'plugins/development-workflow/skills/dw-collaboration/references/schemas/CapabilityMatrix1.schema.json',
    'plugins/development-workflow/skills/dw-collaboration/references/schemas/CollaborationPlan1.schema.json',
    'plugins/development-workflow/skills/dw-collaboration/references/schemas/ResourceLedger1.schema.json',
    'plugins/development-workflow/skills/dw-collaboration/references/schemas/ExecutionReceipt1.schema.json',
    'plugins/development-workflow/skills/dw-collaboration/scripts/validate-artifact.js',
    'plugins/development-workflow/skills/dw-collaboration/scripts/lib/canonical-json.js',
    'plugins/development-workflow/skills/dw-collaboration/scripts/lib/contracts.js',
    'plugins/development-workflow/skills/dw-collaboration/scripts/lib/state-machines.js',
    'plugins/development-workflow/test/collaboration-contract.test.js',
    'plugins/development-workflow/test/collaboration-behavior.test.js',
    'plugins/development-workflow/test/collaboration-platform.test.js',
    'plugins/development-workflow/test/collaboration-receipt.test.js',
    'plugins/development-workflow/test/collaboration-state.test.js',
    'plugins/development-workflow/test/fixtures/collaboration/baseline-observations.json',
    'plugins/development-workflow/test/fixtures/collaboration/capability-invalid.json',
    'plugins/development-workflow/test/fixtures/collaboration/capability-valid.json',
    'plugins/development-workflow/test/fixtures/collaboration/plan-cyclic.json',
    'plugins/development-workflow/test/fixtures/collaboration/plan-incomplete-packet.json',
    'plugins/development-workflow/test/fixtures/collaboration/plan-shared-write.json',
    'plugins/development-workflow/test/fixtures/collaboration/plan-valid.json',
    'plugins/development-workflow/test/fixtures/collaboration/platform-invalid.json',
    'plugins/development-workflow/test/fixtures/collaboration/pressure-scenarios.json',
    'plugins/development-workflow/test/fixtures/collaboration/receipt-invalid.json',
    'plugins/development-workflow/test/fixtures/collaboration/state-invalid.json',
  ];
  for (const relativePath of requiredPaths) {
    assert(
      relativePath.startsWith('plugins/development-workflow/skills/dw-collaboration/')
        || /^plugins\/development-workflow\/test\/collaboration-(?:contract|behavior|platform|receipt|state)\.test\.js$/.test(relativePath)
        || relativePath.startsWith('plugins/development-workflow/test/fixtures/collaboration/'),
      `path is outside the explicit Plan B allowlist: ${relativePath}`,
    );
    assert(fs.existsSync(path.join(repoRoot, ...relativePath.split('/'))),
      `required Plan B path is missing: ${relativePath}`);
    const ignored = childProcess.spawnSync(
      'git',
      ['-c', `safe.directory=${repoRoot}`, 'check-ignore', '--no-index', '--quiet', '--', relativePath],
      { cwd: repoRoot, encoding: 'utf8', windowsHide: true },
    );
    assert.strictEqual(ignored.error, undefined, `git check-ignore failed: ${ignored.error}`);
    assert.strictEqual(ignored.status, 1, `required Plan B path is ignored: ${relativePath}`);
  }
});

test('workflow guidance is runtime-neutral and scales gates with change risk', () => {
  const hub = fs.readFileSync(path.join(pluginRoot, 'skills', 'development-workflow', 'SKILL.md'), 'utf8');
  const rule = fs.readFileSync(path.join(pluginRoot, 'rules', 'development-workflow.md'), 'utf8');
  const planning = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-planning', 'SKILL.md'), 'utf8');
  const implementation = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-implementation', 'SKILL.md'), 'utf8');
  const verification = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-verification', 'SKILL.md'), 'utf8');

  assert.match(hub, /Edit.*apply_patch|apply_patch.*Edit/,
    'hub should name both Claude and Codex structured edit mechanisms');
  assert.match(hub, /风险|影响面/);
  assert.doesNotMatch(hub, /覆盖率[≥>]80%|90% 的情况/,
    'hub should not impose unsupported universal thresholds');
  assert.match(hub, /阶段路由模型|可选路径/);
  assert.match(hub, /文档[\/与]配置|配置变更/);
  assert.doesNotMatch(
    hub,
    /前一阶段未通过准出，绝不进入下一阶段|连续 3 个循环|TDD循环|文档\+memory/,
    'hub should not impose a single linear lifecycle on every task',
  );
  assert.match(planning, /风险|可逆|歧义/);
  assert.match(implementation, /适用.*闸门|按.*风险|风险.*选择/);
  assert.match(verification, /项目.*命令|仓库.*命令/);
  assert.match(rule, /Edit.*apply_patch|apply_patch.*Edit/,
    'always-loaded rule should be runtime-neutral');
  assert.match(rule, /风险|影响面|\bRisk\b|\bimpact\b/i);
  assert.match(rule, /子进程|开发服务器|child processes|development servers/i);
  assert.doesNotMatch(rule, /80%\+|Maximize tool usage|GitHub code search first|SYNOPSIS\.md/);
});

test('published guidance has no stale fixed lifecycle or unavailable capability mandates', () => {
  const implementation = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-implementation', 'SKILL.md'), 'utf8');
  const verification = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-verification', 'SKILL.md'), 'utf8');
  const wrapup = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-wrapup', 'SKILL.md'), 'utf8');
  const reference = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-reference', 'SKILL.md'), 'utf8');
  const debugging = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-debugging', 'SKILL.md'), 'utf8');
  const hub = fs.readFileSync(path.join(pluginRoot, 'skills', 'development-workflow', 'SKILL.md'), 'utf8');
  const router = fs.readFileSync(path.join(pluginRoot, 'hooks', 'skill-router.js'), 'utf8');
  const rag = fs.readFileSync(path.join(pluginRoot, 'rules', 'ai-rag-system.md'), 'utf8');
  const testing = fs.readFileSync(path.join(pluginRoot, 'rules', 'testing-methodology.md'), 'utf8');

  assert.doesNotMatch(
    [implementation, verification, wrapup, reference, debugging].join('\n'),
    /阶段(?:三|四|五|六|七)|回到阶段(?:二|三)|<\s*50\s*行/,
    'sub-skills must not impose fixed stage numbers or a fixed reproducer size',
  );
  assert.doesNotMatch(
    [implementation, verification, wrapup, reference, debugging].join('\n'),
    /必须[^\n]*(?:知识|记忆|memory)[^\n]*(?:持久|更新|写入)|强制[^\n]*(?:知识|记忆|memory)/i,
    'knowledge persistence must remain conditional',
  );
  assert.doesNotMatch(testing, /覆盖率\s*(?:>=|≥)\s*80%|70\s*\/\s*20\s*\/\s*10/);
  assert.doesNotMatch(rag, /[<>]\s*1M|70\s*\/\s*20\s*\/\s*10/i);
  assert.doesNotMatch(
    `${rag}\n${testing}`,
    /mcp__|Skill:/,
    'domain rules must describe capabilities without requiring external tool identifiers',
  );
  assert.doesNotMatch(
    `${hub}\n${router}`,
    /mcp__context7__|mcp__tavily__|requesting-code-review/,
    'workflow guidance must discover optional capabilities at runtime',
  );
});

test('contributor and package manifests expose the real skill and test surface', () => {
  const packageJson = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'package.json'), 'utf8'));
  assert(packageJson.files.includes('test/'), 'published package must include the test runner used by npm test');
  if (!isRepositoryCheckout) {
    skipTest('repository contributor guidance is not part of the published package');
    return;
  }
  const agents = fs.readFileSync(path.join(repoRoot, 'AGENTS.md'), 'utf8');
  assert(agents.includes(`1 core hub + ${readSkillDirectories().length - 1} sub-skills`));
});

test('tooling and wrap-up require owned child processes to be reclaimed', () => {
  const tooling = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-tooling', 'SKILL.md'), 'utf8');
  const wrapup = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-wrapup', 'SKILL.md'), 'utf8');

  assert.match(tooling, /子进程/);
  assert.match(tooling, /进程标识|PID/);
  assert.match(tooling, /回收|终止|停止/);
  assert.match(wrapup, /子进程|开发服务器/);
  assert.match(wrapup, /回收|终止|停止/);
});

test('dw-handoff re-examines the task and keeps TODO reconciliation authoritative', () => {
  const handoff = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-handoff', 'SKILL.md'), 'utf8');
  const hub = fs.readFileSync(path.join(pluginRoot, 'skills', 'development-workflow', 'SKILL.md'), 'utf8');
  const router = fs.readFileSync(path.join(pluginRoot, 'hooks', 'skill-router.js'), 'utf8');

  assert.match(hub, /\[dw-handoff\]\(\.\.\/dw-handoff\/SKILL\.md\)/, 'hub navigation must register dw-handoff');
  assert.match(router, /dw-handoff/, 'router must offer dw-handoff for explicit handoff intent');
  assert.match(handoff, /最初的目标是什么/);
  assert.match(handoff, /从什么起点开始/);
  assert.match(handoff, /做了什么、效果如何/);
  assert.match(handoff, /最后的结果怎么样/);
  assert.match(handoff, /未来计划做什么/);
  assert.match(handoff, /TODO[^\n]*对账|对账[^\n]*TODO/);
  assert.match(handoff, /新增\s*\/\s*修改\s*\/\s*删除/);
  assert.match(handoff, /参考内容清单/);
  assert.match(handoff, /网页链接/);
  assert.match(handoff, /上下文记忆/);
  assert.match(handoff, /计划/);
  assert.match(handoff, /未完成目标/);
  assert.match(handoff, /引用频[次率]/);
  assert.match(handoff, /未验证/);
  assert.match(handoff, /放弃/);
  assert.match(handoff, /授权/);
  assert.match(handoff, /脱敏|敏感信息/);
  assert.match(handoff, /建议技能|suggested skills/i);
  assert.match(handoff, /临时目录/);
  assert.match(handoff, /跨独立顶层会话/);
  assert.match(handoff, /写注入/);

  const skillRouter = require('../hooks/skill-router.js');
  for (const negatedPrompt of [
    '我们不要写交接文档',
    '我们不写交接文档',
    '我不想写交接文档',
    '请你先不要写交接文档',
    '这轮我们暂时不要写交接文档',
    '本次任务不需要写交接文档',
    '交接文档先不要写',
    '今天的交接文档不要写',
    '交接记录暂时不用整理',
    '请勿写交接文档',
    '如果不需要停机就不要写交接文档',
    '如果不需要写交接文档，就先解释现状',
    '日志看完了，但我们不要写交接文档',
    '只看日志但我们不要写交接文档',
    '我们不要使用 `development-workflow:dw-handoff`',
  ]) {
    assert.strictEqual(skillRouter.routePrompt(negatedPrompt), null, `negated handoff prompt must stay quiet: ${negatedPrompt}`);
  }
  for (const affirmativePrompt of [
    '我们需要写交接文档',
    '我们要写交接文档',
    '请帮我们写一份交接文档',
    '把当前任务整理成交接文档',
    '把当前任务整理成交接文档但不要做代码审查',
    '请整理交接文档而不是做代码审查',
    '写交接文档而非代码审查',
    '别忘了写交接文档',
    '我们不得不写交接文档',
    '我们不要做代码审查而是整理交接文档',
  ]) {
    const matched = skillRouter.routePrompt(affirmativePrompt);
    assert.strictEqual(matched && matched.id, 'handoff', `affirmative handoff prompt must route to handoff: ${affirmativePrompt}`);
  }
  const negatedCli = childProcess.spawnSync(node, [path.join(pluginRoot, 'hooks', 'skill-router.js')], {
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: '我们不要写交接文档' }),
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
  });
  assert.strictEqual(negatedCli.status, 0, negatedCli.stderr);
  assert.strictEqual(negatedCli.stdout, '');
  const affirmativeCli = childProcess.spawnSync(node, [path.join(pluginRoot, 'hooks', 'skill-router.js')], {
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: '我们需要写交接文档' }),
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
  });
  assert.strictEqual(affirmativeCli.status, 0, affirmativeCli.stderr);
  assert.match(affirmativeCli.stdout, /dw-handoff/);
});



test('important-file changes use recoverable history and proportionate review', () => {
  const hub = fs.readFileSync(path.join(pluginRoot, 'skills', 'development-workflow', 'SKILL.md'), 'utf8');
  const implementation = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-implementation', 'SKILL.md'), 'utf8');
  const wrapup = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-wrapup', 'SKILL.md'), 'utf8');
  const rule = fs.readFileSync(path.join(pluginRoot, 'rules', 'development-workflow.md'), 'utf8');

  assert.match(hub, /铁律 B6/);
  const currentGuidance = hub.split('## 版本记录')[0];
  assert.match(currentGuidance, /重要修改的记录与恢复/);
  assert.match(currentGuidance, /Git 历史.*diff/);
  assert.match(currentGuidance, /已有授权覆盖的事项继续执行/);
  assert.match(currentGuidance, /一次适当范围的审查/);
  assert.match(currentGuidance, /归档传输、发布包或恢复操作/);
  assert.doesNotMatch(currentGuidance, /2[–-]4 个子 agent|重复 2[–-]4 次|先取得一致通过/);
  assert.match(implementation, /B6/);
  assert.match(wrapup, /B6/);
  assert.match(rule, /Trace important changes/);
  assert.match(rule, /When this workflow is active/);

  if (!isRepositoryCheckout) {
    skipTest('README is not part of the published package');
    return;
  }
  const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
  assert.match(readme, /铁律 B6/);
});



test('development-workflow rule keeps B6 trace as its own invariant', () => {
  const rule = fs.readFileSync(path.join(pluginRoot, 'rules', 'development-workflow.md'), 'utf8');
  assert.match(rule, /\n8\. \*\*Trace important changes\.\*\*/);
  const authorization = rule.split('\n3. ')[1].split('\n4. ')[0];
  for (const example of ['git reset --hard', 'git clean -f/-fd/-fx/-fdx', 'git checkout --',
    'git restore', 'git branch -D', 'git push --force']) assert(authorization.includes(example), example);
  assert.match(rule, /\*\*High\*\*.*significant external side effects/);
});

test('performance guidance requires local evidence instead of timeless rankings', () => {
  const optimization = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-optimization', 'SKILL.md'), 'utf8');
  assert(optimization.includes('核对单元、集成和回归层面的功能等价'));
  const optPatterns = fs.readFileSync(
    path.join(pluginRoot, 'skills', 'dw-optimization', 'references', 'optimization-patterns-and-examples.md'),
    'utf8',
  );
  const verification = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-verification', 'SKILL.md'), 'utf8');
  const tempGov = fs.readFileSync(
    path.join(pluginRoot, 'skills', 'dw-file-governance', 'references', 'temp-and-directory-governance.md'),
    'utf8',
  );

  assert.match(optimization, /本地.*基准|代表性.*基准|工作负载.*基准/);
  assert.doesNotMatch(optimization, /唯一可扩展选项|最快 2-3x|推理可达 150x/);

  assert.match(optimization, /pyfakefs/);
  assert.match(optimization, /DictFS/);
  assert.match(optimization, /SpooledTemporaryFile/);
  assert.match(optPatterns, /pyfakefs/);
  assert.match(optPatterns, /DictFS/);
  assert.match(optPatterns, /SpooledTemporaryFile/);
  assert.match(tempGov, /SpooledTemporaryFile/);

  assert.match(optimization, /Pipe\.recv/);
  assert.match(optimization, /nogil/);
  assert.match(optimization, /shared_memory|SharedMemory/);
  assert.match(optPatterns, /SharedMemory/);
  assert.match(optPatterns, /nogil/);

  assert.match(optimization, /keep_alive=True/);
  assert.match(optimization, /:memory:/);
  assert.match(optPatterns, /keep_alive=True/);
  assert.match(optPatterns, /:memory:/);

  assert.match(verification, /pyfakefs/);
  assert.match(verification, /盲区/);
  assert.match(verification, /真实文件系统|真实目录|真实磁盘|real[- ]filesystem/i);
});

test('check-updates bounds external commands and preserves timeout/report evidence', () => {
  const script = fs.readFileSync(
    path.join(pluginRoot, 'skills', 'check-updates', 'scripts', 'check-updates.js'),
    'utf8',
  );
  assert.match(script, /timeoutSec/);
  assert.match(script, /spawnSync/);
  assert.match(script, /timedOut/);
  assert.match(script, /shell:\s*false/);
  assert.match(script, /Report was not saved/);
});test('check-updates reports registry failures before printing the final summary', () => {
  const script = fs.readFileSync(
    path.join(pluginRoot, 'skills', 'check-updates', 'scripts', 'check-updates.js'),
    'utf8',
  );
  assert.match(script, /checkRemote/);
  assert(
    script.indexOf("add('Report', 'write report'") < script.indexOf("section('8. Summary')"),
    'report-write warnings must be recorded before the final console summary',
  );
});test('check-updates classifies fake npm responses without confirming uncertain packages', () => {
  if (process.platform !== 'win32') {
    skipTest('fake npm .cmd fixtures require Windows');
    return;
  }

  const cases = [
    { mode: 'empty', expect: /\[OK\]\s+@openai\/codex\b/, uncertain: false, warn: false },
    { mode: 'outdated', expect: /\[UP\]\s+@openai\/codex\b/, uncertain: false, warn: false },
    { mode: 'outdated-stderr', expect: /\[UP\]\s+@openai\/codex\b/, uncertain: true, warn: true },
    { mode: 'empty-error', expect: /\[!!\]\s+npm outdated\b/, uncertain: true, warn: true },
    { mode: 'empty-object', expect: /\[!!\]\s+npm outdated\b/, uncertain: true, warn: true },
    { mode: 'error-json', expect: /\[!!\]\s+npm outdated\b/, uncertain: true, warn: true },
    { mode: 'error-json-zero', expect: /\[!!\]\s+npm outdated\b/, uncertain: true, warn: true },
    { mode: 'malformed', expect: /\[!!\]\s+npm outdated\b/, uncertain: true, warn: true },
    { mode: 'stderr', expect: /\[!!\]\s+npm outdated\b/, uncertain: true, warn: true },
    { mode: 'stderr-zero', expect: /\[!!\]\s+npm outdated\b/, uncertain: true, warn: true },
  ];

  for (const runtime of powerShellRuntimes()) {
    for (const npmCase of cases) {
      const label = `${runtime.name}/${npmCase.mode}`;
      const result = runCheckUpdatesWithFakeNpm(npmCase.mode, { powershell: runtime.command });
      assert.strictEqual(result.error, undefined, `${label} timed out: ${result.error}`);
      assert.strictEqual(result.status, 0, `${label}: ${result.stderr || result.stdout}`);
      const remote = remoteUpdateSection(result.stdout);
      assert.match(remote, npmCase.expect, `${label}: ${remote}`);
      if (npmCase.warn) {
        assert.match(remote, /\[!!\]\s+npm outdated\b/, `${label} must report uncertainty`);
      } else {
        assert.doesNotMatch(remote, /\[!!\]\s+npm outdated\b/, `${label} must not report a false warning`);
      }
      if (npmCase.uncertain) {
        assert.doesNotMatch(
          remote,
          /\[OK\]\s+@(?:colbymchenry\/codegraph|fission-ai\/openspec|openai\/codex)\b/,
          `${label} must not confirm packages after an uncertain registry result`,
        );
      }
    }
  }
});

test('check-updates records report-write failure before its final summary', () => {
  if (process.platform !== 'win32') {
    skipTest('report failure fixture requires Windows');
    return;
  }

  const reportParent = makeHome();
  const blockedTarget = path.join(reportParent, 'not-a-directory');
  writeFile(blockedTarget, 'block directory creation\n');
  const result = runCheckUpdatesWithFakeNpm('empty', {
    noReport: false,
    reportDirectory: blockedTarget,
  });
  assert.strictEqual(result.error, undefined, `report failure test timed out: ${result.error}`);
  assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  const warningIndex = result.stdout.indexOf('write report');
  const summaryIndex = result.stdout.indexOf('8. Summary');
  assert(warningIndex >= 0, `expected report warning:\n${result.stdout}`);
  assert(summaryIndex > warningIndex, 'report warning must be recorded before the final summary');
  assert.match(result.stdout.slice(summaryIndex), /warnings need attention/i);
});

test('check-updates kills the owned process tree after a CLI timeout on Windows', () => {
  if (process.platform !== 'win32') {
    skipTest('Windows process-tree regression requires Windows');
    return;
  }

  const home = makeHome();
  const bin = path.join(home, 'bin');
  const marker = `dw-owned-timeout-${process.pid}-${Date.now()}`;
  writeFile(path.join(bin, 'claude.cmd'), '@echo claude 1.0.0\r\n');
  writeFile(path.join(bin, 'codegraph.cmd'), '@echo codegraph 1.0.0\r\n');
  writeFile(path.join(bin, 'openspec.cmd'), '@echo openspec 1.0.0\r\n');
  writeFile(path.join(bin, 'npm.cmd'), '@echo {"dependencies":{}}\r\n');
  writeFile(path.join(bin, 'python.cmd'), '@echo off\r\n');
  writeFile(
    path.join(bin, 'codex.cmd'),
    `@echo off\r\npowershell.exe -NoProfile -Command "$null='${marker}'; Start-Sleep -Seconds 30"\r\n`,
  );

  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = path.join(pluginRoot, 'skills', 'check-updates', 'scripts', 'check-updates.ps1');
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    PATH: `${bin}${path.delimiter}${process.env.PATH || ''}`,
  };
  let result;
  let probe;
  try {
    result = childProcess.spawnSync(powershell, [
      '-NoProfile',
      '-ExecutionPolicy', 'Bypass',
      '-File', script,
      '-NoRemote',
      '-NoReport',
      '-CommandTimeoutSec', '1',
    ], {
      cwd: repoRoot,
      env,
      encoding: 'utf8',
      timeout: 30000,
      windowsHide: true,
    });
  } finally {
    // Observe even after a launch exception, without replacing that exception.
    probe = observeMarkerProcesses(marker);
  }

  assertOwnedProcessResult(result, probe, marker, true);
});

test('check-updates reclaims a child after its CLI parent exits normally on Windows', () => {
  if (process.platform !== 'win32') {
    skipTest('detached-child regression requires Windows');
    return;
  }

  const home = makeHome();
  const bin = path.join(home, 'bin');
  const marker = `dw-owned-detached-${process.pid}-${Date.now()}`;
  writeFile(path.join(bin, 'claude.cmd'), '@echo claude 1.0.0\r\n');
  writeFile(path.join(bin, 'codegraph.cmd'), '@echo codegraph 1.0.0\r\n');
  writeFile(path.join(bin, 'openspec.cmd'), '@echo openspec 1.0.0\r\n');
  writeFile(path.join(bin, 'npm.cmd'), '@echo {"dependencies":{}}\r\n');
  writeFile(path.join(bin, 'python.cmd'), '@echo off\r\n');
  writeFile(
    path.join(bin, 'codex.cmd'),
    `@echo off\r\nstart "" /b powershell.exe -NoProfile -Command "$null='${marker}'; Start-Sleep -Seconds 120"\r\necho codex 1.0.0\r\nexit /b 0\r\n`,
  );

  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    PATH: `${bin}${path.delimiter}${process.env.PATH || ''}`,
  };
  let result;
  let probe;
  try {
    result = childProcess.spawnSync(powershellExecutable(), [
      '-NoProfile',
      '-ExecutionPolicy', 'Bypass',
      '-File', checkUpdatesScript(),
      '-NoRemote',
      '-NoReport',
      '-CommandTimeoutSec', '3',
    ], {
      cwd: repoRoot,
      env,
      encoding: 'utf8',
      timeout: 30000,
      windowsHide: true,
    });
  } finally {
    // Observe even after a launch exception, without replacing that exception.
    probe = observeMarkerProcesses(marker);
  }

  assertOwnedProcessResult(result, probe, marker, false);
});

test('domain reference notes link to existing plugin assets', () => {
  const domainsPath = path.join(pluginRoot, 'skills', 'dw-reference', 'references', 'domains.json');
  const domains = JSON.parse(fs.readFileSync(domainsPath, 'utf8'));
  for (const domain of domains.domains) {
    const instructions = [domain.text, ...(domain.instructions || [])].filter(Boolean);
    for (const instruction of instructions) {
      const references = [...instruction.matchAll(/\bRead\s+([^\s`)]+)/g)];
      for (const [, reference] of references) {
        const target = path.resolve(pluginRoot, reference);
        assert(target.startsWith(pluginRoot + path.sep),
          `${domain.name} reference escapes plugin root: ${reference}`);
        assert(fs.existsSync(target), `${domain.name} has a broken reference: ${reference}`);
      }
    }
  }
});

test('development-workflow manifests and README agree on version and skill count', () => {
  const packageJson = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'package.json'), 'utf8'));
  const testManifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'test', 'test-manifest.json'), 'utf8'));
  const pluginJson = JSON.parse(fs.readFileSync(
    path.join(pluginRoot, '.claude-plugin', 'plugin.json'),
    'utf8',
  ));
  assert.match(packageJson.version, /^\d+\.\d+\.\d+$/);
  assert.strictEqual(packageJson.version, pluginJson.version);
  assert.strictEqual(packageJson.description, pluginJson.description);
  const skillCount = readSkillDirectories().length;
  const skillDescription = `${skillCount}个 Skill（1个总纲 + ${skillCount - 1}个子 Skill）`;
  assert(packageJson.description.includes(skillDescription));
  const coreSkill = fs.readFileSync(path.join(pluginRoot, 'skills', 'development-workflow', 'SKILL.md'), 'utf8');
  const writingPath = path.join(pluginRoot, 'skills', 'dw-writing', 'SKILL.md');
  const writing = fs.readFileSync(writingPath, 'utf8');
  assert.strictEqual(parseSkillFrontmatter(writing, writingPath).name, 'dw-writing');
  assert(packageJson.files.includes('skills/dw-writing/'), 'writing guidance must ship in the package');
  for (const [file, target] of [
    ['skills/development-workflow/SKILL.md', '../dw-writing/SKILL.md'],
    ['skills/dw-reference/SKILL.md', '../dw-writing/SKILL.md'],
    ['rules/development-workflow.md', '../skills/dw-writing/SKILL.md'],
  ]) {
    const content = fs.readFileSync(path.join(pluginRoot, file), 'utf8');
    assert(content.includes(`](${target})`), `${file} must link to the standalone writing skill`);
  }
  assert.match(coreSkill, /方法论版本\*\*:\s*\d+\.\d+/);
  const completeTestFiles = testManifest.suites.all.tests.flatMap((test) => test.args || []);
  for (const testFile of [
    'test/resource-control.test.js',
    'test/failure-loop-guard-hardening.test.js',
    'test/resource-aware-queue.test.js',
  ]) {
    assert(completeTestFiles.includes(testFile), `${testFile} must remain in the complete test suite`);
  }
  for (const relative of [
    'skills/dw-collaboration/scripts/lib/task-resource-tracker.js',
    'skills/dw-collaboration/scripts/lib/failure-loop-guard.js',
    'skills/dw-collaboration/scripts/lib/resource-aware-queue.js',
    'skills/dw-collaboration/references/resource-control.md',
    'test/resource-control.test.js',
    'test/failure-loop-guard-hardening.test.js',
    'test/resource-aware-queue.test.js',
  ]) {
    assert(fs.existsSync(path.join(pluginRoot, relative)), `expected packaged asset: ${relative}`);
  }
  if (!isRepositoryCheckout) {
    skipTest('marketplace and README are not part of the published package');
    return;
  }
  const marketplace = JSON.parse(fs.readFileSync(
    path.join(repoRoot, '.claude-plugin', 'marketplace.json'),
    'utf8',
  ));
  const marketplaceEntry = marketplace.plugins.find(plugin => plugin.name === 'development-workflow');
  const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');

  assert(marketplaceEntry, 'expected development-workflow marketplace entry');
  assert.strictEqual(packageJson.version, marketplaceEntry.version);
  assert.strictEqual(packageJson.description, marketplaceEntry.description);
  assert.match(readme, new RegExp(`development-workflow.*${packageJson.version}`));
  assert(readme.includes(skillDescription));
});

test('documentation states evidence boundaries and manager entry points', () => {
  if (!isRepositoryCheckout) {
    skipTest('marketplace README is not part of the published package');
    return;
  }
  const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
  const hub = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-collaboration', 'SKILL.md'), 'utf8');
  const handoff = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-handoff', 'SKILL.md'), 'utf8');
  const checker = fs.readFileSync(path.join(pluginRoot, 'skills', 'check-updates', 'scripts', 'check-updates.js'), 'utf8');
  for (const status of ['IMPLEMENTED', 'PASS_STATIC', 'PASS_FOCUSED', 'VERIFIED', 'VERIFIED_DEGRADED', 'UNVERIFIED', 'NOT_RUN', 'FAIL', 'HOLD']) {
    assert(readme.includes(`\`${status}\``) || handoff.includes(`\`${status}\``), `missing evidence status ${status}`);
  }
  assert.match(readme, /生产.*adapter|生产.*适配器/);
  assert.match(hub, /TaskResourceManager/);
  assert.match(checker, /spawnSync/);
});

test('collaboration guidance defines vendor-neutral model tiers and team isolation', () => {
  const collabSkill = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-collaboration', 'SKILL.md'), 'utf8');
  const ordinary = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-collaboration', 'references', 'ordinary-collaboration.md'), 'utf8');

  assert.match(ordinary, /^## 模型与思考深度$/m, 'runtime-adapters.md anchor must remain intact');
  assert.match(ordinary, /优先由用户显式指定/);
  assert.match(ordinary, /调查可用模型列表/);
  assert.match(ordinary, /询问用户/);
  assert.match(ordinary, /帕累托最优/);
  assert.match(ordinary, /按分工内容难度/);
  assert.match(ordinary, /至少三类能力层级/);
  assert.match(ordinary, /\*\*高层[^\n]*\*\*/);
  assert.match(ordinary, /\*\*中层[^\n]*\*\*/);
  assert.match(ordinary, /\*\*低层[^\n]*\*\*/);
  assert.match(ordinary, /不默认全员继承/);
  assert.match(ordinary, /同层(?:级内|思考深度)/);
  assert.match(ordinary, /Author/);
  assert.match(ordinary, /Verifier/);
  assert.match(ordinary, /2[–-]4/);
  assert.match(ordinary, /严禁直接修改业务文件/);
  assert.match(ordinary, /连续两次出现同一失败特征/);
  assert.match(ordinary, /合入其改动并通过集成验证/);

  assert.match(collabSkill, /prefer user-specified model lineups/i);
  assert.match(collabSkill, /Pareto-optimal/i);
  assert.match(collabSkill, /three general capability tiers/i);
  assert.match(collabSkill, /isolated working copies or branches/i);
  assert.match(collabSkill, /without editing business files/i);
  assert.match(collabSkill, /two consecutive identical failure signatures/i);
  assert.match(collabSkill, /merge plus verify/i);
  assert.match(collabSkill, /Red-Blue-Purple adversarial topology/);
  assert.match(collabSkill, /Blue Team[\s\S]*disjoint write domains/);
  assert.match(collabSkill, /Red Team[\s\S]*OS-enforced or least-privilege execution sandbox[\s\S]*UNVERIFIED`\/`BLOCKED/);
  assert.match(collabSkill, /Destroy the disposable probe sandbox immediately once its PoC evidence is captured/i);
  assert.match(collabSkill, /Purple \/ Independent Verifier[\s\S]*Confirmed P0–P3[\s\S]*without editing business files/);
  assert.match(collabSkill, /double-blind first pass[\s\S]*immutable identified candidate snapshots/i);
  assert.match(collabSkill, /reproducible counterexample[\s\S]*weakening assertions or tolerances/i);
  assert.match(collabSkill, /one unresolved post-review deadlock on a technical fact and escalate to root/i);
  assert.match(collabSkill, /explicit accept\/defer\/follow-up disposition of every confirmed `P2`\/`P3` finding/i);
  assert(collabSkill.includes('[dw-file-governance](../dw-file-governance/SKILL.md)'));
  assert(collabSkill.includes('[3C verification](../dw-verification/SKILL.md)'));
  assert(collabSkill.includes('[ordinary collaboration](references/ordinary-collaboration.md#红蓝对抗与独立裁决编组)'));
  assert.match(collabSkill, /Two-tier collaboration boundary/i);
  assert.match(collabSkill, /intra-tree/i);
  assert.match(collabSkill, /cross-session/i);
  assert.match(collabSkill, /direct live write-injection/i);
  assert.match(ordinary, /跨独立顶层会话/);
  assert.match(ordinary, /写注入/);

  assert.match(ordinary, /^## 红蓝对抗与独立裁决编组$/m);
  assert.match(ordinary, /^### 对抗执行五项硬约束$/m);
  for (const operativeClause of [
    /严禁修改任何业务源码或正式测试文件/,
    /操作系统强制沙箱或最小权限隔离环境中[\s\S]*采证完成后即销毁爆破副本，绝不合入生产分支/,
    /严禁直接代改业务文件/,
    /双门控介入[\s\S]*仅在已获提交授权时使用隔离 commit，否则使用可明确标识的只读工作区快照\/patch/,
    /首轮双盲与信道隔离[\s\S]*针对同一固定受测快照独立输出攻击向量/,
    /复现证据优先与统一分级[\s\S]*设计阶段缺陷引用精确规范条款或设计决策[\s\S]*P0[\s\S]*P1[\s\S]*P2[\s\S]*P3/,
    /反作弊修复门控[\s\S]*严禁通过放宽误差阈值、删改合理断言/,
    /有界轮次、熔断停机与独立清理[\s\S]*P2.*P3.*fixed[\s\S]*accepted[\s\S]*deferred[\s\S]*follow-up[\s\S]*一次复核仍未解的死锁[\s\S]*红队一次性爆破沙盒在采集并保存所需证据后即可独立销毁[\s\S]*合入通过核验的蓝队分支/,
  ]) {
    assert.match(ordinary, operativeClause, `ordinary-collaboration.md missing operative adversarial clause: ${operativeClause}`);
  }
  for (const mdLink of [
    '[方案压力测试](../../dw-reference/references/method-integration.md#方案压力测试)',
    '[dw-debugging](../../dw-debugging/SKILL.md)',
    '[dw-file-governance](../../dw-file-governance/SKILL.md)',
    '[dw-verification](../../dw-verification/SKILL.md)',
  ]) {
    assert(ordinary.includes(mdLink), `ordinary-collaboration.md missing Markdown link: ${mdLink}`);
  }

  for (const [label, text] of [['dw-collaboration/SKILL.md', collabSkill], ['ordinary-collaboration.md', ordinary]]) {
    assert.doesNotMatch(
      text,
      /Orchestrator\s*\(Carbon\)|gemini-4-|workspace:\s*["'](?:share|inherit)["']|gpt-6\.|6\.2\s*(?:Astra|Sol)|6\.1\s*Terra|6\s*Luna|\b(?:carbon|neon|hydrogen)\b/i,
      `${label} must keep generic capability tiers without hardcoded vendor models or single-host enum syntax`,
    );
  }
});

test('hub organizes skills into four layers with bilingual policy and concise entrypoints', () => {
  const hub = fs.readFileSync(path.join(pluginRoot, 'skills', 'development-workflow', 'SKILL.md'), 'utf8');
  const reference = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-reference', 'SKILL.md'), 'utf8');
  for (const entry of [hub, reference]) assert.match(entry.split(/\r?\n/)[6], /^> \*\*定位（L0）\*\*：/);
  const history = fs.readFileSync(path.join(pluginRoot, 'skills', 'development-workflow', 'references', 'changelog.md'), 'utf8');
  const version = hub.match(/方法论版本\*\*: (\d+\.\d+)/)[1];
  assert(history.split(/\r?\n/).includes('### ' + version));
  assert(hub.includes('或产生重大外部影响'));
  assert.match(hub, /4-Layer Architecture/);
  for (const layer of ['L0 ', 'L1 ', 'L2 ', 'L3 ', 'L4 ']) {
    assert(hub.includes(layer), `hub missing architecture layer ${layer.trim()}`);
  }
  assert.match(hub, /相邻 Skill 边界速辨/);
  for (const pair of [
    /dw-diagnosis.*dw-debugging/,
    /dw-wrapup.*dw-handoff/,
    /dw-interaction.*dw-writing/,
    /dw-file-governance.*dw-collaboration/,
    /dw-collaboration.*dw-handoff/,
  ]) {
    assert.match(hub, pair);
  }
  assert.match(hub, /Domain-Aligned Bilingual Policy/);
  assert.match(hub, /形式化契约与系统原语保持英文主叙事[\s\S]*?TempLease1[\s\S]*?TaskResourceManager/);
  assert.match(hub, /研发流转、沟通与文档表达采用中文加英文标准术语[\s\S]*?Minimal Reproducer[\s\S]*?RED-GREEN-REFACTOR[\s\S]*?Fail-Closed/);
  assert.match(hub, /面向用户的最终答复[\s\S]*?始终跟随用户当前提问所使用的语言/);
  assert(hub.includes('references/changelog.md'), 'hub must link extracted references/changelog.md');

  assert(
    fs.existsSync(path.join(pluginRoot, 'skills', 'dw-reference', 'references', 'method-integration.md')),
    'method-integration.md must live in dw-reference/references/',
  );
  assert(
    !fs.existsSync(path.join(pluginRoot, 'skills', 'dw-planning', 'references', 'method-integration.md')),
    'stale dw-planning/references/method-integration.md must be removed',
  );
  for (const relRef of [
    'skills/development-workflow/references/changelog.md',
    'skills/dw-planning/references/operation-guide-example.md',
    'skills/dw-optimization/references/optimization-patterns-and-examples.md',
    'skills/dw-debugging/references/signal-and-lifecycle-walkthrough.md',
  ]) {
    assert(fs.existsSync(path.join(pluginRoot, relRef)), `missing extracted reference ${relRef}`);
  }

  const skillDirs = fs.readdirSync(path.join(pluginRoot, 'skills'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  assert.strictEqual(skillDirs.length, 16, 'expected 16 canonical skill directories');
  for (const dir of skillDirs) {
    if (dir === 'development-workflow') continue;
    const lines = fs.readFileSync(path.join(pluginRoot, 'skills', dir, 'SKILL.md'), 'utf8').split(/\r?\n/).length;
    assert(lines <= 200, `${dir}/SKILL.md exceeds concise entrypoint threshold (${lines} > 200 lines)`);
    if (dir === 'dw-file-governance') {
      assert(lines <= 120, `dw-file-governance/SKILL.md exceeds 120 lines (${lines})`);
    }
  }
});

function walkMarkdownFiles(dir, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkMarkdownFiles(full, acc);
    else if (entry.isFile() && entry.name.endsWith('.md')) acc.push(full);
  }
  return acc;
}

test('dw-writing hub links all reference guides with substantive prose, geometry, and CSP rules', () => {
  const writingHub = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-writing', 'SKILL.md'), 'utf8');
  const referenceHub = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-reference', 'SKILL.md'), 'utf8');
  const expectedRefs = [
    'references/interactive-html.md',
    'references/diagram-and-chart-geometry.md',
    'references/academic-and-scientific-papers.md',
  ];

  assert.match(writingHub, /^## 让进度和决定可追溯$/m, 'dw-writing must keep progress anchor intact');
  assert.match(writingHub, /两级反黑话|硬拦截[\s\S]*exit 1/);
  assert.match(writingHub, /WARN/);
  for (const token of ['HOLD', 'PAUSED', 'UNVERIFIED', 'BLOCKED', 'TempLease1']) {
    assert(writingHub.includes(token), `dw-writing must preserve canonical safety token ${token}`);
  }
  assert.match(writingHub, /pp\s*=\s*Δratio\s*×\s*100/);
  assert.match(writingHub, /ERRATA/);
  assert.match(writingHub, /SOTA/);
  assert.match(writingHub, /PII=0/);

  for (const rel of expectedRefs) {
    assert(writingHub.includes(`](${rel})`), `dw-writing/SKILL.md must link to ${rel}`);
    assert(referenceHub.includes(`](../dw-writing/${rel})`), `dw-reference/SKILL.md must link to ../dw-writing/${rel}`);
    assert(fs.existsSync(path.join(pluginRoot, 'skills', 'dw-writing', ...rel.split('/'))), `missing ${rel}`);
  }

  const interactiveHtml = fs.readFileSync(
    path.join(pluginRoot, 'skills', 'dw-writing', 'references', 'interactive-html.md'),
    'utf8',
  );
  assert.match(interactiveHtml, /default-src 'none'/);
  assert.match(interactiveHtml, /connect-src 'none'/);
  assert.match(interactiveHtml, /ResizeObserver/);
  assert.match(interactiveHtml, /aria-current="location"/);
  assert.match(interactiveHtml, /document\.getElementById/);
  assert.match(interactiveHtml, /EXT_LEAKS=0/);

  const geometryGuide = fs.readFileSync(
    path.join(pluginRoot, 'skills', 'dw-writing', 'references', 'diagram-and-chart-geometry.md'),
    'utf8',
  );
  assert.match(geometryGuide, /MathML/);
  assert.match(geometryGuide, /corpus_leaks\s*==\s*0/);
  assert.match(geometryGuide, /340\s*px[\s\S]*900\s*px/);
  assert.match(geometryGuide, />=\s*14\s*px/);
  assert.match(geometryGuide, /肉眼实看/);

  const paperGuide = fs.readFileSync(
    path.join(pluginRoot, 'skills', 'dw-writing', 'references', 'academic-and-scientific-papers.md'),
    'utf8',
  );
  assert.match(paperGuide, /TBL_ERR=0/);
  assert.match(paperGuide, /PLACEHOLDERS=0/);
  assert.match(paperGuide, /DOI[\s\S]*arXiv/);
  assert.match(paperGuide, /四维度/);
  assert.match(paperGuide, /PII=0/);
});

function walkTextFiles(dir, extensions, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.git', '.tmp', 'skills-archive'].includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkTextFiles(full, extensions, acc);
    else if (entry.isFile() && extensions.has(path.extname(entry.name).toLowerCase())) acc.push(full);
  }
  return acc;
}

test('published skills and rules pass anonymization and vendor-neutrality guards', () => {
  const trackedExts = new Set(['.md', '.json', '.js', '.cjs', '.mjs', '.ts', '.cs', '.py', '.ps1', '.sh']);
  const scannedFiles = walkTextFiles(pluginRoot, trackedExts);
  if (isRepositoryCheckout) {
    for (const extra of [path.join(repoRoot, 'README.md'), path.join(repoRoot, '.claude-plugin', 'marketplace.json')]) {
      if (fs.existsSync(extra)) scannedFiles.push(extra);
    }
  }
  assert(scannedFiles.length > 0, 'expected shipped plugin source, test, and markdown files');

  const conversationPattern = new RegExp('conversation' + '://', 'i');
  const uuidPattern = /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![0-9a-f])/i;
  const personalHomePattern = /(?:[A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)|\/Users\/|\/home\/)(?!your-user\b|username\b|user\b|example\b|tester\b|alice\b|<[^>]+>)[^\s"'`\\/:*?<>|]+/iu;

  // Verify guard regexes catch escaped Windows paths, Unicode names, and underscore-prefixed UUIDs.
  assert(personalHomePattern.test('"' + ['C:', 'Users', 'real' + 'user', '.gemini'].join('\\\\') + '"'));
  assert(personalHomePattern.test(['C:', 'Users', '\u5f20\u4e09', '.gemini'].join('/')));
  assert(!personalHomePattern.test(['C:', 'Users', 'alice', 'repo'].join('\\\\')));
  assert(uuidPattern.test('session_' + ['3318f71e', 'da6a', '471c', 'a95d', '9b123ff5d875'].join('-')));

  for (const file of scannedFiles) {
    const rel = path.relative(isRepositoryCheckout ? repoRoot : pluginRoot, file).split(path.sep).join('/');
    const text = fs.readFileSync(file, 'utf8');
    if (file !== __filename) {
      assert.doesNotMatch(text, conversationPattern, `${rel} must not contain private conversation links`);
    }
    assert.doesNotMatch(text, uuidPattern, `${rel} must not leak raw session or personal UUIDs`);
    assert.doesNotMatch(text, personalHomePattern, `${rel} must not leak personal OS home paths`);
  }

  const markdownFiles = [
    ...walkMarkdownFiles(path.join(pluginRoot, 'skills')),
    ...walkMarkdownFiles(path.join(pluginRoot, 'rules')),
  ];
  if (isRepositoryCheckout) {
    const rootReadme = path.join(repoRoot, 'README.md');
    if (fs.existsSync(rootReadme)) markdownFiles.push(rootReadme);
  }
  assert(markdownFiles.length > 0, 'expected shipped skill and rule markdown files');

  const vendorLeakPatterns = [
    [/-80\.11%/, 'residual private manuscript metric (-80.11%)'],
    [/0\.1989/, 'residual private manuscript ratio (0.1989)'],
    [/-prefsdir\b/i, 'vendor-specific solver CLI flag (-prefsdir)'],
    [/\.pbtxt\b/i, 'host-specific annotation sidecar extension (.pbtxt)'],
    [/\bCU\/CCU\b/, 'vendor-specific compute-unit acronym (CU/CCU)'],
    [/\bCU=0\b/, 'vendor-specific compute-unit gate token (CU=0)'],
    [/\bn_dots\b/, 'project-specific fixture field (n_dots)'],
    [new RegExp('ai_' + 'env313', 'i'), 'local conda environment identifier'],
    [new RegExp('IO_AND_' + 'CONCURRENCY_REPORT', 'i'), 'local benchmark report filename'],
  ];

  for (const file of markdownFiles) {
    const rel = path.relative(isRepositoryCheckout ? repoRoot : pluginRoot, file).split(path.sep).join('/');
    const text = fs.readFileSync(file, 'utf8');
    for (const [pattern, label] of vendorLeakPatterns) {
      assert.doesNotMatch(text, pattern, `${rel} must remain vendor-neutral and de-correlated: ${label}`);
    }
  }
});

const retainedContractTests = new Set([
  'native manifests, named hooks and all progressive rules agree with package metadata',
  'development-workflow package includes check-updates skill assets',
  'documentation states evidence boundaries and manager entry points',
  'collaboration guidance defines vendor-neutral model tiers and team isolation',
  'hub organizes skills into four layers with bilingual policy and concise entrypoints',
  'check-updates defaults to remote checking and has explicit local-only opt-out',
  'task-utils does not export an automatic git commit helper',
  'hook self-check covers every JavaScript command in hooks.json',
  'published package can run its own npm test without repository-only files',
  'all skills expose concise trigger-only discovery metadata',
  'skill cross-references resolve to files inside the plugin',
  'collaboration integration exposes one canonical discovery path',
  'workflow guidance is runtime-neutral and scales gates with change risk',
  'published guidance has no stale fixed lifecycle or unavailable capability mandates',
  'contributor and package manifests expose the real skill and test surface',
  'tooling and wrap-up require owned child processes to be reclaimed',
  'dw-handoff re-examines the task and keeps TODO reconciliation authoritative',
  'important-file changes use recoverable history and proportionate review',
  'development-workflow rule keeps B6 trace as its own invariant',
  'performance guidance requires local evidence instead of timeless rankings',
  'check-updates bounds external commands and preserves timeout/report evidence',
  'check-updates reports registry failures before printing the final summary',
  'check-updates classifies fake npm responses without confirming uncertain packages',
  'check-updates records report-write failure before its final summary',
  'check-updates kills the owned process tree after a CLI timeout on Windows',
  'check-updates reclaims a child after its CLI parent exits normally on Windows',
  'domain reference notes link to existing plugin assets',
  'development-workflow manifests and README agree on version and skill count',
  'dw-writing hub links all reference guides with substantive prose, geometry, and CSP rules',
  'published skills and rules pass anonymization and vendor-neutrality guards',
]);
const selectedTests = tests.filter(({ name }) => retainedContractTests.has(name));
assert.strictEqual(
  selectedTests.length,
  retainedContractTests.size,
  'every retained contract test name must resolve to a test implementation',
);

let passed = 0;
for (const { name, fn } of selectedTests) {
  try {
    fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (error) {
    console.error(`not ok - ${name}`);
    console.error(error.stack || error.message);
    process.exitCode = 1;
  }
}

for (const home of tempHomes) {
  fs.rmSync(home, { recursive: true, force: true });
}

if (process.exitCode) {
  console.error(`${passed}/${selectedTests.length} tests passed`);
} else {
  console.log(`${passed}/${selectedTests.length} tests passed`);
}
