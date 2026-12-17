'use strict';

const assert = require('assert');
const childProcess = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const pluginRoot = path.resolve(__dirname, '..');
const scratchParent = fs.realpathSync(os.tmpdir());
const root = fs.mkdtempSync(path.join(scratchParent, 'dw-cu-'));
const checker = path.join(pluginRoot, 'skills/check-updates/scripts/check-updates.js');
const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const secret = 'fixture-secret-must-never-appear';

function audit(overrides = {}, args = []) {
  const fixturePlatform = overrides.platform || 'win32';
  const home = fs.mkdtempSync(path.join(root, 'home-'));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  for (const name of ['npm', 'python', 'claude', 'codex', 'codegraph', 'openspec']) {
    fs.writeFileSync(path.join(bin, `${name}${fixturePlatform === 'win32' ? '.cmd' : ''}`), 'fixture only');
  }
  fs.mkdirSync(path.join(home, '.claude'));
  fs.writeFileSync(path.join(home, '.claude/settings.json'), '{}');
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { codegraph: { env: { TOKEN: secret } } } }));
  fs.mkdirSync(path.join(home, '.codex'));
  fs.writeFileSync(path.join(home, '.codex/config.toml'), '');
  fs.writeFileSync(path.join(home, '.codex/version.json'), JSON.stringify({ latest_version: '1.0.0', last_checked_at: overrides.cacheDate || new Date().toISOString() }));
  if (overrides.antigravity) {
    const config = path.join(home, '.gemini/config');
    const plugin = path.join(config, 'plugins/development-workflow');
    fs.mkdirSync(path.join(config, 'skills/custom'), { recursive: true });
    fs.mkdirSync(path.join(config, 'skills/.git'), { recursive: true });
    fs.mkdirSync(plugin, { recursive: true });
    fs.writeFileSync(path.join(plugin, 'plugin.json'), '{"name":"development-workflow"}');
    fs.writeFileSync(path.join(config, 'config.json'), '{"canary":true}');
    fs.writeFileSync(path.join(config, 'mcp_config.json'), JSON.stringify({ mcpServers: { codegraph: {}, agyOnly: { env: { TOKEN: secret } } } }));
    fs.writeFileSync(path.join(plugin, 'mcp_config.json'), '{"mcpServers":{"openspec":{}}}');
  }
  const preloader = path.join(home, 'external-command-fixture.cjs');
  fs.writeFileSync(preloader, `
    const fs = require('fs');
    const path = require('path');
    const fixture = ${JSON.stringify(overrides)};
    const origReadFileSync = fs.readFileSync;
    fs.readFileSync = function(target, ...rest) {
      if (typeof target === 'string' && path.basename(target).toLowerCase() === 'config.json'
        && target.toLowerCase().includes('.gemini')) {
        throw new Error('FORBIDDEN_CONFIG_JSON_READ: ' + target);
      }
      return origReadFileSync.call(this, target, ...rest);
    };
    // Only this isolated test child simulates the dispatch platform. All
    // external commands below are fakes; no native POSIX backend runs.
    Object.defineProperty(process, 'platform', { value: ${JSON.stringify(fixturePlatform)} });
    require('os').homedir = () => ${JSON.stringify(home)};
    let spawnCalls = 0;
    process.on('exit', () => require('fs').writeFileSync(${JSON.stringify(path.join(home, 'spawn-count.json'))}, JSON.stringify(spawnCalls)));
    const fakeCommand = (command, args) => {
      const name = path.basename(command).replace(/\\.(cmd|exe)$/i, '');
      const target = name === 'cmd' ? path.basename(args[3]).replace(/\\.cmd$/i, '') : name;
      const result = { status: 0, stdout: '', stderr: '' };
      if (target === 'npm') {
        if (args.includes('outdated')) return { ...result, ...(fixture.remote || { stdout: '{}' }) };
        if (fixture.npmTimeout) return { ...result, status: null, error: { code: 'ETIMEDOUT' } };
        result.stdout = JSON.stringify({ dependencies: { '@openai/codex': { version: '1.0.0' } } });
      } else if (target === 'python') {
        if (fixture.pipTimeout) return { ...result, status: null, error: { code: 'ETIMEDOUT' } };
        if (fixture.pipMissing) return { ...result, status: 1 };
        result.stdout = 'Version: 1.0.0';
      } else {
        if (fixture.cliTimeout === target) return { ...result, status: null, error: { code: 'ETIMEDOUT' } };
        result.stdout = target + ' 1.0.0\\n' + (fixture.extraOutput || '');
        if (fixture.cliFailure === target) result.status = 7;
      }
      return result;
    };
    const originalLoad = require('module')._load;
    require('module')._load = function(name, ...rest) {
      if (name.endsWith('/lib/posix-command-backend')) return {
        preparePosixCommandBackend: options => {
          if (fixture.prepareFailure) throw new Error('fixture preparation failure');
          return {pythonPath:options.pythonPath, supervisorPath:'/fixture-supervisor'};
        },
        runPosixCommand: async request => {
          spawnCalls += 1;
          if (!path.isAbsolute(request.executable)) throw new Error('executable must be resolved');
          const native = fakeCommand(request.executable, request.args);
          return {status:native.status, stdout:native.stdout, stderr:native.stderr, cleanup:'verified_absent',
            terminal:{cleanup:'verified_absent'}, supervisorClosed:true, outputComplete:true, reason:'child_exit',
            error:native.error, ...(fixture.posixResult || {})};
        },
      };
      return originalLoad.call(this, name, ...rest);
    };
    require('child_process').spawnSync = (command, args, options) => {
      spawnCalls += 1;
      if (args.some(value => String(value).endsWith('bounded-command-windows.ps1'))) {
        const request = JSON.parse(options.input);
        const native = fakeCommand(request.executable, request.args);
        return { status: 0, stdout: JSON.stringify({ status: native.error ? 'timed_out' : 'completed', cleanup: 'verified_absent', exitCode: native.status, stdout: native.stdout, stderr: native.stderr }), stderr: '' };
      }
      return fakeCommand(command, args);
    };
  `);
  const reportDirectory = overrides.reportDirectory || path.join(home, 'reports');
  const result = childProcess.spawnSync(process.execPath, ['--require', preloader, checker, '--report-directory', reportDirectory, ...(overrides.posix ? ['--posix-process-group', '--python-path', path.join(bin, 'python')] : []), ...args], {
    cwd: pluginRoot,
    env: { ...process.env, HOME: home, USERPROFILE: home, PATH: bin, npm_config_cache: path.join(home, 'npm-cache') },
    encoding: 'utf8', timeout: 20000, windowsHide: true,
  });
  assert.ifError(result.error);
  assert.strictEqual(result.status, overrides.expectedExit || 0, result.stderr);
  const files = fs.existsSync(reportDirectory) && fs.statSync(reportDirectory).isDirectory() ? fs.readdirSync(reportDirectory) : [];
  const report = files.length ? JSON.parse(fs.readFileSync(path.join(reportDirectory, files[0]), 'utf8')) : null;
  const spawnCalls = JSON.parse(fs.readFileSync(path.join(home, 'spawn-count.json'), 'utf8'));
  return { result, report, home, files, spawnCalls };
}

