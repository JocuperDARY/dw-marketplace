#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { assertNoLinkedAncestors } = require('./session-rules.js');
const { resolveHome } = require('./task-utils.js');

const MAX_SKILLS = 3000;
const MAX_SKILL_DEPTH = 4;

// Include ancestors of install roots supplied by a registry, not just the
// final skills directory. Recheck immediately before opening each file.
// Rely on lstat-based ancestor link/junction checks here so legitimate Windows
// 8.3 short paths (e.g. C:\PROGRA~1) are not falsely rejected; cache writes
// additionally probe non-link Windows reparse attributes via checkCachePath().
function checkPath(candidate) {
  const absolute = path.resolve(candidate);
  assertNoLinkedAncestors(path.parse(absolute).root, absolute);
}

function displayText(value) {
  return String(value ?? '').replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028\u2029\u202A-\u202E\u2066-\u2069]/g, ' ');
}

function stripJsonc(text) {
  let noComments = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      noComments += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      noComments += ch;
    } else if (ch === '/' && next === '/') {
      i += 1;
      while (i + 1 < text.length && text[i + 1] !== '\n') i += 1;
    } else if (ch === '/' && next === '*') {
      i += 1;
      while (i + 1 < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 1;
    } else {
      noComments += ch;
    }
  }
  let cleaned = '';
  inString = false;
  escaped = false;
  for (let i = 0; i < noComments.length; i += 1) {
    const ch = noComments[i];
    if (inString) {
      cleaned += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
    } else if (ch === ',') {
      let j = i + 1;
      while (j < noComments.length && /\s/.test(noComments[j])) j += 1;
      if (noComments[j] === '}' || noComments[j] === ']') continue;
      cleaned += ch;
    } else {
      cleaned += ch;
    }
  }
  return cleaned;
}

