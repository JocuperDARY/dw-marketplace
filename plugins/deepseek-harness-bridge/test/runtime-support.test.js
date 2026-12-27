import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stageRuntimeSupport, RUNTIME_SUPPORT_HELPER } from '../src/runtime-support.js';

const exec = promisify(execFile);
const base = dirname(fileURLToPath(import.meta.url));
const helper = join(base, '../scripts/Invoke-BridgeProcess.ps1');
const child = join(base, 'fixtures/runtime-child.js');
const quote = value => `'${value.replaceAll("'", "''")}'`;
const windows = { skip: process.platform !== 'win32', timeout: 30000 };
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'bridge-runtime-'));
  t.after(async () => {
    if (t.passed) await rm(root, { recursive: true, force: true });
    else t.diagnostic(`Retained runtime failure evidence: ${root}`);
  });
  return root;
}
async function invoke(root, { args = ['echo'], output = 'artifacts/run-001', exe = process.execPath, cwd = root, shell = 'powershell.exe' } = {}) {
  const command = `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); . ${quote(helper)}; Invoke-BridgeProcess -FilePath ${quote(exe)} -WorkingDirectory ${quote(cwd)} -OutputDirectory ${quote(output)} -ArgumentList @(${[child, ...args].map(quote).join(',')}) | ConvertTo-Json -Compress`;
  const result = await exec(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], { windowsHide: true, timeout: 25000, maxBuffer: 1024 * 1024 });
  return JSON.parse(result.stdout.trim().replace(/^\uFEFF/, ''));
}

test('runtime support stages helper hash and process-only manifest in an empty workspace', async t => {
  const root = await fixture(t);
  const workspace = join(root, 'new');
  const state = join(root, 'state');
  await mkdir(workspace); await mkdir(state); await writeFile(join(state, 'sentinel'), 'unchanged');
  const result = await stageRuntimeSupport(workspace, { nodePath: 'test-node', nodeVersion: '24.test' });
  const manifest = JSON.parse(await readFile(result.manifestPath, 'utf8'));
  assert.deepEqual(await readdir(workspace), ['.bridge-runtime']);
  assert.equal(manifest.helper.relativePath, RUNTIME_SUPPORT_HELPER);
  assert.equal(manifest.helper.sha256, createHash('sha256').update(await readFile(result.helperPath)).digest('hex'));
  assert.equal(manifest.node.path, 'test-node');
  assert.equal(manifest.node.version, '24.test');
  assert.equal(manifest.node.childProcessVerified, false);
  assert.equal(manifest.node.evidence, 'current-bridge-process-only');
  assert.equal(await readFile(join(state, 'sentinel'), 'utf8'), 'unchanged');
  await assert.rejects(stageRuntimeSupport(workspace), { code: 'RUNTIME_SUPPORT_EXISTS' });
  await assert.rejects(stageRuntimeSupport(join(root, 'missing')), { code: 'ENOENT' });
});

test('runtime staging refuses occupied workspace and junction ancestry', windows, async t => {
  const root = await fixture(t);
  await writeFile(join(root, 'sentinel'), 'preserve');
  await assert.rejects(stageRuntimeSupport(root), { code: 'RUNTIME_SUPPORT_EXISTS' });
  const target = join(root, 'target'); await mkdir(target);
  const link = join(root, 'link'); await symlink(target, link, 'junction');
  await assert.rejects(stageRuntimeSupport(link), { code: 'RUNTIME_SUPPORT_REPARSE' });
  assert.deepEqual(await readdir(target), []);
});

test('real PowerShell preserves argv, cwd, stream bytes and nonzero exit', windows, async t => {
  const root = await fixture(t);
  const values = ['', 'a b', 'a"b', 'trailing slash\\', 'quoted end \\', '中文', '& | ; $() ` < > %PATH%', 'back\\\\"quote'];
  const receipt = await invoke(root, { args: ['echo', ...values] });
  assert.equal(receipt.exitCode, 7);
  assert.deepEqual(JSON.parse(await readFile(receipt.stdoutPath, 'utf8')), { args: values, cwd: root });
  assert.equal(await readFile(receipt.stderrPath, 'utf8'), 'stderr-中文');
  assert.equal(receipt.stdoutPath, join(root, 'artifacts/run-001/stdout.log'));
  assert.deepEqual(Object.keys(receipt).sort(), ['endedAt', 'exitCode', 'startedAt', 'stderrPath', 'stdoutPath']);
  assert.ok(Date.parse(receipt.endedAt) >= Date.parse(receipt.startedAt));
});