test('Antigravity disk checks add no commands or warnings and keep Claude provenance', () => {
  for (const antigravity of [false, true]) {
    const { report, spawnCalls, result } = audit({ antigravity });
    assert.strictEqual(spawnCalls, 7);
    assert.strictEqual(report.summary.has_warn, false);
    const row = (label, category) => report.items.find(item => item.Component === label && (!category || category === item.Category));
    for (const label of ['Antigravity local skills', 'Antigravity plugins', 'Antigravity MCP servers']) {
      assert(['OK', 'INFO'].includes(row(label).Status));
    }
    for (const category of ['CodeGraph', 'OpenSpec']) {
      assert.strictEqual(row('Antigravity MCP registration', category).Status, antigravity ? 'OK' : 'INFO');
    }
    assert.match(row('Claude MCP servers').Detail, /^1 configured/);
    assert.match(row('Antigravity plugins').Detail, /development-workflow.*full plugin bundle/);
    if (antigravity) {
      assert.match(result.stdout, /agyOnly/);
      assert.match(row('Antigravity local skills').Detail, /^1 /);
      assert.match(row('Antigravity plugins').Detail, /not confirmed/);
    }
    assert(!JSON.stringify(report).includes(secret));
  }
});

test('check-updates discovers workspace .agents/plugins.json full bundle without extra spawns or config.json reads', () => {
  const ws = fs.mkdtempSync(path.join(root, 'ws-bundle-'));
  const relParent = path.join(ws, 'local-plugins');
  const bundle = path.join(relParent, 'development-workflow');
  fs.mkdirSync(bundle, { recursive: true });
  for (const asset of ['plugin.json', 'hooks.json', '.claude-plugin', '.codex-plugin', 'hooks', 'rules', 'skills']) {
    fs.cpSync(path.join(pluginRoot, asset), path.join(bundle, asset), { recursive: true });
  }
  fs.mkdirSync(path.join(ws, '.agents'), { recursive: true });
  fs.writeFileSync(path.join(ws, '.agents/plugins.json'), JSON.stringify({
    entries: [{ path: './local-plugins', include_only: ['development-workflow'] }],
  }));
  const { report, spawnCalls } = audit({ antigravity: true }, ['--project-path', ws]);
  assert.strictEqual(spawnCalls, 7);
  assert.strictEqual(report.summary.has_warn, false);
  const row = report.items.find(item => item.Component === 'Antigravity plugins');
  assert.strictEqual(row.Status, 'OK');
  assert.match(row.Detail, /full plugin bundle present/);
  // Missing version in plugin.json or empty hooks.json must downgrade full bundle status
  const origPluginJson = fs.readFileSync(path.join(bundle, 'plugin.json'), 'utf8');
  const origHooksJson = fs.readFileSync(path.join(bundle, 'hooks.json'), 'utf8');
  fs.writeFileSync(path.join(bundle, 'plugin.json'), JSON.stringify({ name: 'development-workflow' }));
  const noVer = audit({}, ['--project-path', ws]);
  assert.strictEqual(noVer.spawnCalls, 7);
  assert.strictEqual(noVer.report.summary.has_warn, false);
  assert.strictEqual(noVer.report.items.find(item => item.Component === 'Antigravity plugins').Status, 'INFO');
  fs.writeFileSync(path.join(bundle, 'plugin.json'), origPluginJson);
  fs.writeFileSync(path.join(bundle, 'hooks.json'), '{}');
  const emptyHooks = audit({}, ['--project-path', ws]);
  assert.strictEqual(emptyHooks.spawnCalls, 7);
  assert.strictEqual(emptyHooks.report.items.find(item => item.Component === 'Antigravity plugins').Status, 'INFO');
  fs.writeFileSync(path.join(bundle, 'hooks.json'), origHooksJson);
  // Removing hooks/task-utils.js must downgrade full bundle status
  fs.rmSync(path.join(bundle, 'hooks/task-utils.js'));
  const incomplete = audit({}, ['--project-path', ws]);
  assert.strictEqual(incomplete.spawnCalls, 7);
  const row2 = incomplete.report.items.find(item => item.Component === 'Antigravity plugins');
  assert.strictEqual(row2.Status, 'INFO');
  assert.match(row2.Detail, /full plugin bundle not confirmed/);

  // Companion bundle (without bundled skills/) + all 16 local skills is OK
  const compWs = fs.mkdtempSync(path.join(root, 'ws-companion-'));
  const compBundle = path.join(compWs, 'local-plugins/development-workflow');
  fs.mkdirSync(compBundle, { recursive: true });
  for (const asset of ['plugin.json', 'hooks.json', '.claude-plugin', '.codex-plugin', 'hooks', 'rules']) {
    fs.cpSync(path.join(pluginRoot, asset), path.join(compBundle, asset), { recursive: true });
  }
  fs.mkdirSync(path.join(compWs, '.agents'), { recursive: true });
  fs.writeFileSync(path.join(compWs, '.agents/plugins.json'), JSON.stringify({
    entries: [{ path: './local-plugins', include_only: ['development-workflow'] }],
  }));
  // Preload helper injects local ~/.gemini/config/skills only when populated inside the returned home,
  // so verify partial companion vs full companion via an isolated script run with real temp HOME.
  const compHome = fs.mkdtempSync(path.join(root, 'home-comp-'));
  const compBin = path.join(compHome, 'bin');
  fs.mkdirSync(compBin);
  for (const name of ['npm', 'python', 'claude', 'codex', 'codegraph', 'openspec']) {
    fs.writeFileSync(path.join(compBin, `${name}.cmd`), 'fixture only');
  }
  fs.mkdirSync(path.join(compHome, '.claude'));
  fs.writeFileSync(path.join(compHome, '.claude/settings.json'), '{}');
  fs.writeFileSync(path.join(compHome, '.claude.json'), JSON.stringify({ mcpServers: { codegraph: {} } }));
  fs.mkdirSync(path.join(compHome, '.codex'));
  fs.writeFileSync(path.join(compHome, '.codex/config.toml'), '');
  fs.writeFileSync(path.join(compHome, '.codex/version.json'), JSON.stringify({ latest_version: '1.0.0', last_checked_at: new Date().toISOString() }));
  const { SKILL_IDS } = require(path.join(pluginRoot, 'hooks/skill-router'));
  const userSkillsDir = path.join(compHome, '.gemini/config/skills');
  for (const id of SKILL_IDS.slice(0, -1)) {
    fs.mkdirSync(path.join(userSkillsDir, id), { recursive: true });
    fs.writeFileSync(path.join(userSkillsDir, id, 'SKILL.md'), `---\nname: ${id}\n---\n`);
  }
  const compGlobalTarget = path.join(compHome, '.gemini/config/plugins/development-workflow');
  fs.cpSync(compBundle, compGlobalTarget, { recursive: true });
  const preloaderComp = path.join(compHome, 'preload.cjs');
  fs.writeFileSync(preloaderComp, `
    const path = require('path');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    require('os').homedir = () => ${JSON.stringify(compHome)};
    require('child_process').spawnSync = (command, args, options) => {
      if (args.some(v => String(v).endsWith('bounded-command-windows.ps1'))) {
        const req = JSON.parse(options.input);
        const tgt = path.basename(req.executable).replace(/\\.cmd$/i, '');
        const out = tgt === 'npm' ? (req.args.includes('outdated') ? '{}' : '{"dependencies":{"@openai/codex":{"version":"1.0.0"}}}')
          : tgt === 'python' ? 'Version: 1.0.0' : tgt + ' 1.0.0';
        return { status: 0, stdout: JSON.stringify({ status: 'completed', cleanup: 'verified_absent', exitCode: 0, stdout: out, stderr: '' }), stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    };
  `);
  const partialRes = childProcess.spawnSync(process.execPath, [
    '--require', preloaderComp, checker, '--no-remote', '--report-directory', path.join(compHome, 'reports-1'), '--project-path', compWs,
  ], { cwd: pluginRoot, env: { ...process.env, HOME: compHome, USERPROFILE: compHome, PATH: compBin }, encoding: 'utf8', windowsHide: true, timeout: 20000 });
  assert.strictEqual(partialRes.status, 0, partialRes.stderr);
  const partialReport = JSON.parse(fs.readFileSync(path.join(compHome, 'reports-1', fs.readdirSync(path.join(compHome, 'reports-1'))[0]), 'utf8'));
  const partialRow = partialReport.items.find(item => item.Component === 'Antigravity plugins');
  assert.strictEqual(partialRow.Status, 'INFO');
  assert.match(partialRow.Detail, /external local skills incomplete \(15\/16\)/);

  const lastId = SKILL_IDS[SKILL_IDS.length - 1];
  fs.mkdirSync(path.join(userSkillsDir, lastId), { recursive: true });
  fs.writeFileSync(path.join(userSkillsDir, lastId, 'SKILL.md'), `---\nname: ${lastId}\n---\n`);
  const fullCompRes = childProcess.spawnSync(process.execPath, [
    '--require', preloaderComp, checker, '--no-remote', '--report-directory', path.join(compHome, 'reports-2'), '--project-path', compWs,
  ], { cwd: pluginRoot, env: { ...process.env, HOME: compHome, USERPROFILE: compHome, PATH: compBin }, encoding: 'utf8', windowsHide: true, timeout: 20000 });
  assert.strictEqual(fullCompRes.status, 0, fullCompRes.stderr);
  const fullCompReport = JSON.parse(fs.readFileSync(path.join(compHome, 'reports-2', fs.readdirSync(path.join(compHome, 'reports-2'))[0]), 'utf8'));
  const compRow = fullCompReport.items.find(item => item.Component === 'Antigravity plugins');
  assert.strictEqual(compRow.Status, 'OK');
  assert.match(compRow.Detail, /companion bundle present/);
  assert.strictEqual(fullCompReport.summary.has_warn, false);
});

