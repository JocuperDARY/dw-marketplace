import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FORBIDDEN_HOME_SUBDIRS = [
  '.codex',
  '.ssh',
  '.gnupg',
  '.aws',
  '.azure',
  '.kube',
  '.docker',
  '.cc-switch',
  path.join('.gemini', 'config'),
];

const FORBIDDEN_FILE_SEGMENTS = new Set(['.codex', '.ssh', '.gnupg', '.aws', '.cc-switch']);
const FORBIDDEN_BASENAMES = new Set(['auth.json', 'credentials.json', '.credentials.json', 'cc-switch.db']);

export function normalizeProjectPath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/');
}

export function resolveUserPath(p) {
  const s = String(p || '');
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(os.homedir(), s.slice(2));
  return s;
}

/**
 * Check whether `candidate` equals or lies inside `baseDir`.
 * @param {string} candidate
 * @param {string} baseDir
 * @returns {boolean}
 */
export function isPathInside(candidate, baseDir) {
  const normCandidate = process.platform === 'win32' ? path.resolve(candidate).toLowerCase() : path.resolve(candidate);
  const normBase = process.platform === 'win32' ? path.resolve(baseDir).toLowerCase() : path.resolve(baseDir);
  const rel = path.relative(normBase, normCandidate);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

/**
 * Check whether two canonical directories overlap (same directory, ancestor, or descendant).
 * @param {string} dirA
 * @param {string} dirB
 * @returns {boolean}
 */
export function pathsOverlap(dirA, dirB) {
  return isPathInside(dirA, dirB) || isPathInside(dirB, dirA);
}

function getForbiddenRoots(env) {
  const roots = new Set();
  const homes = new Set([os.homedir(), env.HOME || env.USERPROFILE || os.homedir()]);
  for (const home of homes) {
    for (const sub of FORBIDDEN_HOME_SUBDIRS) roots.add(path.resolve(home, sub));
  }
  if (typeof env.CODEX_HOME === 'string' && env.CODEX_HOME.trim()) {
    roots.add(path.resolve(resolveUserPath(env.CODEX_HOME.trim())));
  }
  // Keep the configured names too. A protected root may itself be a junction.
  for (const root of [...roots]) {
    try {
      roots.add(fs.realpathSync(root));
    } catch {
      // Unprovisioned home directories still have a protected lexical name.
    }
  }
  return roots;
}

function isSensitiveCredentialPath(canonicalPath, roots) {
  for (const root of roots) {
    if (isPathInside(canonicalPath, root)) {
      return `Access to protected credential or configuration directory is forbidden: ${root}`;
    }
  }
  const base = path.basename(canonicalPath).toLowerCase();
  if (FORBIDDEN_BASENAMES.has(base)) {
    return `Access to protected credential file "${base}" is forbidden.`;
  }
  const segments = canonicalPath.split(path.sep).map((s) => s.toLowerCase());
  for (const seg of segments) {
    if (FORBIDDEN_FILE_SEGMENTS.has(seg)) {
      return `Access inside protected directory segment "${seg}" is forbidden.`;
    }
  }
  return null;
}

/**
 * Validate a workspace directory before passing it as `cwd` to `codex app-server` or `codex exec`.
 * @param {string} rawCwd
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ ok: true, cwd: string } | { ok: false, errorCode: string, error: string }}
 */
export function validateWorkspaceCwd(rawCwd, env = process.env) {
  if (typeof rawCwd !== 'string' || !rawCwd.trim()) {
    return { ok: false, errorCode: 'INVALID_CWD', error: 'cwd must be a non-empty directory path.' };
  }
  if (rawCwd.includes('\0')) {
    return { ok: false, errorCode: 'INVALID_CWD', error: 'cwd must not contain NUL bytes.' };
  }

  const expanded = path.resolve(resolveUserPath(rawCwd.trim()));
  let stat, canonical;
  try {
    canonical = fs.realpathSync(expanded);
    stat = fs.statSync(canonical);
  } catch {
    return { ok: false, errorCode: 'INVALID_CWD', error: `cwd does not exist: ${expanded}` };
  }
  if (!stat.isDirectory()) {
    return { ok: false, errorCode: 'INVALID_CWD', error: `cwd is not a directory: ${expanded}` };
  }

  const parsed = path.parse(canonical);
  if (canonical === parsed.root) {
    return { ok: false, errorCode: 'INVALID_CWD', error: `Refusing filesystem root as cwd: ${canonical}` };
  }

  const roots = getForbiddenRoots(env);
  const sensitiveReason = isSensitiveCredentialPath(expanded, roots) || isSensitiveCredentialPath(canonical, roots);
  if (sensitiveReason) {
    return { ok: false, errorCode: 'FORBIDDEN_CWD', error: sensitiveReason };
  }

  return { ok: true, cwd: canonical };
}

function escapeError(label, rawPath, viaLink = false) {
  const message = `${label}${viaLink ? ' symlink' : ''} escapes cwd: ${rawPath}`;
  return Object.assign(new Error(message), { code: 'PATH_ESCAPE' });
}

// Use the same walk for reads and creation. Once an entry has been observed,
// a failed realpath (even ENOENT) cannot authorize creation through that entry.
function resolveInside(projectDir, rawPath, expanded, label, allowCreate, env, directory = false) {
  const base = fs.realpathSync(projectDir);
  const candidate = path.resolve(base, expanded);
  if (!isPathInside(candidate, base)) throw escapeError(label, rawPath);
  const roots = getForbiddenRoots(env);
  const check = file => {
    if (!isPathInside(file, base)) throw escapeError(label, rawPath, true);
    const reason = isSensitiveCredentialPath(file, roots);
    if (reason) throw new Error(reason);
  };
  check(candidate);
  const parts = path.relative(base, candidate).split(path.sep);
  let current = base;
  let missing = false;
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    check(current);
    if (missing) continue;
    try {
      fs.lstatSync(current);
    } catch (err) {
      if (allowCreate && err.code === 'ENOENT') {
        missing = true;
        continue;
      }
      throw Object.assign(new Error(`Cannot access ${label} "${rawPath}" inside cwd (${err.code})`, { cause: err }),
        { code: err.code });
    }
    try {
      current = fs.realpathSync(current);
    } catch (err) {
      throw new Error(`Cannot resolve existing ${label} "${rawPath}" (${err.code})`, { cause: err });
    }
    check(current);
    const stat = fs.statSync(current);
    const needsDirectory = directory || index < parts.length - 1;
    if (needsDirectory ? !stat.isDirectory() : !stat.isFile()) {
      throw new Error(`Invalid ${label} path component: ${rawPath}`);
    }
  }
  return { normalized: normalizeProjectPath(path.relative(base, current)), fullPath: current };
}

export function resolveProjectDirectory(projectDir, directory, env = process.env) {
  return resolveInside(projectDir, directory, directory, 'directory', false, env, true).fullPath;
}

export function resolveProjectFilePath(projectDir, rawPath, env = process.env) {
  if (typeof rawPath !== 'string') throw new Error('File path must be a non-empty string');
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0')) throw new Error(`Invalid file path: ${JSON.stringify(rawPath)}`);
  const expanded = resolveUserPath(trimmed);
  if (path.isAbsolute(expanded)) {
    throw new Error(`Absolute file paths are not allowed in files; use a path relative to cwd: ${rawPath}`);
  }
  return resolveInside(projectDir, rawPath, expanded, 'File path', false, env);
}

export function resolveScopedPath(projectDir, rawPath, options = {}, env = process.env) {
  const { allowCreate = false, label = 'path' } = options;
  if (typeof rawPath !== 'string') throw new Error(`${label} must be a non-empty string`);
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0')) throw new Error(`Invalid ${label}: ${JSON.stringify(rawPath)}`);
  return resolveInside(projectDir, rawPath, resolveUserPath(trimmed), label, allowCreate, env);
}
