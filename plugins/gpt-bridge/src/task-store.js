import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveUserPath } from './path-policy.js';

export const TASK_KEY_REGEX = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;

const DEFAULT_MAX_TASKS = 500;
const DEFAULT_MAX_CHECKPOINTS = 200;
const MAX_TASK_KEY_CHARS = 128;
const MAX_ROLE_CHARS = 128;
const MAX_CWD_CHARS = 1024;
const MAX_MODEL_CHARS = 128;
const MAX_MODE_CHARS = 32;
const MAX_EFFORT_CHARS = 64;
export const MAX_INTERRUPTED_PROMPT_CHARS = 16000;
const MAX_LAST_SUMMARY_CHARS = 4000;
const MAX_LAST_PLAN_CHARS = 2000;
const MAX_LAST_FILE_CHANGES = 80;
const LOCK_TIMEOUT_MS = 3000;
const STALE_LOCK_MS = 15000;

// Only safe, non-plaintext metadata fields are mirrored onto tasks[taskKey].
const MIRRORED_CHECKPOINT_META_FIELDS = [
  'previousThreadId',
  'authFingerprint',
  'lastState',
  'lastErrorCode',
  'quotaExhausted',
  'quotaResetsAt',
  'retryAfterSec',
  'interruptedPromptTruncated',
  'completedTurnCount',
  'checkpointSavedAt',
];

const ALLOWED_BASE_TASK_FIELDS = new Set([
  'taskKey',
  'threadId',
  'parentThreadId',
  'previousThreadId',
  'forkedFromTaskKey',
  'role',
  'cwd',
  'model',
  'mode',
  'reasoningEffort',
  'authFingerprint',
  'createdAt',
  'updatedAt',
]);

const ALLOWED_TASK_RECORD_FIELDS = new Set([
  ...ALLOWED_BASE_TASK_FIELDS,
  ...MIRRORED_CHECKPOINT_META_FIELDS,
]);

const MIRRORED_CHECKPOINT_META_SET = new Set(MIRRORED_CHECKPOINT_META_FIELDS);

function sleepSyncMs(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // Ignore if SharedArrayBuffer is unavailable.
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * Truncate a string to at most `maxChars` UTF-16 code units without splitting a surrogate pair.
 * @param {string | null | undefined} text
 * @param {number} maxChars
 * @returns {string | null}
 */
export function truncateUtf16Safe(text, maxChars) {
  if (typeof text !== 'string') return null;
  if (text.length <= maxChars) return text;
  let end = Math.max(0, Math.trunc(maxChars));
  if (end > 0 && end < text.length) {
    const prevCode = text.charCodeAt(end - 1);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
      end -= 1;
    }
  }
  return text.slice(0, end);
}