test('CLI timeout is a warning in rows and summary, never a version', () => {
  const { report } = audit({ cliTimeout: 'codex' });
  const row = report.items.find(item => item.Category === 'Codex' && item.Component === 'Codex CLI');
  assert.strictEqual(row.Status, 'WARN');
  assert.strictEqual(report.summary.has_warn, true);
  assert(!report.items.some(item => item.Category === 'Codex' && item.Component === 'version cache' && item.Status === 'UPDATE'));
});

test('nonzero CLI exit stays a warning even when its output contains a version', () => {
  const { report } = audit({ cliFailure: 'claude' });
  assert.strictEqual(report.items.find(item => item.Component === 'Claude Code CLI').Status, 'WARN');
});

test('npm and pip timeouts remain warnings rather than package absence', () => {
  const { report } = audit({ npmTimeout: true, pipTimeout: true });
  assert.strictEqual(report.items.find(item => item.Component === 'npm globals').Status, 'WARN');
  assert.strictEqual(report.items.find(item => item.Component === 'openspec-mcp').Status, 'WARN');
});

test('external diagnostics and multiline version output never copy secrets into results', () => {
  const { report, result } = audit({ extraOutput: secret, remote: { status: 1, stdout: '{}', stderr: secret } });
  assert(!JSON.stringify(report).includes(secret));
  assert(!result.stdout.includes(secret));
  assert.strictEqual(report.items.find(item => item.Component === 'npm outdated').Status, 'WARN');
  assert.strictEqual(report.items.find(item => item.Component === 'Codex CLI').Detail, '1.0.0');
});

