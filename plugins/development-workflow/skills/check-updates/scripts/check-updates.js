'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { SKILL_IDS } = require('../../../hooks/skill-router');
const { inspectNativeHooksManifest, resolveHome } = require('../../../hooks/task-utils');
const { checkPath, directories, discoverAntigravityPlugins, discoverMcpConfigurations, enabledPluginIds, pluginInstallPaths } = require('../../../hooks/tool-inventory');

async function main() {
const home = resolveHome();
const argv = process.argv.slice(2);
const options = {
  posixProcessGroup: argv.includes('--posix-process-group'),
  portableDirect: argv.includes('--portable-direct'),
  pythonPath: null,
  noRemote: argv.includes('--no-remote'),
  noReport: argv.includes('--no-report'),
  projectPath: process.cwd(),
  timeoutSec: 20,
  reportDirectory: path.join(home, '.claude', 'scripts'),
};
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === '--python-path' && argv[i + 1] && !argv[i + 1].startsWith('--')) options.pythonPath = argv[++i];
  if (argv[i] === '--project-path' && argv[i + 1]) options.projectPath = path.resolve(argv[++i]);
  if (argv[i] === '--command-timeout-sec' && argv[i + 1]) options.timeoutSec = Math.max(1, Math.min(600, Number(argv[++i]) || 20));
  if (argv[i] === '--report-directory' && argv[i + 1]) options.reportDirectory = path.resolve(argv[++i]);
}