const SECRET_KEY_ASSIGN_REGEX = /(?<![A-Za-z0-9])(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret(?:[_-]?access)?[_-]?key|client[_-]?secret|password|passwd|private[_-]?key)(?:\\?["'])?[ \t]*[:=][ \t]*/gi;
const ALREADY_REDACTED_REGEX = /^\[REDACTED(?:_[A-Z0-9_]+)?\]$/i;
const UNQUOTED_SAFE_LITERAL_REGEX = /^(?:null|undefined|true|false|\[REDACTED(?:_[A-Z0-9_]+)?\])$/i;

/**
 * Single-pass O(N) scanner for named secret key/value assignments (normal quotes, escaped quotes,
 * truncated/unclosed quotes at EOL/EOF, and unquoted values). Immune to catastrophic regex backtracking.
 * @param {string} text
 * @returns {string}
 */
function redactNamedSecretAssignments(text) {
  const n = text.length;
  SECRET_KEY_ASSIGN_REGEX.lastIndex = 0;
  let out = '';
  let cursor = 0;
  let match;

  while ((match = SECRET_KEY_ASSIGN_REGEX.exec(text)) !== null) {
    let valueStart = match.index + match[0].length;
    if (valueStart < cursor) {
      continue;
    }

    // W3.1-G01: allow multiline formatted JSON (`"password":\n  "secret"`) ONLY when followed by a quoted/escaped-quoted value.
    if (valueStart < n && (text[valueStart] === '\r' || text[valueStart] === '\n')) {
      let peek = valueStart;
      while (peek < n && (text[peek] === '\r' || text[peek] === '\n' || text[peek] === ' ' || text[peek] === '\t')) {
        peek += 1;
      }
      const peekCh = peek < n ? text[peek] : '';
      const peekNext = peek + 1 < n ? text[peek + 1] : '';
      const isQuotedAfterNewline = peekCh === '"'
        || peekCh === "'"
        || (peekCh === '\\' && (peekNext === '"' || peekNext === "'"));
      if (!isQuotedAfterNewline) {
        out += text.slice(cursor, valueStart);
        cursor = valueStart;
        continue;
      }
      valueStart = peek;
    }

    out += text.slice(cursor, valueStart);

    if (valueStart >= n) {
      cursor = valueStart;
      break;
    }

    const ch = text[valueStart];
    const nextCh = valueStart + 1 < n ? text[valueStart + 1] : '';

    // Case 1: Escaped quote value (\"...\" or \'...\' — including truncated/unclosed at EOL/EOF)
    if (ch === '\\' && (nextCh === '"' || nextCh === "'")) {
      const q = nextCh;
      const openDelim = `\\${q}`;
      let j = valueStart + 2;
      let closed = false;
      let bodyEnd = j;
      let endOfValue = j;

      while (j < n && text[j] !== '\r' && text[j] !== '\n') {
        if (text[j] === '\\') {
          let bsCount = 0;
          while (j + bsCount < n && text[j + bsCount] === '\\') {
            bsCount += 1;
          }
          const afterBs = j + bsCount;
          if (afterBs < n && text[afterBs] === q) {
            if (bsCount % 4 === 1) {
              // 1, 5, 9... backslashes before quote = escaped backslashes + closing \" / \'
              closed = true;
              bodyEnd = afterBs - 1;
              endOfValue = afterBs + 1;
              break;
            }
            // Escaped inner quote (e.g. \\\" inside \"...\") -> consume all and keep scanning.
            j = afterBs + 1;
            continue;
          }
          // Backslash(es) not followed by delimiter quote: consume backslashes + optional escaped non-newline char.
          j = afterBs;
          if (j < n && text[j] !== '\r' && text[j] !== '\n') {
            j += 1;
          }
          continue;
        }
        j += 1;
      }

      if (!closed) {
        bodyEnd = j;
        endOfValue = j;
      }
      const rawBody = text.slice(valueStart + 2, bodyEnd);
      if (rawBody.length === 0 || ALREADY_REDACTED_REGEX.test(rawBody)) {
        out += text.slice(valueStart, endOfValue);
      } else {
        out += closed ? `${openDelim}[REDACTED]${openDelim}` : `${openDelim}[REDACTED]`;
      }
      cursor = endOfValue;
      SECRET_KEY_ASSIGN_REGEX.lastIndex = endOfValue;
      continue;
    }

    // Case 2: Normal quote value ("..." or '...' — including truncated/unclosed at EOL/EOF)
    if (ch === '"' || ch === "'") {
      const q = ch;
      let j = valueStart + 1;
      let closed = false;
      let bodyEnd = j;
      let endOfValue = j;

      while (j < n && text[j] !== '\r' && text[j] !== '\n') {
        if (text[j] === '\\') {
          j += (j + 1 < n && text[j + 1] !== '\r' && text[j + 1] !== '\n') ? 2 : 1;
          continue;
        }
        if (text[j] === q) {
          closed = true;
          bodyEnd = j;
          endOfValue = j + 1;
          break;
        }
        j += 1;
      }

      if (!closed) {
        bodyEnd = j;
        endOfValue = j;
      }
      const rawBody = text.slice(valueStart + 1, bodyEnd);
      if (rawBody.length === 0 || ALREADY_REDACTED_REGEX.test(rawBody)) {
        out += text.slice(valueStart, endOfValue);
      } else {
        out += closed ? `${q}[REDACTED]${q}` : `${q}[REDACTED]`;
      }
      cursor = endOfValue;
      SECRET_KEY_ASSIGN_REGEX.lastIndex = endOfValue;
      continue;
    }

    // Case 3: Unquoted value (1+ chars)
    // W3.1-G01 / G01-B: for `=` assignments (env vars like DB_PASSWORD=qA,DEMO123 or DB_PASSWORD=qA)DEMO123),
    // consume escaped characters, only break on `)` when closing a balanced outer `(KEY=...)`, and do not
    // break on `,` unless followed by a new `key=`/`key:` field; for `:` assignments, break on `,`.
    const isEqualsAssign = match[0].includes('=');
    let j = valueStart;
    if (isEqualsAssign) {
      let keyStart = match.index;
      while (keyStart > cursor && /[A-Za-z0-9_.-]/.test(text[keyStart - 1])) {
        keyStart -= 1;
      }
      const enclosedInParen = keyStart > 0 && text[keyStart - 1] === '(';
      let parenDepth = 0;
      while (j < n) {
        const c = text[j];
        if (c === '\\' && j + 1 < n && text[j + 1] !== '\r' && text[j + 1] !== '\n') {
          j += 2;
          continue;
        }
        if (c === '"' || c === "'" || c === ';' || c === '}' || c === '{' || c <= ' ') {
          break;
        }
        if (enclosedInParen) {
          if (c === '(') {
            parenDepth += 1;
            j += 1;
            continue;
          }
          if (c === ')') {
            if (parenDepth > 0) {
              parenDepth -= 1;
              j += 1;
              continue;
            }
            break;
          }
        }
        if (c === ',' && /^[A-Za-z_][A-Za-z0-9_.-]{0,63}[ \t]*[:=]/.test(text.slice(j + 1, j + 72))) {
          break;
        }
        j += 1;
      }
    } else {
      while (j < n && !/[\s"',;}{]/.test(text[j])) {
        j += 1;
      }
    }
    const unq = text.slice(valueStart, j);
    if (unq.length === 0 || UNQUOTED_SAFE_LITERAL_REGEX.test(unq)) {
      out += unq;
    } else {
      out += '[REDACTED]';
    }
    cursor = j;
    SECRET_KEY_ASSIGN_REGEX.lastIndex = j;
  }

  if (cursor < n) {
    out += text.slice(cursor);
  }
  return out;
}

/**
 * Single-pass O(N) scanner for URI credentials (`scheme://user:password@host`), including
 * Git diff `+`/`-` prefixed URIs (`+https://user:pass@host`), nested URLs after `?`/`#`,
 * and RFC 3986 userinfo punctuation (`)`, `'`), while remaining strictly linear on 30k+ inputs.
 * @param {string} text
 * @returns {string}
 */
function redactUriCredentials(text) {
  const n = text.length;
  let searchFrom = 0;
  let cursor = 0;
  let out = '';

  while (searchFrom < n) {
    const idx = text.indexOf('://', searchFrom);
    if (idx === -1) break;

    let rawSchemeStart = idx;
    while (rawSchemeStart > 0 && /[A-Za-z0-9+.-]/.test(text[rawSchemeStart - 1])) {
      rawSchemeStart -= 1;
    }
    // Strip leading Git diff or punctuation markers (`+`, `-`, `.`) before the RFC 3986 scheme start.
    let schemeStart = rawSchemeStart;
    while (schemeStart < idx && !/[A-Za-z]/.test(text[schemeStart])) {
      schemeStart += 1;
    }

    // Only treat `'` or `)` as an authority terminator when it closes the matching delimiter before the scheme (or Git diff +/-).
    const openerBeforeScheme = rawSchemeStart > 0 ? text[rawSchemeStart - 1] : '';
    const enclosingCloser = openerBeforeScheme === "'"
      ? "'"
      : openerBeforeScheme === '('
        ? ')'
        : null;

    const authStart = idx + 3;
    let j = authStart;
    let firstColon = -1;
    let lastAt = -1;
    let parenDepth = 0;
    while (j < n) {
      const c = text[j];
      // W3.1-G01-URI-SKIP: stop right before any consecutive `://` so chained URIs are never skipped.
      if (c === ':' && j + 2 < n && text[j + 1] === '/' && text[j + 2] === '/') {
        break;
      }
      // G01-A: balance nested `(...)` inside Markdown link URIs before closing outer `)`.
      if (enclosingCloser === ')') {
        if (c === '(') {
          parenDepth += 1;
          j += 1;
          continue;
        }
        if (c === ')') {
          if (parenDepth > 0) {
            parenDepth -= 1;
            j += 1;
            continue;
          }
          break;
        }
      }
      if (
        c === '/' || c === '?' || c === '#' || c === '`' || c === '|'
        || c === '\\' || c === '"'
        || c === '<' || c === '>' || c === ']' || c === '}'
        || (enclosingCloser !== null && enclosingCloser !== ')' && c === enclosingCloser)
        || (lastAt !== -1 && (c === ',' || c === ';' || c === '&'))
        || c <= ' '
      ) {
        break;
      }
      if (c === ':' && firstColon === -1) {
        firstColon = j;
      } else if (c === '@') {
        lastAt = j;
      }
      j += 1;
    }

    const validScheme = schemeStart < idx && /[A-Za-z]/.test(text[schemeStart]);
    if (validScheme && firstColon > authStart && lastAt > firstColon + 1) {
      const secret = text.slice(firstColon + 1, lastAt);
      if (!ALREADY_REDACTED_REGEX.test(secret)) {
        out += text.slice(cursor, firstColon + 1);
        out += '[REDACTED]';
        cursor = lastAt;
      }
    }

    searchFrom = Math.max(j, authStart);
  }

  if (cursor === 0) return text;
  if (cursor < n) out += text.slice(cursor);
  return out;
}

/**
 * Redact common credential/secret patterns (API keys, private keys, bearer tokens, JWTs, key=value secrets)
 * before transmitting checkpoint context across accounts.
 * @param {string | null | undefined} text
 * @returns {string | null}
 */
export function redactSensitiveText(text) {
  if (typeof text !== 'string') return null;
  if (!text) return text;
  const stage1 = text
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
    .replace(/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_API_KEY]')
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, '[REDACTED_TOKEN]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED_TOKEN]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]')
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED_TOKEN]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/gi, 'Bearer [REDACTED_TOKEN]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED_JWT]');
  const stage2 = redactUriCredentials(stage1);
  return redactNamedSecretAssignments(stage2);
}