function readJson(filePath) {
  try {
    checkPath(filePath);
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function readJsonc(filePath) {
  try {
    checkPath(filePath);
    return JSON.parse(stripJsonc(fs.readFileSync(filePath, 'utf8')));
  } catch {
    return null;
  }
}

// Installed third-party skills may have additional YAML fields and plain
// descriptions. Decode only the two single-line fields used by the inventory.
function metadataField(metadata, key) {
  const line = metadata.split(/\r?\n/).find(item => item.startsWith(key + ':'));
  if (!line) return '';
  const raw = line.slice(key.length + 1).trim();
  if (raw.startsWith('"')) {
    const match = /^("(?:[^"\\]|\\.)*")(?:[ \t]+#.*)?$/.exec(raw);
    if (!match) return '';
    try { return displayText(JSON.parse(match[1])); }
    catch { return ''; }
  }
  if (raw.startsWith("'")) {
    const match = /^'((?:[^']|'')*)'(?:[ \t]+#.*)?$/.exec(raw);
    return match ? displayText(match[1].replace(/''/g, "'")) : '';
  }
  return displayText(raw.replace(/[ \t]+#.*$/, ''));
}

function parseSkill(filePath, source = '') {
  let content;
  try {
    checkPath(filePath);
    content = fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
  const header = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?=\r?\n|$)/.exec(content);
  if (!header) return null;
  const name = metadataField(header[1], 'name') || displayText(path.basename(path.dirname(filePath)));
  return { name, description: metadataField(header[1], 'description'), source: displayText(source) };
}

function scanSkills(root, source, output, depth = 0) {
  if (!root || depth > MAX_SKILL_DEPTH || output.length >= MAX_SKILLS) return;
  let entries;
  try {
    checkPath(root);
    entries = fs.readdirSync(root, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return;
  }
  for (const entry of entries) {
    if (output.length >= MAX_SKILLS) break;
    if (entry.isSymbolicLink()) continue;
    const absolute = path.join(root, entry.name);
    if (entry.isFile() && entry.name === 'SKILL.md') {
      const skill = parseSkill(absolute, source);
      if (skill) output.push(skill);
    } else if (entry.isDirectory() && !entry.name.startsWith('.')) {
      scanSkills(absolute, source, output, depth + 1);
    }
  }
}

function enabledPluginIds(home) {
  const settings = readJson(path.join(home, '.claude', 'settings.json')) || {};
  return Object.entries(settings.enabledPlugins || {})
    .filter(([, enabled]) => enabled === true)
    .map(([id]) => id)
    .sort();
}

function newestInstall(entries) {
  if (!Array.isArray(entries)) return entries && typeof entries === 'object' ? entries : null;
  return [...entries].sort((a, b) => String(b.version || '').localeCompare(String(a.version || ''), undefined, { numeric: true }))[0] || null;
}

function pluginInstallPaths(home, pluginIds) {
  const installed = readJson(path.join(home, '.claude', 'plugins', 'installed_plugins.json')) || {};
  const registry = installed.plugins || installed;
  const output = new Map();
  for (const pluginId of pluginIds) {
    const selected = newestInstall(registry[pluginId]);
    if (selected && typeof selected.installPath === 'string' && selected.installPath) {
      try { checkPath(selected.installPath); } catch { continue; }
      if (!fs.existsSync(selected.installPath)) continue;
      output.set(pluginId, selected.installPath);
    }
  }
  return output;
}

function directories(root) {
  try {
    checkPath(root);
    return fs.readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && !entry.name.startsWith('.'))
      .map(entry => entry.name).sort();
  } catch { return []; }
}

function pathIdentity(directory) {
  let resolved = path.resolve(directory);
  if (fs.existsSync(resolved)) {
    try { resolved = fs.realpathSync.native(resolved); }
    catch { /* keep lexical resolve */ }
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function antigravityRoots(home, projectDir) {
  return [
    { scope: 'user', root: path.join(home, '.gemini', 'config') },
    { scope: 'workspace', root: path.join(projectDir, '.agents') },
  ];
}

function resolveRegistryPath(rawPath, home, projectDir) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const trimmed = rawPath.trim();
  if (trimmed === '~') return path.resolve(home);
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.resolve(home, trimmed.slice(2));
  }
  if (path.isAbsolute(trimmed)) return path.resolve(trimmed);
  return path.resolve(projectDir, trimmed);
}

function discoverAntigravityPlugins(home, projectDir = process.cwd()) {
  const plugins = [];
  const seenPaths = new Set();

  function scanFolder(folder, scope, filters = null) {
    for (const dir of directories(folder)) {
      if (filters?.includeOnly && !filters.includeOnly.has(dir)) continue;
      if (filters?.exclude && filters.exclude.has(dir)) continue;
      const installPath = path.join(folder, dir);
      const idKey = pathIdentity(installPath);
      if (seenPaths.has(idKey)) continue;
      const manifest = readJsonc(path.join(installPath, 'plugin.json'));
      if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) continue;
      if (Object.hasOwn(manifest, 'disabled')) {
        if (typeof manifest.disabled !== 'boolean' || manifest.disabled === true) continue;
      }
      let pluginName = dir;
      if (Object.hasOwn(manifest, 'name')) {
        if (typeof manifest.name !== 'string' || !manifest.name.trim()) continue;
        pluginName = manifest.name.trim();
      }
      seenPaths.add(idKey);
      plugins.push({ name: displayText(pluginName), scope, installPath });
    }
  }

  // Workspace plugins directory and .agents/plugins.json take precedence over user global plugins.
  scanFolder(path.join(projectDir, '.agents', 'plugins'), 'workspace');
  const workspaceRegistry = readJsonc(path.join(projectDir, '.agents', 'plugins.json'));
  if (workspaceRegistry && typeof workspaceRegistry === 'object' && !Array.isArray(workspaceRegistry)
    && Array.isArray(workspaceRegistry.entries)) {
    for (const entry of workspaceRegistry.entries) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      if (typeof entry.path !== 'string' || !entry.path.trim()) continue;
      const entryDir = resolveRegistryPath(entry.path, home, projectDir);
      if (!entryDir) continue;
      try { checkPath(entryDir); } catch { continue; }
      const includeOnly = Array.isArray(entry.include_only)
        ? new Set(entry.include_only.filter(item => typeof item === 'string' && item.trim()))
        : null;
      const exclude = Array.isArray(entry.exclude)
        ? new Set(entry.exclude.filter(item => typeof item === 'string' && item.trim()))
        : null;
      scanFolder(entryDir, 'workspace', { includeOnly, exclude });
    }
  }
  scanFolder(path.join(home, '.gemini', 'config', 'plugins'), 'user');
  return plugins;
}