let posixBackend, posixPrepared, backendHold = null;
if (options.portableDirect || options.pythonPath && !options.posixProcessGroup || options.posixProcessGroup && (process.platform === 'win32' || !options.pythonPath)) {
  console.error('COMMAND_BACKEND_OPTIONS: use --posix-process-group with --python-path on POSIX only');
  process.exitCode = 2; return;
}
if (options.posixProcessGroup) {
  try {
    posixBackend = require('../../dw-collaboration/scripts/lib/posix-command-backend');
    posixPrepared = await posixBackend.preparePosixCommandBackend({pythonPath:options.pythonPath});
  } catch { backendHold = 'HOLD: POSIX backend preparation failed; commands not run'; }
}
const rows = [];
let hasUpdate = false;
let hasWarn = false;
let hasError = false;
const separator = '='.repeat(78);
function section(title) { console.log(`\n${separator}\n  ${title}\n${separator}`); }
function add(category, component, status, detail, data = {}) {
  const icon = { OK: '[OK]', UPDATE: '[UP]', WARN: '[!!]', INFO: '[..]', MISSING: '[--]', ERROR: '[ER]' }[status] || '[??]';
  console.log(`  ${icon.padEnd(5)} ${String(component).padEnd(38)} ${detail}`);
  rows.push({ Category: category, Component: component, Status: status, Detail: String(detail), ...data });
  if (status === 'UPDATE') hasUpdate = true;
  if (status === 'WARN') hasWarn = true;
  if (status === 'ERROR') hasError = true;
}
function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }
function exists(file) { try { return fs.existsSync(file); } catch { return false; } }
function countDirs(dir) { try { return fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory() && !e.isSymbolicLink() && !e.name.startsWith('.')).length; } catch { return null; } }
const commandPaths = new Map();
function commandPath(name) {
  if (commandPaths.has(name)) return commandPaths.get(name);
  const pathEntries = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const extensions = process.platform === 'win32'
    ? String(process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : [''];
  const candidates = [];
  for (const entry of pathEntries) {
    if (path.isAbsolute(name)) candidates.push(name);
    else if (process.platform === 'win32' && !path.extname(name)) {
      for (const extension of extensions) candidates.push(path.join(entry, `${name}${extension.toLowerCase()}`));
      candidates.push(path.join(entry, name));
    } else candidates.push(path.join(entry, name));
  }
  for (const candidate of candidates) {
    try { if (fs.statSync(candidate).isFile()) { commandPaths.set(name, candidate); return candidate; } } catch { /* keep searching */ }
  }
  commandPaths.set(name, null);
  return null;
}
async function run(name, args = []) {
  const executable = commandPath(name) || name;
  if (process.platform !== 'win32') {
    if (backendHold) return {code:null, stdout:'', stderr:'', timedOut:false, reason:backendHold};
    if (posixPrepared) {
      let value;
      try { value = await posixBackend.runPosixCommand({...posixPrepared, executable, args, cwd:options.projectPath, env:process.env, timeoutMs:options.timeoutSec * 1000, maxOutputBytes:65536}); }
      catch { backendHold = 'HOLD: POSIX backend failed; later commands not run'; }
      if (!value || value.error || value.cleanup !== 'verified_absent' || !value.terminal || value.supervisorClosed !== true || value.outputComplete !== true || value.releaseError || value.reason !== 'child_exit' || value.status == null) {
        backendHold = value?.reason === 'timeout_elapsed' ? 'HOLD: POSIX command timed out; later commands not run'
          : value?.reason === 'output_limit' ? 'HOLD: POSIX command output limit exceeded; later commands not run'
          : 'HOLD: POSIX command boundary failed; later commands not run';
        return {code:null, stdout:'', stderr:'', timedOut:value?.reason === 'timeout_elapsed', reason:backendHold};
      }
      return {code:value.status, stdout:String(value.stdout || ''), stderr:String(value.stderr || ''), timedOut:false, reason:null};
    }
    return { code: null, stdout: '', stderr: '', timedOut: false, reason: 'HOLD: owned descendant cleanup is unverified on this platform' };
  }
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const result = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'bounded-command-windows.ps1')], {
    input: JSON.stringify({ executable, args, timeoutMs: options.timeoutSec * 1000, maxOutputBytes: 65536 }),
    encoding: 'utf8', timeout: options.timeoutSec * 1000 + 15000, maxBuffer: 1024 * 1024, windowsHide: true, shell: false,
  });
  if (result.error || result.status !== 0) return { code: null, stdout: '', stderr: '', timedOut: result.error?.code === 'ETIMEDOUT', reason: result.error?.code === 'ETIMEDOUT' ? 'HOLD: command backend timed out; cleanup unverified' : 'HOLD: command backend failed; cleanup unverified' };
  try {
    const value = JSON.parse(result.stdout);
    if (value.cleanup !== 'verified_absent' || !['completed', 'timed_out', 'output_limit', 'hold'].includes(value.status)) throw new Error();
    return { code: value.exitCode, stdout: String(value.stdout || ''), stderr: String(value.stderr || ''), timedOut: value.status === 'timed_out', reason: value.status === 'completed' ? null : value.status === 'timed_out' ? 'command timed out' : value.status === 'output_limit' ? 'command output limit exceeded' : 'HOLD: command unavailable; cleanup verified' };
  } catch { return { code: null, stdout: '', stderr: '', timedOut: false, reason: 'HOLD: command backend response invalid; cleanup unverified' }; }
}
async function cliVersion(name) {
  if (!commandPath(name)) return { status: 'MISSING', version: null, detail: `${name} not found on PATH` };
  const r = await run(name, ['--version']);
  if (r.reason || r.code !== 0) return { status: 'WARN', version: null, detail: r.reason || 'version command failed' };
  const version = safeVersion(r.stdout || r.stderr, name);
  return version ? { status: 'OK', version, detail: version } : { status: 'WARN', version: null, detail: 'version response invalid' };
}

function safeVersion(value, label) {
  const text = String(value || '').trim().split(/\r?\n/, 1)[0];
  const escaped = label ? label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : null;
  const prefix = escaped ? `(?:(?:${escaped}|codex-cli)\\s+v?)?` : 'v?';
  const match = text.match(new RegExp(`^${prefix}(\\d{1,5}\\.\\d{1,5}(?:\\.\\d{1,5})?)(?:\\s+\\([^\\r\\n]{0,80}\\))?$`, 'i'));
  return match ? match[1] : null;
}


