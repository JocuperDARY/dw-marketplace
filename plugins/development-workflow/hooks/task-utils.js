#!/usr/bin/env node
'use strict';

const childProcess = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

function readFileSafe(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function readJsonSafe(filePath) {
  const content = readFileSafe(filePath);
  if (content === null) return null;
  try {
    return JSON.parse(content);
  } catch {
    return null;
  }
}

function resolveHome(env = process.env) {
  return path.resolve(env.HOME || env.USERPROFILE || os.homedir());
}

function isWithin(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

function findProjectRoot(startDirectory, options = {}) {
  const start = path.resolve(startDirectory || process.cwd());
  const home = path.resolve(options.home || resolveHome());
  let current = start;
  for (let depth = 0; depth < 20; depth += 1) {
    if (fs.existsSync(path.join(current, '.git'))) {
      const capturedHome = current.toLowerCase() === home.toLowerCase()
        && start.toLowerCase() !== home.toLowerCase();
      return capturedHome ? start : current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return start;
}

function parseHookInput(raw) {
  try {
    const payload = JSON.parse(raw);
    return payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : null;
  } catch { return null; }
}

function readStdinSafe(fd = 0) {
  try { return process.stdin?.isTTY && fd === 0 ? '' : fs.readFileSync(fd, 'utf8'); }
  catch { return ''; }
}

function detectHookHost(payload, env = process.env, argv = process.argv) {
  if (Array.isArray(argv)) {
    if (argv.includes('--host=antigravity')) return 'antigravity';
    if (argv.includes('--host=codex')) return 'codex';
    if (argv.includes('--host=claude')) return 'claude';
  }
  const markers = ['hookEventName', 'conversationId', 'workspacePaths', 'artifactDirectoryPath', 'lastUserInput'];
  if (payload && markers.some(key => Object.hasOwn(payload, key))) return 'antigravity';
  return !payload?.hook_event_name && !env.CLAUDE_PLUGIN_ROOT && !env.CLAUDE_PROJECT_DIR && env.PLUGIN_ROOT
    ? 'antigravity' : 'claude';
}

function inspectNativeHooksManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('Expected a JSON object for hooks.json');
  }
  const scripts = [];
  for (const [groupName, group] of Object.entries(manifest)) {
    if (!group || typeof group !== 'object' || Array.isArray(group)) {
      throw new Error(`Invalid hook group: ${groupName}`);
    }
    if (Object.hasOwn(group, 'enabled')) {
      if (typeof group.enabled !== 'boolean') {
        throw new Error(`Hook group ${groupName} enabled must be a boolean`);
      }
      if (group.enabled === false) continue;
    }
    for (const [eventName, entries] of Object.entries(group)) {
      if (eventName === 'enabled') continue;
      if (!Array.isArray(entries)) {
        throw new Error(`Hook group ${groupName}.${eventName} must be an array`);
      }
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          throw new Error(`Invalid hook entry in ${groupName}.${eventName}`);
        }
        const hooks = Object.hasOwn(entry, 'hooks') ? entry.hooks : [entry];
        if (!Array.isArray(hooks)) {
          throw new Error(`Invalid nested hooks array in ${groupName}.${eventName}`);
        }
        for (const hook of hooks) {
          if (!hook || typeof hook !== 'object' || Array.isArray(hook)) {
            throw new Error(`Invalid hook handler in ${groupName}.${eventName}`);
          }
          const match = String(hook.command || '').match(/\/hooks\/([^"\s/]+\.js)/);
          if (match) scripts.push(match[1]);
        }
      }
    }
  }
  return [...new Set(scripts)];
}

function serializeHook(eventName, additionalContext, extra, options = {}) {
  const messages = Array.isArray(additionalContext)
    ? additionalContext.filter(item => typeof item === 'string' && item.length > 0)
    : (additionalContext ? [additionalContext] : []);
  if (options.host === 'antigravity') {
    return messages.length
      ? JSON.stringify({ injectSteps: messages.map(msg => ({ systemMessage: { systemMessage: msg } })) }) + '\n'
      : '{}\n';
  }
  const hookSpecificOutput = { hookEventName: eventName };
  if (messages.length) hookSpecificOutput.additionalContext = messages.join('\n');
  if (extra && typeof extra === 'object') Object.assign(hookSpecificOutput, extra);
  return JSON.stringify({ hookSpecificOutput }) + '\n';
}

function outputHook(eventName, additionalContext, extra, options = {}) {
  process.stdout.write(serializeHook(eventName, additionalContext, extra, options));
}

function detectTechStack(root) {
  const markers = [
    ['package.json', 'Node.js'],
    ['go.mod', 'Go'],
    ['pyproject.toml', 'Python'],
    ['requirements.txt', 'Python'],
    ['Cargo.toml', 'Rust'],
    ['pom.xml', 'Java'],
    ['build.gradle', 'Java/Kotlin'],
    ['build.gradle.kts', 'Kotlin'],
  ];
  const values = markers.filter(([file]) => fs.existsSync(path.join(root, file))).map(([, label]) => label);
  return [...new Set(values)].join(' + ') || 'Unknown';
}

function getGitInfo(root) {
  try {
    const branch = childProcess.execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1500,
      windowsHide: true,
    }).trim();
    const status = childProcess.execFileSync('git', ['--no-optional-locks', 'status', '--porcelain'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
      windowsHide: true,
    });
    return { branch: branch || 'detached', dirtyCount: status.split(/\r?\n/).filter(Boolean).length };
  } catch {
    return { branch: 'not-a-repository', dirtyCount: null };
  }
}

function verifyHookScripts() {
  const hooksDirectory = __dirname;
  const required = ['task-utils.js', 'session-rules.js', 'rules-migrate.js', 'session-start.js', 'skill-router.js', 'delivery-gate.js', 'tool-inventory.js'];
  return required.filter(file => !fs.existsSync(path.join(hooksDirectory, file)));
}

module.exports = {
  detectHookHost,
  inspectNativeHooksManifest,
  parseHookInput,
  readStdinSafe,
  resolveHome,
  serializeHook,
  detectTechStack,
  findProjectRoot,
  getGitInfo,
  isWithin,
  outputHook,
  readFileSafe,
  readJsonSafe,
  verifyHookScripts,
};
