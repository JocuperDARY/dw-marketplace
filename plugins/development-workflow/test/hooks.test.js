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

function hermeticHomeEnv(home, extra = {}) {
  const local = path.join(home, 'AppData', 'Local');
  const roaming = path.join(home, 'AppData', 'Roaming');
  mkdirp(local);
  mkdirp(roaming);
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: local,
    APPDATA: roaming,
    PSModuleAnalysisCachePath: path.join(home, 'ps-module-cache'),
    ...extra,
  };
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
    env: hermeticHomeEnv(home, {
      PATH: `${bin}${path.delimiter}${process.env.PATH || ''}`,
    }),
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

let currentTestName = null;
let currentTestSkips = [];
let currentTestPureSkip = false;
const skipRecords = [];
let childSkipCount = 0;

function skipTest(reason, { pure = false } = {}) {
  skipRecords.push({ test: currentTestName || '(setup)', reason, pure });
  currentTestSkips.push(reason);
  if (pure) currentTestPureSkip = true;
  console.log(`# SKIP ${reason}`);
}

function parsePackageTestSkipFlag(rawValue) {
  if (rawValue === undefined || rawValue === '' || rawValue === '0') return false;
  if (rawValue === '1') return true;
  throw new Error(`Invalid DW_PACKAGE_TEST value ${JSON.stringify(rawValue)}: expected '1', '0', or unset`);
}

