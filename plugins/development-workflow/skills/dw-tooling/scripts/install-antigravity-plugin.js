#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { assertNoLinkedAncestors, isWithin } = require('../../../hooks/session-rules');
const { isCcSwitchManaged } = require('../../../hooks/session-start');
const { SKILL_IDS } = require('../../../hooks/skill-router');
const { resolveHome } = require('../../../hooks/task-utils');
const { checkSkillStructure } = require('./check-skill-structure');

const PLUGIN_NAME = 'development-workflow';
const CORE_ASSETS = [
  'plugin.json', 'hooks.json', 'package.json', '.codex-plugin', '.claude-plugin',
  'hooks', 'rules',
];
const BUNDLED_ASSETS = [
  ...CORE_ASSETS, 'test', ...SKILL_IDS.map(id => 'skills/' + id),
];
const SKILLS_MODES = new Set(['bundled', 'companion']);
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const DIRTY_NAMES = new Set(['.tmp', '__pycache__', '.git', 'node_modules', 'Microsoft']);
const REQUIRED_COMPANION_FILES = [
  'plugin.json',
  '.claude-plugin/plugin.json',
  '.codex-plugin/plugin.json',
  'hooks.json',
  'hooks/task-utils.js',
  'hooks/session-rules.js',
  'hooks/session-start.js',
  'hooks/skill-router.js',
  'hooks/delivery-gate.js',
  'hooks/skill-hashes.json',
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
const COMPANION_RUNTIME = ['check-delivery.js', 'check-skill-structure.js', 'install-antigravity-plugin.js']
  .map(name => 'lib/dw-tooling/scripts/' + name);
const REQUIRED_BUNDLED_FILES = [
  ...REQUIRED_COMPANION_FILES,
  ...SKILL_IDS.map(id => 'skills/' + id + '/SKILL.md'),
];

const json = value => JSON.stringify(value, null, 2) + '\n';
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const overlaps = (a, b) => isWithin(a, b) || isWithin(b, a);

function sleepSync(ms) {
  const delay = Math.max(0, Number(ms) || 0);
  if (delay <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
  } catch {
    const deadline = Date.now() + delay;
    while (Date.now() < deadline) { /* bounded fallback wait */ }
  }
}

function renameSyncWithRetry(from, to, {
  attempts = process.platform === 'win32' ? 10 : 1, baseDelayMs = 40, beforeRename,
} = {}) {
  const maxAttempts = Math.max(1, Number(attempts) || 1);
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    beforeRename?.();
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      if (!RETRYABLE_RENAME_CODES.has(error?.code) || attempt >= maxAttempts) throw error;
      sleepSync(baseDelayMs * attempt);
    }
  }
}

function isDirtyEntry(entryName) {
  return DIRTY_NAMES.has(entryName) || /\.(?:pyc|tmp)$/i.test(entryName);
}

function guard(file) {
  const absolute = path.resolve(file);
  const boundary = path.parse(absolute).root;
  if (process.platform === 'win32'
    && (boundary.startsWith('\\\\') || /:|[. ](?:[\\/]|$)/.test(absolute.slice(boundary.length)))) {
    throw new Error('Unsupported Windows path');
  }
  assertNoLinkedAncestors(boundary, absolute);
}

function realResolve(candidate) {
  const absolute = path.resolve(candidate);
  const parts = [];
  let current = absolute;
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    parts.unshift(path.basename(current));
    current = parent;
  }
  let base = current;
  if (fs.existsSync(current)) {
    try { base = fs.realpathSync.native(current); }
    catch { base = current; }
  }
  return parts.length ? path.join(base, ...parts) : base;
}

function parse(args, env = process.env) {
  const home = resolveHome(env);
  const config = path.join(home, '.gemini', 'config');
  const options = { target: path.join(config, 'plugins', PLUGIN_NAME), dryRun: true, dedupe: false, skillsMode: 'bundled' };
  const seen = new Set();
  for (let i = 0; i < args.length; i += 1) {
    const rawFlag = args[i];
    const flag = rawFlag.startsWith('--skills-mode=') ? '--skills-mode' : rawFlag;
    if (seen.has(flag)) throw new Error('Duplicate option ' + flag);
    seen.add(flag);
    if (flag === '--execute') options.dryRun = false;
    else if (flag === '--dedupe-loose-skills') options.dedupe = true;
    else if (flag === '--sync-companion-skills') options.syncCompanionSkills = true;
    else if (flag === '--allow-cc-switch-drift') options.allowCcSwitchDrift = true;
    else if (flag === '--skills-mode') {
      const value = rawFlag.startsWith('--skills-mode=')
        ? rawFlag.slice('--skills-mode='.length)
        : args[++i];
      if (!value?.trim() || !SKILLS_MODES.has(value.trim())) {
        throw new Error('Invalid --skills-mode (expected bundled or companion)');
      }
      options.skillsMode = value.trim();
    } else if (flag === '--target' || flag === '--workspace' || flag === '--source-root') {
      const value = args[++i];
      if (!value?.trim() || value.startsWith('--')) throw new Error('Missing path for ' + flag);
      options[flag === '--source-root' ? 'sourceRoot' : flag.slice(2)] = path.resolve(value);
    } else if (flag !== '--dry-run' && flag !== '--json') {
      throw new Error('Unknown option ' + flag);
    }
  }
  if (!options.dryRun && seen.has('--dry-run')) throw new Error('Choose --execute or --dry-run');
  if (options.syncCompanionSkills && options.skillsMode !== 'companion') {
    throw new Error('--sync-companion-skills requires --skills-mode companion');
  }
  if (options.skillsMode === 'companion' && options.dedupe) {
    throw new Error('Cannot combine --skills-mode companion with --dedupe-loose-skills');
  }
  return options;
}

