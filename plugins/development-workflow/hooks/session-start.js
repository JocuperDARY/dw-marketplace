#!/usr/bin/env node
'use strict';

const childProcess = require('child_process');
const fs = require('fs');
const crypto = require('node:crypto');
const os = require('os');
const path = require('path');
const { fileURLToPath } = require('url');

const {
  detectHookHost,
  inspectNativeHooksManifest,
  outputHook,
  parseHookInput,
  readStdinSafe,
  resolveHome,
} = require('./task-utils.js');
const { assertNoLinkedAncestors, buildRulesContext, detectProjectLanguages, isWithin } = require('./session-rules.js');

const SESSION_CONTEXT_BUDGET = 96 * 1024;
const CONVERSATION_ID_PATTERN = /^[a-zA-Z0-9._-]{1,128}$/;
const SESSION_STATE_FILE = '.dw-session-state.json';

function sanitizeInline(value) {
  return String(value ?? '').replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028\u2029\u202A-\u202E\u2066-\u2069<>]/g, ' ').trim();
}

function resolveWorkspaceCandidate(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^file:/i.test(trimmed)) {
    try { return path.resolve(fileURLToPath(trimmed)); }
    catch { return null; }
  }
  try { return path.resolve(trimmed); }
  catch { return null; }
}

function selectAntigravityWorkspace(payload) {
  const candidates = [
    payload?.cwd,
    ...(Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : []),
  ].map(resolveWorkspaceCandidate).filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isDirectory()) return candidate;
    } catch { /* try next candidate */ }
  }
  return candidates[0] || null;
}

function normalizePath(value) {
  try {
    return path.resolve(value);
  } catch {
    return process.cwd();
  }
}

function resolveProjectRoot(projectDir, home, options = {}) {
  const requested = normalizePath(projectDir);
  const homeRoot = normalizePath(home || os.homedir());
  let gitRoot = '';
  try {
    gitRoot = childProcess.execFileSync(
      'git',
      ['rev-parse', '--show-toplevel'],
      { cwd: requested, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: options.gitTimeoutMs || 1500, windowsHide: true },
    ).trim();
  } catch {
    return { root: requested, git: false, boundaryFallback: false };
  }

  const resolvedGitRoot = normalizePath(gitRoot);
  const homeCapture = resolvedGitRoot.toLowerCase() === homeRoot.toLowerCase()
    && requested.toLowerCase() !== homeRoot.toLowerCase();
  if (homeCapture || !isWithin(resolvedGitRoot, requested)) {
    return { root: requested, git: false, boundaryFallback: true };
  }
  return { root: resolvedGitRoot, git: true, boundaryFallback: false };
}

function getGitSummary(project, options = {}) {
  if (!project.git) return { branch: 'not-a-repository', dirtyFiles: null };
  try {
    const branch = childProcess.execFileSync(
      'git', ['rev-parse', '--abbrev-ref', 'HEAD'],
      { cwd: project.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: options.gitTimeoutMs || 1500, windowsHide: true },
    ).trim();
    const status = childProcess.execFileSync(
      'git', ['--no-optional-locks', 'status', '--porcelain'],
      { cwd: project.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: options.gitTimeoutMs || 2000, windowsHide: true },
    );
    return { branch: sanitizeInline(branch) || 'detached', dirtyFiles: status.split(/\r?\n/).filter(Boolean).length };
  } catch {
    return { branch: 'unavailable', dirtyFiles: null };
  }
}

