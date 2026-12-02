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
const FORBIDDEN_BASENAMES = new Set(['auth.json', 'credentials.json', 'cc-switch.db']);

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
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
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

function realpathSafe(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function getForbiddenRoots() {
  const home = realpathSafe(os.homedir());
  return FORBIDDEN_HOME_SUBDIRS.map((sub) => realpathSafe(path.join(home, sub)));
}

function isSensitiveCredentialPath(canonicalPath) {
  for (const root of getForbiddenRoots()) {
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
 * @returns {{ ok: true, cwd: string } | { ok: false, errorCode: string, error: string }}
 */
export function validateWorkspaceCwd(rawCwd) {
  if (typeof rawCwd !== 'string' || !rawCwd.trim()) {
    return { ok: false, errorCode: 'INVALID_CWD', error: 'cwd must be a non-empty directory path.' };
  }
  if (rawCwd.includes('\0')) {
    return { ok: false, errorCode: 'INVALID_CWD', error: 'cwd must not contain NUL bytes.' };
  }

  const expanded = path.resolve(resolveUserPath(rawCwd.trim()));
  let stat;
  try {
    stat = fs.statSync(expanded);
  } catch {
    return { ok: false, errorCode: 'INVALID_CWD', error: `cwd does not exist: ${expanded}` };
  }
  if (!stat.isDirectory()) {
    return { ok: false, errorCode: 'INVALID_CWD', error: `cwd is not a directory: ${expanded}` };
  }

  const canonical = realpathSafe(expanded);
  const parsed = path.parse(canonical);
  if (canonical === parsed.root) {
    return { ok: false, errorCode: 'INVALID_CWD', error: `Refusing filesystem root as cwd: ${canonical}` };
  }

  const sensitiveReason = isSensitiveCredentialPath(canonical);
  if (sensitiveReason) {
    return { ok: false, errorCode: 'FORBIDDEN_CWD', error: sensitiveReason };
  }

  return { ok: true, cwd: canonical };
}

/**
 * Resolve a relative file path inside `projectDir` (existing file contract preserved for legacy `files`).
 * @param {string} projectDir
 * @param {string} rawPath
 */
export function resolveProjectFilePath(projectDir, rawPath) {
  if (typeof rawPath !== 'string') {
    throw new Error('File path must be a non-empty string');
  }
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new Error(`Invalid file path: ${JSON.stringify(rawPath)}`);
  }

  const expanded = resolveUserPath(trimmed);
  if (path.isAbsolute(expanded)) {
    throw new Error(`Absolute file paths are not allowed in files; use a path relative to cwd: ${rawPath}`);
  }

  const baseReal = realpathSafe(projectDir);
  const candidate = path.resolve(baseReal, expanded);
  const relCandidate = path.relative(baseReal, candidate);
  if (relCandidate.startsWith('..') || path.isAbsolute(relCandidate)) {
    throw new Error(`File path escapes cwd: ${rawPath}`);
  }

  let resolvedReal;
  try {
    resolvedReal = fs.realpathSync(candidate);
  } catch (err) {
    const code = err?.code ? ` (${err.code})` : '';
    throw new Error(`Cannot access file "${rawPath}" inside cwd${code}`);
  }

  const relReal = path.relative(baseReal, resolvedReal);
  if (relReal.startsWith('..') || path.isAbsolute(relReal)) {
    throw new Error(`File path symlink escapes cwd: ${rawPath}`);
  }

  const sensitiveReason = isSensitiveCredentialPath(resolvedReal);
  if (sensitiveReason) {
    throw new Error(sensitiveReason);
  }

  return {
    normalized: normalizeProjectPath(relReal || path.basename(resolvedReal)),
    fullPath: resolvedReal,
  };
}

/**
 * Resolve `outputFile` or `images` strictly inside `projectDir` (supports relative or in-workspace paths).
 * @param {string} projectDir
 * @param {string} rawPath
 * @param {{ allowCreate?: boolean, label?: string }} [options]
 */
export function resolveScopedPath(projectDir, rawPath, { allowCreate = false, label = 'path' } = {}) {
  if (typeof rawPath !== 'string') {
    throw new Error(`${label} must be a non-empty string`);
  }
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new Error(`Invalid ${label}: ${JSON.stringify(rawPath)}`);
  }

  const baseReal = realpathSafe(projectDir);
  const expanded = resolveUserPath(trimmed);
  const candidate = path.isAbsolute(expanded)
    ? path.resolve(expanded)
    : path.resolve(baseReal, expanded);

  if (!isPathInside(candidate, baseReal)) {
    throw new Error(`${label} escapes cwd: ${rawPath}`);
  }

  if (!allowCreate) {
    let resolvedReal;
    try {
      resolvedReal = fs.realpathSync(candidate);
    } catch (err) {
      const code = err?.code ? ` (${err.code})` : '';
      throw new Error(`Cannot access ${label} "${rawPath}" inside cwd${code}`);
    }
    if (!isPathInside(resolvedReal, baseReal)) {
      throw new Error(`${label} symlink escapes cwd: ${rawPath}`);
    }
    const sensitiveReason = isSensitiveCredentialPath(resolvedReal);
    if (sensitiveReason) {
      throw new Error(sensitiveReason);
    }
    return {
      normalized: normalizeProjectPath(path.relative(baseReal, resolvedReal)),
      fullPath: resolvedReal,
    };
  }

  // Walk upward to verify nearest existing ancestor resolves within baseReal (prevents symlink escape on creation).
  let probe = path.dirname(candidate);
  const trailingSegments = [path.basename(candidate)];
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    trailingSegments.unshift(path.basename(probe));
    probe = parent;
  }

  const probeReal = realpathSafe(probe);
  if (!isPathInside(probeReal, baseReal)) {
    throw new Error(`${label} parent directory escapes cwd: ${rawPath}`);
  }

  const finalPath = path.join(probeReal, ...trailingSegments);
  if (!isPathInside(finalPath, baseReal)) {
    throw new Error(`${label} escapes cwd: ${rawPath}`);
  }

  const sensitiveReason = isSensitiveCredentialPath(finalPath);
  if (sensitiveReason) {
    throw new Error(sensitiveReason);
  }

  return {
    normalized: normalizeProjectPath(path.relative(baseReal, finalPath)),
    fullPath: finalPath,
  };
}