test('invalid and future cache timestamps warn', () => {
  for (const cacheDate of ['not-a-date', '2026-02-31T00:00:00Z', '2999-01-01T00:00:00Z']) {
    const { report } = audit({ cacheDate });
    assert.strictEqual(report.items.find(item => item.Component === 'version cache age').Status, 'WARN');
  }
});

test('registry version fields are validated before reaching output', () => {
  const { report, result } = audit({ remote: { status: 1, stdout: JSON.stringify({ '@openai/codex': { current: '1.0.0', latest: `2.0.0 ${secret}` } }) } });
  assert.strictEqual(report.items.find(item => item.Category === 'Remote' && item.Component === '@openai/codex').Status, 'WARN');
  assert(!result.stdout.includes(secret));
  assert(!JSON.stringify(report).includes(secret));
});

test('npm outdated requires valid current and a strictly newer latest version', () => {
  for (const [current, latest, status] of [
    ['1.0.0', '2.0.0', 'UPDATE'],
    ['2.0.0', '1.0.0', 'OK'],
    ['2.0.0', '2.0.0', 'OK'],
    [undefined, '2.0.0', 'WARN'],
    ['invalid', '2.0.0', 'WARN'],
    ['1.0.0', 'invalid', 'WARN'],
  ]) {
    const { report, spawnCalls } = audit({ remote: { status: 1, stdout: JSON.stringify({ '@openai/codex': { current, latest } }) } });
    assert(spawnCalls > 0, 'parsing assertions must reach the fake command backend');
    const row = report.items.find(item => item.Category === 'Remote' && item.Component === '@openai/codex');
    assert.strictEqual(row.Status, status, JSON.stringify({ current, latest, row }));
    assert.strictEqual(report.summary.has_update, status === 'UPDATE');
  }
});