// Check every existing ancestor and each entry of trees we copy or move.
// Uses PowerShell ConstrainedLanguage-compatible cmdlets (no .NET static calls).
function inspect(paths, trees = []) {
  for (const item of [...paths, ...trees]) guard(item);
  if (process.platform !== 'win32') return;
  const windowsRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const powershell = path.join(windowsRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const probePayload = JSON.stringify({ paths, trees })
    .replace(/[^\x00-\x7f]/g, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
  const probe = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', [
    "$ErrorActionPreference = 'Stop'",
    '$plan = $env:DW_INSTALL_PROBE | ConvertFrom-Json',
    'function Test-InstallItem([string]$item, [bool]$tree) {',
    '  try { $obj = Get-Item -LiteralPath $item -Force -ErrorAction Stop }',
    '  catch [System.Management.Automation.ItemNotFoundException] { return }',
    '  if (($obj.Attributes -band 1024) -or $obj.LinkType) { exit 1 }',
    '  if ($tree -and $obj.PSIsContainer) {',
    '    foreach ($child in Get-ChildItem -LiteralPath $item -Force -ErrorAction Stop) {',
    '      Test-InstallItem $child.FullName $true',
    '    }',
    '  }',
    '}',
    'foreach ($item in @($plan.paths) + @($plan.trees)) {',
    '  if (-not $item) { continue }',
    '  $parent = $item',
    '  while ($parent) {',
    '    Test-InstallItem $parent $false',
    '    $next = Split-Path -LiteralPath $parent',
    '    if ($next -eq $parent) { break }',
    '    $parent = $next',
    '  }',
    '}',
    'foreach ($item in @($plan.trees)) {',
    '  if (-not $item) { continue }',
    '  Test-InstallItem $item $true',
    '}',
    'exit 0',
  ].join('\n')], {
    env: { ...process.env, DW_INSTALL_PROBE: probePayload },
    timeout: 20000,
    windowsHide: true,
    stdio: 'ignore',
  });
  if (probe.error || probe.status !== 0) throw new Error('Cannot exclude Windows reparse points');
}