function normalizeVersion(v) { const m = String(v || '').match(/\d+(?:\.\d+){0,2}/); return m ? m[0].split('.').map(Number) : null; }
function compareVersion(a, b) { const x = normalizeVersion(a) || [0], y = normalizeVersion(b) || [0]; for (let i = 0; i < 3; i += 1) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); return 0; }
async function npmGlobals() {
  if (!commandPath('npm')) return null;
  const r = await run('npm', ['list', '-g', '--depth=0', '--json']);
  if (r.reason || r.code !== 0) { add('Local', 'npm globals', 'WARN', r.reason || 'global package inventory failed'); return null; }
  try { const value = JSON.parse(r.stdout); if (!value || typeof value !== 'object' || Array.isArray(value) || value.error) throw new Error(); return value; }
  catch { add('Local', 'npm globals', 'WARN', 'global package inventory response invalid'); return null; }
}
function npmVersion(deps, pkg) { return deps?.dependencies?.[pkg] ? safeVersion(deps.dependencies[pkg].version || deps.dependencies[pkg]) : null; }
async function pipVersion(pkg) {
  if (!commandPath('python')) return { status: 'INFO', detail: 'python not found; pip package unchecked' };
  const r = await run('python', ['-m', 'pip', 'show', pkg]);
  if (r.reason) return { status: 'WARN', detail: r.reason };
  if (r.code === 1) return { status: 'INFO', detail: 'pip package not found' };
  if (r.code !== 0) return { status: 'WARN', detail: 'pip inventory failed' };
  const line = r.stdout.split(/\r?\n/).find(v => v.startsWith('Version:'));
  const version = line ? safeVersion(line.slice(8).trim()) : null;
  return version ? { status: 'OK', detail: `pip package v${version}` } : { status: 'WARN', detail: 'pip version response invalid' };
}
function codexMcpNames() {
  const file = path.join(home, '.codex', 'config.toml');
  if (!exists(file)) return [];
  try { return fs.readFileSync(file, 'utf8').split(/\r?\n/).map(l => { const m = l.match(/^\s*\[mcp_servers\.([^\.\]]+)/); return m && m[1]; }).filter(Boolean); }
  catch { add('Codex', 'MCP configuration', 'WARN', 'configuration could not be read'); return []; }
}
const versions = new Map();
async function checkCli(category, name, label, pkg, deps) { const v = await cliVersion(name); versions.set(name, v); const nv = npmVersion(deps, pkg); if (v.status === 'MISSING' && nv) add(category, label, 'INFO', `CLI absent; npm global v${nv}`); else add(category, label, v.status, v.detail); }
async function checkRemote(deps) {
  section('7. Remote npm update check');
  if (options.noRemote) {
    add('Remote', 'npm outdated', 'INFO', 'skipped because --no-remote was specified');
    return;
  }
  if (!commandPath('npm')) {
    add('Remote', 'npm outdated', 'MISSING', 'npm not found');
    return;
  }
  const r = await run('npm', ['outdated', '-g', '--json']);
  if (r.reason) {
    add('Remote', 'npm outdated', 'WARN', r.reason);
    return;
  }
  const raw = r.stdout.trim();
  let data = null;
  if (raw) {
    try { data = JSON.parse(raw); } catch { data = null; }
  } else if (r.code === 0 && !r.stderr.trim()) {
    // npm outdated exits zero with no output when all tracked packages are current.
    data = {};
  }
  const packages = ['@colbymchenry/codegraph', '@fission-ai/openspec', '@openai/codex'];
  const hasStderr = Boolean(r.stderr.trim());
  const registryError = !data || typeof data !== 'object' || Array.isArray(data) || data.error;
  const hasUnexpectedExit = r.code !== 0 && !(r.code === 1 && data && typeof data === 'object' && !Array.isArray(data) && !data.error && Object.keys(data).length > 0 && !hasStderr);
  const uncertain = registryError || hasStderr || hasUnexpectedExit;
  if (uncertain) {
    let detail = data && data.error ? 'registry returned an error' : !raw ? 'registry returned no output' : !data ? 'registry returned non-JSON output' : 'registry response was incomplete';
    if (hasStderr) detail += '; registry diagnostics omitted';
    add('Remote', 'npm outdated', 'WARN', detail);
    if (!data || data.error) return;
  }
  for (const pkg of packages) {
    const hasItem = Object.prototype.hasOwnProperty.call(data, pkg);
    const item = data[pkg];
    const validItem = hasItem && item !== null && typeof item === 'object' && !Array.isArray(item);
    const current = validItem && typeof item.current === 'string' && safeVersion(item.current);
    const latest = validItem && typeof item.latest === 'string' && safeVersion(item.latest);
    if (current && latest) add('Remote', pkg, compareVersion(current, latest) < 0 ? 'UPDATE' : 'OK', `installed ${current}; latest ${latest}`);
    else if (hasItem) add('Remote', pkg, 'WARN', 'registry package entry or version invalid');
    else if (uncertain) add('Remote', pkg, 'INFO', 'registry response uncertain; package status unavailable');
    else if (npmVersion(deps, pkg)) add('Remote', pkg, 'OK', `installed v${npmVersion(deps, pkg)}; not listed as outdated`);
    else add('Remote', pkg, 'MISSING', 'not installed globally');
  }
}