function discoverMcpConfigurations(home, installs, projectDir = process.cwd(),
  antigravityPlugins = discoverAntigravityPlugins(home, projectDir)) {
  const configurations = [];
  function add(value, source, scope, host) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    for (const [name, server] of Object.entries(value)) {
      if (typeof name !== 'string' || !name.trim()) continue;
      if (!server || typeof server !== 'object' || Array.isArray(server)) continue;
      if (Object.hasOwn(server, 'disabled')) {
        if (typeof server.disabled !== 'boolean' || server.disabled === true) continue;
      }
      const record = {
        name: displayText(name),
        source: displayText(source),
        scope: displayText(scope),
        status: 'configured',
      };
      if (host) record.host = host;
      configurations.push(record);
    }
  }
  const claude = readJson(path.join(home, '.claude.json')) || {};
  add(claude.mcpServers, 'claude-user-config', 'user');
  const requested = path.resolve(projectDir);
  for (const [directory, project] of Object.entries(claude.projects || {})) {
    if (pathIdentity(directory) === pathIdentity(requested)) add(project && project.mcpServers, 'claude-project-config', requested);
  }
  for (const [pluginId, installPath] of installs) {
    const config = readJson(path.join(installPath, '.mcp.json'));
    if (config) add(config.mcpServers || config, `plugin:${pluginId}`, 'enabled-plugin');
  }
  function addAntigravity(root, source, scope) {
    const servers = readJsonc(path.join(root, 'mcp_config.json'))?.mcpServers;
    add(servers, source, scope, 'antigravity');
  }
  for (const { root, scope } of antigravityRoots(home, projectDir)) {
    addAntigravity(root, 'antigravity-' + scope + '-config', scope);
  }
  for (const plugin of antigravityPlugins) {
    addAntigravity(plugin.installPath, 'antigravity-plugin:' + plugin.name, plugin.scope);
  }
  return configurations.sort((left, right) => left.name.localeCompare(right.name) || left.source.localeCompare(right.source));
}

function discoverMcpServers(home, installs, projectDir = process.cwd()) {
  return [...new Set(discoverMcpConfigurations(home, installs, projectDir).map(item => item.name))].sort();
}

function collectInventory(options = {}) {
  const home = path.resolve(options.home || resolveHome());
  const pluginRoot = path.resolve(options.pluginRoot || process.env.CLAUDE_PLUGIN_ROOT || process.env.PLUGIN_ROOT || path.resolve(__dirname, '..'));
  const plugins = enabledPluginIds(home);
  const installs = pluginInstallPaths(home, plugins);
  const projectDir = path.resolve(options.projectDir || process.env.CLAUDE_PROJECT_DIR || process.cwd());
  const antigravityPlugins = discoverAntigravityPlugins(home, projectDir);
  const configuredMcpServers = discoverMcpConfigurations(home, installs, projectDir, antigravityPlugins);
  const skills = [];
  scanSkills(path.join(home, '.claude', 'skills'), 'user', skills);
  scanSkills(path.join(pluginRoot, 'skills'), 'development-workflow', skills);
  for (const [pluginId, installPath] of installs) {
    scanSkills(path.join(installPath, 'skills'), pluginId, skills);
  }

  for (const { root, scope } of antigravityRoots(home, projectDir)) {
    scanSkills(path.join(root, 'skills'), 'antigravity-' + scope, skills);
  }
  for (const plugin of antigravityPlugins) {
    scanSkills(path.join(plugin.installPath, 'skills'), 'antigravity-' + plugin.scope + ':' + plugin.name, skills);
  }

  const deduplicated = new Map();
  for (const skill of skills) {
    const key = `${skill.source}\u0000${skill.name}`;
    if (!deduplicated.has(key)) deduplicated.set(key, skill);
  }
  return {
    generatedAt: new Date().toISOString(),
    sourcePolicy: 'discovered-only',
    evidenceKind: 'configured-filesystem-inventory',
    runtimeVerified: false,
    projectDir,
    enabledPlugins: plugins,
    antigravityPlugins: antigravityPlugins.map(({ name, scope }) => ({ name, scope })),
    mcpServers: [...new Set(configuredMcpServers.map(item => item.name))].sort(),
    configuredMcpServers,
    skills: [...deduplicated.values()].sort((a, b) => a.name.localeCompare(b.name)),
    limits: { maxSkills: MAX_SKILLS, maxDepth: MAX_SKILL_DEPTH },
  };
}