/**
 * Create a typed TaskStore error (`TASK_STORE_CORRUPT` or `TASK_STORE_IO_ERROR`).
 * @param {'TASK_STORE_CORRUPT' | 'TASK_STORE_IO_ERROR'} errorCode
 * @param {string} message
 */
function makeTaskStoreError(errorCode, message) {
  const err = new Error(message);
  err.errorCode = errorCode;
  err.isTaskStoreError = true;
  return err;
}

/**
 * Classify a thrown error into a structured TaskStore error payload, or return `null` if unrelated.
 * @param {unknown} err
 * @returns {{ errorCode: 'TASK_STORE_CORRUPT' | 'TASK_STORE_IO_ERROR', error: string } | null}
 */
export function classifyTaskStoreError(err) {
  if (!err || typeof err !== 'object') return null;
  if (err.isTaskStoreError && (err.errorCode === 'TASK_STORE_CORRUPT' || err.errorCode === 'TASK_STORE_IO_ERROR')) {
    return { errorCode: err.errorCode, error: redactSensitiveText(err.message || String(err)) };
  }
  const msg = typeof err.message === 'string' ? err.message : '';
  if (/Corrupt TaskStore/i.test(msg)) {
    return { errorCode: 'TASK_STORE_CORRUPT', error: redactSensitiveText(msg) };
  }
  if (/TaskStore failed to (?:read|write|acquire lock|inspect lock|create state directory)|TaskStore lock timeout/i.test(msg)) {
    return { errorCode: 'TASK_STORE_IO_ERROR', error: redactSensitiveText(msg) };
  }
  return null;
}

function sanitizeOptionalString(value, maxChars = 512) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return truncateUtf16Safe(trimmed, maxChars);
}

function sanitizeFiniteNonNegativeNumber(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return value;
}

function sanitizeNonNegativeInt(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.trunc(value);
}

function sanitizeFileChanges(rawChanges) {
  if (!Array.isArray(rawChanges)) return [];
  const dedup = new Map();
  for (const item of rawChanges) {
    let filePath = null;
    let kind = 'update';
    if (typeof item === 'string' && item.trim()) {
      filePath = truncateUtf16Safe(item.trim(), 512);
    } else if (item && typeof item === 'object' && typeof item.path === 'string' && item.path.trim()) {
      filePath = truncateUtf16Safe(item.path.trim(), 512);
      if (typeof item.kind === 'string' && item.kind.trim()) {
        kind = truncateUtf16Safe(item.kind.trim(), 32);
      }
    }
    if (!filePath) continue;
    dedup.delete(filePath);
    dedup.set(filePath, { path: filePath, kind });
  }
  const items = [...dedup.values()];
  return items.length > MAX_LAST_FILE_CHANGES ? items.slice(-MAX_LAST_FILE_CHANGES) : items;
}