function snapshot(root, entries = fs.readdirSync(root).sort(), options = {}) {
  const excludeDirty = Boolean(options.excludeDirty);
  const rows = [];
  function visit(relative) {
    const baseName = path.basename(relative);
    const file = path.join(root, relative);
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) throw new Error('Linked entry refused');
    if (excludeDirty && isDirtyEntry(baseName)) return;
    if (stat.isDirectory()) {
      rows.push({ path: relative, directory: true });
      for (const entry of fs.readdirSync(file).sort()) {
        visit(relative + '/' + entry);
      }
    } else if (stat.isFile()) {
      rows.push({ path: relative, sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') });
    } else {
      throw new Error('Special file refused');
    }
  }
  for (const entry of entries) visit(entry);
  return rows;
}

function copyVerified(from, to, rows, sourcePath = name => name) {
  for (const row of rows) {
    const dest = path.join(to, row.path);
    if (row.directory) fs.mkdirSync(dest, { recursive: true });
    else fs.copyFileSync(path.join(from, sourcePath(row.path)), dest, fs.constants.COPYFILE_EXCL);
  }
  if (!same(snapshot(to), rows)) throw new Error('Staged file verification failed');
}

function cleanupInPlaceTemps(root, suffix) {
  if (!fs.existsSync(root)) return;
  const stat = fs.lstatSync(root);
  if (stat.isSymbolicLink() || !stat.isDirectory()) return;
  for (const entry of fs.readdirSync(root)) {
    const full = path.join(root, entry);
    const childStat = fs.lstatSync(full);
    if (childStat.isSymbolicLink()) continue;
    if (childStat.isDirectory()) cleanupInPlaceTemps(full, suffix);
    else if (entry.endsWith(suffix)) {
      try { fs.unlinkSync(full); } catch { /* best-effort temp cleanup */ }
    }
  }
}

function syncDirectoryInPlace(from, to, desiredRows, runId) {
  const currentRows = snapshot(to);
  const currentMap = new Map(currentRows.map(row => [row.path, row]));
  const desiredMap = new Map(desiredRows.map(row => [row.path, row]));
  const tmpSuffix = `.dw-tmp-${runId}`;

  for (const row of desiredRows) {
    if (!row.directory) continue;
    const dirPath = path.join(to, row.path);
    if (fs.existsSync(dirPath)) {
      const st = fs.lstatSync(dirPath);
      if (st.isSymbolicLink()) throw new Error('Linked entry refused');
      if (!st.isDirectory()) fs.unlinkSync(dirPath);
    }
    fs.mkdirSync(dirPath, { recursive: true });
  }

  for (const row of desiredRows) {
    if (row.directory) continue;
    const existingRow = currentMap.get(row.path);
    const dest = path.join(to, row.path);
    if (existingRow && !existingRow.directory && existingRow.sha256 === row.sha256) continue;
    if (existingRow && existingRow.directory && fs.existsSync(dest)) {
      fs.rmSync(dest, { recursive: true, force: false, maxRetries: 5, retryDelay: 50 });
    }
    const tmpDest = dest + tmpSuffix;
    fs.copyFileSync(path.join(from, row.path), tmpDest, fs.constants.COPYFILE_EXCL);
    try {
      renameSyncWithRetry(tmpDest, dest, { attempts: process.platform === 'win32' ? 5 : 1, baseDelayMs: 20 });
    } catch (err) {
      try { fs.unlinkSync(tmpDest); } catch { /* ignore */ }
      throw err;
    }
  }

  const obsoleteFiles = currentRows.filter(row => !row.directory && !desiredMap.has(row.path));
  for (const row of obsoleteFiles) {
    const filePath = path.join(to, row.path);
    if (fs.existsSync(filePath)) fs.rmSync(filePath, { force: false, maxRetries: 5, retryDelay: 50 });
  }
  const obsoleteDirs = currentRows
    .filter(row => row.directory && !desiredMap.has(row.path))
    .sort((a, b) => b.path.length - a.path.length);
  for (const row of obsoleteDirs) {
    const dirPath = path.join(to, row.path);
    if (fs.existsSync(dirPath)) fs.rmSync(dirPath, { recursive: true, force: false, maxRetries: 5, retryDelay: 50 });
  }

  if (!same(snapshot(to), desiredRows)) throw new Error('In-place file verification failed');
}

function validateStagedBundle(stagedRoot, skillsMode = 'bundled') {
  const required = skillsMode === 'companion' ? [...REQUIRED_COMPANION_FILES, ...COMPANION_RUNTIME] : REQUIRED_BUNDLED_FILES;
  for (const rel of required) {
    const abs = path.join(stagedRoot, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      throw new Error('Staged plugin missing required file: ' + rel);
    }
  }
  if (skillsMode === 'companion' && fs.existsSync(path.join(stagedRoot, 'skills'))) {
    throw new Error('Companion plugin must not include skills/');
  }
  const structure = checkSkillStructure({ pluginRoot: stagedRoot, companion: skillsMode === 'companion' });
  if (!structure.ok) {
    const summary = structure.issues.slice(0, 5).map(issue => `${issue.code}:${issue.file}`).join(', ');
    throw new Error('Staged plugin failed structure validation: ' + summary);
  }
}

function workspaceUpdate(rawWorkspace, target, home) {
  if (!rawWorkspace) return null;
  guard(rawWorkspace);
  const workspace = realResolve(rawWorkspace);
  const file = path.join(workspace, '.agents', 'plugins.json');
  if (overlaps(file, target)) throw new Error('Workspace manifest overlaps installation');
  inspect([file]);
  if (!fs.existsSync(workspace) || !fs.statSync(workspace).isDirectory()) {
    throw new Error('Expected an existing workspace directory');
  }
  let previous = null;
  if (fs.existsSync(file)) {
    if (!fs.lstatSync(file).isFile()) throw new Error('Invalid workspace manifest');
    previous = fs.readFileSync(file, 'utf8');
  }
  const data = previous === null ? {} : JSON.parse(previous);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Invalid workspace manifest');
  }
  if (Object.hasOwn(data, 'entries')) {
    if (!Array.isArray(data.entries)) throw new Error('Invalid workspace manifest');
    for (const item of data.entries) {
      if (!item || typeof item !== 'object' || Array.isArray(item)
        || typeof item.path !== 'string' || !item.path.trim()) {
        throw new Error('Invalid workspace manifest entry');
      }
      if (Object.hasOwn(item, 'include_only')) {
        if (!Array.isArray(item.include_only)
          || item.include_only.some(v => typeof v !== 'string' || !v.trim())) {
          throw new Error('Invalid workspace manifest include_only');
        }
      }
    }
  }

  // Antigravity plugins.json scans entries[].path one level deep for plugin
  // subdirectories, so register the parent directory with include_only.
  const parentDir = path.dirname(target);
  const pluginDirName = path.basename(target);
  let entryPath;
  if (isWithin(home, parentDir)) {
    const rel = path.relative(home, parentDir).split(path.sep).join('/');
    entryPath = rel ? '~/' + rel : '~';
  } else if (process.platform === 'win32') {
    throw new Error('Workspace manifest cannot reference a Windows path outside HOME');
  } else {
    entryPath = parentDir.split(path.sep).join('/');
  }

  data.entries ||= [];
  const existingEntry = data.entries.find(item => item.path === entryPath);
  if (existingEntry) {
    if (Array.isArray(existingEntry.exclude) && existingEntry.exclude.includes(pluginDirName)) {
      throw new Error('Workspace manifest explicitly excludes ' + pluginDirName);
    }
    if (Array.isArray(existingEntry.include_only)) {
      if (existingEntry.include_only.includes(pluginDirName)) return null;
      existingEntry.include_only = [...new Set([...existingEntry.include_only, pluginDirName])];
    } else {
      return null;
    }
  } else {
    data.entries.push({ path: entryPath, include_only: [pluginDirName] });
  }
  return { file, previous, content: json(data) };
}