test('PowerShell resolves native executable names and paths relative to the launcher', windows, async t => {
  const root = await fixture(t);
  for (const [output, exe] of [['by-name', 'node'], ['by-path', relative(process.cwd(), process.execPath)]]) {
    const receipt = await invoke(root, { output, exe });
    assert.equal(receipt.exitCode, 7);
    assert.deepEqual(JSON.parse(await readFile(receipt.stdoutPath, 'utf8')), { args: [], cwd: root });
  }
});

test('real PowerShell drains concurrent stdout and stderr beyond pipe buffers', windows, async t => {
  const root = await fixture(t);
  const receipt = await invoke(root, { args: ['large'] });
  assert.equal(receipt.exitCode, 0);
  for (const path of [receipt.stdoutPath, receipt.stderrPath]) assert.equal((await stat(path)).size, 2 * 1024 * 1024);
});

test('missing executable rejects without fabricating a receipt', windows, async t => {
  const root = await fixture(t);
  await assert.rejects(invoke(root, { exe: join(root, 'missing.exe') }), error => {
    assert.match(error.stderr, /no successful receipt/);
    assert.equal(error.stdout.trim(), '');
    return true;
  });
});

test('existing, traversal, rooted and junction output directories are rejected without overwrite', windows, async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'existing')); await writeFile(join(root, 'existing/sentinel'), 'preserve');
  const target = join(root, 'target'); await mkdir(target);
  await symlink(target, join(root, 'linked'), 'junction');
  for (const output of ['existing', '../escape', 'artifacts/../escape', join(root, 'absolute'), 'linked/new']) {
    await assert.rejects(invoke(root, { output }));
  }
  assert.equal(await readFile(join(root, 'existing/sentinel'), 'utf8'), 'preserve');
  assert.deepEqual(await readdir(target), []);
  await assert.rejects(stat(join(root, 'absolute')), { code: 'ENOENT' });
});

test('PowerShell 7 ArgumentList preserves Windows argv and streams', windows, async t => {
  const root = await fixture(t);
  const values = ['', 'space value', 'quote"value', 'ends with \\', '中文', '&;|$()`'];
  let shell;
  try {
    shell = (await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-Command pwsh.exe -ErrorAction Stop).Source'], { windowsHide: true })).stdout.trim();
  } catch { t.skip('PowerShell 7 is not installed'); return; }
  const receipt = await invoke(root, { args: ['echo', ...values], shell });
  assert.equal(receipt.exitCode, 7);
  assert.deepEqual(JSON.parse(await readFile(receipt.stdoutPath, 'utf8')), { args: values, cwd: root });
  assert.equal(await readFile(receipt.stderrPath, 'utf8'), 'stderr-中文');
});

test('PowerShell 7 launches with anonymous pipes inside the Windows ACL sandbox and releases logs', windows, async t => {
  let shell;
  try {
    shell = (await exec('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', '[Environment]::ProcessPath'], { windowsHide: true })).stdout.trim();
  } catch (error) {
    if (error.code === 'ENOENT') return t.skip('PowerShell 7 is not installed');
    throw error;
  }
  const { AclSandbox, workspaceWriteSid, tempWriteSid } = await import('@deepseek-ai/dsh-sandbox-windows-acl');
  const root = await fixture(t);
  const workspace = join(root, 'workspace');
  const tempDir = join(root, 'temp');
  await mkdir(workspace);
  await mkdir(tempDir);
  const sandbox = new AclSandbox({
    mode: 'workspace-write', writableDirs: [workspace], tempDir,
    writeSid: workspaceWriteSid(workspace), tempWriteSid: tempWriteSid(tempDir),
  });
  const values = ['', 'a b', 'quote"value', 'trailing slash\\', '中文', '&;|$()`', 'back\\\\"quote'];
  const command = `
    $ErrorActionPreference = 'Stop'
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    . ${quote(helper)}
    $r = Invoke-BridgeProcess -FilePath ${quote(process.execPath)} -WorkingDirectory ${quote(workspace)} -OutputDirectory 'logs' -ArgumentList @(${[child, 'echo', ...values].map(quote).join(',')})
    foreach ($path in @($r.stdoutPath, $r.stderrPath)) {
      [IO.File]::Open($path, 'Open', 'ReadWrite', 'None').Dispose()
    }
    $r | ConvertTo-Json -Compress`;
  await sandbox.init();
  try {
    // Match the ACL runner's private temp environment during synchronous process creation.
    const hasTemp = Object.hasOwn(process.env, 'TEMP');
    const hasTmp = Object.hasOwn(process.env, 'TMP');
    const prevTemp = process.env.TEMP;
    const prevTmp = process.env.TMP;
    let launched;
    try {
      process.env.TEMP = tempDir;
      process.env.TMP = tempDir;
      launched = sandbox.spawn({
        command: shell, cwd: workspace,
        args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')],
      });
    } finally {
      if (hasTemp) process.env.TEMP = prevTemp;
      else delete process.env.TEMP;
      if (hasTmp) process.env.TMP = prevTmp;
      else delete process.env.TMP;
    }
    const result = await launched.wait();
    assert.equal(result.exitCode, 0, result.stderr.toString());
    const receipt = JSON.parse(result.stdout.toString().trim());
    assert.equal(receipt.exitCode, 7);
    assert.deepEqual(JSON.parse(await readFile(receipt.stdoutPath, 'utf8')), { args: values, cwd: workspace });
    assert.equal(await readFile(receipt.stderrPath, 'utf8'), 'stderr-中文');
  } finally { sandbox.dispose(); }
});