function formatMarkdown(inventory) {
  const lines = [
    '# DW capability inventory',
    '',
    `Generated: ${inventory.generatedAt}`,
    `Policy: ${inventory.sourcePolicy}; configured files only. Current-session availability and runtime behavior are unverified.`,
    '',
    `## Enabled plugins (${inventory.enabledPlugins.length})`,
    ...inventory.enabledPlugins.map(name => `- ${name}`),
    '',
    ...(inventory.antigravityPlugins?.length ? [
      '## Antigravity plugins (disk-discovered; UI overrides unchecked)',
      ...inventory.antigravityPlugins.map(plugin => '- ' + plugin.name + ' [' + plugin.scope + ']'),
      '',
    ] : []),
    `## Configured MCP servers (${inventory.mcpServers.length}; not live-verified)`,
    ...inventory.mcpServers.map(name => `- ${name}`),
    '',
    `## Skills (${inventory.skills.length})`,
    ...inventory.skills.map(skill => `- ${skill.name} [${skill.source}]${skill.description ? ` — ${skill.description}` : ''}`),
    '',
  ];
  return lines.map(displayText).join('\n');
}

// lstat identifies Windows junctions and symlinks. Some non-link reparse tags
// preserve the apparent path, so check the actual attribute before cache writes.
function checkCachePath(target) {
  checkPath(target);
  if (process.platform !== 'win32') return;
  const windowsRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const powershell = path.join(windowsRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const probe = require('child_process').spawnSync(powershell, [
    '-NoProfile', '-NonInteractive', '-Command', `
      $ErrorActionPreference = 'Stop'
      $item = $env:DW_INVENTORY_CACHE_PATH
      while ($item) {
        try {
          $obj = Get-Item -LiteralPath $item -Force -ErrorAction Stop
          if (($obj.Attributes -band 1024) -or $obj.LinkType) { exit 1 }
        } catch [System.Management.Automation.ItemNotFoundException] {
          # The cache may not exist yet. Continue checking its ancestors.
        }
        $next = Split-Path -LiteralPath $item
        if ($next -eq $item) { break }
        $item = $next
      }
      exit 0
    `,
  ], { env: { ...process.env, DW_INVENTORY_CACHE_PATH: target }, timeout: 3000, windowsHide: true, stdio: 'ignore' });
  if (probe.error || probe.status !== 0) throw new Error('Cannot rule out a cache reparse point');
}

function main() {
  const argv = process.argv.slice(2);
  let wantsJson = false;
  let writeCache = false;
  let projectDir = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') wantsJson = true;
    else if (arg === '--write-cache') writeCache = true;
    else if (arg === '--project-dir' && argv[i + 1]) projectDir = path.resolve(argv[++i]);
    else if (arg.startsWith('--project-dir=')) projectDir = path.resolve(arg.slice('--project-dir='.length));
  }
  const home = resolveHome();
  const inventory = collectInventory({ home, ...(projectDir ? { projectDir } : {}) });
  const json = JSON.stringify(inventory, (_, value) => typeof value === 'string' ? displayText(value) : value, 2) + '\n';
  const output = wantsJson ? json : formatMarkdown(inventory);
  if (writeCache) {
    const cacheDir = path.resolve(home, '.claude', '.cache');
    const target = path.join(cacheDir, 'dw-capability-inventory.json');
    checkCachePath(target);
    fs.mkdirSync(cacheDir, { recursive: true });
    checkCachePath(target);
    const realCacheDir = fs.realpathSync.native(cacheDir);
    // Exclusive staging avoids truncating the destination through a hard link.
    // Ancestor checks cannot exclude a simultaneous directory replacement.
    const staging = path.join(cacheDir, '.inventory-' + require('crypto').randomUUID());
    const fd = fs.openSync(staging, 'wx', 0o600);
    try {
      try { fs.writeFileSync(fd, json, 'utf8'); }
      finally { fs.closeSync(fd); }
      checkPath(target);
      if (fs.existsSync(target) && pathIdentity(path.dirname(fs.realpathSync.native(target))) !== pathIdentity(realCacheDir)) {
        throw new Error('Inventory path redirected by a reparse point');
      }
      fs.renameSync(staging, target);
    } catch (error) {
      checkPath(staging);
      fs.rmSync(staging, { force: true });
      throw error;
    }
  }
  process.stdout.write(output);
}

if (require.main === module) main();

module.exports = {
  collectInventory,
  checkPath,
  directories,
  discoverAntigravityPlugins,
  discoverMcpConfigurations,
  discoverMcpServers,
  enabledPluginIds,
  formatMarkdown,
  parseSkill,
  pluginInstallPaths,
  scanSkills,
};