test('explicit POSIX backend completes awaited mock calls with bounded evidence', () => {
  for (const platform of ['linux','darwin']) {
    const {report, spawnCalls} = audit({platform, posix:true});
    assert.strictEqual(spawnCalls,7);
    assert.strictEqual(report.items.find(item=>item.Component==='Codex CLI').Status,'OK');
    assert.strictEqual(report.summary.command_backend,'posix-process-group');
    assert.strictEqual(report.summary.escaped_descendants,'unverified');
  }
});
test('POSIX preparation and terminal failures prevent subsequent command dispatch', () => {
  const prepared = audit({platform:'linux', posix:true, prepareFailure:true});
  assert.strictEqual(prepared.spawnCalls,0);
  for (const posixResult of [{cleanup:'unknown'},{terminal:null},{supervisorClosed:false},{outputComplete:false},
    {reason:'timeout_elapsed'},{status:null},{error:{code:'fixture'}}]) {
    const {report,spawnCalls} = audit({platform:'linux',posix:true,posixResult});
    assert.strictEqual(spawnCalls,1,JSON.stringify(posixResult));
    assert.strictEqual(report.items.find(item=>item.Component==='Codex CLI').Status,'WARN');
    assert(!report.items.some(item=>item.Status==='UPDATE'));
  }
});
test('ordinary POSIX nonzero exits preserve later checks and npm outdated semantics', () => {
  const {report,spawnCalls} = audit({platform:'linux',posix:true,pipMissing:true,cliFailure:'claude',
    remote:{status:1,stdout:JSON.stringify({'@openai/codex':{current:'1.0.0',latest:'2.0.0'}})}});
  assert.strictEqual(spawnCalls,7);
  assert.strictEqual(report.items.find(item=>item.Component==='Codex CLI').Status,'OK');
  assert.strictEqual(report.items.find(item=>item.Category==='Remote' && item.Component==='@openai/codex').Status,'UPDATE');
  assert(!report.items.some(item=>item.Detail?.includes('later commands not run')));
});

test('invalid POSIX CLI combinations are rejected before external dispatch', () => {
  for (const [platform,args] of [['win32',['--posix-process-group','--python-path','/python']],
    ['linux',['--posix-process-group']], ['linux',['--python-path','/python']], ['linux',['--portable-direct']]]) {
    const {spawnCalls,result} = audit({platform,expectedExit:2},args);
    assert.strictEqual(spawnCalls,0);assert.match(result.stderr,/COMMAND_BACKEND_OPTIONS/);
  }
});