function registeredHookHealth(pluginRoot, options = {}) {
  const native = options.host === 'antigravity';
  const manifestPath = path.join(pluginRoot, native ? '' : 'hooks', 'hooks.json');
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    let unique;
    if (native) {
      unique = inspectNativeHooksManifest(manifest);
    } else {
      const scripts = [];
      for (const groups of Object.values((manifest && manifest.hooks) || {})) {
        for (const group of groups) {
          for (const hook of group.hooks || [group]) {
            const match = String(hook.command || '').match(/\/hooks\/([^"\s/]+\.js)/);
            if (match) scripts.push(match[1]);
          }
        }
      }
      unique = [...new Set(scripts)];
    }
    const missing = unique.filter(script => !fs.existsSync(path.join(pluginRoot, 'hooks', script)));
    return { registered: unique, missing, manifestValid: true };
  } catch (error) {
    return { registered: [], missing: [], manifestValid: false, error: error.message };
  }
}

function technologyLabel(languages) {
  const display = {
    common: null,
    typescript: 'TypeScript/JavaScript',
    web: 'Web',
    react: 'React',
    python: 'Python',
    rust: 'Rust',
    cpp: 'C/C++',
    golang: 'Go',
    java: 'Java',
    kotlin: 'Kotlin',
    swift: 'Swift',
    dart: 'Dart',
    csharp: 'C#',
    angular: 'Angular',
    perl: 'Perl', php: 'PHP', fsharp: 'F#', ruby: 'Ruby', arkts: 'ArkTS', zh: 'Chinese',
  };
  const values = languages.map(language => language === 'common' ? null : display[language] || language)
    .filter(Boolean);
  return values.length ? [...new Set(values)].join(' + ') : 'Unknown';
}

const COMPACT_TRIGGER = 'Session trigger: compact — re-anchor to live disk, git HEAD, active roster, and explicit authorization; never rely on summary memory alone.';
const SUMMARY_REANCHOR = 'Summary context detected — re-anchor to live disk, git HEAD, active roster/handles, and explicit authorization.';

function buildCompactReanchorContext() {
  return ['<dw-session>', COMPACT_TRIGGER, '</dw-session>'].join('\n');
}

function buildSummaryReanchorContext() {
  return ['<dw-session>', SUMMARY_REANCHOR, '</dw-session>'].join('\n');
}

function antiDriftLines(source) {
  const lines = ['Anti-drift reminder: after context compaction or resume, re-verify live git state, active roster/handles, and authorization before writing, merging, tagging, pushing, or benchmarking; mark unverified items UNVERIFIED.'];
  if (source === 'compact') lines.push(COMPACT_TRIGGER);
  return lines;
}

// A dangling link or an unreadable entry is enough to reserve the skill.
function isCcSwitchManaged(skillsDir, id) {
  try {
    fs.lstatSync(path.join(skillsDir, id));
    return true;
  } catch (error) {
    return error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR';
  }
}

function canonicalSkillIds() {
  // The router CLI invokes the lazy session hook before assigning module.exports.
  // Its package declarations carry the same skill IDs even in companion mode.
  if (require.main?.filename === require.resolve('./skill-router.js') && !require.main.loaded) {
    return require('../package.json').files.filter(file => /^skills\/[a-z0-9-]+\/?$/.test(file))
      .map(file => path.basename(file));
  }
  return require('./skill-router.js').SKILL_IDS;
}

function companionDrift(pluginRoot, home) {
  const manifest = path.join(pluginRoot, 'hooks/skill-hashes.json');
  let hashes;
  try {
    assertNoLinkedAncestors(path.parse(manifest).root, manifest);
    hashes = JSON.parse(fs.readFileSync(manifest, 'utf8')).skills;
  } catch { return ''; }
  const companion = !fs.existsSync(path.join(pluginRoot, 'skills'));
  const drift = [];
  const manifestIds = Object.keys(hashes || {}).filter(id => /^[a-z0-9-]+$/.test(id));
  for (const id of manifestIds) {
    const digest = hashes[id];
    const file = path.join(home, '.gemini/config/skills', id, 'SKILL.md');
    try {
      assertNoLinkedAncestors(path.parse(file).root, file);
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > 36000 ||
        crypto.createHash('sha256').update(fs.readFileSync(file, 'utf8').replace(/\r\n?/g, '\n')).digest('hex') !== String(digest || '').toLowerCase()) {
        drift.push(id);
      }
    } catch (error) {
      if (companion || error.code !== 'ENOENT') drift.push(id);
    }
  }
  if (!drift.length) return '';
  const installer = companion ? 'lib/dw-tooling/scripts/install-antigravity-plugin.js'
    : 'skills/dw-tooling/scripts/install-antigravity-plugin.js';
  const custom = path.relative(path.join(home, '.gemini/config/plugins/development-workflow'), pluginRoot);
  const ccSwitchSkills = path.join(home, '.cc-switch', 'skills');
  const knownIds = new Set([...canonicalSkillIds(), ...manifestIds]);
  const managedIds = new Set([...knownIds].filter(id => isCcSwitchManaged(ccSwitchSkills, id)));
  const hasAnyCcManaged = managedIds.size > 0;
  const suffix = ' --source-root <bundled-plugin-root>'
    + (custom ? ' --target ' + (/[$`"%!]/.test(pluginRoot) ? '.' : '"' + pluginRoot + '"') : '');
  if (!hasAnyCcManaged) {
    return 'Companion skills drift: ' + drift.join(', ') + ' — run node ' + installer
      + ' --skills-mode companion --sync-companion-skills --execute' + suffix;
  }
  const ccManaged = drift.filter(id => managedIds.has(id));
  const standalone = drift.filter(id => !managedIds.has(id));
  const refresh = '; refresh hooks/rules only with node ' + installer + ' --skills-mode companion --execute' + suffix;
  const manual = ' — update standalone skills manually while CC Switch manages DW skills';
  if (!ccManaged.length) {
    return 'Companion skills drift (standalone in cc-switch workspace): ' + standalone.join(', ') + manual + refresh;
  }
  const managed = 'Companion skills drift (cc-switch managed): ' + ccManaged.join(', ')
    + ' — update skills in CC Switch after git push' + refresh;
  return standalone.length ? managed + '; standalone drift: ' + standalone.join(', ') + manual : managed;
}

function buildSessionContext(options) {
  const pluginRoot = normalizePath(options.pluginRoot);
  const home = normalizePath(options.home);
  const hasProject = typeof options.projectDir === 'string' && options.projectDir.trim().length > 0;
  const project = hasProject
    ? resolveProjectRoot(normalizePath(options.projectDir), home, { gitTimeoutMs: options.gitTimeoutMs })
    : { root: null, git: false, boundaryFallback: false };
  const detection = project.root
    ? detectProjectLanguages(project.root)
    : { languages: ['common'], visitedEntries: 0 };
  const git = getGitSummary(project, { gitTimeoutMs: options.gitTimeoutMs });
  const health = registeredHookHealth(pluginRoot, options);
  const rules = buildRulesContext({
    home,
    projectDir: project.root,
    host: options.host,
    maxBytes: 90 * 1024,
  });

  const dirty = git.dirtyFiles === null ? 'not measured' : String(git.dirtyFiles);
  const healthText = health.manifestValid
    ? `${health.registered.length} registered, ${health.missing.length} missing`
    : `manifest unreadable: ${health.error}`;
  const boundaryName = options.host === 'antigravity' ? 'the workspace directory' : 'CLAUDE_PROJECT_DIR';
  const boundary = project.boundaryFallback
    ? `\nBoundary note: ignored a home-level repository and kept ${boundaryName} as the project boundary.`
    : '';
  const projectRootLabel = project.root ? sanitizeInline(project.root) : 'none (no active workspace)';
  const header = [
    '<dw-session>',
    `Project root: ${projectRootLabel}`,
    `Technology: ${technologyLabel(detection.languages)}`,
    `Git branch: ${sanitizeInline(git.branch) || 'unavailable'}`,
    `Dirty files: ${dirty}`,
    `DW hook health: ${healthText}`,
    `Registered hooks: ${health.registered.join(', ') || 'none'}`,
    'Hook policy: routing is advisory. Delivery checks can deny document edits and request revisions at Stop.',
    ...antiDriftLines(options.source),
    options.host === 'antigravity' ? companionDrift(pluginRoot, home) : '',
    boundary,
    '</dw-session>',
    '',
  ].filter(line => line !== '').join('\n');
  const context = `${header}${rules.context}`;
  if (Buffer.byteLength(context, 'utf8') > SESSION_CONTEXT_BUDGET) {
    throw new Error(`session context exceeded ${SESSION_CONTEXT_BUDGET} bytes`);
  }
  return { context, project, detection, git, health, rules };
}

function resolveSessionMarkerPath(payload, home) {
  const conversationId = typeof payload?.conversationId === 'string' ? payload.conversationId : '';
  if (!CONVERSATION_ID_PATTERN.test(conversationId)) return null;
  const artifactDir = resolveWorkspaceCandidate(payload?.artifactDirectoryPath);
  if (!artifactDir) return null;

  const homeRoot = normalizePath(home || resolveHome());
  const homeGemini = path.join(homeRoot, '.gemini');
  const homeGeminiConfig = path.join(homeGemini, 'config');
  if (isWithin(homeGeminiConfig, artifactDir) || isWithin(artifactDir, homeGeminiConfig)) {
    return null;
  }

  const allowedRoots = [{ root: homeGemini, kind: 'home' }];
  const wsCandidates = [
    payload?.cwd,
    ...(Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : []),
  ].map(resolveWorkspaceCandidate).filter(Boolean);
  for (const ws of wsCandidates) {
    allowedRoots.push({ root: path.join(ws, '.gemini'), kind: 'workspace' });
  }

  const matched = allowedRoots.find(
    ({ root }) => isWithin(root, artifactDir) && artifactDir.toLowerCase() !== root.toLowerCase(),
  );
  if (!matched) return null;

  const exists = matched.kind === 'home'
    ? (fs.existsSync(artifactDir) || fs.existsSync(path.dirname(artifactDir)))
    : fs.existsSync(artifactDir);
  if (!exists) return null;

  const scratchDir = path.join(artifactDir, 'scratch');
  const markerFile = path.join(scratchDir, SESSION_STATE_FILE);
  try {
    assertNoLinkedAncestors(path.parse(markerFile).root, markerFile);
    const deepestExisting = fs.existsSync(scratchDir)
      ? scratchDir
      : (fs.existsSync(artifactDir) ? artifactDir : path.dirname(artifactDir));
    const realRoot = fs.realpathSync(matched.root);
    const realDeepest = fs.realpathSync(deepestExisting);
    if (!isWithin(realRoot, realDeepest)) return null;
    if (fs.existsSync(homeGeminiConfig)) {
      const realConfig = fs.realpathSync(homeGeminiConfig);
      if (isWithin(realConfig, realDeepest) || isWithin(realDeepest, realConfig)) return null;
    } else if (isWithin(homeGeminiConfig, realDeepest) || isWithin(realDeepest, homeGeminiConfig)) {
      return null;
    }
  } catch {
    return null;
  }
  return { conversationId, artifactDir, scratchDir, markerFile };
}

function claimSessionMarker(markerInfo, source) {
  if (!markerInfo) return false;
  try {
    const boundary = path.parse(markerInfo.markerFile).root;
    assertNoLinkedAncestors(boundary, markerInfo.markerFile);
    fs.mkdirSync(markerInfo.scratchDir, { recursive: true, mode: 0o700 });
    assertNoLinkedAncestors(boundary, markerInfo.markerFile);
    const record = { schemaVersion: 1, conversationId: markerInfo.conversationId, source };
    fs.writeFileSync(markerInfo.markerFile, JSON.stringify(record) + '\n', {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    return true;
  } catch {
    return false;
  }
}

function renderSessionOutput({ home, projectDir, pluginRoot, host, gitTimeoutMs, source }) {
  try {
    const result = buildSessionContext({ home, projectDir, pluginRoot, host, gitTimeoutMs, source });
    return result.context;
  } catch (error) {
    return [
      '<dw-session>',
      `Project root: ${projectDir ? sanitizeInline(normalizePath(projectDir)) : 'none (no active workspace)'}`,
      `DW session initialization degraded: ${sanitizeInline(error.message)}`,
      ...antiDriftLines(source),
      '</dw-session>',
    ].join('\n');
  }
}

function maybeBuildLazySessionContext(payload, env = process.env) {
  const home = resolveHome(env);
  const marker = resolveSessionMarkerPath(payload, home);
  if (!marker) return null;
  try {
    if (fs.existsSync(marker.markerFile)) return null;
  } catch {
    return null;
  }
  const projectDir = selectAntigravityWorkspace(payload);
  const pluginRoot = env.PLUGIN_ROOT || path.resolve(__dirname, '..');
  const context = renderSessionOutput({ home, projectDir, pluginRoot, host: 'antigravity', gitTimeoutMs: 1000, source: payload?.source });
  if (!claimSessionMarker(marker, 'PreInvocation')) return null;
  return context;
}

function main() {
  const home = resolveHome();
  const payload = parseHookInput(readStdinSafe());
  const host = detectHookHost(payload, process.env, process.argv);
  if (payload?.source === 'compact') require('./delivery-gate').markCompactionReset(payload, process.env);
  const projectDir = host === 'antigravity'
    ? selectAntigravityWorkspace(payload)
    : process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const pluginRoot = host === 'antigravity'
    ? (process.env.PLUGIN_ROOT || path.resolve(__dirname, '..'))
    : (process.env.CLAUDE_PLUGIN_ROOT || process.env.PLUGIN_ROOT || path.resolve(__dirname, '..'));
  const context = renderSessionOutput({ home, projectDir, pluginRoot, host, source: payload?.source });
  if (host === 'antigravity') {
    const marker = resolveSessionMarkerPath(payload, home);
    if (marker) claimSessionMarker(marker, 'SessionStart');
  }
  outputHook('SessionStart', context, null, { host });
}

module.exports = {
  SESSION_CONTEXT_BUDGET,
  antiDriftLines,
  buildCompactReanchorContext,
  buildSummaryReanchorContext,
  buildSessionContext,
  claimSessionMarker,
  getGitSummary,
  isCcSwitchManaged,
  maybeBuildLazySessionContext,
  registeredHookHealth,
  renderSessionOutput,
  resolveProjectRoot,
  resolveSessionMarkerPath,
  sanitizeInline,
  selectAntigravityWorkspace,
  technologyLabel,
};

if (require.main === module) main();