function cloneCheckpoint(record) {
  if (!record || typeof record !== 'object') return null;
  return {
    ...record,
    lastFileChanges: Array.isArray(record.lastFileChanges)
      ? record.lastFileChanges.map((item) => ({ path: item.path, kind: item.kind }))
      : [],
  };
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function sanitizeTaskRecord(taskRecord, { includeMirrors = true } = {}) {
  if (!isPlainObject(taskRecord)) return {};
  const cleaned = {};
  for (const key of Object.keys(taskRecord)) {
    if (!ALLOWED_TASK_RECORD_FIELDS.has(key)) continue;
    if (!includeMirrors && MIRRORED_CHECKPOINT_META_SET.has(key)) continue;
    cleaned[key] = taskRecord[key];
  }
  return cleaned;
}

function stripMirroredFields(taskRecord) {
  return sanitizeTaskRecord(taskRecord, { includeMirrors: false });
}

function stripPlaintextMirrorsOnly(taskRecord) {
  return sanitizeTaskRecord(taskRecord, { includeMirrors: true });
}

function sanitizeCheckpointEntry(entry, existing = null) {
  const has = (key) => Object.prototype.hasOwnProperty.call(entry, key);
  const pick = (key, fallback = null) => (has(key) ? entry[key] : (existing && key in existing ? existing[key] : fallback));

  const rawPrompt = pick('interruptedPrompt', null);
  const rawSummary = pick('lastSummary', null);
  const rawPlan = pick('lastPlan', null);
  const savedAtRaw = has('checkpointSavedAt') ? sanitizeOptionalString(entry.checkpointSavedAt, 64) : null;
  const prompt = redactSensitiveText(rawPrompt);
  const summary = redactSensitiveText(rawSummary);
  const plan = redactSensitiveText(rawPlan);
  const promptTruncatedByStore = typeof rawPrompt === 'string'
    && Math.max(rawPrompt.length, prompt.length) > MAX_INTERRUPTED_PROMPT_CHARS;
  const priorTruncation = has('interruptedPromptTruncated')
    ? entry.interruptedPromptTruncated
    : !has('interruptedPrompt') && existing?.interruptedPromptTruncated;
  const interruptedPromptTruncated = typeof rawPrompt === 'string'
    && Boolean(promptTruncatedByStore || priorTruncation);

  return {
    taskKey: sanitizeOptionalString(pick('taskKey', null), MAX_TASK_KEY_CHARS),
    threadId: truncateUtf16Safe(String(entry.threadId).trim(), 256),
    previousThreadId: sanitizeOptionalString(pick('previousThreadId', null), 256),
    role: sanitizeOptionalString(pick('role', null), MAX_ROLE_CHARS),
    cwd: sanitizeOptionalString(pick('cwd', null), MAX_CWD_CHARS),
    model: sanitizeOptionalString(pick('model', null), MAX_MODEL_CHARS),
    mode: sanitizeOptionalString(pick('mode', null), MAX_MODE_CHARS),
    reasoningEffort: sanitizeOptionalString(pick('reasoningEffort', null), MAX_EFFORT_CHARS),
    authFingerprint: sanitizeOptionalString(pick('authFingerprint', null), 64),
    lastState: sanitizeOptionalString(pick('lastState', null), 64),
    lastErrorCode: sanitizeOptionalString(pick('lastErrorCode', null), 64),
    quotaExhausted: Boolean(pick('quotaExhausted', false)),
    quotaResetsAt: sanitizeOptionalString(pick('quotaResetsAt', null), 128),
    retryAfterSec: sanitizeFiniteNonNegativeNumber(pick('retryAfterSec', null)),
    interruptedPrompt: typeof prompt === 'string' ? truncateUtf16Safe(prompt, MAX_INTERRUPTED_PROMPT_CHARS) : null,
    interruptedPromptTruncated,
    lastSummary: typeof summary === 'string' ? truncateUtf16Safe(summary, MAX_LAST_SUMMARY_CHARS) : null,
    lastPlan: typeof plan === 'string' ? truncateUtf16Safe(plan, MAX_LAST_PLAN_CHARS) : null,
    lastFileChanges: sanitizeFileChanges(pick('lastFileChanges', [])),
    completedTurnCount: sanitizeNonNegativeInt(pick('completedTurnCount', 0)),
    checkpointSavedAt: savedAtRaw || new Date().toISOString(),
  };
}

/**
 * Validate a persistent `taskKey` identifier before filesystem or RPC operations.
 * @param {string} rawTaskKey
 * @returns {{ ok: true, taskKey: string } | { ok: false, errorCode: string, error: string }}
 */
export function validateTaskKey(rawTaskKey) {
  if (typeof rawTaskKey !== 'string') {
    return {
      ok: false,
      errorCode: 'INVALID_TASK_KEY',
      error: 'taskKey must be a non-empty string.',
    };
  }
  const trimmed = rawTaskKey.trim();
  if (
    !trimmed
    || rawTaskKey.includes('\0')
    || trimmed.startsWith('-')
    || trimmed.includes('..')
    || !TASK_KEY_REGEX.test(trimmed)
  ) {
    return {
      ok: false,
      errorCode: 'INVALID_TASK_KEY',
      error: `Invalid taskKey "${rawTaskKey}": expected 1-128 chars matching [A-Za-z0-9][A-Za-z0-9._:@/-]* without ".." segments.`,
    };
  }
  return { ok: true, taskKey: trimmed };
}

/**
 * Resolve the host-local state file path for persisted `taskKey -> threadId` mappings and checkpoints.
 * Never places state inside `.codex`, `.gemini/config`, `.cc-switch`, or project workspaces.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveTaskStorePath(env = process.env) {
  if (typeof env.GPT_BRIDGE_STATE_DIR === 'string' && env.GPT_BRIDGE_STATE_DIR.trim()) {
    return path.join(path.resolve(resolveUserPath(env.GPT_BRIDGE_STATE_DIR.trim())), 'tasks.json');
  }
  const home = env.HOME || env.USERPROFILE || os.homedir();
  if (process.platform === 'win32') {
    const base = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return path.join(base, 'gpt-bridge', 'tasks.json');
  }
  const stateHome = env.XDG_STATE_HOME || path.join(home, '.local', 'state');
  return path.join(stateHome, 'gpt-bridge', 'tasks.json');
}

/**
 * Atomic, file-locked disk-backed index mapping logical `taskKey` names to persisted Codex `threadId` handles
 * and bounded zero-credential execution checkpoints.
 */
export class TaskStore {
  /**
   * @param {{ env?: NodeJS.ProcessEnv, storePath?: string | null, maxEntries?: number, maxCheckpoints?: number }} [options]
   */
  constructor({
    env = process.env,
    storePath = null,
    maxEntries = DEFAULT_MAX_TASKS,
    maxCheckpoints = DEFAULT_MAX_CHECKPOINTS,
    lockTimeoutMs = LOCK_TIMEOUT_MS,
  } = {}) {
    this.env = env;
    this.storePath = storePath || resolveTaskStorePath(env);
    this.maxEntries = maxEntries;
    this.maxCheckpoints = maxCheckpoints;
    this.lockTimeoutMs = Number.isFinite(lockTimeoutMs) && lockTimeoutMs > 0 ? lockTimeoutMs : LOCK_TIMEOUT_MS;
  }

  _withLock(fn) {
    const dir = path.dirname(this.storePath);
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (err) {
      throw makeTaskStoreError('TASK_STORE_IO_ERROR', `TaskStore failed to create state directory "${dir}": ${err?.message || err}`);
    }
    const lockPath = `${this.storePath}.lock`;
    const ownerToken = `${process.pid}:${randomUUID()}`;
    const lockPayload = JSON.stringify({ pid: process.pid, token: ownerToken, createdAt: Date.now() });
    const deadline = Date.now() + this.lockTimeoutMs;
    let acquired = false;

    while (!acquired) {
      try {
        const fd = fs.openSync(lockPath, 'wx');
        let writeErr = null;
        try {
          fs.writeFileSync(fd, lockPayload, 'utf8');
        } catch (err) {
          writeErr = err;
        } finally {
          fs.closeSync(fd);
        }
        if (writeErr) {
          try {
            fs.unlinkSync(lockPath);
          } catch {
            // Best-effort cleanup of half-written lock file we just created.
          }
          throw writeErr;
        }
        acquired = true;
        break;
      } catch (err) {
        if (err?.code !== 'EEXIST') {
          throw makeTaskStoreError('TASK_STORE_IO_ERROR', `TaskStore failed to acquire lock "${lockPath}": ${err?.message || err}`);
        }
        let stat;
        try {
          stat = fs.statSync(lockPath);
        } catch (statErr) {
          if (Date.now() >= deadline) {
            throw makeTaskStoreError(
              'TASK_STORE_IO_ERROR',
              statErr?.code === 'ENOENT'
                ? `TaskStore lock timeout after ${this.lockTimeoutMs}ms (${lockPath})`
                : `TaskStore failed to inspect lock "${lockPath}": ${statErr?.message || statErr}`,
            );
          }
          if (statErr?.code !== 'ENOENT') {
            sleepSyncMs(15);
          }
          continue;
        }

        if (Date.now() - stat.mtimeMs > STALE_LOCK_MS) {
          let staleToken = null;
          let stalePid = null;
          try {
            const rawLock = fs.readFileSync(lockPath, 'utf8');
            const parsedLock = JSON.parse(rawLock);
            staleToken = typeof parsedLock?.token === 'string' ? parsedLock.token : null;
            if (Number.isInteger(parsedLock?.pid) && parsedLock.pid > 0) {
              stalePid = parsedLock.pid;
            } else if (staleToken) {
              const tokenPid = Number(staleToken.split(':')[0]);
              if (Number.isInteger(tokenPid) && tokenPid > 0) {
                stalePid = tokenPid;
              }
            }
          } catch {
            staleToken = null;
            stalePid = null;
          }
          // W3-G16: never steal a lock whose recorded owner PID is still alive.
          if (stalePid !== null && isProcessAlive(stalePid)) {
            if (Date.now() >= deadline) {
              throw makeTaskStoreError('TASK_STORE_IO_ERROR', `TaskStore lock timeout after ${this.lockTimeoutMs}ms (${lockPath}, owner pid ${stalePid} still alive)`);
            }
            sleepSyncMs(15);
            continue;
          }
          let recheckStat = null;
          try {
            recheckStat = fs.statSync(lockPath);
          } catch {
            recheckStat = null;
          }
          const stillSameStaleLock = Boolean(
            recheckStat
            && Date.now() - recheckStat.mtimeMs > STALE_LOCK_MS
            && recheckStat.mtimeMs === stat.mtimeMs
            && recheckStat.ino === stat.ino,
          );
          if (stillSameStaleLock) {
            const claimPath = `${lockPath}.stale-${process.pid}-${randomUUID().slice(0, 8)}`;
            try {
              fs.renameSync(lockPath, claimPath);
              let shouldRestore = false;
              try {
                const claimedParsed = JSON.parse(fs.readFileSync(claimPath, 'utf8'));
                if (
                  claimedParsed?.token
                  && claimedParsed.token !== staleToken
                  && typeof claimedParsed.createdAt === 'number'
                  && Date.now() - claimedParsed.createdAt <= STALE_LOCK_MS
                ) {
                  shouldRestore = true;
                }
              } catch {
                // Corrupt or empty stale lock file is safe to remove.
              }
              if (shouldRestore) {
                try {
                  fs.renameSync(claimPath, lockPath);
                } catch {
                  // Best-effort restore if another process already recreated lockPath.
                }
              } else {
                try {
                  fs.unlinkSync(claimPath);
                } catch {
                  // Best-effort cleanup of claimed stale lock file.
                }
              }
              if (Date.now() >= deadline) {
                throw makeTaskStoreError('TASK_STORE_IO_ERROR', `TaskStore lock timeout after ${this.lockTimeoutMs}ms (${lockPath})`);
              }
              continue;
            } catch (reclaimErr) {
              if (reclaimErr?.isTaskStoreError) throw reclaimErr;
              // Another process won the stale lock reclaim or lock changed concurrently; retry.
            }
          }
        }
        if (Date.now() >= deadline) {
          throw makeTaskStoreError('TASK_STORE_IO_ERROR', `TaskStore lock timeout after ${this.lockTimeoutMs}ms (${lockPath})`);
        }
        sleepSyncMs(15);
      }
    }

    try {
      return fn();
    } finally {
      try {
        const current = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        if (current?.token === ownerToken) {
          fs.unlinkSync(lockPath);
        }
      } catch {
        // Lock was already removed or cannot be verified as ours; do not blindly unlink another holder's lock.
      }
    }
  }

  _readData() {
    let raw = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        raw = fs.readFileSync(this.storePath, 'utf8');
        break;
      } catch (err) {
        if (err?.code === 'ENOENT') {
          return { schemaVersion: 1, tasks: {}, checkpoints: {} };
        }
        if ((err?.code === 'EPERM' || err?.code === 'EBUSY') && attempt < 3) {
          sleepSyncMs(15 * (attempt + 1));
          continue;
        }
        throw makeTaskStoreError('TASK_STORE_IO_ERROR', `TaskStore failed to read "${this.storePath}": ${err?.message || err}`);
      }
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this._preserveCorruptBackup();
      throw makeTaskStoreError('TASK_STORE_CORRUPT', `Corrupt TaskStore JSON at "${this.storePath}": invalid JSON syntax.`);
    }

    if (!isPlainObject(parsed)) {
      this._preserveCorruptBackup();
      throw makeTaskStoreError('TASK_STORE_CORRUPT', `Corrupt TaskStore root object at "${this.storePath}"`);
    }

    if (Object.prototype.hasOwnProperty.call(parsed, 'tasks') && parsed.tasks !== undefined && !isPlainObject(parsed.tasks)) {
      this._preserveCorruptBackup();
      throw makeTaskStoreError('TASK_STORE_CORRUPT', `Corrupt TaskStore "tasks" container at "${this.storePath}"`);
    }
    if (Object.prototype.hasOwnProperty.call(parsed, 'checkpoints') && parsed.checkpoints !== undefined && !isPlainObject(parsed.checkpoints)) {
      this._preserveCorruptBackup();
      throw makeTaskStoreError('TASK_STORE_CORRUPT', `Corrupt TaskStore "checkpoints" container at "${this.storePath}"`);
    }

    const tasks = isPlainObject(parsed.tasks) ? { ...parsed.tasks } : {};
    const checkpoints = {};
    if (isPlainObject(parsed.checkpoints)) {
      for (const [cpKey, cpVal] of Object.entries(parsed.checkpoints)) {
        if (!isPlainObject(cpVal) || typeof cpVal.threadId !== 'string' || cpVal.threadId.trim() !== cpKey) {
          this._preserveCorruptBackup();
          throw makeTaskStoreError('TASK_STORE_CORRUPT', `Corrupt TaskStore checkpoint entry "${cpKey}" at "${this.storePath}": embedded threadId mismatch.`);
        }
        checkpoints[cpKey] = cpVal;
      }
    }
    return {
      schemaVersion: 1,
      tasks,
      checkpoints,
    };
  }

  _preserveCorruptBackup() {
    try {
      const stat = fs.statSync(this.storePath);
      const signature = `${stat.size}-${Math.trunc(stat.mtimeMs)}`;
      const backupPath = `${this.storePath}.corrupt-${signature}`;
      if (!fs.existsSync(backupPath)) {
        fs.copyFileSync(this.storePath, backupPath);
      }
    } catch {
      // Best-effort deduplicated forensic backup; never mask the corruption error.
    }
  }

  _writeData(data) {
    const tasks = data.tasks && typeof data.tasks === 'object' ? data.tasks : {};
    const taskEntries = Object.entries(tasks);
    if (taskEntries.length > this.maxEntries) {
      taskEntries.sort((a, b) => String(a[1]?.updatedAt || '').localeCompare(String(b[1]?.updatedAt || '')));
      const excess = taskEntries.length - this.maxEntries;
      for (let i = 0; i < excess; i++) {
        delete tasks[taskEntries[i][0]];
      }
    }

    const checkpoints = data.checkpoints && typeof data.checkpoints === 'object' ? data.checkpoints : {};
    const checkpointEntries = Object.entries(checkpoints);
    if (checkpointEntries.length > this.maxCheckpoints) {
      checkpointEntries.sort((a, b) => String(a[1]?.checkpointSavedAt || '').localeCompare(String(b[1]?.checkpointSavedAt || '')));
      const excess = checkpointEntries.length - this.maxCheckpoints;
      for (let i = 0; i < excess; i++) {
        delete checkpoints[checkpointEntries[i][0]];
      }
    }

    const payloadObj = {
      schemaVersion: 1,
      tasks,
      checkpoints,
    };

    const dir = path.dirname(this.storePath);
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (err) {
      throw makeTaskStoreError('TASK_STORE_IO_ERROR', `TaskStore failed to create state directory "${dir}": ${err?.message || err}`);
    }
    const tmpPath = `${this.storePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
    const payload = JSON.stringify(payloadObj, null, 2);

    try {
      fs.writeFileSync(tmpPath, payload, 'utf8');
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          fs.renameSync(tmpPath, this.storePath);
          return;
        } catch (err) {
          if ((err?.code === 'EPERM' || err?.code === 'EBUSY') && attempt < 3) {
            sleepSyncMs(15 * (attempt + 1));
            continue;
          }
          throw err;
        }
      }
    } catch (err) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure.
      }
      if (err?.isTaskStoreError) {
        throw err;
      }
      throw makeTaskStoreError('TASK_STORE_IO_ERROR', `TaskStore failed to write "${this.storePath}": ${err?.message || err}`);
    }
  }

  get(taskKey) {
    const data = this._readData();
    const record = data.tasks[taskKey];
    return record ? stripPlaintextMirrorsOnly(record) : null;
  }

  list() {
    const data = this._readData();
    return Object.values(data.tasks)
      .filter((entry) => entry && typeof entry === 'object' && entry.taskKey && entry.threadId)
      .map((entry) => stripPlaintextMirrorsOnly(entry))
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  }

  upsert(entry, { allowRebind = true, expectedPreviousThreadId = null } = {}) {
    if (!entry?.taskKey || !entry?.threadId) {
      throw new Error('TaskStore.upsert requires taskKey and threadId');
    }
    return this._withLock(() => {
      const data = this._readData();
      const now = new Date().toISOString();
      const existing = data.tasks[entry.taskKey] || null;
      // W3.1-G07: atomic CAS binding check inside _withLock eliminates cross-manager TOCTOU races.
      if (
        !allowRebind
        && existing
        && existing.threadId
        && existing.threadId !== entry.threadId
        && (!expectedPreviousThreadId || existing.threadId !== expectedPreviousThreadId)
      ) {
        const err = new Error(
          `Refusing to overwrite taskKey "${entry.taskKey}" (currently bound to "${existing.threadId}") with thread "${entry.threadId}".`,
        );
        err.errorCode = 'TASK_THREAD_MISMATCH';
        err.isTaskBindingConflict = true;
        throw err;
      }
      const baseExisting = existing
        ? (existing.threadId !== entry.threadId ? stripMirroredFields(existing) : stripPlaintextMirrorsOnly(existing))
        : {};
      const cleanedIncoming = stripPlaintextMirrorsOnly(entry);
      const saved = {
        ...baseExisting,
        ...cleanedIncoming,
        createdAt: existing?.createdAt || now,
        updatedAt: now,
      };
      data.tasks[entry.taskKey] = saved;
      this._writeData(data);
      return { ...saved };
    });
  }

  remove(taskKey) {
    if (typeof taskKey !== 'string' || !taskKey.trim()) {
      return false;
    }
    const key = taskKey.trim();
    return this._withLock(() => {
      const data = this._readData();
      let changed = false;
      const existingTask = Object.prototype.hasOwnProperty.call(data.tasks, key) ? data.tasks[key] : null;
      if (existingTask) {
        delete data.tasks[key];
        changed = true;
        if (existingTask.threadId && Object.prototype.hasOwnProperty.call(data.checkpoints, existingTask.threadId)) {
          delete data.checkpoints[existingTask.threadId];
        }
      }
      for (const [tid, cp] of Object.entries(data.checkpoints)) {
        if (cp && typeof cp === 'object' && cp.taskKey === key) {
          delete data.checkpoints[tid];
          changed = true;
        }
      }
      if (!changed) {
        return false;
      }
      this._writeData(data);
      return true;
    });
  }

  /**
   * Remove all checkpoints associated with a logical `taskKey` (via `tasks[taskKey].threadId` or `cp.taskKey`).
   * Also clears mirrored checkpoint metadata on `tasks[taskKey]` if present.
   * @param {string} taskKey
   */
  removeCheckpointsByTaskKey(taskKey, { exceptThreadId = null } = {}) {
    if (typeof taskKey !== 'string' || !taskKey.trim()) {
      return false;
    }
    const key = taskKey.trim();
    const keepTid = typeof exceptThreadId === 'string' && exceptThreadId.trim() ? exceptThreadId.trim() : null;
    return this._withLock(() => {
      const data = this._readData();
      let changed = false;
      const existingTask = data.tasks[key];
      if (
        existingTask?.threadId
        && existingTask.threadId !== keepTid
        && Object.prototype.hasOwnProperty.call(data.checkpoints, existingTask.threadId)
      ) {
        delete data.checkpoints[existingTask.threadId];
        changed = true;
      }
      for (const [tid, cp] of Object.entries(data.checkpoints)) {
        if (tid !== keepTid && cp && typeof cp === 'object' && cp.taskKey === key) {
          delete data.checkpoints[tid];
          changed = true;
        }
      }
      if (existingTask && (!keepTid || existingTask.threadId !== keepTid)) {
        data.tasks[key] = stripMirroredFields(existingTask);
        changed = true;
      }
      if (!changed) {
        return false;
      }
      this._writeData(data);
      return true;
    });
  }

  /**
   * Persist or update a bounded zero-credential checkpoint keyed by `threadId` (oldest-checkpointSavedAt eviction cap 200).
   * Mirrors safe metadata fields (never raw plaintext prompt/summary/plan) onto `tasks[taskKey]` when bound to the same `threadId`.
   */
  upsertCheckpoint(entry) {
    if (!entry || typeof entry.threadId !== 'string' || !entry.threadId.trim()) {
      throw new Error('TaskStore.upsertCheckpoint requires threadId');
    }
    return this._withLock(() => {
      const data = this._readData();
      const threadId = entry.threadId.trim();
      const existing = data.checkpoints[threadId] || null;
      const saved = sanitizeCheckpointEntry({ ...entry, threadId }, existing);
      data.checkpoints[threadId] = saved;

      if (saved.taskKey && data.tasks[saved.taskKey] && data.tasks[saved.taskKey].threadId === saved.threadId) {
        const mirrored = stripPlaintextMirrorsOnly(data.tasks[saved.taskKey]);
        for (const field of MIRRORED_CHECKPOINT_META_FIELDS) {
          mirrored[field] = saved[field];
        }
        mirrored.updatedAt = saved.checkpointSavedAt;
        data.tasks[saved.taskKey] = mirrored;
      }

      this._writeData(data);
      return cloneCheckpoint(saved);
    });
  }

  /**
   * Strictly retrieve a checkpoint by exact `threadId` without falling back to `tasks[key]`.
   * @param {string} threadId
   */
  getCheckpointByThreadId(threadId) {
    if (typeof threadId !== 'string' || !threadId.trim()) {
      return null;
    }
    const key = threadId.trim();
    const data = this._readData();
    if (Object.prototype.hasOwnProperty.call(data.checkpoints, key)) {
      const cp = data.checkpoints[key];
      if (!isPlainObject(cp) || typeof cp.threadId !== 'string' || cp.threadId.trim() !== key) {
        this._preserveCorruptBackup();
        throw makeTaskStoreError('TASK_STORE_CORRUPT', `Corrupt TaskStore checkpoint entry "${key}" at "${this.storePath}": embedded threadId mismatch.`);
      }
      return cloneCheckpoint(cp);
    }
    return null;
  }

  /**
   * Strictly retrieve a checkpoint by logical `taskKey` (via `tasks[taskKey].threadId` or `cp.taskKey`),
   * reading only from `data.checkpoints` (never resurrecting deleted checkpoints from task mirrors).
   * @param {string} taskKey
   */
  getCheckpointByTaskKey(taskKey) {
    if (typeof taskKey !== 'string' || !taskKey.trim()) {
      return null;
    }
    const key = taskKey.trim();
    const data = this._readData();

    const task = data.tasks[key];
    if (task?.threadId && Object.prototype.hasOwnProperty.call(data.checkpoints, task.threadId)) {
      return cloneCheckpoint(data.checkpoints[task.threadId]);
    }

    const matchesByTaskKey = Object.values(data.checkpoints)
      .filter((cp) => cp && typeof cp === 'object' && cp.taskKey === key)
      .sort((a, b) => String(b.checkpointSavedAt || '').localeCompare(String(a.checkpointSavedAt || '')));
    if (matchesByTaskKey.length > 0) {
      return cloneCheckpoint(matchesByTaskKey[0]);
    }

    return null;
  }

  /**
   * Retrieve a checkpoint by `threadId` or logical `taskKey`.
   * Never resurrects a deleted checkpoint from task metadata mirrors.
   * @param {string} threadIdOrTaskKey
   */
  getCheckpoint(threadIdOrTaskKey) {
    if (typeof threadIdOrTaskKey !== 'string' || !threadIdOrTaskKey.trim()) {
      return null;
    }
    const key = threadIdOrTaskKey.trim();
    const data = this._readData();

    if (Object.prototype.hasOwnProperty.call(data.checkpoints, key)) {
      return cloneCheckpoint(data.checkpoints[key]);
    }

    const task = data.tasks[key];
    if (task?.threadId && Object.prototype.hasOwnProperty.call(data.checkpoints, task.threadId)) {
      return cloneCheckpoint(data.checkpoints[task.threadId]);
    }

    const matchesByTaskKey = Object.values(data.checkpoints)
      .filter((cp) => cp && typeof cp === 'object' && cp.taskKey === key)
      .sort((a, b) => String(b.checkpointSavedAt || '').localeCompare(String(a.checkpointSavedAt || '')));
    if (matchesByTaskKey.length > 0) {
      return cloneCheckpoint(matchesByTaskKey[0]);
    }

    return null;
  }

  /**
   * List persisted checkpoints sorted newest-first by `checkpointSavedAt`.
   * @param {{ onlyQuotaExhausted?: boolean }} [options]
   */
  listCheckpoints({ onlyQuotaExhausted = false } = {}) {
    const data = this._readData();
    return Object.values(data.checkpoints)
      .filter((cp) => cp && typeof cp === 'object' && cp.threadId)
      .filter((cp) => (!onlyQuotaExhausted || cp.quotaExhausted === true))
      .map((cp) => cloneCheckpoint(cp))
      .sort((a, b) => String(b.checkpointSavedAt || '').localeCompare(String(a.checkpointSavedAt || '')));
  }

  /**
   * Remove a persisted checkpoint by `threadId` and clear mirrored checkpoint metadata on bound `tasks[taskKey]`.
   * @param {string} threadId
   */
  removeCheckpoint(threadId) {
    if (typeof threadId !== 'string' || !threadId.trim()) {
      return false;
    }
    const key = threadId.trim();
    return this._withLock(() => {
      const data = this._readData();
      const existed = Object.prototype.hasOwnProperty.call(data.checkpoints, key);
      if (existed) {
        delete data.checkpoints[key];
      }
      let clearedMirror = false;
      for (const [taskKey, task] of Object.entries(data.tasks)) {
        if (task && typeof task === 'object' && task.threadId === key) {
          data.tasks[taskKey] = stripMirroredFields(task);
          clearedMirror = true;
        }
      }
      if (!existed && !clearedMirror) {
        return false;
      }
      this._writeData(data);
      return existed;
    });
  }
}