test('POSIX policy holds without invoking an external command', () => {
  const { report, spawnCalls } = audit({ platform: 'linux' });
  assert.strictEqual(spawnCalls, 0);
  const row = report.items.find(item => item.Component === 'npm outdated');
  assert.strictEqual(row.Status, 'WARN');
  assert(row.Detail.startsWith('HOLD: owned descendant cleanup is unverified'));
  assert(!report.items.some(item => item.Status === 'UPDATE'));
});

test('present malformed registry package entries warn instead of implying no update', () => {
  for (const item of [null, false, 0, '', true, 1, '1.0.0', [], ['1.0.0'], {}]) {
    const { report } = audit({ remote: { status: 1, stdout: JSON.stringify({ '@openai/codex': item }) } });
    const row = report.items.find(entry => entry.Category === 'Remote' && entry.Component === '@openai/codex');
    assert.strictEqual(row.Status, 'WARN', JSON.stringify({ item, row }));
    assert.strictEqual(report.summary.has_update, false);
  }
  const { report } = audit({ remote: { status: 0, stdout: '{}' } });
  assert.strictEqual(report.items.find(entry => entry.Category === 'Remote' && entry.Component === '@openai/codex').Status, 'OK');
});

test('registry current and latest require strings without nested value coercion', () => {
  for (const [current, latest] of [
    [['1.0.0'], ['2.0.0']],
    [['1.0.0'], '2.0.0'],
    ['1.0.0', ['2.0.0']],
    [1.2, '2.0.0'],
    ['1.0.0', 2.2],
    [{ version: '1.0.0' }, '2.0.0'],
    ['1.0.0', { version: '2.0.0' }],
  ]) {
    const { report } = audit({ remote: { status: 1, stdout: JSON.stringify({ '@openai/codex': { current, latest } }) } });
    const row = report.items.find(entry => entry.Category === 'Remote' && entry.Component === '@openai/codex');
    assert.strictEqual(row.Status, 'WARN', JSON.stringify({ current, latest, row }));
    assert.strictEqual(report.summary.has_update, false);
  }
});

test('MCP configuration comes from supported configuration inventory without live claims', () => {
  const { report } = audit();
  const row = report.items.find(item => item.Category === 'MCP' && item.Component === 'codegraph');
  assert(row);
  assert.strictEqual(row.Status, 'INFO');
  assert(!JSON.stringify(report).includes(secret));
});

test('local no-report mode creates no report directory and reports no registry query', () => {
  const { report, files, result } = audit({}, ['--no-remote', '--no-report']);
  assert.strictEqual(report, null);
  assert.deepStrictEqual(files, []);
  assert(!result.stdout.includes('registry diagnostics omitted'));
});

test('reports use exclusive unique files and internally consistent row counts', () => {
  const reportDirectory = path.join(root, 'shared-reports');
  audit({ reportDirectory });
  audit({ reportDirectory });
  const names = fs.readdirSync(reportDirectory);
  assert.strictEqual(names.length, 2);
  for (const name of names) {
    const report = JSON.parse(fs.readFileSync(path.join(reportDirectory, name), 'utf8'));
    assert.strictEqual(report.summary.item_count, report.items.length);
  }
});

test('report write failure warns without printing raw filesystem diagnostics', () => {
  const reportDirectory = path.join(root, 'blocked-reports');
  fs.writeFileSync(reportDirectory, 'fixture');
  const { result } = audit({ reportDirectory }, ['--no-remote']);
  assert(result.stdout.includes('Report was not saved'));
  assert(!result.stdout.includes('EEXIST'));
});