const deps = await npmGlobals();
const settings = readJson(path.join(home, '.claude', 'settings.json'));
const antigravityPlugins = discoverAntigravityPlugins(home, options.projectPath);
const mcpConfigurations = discoverMcpConfigurations(home, pluginInstallPaths(home, enabledPluginIds(home)), options.projectPath, antigravityPlugins);
const claudeMcp = new Set(mcpConfigurations.filter(item => item.host !== 'antigravity').map(item => item.name));
const agyMcp = new Set(mcpConfigurations.filter(item => item.host === 'antigravity').map(item => item.name));
function agyRegistration(category, name) {
  const found = agyMcp.has(name);
  add(category, 'Antigravity MCP registration', found ? 'OK' : 'INFO',
    found ? name + ' configured; live availability unchecked' : 'not found in supported local config');
}
function isSafeFile(target) {
  try {
    checkPath(target);
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}
function countSkillPackageEntries(skillsRoot) {
  let present = 0;
  for (const id of SKILL_IDS) {
    if (isSafeFile(path.join(skillsRoot, id, 'SKILL.md'))) present += 1;
  }
  return present;
}
function bundleState({ name, installPath }, externalSkillsDir) {
  if (name !== 'development-workflow') return { kind: 'other' };
  const manifestFiles = ['plugin.json', '.claude-plugin/plugin.json', '.codex-plugin/plugin.json'];
  const coreFiles = [
    'hooks/task-utils.js',
    'hooks/session-rules.js',
    'hooks/session-start.js',
    'hooks/skill-router.js',
    'hooks/tool-inventory.js',
    'rules/development-workflow.md',
    'rules/rules-selection.md',
    'rules/ai-agent-dev.md',
    'rules/ai-rag-system.md',
    'rules/architecture-api-design.md',
    'rules/security-code-audit.md',
    'rules/security-pentest.md',
    'rules/testing-methodology.md',
  ];
  for (const file of manifestFiles) {
    const target = path.join(installPath, file);
    try {
      checkPath(target);
      if (!fs.statSync(target).isFile()) return { kind: 'incomplete' };
      const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { kind: 'incomplete' };
      if (typeof parsed.version !== 'string' || !parsed.version.trim()) return { kind: 'incomplete' };
      if (file === 'plugin.json' && parsed.disabled === true) return { kind: 'incomplete' };
    } catch {
      return { kind: 'incomplete' };
    }
  }
  try {
    const hooksTarget = path.join(installPath, 'hooks.json');
    checkPath(hooksTarget);
    if (!fs.statSync(hooksTarget).isFile()) return { kind: 'incomplete' };
    const parsedHooks = JSON.parse(fs.readFileSync(hooksTarget, 'utf8'));
    const registeredScripts = inspectNativeHooksManifest(parsedHooks);
    if (!registeredScripts.includes('session-start.js') || !registeredScripts.includes('skill-router.js')) {
      return { kind: 'incomplete' };
    }
  } catch {
    return { kind: 'incomplete' };
  }
  if (!coreFiles.every(file => isSafeFile(path.join(installPath, file)))) {
    return { kind: 'incomplete' };
  }
  const bundledSkillsDir = path.join(installPath, 'skills');
  if (fs.existsSync(bundledSkillsDir)) {
    const bundledCount = countSkillPackageEntries(bundledSkillsDir);
    return { kind: bundledCount === SKILL_IDS.length ? 'full' : 'incomplete' };
  }
  const externalCount = countSkillPackageEntries(externalSkillsDir);
  return externalCount === SKILL_IDS.length
    ? { kind: 'companion' }
    : { kind: 'companion-missing-skills', present: externalCount };
}
const codexMcp = codexMcpNames();
section('1. Claude Code and plugins');
await checkCli('Claude', 'claude', 'Claude Code CLI', '@anthropic-ai/claude-code', deps);
if (settings) add('Claude', 'enabledPlugins', 'INFO', `${Object.keys(settings.enabledPlugins || {}).length} configured`); else add('Claude', 'settings.json', 'WARN', 'not found or invalid JSON');
const cacheCount = countDirs(path.join(home, '.claude', 'plugins', 'cache')); add('Claude', 'plugin cache', 'INFO', cacheCount == null ? 'not found' : `${cacheCount} marketplace cache directories`);
section('2. MCP servers'); if (claudeMcp.size) { add('MCP', 'Claude MCP servers', 'INFO', `${claudeMcp.size} configured; live availability unchecked`); for (const n of [...claudeMcp].sort()) add('MCP', n, 'INFO', 'configured; live availability unchecked'); } else add('MCP', 'Claude MCP servers', 'INFO', 'no configured entries found in supported local sources');
add('MCP', 'Antigravity MCP servers', 'INFO', agyMcp.size + ' configured; live availability unchecked');
for (const name of [...agyMcp].sort()) add('MCP', name, 'INFO', 'configured for Antigravity; live availability unchecked');
section('3. CodeGraph'); await checkCli('CodeGraph', 'codegraph', 'CodeGraph CLI', '@colbymchenry/codegraph', deps); add('CodeGraph', 'Claude MCP registration', claudeMcp.has('codegraph') ? 'OK' : 'WARN', claudeMcp.has('codegraph') ? 'codegraph configured' : 'codegraph not found in Claude MCP config'); add('CodeGraph', 'Codex MCP registration', codexMcp.includes('codegraph') ? 'OK' : 'INFO', codexMcp.includes('codegraph') ? 'codegraph configured' : 'not registered in Codex config'); add('CodeGraph', 'project index', exists(path.join(options.projectPath, '.codegraph')) ? 'OK' : 'INFO', exists(path.join(options.projectPath, '.codegraph')) ? '.codegraph exists in project' : 'current project is not indexed'); add('CodeGraph', 'global index directory', exists(path.join(home, '.claude', '.codegraph')) ? 'OK' : 'INFO', exists(path.join(home, '.claude', '.codegraph')) ? 'global index exists' : 'not found');
agyRegistration('CodeGraph', 'codegraph');
section('4. OpenSpec'); await checkCli('OpenSpec', 'openspec', 'OpenSpec CLI', '@fission-ai/openspec', deps); const specRoot = path.join(options.projectPath, 'openspec'); if (exists(specRoot)) add('OpenSpec', 'project directory', 'OK', `openspec/ exists; specs=${countDirs(path.join(specRoot, 'specs')) || 0}, changes=${countDirs(path.join(specRoot, 'changes')) || 0}`); else add('OpenSpec', 'project directory', 'INFO', 'current project has no openspec/ directory'); const omcp = await pipVersion('openspec-mcp'); add('OpenSpec', 'openspec-mcp', omcp.status, omcp.detail); add('OpenSpec', 'Claude MCP registration', 'INFO', claudeMcp.has('openspec') ? 'openspec configured; live availability unchecked' : 'not found in supported local config'); add('OpenSpec', 'Codex MCP registration', 'INFO', codexMcp.some(n => n.includes('openspec')) ? 'openspec configured; live availability unchecked' : 'not found in supported local config');
agyRegistration('OpenSpec', 'openspec');
section('5. Codex');
await checkCli('Codex', 'codex', 'Codex CLI', '@openai/codex', deps);
const cconfig = path.join(home, '.codex', 'config.toml');
add('Codex', 'config.toml', exists(cconfig) ? 'OK' : 'WARN', exists(cconfig) ? 'exists; sensitive values not printed' : 'not found');
const cv = readJson(path.join(home, '.codex', 'version.json'));
if (cv) {
  const installed = versions.get('codex').version;
  const latest = safeVersion(cv.latest_version);
  if (installed && latest) add('Codex', 'version cache', compareVersion(installed, latest) < 0 ? 'UPDATE' : 'OK', `installed ${installed}; cached latest ${latest}`);
  else add('Codex', 'version cache', 'INFO', 'version comparison unavailable');
  const rawCheckedAt = cv.last_checked_at;
  let checkedAt = typeof rawCheckedAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(rawCheckedAt) ? Date.parse(rawCheckedAt) : NaN;
  if (Number.isFinite(checkedAt) && new Date(checkedAt).toISOString().slice(0, 19) !== rawCheckedAt.slice(0, 19)) checkedAt = NaN;
  const age = (Date.now() - checkedAt) / 86400000;
  add('Codex', 'version cache age', !Number.isFinite(age) || age < 0 || age > 7 ? 'WARN' : 'OK', Number.isFinite(age) && age >= 0 ? `last checked ${age.toFixed(1)} days ago` : 'last_checked_at invalid or in the future');
} else add('Codex', 'version.json', 'INFO', 'not found or invalid JSON');
add('Codex', 'MCP servers', 'INFO', codexMcp.length ? `${codexMcp.length} configured; live availability unchecked` : 'none configured');
const codexSkills = countDirs(path.join(home, '.codex', 'skills'));
add('Codex', 'skills', 'INFO', codexSkills == null ? 'skills directory not found' : `${codexSkills} installed`);
const codexRules = countDirs(path.join(home, '.codex', 'rules'));
if (codexRules != null) add('Codex', 'rules', 'INFO', `${codexRules} installed`);
section('6. Skills'); for (const [label, dir, detail] of [['CC Switch skills', path.join(home, '.cc-switch', 'skills'), 'update via CC Switch workflow'], ['Claude local skills', path.join(home, '.claude', 'skills'), ''], ['Codex skills', path.join(home, '.codex', 'skills'), '']]) { const n=countDirs(dir); add('Skills', label, 'INFO', n == null ? 'not found' : `${n} installed${detail ? `; ${detail}` : ''}`); }
const localSkillsDir = path.join(home, '.gemini', 'config', 'skills');
const localSkills = directories(localSkillsDir);
add('Skills', 'Antigravity local skills', 'INFO', localSkills.length + ' directories on disk');
const bundleStates = antigravityPlugins.map(plugin => bundleState(plugin, localSkillsDir));
const externalDwCount = countSkillPackageEntries(localSkillsDir);
if (bundleStates.some(item => item.kind === 'full')) {
  add('Plugins', 'Antigravity plugins', 'OK',
    antigravityPlugins.length + ' discovered; development-workflow full plugin bundle present'
    + (externalDwCount === SKILL_IDS.length ? ' (with coexisting local skills)' : '') + '; UI overrides unchecked');
} else if (bundleStates.some(item => item.kind === 'companion')) {
  add('Plugins', 'Antigravity plugins', 'OK',
    antigravityPlugins.length + ' discovered; development-workflow companion bundle present (hooks/rules coexisting with Antigravity local skills); UI overrides unchecked');
} else {
  const partialCompanion = bundleStates.find(item => item.kind === 'companion-missing-skills');
  add('Plugins', 'Antigravity plugins', 'INFO', partialCompanion
    ? antigravityPlugins.length + ' discovered; development-workflow companion runtime present, external local skills incomplete ('
      + partialCompanion.present + '/' + SKILL_IDS.length + '); UI overrides unchecked'
    : antigravityPlugins.length + ' discovered; development-workflow full plugin bundle not confirmed; UI overrides unchecked');
}
await checkRemote(deps);
const summary = { command_backend: options.posixProcessGroup ? 'posix-process-group' : process.platform === 'win32' ? 'windows-job' : 'hold', escaped_descendants: process.platform === 'win32' ? 'job-bound' : 'unverified', generated_at: new Date().toISOString(), project_path: options.projectPath, check_remote: !options.noRemote, no_remote: options.noRemote, has_update: hasUpdate, has_warn: hasWarn, has_error: hasError, item_count: rows.length };
let reportMessage = 'Report file skipped because --no-report was specified';
if (!options.noReport) {
  try {
    fs.mkdirSync(options.reportDirectory, { recursive: true });
    const report = path.join(options.reportDirectory, `update-report-${crypto.randomUUID()}.json`);
    fs.writeFileSync(report, JSON.stringify({ summary, items: rows }, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
    reportMessage = `Report saved: ${report}`;
  } catch {
    reportMessage = 'Report was not saved';
    add('Report', 'write report', 'WARN', 'report destination unavailable');
  }
}
summary.has_warn = hasWarn;
summary.item_count = rows.length;
section('8. Summary'); console.log(hasError ? '  Errors found; inspect ERROR rows.' : hasUpdate ? '  Updates available.' : hasWarn ? '  No confirmed updates, but warnings need attention.' : '  No confirmed updates in this check.'); console.log(`\n  ${reportMessage}`);
process.exitCode = 0;

}
main().catch(() => { console.error("CHECK_UPDATES_FAILED: audit incomplete"); process.exitCode = 2; });