for (const shell of ['powershell.exe', 'pwsh.exe']) {
  for (const mode of ['write', 'flush', 'dispose', 'cancel', 'cancel-early-receipt']) {
    const earlyReceipt = mode === 'cancel-early-receipt';
    test(`${shell} ${mode} ${earlyReceipt ? 'control retains earlier receipt' : 'failure produces no receipt'} and releases its child and log handles`, windows, async t => {
      const root = await fixture(t);
      try { await exec(shell, ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.ToString()'], { windowsHide: true }); }
      catch (error) { if (error.code === 'ENOENT') return t.skip(`${shell} is not installed`); throw error; }
      const result = await exec(shell, ['-NoProfile', '-NonInteractive', '-File', join(base, 'fixtures/runtime-process-harness.ps1'),
        '-Helper', helper, '-Node', process.execPath, '-Child', child, '-Root', root, '-Mode', mode],
      { windowsHide: true, timeout: 25000, maxBuffer: 1024 * 1024 });
      const observation = JSON.parse(result.stdout.trim().replace(/^\uFEFF/, ''));
      t.diagnostic(JSON.stringify(observation));
      assert.equal(observation.receiptCount, earlyReceipt ? 1 : 0, JSON.stringify(observation));
      assert.ok(observation.failure, JSON.stringify(observation));
      assert.ok(Number(observation.childPid) > 0);
      assert.match(observation.childStartTicks, /^\d+$/);
      assert.equal(observation.childExited, true, JSON.stringify(observation));
      assert.deepEqual(observation.releasedLogs, ['stdout.log', 'stderr.log']);
      if (mode.startsWith('cancel') || mode === 'write') assert.equal(observation.completed, false);
      if (mode === 'write') assert.ok(observation.stdoutBytes > 0 && observation.stdoutBytes < 2 * 1024 * 1024);
      if (mode.startsWith('cancel')) {
        assert.match(observation.failure, /PipelineStoppedException$/);
        assert.ok(observation.stdoutBytes > 0 && observation.stderrBytes > 0);
      }
    });
  }
}

// The grandchild publishes its own identity before the parent exits or the
// cancellation harness sees both streams. Keep ticks as text for full precision.
async function pipeTree(root) {
  const script = join(root, 'hold-pipes.cjs');
  await writeFile(script, `
    const fs = require('node:fs');
    const { spawn, execFileSync } = require('node:child_process');
    const [, , mode, identity, completed] = process.argv;
    if (mode === 'hold') {
      const startTicks = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        '[Diagnostics.Process]::GetProcessById(' + process.pid + ').StartTime.ToUniversalTime().Ticks.ToString()'],
        { windowsHide: true, encoding: 'utf8' }).trim();
      fs.writeFileSync('grandchild.tmp', JSON.stringify({ pid: process.pid, startTicks }));
      fs.renameSync('grandchild.tmp', 'grandchild.json');
      if (identity === 'active') {
        const block = Buffer.alloc(65536);
        process.stdout.write(block);
        process.stderr.write(block);
      }
      setTimeout(() => { fs.writeFileSync(completed, 'expired'); process.exit(0); }, identity === 'active' ? 6000 : 15000);
    } else {
      if (mode === 'active') fs.writeFileSync(identity, String(process.pid));
      // Detach from Node's child cleanup while retaining both inherited writers.
      spawn(process.execPath, [__filename, 'hold', mode, completed || 'sentinel'],
        { detached: true, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true }).unref();
      if (mode === 'exit') {
        setInterval(() => {
          if (!fs.existsSync('grandchild.json')) return;
          fs.writeFileSync(1, JSON.stringify({ stream: 'stdout', value: 42 }));
          fs.writeFileSync(2, JSON.stringify({ stream: 'stderr', value: 17 }));
          process.exit(7);
        }, 20);
      }
      setTimeout(() => process.exit(1), 10000);
    }
  `);
  return script;
}

// Check the exact identity while the launching shell is still alive. A PID
// can already have been reused by the time the launcher returns.
async function observeTree(shell, root, command) {
  const probe = `
    $ErrorActionPreference = 'Stop'
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    Set-Location -LiteralPath ${quote(root)}
    ${command}
    $id = Get-Content -LiteralPath 'grandchild.json' -Raw | ConvertFrom-Json
    if ($id.pid -le 0 -or $id.startTicks -notmatch '^[0-9]+$') { throw 'Invalid grandchild identity' }
    try {
      $p = [Diagnostics.Process]::GetProcessById([int]$id.pid)
      try {
        if (-not $p.HasExited -and $p.StartTime.ToUniversalTime().Ticks.ToString() -eq $id.startTicks) {
          throw 'Owned grandchild survived cleanup'
        }
      } finally { $p.Dispose() }
    } catch [ArgumentException] { } # No process has this PID.
    $observation | ConvertTo-Json -Compress`;
  const result = await exec(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(probe, 'utf16le').toString('base64')],
    { windowsHide: true, timeout: 25000 });
  return JSON.parse(result.stdout.trim().replace(/^\uFEFF/, ''));
}

test('PowerShell cancellation releases logs when a descendant inherits both pipes', windows, async t => {
  const root = await fixture(t);
  const script = await pipeTree(root);
  const observation = await observeTree('powershell.exe', root, `
    $observation = & ${quote(join(base, 'fixtures/runtime-process-harness.ps1'))} -Helper ${quote(helper)} -Node ${quote(process.execPath)} -Child ${quote(script)} -Root ${quote(root)} -Mode cancel | ConvertFrom-Json`);
  assert.match(observation.failure, /PipelineStoppedException$/);
  assert.equal(observation.receiptCount, 0);
  assert.equal(observation.childExited, true);
  assert.deepEqual(observation.releasedLogs, ['stdout.log', 'stderr.log']);
  assert.equal(observation.completed, false, 'cancellation waited for the grandchild to exit');
});

for (const shell of ['powershell.exe', 'pwsh.exe']) {
  test(`${shell} reaps a lingering grandchild before draining inherited pipes after root exit`, windows, async t => {
    const root = await fixture(t);
    const script = await pipeTree(root);
    const command = `
      . ${quote(helper)}
      $timer = [Diagnostics.Stopwatch]::StartNew()
      $observation = Invoke-BridgeProcess -FilePath ${quote(process.execPath)} -WorkingDirectory ${quote(root)} -OutputDirectory 'logs' -ArgumentList @(${quote(script)}, 'exit')
      if ($timer.ElapsedMilliseconds -ge 10000) { throw 'Output waited for the grandchild instead of reaping it' }
      foreach ($path in @($observation.stdoutPath, $observation.stderrPath)) {
        [IO.File]::Open($path, 'Open', 'ReadWrite', 'None').Dispose()
      }`;
    let receipt;
    try { receipt = await observeTree(shell, root, command); }
    catch (error) {
      if (shell === 'pwsh.exe' && error.code === 'ENOENT') return t.skip('PowerShell 7 is not installed');
      throw error;
    }
    assert.equal(receipt.exitCode, 7);
    assert.equal(await readFile(receipt.stdoutPath, 'utf8'), JSON.stringify({ stream: 'stdout', value: 42 }));
    assert.equal(await readFile(receipt.stderrPath, 'utf8'), JSON.stringify({ stream: 'stderr', value: 17 }));
    await assert.rejects(stat(join(root, 'sentinel')), { code: 'ENOENT' });
  });
}