function runtimeSource(name) {
  return COMPANION_RUNTIME.includes(name) ? name.replace(/^lib\//, 'skills/') : name;
}

function captureSourceRows(sourceRoot, assets = BUNDLED_ASSETS) {
  const rows = [];
  for (const asset of [...assets].sort()) {
    if (asset === 'lib') {
      for (const dir of ['lib', 'lib/dw-tooling', 'lib/dw-tooling/scripts']) rows.push({ path: dir, directory: true });
      for (const file of COMPANION_RUNTIME) {
        rows.push({ ...snapshot(sourceRoot, [runtimeSource(file)])[0], path: file });
      }
      continue;
    }
    if (asset.startsWith('skills/') && !rows.some(row => row.path === 'skills')) {
      rows.push({ path: 'skills', directory: true });
    }
    rows.push(...snapshot(sourceRoot, [asset], { excludeDirty: true }));
  }
  return rows;
}

function findManagedCcSwitchSkills(ccSwitchSkillsDir) {
  return SKILL_IDS.filter(id => isCcSwitchManaged(ccSwitchSkillsDir, id));
}

function assertCcSwitchAllowed(ccSwitchSkillsDir, actionFlag, allowOverride) {
  const managed = findManagedCcSwitchSkills(ccSwitchSkillsDir);
  if (managed.length > 0 && allowOverride !== true) {
    throw new Error(`Refusing ${actionFlag} because cc-switch manages: ${managed.join(', ')}. `
      + 'Run --skills-mode companion without --sync-companion-skills to update hooks/rules only '
      + 'and update skills in CC Switch, or pass --allow-cc-switch-drift to override.');
  }
  return managed;
}

function inspectLooseCoexistence(looseDir, ccSwitchSkillsDir, actionFlag, allowOverride) {
  const present = [];
  const missing = [];
  const ccSwitchManagedSkills = actionFlag
    ? assertCcSwitchAllowed(ccSwitchSkillsDir, actionFlag, allowOverride)
    : findManagedCcSwitchSkills(ccSwitchSkillsDir);
  const ccSwitchDetected = ccSwitchManagedSkills.length > 0
    || (fs.existsSync(ccSwitchSkillsDir) && fs.lstatSync(ccSwitchSkillsDir).isDirectory());
  let looseReady = false;
  try {
    guard(looseDir);
    looseReady = fs.existsSync(looseDir) && fs.statSync(looseDir).isDirectory();
  } catch {
    looseReady = false;
  }
  for (const id of SKILL_IDS) {
    let found = false;
    if (looseReady) {
      const skillFile = path.join(looseDir, id, 'SKILL.md');
      try { guard(skillFile); found = fs.lstatSync(skillFile).isFile(); }
      catch { found = false; }
    }
    if (found) present.push(id);
    else missing.push(id);
  }
  return { ccSwitchDetected, ccSwitchManagedSkills, present, missing };
}

function skillRowsFromBundle(bundleRows, skillId) {
  const prefix = `skills/${skillId}/`;
  return bundleRows
    .filter(row => row.path.startsWith(prefix))
    .map(row => ({ ...row, path: row.path.slice(prefix.length) }));
}

function dedupeLooseSkills({ skills, target, archive, ccSwitchSkillsDir, allowOverride }) {
  const failedSkills = [];
  for (const { id, dir, rows, archive: needsArchive } of skills) {
    try {
      inspect([], [dir]);
      if (!same(snapshot(dir), rows)) {
        throw new Error('Loose skill changed during installation');
      }
      if (needsArchive) {
        if (!archive) throw new Error('Archive path missing before loose skill deletion');
        const manifestFile = path.join(archive, 'manifest.json');
        const archivedSkillDir = path.join(archive, id);
        inspect([manifestFile], [archivedSkillDir]);
        const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
        const entry = Array.isArray(manifest?.skills)
          ? manifest.skills.find(item => item?.name === id)
          : null;
        if (!entry || !same(entry.files, rows)) {
          throw new Error('Archive manifest does not match loose skill');
        }
        if (!same(snapshot(archivedSkillDir), rows)) {
          throw new Error('Archived skill copy does not match loose skill');
        }
      } else {
        const installedSkillDir = path.join(target, 'skills', id);
        inspect([], [installedSkillDir]);
        if (!same(snapshot(installedSkillDir), rows)) {
          throw new Error('Installed skill copy does not match loose skill');
        }
      }
      if (ccSwitchSkillsDir !== undefined) {
        assertCcSwitchAllowed(ccSwitchSkillsDir, '--dedupe-loose-skills', allowOverride);
      }
      fs.rmSync(dir, { recursive: true });
    } catch (error) {
      failedSkills.push({ id, error: error.message });
    }
  }
  return { dedupeComplete: failedSkills.length === 0, failedSkills };
}

// Drift ignores checkout line endings. Staging, backups and rollback always
// retain the original byte digests, including edits that change only EOL.
function comparisonRows(root, rows) {
  return rows?.map(row => {
    if (row.directory || !/\.(?:md|js|json|txt|ps1|py|sh|cs)$/i.test(row.path)
      && !/^(?:\.gitattributes|\.npmignore)$/i.test(path.basename(row.path))) return row;
    const text = fs.readFileSync(path.join(root, row.path), 'utf8').replace(/\r\n?/g, '\n');
    return { path: row.path, sha256: crypto.createHash('sha256').update(text).digest('hex') };
  });
}

function compareCompanions(source, loose) {
  return SKILL_IDS.map(id => {
    const from = path.join(source, 'skills', id);
    const dir = path.join(loose, id);
    guard(from);
    guard(dir);
    const desired = snapshot(from, undefined, { excludeDirty: true });
    const rows = fs.existsSync(dir) ? snapshot(dir) : null;
    const current = rows?.filter(row => !row.path.split('/').some(isDirtyEntry));
    const changed = !same(current, desired) && !same(comparisonRows(dir, current), comparisonRows(from, desired));
    return { id, from, dir, desired, rows, changed };
  });
}

// Stage on the same volume. Only swap named directories, keeping the
// originals available until the whole installation commits.
function syncCompanions(changes, staging, archive, swaps, { ccSwitchSkillsDir, allowOverride }) {
  // Check both sides of each swap, including retries. Rollback must still restore originals.
  const beforeRename = () => assertCcSwitchAllowed(ccSwitchSkillsDir, '--sync-companion-skills', allowOverride);
  const next = path.join(staging, 'next');
  const previous = path.join(staging, 'previous');
  fs.mkdirSync(next);
  fs.mkdirSync(previous);
  for (const { id, from, desired } of changes) {
    const staged = path.join(next, id);
    fs.mkdirSync(staged);
    copyVerified(from, staged, desired);
  }
  const record = archive ? JSON.parse(fs.readFileSync(path.join(archive, 'manifest.json'), 'utf8')) : null;
  for (const { id, rows } of changes) {
    if (rows === null) continue;
    const entry = record?.skills.find(item => item.name === id);
    if (!entry || !same(entry.files, rows) || !same(snapshot(path.join(archive, id)), rows)) {
      throw new Error('Companion archive verification failed: ' + id);
    }
  }
  for (const { id, dir, rows, desired } of changes) {
    guard(dir);
    const current = fs.existsSync(dir) ? snapshot(dir) : null;
    if (!same(current, rows)) throw new Error('Loose skill changed during installation: ' + id);
    const swap = { id, dir, desired, staged: path.join(next, id), old: path.join(previous, id) };
    swaps.push(swap);
    if (rows !== null) {
      renameSyncWithRetry(dir, swap.old, { beforeRename });
      swap.moved = true;
      // Defer the raw byte check until just before cleanup, after all swaps and manifest writes.
      swap.originalIntact = () => {
        guard(swap.old);
        return same(snapshot(swap.old), rows);
      };
      swap.restoreArchived = () => {
        fs.mkdirSync(swap.old);
        copyVerified(path.join(archive, id), swap.old, rows);
      };
    }
    renameSyncWithRetry(swap.staged, dir, { beforeRename });
    swap.installed = true;
  }
}

function quarantineEdits(current, id, quarantine, rollbackErrors, quarantined) {
  guard(quarantine);
  fs.mkdirSync(quarantine, { recursive: true, mode: 0o700 });
  const saved = path.join(quarantine, id);
  renameSyncWithRetry(current, saved);
  quarantined.push(saved);
  rollbackErrors.push('quarantined local edits: ' + saved);
}

function restoreCompanion(swap, rolledBack, quarantine, rollbackErrors, quarantined) {
  guard(swap.dir);
  if (swap.installed) {
    // Keep the live directory outside staging so late writes through open descriptors survive.
    const unchanged = dir => {
      try { return same(snapshot(dir), swap.desired); }
      catch { return false; } // Preserve unreadable or newly linked contents too.
    };
    let current = swap.dir;
    if (unchanged(current)) {
      const saved = path.join(rolledBack, swap.id);
      guard(saved);
      fs.mkdirSync(rolledBack, { recursive: true, mode: 0o700 });
      renameSyncWithRetry(current, saved);
      current = saved;
    }
    if (current === swap.dir || !unchanged(current)) {
      quarantineEdits(current, swap.id + '-replacement', quarantine, rollbackErrors, quarantined);
    }
  }
  if (swap.moved) {
    if (!swap.originalIntact()) {
      quarantineEdits(swap.old, swap.id + '-original', quarantine, rollbackErrors, quarantined);
      swap.restoreArchived();
    }
    renameSyncWithRetry(swap.old, swap.dir);
  }
}

function run({ target: rawTarget, workspace: rawWorkspace, dryRun, dedupe,
  skillsMode = 'bundled', syncCompanionSkills = false, allowCcSwitchDrift, sourceRoot }, env = process.env) {
  if (allowCcSwitchDrift !== undefined && typeof allowCcSwitchDrift !== 'boolean') {
    throw new Error('Invalid allowCcSwitchDrift (expected boolean)');
  }
  const allowOverride = allowCcSwitchDrift === true;
  if (!SKILLS_MODES.has(skillsMode)) {
    throw new Error('Invalid --skills-mode (expected bundled or companion)');
  }
  if (skillsMode === 'companion' && dedupe) {
    throw new Error('Cannot combine --skills-mode companion with --dedupe-loose-skills');
  }
  const companion = skillsMode === 'companion';
  if (syncCompanionSkills && !companion) throw new Error('--sync-companion-skills requires --skills-mode companion');
  const assets = companion ? [...CORE_ASSETS, 'lib'] : BUNDLED_ASSETS;
  const rawSource = sourceRoot ? path.resolve(sourceRoot) : path.resolve(__dirname, '../../..');
  const rawHome = resolveHome(env);
  guard(rawHome);
  guard(rawTarget);
  guard(rawSource);

  const home = realResolve(rawHome);
  const target = realResolve(rawTarget);
  const source = realResolve(rawSource);
  const targetParent = path.dirname(target);
  const targetRoot = path.parse(target).root;
  const geminiRoot = path.join(home, '.gemini');
  const config = path.join(geminiRoot, 'config');
  const pluginsRoot = path.join(config, 'plugins');
  const loose = path.join(config, 'skills');
  const ccSwitchSkillsDir = path.join(home, '.cc-switch', 'skills');
  const skillsArchive = path.join(config, 'skills-archive');
  // Place previous-install backup adjacent to target's parent so it always
  // stays on the same filesystem volume (no EXDEV) and outside active plugins/.
  const pluginsArchive = targetParent + '-archive';
  const sources = BUNDLED_ASSETS.map(asset => path.join(source, asset));

  const insideGemini = isWithin(geminiRoot, target);
  const strictlyUnderPlugins = isWithin(pluginsRoot, target)
    && path.resolve(target).toLowerCase() !== path.resolve(pluginsRoot).toLowerCase();

  if (targetParent === targetRoot
    || overlaps(target, source)
    || isWithin(target, config)
    || isWithin(target, home)
    || (insideGemini && !strictlyUnderPlugins)
    || [...sources, loose, skillsArchive, pluginsArchive,
      path.join(config, 'config.json'), path.join(config, 'mcp_config.json')].some(file => overlaps(file, target))) {
    throw new Error('Unsafe installation target');
  }

  if (syncCompanionSkills && (overlaps(source, loose) || overlaps(source, skillsArchive)
    || (rawWorkspace && isWithin(loose, rawWorkspace)))) throw new Error('Unsafe companion skill overlap');

  const actionFlag = syncCompanionSkills ? '--sync-companion-skills' : dedupe ? '--dedupe-loose-skills' : null;
  const coexistence = inspectLooseCoexistence(loose, ccSwitchSkillsDir, actionFlag, allowOverride);

  const update = workspaceUpdate(rawWorkspace, target, home);
  const candidates = dedupe ? SKILL_IDS.map(id => path.join(loose, id)) : [];
  const inspectPaths = [];
  if (dedupe || syncCompanionSkills) inspectPaths.push(skillsArchive);
  inspectPaths.push(pluginsArchive);
  const looseDirs = companion ? SKILL_IDS.map(id => path.join(loose, id)) : candidates;
  inspect(inspectPaths, [...sources, target, ...looseDirs]);

  const existing = fs.existsSync(target);
  if (existing) {
    const targetStat = fs.lstatSync(target);
    if (!targetStat.isDirectory()) {
      throw new Error('Unsafe installation target: existing path is not a directory');
    }
    const manifestPath = path.join(target, 'plugin.json');
    if (fs.readdirSync(target).length > 0) {
      if (!fs.existsSync(manifestPath) || !fs.lstatSync(manifestPath).isFile()) {
        throw new Error('Refusing unrelated installation');
      }
      let existingManifest;
      try { existingManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); }
      catch { throw new Error('Refusing unrelated installation'); }
      if (existingManifest?.name !== PLUGIN_NAME) {
        throw new Error('Refusing unrelated installation');
      }
    }
  }

  // Validate the full source repository even during --dry-run preview.
  validateStagedBundle(source, 'bundled');

  // Single authoritative source snapshot for both preview and staged copy.
  const sourceRows = captureSourceRows(source, assets);
  const differences = companion ? compareCompanions(source, loose).filter(item => item.changed) : [];
  const changes = syncCompanionSkills ? differences : [];
  const previewSkills = [];
  for (const dir of candidates) {
    if (!fs.existsSync(dir)) continue;
    const id = path.basename(dir);
    const rows = snapshot(dir);
    previewSkills.push({ id, dir, rows, archive: !same(rows, skillRowsFromBundle(sourceRows, id)) });
  }
  const plan = {
    dryRun,
    skillsMode,
    target,
    updateWorkspace: Boolean(update),
    replace: existing,
    ccSwitchDetected: coexistence.ccSwitchDetected,
    ccSwitchManagedSkills: coexistence.ccSwitchManagedSkills,
    coexistingLooseSkills: coexistence.present,
    ...(companion ? {
      missingLooseSkills: coexistence.missing,
      driftedLooseSkills: differences.filter(item => item.rows !== null).map(item => item.id),
      syncCompanionSkills,
    } : {}),
    dedupe: previewSkills.map(({ id, archive }) => ({ id, archive })),
  };
  if (actionFlag && allowOverride) {
    const affectedIds = new Set((syncCompanionSkills ? changes : previewSkills).map(item => item.id));
    const overridden = coexistence.ccSwitchManagedSkills.filter(id => affectedIds.has(id));
    if (overridden.length) {
      plan.allowCcSwitchDrift = true;
      plan.overriddenCcSwitchSkills = overridden;
    }
  }
  if (skillsMode === 'bundled' && !dedupe && coexistence.present.length > 0) {
    plan.coexistenceHint = 'DW skills already exist under ~/.gemini/config/skills/; use --skills-mode companion to coexist with cc-switch without duplicating skills.';
  }
  if (dryRun) return plan;

  const runId = Date.now() + '-' + crypto.randomBytes(6).toString('hex');
  // Remember only directories created by this transaction. A nonrecursive
  // rmdir also preserves any files that appeared during installation.
  const created = new Set();
  function ensureDir(dir, mode) {
    const missing = [];
    for (let current = path.resolve(dir); !fs.existsSync(current);) {
      missing.push(current);
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
    for (const item of missing.reverse()) {
      fs.mkdirSync(item, { mode });
      created.add(item);
    }
  }
  let stage, next;
  const temp = update && update.file + '.' + runId;
  const swaps = [];
  let companionStage = null;
  let archiveStage = null;
  let backupRunDir = null;
  let old = null;
  let existingRows = null;
  let moved = false;
  let backedUpInPlace = false;
  let inPlaceMutated = false;
  let installed = false;
  let committed = false;
  let stagedManifest = false;
  let primaryError = null;
  const quarantine = path.join(skillsArchive, runId + '-quarantine');
  const rolledBack = path.join(skillsArchive, runId + '-rolled-back');
  const rollbackErrors = [], cleanupErrors = [], quarantined = [];
  let rollbackComplete = true;

  if (actionFlag) assertCcSwitchAllowed(ccSwitchSkillsDir, actionFlag, allowOverride);
  try {
    ensureDir(targetParent);
    ensureDir(pluginsArchive, 0o700);
    stage = fs.mkdtempSync(path.join(pluginsArchive, '.dw-stage-'));
    next = path.join(stage, 'next');
    fs.mkdirSync(next);
    copyVerified(source, next, sourceRows, runtimeSource);
    validateStagedBundle(next, skillsMode);

    // Compute archive requirement against the validated staged skills (never raw source).
    const skills = [];
    for (const { id, dir, rows } of previewSkills) {
      const stagedSkillRows = snapshot(path.join(next, 'skills', id));
      skills.push({ id, dir, rows, archive: !same(rows, stagedSkillRows) });
    }
    plan.dedupe = skills.map(({ id, archive }) => ({ id, archive }));

    if (update) {
      ensureDir(path.dirname(update.file));
      const fd = fs.openSync(temp, 'wx');
      stagedManifest = true;
      try { fs.writeFileSync(fd, update.content); }
      finally { fs.closeSync(fd); }
    }

    const changed = [...skills.filter(skill => skill.archive), ...changes.filter(item => item.rows !== null)];
    if (changed.length) {
      ensureDir(skillsArchive, 0o700);
      archiveStage = path.join(skillsArchive, '.archive-tmp-' + runId);
      const archiveFinal = path.join(skillsArchive, runId);
      fs.mkdirSync(archiveStage, { mode: 0o700 });
      for (const { dir, id, rows } of changed) {
        const dest = path.join(archiveStage, id);
        fs.mkdirSync(dest);
        copyVerified(dir, dest, rows);
      }
      const record = { algorithm: 'SHA-256', skills: changed.map(({ id, rows }) => ({ name: id, files: rows })) };
      const manifestFile = path.join(archiveStage, 'manifest.json');
      fs.writeFileSync(manifestFile, json(record), { flag: 'wx' });
      const verifiedRecord = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
      if (!same(verifiedRecord, record)) throw new Error('Archive manifest verification failed');
      renameSyncWithRetry(archiveStage, archiveFinal);
      archiveStage = null;
      plan.archive = archiveFinal;
    }

    inspect(
      [...(update ? [update.file, temp] : []), pluginsArchive],
      [target, stage, ...looseDirs, ...(plan.archive ? [plan.archive] : [])],
    );

    if (existing) {
      existingRows = snapshot(target);
      backupRunDir = path.join(pluginsArchive, runId);
      fs.mkdirSync(backupRunDir, { recursive: true, mode: 0o700 });
      old = path.join(backupRunDir, 'previous');
      try {
        renameSyncWithRetry(target, old, { attempts: process.platform === 'win32' ? 3 : 1, baseDelayMs: 25 });
        moved = true;
      } catch (renameErr) {
        if (!RETRYABLE_RENAME_CODES.has(renameErr?.code)) throw renameErr;
        // Active host directory watchers on subdirectories (e.g. rules/ or hooks/ on Windows)
        // block parent directory rename with EPERM/EBUSY while permitting verified backup
        // copying and atomic per-file replacement in place.
        fs.mkdirSync(old, { recursive: true, mode: 0o700 });
        copyVerified(target, old, existingRows);
        backedUpInPlace = true;
      }
    }
    if (backedUpInPlace) {
      inPlaceMutated = true;
      syncDirectoryInPlace(next, target, sourceRows, runId);
      validateStagedBundle(target, skillsMode);
      installed = true;
    } else {
      renameSyncWithRetry(next, target);
      installed = true;
    }

    if (syncCompanionSkills) {
      if (changes.length) {
        ensureDir(loose);
        companionStage = fs.mkdtempSync(path.join(config, '.dw-sync-'));
        syncCompanions(changes, companionStage, plan.archive, swaps, { ccSwitchSkillsDir, allowOverride });
      }
      const remaining = compareCompanions(source, loose).filter(item => item.changed);
      if (remaining.length) throw new Error('Companion verification failed: ' + remaining.map(item => item.id).join(', '));
      plan.syncedLooseSkills = changes.map(item => item.id);
      plan.coexistingLooseSkills = [...SKILL_IDS];
      plan.missingLooseSkills = [];
      plan.driftedLooseSkills = [];
    }

    if (update) {
      const current = fs.existsSync(update.file) ? fs.readFileSync(update.file, 'utf8') : null;
      if (current !== update.previous) throw new Error('Workspace manifest changed during installation');
      renameSyncWithRetry(temp, update.file);
      stagedManifest = false;
    }

    committed = true;
    if (moved || backedUpInPlace) plan.previous = old;

    const { dedupeComplete, failedSkills } = dedupeLooseSkills({
      skills, target, archive: plan.archive || null, ccSwitchSkillsDir, allowOverride,
    });
    plan.dedupeComplete = dedupeComplete;
    if (!dedupeComplete) {
      const err = new Error('Loose skill dedupe partially failed');
      err.details = {
        dedupeComplete: false,
        archive: plan.archive || null,
        previous: plan.previous || null,
        failedSkills,
      };
      throw err;
    }
  } catch (error) {
    primaryError = error;
  } finally {
    if (!committed) {
      for (const swap of swaps.reverse()) {
        try {
          restoreCompanion(swap, rolledBack, quarantine, rollbackErrors, quarantined);
          if (rollbackErrors.length) rollbackComplete = false;
        } catch (err) {
          rollbackComplete = false;
          rollbackErrors.push('restore-companion: ' + err.message);
        }
      }
      if (backedUpInPlace && inPlaceMutated && old && existingRows) {
        try {
          cleanupInPlaceTemps(target, `.dw-tmp-${runId}`);
          inspect([], [target, old]);
          syncDirectoryInPlace(old, target, existingRows, `${runId}-rb`);
          installed = false;
          inPlaceMutated = false;
        } catch (err) {
          rollbackComplete = false;
          rollbackErrors.push('restore-inplace: ' + err.message);
        }
      } else {
        if (installed) {
          try { renameSyncWithRetry(target, next); installed = false; }
          catch (err) { rollbackComplete = false; rollbackErrors.push('restore-next: ' + err.message); }
        }
        if (moved && old) {
          try { renameSyncWithRetry(old, target); moved = false; }
          catch (err) { rollbackComplete = false; rollbackErrors.push('restore-previous: ' + err.message); }
        }
      }
      if (backupRunDir && rollbackComplete && !moved) {
        try { fs.rmSync(backupRunDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
        catch (err) { cleanupErrors.push('cleanup-backup: ' + err.message); }
      }
    }
    if (committed && companionStage) {
      for (const swap of swaps) {
        if (!swap.moved) continue;
        try {
          if (!swap.originalIntact()) {
            quarantineEdits(swap.old, swap.id + '-original', quarantine, rollbackErrors, quarantined);
          } else {
            // Preserve the directory itself so late writes through open descriptors survive cleanup.
            const replaced = path.join(plan.archive, 'replaced', swap.id);
            guard(replaced);
            fs.mkdirSync(path.dirname(replaced), { recursive: true, mode: 0o700 });
            renameSyncWithRetry(swap.old, replaced);
          }
        } catch (err) {
          rollbackComplete = false;
          plan.companionStage = companionStage;
          rollbackErrors.push('preserve-companion: ' + err.message);
        }
      }
      if (rollbackErrors.length) Object.assign(plan, { rollbackComplete: false, rollbackErrors, quarantined });
    }
    if (companionStage && rollbackComplete) {
      try { fs.rmSync(companionStage, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
      catch (err) { cleanupErrors.push('cleanup-companion-stage: ' + err.message); }
    }
    if (stagedManifest && temp) {
      try { fs.unlinkSync(temp); }
      catch (err) { cleanupErrors.push('cleanup-manifest: ' + err.message); }
    }
    if (archiveStage) {
      try { fs.rmSync(archiveStage, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
      catch (err) { cleanupErrors.push('cleanup-archive-stage: ' + err.message); }
    }
    try { if (stage) fs.rmSync(stage, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
    catch (err) { cleanupErrors.push('cleanup-stage: ' + err.message); }
    for (const dir of [...created].sort((a, b) => b.length - a.length)) {
      if (committed && dir !== pluginsArchive) continue;
      try {
        guard(dir);
        if (!fs.readdirSync(dir).length) fs.rmdirSync(dir);
      } catch (err) {
        if (err.code !== 'ENOENT') cleanupErrors.push('cleanup-directory: ' + err.message);
      }
    }
  }

  if (cleanupErrors.length) plan.cleanupErrors = cleanupErrors;
  if (primaryError) {
    primaryError.details = {
      installed,
      rollbackComplete,
      rollbackErrors,
      quarantined,
      cleanupErrors,
      ...(rolledBack && fs.existsSync(rolledBack) && fs.readdirSync(rolledBack).length ? { rolledBack } : {}),
      ...(!rollbackComplete && companionStage ? { companionStage } : {}),
      previous: (moved || (backedUpInPlace && !rollbackComplete)) ? old : (plan.previous || null),
      archive: plan.archive || null,
      failedSkills: [],
      ...(primaryError.details || {}),
    };
    throw primaryError;
  }
  return plan;
}

module.exports = {
  dedupeLooseSkills,
  parse,
  realResolve,
  renameSyncWithRetry,
  resolveHome,
  run,
  snapshot,
};

if (require.main === module) {
  const args = process.argv.slice(2);
  try {
    const plan = run(parse(args));
    process.stdout.write(args.includes('--json') ? json(plan) : (plan.dryRun ? 'Dry run' : 'Installed') + '\n' + json(plan));
  } catch (error) {
    const payload = { error: error.message, ...(error.details || {}) };
    if (args.includes('--json')) process.stdout.write(json(payload));
    else console.error(error.details ? `${error.message} (${JSON.stringify(error.details)})` : error.message);
    process.exitCode = 1;
  }
}