function extractChildSkipLines(stdout, stderr) {
  return `${stdout || ''}\n${stderr || ''}`
    .split(/\r?\n/)
    .filter(line => /^(?:# SKIP |SKIP_NOT_APPLICABLE:)/.test(line));
}

function classifyTestOutcome({ failed = false, skips = 0, pureSkip = false, childSkips = 0 }) {
  if (failed) return 'failed';
  if (pureSkip && childSkips === 0) return 'pure-skip';
  if (skips > 0 || childSkips > 0) return 'partial-with-skips';
  return 'complete';
}

function createRunStats() {
  return {
    total: 0,
    passed: 0,
    complete: 0,
    partialWithSkips: 0,
    pureSkips: 0,
    failed: 0,
    skips: 0,
    childSkips: 0,
  };
}

function recordTestOutcome(stats, { failed = false, skips = 0, pureSkip = false, childSkips = 0 }) {
  stats.total += 1;
  stats.skips += skips;
  stats.childSkips += childSkips;
  const outcome = classifyTestOutcome({ failed, skips, pureSkip, childSkips });
  if (outcome === 'failed') {
    stats.failed += 1;
  } else if (outcome === 'pure-skip') {
    stats.pureSkips += 1;
  } else if (outcome === 'partial-with-skips') {
    stats.partialWithSkips += 1;
  } else {
    stats.complete += 1;
    stats.passed += 1;
  }
  return outcome;
}

function formatRunSummary(stats) {
  assert.strictEqual(stats.passed, stats.complete, 'stats.passed must strictly equal stats.complete');
  assert.strictEqual(
    stats.total,
    stats.complete + stats.partialWithSkips + stats.pureSkips + stats.failed,
    'stats.total must equal complete + partialWithSkips + pureSkips + failed',
  );
  return `${stats.passed}/${stats.total} tests passed (complete: ${stats.complete}, partial-with-skips: ${stats.partialWithSkips}, pure-skips: ${stats.pureSkips}, skips: ${stats.skips}, child-skips: ${stats.childSkips})`;
}

function assertUniqueRetainedTests(registeredNames, retainedSet) {
  const counts = new Map();
  for (const name of registeredNames) {
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  for (const expectedName of retainedSet) {
    const count = counts.get(expectedName) || 0;
    assert.strictEqual(
      count,
      1,
      `retained contract test name must appear exactly once, found ${count}: ${expectedName}`,
    );
  }
}

const STYLE_GUARDS = {
  vendorModelRe: /(?:^|[^a-z0-9])(?:gemini|claude|gpt|openai|anthropic|deepseek|astra|sol|terra|luna|carbon|neon|helium|hydrogen|codex|antigravity|qwen|llama|sonnet|opus|grok)(?:\d+(?:\.\d+)*(?:[a-z][a-z0-9]*)?)?(?:$|[^a-z0-9])/i,
  proprietaryParamRe: /cc[\s_-]*switch|(?<![a-z0-9_])(?:(["'])workspace\1|workspace)\s*:\s*(?:(["'])(?:share|inherit|branch)\2|(?:share|inherit|branch)(?![a-z0-9_-]))|gpt_(?:spawn|fork|close)_agent|gpt-bridge|(?<![a-z0-9_])(?:post_message|read_board|swarm_wait|invoke_subagent|reasoningEffort)(?![a-z0-9_])/i,
  latexMathRe: /\$\$[\s\S]+?\$\$|\$(?!dw-[a-z0-9-]+\b[^$\r\n]*\$dw-[a-z0-9-]+)[^$`\r\n]+\$(?!(?:dw-[a-z0-9-]+|\d))/i,
  privateTelemetryRe: /(?<![\d.,])\d{2,}\s*(?:个)?\s*(?:历史|真实|实测)?\s*(?:会话|sessions?)(?![a-z0-9])|(?<![\d.,])\d{1,3}(?:,\d{3})+\s*(?:次)?\s*(?:历史|真实|实测|模型)?\s*(?:调用|calls?|请求|requests?)(?![a-z0-9])/i,
  bannedJargonRe: /(?:门禁|护栏|冻结|账本|统计口径|全量体检|闭环|抓手|赋能|高杠杆|看门狗|水位|兜底)/,
  jargonAdjacentRe: /(?:角色节拍|同层平切|核心瓶颈主刀|常规杂活|上下文预提纯|盘中追问答复|零信任本地复验|三节点集中调度)/,
  publicIdentifiers: new Set([
    'always_on',
    'edit_file',
    'write_file',
    'apply_patch',
    'write_domain',
    'backup_run_id',
    'CONTEXT_SUMMARY',
    'NOT_APPLICABLE',
    'PROPRIETARY_CREDITS',
  ]),
  privateArtifactOrRunRe: /(?<![A-Za-z0-9_])[a-z_][a-z0-9_-]*\.py(?![A-Za-z0-9_])|(?<![\d.,])\d+(?:,\d{3})*\s+(?:passed|failed)\b|(?<![\d.,])\d+(?:\.\d+)?\s*(?:小时|hours?)(?![a-z0-9])/i,
  snakeCaseIdentRe: /\b_+[a-z0-9][a-z0-9_]*\b|\b[a-z][a-z0-9]*_[a-z0-9_]+\b/gi,
};

function findGenericPrivateLeak(text) {
  const artifactMatch = text.match(STYLE_GUARDS.privateArtifactOrRunRe);
  if (artifactMatch) return artifactMatch[0];
  for (const match of text.matchAll(STYLE_GUARDS.snakeCaseIdentRe)) {
    const token = match[0];
    const trailing = text.slice(match.index + token.length);
    if (!STYLE_GUARDS.publicIdentifiers.has(token) || /^\.[\p{L}\p{N}_]+/u.test(trailing)) {
      return token;
    }
  }
  return null;
}

function assertStyleGuardsClean(targets, {
  checkVendor = true,
  checkProprietary = true,
  checkLatex = true,
  checkPrivateTelemetry = false,
  checkBannedJargon = false,
  checkJargonAdjacent = false,
  checkGenericPrivateLeak = false,
} = {}) {
  for (const [label, text] of targets) {
    if (checkVendor) assert.doesNotMatch(text, STYLE_GUARDS.vendorModelRe, `${label} must remain free of vendor/model names`);
    if (checkProprietary) assert.doesNotMatch(text, STYLE_GUARDS.proprietaryParamRe, `${label} must remain free of single-host proprietary parameters or tool names`);
    if (checkLatex) assert.doesNotMatch(text, STYLE_GUARDS.latexMathRe, `${label} must avoid raw LaTeX $...$/$$...$$ blocks`);
    if (checkPrivateTelemetry) assert.doesNotMatch(text, STYLE_GUARDS.privateTelemetryRe, `${label} must not embed private session telemetry counts`);
    if (checkBannedJargon) assert.doesNotMatch(text, STYLE_GUARDS.bannedJargonRe, `${label} must avoid banned broad jargon terms`);
    if (checkJargonAdjacent) assert.doesNotMatch(text, STYLE_GUARDS.jargonAdjacentRe, `${label} must use plain prose instead of jargon-adjacent shorthand`);
    if (checkGenericPrivateLeak) {
      const leak = findGenericPrivateLeak(text);
      assert.strictEqual(
        leak,
        null,
        `${label} must remain free of private module/field shapes or empirical run counts/durations (matched: ${leak})`,
      );
    }
  }
}

function selectBlock(text, startPattern, endPattern, label, { allowEOF = false, requireBodyAfterStart = false } = {}) {
  const lines = text.split(/\r?\n/);
  const starts = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (startPattern.test(lines[i])) starts.push(i);
  }
  assert.strictEqual(starts.length, 1, `expected unique start line for ${label}, found ${starts.length}`);
  let endIdx = -1;
  if (endPattern) {
    for (let i = starts[0] + 1; i < lines.length; i += 1) {
      if (endPattern.test(lines[i])) {
        endIdx = i;
        break;
      }
    }
  }
  if (endIdx === -1) {
    assert(allowEOF, `expected end boundary for ${label}`);
    endIdx = lines.length;
  }
  const block = lines.slice(starts[0], endIdx).join('\n');
  assert(block.trim().length > 0, `expected non-empty slice for ${label}`);
  if (requireBodyAfterStart) {
    const bodyAfterStart = lines.slice(starts[0] + 1, endIdx).join('\n');
    assert(bodyAfterStart.trim().length > 0, `expected non-empty body after header for ${label}`);
  }
  return block;
}

function selectUniqueLine(text, pattern, label) {
  const matches = text.split(/\r?\n/).filter((line) => pattern.test(line));
  assert.strictEqual(matches.length, 1, `expected unique line for ${label}, found ${matches.length}`);
  return matches[0];
}

function readRepoReleaseHistory() {
  const changelogPath = path.join(repoRoot, 'CHANGELOG.md');
  return fs.existsSync(changelogPath)
    ? fs.readFileSync(changelogPath, 'utf8')
    : fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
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
    'dw-delivery-pre-tool': { PreToolUse: [{ matcher: '^(?:write_file|edit_file|replace_file_content|multi_replace_file_content|exit_plan_mode|Write|Edit|MultiEdit|ExitPlanMode|apply_patch)$', hooks: [
      { type: 'command', command: 'node ./hooks/delivery-gate.js --host=antigravity --event=PreToolUse', timeout: 5 },
    ] }] },
    'dw-delivery-post-tool': { PostToolUse: [{ matcher: '^(?:read_file|view_file|Read|write_file|edit_file|replace_file_content|multi_replace_file_content|Write|Edit|MultiEdit|apply_patch)$', hooks: [
      { type: 'command', command: 'node ./hooks/delivery-gate.js --host=antigravity --event=PostToolUse', timeout: 5 },
    ] }] },
    'dw-delivery-stop': { Stop: [
      { type: 'command', command: 'node ./hooks/delivery-gate.js --host=antigravity --event=Stop', timeout: 10 },
    ] },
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
  if (parsePackageTestSkipFlag(process.env.DW_PACKAGE_TEST)) {
    if (isRepositoryCheckout) {
      unpackPublishedPlugin(makeHome());
      skipTest('DW_PACKAGE_TEST=1 skipped nested packaged npm test after archive verification');
    } else {
      skipTest('nested package test does not recursively repack itself', { pure: true });
    }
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
    timeout: 2400000,
    windowsHide: true,
  });
  assert.strictEqual(result.error, undefined, `packaged npm test timed out: ${result.error}`);
  const failureLines = (result.stdout || '')
    .split(/\r?\n/)
    .filter(line => /^(?:FAIL - |not ok |AssertionError|Error:|TEST_EXECUTION_ERROR:|SUITE_STOPPED:|LIFECYCLE_NOT_RUN:)/.test(line))
    .slice(0, 60)
    .join('\n');
  const details = [result.stderr, failureLines, result.stdout && result.stdout.slice(-4000)].filter(Boolean).join('\n--- stdout tail ---\n');
  assert.strictEqual(result.status, 0, details);
  assert.match(result.stdout, /\d+\/\d+ tests passed/);
  const packagedSkipLines = extractChildSkipLines(result.stdout, result.stderr);
  childSkipCount += packagedSkipLines.length;
  if (packagedSkipLines.length > 0) {
    console.log(`# packaged npm test forwarded ${packagedSkipLines.length} child skip notice(s):`);
    for (const line of packagedSkipLines) {
      console.log(`# child-skip: ${line}`);
    }
  } else {
    console.log('# packaged npm test reported 0 child skip notices');
  }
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
  assert.deepStrictEqual(Object.keys(hooks.hooks).sort(), ['PostToolUse', 'PreToolUse', 'SessionStart', 'Stop', 'UserPromptSubmit']);
  assert(!fs.existsSync(path.join(pluginRoot, 'hooks', 'subagent-context.js')),
    'deleted subagent-context.js must stay absent');

  if (!isRepositoryCheckout) {
    skipTest('repository allowlist and contributor guidance are not in the published package');
    return;
  }

  const agents = fs.readFileSync(path.join(repoRoot, 'AGENTS.md'), 'utf8');
  assert.match(agents, /SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, Stop/);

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
    skipTest('fake npm .cmd fixtures require Windows', { pure: true });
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
    skipTest('report failure fixture requires Windows', { pure: true });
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
    skipTest('Windows process-tree regression requires Windows', { pure: true });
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
  const env = hermeticHomeEnv(home, {
    PATH: `${bin}${path.delimiter}${process.env.PATH || ''}`,
  });
  const hadRepoMicrosoftDir = fs.existsSync(path.join(repoRoot, 'Microsoft'));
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
  if (!hadRepoMicrosoftDir) {
    assert.strictEqual(fs.existsSync(path.join(repoRoot, 'Microsoft')), false,
      'PowerShell test must not create Microsoft/ cache in repoRoot');
  }
});

test('check-updates reclaims a child after its CLI parent exits normally on Windows', () => {
  if (process.platform !== 'win32') {
    skipTest('detached-child regression requires Windows', { pure: true });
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

  const env = hermeticHomeEnv(home, {
    PATH: `${bin}${path.delimiter}${process.env.PATH || ''}`,
  });
  const hadRepoMicrosoftDir = fs.existsSync(path.join(repoRoot, 'Microsoft'));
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
  if (!hadRepoMicrosoftDir) {
    assert.strictEqual(fs.existsSync(path.join(repoRoot, 'Microsoft')), false,
      'PowerShell test must not create Microsoft/ cache in repoRoot');
  }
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
  assert(fs.existsSync(path.join(repoRoot, 'CHANGELOG.md')), 'expected root CHANGELOG.md');
  const changelogLinkRe = /(?<!!)\[[^\[\]\r\n]*[^\s\[\]][^\[\]\r\n]*\]\(\.\/CHANGELOG\.md\)/;
  assert.match(readme, changelogLinkRe, 'README.md must link to ./CHANGELOG.md with a non-empty label');
  for (const invalidLink of ['(./CHANGELOG.md)', '[](./CHANGELOG.md)', '[   ](./CHANGELOG.md)', '![CHANGELOG.md](./CHANGELOG.md)', '[\n](./CHANGELOG.md)']) {
    assert.doesNotMatch(`[README.md](./README.md) ${invalidLink}`, changelogLinkRe);
  }
  assert(Buffer.byteLength(readme, 'utf8') <= 12288, 'root README.md must stay <= 12288 UTF-8 bytes');
  const readmeDelivery = require('../skills/dw-tooling/scripts/check-delivery.js').checkDeliveryText(readme, {
    file: path.join(repoRoot, 'README.md'),
    strictWarn: true,
  });
  assert.strictEqual(readmeDelivery.ok, true, JSON.stringify(readmeDelivery));
});

test('documentation states evidence boundaries and manager entry points', () => {
  if (!isRepositoryCheckout) {
    skipTest('marketplace README is not part of the published package', { pure: true });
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

test('v3.19 collaboration scheduling, composite seats, and cache-TTL diagnosis stay vendor-neutral and jargon-free', () => {
  const collabSkill = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-collaboration', 'SKILL.md'), 'utf8');
  const ordinary = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-collaboration', 'references', 'ordinary-collaboration.md'), 'utf8');
  const diagnosis = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-diagnosis', 'SKILL.md'), 'utf8');
  const hub = fs.readFileSync(path.join(pluginRoot, 'skills', 'development-workflow', 'SKILL.md'), 'utf8');
  const changelog = fs.readFileSync(path.join(pluginRoot, 'skills', 'development-workflow', 'references', 'changelog.md'), 'utf8');
  const packageJson = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'package.json'), 'utf8'));

  assert.throws(
    () => selectBlock('### 3.19\n', /^### 3\.19$/, /^### /, 'empty-body-check', { allowEOF: true, requireBodyAfterStart: true }),
    /expected non-empty body after header/,
  );

  // R1: explicit (model, effort, write_domain) triple + on-demand activation + reverse regression on AGENTS.md
  for (const [label, text] of [['dw-collaboration/SKILL.md', collabSkill], ['ordinary-collaboration.md', ordinary]]) {
    assert(text.includes('(model, effort, write_domain)'), `${label} must require explicit (model, effort, write_domain)`);
    assert(text.includes('`read-only`'), `${label} must define explicit read-only write_domain value`);
    assert(text.includes('`AGENTS.md`'), `${label} must forbid storing multi-seat rosters in global AGENTS.md`);
  }
  assert.match(
    collabSkill,
    /reject missing \(`undefined`\), blank strings, empty collections \(`\[\]`\/`\{\}`\) and `null` \(numeric `0` is valid only when explicitly supported by the interface and matching requirements\)[\s\S]*verify write isolation before dispatch/i,
  );
  assert.match(collabSkill, /never omit parameters to rely on parent inheritance or default low-tier fallback/i);
  assert.match(collabSkill, /on-demand skill or self-contained kickoff prompt[\s\S]*shared-board and plain-subagent fallback/i);
  assert.match(ordinary, /拒绝缺失（`undefined`）、空字符串\/纯空白、空集合（`\[\]`\/`\{\}`）与 `null`[\s\S]*派发前核实写隔离/);
  assert.match(ordinary, /严禁省略参数依赖父会话继承或默认低档回退/);
  assert.match(ordinary, /按需技能文件或自包含启动提示词[\s\S]*共享看板集群与普通子代理双模式回退[\s\S]*不写入全局常驻 `AGENTS\.md`/);
  assert(
    !ordinary.includes('将团队规范写入项目 `AGENTS.md` 持续约束'),
    'ordinary-collaboration.md must remove stale global AGENTS.md team-roster rule',
  );

  // R2: prompt-cache retention T_ttl vs inter-call interval Δt + A06 boundary & fallback
  for (const [label, text] of [['dw-collaboration/SKILL.md', collabSkill], ['ordinary-collaboration.md', ordinary]]) {
    assert(text.includes('`T_ttl`'), `${label} must define T_ttl`);
    assert(text.includes('`Δt < T_ttl`'), `${label} must bound sprint seats to Δt < T_ttl`);
    assert(text.includes('`Δt >= T_ttl`'), `${label} must address Δt >= T_ttl boundary`);
    assert(text.includes('`monitor`'), `${label} must exclude monitor from short-T_ttl sprint models`);
  }
  assert.match(collabSkill, /never assume cache hits when `Δt >= T_ttl` or `T_ttl` is unknown/i);
  assert.match(collabSkill, /has idled at or beyond `T_ttl`[\s\S]*switch it in place to a long-`T_ttl` model only when authorized and the host preserves conversation history/i);
  assert.match(collabSkill, /resume via handoff materials or budget for uncached input[\s\S]*never silently alter the root session model/i);
  assert.match(ordinary, /当 `Δt >= T_ttl` 或 `T_ttl` 未知时不得假定缓存命中/);
  assert.match(ordinary, /仅在已获授权且宿主支持保留对话历史时，先原地切换为长 `T_ttl` 模型并核实实际生效结果/);
  assert.match(ordinary, /改用交接材料续接或按未缓存输入计成本，绝不擅自改选根会话模型或违反用户指定限制/);

  // R3: execution-tier profiles + 1-Strike horizontal reassignment + 2-Strike stop & escalate (A05)
  for (const [label, text] of [['dw-collaboration/SKILL.md', collabSkill], ['ordinary-collaboration.md', ordinary]]) {
    assert(text.includes('`file:symbol`'), `${label} must require file:symbol call-chain tracing`);
    assert(text.includes('`1-Strike`'), `${label} must define 1-Strike rule`);
    assert(text.includes('`2-Strike`'), `${label} must define 2-Strike rule`);
  }
  assert.match(collabSkill, /compressed fast-converging models[\s\S]*thorough steady models/i);
  assert.match(collabSkill, /excluding expected TDD failing tests and successful reproductions[\s\S]*confirm the original seat released write ownership[\s\S]*reassign horizontally/i);
  assert.match(collabSkill, /`2-Strike`[\s\S]*stop retrying, preserve evidence and escalate to root/i);
  assert.match(collabSkill, /Neither execution profile replaces formal mid- or high-tier independent 3C verification/i);
  assert.match(ordinary, /压缩快敛型与详尽稳健型/);
  assert.match(ordinary, /仅将执行者非预期失误计入 `1-Strike`（排除 TDD 预期失败测试与成功复现问题）[\s\S]*先确认原执行者已释放写入权[\s\S]*同层改派/);
  assert.match(ordinary, /`2-Strike`[\s\S]*一律先停止重试、保留证据并上报根会话，由根会话决定是否跨层升级/);
  assert.match(ordinary, /均不替代中层或高层的正式独立三 C 复核/);

  // R4: dual-layer Carrier-Kernel Composite Seat (A04, A07, A10)
  for (const [label, text] of [['dw-collaboration/SKILL.md', collabSkill], ['ordinary-collaboration.md', ordinary]]) {
    assert(text.includes('Carrier-Kernel Composite Seat'), `${label} must name Carrier-Kernel Composite Seat`);
    assert(text.includes('(model, effort)'), `${label} must require explicit dual-layer (model, effort)`);
    assert(text.includes('`file:line`'), `${label} must require local file:line verification`);
    assert(text.includes('`cwd`'), `${label} must require writable kernel cwd binding`);
    assert(text.includes('`[done]`'), `${label} must regulate pre-[done] handle closure`);
  }
  assert.strictEqual(
    (ordinary.match(/Carrier-Kernel Composite Seat/g) || []).length,
    1,
    'ordinary-collaboration.md should introduce Carrier-Kernel Composite Seat only on first mention',
  );
  assert.match(collabSkill, /never block the root coordinator synchronously inside its own turn/i);
  const collabCompositeLine = selectUniqueLine(collabSkill, /Carrier-Kernel Composite Seat/, 'dw-collaboration composite seat line');
  assert.match(
    collabCompositeLine,
    /verify cited `file:line` claims against the identified candidate, and run builds or tests only when relevant, authorized and supported by an isolated execution environment after confirming external writes have stopped \(for read-only reviews, record checked evidence and unperformed checks/i,
  );
  assert.match(collabCompositeLine, /When the host lacks an independent carrier seat or required capability, use an authorized native task or report the unverified\/restricted portion instead/i);
  assert.match(collabCompositeLine, /before reporting `\[done\]` \(a status message, not acceptance proof\)[\s\S]*explicitly close the external session handle[\s\S]*verify execution stopped and write ownership is released/i);
  assert.match(
    collabCompositeLine,
    /Separate closing an active handle from retaining a recoverable task record[\s\S]*re-verify task identity, version, permissions, `write_domain` and actual settings[\s\S]*when switching from `read-only` to writable or changing `write_domain`, never inherit prior read-only exemptions, re-verifying exclusive isolated directory binding and write-lock status for the new `write_domain`/i,
  );
  assert.match(ordinary, /^### 跨运行时双层复合席位（Carrier-Kernel Composite Seat）$/m);
  assert.match(ordinary, /若宿主不具备独立载体席位或所需能力，则改用已获授权的原生任务，或明确报告受限与未执行部分/);
  assert.match(ordinary, /派发前整理必要背景[\s\S]*执行期间答复问题与同步接口[\s\S]*独立核实外部结果与隔离写域绑定[\s\S]*汇报前显式关闭外部会话句柄与状态分离/);
  const ordinaryCompositeVerifyLine = selectUniqueLine(ordinary, /独立核实外部结果与隔离写域绑定/, 'ordinary composite verify line');
  assert.match(
    ordinaryCompositeVerifyLine,
    /亲自核实其引用的 `file:line` 与受测版本；仅在任务需要、已获授权且具备相应隔离条件时，才在确认外部写入已停止后于独占隔离目录实跑构建与测试（纯只读审查记录已核实依据与未执行检查）/,
  );
  const ordinaryCompositeCloseLine = selectUniqueLine(ordinary, /汇报前显式关闭外部会话句柄与状态分离/, 'ordinary composite close line');
  assert.match(ordinaryCompositeCloseLine, /`\[done\]` 仅为状态消息，不构成验收证明/);
  assert.match(
    ordinaryCompositeCloseLine,
    /区分“关闭活跃句柄”与“保留可恢复任务记录”[\s\S]*续接前重核任务身份、版本、权限、写域与实际参数；跨轮由 `read-only` 切换为可写或变更 `write_domain` 时，不得沿用先前只读豁免，须按新 `write_domain` 重新核实独占隔离目录绑定与写锁状态/,
  );

  // R5: cross-family verification & scarce quota three stages (A05, NC-05)
  for (const [label, text] of [['dw-collaboration/SKILL.md', collabSkill], ['ordinary-collaboration.md', ordinary]]) {
    assert(text.includes('`K = 1`'), `${label} must set default scarce concurrency K = 1`);
    assert(text.includes('`K <= 2`'), `${label} must cap orthogonal scarce concurrency at K <= 2`);
  }
  const collabScarceLine = selectUniqueLine(collabSkill, /When multiple model families are available/, 'dw-collaboration scarce pool line');
  assert.match(collabScarceLine, /cross-family challenge and 3C final review/i);
  assert.match(
    collabScarceLine,
    /re-verifying task identity, version, permissions, `write_domain` and actual settings before resuming; when switching from `read-only` to writable or changing `write_domain`, never inherit prior read-only exemptions—re-verify exclusive isolated directory binding and write-lock status for the new `write_domain`/i,
  );
  assert.match(collabScarceLine, /no member that participated in implementation may independently conduct final verification of its own work/i);
  const collabQuotaLine = selectUniqueLine(collabSkill, /If quota runs out/, 'dw-collaboration quota line');
  assert.match(collabQuotaLine, /when authorized and supported by the host/i);
  const collabRecoverLine = selectUniqueLine(collabSkill, /Recover in order\./, 'dw-collaboration recovery line');
  assert.match(collabRecoverLine, /revive existing `stopped` workers by `@name` on shared boards \(or by native task\/member identifier when supported\)/i);
  assert.match(ordinary, /^### 跨家族交叉验真与稀缺池三个阶段的配额安排$/m);
  assert.match(ordinary, /参与实现的成员不得独立终审自身成果，首轮独立复核不得继承实现讨论或其他复核者的结论/);
  assert.match(ordinary, /充裕主力池[\s\S]*三个阶段[\s\S]*方案与算法压力测试[\s\S]*已获写权的执行角色负责解决最难的核心问题[\s\S]*跨家族盲区终审/);
  const ordinaryScarceResumeLine = selectUniqueLine(ordinary, /通过持久任务键续接原会话或热前缀线程分叉复用提示词缓存/, 'ordinary scarce resume line');
  assert.match(
    ordinaryScarceResumeLine,
    /续接前重核任务身份、版本、权限、写域与实际参数；跨轮由 `read-only` 切换为可写或变更 `write_domain` 时，不得沿用先前只读豁免，须按新 `write_domain` 重新核实独占隔离目录绑定与写锁状态/,
  );

  // R6A: capability-conditional fork, three-state probe, three fake-test anti-patterns, peer-to-peer comms (A07, A08)
  for (const [label, text] of [['dw-collaboration/SKILL.md', collabSkill], ['ordinary-collaboration.md', ordinary]]) {
    for (const token of ['`fork`', '`REPRODUCED`', '`BLOCKED_BY_GUARD`', '`UNVERIFIED`', '`sleep`', '`@name`', '`#seq`']) {
      assert(text.includes(token), `${label} missing required token ${token}`);
    }
  }
  assert.match(collabSkill, /if the host supports `fork`[\s\S]*otherwise provide each seat the same concise shared background separately/i);
  assert.match(collabSkill, /three fake-test anti-patterns: mirror tautological assertions, distorted stub self-verification and brittle fixed-`sleep` timing assertions/i);
  assert.match(collabSkill, /`BLOCKED_BY_GUARD` \(only with evidence that an intended guard blocked the target behavior, never for timeouts or environment failures\)/i);
  assert.match(collabSkill, /for plain subagents use native task identifiers and parent–child receipts/i);
  assert.match(ordinary, /若宿主支持 `fork`[\s\S]*若宿主不支持 `fork`/);
  assert.match(ordinary, /三类假测试反模式：镜像同源断言、失真替身自证与脆弱固定 `sleep` 时序断言/);
  assert.match(ordinary, /`BLOCKED_BY_GUARD`（须有证据证明预期防护阻断了目标行为，超时或环境故障不得归入此态）[\s\S]*与未执行时的受限态（`UNVERIFIED`\/`BLOCKED`）及紫队最终定级保持分离/);
  assert.match(ordinary, /普通子代理通道则使用宿主原生的任务标识与父子回执/);

  // R6B: dw-diagnosis cache-TTL Δt bucketing & B5 tri-state invariants (A01, A02)
  for (const token of [
    '`N`',
    '`R`',
    '`cache_read_tokens`',
    '`N = input_tokens`',
    '`N = input_tokens + cache_read_tokens`',
    '`undefined`',
    '`null`',
    '`""`',
    '`[]`',
    '`{}`',
    '`N = R = 0`',
    '`R > N`',
    '`ΣR / ΣN`',
    '`R = 0`',
    '`Δt`',
    '`[0, 30]`',
    '`(30, 90]`',
    '`(90, 120]`',
    '`(120, 180]`',
    '`(180, 300]`',
    '`(300, +∞)`',
    '`T_ttl`',
    '[dw-collaboration](../dw-collaboration/SKILL.md)',
  ]) {
    assert(diagnosis.includes(token), `dw-diagnosis/SKILL.md missing cache-diagnosis token ${token}`);
  }
  const diagFormulaLine = selectUniqueLine(diagnosis, /排查提示词缓存异常时/, 'dw-diagnosis formula line');
  assert.match(
    diagFormulaLine,
    /仅当 `input_tokens` 已覆盖全部输入组成项（含 `cache_read_tokens` 及其他未另列的输入项）时直接取 `N = input_tokens`；若接口将缓存创建量等其他输入项另列且未计入 `input_tokens`，按定义各补计一次；若各项分列，按接口定义将互不重叠的未缓存 `input_tokens`、`cache_read_tokens` 与另列的缓存创建量各计一次（不含另列缓存创建量时即为 `N = input_tokens \+ cache_read_tokens`）。无法确定字段关系时保留未知/,
  );
  const diagAnomalyLine = selectUniqueLine(diagnosis, /必需字段缺失（`undefined`）标为未知/, 'dw-diagnosis anomaly line');
  assert.match(diagAnomalyLine, /必需字段缺失（`undefined`）标为未知；空值（`null`、`""`、`\[\]`、`\{\}`）或已确认 `N = R = 0` 标为不适用；布尔值、负数、非有限值、非整数或 `R > N` 记录为数据异常/);
  const diagRatioLine = selectUniqueLine(diagnosis, /按 `ΣR \/ ΣN` 计算/, 'dw-diagnosis ratio line');
  assert.match(
    diagRatioLine,
    /对满足 `N > 0` 且 `0 ≤ R ≤ N` 的请求，按 `ΣR \/ ΣN` 计算缓存读取占输入总量的比例，按 `R = 0` 的有效请求数除以有效请求总数计算零缓存请求比例（实测 `R = 0` 为有效观测）。两项统计均列出样本数，分母为零时标为不适用/,
  );
  const diagSequenceLine = selectUniqueLine(diagnosis, /在同一服务范围、模型及版本、会话或任务分支及可区分的调用序列内/, 'dw-diagnosis sequence line');
  assert.match(
    diagSequenceLine,
    /优先取上一轮调用结束至本轮调用开始的空闲间隔（日志仅记录单时间戳时，仅在确认为请求开始时间时按开始间隔换算并注明差异，结束时间或异步采集时间不得直接替代，无法可靠换算时单列）/,
  );
  assert.match(
    diagSequenceLine,
    /保留完整任务事件顺序，先算间隔再筛选用量有效请求；不同并发序列不得互作前序调用；缺少可靠关联标识、时序不明、调用重叠或出现负值及非有限 `Δt`（如时钟回拨）时单列，不计入非负区间/,
  );
  assert.match(diagnosis, /首轮调用单列，不将缺少前序记录的请求计入首个区间/);
  assert.match(diagnosis, /首轮启动、跨模型交替、定时巡检或消息等待后唤醒、外部长耗时调用返回/);
  assert.match(diagnosis, /证据不足时保留其他解释/);

  // Version surfaces, slices, and scoped vendor-neutral / anti-jargon regression guards (NC-01, NC-08, NC-10)
  const hubChangelogLinkLine = selectUniqueLine(hub, /完整历史变更记录见/, 'hub changelog link line');
  const hubV319Row = selectUniqueLine(hub, /^\| 3\.19 \|/, 'hub v3.19 table row');
  for (const token of ['(model, effort, write_domain)', '`T_ttl`', '`1-Strike`', '`dw-diagnosis`', '`Δt`']) {
    assert(hubV319Row.includes(token), `hub v3.19 row missing summary token ${token}`);
  }
  const changelogV319 = selectBlock(changelog, /^### 3\.19$/, /^### /, 'changelog 3.19 section', {
    allowEOF: true,
    requireBodyAfterStart: true,
  });
  const changelogReleaseMatch = changelogV319.match(/插件发布版\s+(\d+\.\d+\.\d+)/);
  assert(changelogReleaseMatch, 'changelog 3.19 must record its initial plugin release version');
  const v319InitialRelease = changelogReleaseMatch[1];
  for (const token of ['(model, effort, write_domain)', '`T_ttl`', '`1-Strike`', '六个互斥区间', '`[0, 30]`', '`(300, +∞)`', '纯只读审查记录已核实依据与未执行检查']) {
    assert(changelogV319.includes(token), `changelog 3.19 section missing token ${token}`);
  }
  assert(!changelogV319.includes('六个左开右闭'), 'changelog 3.19 must not mislabel closed/open end intervals as left-open right-closed');

  const vendorScopedTargets = [
    ['dw-collaboration/SKILL.md', collabSkill],
    ['ordinary-collaboration.md', ordinary],
    ['dw-diagnosis/SKILL.md', diagnosis],
    ['development-workflow/SKILL.md (L133 changelog link)', hubChangelogLinkLine],
    ['development-workflow/SKILL.md (3.19 row)', hubV319Row],
    ['changelog.md (3.19)', changelogV319],
  ];

  const jargonScopedTargets = [
    ['dw-collaboration/SKILL.md', collabSkill],
    ['dw-diagnosis/SKILL.md', diagnosis],
    ['ordinary-collaboration.md (2A)', selectUniqueLine(ordinary, /禁止重复写入与跨阶段退回单人/, 'ordinary 2A line')],
    ['ordinary-collaboration.md (2B)', selectUniqueLine(ordinary, /\(model, effort, write_domain\)/, 'ordinary 2B line')],
    ['ordinary-collaboration.md (L51)', selectUniqueLine(ordinary, /巡检下放与配额平滑回退/, 'ordinary L51 line')],
    ['ordinary-collaboration.md (2C)', selectBlock(ordinary, /提示词缓存留存时长/, /^## 工作包与依赖$/, 'ordinary 2C block')],
    ['ordinary-collaboration.md (2D)', selectBlock(ordinary, /共享复杂背景的热前缀/, /^## 消息和等待$/, 'ordinary 2D block')],
    ['ordinary-collaboration.md (2E)', selectBlock(ordinary, /在共享留言板通道中/, /^### 同树实时编排与跨顶层会话异步交接的双层边界$/, 'ordinary 2E block')],
    ['ordinary-collaboration.md (L101)', selectUniqueLine(ordinary, /团队名册与成员唤醒/, 'ordinary L101 line')],
    ['ordinary-collaboration.md (2F-116)', selectUniqueLine(ordinary, /红队：正交破壁组/, 'ordinary 2F L116 line')],
    ['ordinary-collaboration.md (2F-124)', selectUniqueLine(ordinary, /复现证据优先与统一分级/, 'ordinary 2F L124 line')],
    ['development-workflow/SKILL.md (L133 changelog link)', hubChangelogLinkLine],
    ['development-workflow/SKILL.md (3.19 row)', hubV319Row],
    ['changelog.md (3.19)', changelogV319],
  ];

  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const readmeV319StartRe = new RegExp(`^\\*\\*development-workflow ${escapeRe(v319InitialRelease)}\\*\\*`);
  const readmeNextPluginRe = /^\*\*[^\s*]+ \d+\.\d+\.\d+\*\*/;
  const v319TokenRe = /\bv3\.19(?![.\d])/;
  assert(v319TokenRe.test('v3.19）') && !v319TokenRe.test('v3.190 v3.19.1'));

  // Guard against future same-methodology patch bumps (e.g. 5.16.2 v3.19) and next-methodology references (v3.20 inheriting v3.19), across CRLF & LF.
  for (const [fixtureLabel, newline, upperHeader] of [
    ['same-methodology patch bump (CRLF)', '\r\n', '**development-workflow 5.16.2**（方法论总纲 [development-workflow](./plugins/development-workflow/skills/development-workflow/SKILL.md) v3.19）：'],
    ['next-methodology referencing v3.19 (LF)', '\n', '**development-workflow 5.17.0**（方法论总纲 [development-workflow](./plugins/development-workflow/skills/development-workflow/SKILL.md) v3.20，继承 v3.19）：'],
  ]) {
    const fixture = [
      upperHeader,
      '- 新增 Antigravity / Codex 常规条目。',
      '',
      `**development-workflow ${v319InitialRelease}**（方法论总纲 [development-workflow](./plugins/development-workflow/skills/development-workflow/SKILL.md) v3.19）：`,
      '- 历史 v3.19 条目正文。',
      '',
      '**gpt-bridge 4.2.0**：不相关条目。',
    ].join(newline);
    const fixtureSlice = selectBlock(fixture, readmeV319StartRe, readmeNextPluginRe, fixtureLabel, {
      requireBodyAfterStart: true,
    });
    assert(v319TokenRe.test(fixtureSlice.split(/\r?\n/)[0]), `${fixtureLabel} header must retain exact v3.19 token`);
    assert(
      fixtureSlice.includes('历史 v3.19 条目正文') && !fixtureSlice.includes('Antigravity') && !fixtureSlice.includes('gpt-bridge'),
      `${fixtureLabel} must isolate the exact ${v319InitialRelease} v3.19 release note`,
    );
  }

  if (isRepositoryCheckout) {
    const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
    const releaseHistory = readRepoReleaseHistory();
    const dwTableRow = selectUniqueLine(
      readme,
      /^\|\s*\[development-workflow\]\(\.\/plugins\/development-workflow\/\)\s*\|/,
      'README plugin table row for development-workflow',
    );
    const dwTableCells = dwTableRow.split('|').map((cell) => cell.trim());
    assert.strictEqual(
      dwTableCells[2],
      packageJson.version,
      `README plugin table version cell (${dwTableCells[2]}) must equal package.json (${packageJson.version})`,
    );
    const readmeReleaseBlock = selectBlock(
      releaseHistory,
      readmeV319StartRe,
      readmeNextPluginRe,
      `README.md release note for development-workflow ${v319InitialRelease} (v3.19)`,
      { requireBodyAfterStart: true },
    );
    assert(v319TokenRe.test(readmeReleaseBlock.split(/\r?\n/)[0]), 'README v3.19 release note header must reference exact v3.19');
    assert(readmeReleaseBlock.includes('(model, effort, write_domain)'), 'README release note must mention explicit triple');
    assert(readmeReleaseBlock.includes('`T_ttl`'), 'README release note must mention T_ttl');
    assert(readmeReleaseBlock.includes('纯只读审查记录已核实依据与未执行检查'), 'README release note must preserve read-only review boundary');
    assert(readmeReleaseBlock.includes('`[0, 30]`') && readmeReleaseBlock.includes('`(300, +∞)`'), 'README release note must mention Δt interval bounds');
    assert(
      readmeReleaseBlock.includes('本次保留现有技能 ID、路由与脚本接口。真实宿主激活验证继续暂缓。'),
      'README release note must state accurate interface retention and deferred host verification',
    );
    vendorScopedTargets.push([`README.md (${v319InitialRelease} / v3.19)`, readmeReleaseBlock]);
    jargonScopedTargets.push([`README.md (${v319InitialRelease} / v3.19)`, readmeReleaseBlock]);
  } else {
    skipTest('README v3.19 release slice check skipped outside repository checkout');
  }

  const { vendorModelRe, proprietaryParamRe, latexMathRe, privateTelemetryRe } = STYLE_GUARDS;

  // Verify negative-guard regex precision using synthetic fixtures only (NC-07, NC-11).
  for (const leakSample of ['gpt4', 'gpt4o', 'claude3', 'claude3opus', 'gemini4', 'qwen', 'llama', 'sonnet', 'opus', 'grok']) {
    assert(vendorModelRe.test(`use ${leakSample} here`), `vendorModelRe should catch ${leakSample}`);
  }
  assert(!vendorModelRe.test('isolated console solution absolute resolve'));
  for (const propSample of ['CC Switch', '{"workspace":"share"}', "{'workspace':'inherit'}", 'workspace: "branch"', 'post_message', 'read_board', 'swarm_wait', 'invoke_subagent', 'reasoningEffort']) {
    assert(proprietaryParamRe.test(`call ${propSample} now`), `proprietaryParamRe should catch ${propSample}`);
  }
  assert(!proprietaryParamRe.test('workspace: shared, workspace: share-code, and myworkspace: inherit'));
  for (const mathSample of ['$T_ttl$', '$\\Delta t$', '$$R / N$$', '$dw-a + 1$', '$x$ms']) {
    assert(latexMathRe.test(mathSample), `latexMathRe should catch ${mathSample}`);
  }
  assert(!latexMathRe.test('Run $dw-diagnosis and $dw-collaboration together'));
  assert(!latexMathRe.test('Run `$dw-diagnosis` and `$dw-collaboration` together'));
  assert(!latexMathRe.test('budget $5 to $10'));
  for (const syntheticTelemetry of ['412 个会话', '120 sessions', '19,840 次调用', '12,500 calls']) {
    assert(privateTelemetryRe.test(syntheticTelemetry), `privateTelemetryRe should catch synthetic ${syntheticTelemetry}`);
  }
  assert(!privateTelemetryRe.test('latency 120 ms, ratio 0.125, total 5,000 items, 100% pass'));

  assertStyleGuardsClean(vendorScopedTargets, { checkPrivateTelemetry: true });
  assertStyleGuardsClean(jargonScopedTargets, {
    checkVendor: false,
    checkProprietary: false,
    checkLatex: false,
    checkBannedJargon: true,
    checkJargonAdjacent: true,
  });
});

test('v3.20 anti-drift, blast-radius sweep, fidelity, and wrap-up gates stay vendor-neutral, de-correlated, and jargon-free', () => {
  const collabSkill = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-collaboration', 'SKILL.md'), 'utf8');
  const ordinary = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-collaboration', 'references', 'ordinary-collaboration.md'), 'utf8');
  const planning = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-planning', 'SKILL.md'), 'utf8');
  const diagnosis = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-diagnosis', 'SKILL.md'), 'utf8');
  const implementation = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-implementation', 'SKILL.md'), 'utf8');
  const debugging = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-debugging', 'SKILL.md'), 'utf8');
  const verification = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-verification', 'SKILL.md'), 'utf8');
  const fidelity = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-verification', 'references', 'experimental-and-fidelity-audit.md'), 'utf8');
  const optimization = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-optimization', 'SKILL.md'), 'utf8');
  const wrapup = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-wrapup', 'SKILL.md'), 'utf8');
  const writing = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-writing', 'SKILL.md'), 'utf8');
  const handoff = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-handoff', 'SKILL.md'), 'utf8');
  const interaction = fs.readFileSync(path.join(pluginRoot, 'skills', 'dw-interaction', 'SKILL.md'), 'utf8');
  const alwaysOnRule = fs.readFileSync(path.join(pluginRoot, 'rules', 'development-workflow.md'), 'utf8');
  const hub = fs.readFileSync(path.join(pluginRoot, 'skills', 'development-workflow', 'SKILL.md'), 'utf8');
  const changelog = fs.readFileSync(path.join(pluginRoot, 'skills', 'development-workflow', 'references', 'changelog.md'), 'utf8');
  const packageJson = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'package.json'), 'utf8'));

  // Verify child-skip extraction & safe prefixing never trip test-runner.js:91 bare-marker regex
  const sampleChildSkips = extractChildSkipLines(
    'ok - a\n# SKIP parent reason\nSKIP_NOT_APPLICABLE:windows-only\n  # SKIP indented ignored\n',
    'SKIP_NOT_APPLICABLE:stderr-case\n',
  );
  assert.deepStrictEqual(sampleChildSkips, [
    '# SKIP parent reason',
    'SKIP_NOT_APPLICABLE:windows-only',
    'SKIP_NOT_APPLICABLE:stderr-case',
  ]);
  const runnerSkipMarkerRe = /(?:^|\r?\n)(?:SKIP_NOT_APPLICABLE:|# SKIP )/;
  const formattedChildSkipBlock = sampleChildSkips.map(line => `# child-skip: ${line}`).join('\n');
  assert(!runnerSkipMarkerRe.test(formattedChildSkipBlock), 'prefixed child-skip lines must never trigger test-runner.js bare skip detection');

  // Verify DW_PACKAGE_TEST strict boolean parser, 4-state outcome stats, and unique retained test name guard (C320-06, C320-11)
  assert.strictEqual(parsePackageTestSkipFlag(undefined), false);
  assert.strictEqual(parsePackageTestSkipFlag(''), false);
  assert.strictEqual(parsePackageTestSkipFlag('0'), false);
  assert.strictEqual(parsePackageTestSkipFlag('1'), true);
  for (const invalidFlag of ['false', 'yes', '2', 'true', ' 1 ']) {
    assert.throws(() => parsePackageTestSkipFlag(invalidFlag), /Invalid DW_PACKAGE_TEST value/);
  }

  const pureSkipOnly = createRunStats();
  assert.strictEqual(recordTestOutcome(pureSkipOnly, { failed: false, skips: 1, pureSkip: true, childSkips: 0 }), 'pure-skip');
  assert.strictEqual(
    formatRunSummary(pureSkipOnly),
    '0/1 tests passed (complete: 0, partial-with-skips: 0, pure-skips: 1, skips: 1, child-skips: 0)',
  );

  const childSkipOnly = createRunStats();
  assert.strictEqual(recordTestOutcome(childSkipOnly, { failed: false, skips: 0, pureSkip: false, childSkips: 2 }), 'partial-with-skips');
  assert.strictEqual(
    formatRunSummary(childSkipOnly),
    '0/1 tests passed (complete: 0, partial-with-skips: 1, pure-skips: 0, skips: 0, child-skips: 2)',
  );

  const statsFixture = createRunStats();
  assert.strictEqual(recordTestOutcome(statsFixture, { failed: false, skips: 0, pureSkip: false, childSkips: 0 }), 'complete');
  assert.strictEqual(recordTestOutcome(statsFixture, { failed: false, skips: 1, pureSkip: false, childSkips: 0 }), 'partial-with-skips');
  assert.strictEqual(recordTestOutcome(statsFixture, { failed: false, skips: 1, pureSkip: true, childSkips: 0 }), 'pure-skip');
  assert.strictEqual(recordTestOutcome(statsFixture, { failed: false, skips: 0, pureSkip: false, childSkips: 2 }), 'partial-with-skips');
  assert.strictEqual(recordTestOutcome(statsFixture, { failed: true, skips: 1, pureSkip: false, childSkips: 0 }), 'failed');
  assert.deepStrictEqual(statsFixture, {
    total: 5,
    passed: 1,
    complete: 1,
    partialWithSkips: 2,
    pureSkips: 1,
    failed: 1,
    skips: 3,
    childSkips: 2,
  });
  const formattedFixture = formatRunSummary(statsFixture);
  assert.match(formattedFixture, /\d+\/\d+ tests passed/);
  assert.strictEqual(
    formattedFixture,
    '1/5 tests passed (complete: 1, partial-with-skips: 2, pure-skips: 1, skips: 3, child-skips: 2)',
  );

  assertUniqueRetainedTests(['a', 'b', 'c'], new Set(['a', 'b']));
  assert.throws(() => assertUniqueRetainedTests(['a', 'a', 'b'], new Set(['a', 'b'])), /found 2: a/);
  assert.throws(() => assertUniqueRetainedTests(['a'], new Set(['a', 'b'])), /found 0: b/);

  // 0. Upstream dw-planning & dw-diagnosis synchronization (V320-08, C320-04)
  const planningAntiDriftLine = selectUniqueLine(
    planning,
    /变更跨 `>= 2` 个模块，或触及共享契约、协议、状态机、编解码、比较或阈值方向/,
    'dw-planning v3.20 upstream review & sibling-path line',
  );
  assert.match(planningAntiDriftLine, /前置安排适用的独立审查（多模型家族可用或已约定跨家族审查时须取得跨家族独立 `CLEAR`）[\s\S]*四类兄弟路径排查清单[\s\S]*风险分级绝不豁免该要求/);
  const diagnosisSiblingLine = selectUniqueLine(
    diagnosis,
    /定位根因时同步排查同构调用方与四类兄弟路径/,
    'dw-diagnosis v3.20 sibling-path triage line',
  );
  assert.match(diagnosisSiblingLine, /离线与实时或异步[\s\S]*主路径与降级回退[\s\S]*`NaN`\/`Inf`\/`bool`[\s\S]*状态提交与序列化顺序[\s\S]*\.\.\/dw-debugging\/SKILL\.md/);

  // 1. dw-collaboration & ordinary-collaboration: no silent solo downgrade, mandatory independent review triggers, cross-family vs same-family boundary (C320-04), write_domain stop, handle & workspace cleanup
  const collabAntiDriftLine = selectUniqueLine(
    collabSkill,
    /never silently downgrade to solo self-editing or self-review/i,
    'dw-collaboration v3.20 anti-drift line',
  );
  assert.match(collabAntiDriftLine, /risk scaling adjusts review depth only and never exempts mandatory independent review triggers/i);
  assert.match(collabAntiDriftLine, /`?>=\s*2`?\s*modules/i);
  assert.match(collabAntiDriftLine, /merge.*tag.*push/i);
  assert.match(collabAntiDriftLine, /shared contracts.*protocols.*state machines.*codecs.*comparison\/threshold directions.*default presets.*billing\/evaluation definitions/i);
  assert.match(collabAntiDriftLine, /require cross-family independent `CLEAR` whenever multiple model families are available or cross-family review is agreed/i);
  assert.match(collabAntiDriftLine, /explicit user approval before departing from agreed staffing/i);
  assert.match(collabAntiDriftLine, /does not waive testing, independent review, or push authorization/i);
  assert.match(collabAntiDriftLine, /HOLD[\s\S]*UNVERIFIED[\s\S]*isolated same-family review may provide supplementary evidence only and cannot substitute for an explicitly required cross-family `CLEAR`[\s\S]*self-review never counts as `CLEAR`/i);
  assert.match(collabAntiDriftLine, /stop and request scope expansion before editing outside assigned `write_domain`/i);
  assert.match(collabAntiDriftLine, /close external handles each turn/i);
  assert.match(collabAntiDriftLine, /verify ownership, merge state, uncommitted unique edits, and destructive Git authorization/i);

  const ordinaryAntiDriftLine = selectUniqueLine(
    ordinary,
    /^\-\s+\*\*禁静默降级单兵与独立审查准出条件\*\*/,
    'ordinary-collaboration v3.20 anti-drift line',
  );
  assert.match(ordinaryAntiDriftLine, /风险分级仅调节合资格任务的审查深度，绝不豁免强制独立审查触发条件/);
  assert.match(ordinaryAntiDriftLine, />=\s*2/);
  assert.match(ordinaryAntiDriftLine, /`merge`.*`tag`.*`push`/);
  assert.match(ordinaryAntiDriftLine, /多模型家族可用或已约定跨家族审查时须取得跨家族独立 `CLEAR`/);
  assert.match(ordinaryAntiDriftLine, /用户同意调整编制不等于同意跳过测试、独立复核或远端推送/);
  assert.match(ordinaryAntiDriftLine, /`HOLD`[\s\S]*`UNVERIFIED`[\s\S]*单家族隔离复核在未满足跨家族要求时仅作补充证据、不替代显式要求的跨家族 `CLEAR`[\s\S]*自审绝不视作 `CLEAR`/);
  assert.match(ordinaryAntiDriftLine, /越出已分配 `write_domain`[\s\S]*停手/);
  assert.match(ordinaryAntiDriftLine, /外部桥接句柄须逐轮显式关闭/);
  assert.match(ordinaryAntiDriftLine, /回收前先核实任务归属、合入状态、未提交独有改动与既有破坏性 Git 命令授权/);

  // 2. dw-implementation: anti-hollow tests, five-state data invariant, HOLD / scope-narrowing prohibition
  const implRealExecLine = selectUniqueLine(implementation, /\*\*真实执行\*\*/, 'dw-implementation real execution line');
  const implRealStateLine = selectUniqueLine(implementation, /\*\*真实入态\*\*/, 'dw-implementation real state entry line');
  const implExactBoundaryLine = selectUniqueLine(implementation, /\*\*精确边界与真线字节反序列化\*\*/, 'dw-implementation exact boundary & wire deserialization line');
  const implFiveStateLine = selectUniqueLine(implementation, /显式区分缺失（`undefined`）/, 'dw-implementation five-state invariant line');
  const implHoldLine = selectUniqueLine(implementation, /遇 `HOLD` 或回归失败时禁止放宽断言/, 'dw-implementation HOLD line');

  assert.match(implRealExecLine, /真实运行时路径[\s\S]*函数签名、AST 或静态配置字典/);
  assert.match(implRealStateLine, /cooldown[\s\S]*hysteresis[\s\S]*先断言系统已真实进入该受控状态/);
  assert.match(implExactBoundaryLine, /`x - ε`、`x`、`x \+ ε`[\s\S]*与发送端内存对象隔离的真实字节流反序列化逐字段重建/);
  assert.match(implFiveStateLine, /`undefined`[\s\S]*`null`、`""`、`\[\]`、`\{\}`[\s\S]*`0`、`false`[\s\S]*`NaN`、`Inf`[\s\S]*`bool`/);
  assert.match(implHoldLine, /严禁静默缩窄原定验收范围[\s\S]*越出已分配写域时先停手申请扩权/);

  // 3. dw-debugging: four sibling path classes + deferred 4 fields + five-state boundary
  const debuggingSweepBlock = selectBlock(
    debugging,
    /^### 同构调用方与四类兄弟路径横扫$/,
    /^## 安全回退$/,
    'dw-debugging v3.20 sibling-path sweep section',
    { requireBodyAfterStart: true },
  );
  for (const token of ['`fixed`', '`not applicable`', '`deferred`', '`undefined`', '`NaN`', '`Inf`', '`bool`']) {
    assert(debuggingSweepBlock.includes(token), `dw-debugging sibling sweep missing token ${token}`);
  }
  assert.match(debuggingSweepBlock, /影响范围[\s\S]*原因[\s\S]*责任归属[\s\S]*解除条件/);
  assert.match(debuggingSweepBlock, /离线批处理[\s\S]*实时在线或异步/);
  assert.match(debuggingSweepBlock, /主实现路径[\s\S]*降级或回退路径/);
  assert.match(debuggingSweepBlock, /状态提交顺序[\s\S]*序列化输出顺序[\s\S]*禁止忽略合并返回值/);

  // 4. dw-verification & experimental-and-fidelity-audit: full-suite floor, skip/stub disclosure, evidence invalidation, zero memory side-channel
  const verifFullSuiteLine = selectUniqueLine(verification, /改动共享常量、比较或阈值方向/, 'dw-verification full suite line');
  const verifSkipDiscloseLine = selectUniqueLine(verification, /所有 `# SKIP`、条件跳过与测试替身须在结论中逐项披露/, 'dw-verification skip disclosure line');
  const verifInvalidationLine = selectUniqueLine(verification, /证据随变更自动失效/, 'dw-verification evidence invalidation line');
  const verifFidelityLine = selectUniqueLine(verification, /\*\*链路保真\*\*/, 'dw-verification wire fidelity line');

  assert.match(verifFullSuiteLine, /`>=`.*`<`[\s\S]*全仓完整测试集[\s\S]*环境变量跳过开关仅限开发迭代/);
  assert.match(verifSkipDiscloseLine, /不得归入无条件通过/);
  assert.match(verifInvalidationLine, /既有测试结果、独立审查 `CLEAR` 与基准哈希证据自动失效[\s\S]*发布 `HEAD` 与受测提交\/报告哈希一致[\s\S]*严禁静默缩窄原定验收范围/);
  assert.match(verifFidelityLine, /零内存侧信道[\s\S]*全链路成本核算[\s\S]*references\/experimental-and-fidelity-audit\.md/);

  const fidelityV320Block = selectBlock(
    fidelity,
    /^## 6\. 端到端链路保真、零侧信道与长基准前置校验$/,
    /^## /,
    'experimental-and-fidelity-audit v3.20 section 6',
    { allowEOF: true, requireBodyAfterStart: true },
  );
  assert.match(fidelityV320Block, /零内存侧信道[\s\S]*与发送端内存对象隔离[\s\S]*真实字节流反序列化[\s\S]*逐字段/);
  assert.match(fidelityV320Block, /全链路成本核算[\s\S]*二次往返.*补传路径[\s\S]*下游预算与拥塞控制/);
  assert.match(fidelityV320Block, /长耗时基准前置快检与代码哈希输入落定[\s\S]*单调性[\s\S]*发布 `HEAD` 与实测报告哈希一致/);

  // 5. dw-optimization: pre-benchmark fast check + hash input lock + mandatory independent review (NO team-mode exemption!)
  const optPreCheckLine = selectUniqueLine(optimization, /长耗时全量基准前先用快速单测或小样本核验上游单调性与预设方向/, 'dw-optimization pre-benchmark check line');
  const optHashLockLine = selectUniqueLine(optimization, /启动长耗时基准前核查全部参与代码哈希计算的文件已落定/, 'dw-optimization hash & review line');
  assert.match(optHashLockLine, /独立审查确认[\s\S]*任一改动均令既有基准哈希证据自动失效[\s\S]*发布 `HEAD` 与实测报告哈希一致/);
  assert(!optimization.includes('若团队模式已启用'), 'dw-optimization must not exempt independent review via a team-mode-enabled qualifier');

  // 6. dw-wrapup: no hotfix bypass, CLEAR + full suite before merge/tag/push, CLEAR separate from push auth, 5-question status check, safe workspace reclamation
  const wrapupHotfixLine = selectUniqueLine(wrapup, /收尾期间遇报错禁止顺手热修绕过诊断/, 'dw-wrapup anti-hotfix line');
  const wrapupOrderLine = selectUniqueLine(wrapup, /未获独立审查 `CLEAR` 与全仓完整测试集通过前，禁止抢先执行 `merge`、`tag`、`push` 或远端同步/, 'dw-wrapup merge/tag/push order line');
  const wrapupFiveQBlock = selectBlock(
    wrapup,
    /^### 交付前五问自检$/,
    /^### /,
    'dw-wrapup v3.20 five-question self-check',
    { requireBodyAfterStart: true },
  );
  const wrapupReclaimLine = selectUniqueLine(wrapup, /跨运行时外部桥接句柄须逐轮显式关闭并确认释放/, 'dw-wrapup handle & workspace reclamation line');

  assert.match(wrapupHotfixLine, /四类兄弟路径横扫与全量回归[\s\S]*严禁静默缩窄原定验收范围/);
  assert.match(wrapupOrderLine, /审查 `CLEAR` 不替代提交或远端推送授权[\s\S]*证据随变更自动失效[\s\S]*发布 `HEAD` 与受测提交\/报告哈希一致/);
  for (const statusToken of ['`PASS`', '`NOT_APPLICABLE`', '`HOLD`', '`UNVERIFIED`']) {
    assert(wrapupFiveQBlock.includes(statusToken), `dw-wrapup five-question check missing status ${statusToken}`);
  }
  assert.match(wrapupFiveQBlock, /标为 `NOT_APPLICABLE` 时须简要说明排除理由/);
  assert.match(wrapupFiveQBlock, /任何适用必做项非 `PASS` 即阻断交付/);
  for (const qIdx of ['1.', '2.', '3.', '4.', '5.']) {
    assert(wrapupFiveQBlock.includes(`\n${qIdx} `), `dw-wrapup five-question check missing question ${qIdx}`);
  }
  assert(wrapupFiveQBlock.includes('[dw-writing](../dw-writing/SKILL.md)'), 'dw-wrapup five-question check must link dw-writing');
  for (const writingToken of ['`pp`', '`PROPRIETARY_CREDITS=0`', '`PII=0`', '`# SKIP`']) {
    assert(wrapupFiveQBlock.includes(writingToken), `dw-wrapup five-question check missing writing guard ${writingToken}`);
  }
  assert.match(wrapupReclaimLine, /核实任务归属、合入状态、未提交独有改动与既有破坏性 Git 命令授权[\s\S]*未知时保持 `HOLD`/);

  // 6b. dw-writing: v3.20 anti-drift & anti-sloth prose/evidence/units/PII review section
  const writingAntiDriftBlock = selectBlock(
    writing,
    /^## 防遗忘、防偷懒与交付前复核$/,
    /^## /,
    'dw-writing v3.20 anti-drift review section',
    { allowEOF: true, requireBodyAfterStart: true },
  );
  for (const token of [
    '`HOLD`',
    '`PAUSED`',
    '`UNVERIFIED`',
    '`BLOCKED`',
    '`deferred`',
    '`# SKIP`',
    '`%`',
    '`pp`',
    '`PROPRIETARY_CREDITS=0`',
    '`ERRATA`',
    '`PII=0`',
    '[dw-handoff](../dw-handoff/SKILL.md)',
    '[dw-verification](../dw-verification/SKILL.md)',
  ]) {
    assert(writingAntiDriftBlock.includes(token), `dw-writing v3.20 anti-drift section missing token ${token}`);
  }
  assert.match(writingAntiDriftBlock, /严禁为行文顺畅抹平证据与安全边界[\s\S]*条件跳过、测试替身与排除范围说明/);
  assert.match(writingAntiDriftBlock, /长对话与摘要压缩后的反套话复检[\s\S]*空洞对比句[\s\S]*连续破折号[\s\S]*未转义美元符[\s\S]*执行主体、动作与可核查结果/);
  assert.match(writingAntiDriftBlock, /双语分工与提问语言跟随[\s\S]*避免无增量的中英同义逐句堆砌[\s\S]*跟随用户当前提问所使用的语言/);
  assert.match(writingAntiDriftBlock, /数值、单位与进度诚实核对[\s\S]*`tokens`、`GPU-h`、`CPU core-h`、`ms`、`GiB`[\s\S]*`PROPRIETARY_CREDITS=0`[\s\S]*缺少稳定总量或速率分母时，禁止估算完成百分比或剩余时间/);
  assert.match(writingAntiDriftBlock, /末轮改动后的图文表联动与终稿 `PII=0` 重校[\s\S]*热修、返工或写出锁冲突修订副本[\s\S]*提交哈希[\s\S]*`ERRATA`[\s\S]*`PII=0`[\s\S]*领域中性合成示例/);

  // 7. dw-handoff (8-item disk re-anchoring after compaction) & dw-interaction (staffing departure approval != waiving checks/push)
  const handoffReanchorLine = selectUniqueLine(handoff, /经历上下文摘要压缩（`<CONTEXT_SUMMARY>` 或 `\/compact`）或长对话恢复后/, 'dw-handoff v3.20 compaction re-anchoring line');
  assert.match(handoffReanchorLine, /当前分支与 `HEAD`[\s\S]*工作树未提交差异[\s\S]*已分配 `write_domain`[\s\S]*活跃名册与外部句柄[\s\S]*最新测试与跳过状态[\s\S]*有效授权范围与推送限制[\s\S]*待处理 `deferred` 项[\s\S]*`UNVERIFIED` 边界/);
  assert.match(handoffReanchorLine, /不虚称钩子可自动感知会话中途压缩/);

  const interactionStaffingLine = selectUniqueLine(interaction, /调整已启用的多席位编制、改由单人完成后续波次或热修前/, 'dw-interaction v3.20 staffing departure line');
  assert.match(interactionStaffingLine, /用户同意调整编制不等于同意跳过测试、独立复核或远端推送[\s\S]*`HOLD`[\s\S]*`UNVERIFIED`[\s\S]*自审绝不视作 `CLEAR`/);

  // 8. Hub v3.20, changelog 3.20, manifests, and decoupled README 5.17.0 slice
  const hubV320Row = selectUniqueLine(hub, /^\| 3\.20 \|/, 'hub v3.20 table row');
  for (const token of ['`HOLD`', '`UNVERIFIED`', '`deferred`', '`dw-planning`', '`dw-diagnosis`', '`dw-writing`', '四类兄弟路径', '交付前五问']) {
    assert(hubV320Row.includes(token), `hub v3.20 row missing summary token ${token}`);
  }
  const changelogV320 = selectBlock(changelog, /^### 3\.20$/, /^### /, 'changelog 3.20 section', {
    allowEOF: true,
    requireBodyAfterStart: true,
  });
  assert(changelogV320.includes('[dw-writing](../../dw-writing/SKILL.md)'), 'changelog 3.20 must link dw-writing');
  const v320ReleaseMatch = changelogV320.match(/插件发布版\s+(\d+\.\d+\.\d+)/);
  assert(v320ReleaseMatch, 'changelog 3.20 must record its initial plugin release version');
  const v320InitialRelease = v320ReleaseMatch[1];

  const scopedV320Targets = [
    ['dw-planning/SKILL.md (v3.20)', planningAntiDriftLine],
    ['dw-diagnosis/SKILL.md (v3.20)', diagnosisSiblingLine],
    ['dw-collaboration/SKILL.md (v3.20)', collabAntiDriftLine],
    ['ordinary-collaboration.md (v3.20)', ordinaryAntiDriftLine],
    ['dw-implementation/SKILL.md (v3.20)', [implRealExecLine, implRealStateLine, implExactBoundaryLine, implFiveStateLine, implHoldLine].join('\n')],
    ['dw-debugging/SKILL.md (v3.20)', debuggingSweepBlock],
    ['dw-verification/SKILL.md (v3.20)', [verifFullSuiteLine, verifSkipDiscloseLine, verifInvalidationLine, verifFidelityLine].join('\n')],
    ['experimental-and-fidelity-audit.md (v3.20)', fidelityV320Block],
    ['dw-optimization/SKILL.md (v3.20)', [optPreCheckLine, optHashLockLine].join('\n')],
    ['dw-wrapup/SKILL.md (v3.20)', [wrapupHotfixLine, wrapupOrderLine, wrapupFiveQBlock, wrapupReclaimLine].join('\n')],
    ['dw-writing/SKILL.md (v3.20)', writingAntiDriftBlock],
    ['dw-handoff/SKILL.md (v3.20)', handoffReanchorLine],
    ['dw-interaction/SKILL.md (v3.20)', interactionStaffingLine],
    ['rules/development-workflow.md', alwaysOnRule],
    ['development-workflow/SKILL.md (3.20 row)', hubV320Row],
    ['changelog.md (3.20)', changelogV320],
  ];

  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const readmeV320StartRe = new RegExp(`^\\*\\*development-workflow ${escapeRe(v320InitialRelease)}\\*\\*`);
  const readmeNextPluginRe = /^\*\*[^\s*]+ \d+\.\d+\.\d+(?:\s*\/\s*[^\s*]+ \d+\.\d+\.\d+)*\*\*/;
  const v320TokenRe = /\bv3\.20(?![.\d])/;
  assert(v320TokenRe.test('v3.20）') && !v320TokenRe.test('v3.200 v3.20.1'));

  // Decoupling fixture guard: future same-methodology patch bump (6.1.1 v3.20), next methodology (6.2.0 v3.21), and multi-plugin lower boundary across CRLF/LF.
  for (const [fixtureLabel, newline, upperHeader] of [
    ['future v3.20 patch bump (CRLF)', '\r\n', '**development-workflow 6.1.1**（方法论总纲 [development-workflow](./plugins/development-workflow/skills/development-workflow/SKILL.md) v3.20）：'],
    ['future v3.21 release referencing v3.20 (LF)', '\n', '**development-workflow 6.2.0**（方法论总纲 [development-workflow](./plugins/development-workflow/skills/development-workflow/SKILL.md) v3.21，继承 v3.20）：'],
  ]) {
    const fixture = [
      upperHeader,
      '- 常规更新条目。',
      '',
      `**development-workflow ${v320InitialRelease}**（方法论总纲 [development-workflow](./plugins/development-workflow/skills/development-workflow/SKILL.md) v3.20）：`,
      '- 历史 v3.20 条目正文。',
      '',
      '**development-workflow 6.0.0 / gpt-bridge 5.0.0 / deepseek-harness-bridge 5.0.0**：历史多插件版本切换条目正文。',
    ].join(newline);
    const fixtureSlice = selectBlock(fixture, readmeV320StartRe, readmeNextPluginRe, fixtureLabel, {
      requireBodyAfterStart: true,
    });
    assert(v320TokenRe.test(fixtureSlice.split(/\r?\n/)[0]), `${fixtureLabel} header must retain exact v3.20 token`);
    assert(
      fixtureSlice.includes('历史 v3.20 条目正文') && !fixtureSlice.includes('常规更新条目') && !fixtureSlice.includes('历史多插件版本切换条目正文'),
      `${fixtureLabel} must isolate the exact ${v320InitialRelease} v3.20 release note`,
    );
  }

  if (isRepositoryCheckout) {
    const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
    const releaseHistory = readRepoReleaseHistory();
    const readmeV320Block = selectBlock(
      releaseHistory,
      readmeV320StartRe,
      readmeNextPluginRe,
      `README.md release note for development-workflow ${v320InitialRelease} (v3.20)`,
      { requireBodyAfterStart: true },
    );
    assert(v320TokenRe.test(readmeV320Block.split(/\r?\n/)[0]), 'README v3.20 release note header must reference exact v3.20');
    assert(
      readmeV320Block.includes('本次保留现有技能 ID、路由协议与脚本接口。真实宿主激活验证继续暂缓。'),
      'README v3.20 release note must state interface retention and deferred host verification',
    );
    assert(
      readmeV320Block.includes('[dw-writing](./plugins/development-workflow/skills/dw-writing/SKILL.md)'),
      'README v3.20 release note must link dw-writing',
    );
    const dwTableRow = selectUniqueLine(
      readme,
      /^\|\s*\[development-workflow\]\(\.\/plugins\/development-workflow\/\)\s*\|/,
      'README plugin table row for development-workflow (v3.20)',
    );
    assert.strictEqual(dwTableRow.split('|').map(c => c.trim())[2], packageJson.version);
    scopedV320Targets.push([`README.md (${v320InitialRelease} / v3.20)`, readmeV320Block]);
  } else {
    skipTest('README v3.20 release slice check skipped outside repository checkout');
  }

  // Include runtime user-facing texts from hooks/session-start.js and hooks/skill-router.js (C320-07)
  const sessionStartHook = require('../hooks/session-start.js');
  const skillRouterHook = require('../hooks/skill-router.js');
  const stripSkillRef = (text) => String(text || '').replace(/development-workflow:[a-z0-9-]+/g, '<skill-ref>');
  const sessionStartPromptTexts = [
    ...(typeof sessionStartHook.antiDriftLines === 'function' ? sessionStartHook.antiDriftLines('compact') : []),
    ...(typeof sessionStartHook.antiDriftLines === 'function' ? sessionStartHook.antiDriftLines('startup') : []),
  ];
  if (typeof sessionStartHook.buildCompactReanchorContext === 'function') {
    for (const arg of [undefined, 'compact', 'summary']) {
      const value = arg === undefined
        ? sessionStartHook.buildCompactReanchorContext()
        : sessionStartHook.buildCompactReanchorContext(arg);
      if (typeof value === 'string' && value.trim()) sessionStartPromptTexts.push(value);
    }
  }
  if (typeof sessionStartHook.buildSummaryReanchorContext === 'function') {
    const summaryReanchor = sessionStartHook.buildSummaryReanchorContext();
    if (typeof summaryReanchor === 'string' && summaryReanchor.trim()) sessionStartPromptTexts.push(summaryReanchor);
  }
  assert(sessionStartPromptTexts.length > 0, 'expected non-empty user-facing text from hooks/session-start.js');
  scopedV320Targets.push(['hooks/session-start.js (user-facing anti-drift text)', stripSkillRef(sessionStartPromptTexts.join('\n'))]);

  const routerPromptTexts = (skillRouterHook.ROUTES || []).map(route => stripSkillRef(route.context));
  for (const [compoundSample, expectedReminder] of [
    ['请跑全量测试并提交', 'Before delivery'],
    ['请提交代码，然后顺手修一下这个报错', 'Hotfixes need diagnosis'],
    ['请提交代码，然后跑全量基准', 'Long benchmarks need prechecks'],
    ['请提交代码，然后跑完整测试', 'Run the full test suite'],
  ]) {
    const routed = skillRouterHook.routePrompt(compoundSample);
    assert(routed && routed.context, `expected compound route context for: ${compoundSample}`);
    assert(
      routed.context.includes(expectedReminder),
      `expected secondary reminder (${expectedReminder}) for: ${compoundSample}; got: ${routed.context}`,
    );
    routerPromptTexts.push(stripSkillRef(routed.context));
  }
  assert(routerPromptTexts.length > 0, 'expected non-empty user-facing text from hooks/skill-router.js');
  scopedV320Targets.push(['hooks/skill-router.js (user-facing route context)', routerPromptTexts.join('\n')]);

  // Verify shared guard completeness (13 banned jargon terms, private snake_case shape, single/multi-digit pass/fail counts, telemetry) using 100% synthetic fixtures only
  assert.strictEqual(
    STYLE_GUARDS.bannedJargonRe.source.slice(3, -1).split('|').length,
    13,
    'bannedJargonRe must enforce all 13 banned terms',
  );
  assert(STYLE_GUARDS.privateTelemetryRe.test('27 sessions'), 'privateTelemetryRe must catch synthetic session count');
  for (const syntheticLeak of [
    'demo_field',
    'sample_metric_id',
    '_private_flag',
    'see sample_module.py for example_threshold',
    'check src/sample_module.py before merge',
    'check ./sample_module.py before merge',
    'check tests/test_sample_case.py for regression',
    'check sample-module.py for regression',
    'check _sample.py before merge',
    'check ab.py before merge',
    'check a.py before merge',
    'check __init__.py before merge',
    '检查 src/sample.py文件',
    '请检查sample.py。',
    '请检查sample.py并修复',
    'check write_domain.py before merge',
    'run apply_patch.py locally',
    'see src/write_domain.py',
    'see write_domain.说明 for details',
    '7 passed',
    '3 failed',
    'recorded 412 passed on sample_suite',
    'benchmark took 2.5 小时 on local box',
    'run lasted 3 hours total',
  ]) {
    assert.notStrictEqual(findGenericPrivateLeak(syntheticLeak), null, `findGenericPrivateLeak must catch synthetic sample: ${syntheticLeak}`);
  }
  assert.strictEqual(findGenericPrivateLeak('verify boundary x - ε, x, x + ε and run full test suite before merge/tag/push'), null);
  assert.strictEqual(
    findGenericPrivateLeak('write_domain NOT_APPLICABLE CONTEXT_SUMMARY PROPRIETARY_CREDITS always_on edit_file write_file apply_patch backup_run_id'),
    null,
  );
  assert.strictEqual(
    findGenericPrivateLeak('检查 `write_domain` 边界，不超出 write_domain。Verify write_domain. Next check apply_patch.'),
    null,
  );
  for (const maskedPyLeak of ['check write_domain.py before merge', 'run apply_patch.py locally', 'see src/write_domain.py', 'see write_domain.说明 for details']) {
    assert.throws(
      () => assertStyleGuardsClean([['synthetic-py-leak', maskedPyLeak]], {
        checkVendor: false,
        checkProprietary: false,
        checkLatex: false,
        checkGenericPrivateLeak: true,
      }),
      /private module\/field shapes/,
      `assertStyleGuardsClean must catch .py or non-ASCII-extension leak sharing a public identifier prefix: ${maskedPyLeak}`,
    );
  }

  assertStyleGuardsClean(scopedV320Targets, {
    checkPrivateTelemetry: true,
    checkBannedJargon: true,
    checkGenericPrivateLeak: true,
  });
});

test('v3.21 structural payload caps, hygiene checks, and release notes stay vendor-neutral and jargon-free', () => {
  const skillText = file => fs.readFileSync(path.join(pluginRoot, 'skills', file), 'utf8').replace(/\r\n/g, '\n');
  const hub = skillText('development-workflow/SKILL.md');
  const changelog = skillText('development-workflow/references/changelog.md');
  const hubV321Row = selectUniqueLine(hub, /^\| 3\.21 \| 2026-12-24 \|/, 'hub 3.21');
  for (const version of ['3.0', '3.19', '3.20']) {
    assert.strictEqual(hub.split('\n').filter(line => line.startsWith('| ' + version + ' |')).length, 1);
  }
  assert.doesNotMatch(hub, /^\|\s*3\.1[3-8]\s*\|/m);
  for (let minor = 13; minor <= 18; minor++) {
    assert(changelog.includes('| 3.' + minor + ' |') || changelog.includes('\n### 3.' + minor + '\n'));
  }
  const section = (text, heading, label) => selectBlock(text, heading, /^## /, label,
    { allowEOF: true, requireBodyAfterStart: true });
  const changelogV321 = selectBlock(changelog, /^### 3\.21$/, /^### /, 'changelog 3.21',
    { allowEOF: true, requireBodyAfterStart: true });
  const release = changelogV321.match(/^### 3\.21\n\n2026-12-24\n\n- 插件发布版 (\d+\.\d+\.\d+) /);
  assert(release, 'dated changelog entry must identify the original plugin release');
  const targets = [['hub 3.21', hubV321Row], ['changelog 3.21', changelogV321]];
  if (isRepositoryCheckout) {
    const releaseHistory = readRepoReleaseHistory();
    const start = new RegExp('^\\*\\*development-workflow ' + release[1].replaceAll('.', '\\.') + '\\*\\*');
    const end = /^\*\*[^\s*]+ \d+\.\d+\.\d+(?:\s*\/\s*[^\s*]+ \d+\.\d+\.\d+)*\*\*/;
    const selectRelease = text => selectBlock(text, start, end, 'README 3.21', { requireBodyAfterStart: true });
    const readmeV321Block = selectRelease(releaseHistory);
    const header = readmeV321Block.split('\n')[0];
    assert(header.endsWith('（方法论总纲 [development-workflow](./plugins/development-workflow/skills/development-workflow/SKILL.md) v3.21）：'));
    assert.strictEqual(readmeV321Block.match(/^- /gm)?.length, 3);
    assert(readmeV321Block.trimEnd().endsWith('本次保留现有技能 ID、路由协议与脚本接口。真实宿主激活验证继续暂缓。'));
    for (const [, link] of readmeV321Block.matchAll(/\]\(([^)]+)\)/g)) {
      assert(link.startsWith('./plugins/development-workflow/') && fs.existsSync(path.join(repoRoot, link)), link);
    }
    for (const eol of ['\n', '\r\n']) {
      const adjacent = ['**development-workflow 99.0.1** v3.22 继承 v3.21', '**development-workflow 99.0.0** v3.21',
        header, 'body', '**example 1.0.0 / sample 2.0.0**', 'other'].join(eol);
      assert.strictEqual(selectRelease(adjacent), header + '\nbody');
    }
    targets.push(['README 3.21', readmeV321Block]);
  } else {
    skipTest('README 3.21 is outside the published plugin');
  }
  for (const [label, text] of targets.slice(1)) {
    for (const term of ['globalConstraints', 'closingChecks', 'UNVERIFIED', '分母', '无缺陷', '标签泄漏',
      '双盲', 'splitlines()', 'U+0085', 'canonical-json', 'SHA-256', '各受支持宿主客户端', '离线']) {
      assert(text.includes(term), label + ' missing ' + term);
    }
  }

  const collaboration = skillText('dw-collaboration/SKILL.md');
  const prefix = collaboration.split('\n').slice(0, 51).join('\n') + '\n';
  assert.strictEqual(require('node:crypto').createHash('sha256').update(prefix).digest('hex'),
    '11a2d4c7e4c105ed16da836d2d5e931607be6b7320e52e9b8eb63e696c9f8522', 'preserve collaboration lines 1–51');
  assert(Buffer.byteLength(collaboration) <= 17200);
  assert(Buffer.byteLength(collaboration.replace(/\n/g, '\r\n')) < 17350);
  const decisions = collaboration.match(/^```text\n([^`]+)\n```$/m);
  assert(decisions);
  const pressure = require('./fixtures/collaboration/pressure-scenarios.json');
  assert.deepStrictEqual(decisions[1].trim().split(/\s+/), pressure.scenarios.map(item => item.expected));
  assert.strictEqual(collaboration.match(/^> \*\*中文速览\*\*：/gm)?.length, 3);
  const style = { checkPrivateTelemetry: true, checkBannedJargon: true, checkJargonAdjacent: true };
  assertStyleGuardsClean([['dw-collaboration', collaboration]], style);

  const tooling = skillText('dw-tooling/SKILL.md');
  assert(Buffer.byteLength(tooling) < 10500);
  const additions = section(tooling, /^## 维护技能与自动化检查$/, 'tooling maintenance')
    .split('\n').filter(line => line.includes('v3.21'));
  assert(additions.length >= 2 && additions.length <= 3);
  const coverage = skillText('dw-tooling/references/automation-coverage.md');
  const evidence = section(skillText('dw-collaboration/references/evidence-and-artifacts.md'),
    /^## Review independence and evidence fidelity$/, 'review evidence');
  const resources = section(skillText('dw-collaboration/references/resource-control.md'),
    /^## Managed dispatch and recovery$/, 'managed resources');
  const ordinaryRecoveryLine = selectUniqueLine(
    skillText('dw-collaboration/references/ordinary-collaboration.md'),
    /^(?:\d+\.|\-)\s+\*\*配额耗尽断点保存与后台凭据切换热迁移\*\*/,
    'ordinary-collaboration v3.21 quota and credential continuity line',
  );
  for (const term of ['six', 'double-blind', 'splitlines()', 'U+0085', 'LF', 'CRLF', 'canonical-json', 'SHA-256']) {
    assert(evidence.includes(term), 'missing evidence rule ' + term);
  }
  for (const term of ['ProcessPoolExecutor', 'ThreadPoolExecutor', 'atomic', 'shutdown', 'compare-and-swap', 'failure family']) {
    assert(resources.includes(term), 'missing resource rule ' + term);
  }
  targets.push(['tooling 3.21', additions.join('\n')], ['review evidence', evidence], ['managed resources', resources],
    ['ordinary recovery 3.21', ordinaryRecoveryLine],
    ['tooling row', selectUniqueLine(coverage, /^\| dw-tooling \|/, 'tooling coverage')],
    ['installation', section(coverage, /^## 工作目录与安装冒烟$/, 'installation checks')]);

  const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/collaboration/behavior-eval-scenarios.json'), 'utf8'));
  assert.deepStrictEqual(Object.keys(fixture).sort(), ['data_policy', 'scenarios', 'schema', 'schema_version']);
  assert.strictEqual(fixture.schema, 'BehaviorEvalScenarioSet1');
  assert.strictEqual(fixture.schema_version, 1);
  assert.strictEqual(fixture.data_policy, 'synthetic-only, declarative, offline');
  assert(Array.isArray(fixture.scenarios) && fixture.scenarios.length > 0);
  const ids = new Set();
  const topics = new Map();
  for (const item of fixture.scenarios) {
    assert.deepStrictEqual(Object.keys(item).sort(), ['expected', 'facts', 'id', 'topic']);
    assert.match(item.id, /^[a-z][a-z0-9-]+$/);
    assert(!ids.has(item.id), item.id);
    ids.add(item.id);
    assert.match(item.topic, /^[a-z][a-z-]+$/);
    assert(['PASS', 'HOLD', 'UNVERIFIED'].includes(item.expected));
    assert(item.facts && !Array.isArray(item.facts) && Object.keys(item.facts).length > 0);
    for (const [key, value] of Object.entries(item.facts)) {
      assert.match(key, /^[a-z][a-zA-Z]+$/);
      assert(value === null || typeof value === 'boolean', key);
    }
    if (!topics.has(item.topic)) topics.set(item.topic, new Set());
    topics.get(item.topic).add(item.expected);
  }
  for (const [topic, outcomes] of topics) assert(outcomes.has('PASS') && outcomes.size > 1, topic);
  // The four fixed envelope keys are checked above. Inspect all values, including nested field names.
  targets.push(['behavior scenarios', JSON.stringify(Object.values(fixture))]);
  assertStyleGuardsClean(targets, { ...style, checkGenericPrivateLeak: true });
});

test('v3.22 capability-verified autonomous write execution and host-neutral bridge guidance stay vendor-neutral and jargon-free', () => {
  const read = file => fs.readFileSync(path.join(pluginRoot, file), 'utf8').replace(/\r\n/g, '\n');
  const sha256 = text => require('node:crypto').createHash('sha256').update(text).digest('hex');
  const pkg = JSON.parse(read('package.json'));
  const hub = read('skills/development-workflow/SKILL.md');
  const version = selectUniqueLine(hub, /^\*\*方法论版本\*\*:/, 'methodology version');
  const latest = [...hub.matchAll(/^\| (3\.\d+) \|/gm)].at(-1);
  assert.strictEqual(version, '**方法论版本**: ' + latest[1]);
  assert(Number(latest[1].slice(2)) >= 22);
  assert(Buffer.byteLength(hub.replace(/\n/g, '\r\n')) < 18000 && hub.split('\n').length <= 200);
  const history = hub.split('\n').filter(line => /^\| 3\.(?:0|19|20|21) \|/.test(line));
  assert.strictEqual(sha256(history.join('\n')),
    'f3df4b7696d059c7fd8b69bcbd02f0606d6e15181ae5d985c06699ae4f0e9469', 'preserve the four original hub rows');
  const row = selectUniqueLine(hub, /^\| 3\.22 \|/, 'hub 3.22');
  assert.match(row, /^\| 3\.22 \| 2026-12-25 \| .*独占.*独立只读复核.*stdio.*test:hooks:fast/);
  const log = read('skills/development-workflow/references/changelog.md');
  const changes = selectBlock(log,
    /^### 3\.22$/, /^### /, 'changelog 3.22', { allowEOF: true, requireBodyAfterStart: true });
  const release = changes.match(/^### 3\.22\n\n2026-12-25\n\n- 插件发布版 (\d+\.\d+\.\d+) /);
  assert(release, '3.22 must identify its dated release');
  const prior = selectBlock(log, /^### 3\.21$/, /^### /, 'changelog 3.21');
  const [, series, patch] = prior.match(/^- 插件发布版 (\d+\.\d+)\.(\d+) /m);
  assert.strictEqual(release[1], series + '.' + (Number(patch) + 1));
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert(pkg.version.localeCompare(release[1], 'en', { numeric: true }) >= 0, 'published version predates 3.22');
  const targets = [['hub version', version], ['hub 3.22', row], ['changelog 3.22', changes],
    ['package version', pkg.version]];

  const nativeDirs = pkg.files.filter(dir => dir.endsWith('-plugin/'));
  const manifests = ['plugin.json', ...nativeDirs.map(dir => dir + 'plugin.json')];
  assert.strictEqual(new Set(manifests).size, 3);
  for (const file of manifests) {
    const manifest = JSON.parse(read(file));
    assert.strictEqual(manifest.version, pkg.version, file);
    targets.push([file, manifest.version]);
  }
  // The executable sets a private process flag. Check its exact command separately from the public guidance.
  assert.strictEqual(pkg.scripts['test:hooks:fast'],
    "node -e \"process.env.DW_PACKAGE_TEST='1'; require('./test/hooks.test.js')\"");
  assert.strictEqual(pkg.scripts.test, 'npm run test:all');

  const collaboration = read('skills/dw-collaboration/SKILL.md');
  const lines = collaboration.split('\n');
  assert.strictEqual(sha256(lines.slice(0, 51).join('\n') + '\n'),
    '11a2d4c7e4c105ed16da836d2d5e931607be6b7320e52e9b8eb63e696c9f8522');
  assert(Buffer.byteLength(collaboration) <= 17200);
  assert(Buffer.byteLength(collaboration.replace(/\n/g, '\r\n')) < 17350);
  const rule = lines[60];
  assert(Buffer.byteLength(rule) <= 159, 'collaboration line 61 must stay concise');
  assert.match(rule, /verif.*capabilit.*high-effort.*bounded read-write-test loops.*exclusive `write_domain`/i);
  assert.match(rule, /close handles before independent read-only review/i);
  targets.push(['collaboration line 61', rule]);

  const ordinary = read('skills/dw-collaboration/references/ordinary-collaboration.md');
  const guidance = selectBlock(ordinary, /^### 能力核验后的单路自主读写与跨宿主通用桥接$/,
    /^## 消息和等待$/, 'autonomous execution and bridge', { requireBodyAfterStart: true });
  const preceding = ordinary.indexOf('### 跨运行时双层复合席位');
  assert(preceding >= 0 && ordinary.indexOf(guidance) > preceding);
  assert.match(guidance, /可写委派前.*实时模型目录.*思考深度.*零模型调用/);
  assert.match(guidance, /一名执行者.*独占 `write_domain`.*自主.*读取.*修改.*测试.*关闭.*句柄.*写入已停止.*`git status -sb`.*`git diff`/);
  assert.match(guidance, /必须.*独立只读复核.*自测.*不能.*`CLEAR`/);
  assert.match(guidance, /`stdio`.*显式工作区参数.*客户端.*`roots\/list`.*`file:\/\/`.*宿主.*清单.*占位符.*隔离/);
  targets.push(['ordinary collaboration 3.22', guidance]);

  const tooling = read('skills/dw-tooling/SKILL.md');
  assert(Buffer.byteLength(tooling) < 10500);
  const order = selectBlock(tooling, /^## 选择执行顺序$/, /^## /, 'execution order');
  const fast = selectUniqueLine(order, /^- .*`npm run test:hooks:fast`/, 'fast hook check');
  assert.match(fast, /核验能力.*一名执行者.*独占.*`write_domain`.*自主读写.*测试.*`npm run test:hooks:fast`.*契约.*发布前.*`npm test`/);
  targets.push(['tooling 3.22', fast]);

  function checkReleaseSummary(text) {
    const items = text.split('\n').filter(line => line.startsWith('- '));
    assert.match(items[0], /核验.*一名执行者.*独占.*自主读写.*测试.*关闭.*句柄.*独立只读复核/);
    assert.match(items[1], /`stdio`.*显式工作区.*客户端根目录.*占位符/);
    assert.match(items[2], /`npm run test:hooks:fast`.*保留打包和离线安装验证，仅跳过包内嵌套测试.*发布前.*`npm test`/);
  }
  checkReleaseSummary(changes);
  if (isRepositoryCheckout) {
    const catalogs = nativeDirs.map(dir => path.join(repoRoot, dir, 'marketplace.json')).filter(fs.existsSync);
    assert.strictEqual(catalogs.length, 1);
    const market = JSON.parse(fs.readFileSync(catalogs[0], 'utf8'));
    const entries = market.plugins.filter(plugin => plugin.name === pkg.name);
    assert.strictEqual(entries.length, 1);
    assert.strictEqual(entries[0].version, pkg.version);
    const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
    const releaseHistory = readRepoReleaseHistory();
    const tableRow = selectUniqueLine(readme, /^\| \[development-workflow\]\(\.\/plugins\/development-workflow\/\) \|/, 'README version');
    assert.strictEqual(tableRow.split('|')[2].trim(), pkg.version);
    const header = new RegExp('^\\*\\*development-workflow ' + release[1].replaceAll('.', '\\.') + '\\*\\*');
    const note = selectBlock(releaseHistory, header, /^\*\*[^\s*]+ \d+\.\d+\.\d+\b/, 'README 3.22', { requireBodyAfterStart: true });
    assert(note.split('\n')[0].endsWith('（方法论总纲 [development-workflow](./plugins/development-workflow/skills/development-workflow/SKILL.md) v3.22）：'));
    assert.strictEqual(note.match(/^- /gm)?.length, 3);
    assert(note.trimEnd().endsWith('本次保留现有技能 ID、路由协议与脚本接口。真实宿主激活验证继续暂缓。'));
    checkReleaseSummary(note);
    targets.push(['marketplace version', entries[0].version], ['README plugin row', tableRow], ['README 3.22', note]);
  } else {
    skipTest('README and marketplace 3.22 checks are outside the published plugin');
  }
  assertStyleGuardsClean(targets, {
    checkVendor: true, checkProprietary: true, checkLatex: true, checkPrivateTelemetry: true,
    checkBannedJargon: true, checkJargonAdjacent: true, checkGenericPrivateLeak: true,
  });
});

test('three lifecycle layers separate turn cleanup, standby reuse and four-condition retirement', () => {
  const read = file => fs.readFileSync(path.join(pluginRoot, 'skills', file), 'utf8').replace(/\r\n/g, '\n');
  const ordinary = read('dw-collaboration/references/ordinary-collaboration.md');
  const integration = selectBlock(ordinary, /^## 集成与结束$/, /^## /, 'integration', { allowEOF: true });
  const lifecycle = selectBlock(integration, /^### 句柄、工作树与协作席位的三层生命周期分离$/,
    /^#{1,3} /, 'lifecycle', { allowEOF: true, requireBodyAfterStart: true });
  const messages = selectUniqueLine(ordinary, /^## 消息和等待$/, 'messages');
  assert(ordinary.indexOf(messages) < ordinary.indexOf(integration) && ordinary.endsWith(lifecycle));
  const turn = selectUniqueLine(lifecycle, /^\*\*第一层/, 'handle release');
  const reuse = selectUniqueLine(lifecycle, /^\*\*第二层/, 'standby reuse');
  const retirement = selectUniqueLine(lifecycle, /^\*\*第三层/, 'retirement');
  assert.match(turn, /每轮.*波次.*关闭.*taskKey.*closed: true.*失败.*未知.*暂停复用.*不终止/);
  assert.match(reuse, /局部进展.*waiting.*写锁.*干净.*HEAD.*冲突.*唤醒/);
  assert.match(lifecycle, /TempLease1.*git clone --no-hardlinks.*采证.*关闭.*仅删除.*绝不合入/);
  assert.match(retirement, /队列.*为空.*同时核实四项条件/);
  const conditions = lifecycle.split('\n').filter(line => /^\d+\. /.test(line));
  assert.strictEqual(conditions.length, 4);
  assert.match(conditions[0], /DwTodoPlan1.*新增.*拆分.*修复.*修订.*0.*待办.*0.*进行中.*0.*HOLD.*BLOCKED.*取消.*用户批准.*deferred/);
  assert.match(conditions[1], /验收标准.*P0\/P1 = 0.*P2\/P3.*fixed \| accepted \| deferred \| follow-up.*CLEAR.*集成回归.*不能/);
  assert.match(conditions[2], /句柄.*关闭.*提交.*落地.*独有改动.*交接.*同步/);
  assert.match(conditions[3], /扩展.*落选.*独立复核.*waiting.*用户明确要求解散全队/);
  assert.match(lifecycle, /仅允许两项单席位例外/);
  const exceptions = lifecycle.split('\n').filter(line => /^- /.test(line));
  assert.strictEqual(exceptions.length, 2);
  assert.match(exceptions[0], /连续两次.*2-Strike.*不可恢复.*保留.*原因.*替换/);
  assert.match(exceptions[1], /未采用.*继承视图.*临时副本.*探针分支.*未合入.*TempLease1.*采证.*关闭.*销毁.*绝不合入/);

  const skill = read('dw-collaboration/SKILL.md');
  const lines = skill.split('\n');
  const digest = end => require('node:crypto').createHash('sha256').update(lines.slice(0, end).join('\n') + '\n').digest('hex');
  assert.strictEqual(digest(51), '11a2d4c7e4c105ed16da836d2d5e931607be6b7320e52e9b8eb63e696c9f8522');
  assert.strictEqual(digest(62), 'b258bfbfd7de219b49be4ba01fe8be10db4eebd8d2ae636f5f2b23a1312ce9d1');
  assert.match(lines[62], /^- .*handle closure.*seat.*worktree reuse.*four-condition retirement/);
  assert(Buffer.byteLength(lines[62] + '\n') <= 88);
  assert.strictEqual(lines[63], '');
  assert(Buffer.byteLength(skill) <= 17200 && Buffer.byteLength(skill.replace(/\n/g, '\r\n')) < 17350);
  const wrapup = read('dw-wrapup/SKILL.md');
  assert(Buffer.byteLength(wrapup.replace(/\n/g, '\r\n')) < 18000 && wrapup.split('\n').length <= 200);
  const cleanup = selectBlock(wrapup, /^## 自有资源清理$/, /^## /, 'owned resources');
  const stages = selectUniqueLine(cleanup, /^- 阶段或波次收尾/, 'stage vs plan cleanup');
  assert.match(stages, /逐轮关闭.*句柄.*写锁.*waiting.*动态计划.*待办.*预期产出.*句柄.*提交.*交接.*回收.*扩展.*核心.*waiting.*解散全队/);

  const targets = [['lifecycle', lifecycle], ['collaboration reminder', lines[62]], ['stage cleanup', stages]];
  if (isRepositoryCheckout) {
    const releases = readRepoReleaseHistory().split(/(?=^\*\*[^\s*]+ \d+\.\d+\.\d+\b)/m)
      .filter(block => block.startsWith('**development-workflow '));
    const note = releases.find(block => block.includes('ordinary-collaboration.md#句柄工作树与协作席位的三层生命周期分离'));
    assert.ok(note, 'missing lifecycle release note');
    assert.match(note, /三层生命周期.*句柄.*待命.*工作树.*回收/);
    assert.match(note, /四项条件.*动态计划.*集成回归.*交接.*核心.*两项单席位例外/);
    const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
    const current = selectBlock(readme, /^- \*\*development-workflow \d+\.\d+\.\d+\*\*/, /^- \*\*|^## /, 'current release');
    const header = '**development-workflow ' + require('../package.json').version + '**';
    assert(releases[0].startsWith(header));
    assert(current.startsWith('- ' + header));
    if (note.startsWith(header)) {
      assert.match(current, /句柄.*待命.*四项条件.*两项.*例外/);
    }
    targets.push(['README summary', current], ['CHANGELOG lifecycle release', note]);
  } else {
    skipTest('repository release notes are outside the published plugin');
  }
  assertStyleGuardsClean(targets, {
    checkVendor: true, checkProprietary: true, checkLatex: true, checkPrivateTelemetry: true,
    checkBannedJargon: true, checkJargonAdjacent: true, checkGenericPrivateLeak: true,
  });
  for (const [label, text] of targets) {
    assert.doesNotMatch(text, /——|不是[^。\n]*而是|台账|全绿|底座|拍板|单兵|swarm\s*\{|[a-z]+SandboxUsers/i, label);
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
    const text = fs.readFileSync(path.join(pluginRoot, 'skills', dir, 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
    const bytes = Buffer.byteLength(text, 'utf8');
    assert(bytes < 18000, `${dir}/SKILL.md exceeds 18000 LF bytes (${bytes})`);
    assert(Buffer.byteLength(text.replace(/\n/g, '\r\n'), 'utf8') < 18000, `${dir}/SKILL.md exceeds 18000 CRLF bytes`);
    const lines = text.split('\n').length;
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
    for (const extra of [path.join(repoRoot, 'README.md'), path.join(repoRoot, 'CHANGELOG.md'), path.join(repoRoot, '.claude-plugin', 'marketplace.json')]) {
      if (fs.existsSync(extra)) scannedFiles.push(extra);
    }
  } else {
    skipTest('root README.md, CHANGELOG.md, and marketplace.json are not part of the published package');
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
    for (const extra of [path.join(repoRoot, 'README.md'), path.join(repoRoot, 'CHANGELOG.md')]) {
      if (fs.existsSync(extra)) markdownFiles.push(extra);
    }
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
  'v3.19 collaboration scheduling, composite seats, and cache-TTL diagnosis stay vendor-neutral and jargon-free',
  'v3.20 anti-drift, blast-radius sweep, fidelity, and wrap-up gates stay vendor-neutral, de-correlated, and jargon-free',
  'v3.21 structural payload caps, hygiene checks, and release notes stay vendor-neutral and jargon-free',
  'v3.22 capability-verified autonomous write execution and host-neutral bridge guidance stay vendor-neutral and jargon-free',
  'three lifecycle layers separate turn cleanup, standby reuse and four-condition retirement',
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
assertUniqueRetainedTests(tests.map(({ name }) => name), retainedContractTests);
const selectedTests = tests.filter(({ name }) => retainedContractTests.has(name));
assert.strictEqual(
  selectedTests.length,
  retainedContractTests.size,
  'every retained contract test name must resolve uniquely to a test implementation',
);

const runStats = createRunStats();
for (const { name, fn } of selectedTests) {
  currentTestName = name;
  currentTestSkips = [];
  currentTestPureSkip = false;
  const childSkipsBefore = childSkipCount;
  let failed = false;
  try {
    fn();
  } catch (error) {
    failed = true;
    console.error(`not ok - ${name}`);
    console.error(error.stack || error.message);
    process.exitCode = 1;
  } finally {
    const testChildSkips = childSkipCount - childSkipsBefore;
    const outcome = recordTestOutcome(runStats, {
      failed,
      skips: currentTestSkips.length,
      pureSkip: currentTestPureSkip,
      childSkips: testChildSkips,
    });
    if (!failed) {
      if (outcome === 'pure-skip') {
        console.log(`ok - ${name} (skipped: ${currentTestSkips.length})`);
      } else if (outcome === 'partial-with-skips') {
        console.log(`ok - ${name} (partial: ${currentTestSkips.length} skipped, ${testChildSkips} child-skipped)`);
      } else {
        console.log(`ok - ${name}`);
      }
    }
    currentTestName = null;
    currentTestSkips = [];
    currentTestPureSkip = false;
  }
}

for (const home of tempHomes) {
  fs.rmSync(home, { recursive: true, force: true });
}

const summaryLine = formatRunSummary(runStats);
if (process.exitCode) {
  console.error(summaryLine);
} else {
  console.log(summaryLine);
}
if (skipRecords.length > 0) {
  console.log('# skip-summary (test -> reason):');
  for (const record of skipRecords) {
    console.log(`#   [${record.test}] (${record.pure ? 'pure-skip' : 'partial'}) ${record.reason}`);
  }
}