function runBackend(args, timeoutMs = 3000, executable = process.execPath) {
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const result = childProcess.spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(pluginRoot, 'skills/check-updates/scripts/bounded-command-windows.ps1')], {
    input: JSON.stringify({ executable, args, timeoutMs, maxOutputBytes: 4096 }),
    cwd: root, env: { ...process.env, HOME: root, USERPROFILE: root, TEMP: root, TMP: root },
    encoding: 'utf8', timeout: timeoutMs + 15000, windowsHide: true,
  });
  assert.ifError(result.error);
  assert.strictEqual(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('Windows bounded backend captures output and proves an empty job', () => {
  if (process.platform !== 'win32') { console.log('# SKIP Windows Job Object requires Windows'); return; }
  const result = runBackend(['-e', 'process.stdout.write("fixture-output")']);
  assert.strictEqual(result.status, 'completed', JSON.stringify(result));
  assert.strictEqual(result.exitCode, 0);
  assert.strictEqual(result.stdout, 'fixture-output');
  assert.strictEqual(result.cleanup, 'verified_absent');
  assert.strictEqual(result.activeProcesses, 0);
  assert.strictEqual(result.atomicJobBinding, true);
});

test('Windows bounded backend times out and reclaims the owned job', () => {
  if (process.platform !== 'win32') { console.log('# SKIP Windows Job Object requires Windows'); return; }
  const result = runBackend(['-e', 'setInterval(()=>{},1000)'], 100);
  assert.strictEqual(result.status, 'timed_out', JSON.stringify(result));
  assert.strictEqual(result.cleanup, 'verified_absent');
  assert.strictEqual(result.activeProcesses, 0);
});

test('Windows bounded backend reclaims descendants after their parent exits', () => {
  if (process.platform !== 'win32') { console.log('# SKIP Windows Job Object requires Windows'); return; }
  const result = runBackend(['-e', 'require("child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{detached:true,stdio:"ignore"}).unref();process.stdout.write("parent-done")']);
  assert.strictEqual(result.status, 'completed', JSON.stringify(result));
  assert.strictEqual(result.stdout, 'parent-done');
  assert.strictEqual(result.cleanup, 'verified_absent');
  assert.strictEqual(result.activeProcesses, 0);
});

test('Windows bounded backend limits retained output bytes', () => {
  if (process.platform !== 'win32') { console.log('# SKIP Windows Job Object requires Windows'); return; }
  const result = runBackend(['-e', 'process.stdout.write("x".repeat(8192))']);
  assert.strictEqual(result.status, 'output_limit', JSON.stringify(result));
  assert.strictEqual(Buffer.byteLength(result.stdout), 4096);
  assert.strictEqual(result.cleanup, 'verified_absent');
});

test('Windows command shim paths with spaces preserve ordinary arguments', () => {
  if (process.platform !== 'win32') { console.log('# SKIP Windows command shims require Windows'); return; }
  const dir = path.join(root, 'shim folder (fixture)');
  fs.mkdirSync(dir);
  const shim = path.join(dir, 'npm.cmd');
  fs.writeFileSync(shim, '@echo off\r\nif /I "%1"=="list" (echo fixture-args-ok & exit /b 0)\r\nexit /b 7\r\n');
  const result = runBackend(['list', '-g', '--json'], 3000, shim);
  assert.strictEqual(result.status, 'completed', JSON.stringify(result));
  assert.strictEqual(result.exitCode, 0, JSON.stringify(result));
  assert.strictEqual(result.stdout.trim(), 'fixture-args-ok');
  assert.strictEqual(result.activeProcesses, 0);
});

test('Windows command shims preserve nonzero exit from nested batch branches', () => {
  if (process.platform !== 'win32') { console.log('# SKIP Windows command shims require Windows'); return; }
  const shim = path.join(root, 'nested-exit.cmd');
  fs.writeFileSync(shim, [
    '@echo off',
    'if /I "%1"=="outdated" (',
    '  if /I "empty-error"=="empty" exit /b 0',
    '  if /I "empty-error"=="empty-error" exit /b 1',
    '  if /I "empty-error"=="outdated" (echo fixture-branch & exit /b 1)',
    ')', 'exit /b 0', '',
  ].join('\r\n'));
  const result = runBackend(['outdated', '-g', '--json'], 3000, shim);
  assert.strictEqual(result.status, 'completed', JSON.stringify(result));
  assert.strictEqual(result.exitCode, 1, JSON.stringify(result));
  assert.strictEqual(result.stdout, '');
  assert.strictEqual(result.cleanup, 'verified_absent');
});

test('Windows CALL rejects caret paths before a second parse can select another shim', () => {
  if (process.platform !== 'win32') { console.log('# SKIP Windows command shims require Windows'); return; }
  const intendedDirectory = path.join(root, 'caret^name');
  const shadowDirectory = path.join(root, 'caret^^name');
  fs.mkdirSync(intendedDirectory);
  fs.mkdirSync(shadowDirectory);
  fs.writeFileSync(path.join(intendedDirectory, 'fixture.cmd'), '@echo off\r\necho intended\r\n');
  fs.writeFileSync(path.join(shadowDirectory, 'fixture.cmd'), '@echo off\r\necho shadow-double\r\n');
  const result = runBackend([], 3000, path.join(intendedDirectory, 'fixture.cmd'));
  assert.strictEqual(result.status, 'hold', JSON.stringify(result));
  assert.strictEqual(result.stdout, '');
  assert.strictEqual(result.atomicJobBinding, false);
  assert.strictEqual(result.cleanup, 'verified_absent');
});

test('an abrupt Windows backend exit after atomic creation reclaims its suspended child', () => {
  if (process.platform !== 'win32') { console.log('# SKIP Windows Job Object requires Windows'); return; }
  const original = fs.readFileSync(path.join(pluginRoot, 'skills/check-updates/scripts/bounded-command-windows.ps1'), 'utf8');
  const receipt = path.join(root, 'crash-created-pid.txt');
  const signal = path.join(root, 'crash-observer-ready.txt');
  const source = path.join(root, 'crash-backend.ps1');
  const anchor = 'result.atomicJobBinding = true;';
  assert.strictEqual(original.split(anchor).length, 2, 'fault injection point must be unique');
  fs.writeFileSync(source, original.replace(anchor, `${anchor}
            File.WriteAllText(${JSON.stringify(receipt)}, process.pid.ToString());
            for (int count = 0; count < 1000 && !File.Exists(${JSON.stringify(signal)}); count++) Thread.Sleep(10);
            Environment.Exit(86);`));
  const requestFile = path.join(root, 'crash-request.json');
  fs.writeFileSync(requestFile, JSON.stringify({ executable: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], timeoutMs: 3000, maxOutputBytes: 4096 }));
  const observer = path.join(root, 'crash-observer.ps1');
  const psQuote = value => `'${value.replace(/'/g, "''")}'`;
  fs.writeFileSync(observer, `
$ErrorActionPreference = 'Stop'
$backend = New-Object Diagnostics.Process
$backend.StartInfo.FileName = Join-Path $env:SystemRoot 'System32/WindowsPowerShell/v1.0/powershell.exe'
$backend.StartInfo.Arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + ${psQuote(source)} + '"'
$backend.StartInfo.UseShellExecute = $false
$backend.StartInfo.CreateNoWindow = $true
$backend.StartInfo.RedirectStandardInput = $true
$backend.StartInfo.RedirectStandardOutput = $true
$backend.StartInfo.RedirectStandardError = $true
$owned = $null
try {
  $null = $backend.Start()
  $backend.StandardInput.Write([IO.File]::ReadAllText(${psQuote(requestFile)}))
  $backend.StandardInput.Close()
  $deadline = [DateTime]::UtcNow.AddSeconds(10)
  while (-not [IO.File]::Exists(${psQuote(receipt)}) -and -not $backend.HasExited -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 10 }
  if (-not [IO.File]::Exists(${psQuote(receipt)})) { throw 'child creation receipt missing' }
  $createdPid = [int][IO.File]::ReadAllText(${psQuote(receipt)})
  $owned = [Diagnostics.Process]::GetProcessById($createdPid)
  $null = $owned.Handle # Bind the still-suspended, created child before allowing the fault.
  [IO.File]::WriteAllText(${psQuote(signal)}, 'observer-bound')
  if (-not $backend.WaitForExit(5000)) { throw 'faulting backend did not exit' }
  $absent = $owned.WaitForExit(5000)
  @{ backendExit = $backend.ExitCode; memberAbsent = $absent; observedBeforeCrash = $true } | ConvertTo-Json -Compress
} finally {
  if (-not $backend.HasExited) { $backend.Kill(); $null = $backend.WaitForExit(5000) }
  if ($owned) { $owned.Dispose() }
  $backend.Dispose()
}
`);
  const powershell = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const result = childProcess.spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', observer], {
    cwd: root, env: { ...process.env, HOME: root, USERPROFILE: root, TEMP: root, TMP: root },
    encoding: 'utf8', timeout: 25000, windowsHide: true,
  });
  assert.ifError(result.error);
  assert.strictEqual(result.status, 0, result.stderr);
  const evidence = JSON.parse(result.stdout);
  assert.strictEqual(evidence.backendExit, 86);
  assert.strictEqual(evidence.observedBeforeCrash, true);
  assert.strictEqual(evidence.memberAbsent, true);
});

let passed = 0;
try {
  for (const { name, fn } of tests) {
    try { fn(); passed += 1; console.log(`ok - ${name}`); }
    catch (error) { process.exitCode = 1; console.error(`not ok - ${name}\n${error.stack}`); }
  }
} finally {
  assert(path.resolve(root).startsWith(scratchParent + path.sep));
  fs.rmSync(root, { recursive: true, force: true });
}
console.log(`${passed}/${tests.length} check-updates behavior tests passed`);
