import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { AppServerClient, rpcFailureForClassification } from './app-server-client.js';
import { resolveAppServerInvocation } from './codex-binary.js';
import {
  SANDBOX_BY_MODE,
  TURN_SANDBOX_POLICY_BY_MODE,
  filterModels,
  getProfiles,
  isRetiredModel,
  sandboxPolicyToMode,
  selectModelAndEffort,
  validateEffortSyntax,
  validateModelSyntax,
  validateThreadId,
  validateTurnId,
} from './model-policy.js';
import {
  pathsOverlap,
  resolveProjectFilePath,
  resolveScopedPath,
  resolveUserPath,
  validateWorkspaceCwd,
} from './path-policy.js';
import {
  MAX_INTERRUPTED_PROMPT_CHARS,
  TaskStore,
  classifyTaskStoreError,
  redactSensitiveText,
  truncateUtf16Safe,
  validateTaskKey,
} from './task-store.js';

const ACTIVE_AGENT_STATES = new Set(['running', 'waiting_input']);
const TERMINAL_TURN_STATES = new Set(['completed', 'interrupted', 'failed', 'waiting_input', 'closed']);
const DEFAULT_MAX_FILE_BYTES = 128 * 1024;
const DEFAULT_MAX_EVENTS = 500;
const MAX_TURNS_PER_AGENT = 50;
const MAX_COMMANDS_PER_TURN = 200;
const MAX_FILE_CHANGES_PER_TURN = 500;
const DEFAULT_MAX_RETAINED_CLOSED = 20;
const DEFAULT_FORCE_RELOAD_DRAIN_TIMEOUT_MS = 5000;
const MAX_ROLLOVER_PACKET_CHARS = 24000;
const AUTH_CREDENTIAL_FILES = Object.freeze(['auth.json', '.credentials.json']);
const AUTH_FINGERPRINT_FILES = Object.freeze(['auth.json', '.credentials.json', 'config.toml']);
const CREDENTIAL_AUTH_FINGERPRINT_RE = /^afp_[0-9a-f]{16}$/;
const MAX_AUTH_REFRESH_LINEAGE = 32;
const APP_SERVER_STOPPED = Symbol('APP_SERVER_STOPPED');
const MODE_PRIVILEGE_RANK = Object.freeze({ ro: 0, rw: 1, full: 2 });

const QUOTA_EXHAUSTED_REGEX = /(?:quota_exhausted|usage_limit_reached|usagelimitexceeded|usage_limit_exceeded|insufficient_quota|quota_exceeded|hit your usage limit|usage limit has been reached|out of credits|purchase more credits|billing_hard_limit)/i;
const AUTH_REQUIRED_REGEX = /(?:auth_required|unauthorized|token_expired|refresh_token_expired|not logged in|invalid_api_key)/i;
const CROSS_ACCOUNT_OR_THREAD_UNAVAILABLE_REGEX = /(?:(?:source\s+)?(?:thread|session|rollout)[^\n]{0,60}(?:not found|does not exist|unavailable|not accessible|belongs to another account|different account|account mismatch|permission denied|access denied|forbidden|unauthorized)|(?:belongs to another account|different account|account mismatch)|(?:cannot (?:resume|fork)[^\n]{0,40}(?:thread|session|rollout|account))|(?:(?:unauthorized|forbidden|permission denied|access denied)[^\n]{0,60}(?:thread|session|rollout|account)))/i;
const TRANSIENT_OR_TIMEOUT_REGEX = /(?:rpc timeout|timed out|stdin is not writable|appserverclient closed|codex app-server exited|epipe|econnreset|etimedout|econnrefused)/i;

function nowIso() {
  return new Date().toISOString();
}

function isStricterMode(candidateMode, currentMode) {
  if (
    typeof candidateMode !== 'string'
    || typeof currentMode !== 'string'
    || !Object.prototype.hasOwnProperty.call(MODE_PRIVILEGE_RANK, candidateMode)
    || !Object.prototype.hasOwnProperty.call(MODE_PRIVILEGE_RANK, currentMode)
  ) {
    return false;
  }
  return MODE_PRIVILEGE_RANK[candidateMode] < MODE_PRIVILEGE_RANK[currentMode];
}

function pickStrictestMode(...modes) {
  let strictest = null;
  for (const candidate of modes) {
    if (
      typeof candidate !== 'string'
      || !Object.prototype.hasOwnProperty.call(MODE_PRIVILEGE_RANK, candidate)
    ) {
      continue;
    }
    if (strictest === null || MODE_PRIVILEGE_RANK[candidate] < MODE_PRIVILEGE_RANK[strictest]) {
      strictest = candidate;
    }
  }
  return strictest;
}

function isCredentialAuthFingerprint(fp) {
  return typeof fp === 'string'
    && fp.length > 0
    && fp.trim() === fp
    && CREDENTIAL_AUTH_FINGERPRINT_RE.test(fp);
}

function isNonIdentifiableAuthFingerprint(fp) {
  return !isCredentialAuthFingerprint(fp);
}

/**
 * Compute a zero-secret fingerprint of local Codex auth/config metadata using `lstatSync`/`statSync` only.
 * Never reads credential file contents.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function computeAuthFingerprint(env = process.env) {
  const home = env?.HOME || env?.USERPROFILE || os.homedir();
  const rawHome = typeof env?.CODEX_HOME === 'string' && env.CODEX_HOME.trim()
    ? path.resolve(resolveUserPath(env.CODEX_HOME.trim()))
    : path.join(home, '.codex');

  const parts = [];
  let hasCredentialFile = false;
  for (const fileName of AUTH_FINGERPRINT_FILES) {
    const filePath = path.join(rawHome, fileName);
    try {
      const lstat = fs.lstatSync(filePath);
      const stat = lstat.isSymbolicLink() ? fs.statSync(filePath) : lstat;
      if (stat.isFile()) {
        if (AUTH_CREDENTIAL_FILES.includes(fileName)) {
          hasCredentialFile = true;
        }
        const linkPart = lstat.isSymbolicLink() ? `:l${lstat.mtimeMs}:${lstat.ctimeMs}:${lstat.ino}` : '';
        parts.push(`${fileName}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}${linkPart}`);
      }
    } catch {
      // Missing or inaccessible file is omitted from fingerprint parts.
    }
  }

  if (parts.length === 0) {
    return 'afp_none';
  }
  const digest = createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 16);
  return hasCredentialFile ? `afp_${digest}` : `afp_cfg_${digest}`;
}

function parseFiniteNonNegativeSeconds(raw) {
  if (typeof raw === 'boolean' || raw === null || raw === undefined) {
    return null;
  }
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || !/^\d+(?:\.\d+)?$/.test(trimmed)) {
      return null;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

const INVALID_RESET_SENTINEL_REGEX = /^(?:nan|inf|infinity|-infinity|\+infinity|true|false|null|undefined)$/i;

function parseResetTimestampField(raw) {
  if (typeof raw === 'boolean' || raw === null || raw === undefined) {
    return null;
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    const ms = raw < 1e12 ? raw * 1000 : raw;
    const d = new Date(ms);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || INVALID_RESET_SENTINEL_REGEX.test(trimmed)) {
      return null;
    }
    if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (!Number.isFinite(num) || num <= 0) return null;
      const ms = num < 1e12 ? num * 1000 : num;
      const d = new Date(ms);
      return Number.isFinite(d.getTime()) ? d.toISOString() : null;
    }
    if (!Number.isFinite(Date.parse(trimmed))) {
      return null;
    }
    return trimmed;
  }
  return null;
}

function hasValidClockTime(candidate) {
  const clockRegex = /\b(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(am|pm))?\b/gi;
  let found = false;
  let match;
  while ((match = clockRegex.exec(candidate)) !== null) {
    found = true;
    const hh = Number(match[1]);
    const mm = Number(match[2]);
    const ss = match[3] !== undefined ? Number(match[3]) : 0;
    const ampm = match[4] ? match[4].toLowerCase() : null;
    if (!Number.isInteger(hh) || !Number.isInteger(mm) || !Number.isInteger(ss)) return false;
    if (mm < 0 || mm > 59 || ss < 0 || ss > 59) return false;
    if (ampm) {
      if (hh < 1 || hh > 12) return false;
    } else if (hh < 0 || hh > 23) {
      return false;
    }
  }
  return found;
}

function hasAnyInvalidClockToken(candidate) {
  const clockRegex = /\b(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(am|pm))?\b/gi;
  let match;
  while ((match = clockRegex.exec(candidate)) !== null) {
    const hh = Number(match[1]);
    const mm = Number(match[2]);
    const ss = match[3] !== undefined ? Number(match[3]) : 0;
    const ampm = match[4] ? match[4].toLowerCase() : null;
    if (mm < 0 || mm > 59 || ss < 0 || ss > 59) return true;
    if (ampm ? (hh < 1 || hh > 12) : (hh < 0 || hh > 23)) return true;
  }
  return false;
}

function extractResetTimestampFromText(text) {
  if (typeof text !== 'string' || !text.trim()) return null;

  const isoAfterKeyword = text.match(
    /(?:resets?\s*(?:at|on)|resets?_at|try again\s*(?:at|after)|available\s*(?:at|after))\s*[:=]?\s*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))/i,
  );
  if (isoAfterKeyword && Number.isFinite(Date.parse(isoAfterKeyword[1]))) {
    return isoAfterKeyword[1];
  }

  const standaloneIso = text.match(/(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))/);
  if (standaloneIso && /reset|limit|quota|credit|try again/i.test(text) && Number.isFinite(Date.parse(standaloneIso[1]))) {
    return standaloneIso[1];
  }

  const humanAfterKeyword = text.match(
    /(?:resets?\s+(?:at|on)|try again\s+(?:at|after))\s*[:=]?\s*([A-Za-z0-9,:\s+-]{4,48}?)(?:[.;\n)]|$)/i,
  );
  if (humanAfterKeyword) {
    const candidate = humanAfterKeyword[1].trim();
    if (
      candidate
      && !INVALID_RESET_SENTINEL_REGEX.test(candidate)
      && !hasAnyInvalidClockToken(candidate)
      && (Number.isFinite(Date.parse(candidate)) || hasValidClockTime(candidate))
    ) {
      return candidate;
    }
  }

  return null;
}

function combinePreservedPromptWithMeta(
  existingInterruptedPrompt,
  newPrompt,
  resumedFromCheckpoint = false,
  maxChars = MAX_INTERRUPTED_PROMPT_CHARS,
) {
  // This copy is for recovery only. Redact complete values while delimiters are still intact.
  const prev = redactSensitiveText(existingInterruptedPrompt)?.trim() || null;
  const next = redactSensitiveText(newPrompt)?.trim() || null;
  const original = next ? newPrompt : existingInterruptedPrompt;
  const originalLength = typeof original === 'string' ? original.trim().length : 0;
  if (prev && next && !resumedFromCheckpoint) {
    const suffix = `\n\n[Additional instruction]\n${next}`;
    if (prev === next || prev.endsWith(suffix)) {
      const tailTruncated = Math.max(originalLength, prev.length) > maxChars;
      return { text: tailTruncated ? truncateUtf16Safe(prev, maxChars) : prev, tailTruncated };
    }
    if (prev.length + suffix.length <= maxChars) {
      return { text: `${prev}${suffix}`, tailTruncated: originalLength > maxChars };
    }
    // W3-G11: reserve suffix budget for the latest additional instruction first; trim historical prefix `prev`.
    if (suffix.length >= maxChars) {
      const tailTruncated = Math.max(originalLength, next.length) > maxChars;
      return { text: tailTruncated ? truncateUtf16Safe(next, maxChars) : next, tailTruncated };
    }
    const availableForPrev = maxChars - suffix.length;
    const trimmedPrev = truncateUtf16Safe(prev, availableForPrev);
    return { text: trimmedPrev ? `${trimmedPrev}${suffix}` : next, tailTruncated: originalLength > maxChars };
  }
  const chosen = next || prev || null;
  if (!chosen) return { text: null, tailTruncated: false };
  const tailTruncated = Math.max(originalLength, chosen.length) > maxChars;
  return { text: tailTruncated ? truncateUtf16Safe(chosen, maxChars) : chosen, tailTruncated };
}

function combinePreservedPrompt(
  existingInterruptedPrompt,
  newPrompt,
  resumedFromCheckpoint = false,
  maxChars = MAX_INTERRUPTED_PROMPT_CHARS,
) {
  return combinePreservedPromptWithMeta(existingInterruptedPrompt, newPrompt, resumedFromCheckpoint, maxChars).text;
}

function convertDurationUnitToSeconds(num, rawUnit) {
  if (!Number.isFinite(num) || num < 0) return null;
  const unit = String(rawUnit || '').trim().toLowerCase();
  let sec = null;
  if (!unit || unit === 's' || unit === 'sec' || unit === 'secs' || unit === 'second' || unit === 'seconds') {
    sec = num;
  } else if (unit === 'ms' || unit === 'msec' || unit === 'msecs' || unit === 'millisecond' || unit === 'milliseconds') {
    sec = Math.ceil(num / 1000);
  } else if (unit === 'm' || unit === 'min' || unit === 'mins' || unit === 'minute' || unit === 'minutes') {
    sec = Math.round(num * 60);
  } else if (unit === 'h' || unit === 'hr' || unit === 'hrs' || unit === 'hour' || unit === 'hours') {
    sec = Math.round(num * 3600);
  } else if (unit === 'd' || unit === 'day' || unit === 'days') {
    sec = Math.round(num * 86400);
  } else if (unit === 'w' || unit === 'wk' || unit === 'wks' || unit === 'week' || unit === 'weeks') {
    sec = Math.round(num * 604800);
  } else if (unit === 'mo' || unit === 'mon' || unit === 'mons' || unit === 'month' || unit === 'months') {
    sec = Math.round(num * 30 * 86400);
  } else if (unit === 'y' || unit === 'yr' || unit === 'yrs' || unit === 'year' || unit === 'years') {
    sec = Math.round(num * 365 * 86400);
  } else {
    return null;
  }
  return Number.isFinite(sec) && sec >= 0 ? sec : null;
}

function extractRetryAfterSecFromText(text) {
  if (typeof text !== 'string' || !text.trim()) return null;

  const directMatch = text.match(
    /retry[-_ ]after(?:[-_ ]sec(?:onds?)?)?\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(milliseconds?|msecs?|ms|years?|yrs?|y|months?|mons?|mo|weeks?|wks?|w|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)?\b/i,
  );
  if (directMatch) {
    const baseNum = parseFiniteNonNegativeSeconds(directMatch[1]);
    if (baseNum !== null) {
      return convertDurationUnitToSeconds(baseNum, directMatch[2]);
    }
  }

  const msDurationMatch = text.match(
    /(?:try again|resets?)\s+in\s+(\d+(?:\.\d+)?)\s*(?:milliseconds?|msecs?|ms)\b/i,
  );
  if (msDurationMatch) {
    const ms = parseFiniteNonNegativeSeconds(msDurationMatch[1]);
    if (ms !== null) {
      const sec = Math.ceil(ms / 1000);
      return Number.isFinite(sec) && sec >= 0 ? sec : null;
    }
  }

  const durationMatch = text.match(
    /(?:try again|resets?)\s+in\s+(?:(\d+)\s*(?:years?|yrs?|y)\b\s*)?(?:(\d+)\s*(?:months?|mons?|mo)\b\s*)?(?:(\d+)\s*(?:weeks?|wks?|w)\b\s*)?(?:(\d+)\s*(?:days?|d)\b\s*)?(?:(\d+)\s*(?:hours?|hrs?|h)\b\s*)?(?:(\d+)\s*(?:minutes?|mins?|m)\b\s*)?(?:(\d+)\s*(?:seconds?|secs?|s)\b)?/i,
  );
  if (
    durationMatch
    && (durationMatch[1] || durationMatch[2] || durationMatch[3] || durationMatch[4] || durationMatch[5] || durationMatch[6] || durationMatch[7])
  ) {
    const years = durationMatch[1] ? Number(durationMatch[1]) : 0;
    const months = durationMatch[2] ? Number(durationMatch[2]) : 0;
    const weeks = durationMatch[3] ? Number(durationMatch[3]) : 0;
    const days = durationMatch[4] ? Number(durationMatch[4]) : 0;
    const hours = durationMatch[5] ? Number(durationMatch[5]) : 0;
    const mins = durationMatch[6] ? Number(durationMatch[6]) : 0;
    const secs = durationMatch[7] ? Number(durationMatch[7]) : 0;
    const total = years * 365 * 86400
      + months * 30 * 86400
      + weeks * 604800
      + days * 86400
      + hours * 3600
      + mins * 60
      + secs;
    return Number.isFinite(total) && total >= 0 ? total : null;
  }

  return null;
}

/**
 * Classify Codex error payloads/messages into `QUOTA_EXHAUSTED` or `AUTH_REQUIRED`
 * and extract `quotaResetsAt` and finite non-negative `retryAfterSec`.
 * @param {unknown} errOrMessage
 * @param {unknown} [extra]
 */
export function classifyQuotaOrAuthError(errOrMessage, extra = null) {
  const objects = [];
  const textParts = [];

  const collect = (value) => {
    if (value === null || value === undefined) return;
    if (typeof value === 'string') {
      if (value.trim()) textParts.push(value.trim());
      return;
    }
    if (typeof value === 'object') {
      if (objects.includes(value)) return;
      objects.push(value);
      for (const key of ['message', 'code', 'type', 'detail', 'reason', 'errorCode']) {
        if (typeof value[key] === 'string' && value[key].trim()) {
          textParts.push(value[key].trim());
        }
      }
      if (typeof value.codexErrorInfo === 'string' && value.codexErrorInfo.trim()) {
        textParts.push(value.codexErrorInfo.trim());
      } else if (value.codexErrorInfo && typeof value.codexErrorInfo === 'object') {
        collect(value.codexErrorInfo);
      }
      if (value.error && typeof value.error === 'object') {
        collect(value.error);
      } else if (typeof value.error === 'string' && value.error.trim()) {
        textParts.push(value.error.trim());
      }
      if (value.rpcData && typeof value.rpcData === 'object') {
        collect(value.rpcData);
      }
    }
  };

  collect(rpcFailureForClassification(errOrMessage));
  collect(extra);

  const combinedText = textParts.join(' | ');
  let errorCode = null;
  if (QUOTA_EXHAUSTED_REGEX.test(combinedText)) {
    errorCode = 'QUOTA_EXHAUSTED';
  } else if (AUTH_REQUIRED_REGEX.test(combinedText)) {
    errorCode = 'AUTH_REQUIRED';
  }

  let quotaResetsAt = null;
  const resetKeys = ['resets_at', 'resetsAt', 'reset_at', 'resetAt', 'quotaResetsAt', 'quota_resets_at'];
  for (const obj of objects) {
    for (const key of resetKeys) {
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        const parsed = parseResetTimestampField(obj[key]);
        if (parsed) {
          quotaResetsAt = parsed;
          break;
        }
      }
    }
    if (quotaResetsAt) break;
  }
  if (!quotaResetsAt) {
    quotaResetsAt = extractResetTimestampFromText(combinedText);
  }

  let retryAfterSec = null;
  const retrySecKeys = [
    'retry_after_sec',
    'retryAfterSec',
    'retry_after_seconds',
    'retryAfterSeconds',
    'retry_after',
    'retryAfter',
    'resets_in_seconds',
    'resetsInSeconds',
  ];
  const retryMsKeys = ['retry_after_ms', 'retryAfterMs'];
  for (const obj of objects) {
    for (const key of retrySecKeys) {
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        const parsed = parseFiniteNonNegativeSeconds(obj[key]);
        if (parsed !== null) {
          retryAfterSec = parsed;
          break;
        }
      }
    }
    if (retryAfterSec !== null) break;
    for (const key of retryMsKeys) {
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        const parsedMs = parseFiniteNonNegativeSeconds(obj[key]);
        if (parsedMs !== null) {
          retryAfterSec = Math.ceil(parsedMs / 1000);
          break;
        }
      }
    }
    if (retryAfterSec !== null) break;
  }
  if (retryAfterSec === null) {
    retryAfterSec = extractRetryAfterSecFromText(combinedText);
  }

  return {
    matched: errorCode !== null,
    errorCode,
    quotaExhausted: errorCode === 'QUOTA_EXHAUSTED',
    authRequired: errorCode === 'AUTH_REQUIRED',
    quotaResetsAt,
    retryAfterSec,
    message: redactSensitiveText(textParts[0] || ''),
  };
}

// Exclude transient transport failures and quota exhaustion before considering rollover.
function isRolloverEligibleFailure(err) {
  err = rpcFailureForClassification(err);
  if (!err) return false;
  const classified = classifyQuotaOrAuthError(err);
  if (classified.quotaExhausted) return false;
  const text = typeof err === 'string'
    ? err
    : `${err.message || ''} ${err.rpcData?.message || ''}`;
  if (TRANSIENT_OR_TIMEOUT_REGEX.test(text)) return false;
  return CROSS_ACCOUNT_OR_THREAD_UNAVAILABLE_REGEX.test(text);
}

function isQuotaOrAuthBlockedRecord(record) {
  if (!record || typeof record !== 'object') return false;
  const errorCode = record.lastErrorCode || null;
  return Boolean(record.quotaExhausted || errorCode === 'QUOTA_EXHAUSTED' || errorCode === 'AUTH_REQUIRED');
}

function buildCheckpointResumePrompt(interruptedPrompt, checkpoint = null) {
  const lines = [
    '[Checkpoint Resume]',
    'Your previous turn was interrupted before completion. Before editing any files, inspect the current workspace files and run `git status` / `git diff` so you preserve completed changes and avoid duplicating or overwriting prior work.',
  ];
  if (Array.isArray(checkpoint?.lastFileChanges) && checkpoint.lastFileChanges.length > 0) {
    const paths = checkpoint.lastFileChanges.slice(-20).map((c) => c.path || c).join(', ');
    lines.push(`Previously modified files: ${paths}`);
  }
  lines.push('', 'Continue and complete the interrupted task below:', String(interruptedPrompt || '').trim());
  return lines.join('\n');
}

function buildRolloverContinuationPacket({
  taskKey,
  role,
  previousThreadId,
  lastSummary,
  lastPlan,
  lastFileChanges,
  interruptedPrompt,
  newPrompt,
  rolloverReason,
}) {
  const safeTaskKey = taskKey ? redactSensitiveText(String(taskKey).trim()) : null;
  const safeRole = role ? redactSensitiveText(String(role).trim()) : null;
  const safePlan = lastPlan ? truncateUtf16Safe(redactSensitiveText(String(lastPlan).trim()), 2000) : null;
  const safeSummary = lastSummary ? truncateUtf16Safe(redactSensitiveText(String(lastSummary).trim()), 4000) : null;
  const safeInterrupted = interruptedPrompt ? redactSensitiveText(String(interruptedPrompt).trim()) : null;
  const safeNewPrompt = newPrompt ? redactSensitiveText(String(newPrompt).trim()) : null;

  const headerLines = [
    '[Checkpoint Continuation Packet]',
    `rolloverReason: ${rolloverReason}`,
  ];
  if (safeTaskKey) headerLines.push(`taskKey: ${safeTaskKey}`);
  if (safeRole) headerLines.push(`role: ${safeRole}`);
  if (previousThreadId) headerLines.push(`previousThreadId: ${previousThreadId}`);
  headerLines.push(
    'Instructions: This thread continues a task rolled over from a previous thread. First inspect existing workspace files and `git status` / `git diff` so already-completed edits are preserved without duplicate rewrites.',
  );
  const headerBlock = headerLines.join('\n');

  const interruptedSection = safeInterrupted
    ? `\n\n## Interrupted Prompt\n${safeInterrupted}`
    : '';
  let currentRequestSection = '';
  if (safeNewPrompt && safeNewPrompt !== safeInterrupted) {
    currentRequestSection = `\n\n## Current Request\n${safeNewPrompt}`;
  } else if (safeInterrupted && !safeNewPrompt) {
    currentRequestSection = '\n\n## Current Request\nResume and complete the interrupted task above after checking existing workspace state.';
  }

  const requiredLength = headerBlock.length + interruptedSection.length + currentRequestSection.length;
  if (requiredLength > MAX_ROLLOVER_PACKET_CHARS) {
    return {
      ok: false,
      errorCode: 'ROLLOVER_PROMPT_TOO_LARGE',
      error: `Rollover continuation core prompt (${requiredLength} chars) exceeds maximum packet budget (${MAX_ROLLOVER_PACKET_CHARS} chars). Shorten the prompt or start a fresh thread.`,
    };
  }

  let remainingBudget = MAX_ROLLOVER_PACKET_CHARS - requiredLength;
  const optionalBlocks = [];

  if (safePlan) {
    const heading = '\n\n## Last Plan\n';
    if (remainingBudget > heading.length + 16) {
      const clipped = truncateUtf16Safe(safePlan, remainingBudget - heading.length);
      if (clipped) {
        optionalBlocks.push(`${heading}${clipped}`);
        remainingBudget -= heading.length + clipped.length;
      }
    }
  }

  if (safeSummary) {
    const heading = '\n\n## Last Summary\n';
    if (remainingBudget > heading.length + 16) {
      const clipped = truncateUtf16Safe(safeSummary, remainingBudget - heading.length);
      if (clipped) {
        optionalBlocks.push(`${heading}${clipped}`);
        remainingBudget -= heading.length + clipped.length;
      }
    }
  }

  if (Array.isArray(lastFileChanges) && lastFileChanges.length > 0) {
    const heading = '\n\n## Last File Changes\n';
    if (remainingBudget > heading.length + 16) {
      const sanitizedEntries = lastFileChanges
        .slice(-80)
        .map((item) => {
          const rawPath = typeof item === 'string' ? item : item?.path;
          const rawKind = typeof item === 'object' && item?.kind ? String(item.kind) : '';
          const safePath = redactSensitiveText(String(rawPath || '').trim());
          const safeKind = rawKind ? redactSensitiveText(rawKind.trim()) : '';
          return safePath ? `- ${safePath}${safeKind ? ` (${safeKind})` : ''}` : null;
        })
        .filter(Boolean);

      const avail = remainingBudget - heading.length;
      const keptReversed = [];
      let used = 0;
      for (let i = sanitizedEntries.length - 1; i >= 0; i--) {
        const line = sanitizedEntries[i];
        const addLen = keptReversed.length === 0 ? line.length : line.length + 1;
        if (used + addLen > avail) {
          break;
        }
        keptReversed.push(line);
        used += addLen;
      }
      if (keptReversed.length > 0) {
        const block = `${heading}${keptReversed.reverse().join('\n')}`;
        optionalBlocks.push(block);
        remainingBudget -= block.length;
      }
    }
  }

  return {
    ok: true,
    text: `${headerBlock}${optionalBlocks.join('')}${interruptedSection}${currentRequestSection}`,
  };
}

function mergeFileChanges(existing = [], incoming = []) {
  const dedup = new Map();
  for (const item of [...existing, ...incoming]) {
    if (!item) continue;
    const filePath = typeof item === 'string' ? item.trim() : (typeof item.path === 'string' ? item.path.trim() : '');
    if (!filePath) continue;
    const kind = typeof item === 'object' && typeof item.kind === 'string' && item.kind.trim() ? item.kind.trim() : 'update';
    dedup.delete(filePath);
    dedup.set(filePath, { path: filePath, kind });
  }
  const merged = [...dedup.values()];
  return merged.length > 80 ? merged.slice(-80) : merged;
}

function isPromptlessRecoveryEligible(record) {
  if (!record || typeof record !== 'object') return false;
  const state = record.state || record.lastState || null;
  const errorCode = record.lastErrorCode || null;
  return Boolean(
    record.quotaExhausted
    || errorCode === 'QUOTA_EXHAUSTED'
    || errorCode === 'AUTH_REQUIRED'
    || errorCode === 'AUTH_RELOAD_INTERRUPTED'
    || state === 'interrupted',
  );
}

function isRecoverableCheckpointRecord(record) {
  if (!record || typeof record !== 'object') return false;
  return Boolean(
    isPromptlessRecoveryEligible(record)
    || record.lastState === 'failed'
    || record.state === 'failed'
    || record.interruptedPrompt,
  );
}

function extractServerRawModel(res) {
  for (const candidate of [res?.thread?.model, res?.model]) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  return null;
}

function normalizeServerAppliedModel(rawModel, env) {
  return typeof rawModel === 'string' && rawModel.trim() && !isRetiredModel(rawModel, env)
    ? rawModel.trim() : null;
}

// Metadata continuity is local to this manager. Missing or config-only files cannot identify a keychain account.
export function resolveAuthRelation(prevFp, currentBinding) {
  const isObj = Boolean(currentBinding && typeof currentBinding === 'object');
  if (isObj && currentBinding.identifiable === false) return 'unknown';
  const fingerprint = typeof currentBinding === 'string'
    ? currentBinding
    : (isObj ? currentBinding.fingerprint : null);
  const lineage = isObj && currentBinding.lineage instanceof Set ? currentBinding.lineage : null;
  if (isNonIdentifiableAuthFingerprint(prevFp) || isNonIdentifiableAuthFingerprint(fingerprint)) {
    return 'unknown';
  }
  return prevFp === fingerprint || Boolean(lineage?.has(prevFp)) ? 'same' : 'different';
}

/**
 * Safe metadata-only projection for diagnostic & listing surfaces (`doctor`, `listAgents`, `getResult.structured.checkpoint`).
 * Never exposes raw plaintext `interruptedPrompt`, `lastSummary`, or `lastPlan`.
 */
function projectCheckpointMetadata(cp, options = {}) {
  if (!cp || typeof cp !== 'object') return null;
  const { currentBinding = null, scopeCwd = null } = (options && typeof options === 'object') ? options : {};
  const relation = resolveAuthRelation(cp.authFingerprint, currentBinding);
  return {
    taskKey: cp.taskKey || null,
    threadId: cp.threadId,
    previousThreadId: cp.previousThreadId || null,
    role: cp.role || null,
    cwd: cp.cwd || null,
    model: cp.model || null,
    mode: cp.mode || null,
    reasoningEffort: cp.reasoningEffort || null,
    authFingerprint: cp.authFingerprint || null,
    sameAccount: relation === 'unknown' ? null : relation === 'same',
    sameWorkspace: scopeCwd && cp.cwd ? pathsOverlap(cp.cwd, scopeCwd) : null,
    lastState: cp.lastState || null,
    lastErrorCode: cp.lastErrorCode || null,
    quotaExhausted: Boolean(cp.quotaExhausted),
    quotaResetsAt: cp.quotaResetsAt || null,
    retryAfterSec: cp.retryAfterSec ?? null,
    hasInterruptedPrompt: Boolean(cp.interruptedPrompt),
    interruptedPromptTruncated: Boolean(cp.interruptedPromptTruncated),
    promptLength: typeof cp.interruptedPrompt === 'string' ? cp.interruptedPrompt.length : 0,
    hasSummary: Boolean(cp.lastSummary),
    summaryLength: typeof cp.lastSummary === 'string' ? cp.lastSummary.length : 0,
    hasPlan: Boolean(cp.lastPlan),
    planLength: typeof cp.lastPlan === 'string' ? cp.lastPlan.length : 0,
    fileChangeCount: Array.isArray(cp.lastFileChanges) ? cp.lastFileChanges.length : 0,
    completedTurnCount: cp.completedTurnCount || 0,
    checkpointSavedAt: cp.checkpointSavedAt || null,
    promptlessRecoverable: Boolean(isPromptlessRecoveryEligible(cp) && cp.interruptedPrompt && !cp.interruptedPromptTruncated),
  };
}

function buildContextUserInput({ prompt, cwd, env, files = [], images = [], maxFileBytes = DEFAULT_MAX_FILE_BYTES }) {
  const sections = [];
  if (Array.isArray(files) && files.length > 0) {
    const blocks = [];
    for (const rawFile of files) {
      const { normalized, fullPath } = resolveProjectFilePath(cwd, rawFile, env);
      const stat = fs.statSync(fullPath);
      if (stat.size > maxFileBytes) {
        throw new Error(`File "${normalized}" is ${stat.size} bytes (exceeds ${maxFileBytes} byte limit). Let GPT inspect large files selectively via workspace tools instead.`);
      }
      const content = fs.readFileSync(fullPath, 'utf8');
      blocks.push(`<file path="${normalized}">\n${content}\n</file>`);
    }
    sections.push(`<files>\n${blocks.join('\n\n')}\n</files>`);
  }

  sections.push(String(prompt || '').trim());
  const inputs = [{
    type: 'text',
    text: sections.join('\n\n'),
    text_elements: [],
  }];

  if (Array.isArray(images)) {
    for (const rawImg of images) {
      const { fullPath } = resolveScopedPath(cwd, rawImg, { allowCreate: false, label: 'image' }, env);
      inputs.push({ type: 'localImage', path: fullPath });
    }
  }

  return inputs;
}

function retainTurn(agent, turnId, turn) {
  agent.turns.set(turnId, turn);
  for (const id of agent.turns.keys()) {
    if (agent.turns.size <= MAX_TURNS_PER_AGENT) break;
    if (id !== turnId && id !== agent.activeTurnId && id !== agent.lastTurnId) agent.turns.delete(id);
  }
}

function appendBounded(records, incoming, limit) {
  records.push(...incoming);
  if (records.length > limit) records.splice(0, records.length - limit);
}

function safeError(err) {
  return redactSensitiveText(err?.message || String(err));
}

function sliceUtf16Safe(text, offset, limit) {
  let start = Number.isFinite(offset) ? Math.max(0, Math.min(text.length, Math.trunc(offset))) : 0;
  const size = Number.isFinite(limit) ? Math.max(1, Math.min(64000, Math.trunc(limit))) : 16000;
  if (start > 0 && /[\uDC00-\uDFFF]/.test(text.charAt(start))) start++;
  let end = Math.min(text.length, start + size);
  if (end < text.length && /[\uD800-\uDBFF]/.test(text.charAt(end - 1))
      && /[\uDC00-\uDFFF]/.test(text.charAt(end))) {
    // A one-unit page must still return the first complete code point.
    end += end === start + 1 ? 1 : -1;
  }

  return {
    text: text.slice(start, end),
    offset: start,
    nextOffset: end < text.length ? end : null,
    hasMore: end < text.length,
    totalChars: text.length,
  };
}

function formatUserInputAnswers(questions, explicitAnswers, fallbackPrompt) {
  const answerMap = {};
  for (const q of questions) {
    const qid = q.id;
    let vals = [];
    if (explicitAnswers && Object.prototype.hasOwnProperty.call(explicitAnswers, qid)) {
      const provided = explicitAnswers[qid];
      if (Array.isArray(provided)) {
        vals = provided.map((v) => String(v));
      } else if (provided && Array.isArray(provided.answers)) {
        vals = provided.answers.map((v) => String(v));
      } else if (provided !== undefined && provided !== null) {
        vals = [String(provided)];
      }
    } else if (fallbackPrompt && String(fallbackPrompt).trim()) {
      vals = [String(fallbackPrompt).trim()];
    }
    answerMap[qid] = { answers: vals };
  }
  return { answers: answerMap };
}

function isTransientCatalogError(err) {
  err = rpcFailureForClassification(err);
  const code = err?.rpcCode ?? err?.code;
  const text = [code, err?.message ?? err].join(' ');
  if (Number(code) === -32601 || Number(code) === -32602
      || /closed|closing|exited|method not found|invalid (?:param|argument)/i.test(text)) return false;
  return /time(?:d\s*)?out|econnreset|epipe|econnrefused|eagain|temporar(?:y|ily) unavailable|\btemporary\s+model\s+service\s+failure\b|service unavailable|try again|server busy|transient|暂时不可用/i.test(text);
}

function isValidCatalogEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  if (entry.model === undefined && entry.id === undefined) return false;
  if (entry.id !== undefined && !validateModelSyntax(entry.id).ok) return false;
  if (entry.model !== undefined && !validateModelSyntax(entry.model).ok) return false;
  if (entry.defaultReasoningEffort !== undefined && !validateEffortSyntax(entry.defaultReasoningEffort).ok) return false;
  const efforts = entry.supportedReasoningEfforts;
  return efforts === undefined || (Array.isArray(efforts)
    && efforts.every(item => validateEffortSyntax(typeof item === 'string' ? item : item?.reasoningEffort).ok));
}

function maskQuestionText(value) {
  if (typeof value === 'string') return redactSensitiveText(value);
  if (Array.isArray(value)) return value.map(maskQuestionText);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, maskQuestionText(item)]));
}

function recordRolloverFailure(agent, error) {
  agent.state = 'failed';
  agent.activeTurnId = null;
  agent.pendingUserInput = null;
  agent.lastError = redactSensitiveText(error);
  agent.lastErrorCode = 'ROLLOVER_FAILED';
  agent.quotaExhausted = false;
  agent.quotaResetsAt = null;
  agent.retryAfterSec = null;
}

// A single owner can wake a wait early on completion, invalidation or shutdown.
function waitForSignal(owner, delayMs) {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      owner.notify = null;
      resolve();
    };
    const timer = setTimeout(finish, delayMs);
    timer.unref?.();
    owner.notify = finish;
  });
}

/**
 * Manages persistent GPT subagents over a shared `AppServerClient`,
 * with background account-switch hot reload and quota-exhaustion checkpoint continuation.
 */
export class GptAgentManager extends EventEmitter {
  /**
   * @param {{
   *   env?: NodeJS.ProcessEnv,
   *   resolveDefaultCwd?: () => string | Promise<string>,
   *   clientFactory?: () => AppServerClient,
   *   taskStore?: TaskStore,
   *   maxEventsPerAgent?: number,
   *   maxRetainedClosed?: number,
   *   modelListRetryDelaysMs?: number[],
   *   refreshSettlementWindowMs?: number,
   *   nowMs?: () => number,
   * }} [options]
   */
  constructor(options = {}) {
    super();
    const { modelListRetryDelaysMs = [80, 160], refreshSettlementWindowMs = 120, nowMs = () => Date.now() } = options;
    const validBoundedInt = (value) => Number.isInteger(value) && value >= 0 && value <= 60_000;
    if (!Array.isArray(modelListRetryDelaysMs) || modelListRetryDelaysMs.length > 10) {
      throw new TypeError('modelListRetryDelaysMs must be a dense array (length <= 10) of integers in 0..60000.');
    }
    const delays = [];
    for (let i = 0; i < modelListRetryDelaysMs.length; i += 1) {
      if (!Object.prototype.hasOwnProperty.call(modelListRetryDelaysMs, i) || !validBoundedInt(modelListRetryDelaysMs[i])) {
        throw new TypeError('modelListRetryDelaysMs must be a dense array (length <= 10) of integers in 0..60000.');
      }
      delays.push(modelListRetryDelaysMs[i]);
    }
    if (!validBoundedInt(refreshSettlementWindowMs)) {
      throw new TypeError('refreshSettlementWindowMs must be an integer in 0..60000.');
    }
    if (typeof nowMs !== 'function') throw new TypeError('nowMs must be a function.');
    this.modelListRetryDelaysMs = delays;
    this.refreshSettlementWindowMs = refreshSettlementWindowMs;
    this.nowMs = nowMs;
    this.env = options.env || process.env;
    this.resolveDefaultCwd = options.resolveDefaultCwd ?? (() => this.env.GPT_BRIDGE_DEFAULT_CWD ?? process.cwd());
    this.clientFactory = options.clientFactory || (() => new AppServerClient({ env: this.env }));
    this.maxEventsPerAgent = options.maxEventsPerAgent || DEFAULT_MAX_EVENTS;
    this.maxRetainedClosed = options.maxRetainedClosed || DEFAULT_MAX_RETAINED_CLOSED;
    this.forceReloadDrainTimeoutMs = (
      typeof options.forceReloadDrainTimeoutMs === 'number'
      && Number.isFinite(options.forceReloadDrainTimeoutMs)
      && options.forceReloadDrainTimeoutMs > 0
    ) ? options.forceReloadDrainTimeoutMs : DEFAULT_FORCE_RELOAD_DRAIN_TIMEOUT_MS;

    this.client = null;
    this.clientInstanceSeq = 0;
    this._clientInstanceIds = new WeakMap();
    this.agents = new Map();
    this.threadToAgent = new Map();
    this.requestIdIndex = new Map();
    this._inFlightRequestPromises = new Map();
    this.taskStore = options.taskStore || new TaskStore({ env: this.env });
    this.globalSeq = 0;
    this.cachedModels = null;
    this._cachedModelsGeneration = null;
    this._catalogEpoch = 0;
    this._catalogFlight = null;
    this._shuttingDown = false;
    this._shutdownEpoch = 0;
    this._shutdownPromise = null;
    this._reloadTransaction = null;
    this._workspaceRoutingReadyGeneration = null;
    this._workEpoch = 0;
    this._hardInvalidationEpoch = 0;
    this._authReloadEpoch = 0;
    this._activeRefreshLineage = new Set();
    this._authBindingDisputed = false;

    this.lastAuthFingerprint = null;
    this.activeClientAuthFingerprint = null;
    this._boundClientGeneration = null;
    this.pendingAuthReload = false;
    this.needsAuthReloadOnNextCall = false;
    this._authNotificationEpoch = 0;
    this._authSyncQueue = Promise.resolve();
    this._pendingOperations = new Map();
    this._nextPendingOpSeq = 0;
    this._pendingDrainWaiters = new Set();
  }

  _currentClientGeneration(client = this.client) {
    if (!client) return '0:0';
    const instanceId = this._clientInstanceIds.get(client) || 0;
    return `${instanceId}:${client.getGeneration()}`;
  }

  _activeAuthFingerprint() {
    return this.activeClientAuthFingerprint || this.lastAuthFingerprint || computeAuthFingerprint(this.env);
  }

  _authBinding(fingerprint = this._activeAuthFingerprint()) {
    return {
      fingerprint,
      lineage: this._activeRefreshLineage,
      identifiable: !this._authBindingDisputed,
    };
  }

  _readNowMs() {
    try {
      const value = this.nowMs();
      return typeof value === 'number' && Number.isFinite(value) ? value : null;
    } catch {
      return null;
    }
  }

  _appServerNotRunning() {
    return {
      ok: false,
      errorCode: 'APP_SERVER_NOT_RUNNING',
      error: 'Agent manager is shutting down.',
      authReloaded: false,
      deferred: false,
    };
  }

  _pickNonRetiredCandidate(candidates) {
    for (const candidate of candidates) {
      const model = normalizeServerAppliedModel(candidate, this.env);
      if (model) return model;
    }
    return undefined;
  }

  _resolveModelAndEffortFromSources({
    sources = [],
    hasExplicitModelOrProfile = false,
    model,
    profile,
    reasoningEffort,
    mode,
    liveModels,
    remoteAppliedModel = null,
  }) {
    const hasExplicitEffort = reasoningEffort !== undefined && reasoningEffort !== null;
    const sourceList = (Array.isArray(sources) ? sources : [])
      .filter((src) => src && typeof src === 'object');

    let effectiveModelInput;
    if (hasExplicitModelOrProfile) {
      effectiveModelInput = model ?? undefined;
    } else {
      for (const src of sourceList) {
        const candidate = src?.model;
        if (typeof candidate === 'string' && candidate.trim() && !isRetiredModel(candidate, this.env)) {
          effectiveModelInput = candidate.trim();
          break;
        }
      }
    }

    let effectiveEffortInput;
    if (hasExplicitEffort) {
      effectiveEffortInput = reasoningEffort;
    } else {
      const localSources = sourceList.filter((src) => src.isRemote !== true);
      const remoteSources = sourceList.filter((src) => src.isRemote === true);
      for (const src of localSources) {
        const srcModel = typeof src.model === 'string' && src.model.trim() ? src.model.trim() : null;
        if (!hasExplicitModelOrProfile) {
          if (srcModel && isRetiredModel(srcModel, this.env)) continue;
          if (effectiveModelInput && srcModel && srcModel !== effectiveModelInput) continue;
        }
        if (typeof src.reasoningEffort === 'string' && src.reasoningEffort.trim()) {
          effectiveEffortInput = src.reasoningEffort.trim();
          break;
        }
      }
      if (
        effectiveEffortInput === undefined
        && remoteAppliedModel !== null
        && remoteAppliedModel === effectiveModelInput
      ) {
        for (const src of remoteSources) {
          if (typeof src.reasoningEffort === 'string' && src.reasoningEffort.trim()) {
            effectiveEffortInput = src.reasoningEffort.trim();
            break;
          }
        }
      }
    }

    let resolved = selectModelAndEffort({
      model: effectiveModelInput,
      profile,
      reasoningEffort: effectiveEffortInput,
      mode,
      liveModels,
      env: this.env,
    });
    if (
      !resolved.ok
      && !hasExplicitEffort
      && (resolved.errorCode === 'UNSUPPORTED_REASONING_EFFORT' || resolved.errorCode === 'INVALID_REASONING_EFFORT')
    ) {
      resolved = selectModelAndEffort({
        model: effectiveModelInput,
        profile,
        reasoningEffort: undefined,
        mode,
        liveModels,
        env: this.env,
      });
    }
    return resolved;
  }

  _persistTaskBinding(agent, { allowRebind = false, expectedPreviousThreadId = null } = {}) {
    if (!agent?.taskKey || agent.ephemeral) {
      return { ok: true, saved: false, skipped: true, errorCode: null, error: null };
    }
    try {
      // W3.1-G07: delegate CAS conflict verification atomically into TaskStore.upsert inside _withLock.
      this.taskStore.upsert(
        {
          taskKey: agent.taskKey,
          threadId: agent.threadId,
          parentThreadId: agent.parentThreadId || null,
          previousThreadId: agent.previousThreadId || null,
          forkedFromTaskKey: agent.forkedFromTaskKey || null,
          role: agent.role,
          cwd: agent.cwd,
          model: agent.model,
          mode: agent.mode,
          reasoningEffort: agent.reasoningEffort,
          authFingerprint: agent.authFingerprint || this._activeAuthFingerprint(),
        },
        { allowRebind: Boolean(allowRebind), expectedPreviousThreadId },
      );
      agent.lastTaskBindingError = null;
      return { ok: true, saved: true, skipped: false, errorCode: null, error: null };
    } catch (err) {
      if (err?.isTaskBindingConflict || err?.errorCode === 'TASK_THREAD_MISMATCH') {
        const error = safeError(err);
        agent.lastTaskBindingError = error;
        this._recordEvent(agent, 'task_binding_persist_failed', error, { errorCode: 'TASK_THREAD_MISMATCH' });
        return { ok: false, saved: false, skipped: false, errorCode: 'TASK_THREAD_MISMATCH', error };
      }
      const tsErr = classifyTaskStoreError(err);
      const errorCode = tsErr?.errorCode || 'TASK_STORE_IO_ERROR';
      const error = tsErr?.error || safeError(err);
      agent.lastTaskBindingError = error;
      this._recordEvent(agent, 'task_binding_persist_failed', error, { errorCode });
      return { ok: false, saved: false, skipped: false, errorCode, error };
    }
  }

  _detachTaskKeyFromOtherAgents(taskKey, keepAgentId) {
    if (!taskKey) return;
    for (const candidate of this.agents.values()) {
      if (candidate.agentId !== keepAgentId && candidate.taskKey === taskKey) {
        candidate.taskKey = null;
      }
    }
  }

  _saveAgentCheckpoint(agent, {
    state = null,
    errorCode = undefined,
    mode = null,
    model = null,
    reasoningEffort = null,
    interruptedPromptOverride = undefined,
    interruptedPromptTruncatedOverride = undefined,
  } = {}) {
    if (!agent?.threadId || agent.ephemeral) {
      return { ok: false, saved: false, skipped: true, checkpoint: null, errorCode: null, error: null };
    }
    const effectiveState = state || agent.state;
    const effectiveErrorCode = errorCode !== undefined ? errorCode : (agent.lastErrorCode || null);
    const turn = agent.lastTurnId ? agent.turns.get(agent.lastTurnId) : null;
    const turnText = turn ? (turn.text || turn.deltaBuffer || '') : '';
    const lastSummary = turnText.trim()
      ? turnText.trim()
      : (agent.lastSummary || agent.lastMessagePreview || null);
    const lastPlan = turn?.plan || agent.lastPlan || null;
    const interruptedPrompt = interruptedPromptOverride !== undefined
      ? interruptedPromptOverride
      : (effectiveState === 'completed' && !agent.quotaExhausted
        ? null
        : (agent.currentTurnPrompt || agent.interruptedPrompt || null));
    const interruptedPromptTruncated = interruptedPrompt === null
      ? false
      : Boolean(
        (interruptedPromptTruncatedOverride !== undefined ? interruptedPromptTruncatedOverride : agent.interruptedPromptTruncated)
        || (typeof interruptedPrompt === 'string' && interruptedPrompt.length > MAX_INTERRUPTED_PROMPT_CHARS),
      );

    try {
      const saved = this.taskStore.upsertCheckpoint({
        taskKey: agent.taskKey || null,
        threadId: agent.threadId,
        previousThreadId: agent.previousThreadId || null,
        role: agent.role || null,
        cwd: agent.cwd || null,
        model: model || agent.model || null,
        mode: mode || agent.mode || null,
        reasoningEffort: reasoningEffort || agent.reasoningEffort || null,
        authFingerprint: agent.authFingerprint || this._activeAuthFingerprint(),
        lastState: effectiveState,
        lastErrorCode: effectiveErrorCode,
        quotaExhausted: Boolean(agent.quotaExhausted),
        quotaResetsAt: agent.quotaResetsAt || null,
        retryAfterSec: agent.retryAfterSec ?? null,
        interruptedPrompt,
        interruptedPromptTruncated,
        lastSummary,
        lastPlan,
        lastFileChanges: agent.cumulativeFileChanges || [],
        completedTurnCount: agent.completedTurnCount || 0,
      });
      agent.checkpointSavedAt = saved.checkpointSavedAt;
      agent.checkpointThreadId = saved.threadId;
      agent.lastCheckpointError = null;
      agent.interruptedPrompt = saved.interruptedPrompt;
      agent.interruptedPromptTruncated = Boolean(saved.interruptedPromptTruncated);
      return { ok: true, saved: true, skipped: false, checkpoint: saved, errorCode: null, error: null };
    } catch (err) {
      const tsErr = classifyTaskStoreError(err);
      const errCode = tsErr?.errorCode || 'TASK_STORE_IO_ERROR';
      const errMsg = tsErr?.error || safeError(err);
      agent.checkpointSavedAt = null;
      agent.checkpointThreadId = null;
      agent.lastCheckpointError = errMsg;
      return { ok: false, saved: false, skipped: false, checkpoint: null, errorCode: errCode, error: errMsg };
    }
  }

  _applyErrorClassification(agent, errOrObj, fallbackCode = null, extra = null) {
    const classified = classifyQuotaOrAuthError(errOrObj, extra);
    if (classified.matched) {
      agent.lastErrorCode = classified.errorCode;
      agent.quotaExhausted = classified.quotaExhausted;
      agent.quotaResetsAt = classified.quotaResetsAt || agent.quotaResetsAt || null;
      agent.retryAfterSec = classified.retryAfterSec !== null ? classified.retryAfterSec : agent.retryAfterSec;
      this._invalidateAuth();
    } else if (!agent.lastErrorCode && fallbackCode) {
      agent.lastErrorCode = fallbackCode;
    }
    return classified;
  }

  _findInMemoryAgentByTaskKey(taskKey) {
    let best = null;
    for (const candidate of this.agents.values()) {
      if (candidate.taskKey !== taskKey) continue;
      if (!best) {
        best = candidate;
        continue;
      }
      const candidateActive = candidate.state !== 'closed';
      const bestActive = best.state !== 'closed';
      if (candidateActive && !bestActive) {
        best = candidate;
      } else if (candidateActive === bestActive && String(candidate.updatedAt).localeCompare(String(best.updatedAt)) > 0) {
        best = candidate;
      }
    }
    return best;
  }

  // A child can be running before initialization succeeds, or after it fails.
  // Only a generation checked against the disk binding may serve deferred work.
  _boundGeneration() {
    return this._ownsClient(this.client, this._boundClientGeneration) && this.client.initializeResult
      ? this._boundClientGeneration : null;
  }

  // Capture the admission decision under the auth lock, before its caller can yield.
  _authFence() {
    return {
      hardEpoch: this._hardInvalidationEpoch,
      reloadEpoch: this._authReloadEpoch,
      clientGeneration: this._boundGeneration(),
    };
  }

  _authBindingError(authSync, shutdownEpoch, checkDisk = false) {
    if (this._shuttingDown || this._shutdownEpoch !== shutdownEpoch) return this._appServerNotRunning();
    const observed = authSync.pendingAuthFingerprint ?? authSync.authFingerprint;
    const canReuse = authSync.clientGeneration !== null && this._boundGeneration() === authSync.clientGeneration;
    if (authSync.hardEpoch === this._hardInvalidationEpoch
        && authSync.reloadEpoch === this._authReloadEpoch
        && authSync.authFingerprint === this.activeClientAuthFingerprint
        && (!authSync.deferred || canReuse)
        && (!checkDisk || computeAuthFingerprint(this.env) === observed)) {
      return null;
    }
    this.pendingAuthReload = true;
    return {
      ok: false, errorCode: 'AUTH_RELOAD_DEFERRED',
      error: 'The synchronized authentication binding is unavailable. Retry after active operations finish.',
      authReloaded: Boolean(authSync.authReloaded), authReloadDeferred: true, activeAgents: authSync.activeAgents,
    };
  }

  _ensureBoundClient(authSync, shutdownEpoch) {
    // Deferred calls can only reuse the exact running client. A new process would
    // read the pending account from disk while the operation still carries the old one.
    const cold = this._boundGeneration() === null;
    const failure = this._authBindingError(authSync, shutdownEpoch, cold);
    if (failure) return failure;
    return { ok: true, client: authSync.deferred ? this.client : this._ensureClient(), cold };
  }

  _confirmReady(binding, authSync, shutdownEpoch) {
    const failure = this._authBindingError(authSync, shutdownEpoch, binding.cold);
    if (failure) return failure;
    const generation = this._currentClientGeneration(binding.client);
    if (!this._ownsClient(binding.client, generation) || !binding.client.initializeResult) {
      return this._appServerNotRunning();
    }
    if (binding.cold) this._boundClientGeneration = generation;
    return null;
  }

  _ensureClient() {
    if (this._shuttingDown) throw new Error('Agent manager is shutting down.');
    if (this.client) return this.client;
    const instanceId = ++this.clientInstanceSeq;
    const client = this.clientFactory();
    this._clientInstanceIds.set(client, instanceId);
    if (this.activeClientAuthFingerprint === null) {
      this.activeClientAuthFingerprint = this.lastAuthFingerprint || computeAuthFingerprint(this.env);
    }
    client.onNotification((msg) => this._handleNotification(msg, client));
    client.setServerRequestHandler((req) => this._handleServerRequest(req, client));
    client.onExit((info) => this._handleClientExit(info, client));
    this.client = client;
    return client;
  }

  _invalidateCatalogCache() {
    this._catalogEpoch += 1;
    this.cachedModels = null;
    this._cachedModelsGeneration = null;
    const flight = this._catalogFlight;
    this._catalogFlight = null;
    flight?.cancel();
    flight?.notify?.();
  }

  _invalidateAuth() {
    this._hardInvalidationEpoch += 1;
    this.needsAuthReloadOnNextCall = true;
    const tx = this._reloadTransaction;
    if (tx) {
      tx.aborted = true;
      tx.notify?.();
    }
    this._invalidateCatalogCache();
  }

  _advanceWorkEpoch() {
    this._workEpoch += 1;
    const tx = this._reloadTransaction;
    if (tx && !tx.aborted) {
      if (tx.candidateNotifCount > 0) {
        this._invalidateAuth();
      } else {
        tx.notify?.();
      }
    }
  }

  _ownsClient(client, generation) {
    return !this._shuttingDown && client != null && client === this.client && !client.closing && client.isRunning()
      && this._currentClientGeneration(client) === generation;
  }

  async _ensureModelsLoadedWithOutcome(client) {
    const generation = this._currentClientGeneration(client);
    if (!this._ownsClient(client, generation)) {
      return { attempted: false, models: [], status: 'aborted', attempts: 0 };
    }
    if (this._cachedModelsGeneration === generation && this.cachedModels?.length) {
      return { attempted: false, models: this.cachedModels, status: 'success', attempts: 0 };
    }
    const active = this._catalogFlight;
    if (active && active.client === client && active.generation === generation && active.epoch === this._catalogEpoch) {
      return active.promise;
    }
    if (active || this.cachedModels) this._invalidateCatalogCache();

    const flight = { client, generation, epoch: this._catalogEpoch, notify: null };
    flight.cancelled = new Promise((resolve) => { flight.cancel = resolve; });
    this._catalogFlight = flight;
    flight.promise = Promise.resolve().then(() => this._loadCatalog(flight)).finally(() => {
      if (this._catalogFlight === flight) this._catalogFlight = null;
    });
    return flight.promise;
  }

  async _loadCatalog(flight) {
    const { client, generation, epoch } = flight;
    const current = () => this._catalogEpoch === epoch && this._ownsClient(client, generation);
    let attempts = 0;
    const result = (status, models = []) => ({ attempted: attempts > 0, models, status, attempts });
    while (current()) {
      attempts += 1;
      let status;
      try {
        const listPromise = Promise.resolve(client.listModels({ includeHidden: true }));
        void listPromise.catch(() => {});
        const raw = await Promise.race([listPromise, flight.cancelled]);
        if (!current()) return result('aborted');
        if (!Array.isArray(raw) || !raw.every(isValidCatalogEntry)) return result('terminal_error');
        if (raw.length > 0) {
          this.cachedModels = raw;
          this._cachedModelsGeneration = generation;
          return result('success', raw);
        }
        status = 'empty';
      } catch (err) {
        if (!current()) return result('aborted');
        if (classifyQuotaOrAuthError(err).matched) {
          this._invalidateAuth();
          return result('terminal_error');
        }
        if (!isTransientCatalogError(err)) return result('terminal_error');
        status = 'transient_error';
      }

      if (attempts > this.modelListRetryDelaysMs.length) return result(status);
      const delay = this.modelListRetryDelaysMs[attempts - 1];
      if (delay > 0) await waitForSignal(flight, delay);
    }
    return result('aborted');
  }

  // A cancelled load must never turn into a preset-only dispatch on a detached client.
  async _prepareWork(authSync, shutdownEpoch) {
    const binding = this._ensureBoundClient(authSync, shutdownEpoch);
    if (!binding.ok) return binding;
    const { client } = binding;
    const isPreReadyStopped = () => (
      this._shuttingDown
      || this._shutdownEpoch !== shutdownEpoch
      || client !== this.client
      || client.closing
    );
    const isPostReadyStopped = () => isPreReadyStopped() || !client.isRunning();
    const stoppedResult = () => this._authBindingError(authSync, shutdownEpoch) || this._cancelledWork(shutdownEpoch);

    if (isPreReadyStopped()) return stoppedResult();
    try {
      await client.ensureReady();
    } catch (err) {
      if (isPreReadyStopped()) return stoppedResult();
      throw err;
    }
    if (isPostReadyStopped()) return stoppedResult();
    const failure = this._confirmReady(binding, authSync, shutdownEpoch);
    if (failure) return failure;

    const generation = this._currentClientGeneration(client);
    const loading = this._ensureModelsLoadedWithOutcome(client);
    // Starting a load may synchronously retire the previous generation's cache.
    const epoch = this._catalogEpoch;
    let outcome;
    try {
      outcome = await loading;
    } catch (err) {
      if (isPostReadyStopped()) return stoppedResult();
      throw err;
    }
    if (isPostReadyStopped()) return stoppedResult();
    return {
      ok: true,
      client,
      generation,
      epoch,
      status: outcome?.status ?? 'aborted',
      liveModels: Array.isArray(outcome?.models) ? outcome.models : [],
    };
  }

  _dispatchError(work, authSync, shutdownEpoch) {
    if (!work.ok) return work;
    const failure = this._authBindingError(authSync, shutdownEpoch);
    if (failure) return failure;
    if (work.status === 'aborted' || work.epoch !== this._catalogEpoch
        || !this._ownsClient(work.client, work.generation)) return this._cancelledWork(shutdownEpoch);
    return null;
  }

  _cancelledWork(shutdownEpoch = this._shutdownEpoch) {
    return this._shuttingDown || this._shutdownEpoch !== shutdownEpoch || !this.client?.isRunning()
      ? this._appServerNotRunning()
      : { ok: false, errorCode: 'AUTH_RELOAD_DEFERRED', error: 'Client or authentication changed during preparation. Retry the operation.' };
  }

  async _ensureModelsLoaded(client) {
    return (await this._ensureModelsLoadedWithOutcome(client)).models;
  }

  /**
   * Serialized background account-switch detection and hot reload of `AppServerClient`.
   * Never reads credential file contents; never kills active agents unless `forceReload === true`.
   */
  async _syncAuthState({ reloadAuth = false, forceReload = false } = {}) {
    const shutdownEpoch = this._shutdownEpoch;
    if (this._shuttingDown) {
      return this._appServerNotRunning();
    }
    const prev = this._authSyncQueue || Promise.resolve();
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    this._authSyncQueue = prev.then(() => gate, () => gate);
    await prev;
    try {
      if (this._shuttingDown || this._shutdownEpoch !== shutdownEpoch) {
        return this._appServerNotRunning();
      }
      return await this._syncAuthStateLocked({ reloadAuth, forceReload, shutdownEpoch });
    } catch (err) {
      if (err === APP_SERVER_STOPPED || this._shuttingDown || this._shutdownEpoch !== shutdownEpoch) {
        return this._appServerNotRunning();
      }
      throw err;
    } finally {
      release();
    }
  }

  _waitForPendingOperationsDrain(timeoutMs = this.forceReloadDrainTimeoutMs, shutdownEpoch = this._shutdownEpoch) {
    if (this._shuttingDown || this._shutdownEpoch !== shutdownEpoch) {
      return Promise.resolve(false);
    }
    if (this._pendingOperations.size === 0) {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (drained) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this._pendingDrainWaiters.delete(onRelease);
        resolve(drained);
      };
      const onRelease = (reason = null) => {
        if (reason === 'shutdown' || this._shuttingDown || this._shutdownEpoch !== shutdownEpoch) {
          finish(false);
        } else if (this._pendingOperations.size === 0) {
          finish(true);
        }
      };
      this._pendingDrainWaiters.add(onRelease);
      const timer = setTimeout(() => {
        finish(this._pendingOperations.size === 0 && !this._shuttingDown && this._shutdownEpoch === shutdownEpoch);
      }, timeoutMs);
      timer.unref?.();
    });
  }

  async _syncAuthStateLocked({ reloadAuth = false, forceReload = false, shutdownEpoch = this._shutdownEpoch } = {}) {
    const isStopped = () => this._shuttingDown || this._shutdownEpoch !== shutdownEpoch;
    const checkStopped = () => {
      if (isStopped()) throw APP_SERVER_STOPPED;
    };
    const guarded = async (promise) => {
      const value = await promise;
      checkStopped();
      return value;
    };
    if (isStopped()) return this._appServerNotRunning();
    const prevPublishedFp = this.lastAuthFingerprint;
    // F0 is the entry observation, not necessarily the binding after token refresh.
    const currentFingerprint = computeAuthFingerprint(this.env);
    let activeList = [...this.agents.values()].filter((a) => ACTIVE_AGENT_STATES.has(a.state));
    let activeAgents = activeList.length;
    const pendingOps = this._pendingOperations.size;
    const busyCount = activeAgents + pendingOps;

    const isFirstSync = this.lastAuthFingerprint === null;
    const authFingerprintChanged = !isFirstSync && currentFingerprint !== this.lastAuthFingerprint;
    if (isFirstSync) {
      this.lastAuthFingerprint = currentFingerprint;
      this.activeClientAuthFingerprint = currentFingerprint;
      if (isCredentialAuthFingerprint(currentFingerprint)) this._activeRefreshLineage.add(currentFingerprint);
    }

    const shouldReload = Boolean(
      authFingerprintChanged
      || reloadAuth
      || forceReload
      || this.pendingAuthReload
      || this.needsAuthReloadOnNextCall,
    );

    if (!shouldReload) {
      return {
        ...this._authFence(),
        ok: true,
        authReloaded: false,
        authFingerprintChanged: false,
        deferred: false,
        authFingerprint: this.activeClientAuthFingerprint || currentFingerprint,
        pendingAuthFingerprint: null,
        activeAgents: busyCount,
        authStatus: null,
        previousClientCloseError: null,
      };
    }

    if (busyCount > 0 && !forceReload) {
      this.pendingAuthReload = true;
      return {
        ...this._authFence(),
        ok: true,
        authReloaded: false,
        authFingerprintChanged,
        deferred: true,
        // Keep returning the fingerprint bound to the still-active old client (A03).
        authFingerprint: this.activeClientAuthFingerprint || this.lastAuthFingerprint || currentFingerprint,
        pendingAuthFingerprint: currentFingerprint,
        activeAgents: busyCount,
        authStatus: null,
        previousClientCloseError: null,
      };
    }

    // G04: bound-wait for in-flight _pendingOperations to drain before interrupting or closing oldClient.
    if (forceReload && this._pendingOperations.size > 0) {
      const drained = await this._waitForPendingOperationsDrain(this.forceReloadDrainTimeoutMs, shutdownEpoch);
      if (isStopped()) {
        this.pendingAuthReload = false;
        return this._appServerNotRunning();
      }
      if (!drained) {
        this.pendingAuthReload = true;
        return {
          ok: false,
          errorCode: 'AUTH_RELOAD_BUSY',
          error: `Cannot force auth reload while ${this._pendingOperations.size} operation(s) remain in flight after ${this.forceReloadDrainTimeoutMs}ms.`,
          authReloaded: false,
          authFingerprintChanged,
          deferred: true,
          authFingerprint: this.activeClientAuthFingerprint || this.lastAuthFingerprint || currentFingerprint,
          pendingAuthFingerprint: currentFingerprint,
          activeAgents: [...this.agents.values()].filter((a) => ACTIVE_AGENT_STATES.has(a.state)).length,
          pendingOperations: this._pendingOperations.size,
        };
      }
      activeList = [...this.agents.values()].filter((a) => ACTIVE_AGENT_STATES.has(a.state));
      activeAgents = activeList.length;
    }

    if (activeAgents > 0 && forceReload) {
      // G04 / A06-open: persist pre-interrupt checkpoints for all non-ephemeral active agents BEFORE answering waiting_input, calling interruptTurn, or closing oldClient.
      for (const agent of activeList) {
        if (!ACTIVE_AGENT_STATES.has(agent.state) || agent.ephemeral) continue;
        const saved = this._saveAgentCheckpoint(agent, {
          state: 'interrupted',
          errorCode: 'AUTH_RELOAD_INTERRUPTED',
        });
        if (!saved.ok) {
          this.pendingAuthReload = true;
          return {
            ok: false,
            errorCode: saved.errorCode || 'TASK_STORE_IO_ERROR',
            error: `Aborting forceReload because pre-interrupt checkpoint save failed for agent "${agent.agentId}": ${saved.error}`,
            agentId: agent.agentId,
            threadId: agent.threadId,
            authReloaded: false,
            authFingerprintChanged,
            deferred: true,
            authFingerprint: this.activeClientAuthFingerprint || this.lastAuthFingerprint || currentFingerprint,
            pendingAuthFingerprint: currentFingerprint,
            activeAgents,
          };
        }
      }
      for (const agent of activeList) {
        if (isStopped()) {
          this.pendingAuthReload = false;
          return this._appServerNotRunning();
        }
        if (!ACTIVE_AGENT_STATES.has(agent.state)) continue;
        if (agent.pendingUserInput && this.client?.isRunning()) {
          const emptyAnswers = formatUserInputAnswers(agent.pendingUserInput.questions, null, null);
          this.client.respondSuccess(agent.pendingUserInput.rpcId, emptyAnswers);
          agent.pendingUserInput = null;
        }
        if (agent.state === 'running' && agent.activeTurnId && this.client?.isRunning()) {
          try {
            await this.client.interruptTurn({ threadId: agent.threadId, turnId: agent.activeTurnId });
          } catch {
            // Best-effort gentle interrupt before forceReload restart; pre-interrupt checkpoint is already on disk.
          }
          if (isStopped()) {
            this.pendingAuthReload = false;
            return this._appServerNotRunning();
          }
        }
        if (!ACTIVE_AGENT_STATES.has(agent.state)) {
          continue;
        }
        agent.activeTurnId = null;
        agent.pendingUserInput = null;
        agent.state = 'interrupted';
        agent.lastError = 'Interrupted for auth reload';
        agent.lastErrorCode = 'AUTH_RELOAD_INTERRUPTED';
        this._saveAgentCheckpoint(agent, { state: 'interrupted' });
        this._recordEvent(agent, 'agent_interrupted_for_auth_reload', 'Interrupted turn and saved checkpoint for auth reload');
      }
    }

    const beforeCloseFp = computeAuthFingerprint(this.env); // F1, after drain and interrupts
    this._authReloadEpoch += 1;
    const oldClient = this.client;
    this.client = null;
    this._invalidateCatalogCache();
    this.pendingAuthReload = true;
    let previousClientCloseError = null;
    if (oldClient) {
      try {
        await oldClient.close();
      } catch (err) {
        previousClientCloseError = safeError(err);
      }
    }
    if (isStopped()) {
      this.pendingAuthReload = false;
      return this._appServerNotRunning();
    }

    let client = null;
    let tx;
    try {
      checkStopped();
      client = this._ensureClient();
      tx = {
        client, generation: null, phase: 'initializing', beforeFp: beforeCloseFp, afterFp: null,
        workEpoch: this._workEpoch, hardEpoch: this._hardInvalidationEpoch,
        candidateNotifCount: 0, settlementStart: null, settlementDeadline: null, aborted: false, notify: null,
      };
      this._reloadTransaction = tx;
      const init = await guarded(client.ensureReady());
      const generation = this._currentClientGeneration(client);
      if (!this._ownsClient(client, generation)) {
        if (isStopped()) throw APP_SERVER_STOPPED;
        throw new Error('App-server unavailable before auth refresh.');
      }
      const beforeFp = computeAuthFingerprint(this.env); // F2
      tx.generation = generation;
      tx.beforeFp = beforeFp;
      tx.phase = 'refreshing';
      const authStatus = await guarded(client.getAuthStatus({ refreshToken: true }));
      const afterFp = computeAuthFingerprint(this.env); // F3
      tx.afterFp = afterFp;
      if (!this._ownsClient(client, generation)) {
        if (isStopped()) throw APP_SERVER_STOPPED;
        throw new Error('App-server unavailable after auth refresh.');
      }

      // A same-chunk notification may have arrived before the refresh promise resumed.
      const beforeCred = isCredentialAuthFingerprint(beforeFp);
      const afterCred = isCredentialAuthFingerprint(afterFp);
      const rotated = beforeCred && afterCred && beforeFp !== afterFp;
      if (!rotated && tx.candidateNotifCount > 0 && !tx.aborted) {
        this._authNotificationEpoch += 1;
        this._invalidateAuth();
      }
      const catalogPromise = this._ensureModelsLoadedWithOutcome(client);
      const settlement = this._settleRefresh(tx, rotated);
      const catalogOutcome = await guarded(catalogPromise);
      const afterCatalogFp = computeAuthFingerprint(this.env); // F4
      if (afterCatalogFp !== afterFp) this._invalidateAuth();
      await guarded(settlement);
      const settledFp = computeAuthFingerprint(this.env); // F5
      if (afterCatalogFp === afterFp && settledFp !== afterFp) this._invalidateAuth();
      if (!this._ownsClient(client, generation)) {
        if (isStopped()) throw APP_SERVER_STOPPED;
        throw new Error('App-server unavailable during auth settlement.');
      }

      // Only a clean F2 -> F3 refresh can publish or extend credential lineage.
      const cleanRefresh = !tx.aborted
        && this._hardInvalidationEpoch === tx.hardEpoch
        && afterCatalogFp === afterFp
        && settledFp === afterFp;
      const continuous = !isFirstSync
        && !this._authBindingDisputed
        && currentFingerprint === prevPublishedFp
        && beforeCloseFp === currentFingerprint
        && beforeFp === currentFingerprint
        && beforeCred
        && afterCred;

      if (!cleanRefresh) {
        this._activeRefreshLineage = new Set();
        this._authBindingDisputed = beforeFp === afterFp;
        this.needsAuthReloadOnNextCall = true;
        this._invalidateCatalogCache();
      } else {
        this._authBindingDisputed = false;
        if (!continuous) {
          this._activeRefreshLineage = new Set();
        }
        if (beforeCred) {
          this._activeRefreshLineage.delete(beforeFp);
          this._activeRefreshLineage.add(beforeFp);
        }
        if (afterCred) {
          this._activeRefreshLineage.delete(afterFp);
          this._activeRefreshLineage.add(afterFp);
        }
        while (this._activeRefreshLineage.size > MAX_AUTH_REFRESH_LINEAGE) {
          let evicted = false;
          for (const candidate of this._activeRefreshLineage) {
            if (candidate !== afterFp) {
              this._activeRefreshLineage.delete(candidate);
              evicted = true;
              break;
            }
          }
          if (!evicted) break;
        }
        this.needsAuthReloadOnNextCall = false;
      }

      this.lastAuthFingerprint = afterFp;
      this.activeClientAuthFingerprint = afterFp;
      this._boundClientGeneration = generation;
      this.pendingAuthReload = false;

      const safeCatalogOutcome = catalogOutcome && typeof catalogOutcome === 'object'
        ? catalogOutcome
        : { attempted: false, models: [], status: 'aborted', attempts: 0 };
      const publishedCatalogOutcome = cleanRefresh
        ? { ...safeCatalogOutcome, settledFp }
        : { ...safeCatalogOutcome, status: 'aborted', models: [], settledFp };

      return {
        ...this._authFence(),
        ok: true,
        authReloaded: true,
        cleanRefresh: Boolean(cleanRefresh),
        authFingerprintChanged,
        deferred: false,
        authFingerprint: afterFp,
        pendingAuthFingerprint: null,
        activeAgents: [...this.agents.values()].filter((a) => ACTIVE_AGENT_STATES.has(a.state)).length,
        init,
        authStatus,
        catalogOutcome: publishedCatalogOutcome,
        previousClientCloseError,
      };
    } catch (err) {
      if (err === APP_SERVER_STOPPED || isStopped()) {
        this.pendingAuthReload = false;
        this._invalidateCatalogCache();
        if (client && this.client === client) {
          this.client = null;
          try {
            await client.close();
          } catch {
            // Shutdown is already in progress.
          }
        }
        return this._appServerNotRunning();
      }
      this._invalidateAuth();
      if (client && this.client === client) {
        this.client = null;
        try {
          await client.close();
        } catch {
          // Preserve the original initialization or refresh error.
        }
      }
      throw err;
    } finally {
      tx?.notify?.();
      if (this._reloadTransaction === tx) {
        this._reloadTransaction = null;
      }
    }
  }

  async _settleRefresh(tx, rotated) {
    if (rotated && isCredentialAuthFingerprint(tx.beforeFp) && isCredentialAuthFingerprint(tx.afterFp)
        && !tx.aborted && tx.candidateNotifCount === 0
        && tx.workEpoch === this._workEpoch && tx.hardEpoch === this._hardInvalidationEpoch
        && this.refreshSettlementWindowMs > 0) {
      const startNow = this._readNowMs();
      if (startNow === null) {
        this._invalidateAuth();
        tx.phase = 'settled';
        return;
      }
      tx.phase = 'settling';
      tx.settlementStart = startNow;
      tx.settlementDeadline = startNow + this.refreshSettlementWindowMs;
      await waitForSignal(tx, this.refreshSettlementWindowMs);
    }
    tx.phase = 'settled';
  }

  _recordEvent(agent, type, summary, data = null, turnId = agent.activeTurnId || agent.lastTurnId || null) {
    const seq = ++this.globalSeq;
    const entry = {
      seq,
      agentId: agent.agentId,
      turnId,
      type,
      ts: nowIso(),
      summary: typeof summary === 'string' ? redactSensitiveText(summary) : summary,
      ...(data != null ? { data } : {}),
    };
    agent.events.push(entry);
    if (agent.events.length > this.maxEventsPerAgent) {
      agent.events.shift();
    }
    agent.updatedAt = entry.ts;
    this.emit('agent-event', entry);
    return entry;
  }

  _handleClientExit({ reason }, exitingClient = null) {
    if (exitingClient && (exitingClient.closing || this.client !== exitingClient)) {
      return;
    }
    if (this._reloadTransaction) this._invalidateAuth();
    else this._invalidateCatalogCache();
    for (const agent of this.agents.values()) {
      if (ACTIVE_AGENT_STATES.has(agent.state)) {
        agent.state = 'failed';
        agent.lastError = redactSensitiveText(reason);
        agent.lastErrorCode = agent.lastErrorCode || 'APP_SERVER_EXITED';
        agent.pendingUserInput = null;
        this._saveAgentCheckpoint(agent, { state: 'failed' });
        this._recordEvent(agent, 'agent_failed', reason);
      }
    }
  }

  _handleNotification(msg, sourceClient = null) {
    const client = sourceClient ?? this.client;
    if (this._shuttingDown || !client || client !== this.client) return;
    const accountUpdated = msg?.method === 'account/updated';
    if (accountUpdated || (typeof msg?.method === 'string' && msg.method.startsWith('auth/'))) {
      const tx = this._reloadTransaction;
      const generation = this._currentClientGeneration(client);
      if (accountUpdated && msg?.params?.reason === 'workspaceRoutingReady'
          && client.getGeneration() > 0 && this._ownsClient(client, generation)
          && this._workspaceRoutingReadyGeneration !== generation && !this._authBindingDisputed) {
        const currentFp = computeAuthFingerprint(this.env);
        let accepted = false;
        if (tx && tx.client === client) {
          const fpSafe = tx.phase === 'initializing'
            ? currentFp === tx.beforeFp
            : ((tx.phase === 'refreshing' || tx.phase === 'settling')
              && (tx.afterFp === null || currentFp === tx.afterFp));
          accepted = !tx.aborted && this._hardInvalidationEpoch === tx.hardEpoch && fpSafe;
        } else if (!tx) {
          accepted = this.activeClientAuthFingerprint !== null && currentFp === this.activeClientAuthFingerprint;
        }
        if (accepted) {
          this._workspaceRoutingReadyGeneration = generation;
          if (!this._catalogFlight && !tx) {
            this.cachedModels = null;
            this._cachedModelsGeneration = null;
          }
          return;
        }
      }
      const now = this._readNowMs();
      const settlingWindowValid = tx?.phase === 'settling'
        && isCredentialAuthFingerprint(tx.afterFp)
        && tx.beforeFp !== tx.afterFp
        && now !== null
        && Number.isFinite(tx.settlementStart)
        && Number.isFinite(tx.settlementDeadline)
        && now >= tx.settlementStart
        && now < tx.settlementDeadline;
      const refreshingValid = tx?.phase === 'refreshing' && now !== null;
      if (accountUpdated && tx && tx.client === client && !tx.aborted
          && tx.workEpoch === this._workEpoch && tx.hardEpoch === this._hardInvalidationEpoch
          && isCredentialAuthFingerprint(tx.beforeFp) && tx.candidateNotifCount === 0
          && this._ownsClient(client, tx.generation)
          && (refreshingValid || settlingWindowValid)) {
        tx.candidateNotifCount = 1;
        tx.notify?.();
        return;
      }
      this._authNotificationEpoch += 1;
      this._invalidateAuth();
      return;
    }

    const params = msg?.params || {};
    const threadId = params.threadId;
    if (!threadId) {
      if (msg?.method === 'error' && !params.willRetry && classifyQuotaOrAuthError(params).matched) {
        this._invalidateAuth();
      }
      return;
    }
    const agentId = this.threadToAgent.get(threadId);
    if (!agentId) return;
    const agent = this.agents.get(agentId);
    if (!agent) return;

    switch (msg.method) {
      case 'turn/started': {
        const turnId = params.turn?.id || null;
        agent.activeTurnId = turnId;
        agent.lastTurnId = turnId;
        agent.state = 'running';
        agent.lastError = null;
        agent.lastErrorCode = null;
        agent.quotaExhausted = false;
        agent.quotaResetsAt = null;
        agent.retryAfterSec = null;
        if (turnId && !agent.turns.has(turnId)) {
          retainTurn(agent, turnId, {
            turnId,
            status: 'inProgress',
            text: '',
            deltaBuffer: '',
            plan: '',
            commands: [],
            fileChanges: [],
            error: null,
            errorCode: null,
            quotaExhausted: false,
            startedAt: nowIso(),
            completedAt: null,
          });
        }
        this._recordEvent(agent, 'turn_started', `Turn ${turnId} started`);
        break;
      }
      case 'item/agentMessage/delta': {
        const turnId = params.turnId || agent.activeTurnId;
        const turn = turnId ? agent.turns.get(turnId) : null;
        if (turn && typeof params.delta === 'string') {
          turn.deltaBuffer += params.delta;
        }
        break;
      }
      case 'item/completed': {
        const turnId = params.turnId || agent.activeTurnId;
        const turn = turnId ? agent.turns.get(turnId) : null;
        const item = params.item;
        if (!item) break;

        if (item.type === 'agentMessage' && typeof item.text === 'string') {
          if (turn) {
            turn.text = turn.text ? `${turn.text}\n\n${item.text}` : item.text;
          }
          const preview = redactSensitiveText(item.text);
          agent.lastMessagePreview = preview.slice(-500);
          agent.lastSummary = redactSensitiveText(turn?.text || item.text).slice(-4000);
          this._recordEvent(agent, 'agent_message', preview.slice(0, 240));
        } else if (item.type === 'plan' && typeof item.text === 'string') {
          const plan = redactSensitiveText(item.text);
          if (turn) turn.plan = plan;
          agent.lastPlan = plan.slice(0, 2000);
          this._recordEvent(agent, 'plan_updated', plan.slice(0, 240));
        } else if (item.type === 'commandExecution') {
          const cmdRecord = {
            command: redactSensitiveText(item.command),
            cwd: item.cwd,
            status: item.status,
            exitCode: item.exitCode ?? null,
            durationMs: item.durationMs ?? null,
            outputTail: typeof item.aggregatedOutput === 'string' ? redactSensitiveText(item.aggregatedOutput).slice(-600) : '',
          };
          if (turn) appendBounded(turn.commands, [cmdRecord], MAX_COMMANDS_PER_TURN);
          this._recordEvent(agent, 'command_executed', `${cmdRecord.command} (exit=${item.exitCode ?? '?'})`, cmdRecord);
        } else if (item.type === 'fileChange') {
          const changes = Array.isArray(item.changes) ? item.changes.slice(-MAX_FILE_CHANGES_PER_TURN).map((c) => ({
            path: c.path,
            kind: c.kind,
          })) : [];
          if (turn) appendBounded(turn.fileChanges, changes, MAX_FILE_CHANGES_PER_TURN);
          agent.cumulativeFileChanges = mergeFileChanges(agent.cumulativeFileChanges, changes);
          this._recordEvent(agent, 'file_changed', `${changes.length} file change(s) (${item.status})`, { changes, status: item.status });
        }
        break;
      }
      case 'thread/tokenUsage/updated': {
        agent.tokenUsage = params.tokenUsage || agent.tokenUsage;
        break;
      }
      case 'error': {
        const rawError = params.error || 'Codex turn error';
        const errMessage = safeError(rawError);
        if (!params.willRetry) {
          this._applyErrorClassification(agent, rawError, null, params);
          agent.lastError = errMessage;
          const turnId = params.turnId || agent.activeTurnId || agent.lastTurnId;
          const turn = turnId ? agent.turns.get(turnId) : null;
          if (turn) {
            turn.error = errMessage;
            turn.errorCode = agent.lastErrorCode || null;
            turn.quotaExhausted = Boolean(agent.quotaExhausted);
            turn.quotaResetsAt = agent.quotaResetsAt;
            turn.retryAfterSec = agent.retryAfterSec;
          }
          this._saveAgentCheckpoint(agent, { state: 'failed' });
        }
        this._recordEvent(agent, 'error', errMessage, {
          willRetry: Boolean(params.willRetry),
          errorCode: agent.lastErrorCode || null,
          quotaExhausted: Boolean(agent.quotaExhausted),
        });
        break;
      }
      case 'turn/completed': {
        const turnData = params.turn || {};
        const turnId = turnData.id || agent.activeTurnId;
        const turn = turnId ? agent.turns.get(turnId) : null;
        if (turn) {
          turn.status = turnData.status || 'completed';
          turn.completedAt = nowIso();
          if (!turn.text && turn.deltaBuffer) {
            turn.text = turn.deltaBuffer;
          }
          if (turnData.error?.message) {
            turn.error = redactSensitiveText(turnData.error.message);
          }
        }
        agent.activeTurnId = null;
        agent.pendingUserInput = null;
        if (turnData.status === 'interrupted') {
          agent.state = 'interrupted';
          this._saveAgentCheckpoint(agent, { state: 'interrupted' });
        } else if (turnData.status === 'failed') {
          agent.state = 'failed';
          const failure = turnData.error || agent.lastError || 'Turn failed';
          this._applyErrorClassification(agent, failure, 'TURN_FAILED', turnData);
          agent.lastError = safeError(failure);
          if (turn) {
            turn.error = agent.lastError;
            turn.errorCode = agent.lastErrorCode || 'TURN_FAILED';
            turn.quotaExhausted = Boolean(agent.quotaExhausted);
            turn.quotaResetsAt = agent.quotaResetsAt;
            turn.retryAfterSec = agent.retryAfterSec;
          }
          this._saveAgentCheckpoint(agent, { state: 'failed' });
        } else {
          agent.state = 'completed';
          agent.completedTurnCount = (agent.completedTurnCount || 0) + 1;
          const finalTurnText = turn?.text || turn?.deltaBuffer || '';
          if (finalTurnText) {
            agent.lastSummary = redactSensitiveText(finalTurnText).slice(-4000);
          }
          if (turn) {
            turn.error = null;
            turn.errorCode = null;
            turn.quotaExhausted = false;
            turn.quotaResetsAt = null;
            turn.retryAfterSec = null;
          }
          agent.currentTurnPrompt = null;
          agent.interruptedPrompt = null;
          agent.interruptedPromptTruncated = false;
          agent.lastError = null;
          agent.lastErrorCode = null;
          agent.quotaExhausted = false;
          agent.quotaResetsAt = null;
          agent.retryAfterSec = null;
          this._saveAgentCheckpoint(agent, { state: 'completed' });
        }
        this._recordEvent(agent, 'turn_completed', `Turn ${turnId} ${agent.state}`, {
          status: agent.state,
          durationMs: turnData.durationMs ?? null,
          errorCode: agent.lastErrorCode || null,
          quotaExhausted: Boolean(agent.quotaExhausted),
          quotaResetsAt: agent.quotaResetsAt || null,
        });
        break;
      }
      default:
        break;
    }
  }

  async _handleServerRequest(req, sourceClient = null) {
    if (sourceClient && sourceClient !== this.client) {
      return false;
    }
    const params = req.params || {};
    const threadId = params.threadId;
    const agentId = threadId ? this.threadToAgent.get(threadId) : null;
    const agent = agentId ? this.agents.get(agentId) : null;

    if (req.method === 'item/tool/requestUserInput' && agent) {
      const questions = Array.isArray(params.questions) ? params.questions : [];
      agent.pendingUserInput = {
        rpcId: req.id,
        turnId: params.turnId || agent.activeTurnId,
        itemId: params.itemId || null,
        questions,
      };
      agent.state = 'waiting_input';
      this._recordEvent(agent, 'user_input_requested', `Waiting on ${questions.length} question(s)`, { questions: maskQuestionText(questions) });
      return true;
    }

    if (
      req.method === 'item/commandExecution/requestApproval'
      || req.method === 'item/fileChange/requestApproval'
      || req.method === 'execCommandApproval'
      || req.method === 'applyPatchApproval'
    ) {
      if (agent) {
        this._recordEvent(agent, 'approval_auto_declined', `Auto-declined ${req.method} under approvalPolicy=never`);
      }
      return { result: { decision: 'decline' } };
    }

    if (req.method === 'item/permissions/requestApproval') {
      if (agent) {
        this._recordEvent(agent, 'permissions_auto_declined', `Auto-declined ${req.method}`);
      }
      return { result: { permissions: {} } };
    }

    if (req.method === 'mcpServer/elicitation/request') {
      if (agent) {
        this._recordEvent(agent, 'elicitation_canceled', 'Canceled nested MCP elicitation request');
      }
      return { result: { action: 'cancel' } };
    }

    return false;
  }

  _checkWorkspaceBusy(targetCwd, targetMode, excludeAgentId = null, excludeOpId = null) {
    if (targetMode === 'ro') return null;
    for (const other of this.agents.values()) {
      if (excludeAgentId && other.agentId === excludeAgentId) continue;
      if (!ACTIVE_AGENT_STATES.has(other.state)) continue;
      if (other.mode !== 'ro' && pathsOverlap(other.cwd, targetCwd)) {
        return {
          ok: false,
          errorCode: 'WORKSPACE_BUSY',
          error: `Workspace "${targetCwd}" overlaps active writable GPT agent "${other.agentId}" (${other.role}) on "${other.cwd}". Use a separate git worktree / swarm share workspace or mode="ro".`,
          conflictingAgentId: other.agentId,
        };
      }
    }
    for (const op of this._pendingOperations.values()) {
      if (excludeOpId && op.opId === excludeOpId) continue;
      if (excludeAgentId && op.agentId && op.agentId === excludeAgentId) continue;
      if (op.mode && op.mode !== 'ro' && op.cwd && pathsOverlap(op.cwd, targetCwd)) {
        return {
          ok: false,
          errorCode: 'WORKSPACE_BUSY',
          error: `Workspace "${targetCwd}" overlaps in-flight writable GPT operation "${op.opId}" on "${op.cwd}". Use a separate git worktree / swarm share workspace or mode="ro".`,
          conflictingAgentId: op.agentId || op.opId,
        };
      }
    }
    return null;
  }

  _reserveOperation({ cwd = null, mode = null, excludeAgentId = null, agentId = null, threadId = null, taskKey = null, requestId = null } = {}) {
    for (const existing of this._pendingOperations.values()) {
      if (agentId && existing.agentId === agentId) {
        return {
          ok: false,
          error: {
            ok: false,
            errorCode: 'AGENT_BUSY',
            error: `Agent "${agentId}" already has an operation in flight.`,
          },
        };
      }
      if (threadId && existing.threadId === threadId) {
        return {
          ok: false,
          error: {
            ok: false,
            errorCode: 'THREAD_BUSY',
            error: `Thread "${threadId}" already has an operation in flight.`,
            threadId,
          },
        };
      }
      if (taskKey && existing.taskKey === taskKey) {
        return {
          ok: false,
          error: {
            ok: false,
            errorCode: 'TASK_BUSY',
            error: `taskKey "${taskKey}" already has an operation in flight.`,
            taskKey,
          },
        };
      }
    }
    if (cwd && mode && mode !== 'ro') {
      const busyErr = this._checkWorkspaceBusy(cwd, mode, excludeAgentId);
      if (busyErr) {
        return { ok: false, error: busyErr };
      }
    }
    const opId = `op_${++this._nextPendingOpSeq}`;
    const entry = { opId, cwd, mode, excludeAgentId, agentId, threadId, taskKey, requestId };
    this._pendingOperations.set(opId, entry);
    return {
      ok: true,
      opId,
      update: (patch = {}) => {
        const nextCwd = patch.cwd !== undefined ? patch.cwd : entry.cwd;
        const nextMode = patch.mode !== undefined ? patch.mode : entry.mode;
        if (nextCwd && nextMode && nextMode !== 'ro') {
          const err = this._checkWorkspaceBusy(nextCwd, nextMode, entry.excludeAgentId, opId);
          if (err) return err;
        }
        Object.assign(entry, patch);
        return null;
      },
      release: () => {
        this._pendingOperations.delete(opId);
        if (this._pendingOperations.size === 0 && this._pendingDrainWaiters.size > 0) {
          for (const notify of [...this._pendingDrainWaiters]) {
            notify();
          }
        }
      },
    };
  }

  _buildDeduplicatedResponse(existing, { includeForkSource = false } = {}) {
    return {
      ok: true,
      deduplicated: true,
      resumed: Boolean(existing.resumed),
      forked: Boolean(existing.forked),
      rolledOver: Boolean(existing.rolledOver),
      agentId: existing.agentId,
      threadId: existing.threadId,
      parentThreadId: existing.parentThreadId || null,
      previousThreadId: existing.previousThreadId || null,
      ...(includeForkSource ? { sourceTaskKey: existing.forkedFromTaskKey || null } : {}),
      taskKey: existing.taskKey || null,
      turnId: existing.activeTurnId || existing.lastTurnId,
      state: existing.state,
      cwd: existing.cwd,
      mode: existing.mode,
      model: existing.model,
      reasoningEffort: existing.reasoningEffort,
      ephemeral: existing.ephemeral,
      cursor: this.globalSeq,
    };
  }

  _cleanupOrphanAgent(agent) {
    if (!agent) return;
    agent.state = 'closed';
    agent.activeTurnId = null;
    agent.pendingUserInput = null;
    this.agents.delete(agent.agentId);
    if (agent.threadId && this.threadToAgent.get(agent.threadId) === agent.agentId) {
      this.threadToAgent.delete(agent.threadId);
    }
    if (agent.requestId && this.requestIdIndex.get(agent.requestId) === agent.agentId) {
      this.requestIdIndex.delete(agent.requestId);
    }
  }

  _pruneClosedAgents() {
    const closed = [...this.agents.values()]
      .filter((a) => a.state === 'closed')
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    while (closed.length > this.maxRetainedClosed) {
      const oldest = closed.shift();
      this.agents.delete(oldest.agentId);
      if (oldest.threadId && this.threadToAgent.get(oldest.threadId) === oldest.agentId) {
        this.threadToAgent.delete(oldest.threadId);
      }
    }
  }

  _normalizeScopeCwd(rawCwd) {
    if (rawCwd === undefined) {
      return { ok: true, cwd: null };
    }
    if (typeof rawCwd !== 'string' || !rawCwd.trim()) {
      return { ok: false, errorCode: 'INVALID_PARAM', error: 'cwd must be a non-empty string when provided.' };
    }
    const expanded = path.resolve(resolveUserPath(rawCwd.trim()));
    let canonical = expanded;
    try {
      canonical = fs.realpathSync(expanded);
    } catch {
      // Non-existent path falls back to resolved path without throwing.
    }
    return { ok: true, cwd: canonical };
  }

  _getProjectedCheckpoints({ onlyRecoverable = false, scopeCwd = null } = {}) {
    const currentBinding = this._authBinding();
    const checkpoints = this.taskStore.listCheckpoints();
    const defaultCwd = (() => {
      try {
        return fs.realpathSync(process.cwd());
      } catch {
        return path.resolve(process.cwd());
      }
    })();

    return checkpoints
      .filter((cp) => (!onlyRecoverable || isRecoverableCheckpointRecord(cp)))
      .filter((cp) => {
        if (!scopeCwd) return true;
        // B3: explicit cwd filter strictly excludes checkpoints with missing/null cwd.
        if (typeof cp.cwd !== 'string' || !cp.cwd.trim()) return false;
        let cpCwd = path.resolve(resolveUserPath(cp.cwd.trim()));
        try {
          cpCwd = fs.realpathSync(cpCwd);
        } catch {
          // Keep resolved path when directory no longer exists on disk.
        }
        return pathsOverlap(cpCwd, scopeCwd);
      })
      .map((cp) => projectCheckpointMetadata(cp, { currentBinding, scopeCwd: scopeCwd || defaultCwd }));
  }

  /**
   * Non-inference readiness check (`initialize` + `getAuthStatus` + `model/list`) with
   * background account-switch hot reload and metadata-only recoverable checkpoint inspection.
   */
  async doctor({ includeHidden = false, reloadAuth = false, forceReload = false, cwd = undefined } = {}) {
    if (typeof reloadAuth !== 'boolean') {
      return { ok: false, errorCode: 'INVALID_PARAM', error: 'reloadAuth must be a boolean.' };
    }
    if (typeof forceReload !== 'boolean') {
      return { ok: false, errorCode: 'INVALID_PARAM', error: 'forceReload must be a boolean.' };
    }
    const scopeCwdCheck = this._normalizeScopeCwd(cwd);
    if (!scopeCwdCheck.ok) {
      return scopeCwdCheck;
    }

    const shutdownEpoch = this._shutdownEpoch;
    let client = null;
    const isStoppedBeforeReady = () => (
      this._shuttingDown
      || this._shutdownEpoch !== shutdownEpoch
      || (client !== null && (this.client !== client || client.closing))
    );
    const isStoppedAfterReady = () => isStoppedBeforeReady() || (client !== null && !client.isRunning());

    let authSync;
    try {
      authSync = await this._syncAuthState({ reloadAuth, forceReload });
    } catch (err) {
      if (isStoppedBeforeReady()) return this._appServerNotRunning();
      throw err;
    }
    if (isStoppedBeforeReady()) return this._appServerNotRunning();
    if (authSync && authSync.ok === false) {
      return {
        ok: false,
        errorCode: authSync.errorCode,
        error: authSync.error,
        ...(authSync.agentId ? { agentId: authSync.agentId } : {}),
        ...(authSync.threadId ? { threadId: authSync.threadId } : {}),
        authReloaded: false,
        authReloadDeferred: Boolean(authSync.deferred),
      };
    }
    const invocation = resolveAppServerInvocation(this.env);
    let init;
    let auth;
    let rawModels;
    const deferredError = () => authSync.deferred && this._authBindingError(authSync, shutdownEpoch);
    try {
      if (isStoppedBeforeReady()) return this._appServerNotRunning();
      const binding = this._ensureBoundClient(authSync, shutdownEpoch);
      if (!binding.ok) return binding;
      client = binding.client;
      if (isStoppedBeforeReady()) return this._appServerNotRunning();
      init = authSync.authReloaded ? authSync.init : await client.ensureReady();
      let failure = this._confirmReady(binding, authSync, shutdownEpoch);
      if (failure) return failure;
      const generation = this._currentClientGeneration(client);
      // A03: only the serialized refresh transaction may request a token refresh.
      auth = authSync.authReloaded && authSync.authStatus
        ? authSync.authStatus
        : await client.getAuthStatus({ refreshToken: false });
      failure = deferredError();
      if (failure) return failure;
      if (isStoppedAfterReady()) return this._appServerNotRunning();
      rawModels = authSync.authReloaded && authSync.catalogOutcome
        ? (authSync.catalogOutcome.status === 'success'
          && authSync.catalogOutcome.settledFp === authSync.authFingerprint
          && Array.isArray(authSync.catalogOutcome.models)
          ? authSync.catalogOutcome.models
          : [])
        : await this._ensureModelsLoaded(client);
      failure = deferredError();
      if (failure) return failure;
      if (isStoppedAfterReady()) return this._appServerNotRunning();
      if (!this._ownsClient(client, generation)) return this._cancelledWork(shutdownEpoch);
    } catch (err) {
      const failure = deferredError();
      if (failure) return failure;
      if (isStoppedBeforeReady()) return this._appServerNotRunning();
      throw err;
    }

    const filteredModels = filterModels(rawModels, {
      includeHidden,
      includeRetired: this.env.GPT_BRIDGE_ALLOW_RETIRED === '1',
      env: this.env,
    });

    const profiles = getProfiles(this.env);
    const resolvedProfiles = {};
    for (const [name] of Object.entries(profiles)) {
      resolvedProfiles[name] = selectModelAndEffort({
        profile: name,
        liveModels: rawModels,
        env: this.env,
      });
    }

    let savedTaskCount = 0;
    let savedCheckpointCount = 0;
    let recoverableCheckpoints = [];
    try {
      savedTaskCount = this.taskStore.list().length;
      savedCheckpointCount = this.taskStore.listCheckpoints().length;
      recoverableCheckpoints = this._getProjectedCheckpoints({ onlyRecoverable: true, scopeCwd: scopeCwdCheck.cwd });
    } catch (err) {
      const tsErr = classifyTaskStoreError(err);
      if (tsErr) {
        return { ok: false, ...tsErr };
      }
      throw err;
    }

    return {
      ok: true,
      modelCalls: 0,
      binary: {
        discovered: invocation.discovered,
        resolvedPath: invocation.resolvedPath,
        kind: invocation.kind,
        command: invocation.command,
      },
      appServer: {
        userAgent: init?.userAgent || null,
        platformOs: init?.platformOs || null,
        platformFamily: init?.platformFamily || null,
      },
      auth: {
        authMethod: auth?.authMethod ?? null,
        requiresOpenaiAuth: auth?.requiresOpenaiAuth ?? null,
        hasTokenField: Object.prototype.hasOwnProperty.call(auth || {}, 'authToken') && auth.authToken !== null,
        authFingerprint: authSync.authFingerprint,
        pendingAuthFingerprint: authSync.pendingAuthFingerprint || null,
        authReloaded: Boolean(authSync.authReloaded),
        authFingerprintChanged: Boolean(authSync.authFingerprintChanged),
        authReloadDeferred: Boolean(authSync.deferred),
        deferred: Boolean(authSync.deferred),
        pendingAuthReload: Boolean(this.pendingAuthReload),
        ...(authSync.previousClientCloseError ? { previousClientCloseError: authSync.previousClientCloseError } : {}),
      },
      models: filteredModels.map((m) => ({
        id: m.id,
        model: m.model,
        displayName: m.displayName,
        isDefault: Boolean(m.isDefault),
        hidden: Boolean(m.hidden),
        defaultReasoningEffort: m.defaultReasoningEffort,
        supportedReasoningEfforts: (m.supportedReasoningEfforts || []).map((e) => e.reasoningEffort || e),
      })),
      profilePresets: Object.fromEntries(
        Object.entries(resolvedProfiles).map(([k, v]) => [k, v.ok ? { model: v.model, effort: v.reasoningEffort, sandbox: v.sandbox } : { error: v.error }]),
      ),
      taskStore: {
        path: this.taskStore.storePath,
        savedTaskCount,
        savedCheckpointCount,
      },
      recoverableCheckpoints,
      capabilities: {
        dynamicReasoningEfforts: true,
        persistentThreads: true,
        threadResume: true,
        threadFork: true,
        taskKeyStore: true,
        authHotReload: true,
        checkpointContinuation: true,
        accountRollover: true,
      },
      activeAgents: [...this.agents.values()].filter((a) => ACTIVE_AGENT_STATES.has(a.state)).length,
    };
  }

  /**
   * Spawn a persistent GPT subagent bound to a workspace `cwd` (or resume a persisted `threadId` / `taskKey`)
   * and start its turn.
   */
  async spawnAgent(params = {}) {
    const { _authSync: _ignored, ...safeParams } = (params && typeof params === 'object') ? params : {};
    return this._spawnAgentEntry(safeParams, null, this._shutdownEpoch);
  }

  async _spawnAgentEntry(params = {}, internalAuthSync = null, shutdownEpoch = this._shutdownEpoch) {
    const rawRequestId = params?.requestId;
    const requestId = typeof rawRequestId === 'string' && rawRequestId.trim() ? rawRequestId.trim() : null;
    if (requestId && this._inFlightRequestPromises.has(requestId)) {
      const firstResult = await this._inFlightRequestPromises.get(requestId);
      if (firstResult?.ok && this.requestIdIndex.has(requestId)) {
        const existing = this.agents.get(this.requestIdIndex.get(requestId));
        if (existing) {
          return this._buildDeduplicatedResponse(existing);
        }
      }
      return firstResult?.ok ? { ...firstResult, deduplicated: true, cursor: this.globalSeq } : firstResult;
    }
    if (requestId && this.requestIdIndex.has(requestId)) {
      const existing = this.agents.get(this.requestIdIndex.get(requestId));
      if (existing) {
        return this._buildDeduplicatedResponse(existing);
      }
      this.requestIdIndex.delete(requestId);
    }

    const workPromise = this._spawnAgentInternal(params, internalAuthSync, shutdownEpoch)
      .then((res) => {
        if (requestId && res?.ok === true && res?.agentId) {
          this.requestIdIndex.set(requestId, res.agentId);
        }
        return res;
      })
      .catch((err) => {
        const tsErr = classifyTaskStoreError(err);
        if (tsErr) return { ok: false, ...tsErr };
        throw err;
      });
    if (requestId) {
      this._inFlightRequestPromises.set(requestId, workPromise);
      try {
        return await workPromise;
      } finally {
        this._inFlightRequestPromises.delete(requestId);
      }
    }
    return workPromise;
  }

  async _spawnAgentInternal(params = {}, internalAuthSync = null, shutdownEpoch = this._shutdownEpoch) {
    const {
      requestId,
      role = 'gpt-worker',
      prompt,
      cwd,
      profile,
      model,
      mode,
      reasoningEffort,
      ephemeral = false,
      threadId,
      resumeThreadId,
      taskKey,
      resetTask = false,
      files = [],
      images = [],
      developerInstructions,
      outputSchema,
      reloadAuth = false,
      resumeCheckpoint = true,
      allowAccountRollover = true,
    } = params;

    if (params.ephemeral !== undefined && typeof params.ephemeral !== 'boolean') {
      return { ok: false, errorCode: 'INVALID_EPHEMERAL', error: 'ephemeral must be a boolean.' };
    }
    if (params.resetTask !== undefined && typeof params.resetTask !== 'boolean') {
      return { ok: false, errorCode: 'INVALID_PARAM', error: 'resetTask must be a boolean.' };
    }
    if (params.reloadAuth !== undefined && typeof params.reloadAuth !== 'boolean') {
      return { ok: false, errorCode: 'INVALID_PARAM', error: 'reloadAuth must be a boolean.' };
    }
    if (params.resumeCheckpoint !== undefined && typeof params.resumeCheckpoint !== 'boolean') {
      return { ok: false, errorCode: 'INVALID_PARAM', error: 'resumeCheckpoint must be a boolean.' };
    }
    if (params.allowAccountRollover !== undefined && typeof params.allowAccountRollover !== 'boolean') {
      return { ok: false, errorCode: 'INVALID_PARAM', error: 'allowAccountRollover must be a boolean.' };
    }

    const authSync = internalAuthSync || await this._syncAuthState({ reloadAuth });
    if (this._shuttingDown || this._shutdownEpoch !== shutdownEpoch) {
      return this._appServerNotRunning();
    }
    if (authSync && authSync.ok === false) {
      return {
        ok: false,
        errorCode: authSync.errorCode,
        error: authSync.error,
        ...(authSync.agentId ? { agentId: authSync.agentId } : {}),
        ...(authSync.threadId ? { threadId: authSync.threadId } : {}),
        authReloaded: false,
        authReloadDeferred: Boolean(authSync.deferred),
      };
    }
    if (authSync?.authReloaded && authSync.cleanRefresh === false) {
      return {
        ok: false,
        errorCode: 'AUTH_RELOAD_DEFERRED',
        error: 'Authentication refresh did not settle cleanly. Retry the operation.',
        authReloaded: true,
        authReloadDeferred: true,
      };
    }
    if (reloadAuth === true && authSync.deferred) {
      return {
        ok: false,
        errorCode: 'AUTH_RELOAD_DEFERRED',
        error: `Explicit reloadAuth=true deferred while ${authSync.activeAgents} active agent(s) are still running; wait for active agents to finish or call gpt_doctor({ reloadAuth: true, forceReload: true }).`,
        authReloaded: false,
        authReloadDeferred: true,
        activeAgents: authSync.activeAgents,
      };
    }

    let validTaskKey = null;
    if (taskKey !== undefined && taskKey !== null) {
      const taskCheck = validateTaskKey(taskKey);
      if (!taskCheck.ok) {
        return taskCheck;
      }
      validTaskKey = taskCheck.taskKey;
      if (params.ephemeral === true) {
        return {
          ok: false,
          errorCode: 'INVALID_EPHEMERAL',
          error: 'Cannot set ephemeral=true when using persistent taskKey.',
        };
      }
    }

    const selectedProfile = profile === undefined || profile === null ? 'balanced' : profile;
    const rawThreadId = threadId ?? resumeThreadId;

    if (rawThreadId !== undefined && rawThreadId !== null) {
      return this._resumeExistingThread({
        rawThreadId,
        taskKey: validTaskKey,
        explicitTaskKeyProvided: Boolean(validTaskKey),
        savedTask: validTaskKey ? this.taskStore.get(validTaskKey) : null,
        requestId,
        role,
        prompt,
        cwd,
        profile: selectedProfile,
        rawProfileProvided: profile !== undefined && profile !== null,
        model,
        mode,
        hasExplicitMode: mode !== undefined && mode !== null,
        reasoningEffort,
        explicitEphemeral: params.ephemeral,
        files,
        images,
        developerInstructions,
        outputSchema,
        authSync,
        shutdownEpoch,
        resumeCheckpoint,
        allowAccountRollover,
      });
    }

    if (validTaskKey && !resetTask) {
      const inMemByTask = this._findInMemoryAgentByTaskKey(validTaskKey);
      const savedTask = this.taskStore.get(validTaskKey);
      const savedCp = this.taskStore.getCheckpointByTaskKey(validTaskKey);
      const savedThreadId = inMemByTask?.threadId || savedTask?.threadId || savedCp?.threadId || null;
      if (savedThreadId) {
        return this._resumeExistingThread({
          rawThreadId: savedThreadId,
          taskKey: validTaskKey,
          explicitTaskKeyProvided: false,
          savedTask: savedTask || inMemByTask,
          requestId,
          role: params.role || savedTask?.role || savedCp?.role || inMemByTask?.role || 'gpt-worker',
          prompt,
          cwd,
          profile: selectedProfile,
          rawProfileProvided: profile !== undefined && profile !== null,
          model,
          mode,
          hasExplicitMode: mode !== undefined && mode !== null,
          reasoningEffort,
          explicitEphemeral: params.ephemeral,
          files,
          images,
          developerInstructions,
          outputSchema,
          authSync,
          shutdownEpoch,
          resumeCheckpoint,
          allowAccountRollover,
        });
      }
    }

    if (typeof prompt !== 'string' || !prompt.trim()) {
      return { ok: false, errorCode: 'INVALID_PROMPT', error: 'prompt must be a non-empty string.' };
    }

    // Syntax + retired-model check BEFORE touching app-server I/O or resetting existing task state.
    const precheck = selectModelAndEffort({
      model,
      profile: selectedProfile,
      reasoningEffort,
      mode,
      liveModels: null,
      strictEffortWhenUnverified: false,
      env: this.env,
    });
    if (!precheck.ok) {
      return precheck;
    }

    // Claim the task before waiting for client roots. The workspace is reserved once known.
    const op = this._reserveOperation({
      mode: precheck.mode,
      taskKey: validTaskKey || null,
      requestId: requestId || null,
    });
    if (!op.ok) return op.error;

    try {
      let effectiveCwd = cwd;
      if (cwd === undefined) {
        const beforeRoots = this._authBindingError(authSync, shutdownEpoch, true);
        if (beforeRoots) return beforeRoots;
        effectiveCwd = await this.resolveDefaultCwd();
        const afterRoots = this._authBindingError(authSync, shutdownEpoch, true);
        if (afterRoots) return afterRoots;
      }
      const cwdCheck = validateWorkspaceCwd(effectiveCwd, this.env);
      if (!cwdCheck.ok) return cwdCheck;
      const busy = op.update({ cwd: cwdCheck.cwd });
      if (busy) return busy;

      let input;
      try {
        input = buildContextUserInput({ env: this.env, prompt, cwd: cwdCheck.cwd, files, images });
      } catch (err) {
        return { ok: false, errorCode: 'INVALID_ATTACHMENT', error: safeError(err) };
      }

      const work = await this._prepareWork(authSync, shutdownEpoch);
      const failure = this._dispatchError(work, authSync, shutdownEpoch);
      if (failure) return failure;
      const { client, liveModels } = work;

      const resolved = selectModelAndEffort({
        model,
        profile: selectedProfile,
        reasoningEffort,
        mode,
        liveModels,
        env: this.env,
      });
      if (!resolved.ok) {
        return resolved;
      }

      const updateBusy = op.update({ cwd: cwdCheck.cwd, mode: resolved.mode });
      if (updateBusy) {
        return updateBusy;
      }

      // G07: record prior binding before startThread, and only delete old checkpoints AFTER startThread succeeds.
      const priorResetTask = (validTaskKey && resetTask) ? this.taskStore.get(validTaskKey) : null;

      let threadRes;
      try {
        this._advanceWorkEpoch();
        threadRes = await client.startThread({
          cwd: cwdCheck.cwd,
          model: resolved.model,
          sandbox: resolved.sandbox,
          approvalPolicy: 'never',
          developerInstructions: developerInstructions || null,
          ephemeral: Boolean(ephemeral),
        });
        if (!this._ownsClient(client, work.generation)) return this._cancelledWork(shutdownEpoch);
      } catch (err) {
        return {
          ok: false,
          errorCode: 'THREAD_START_FAILED',
          error: safeError(err),
          ...(validTaskKey ? { taskKey: validTaskKey } : {}),
        };
      }

      const newThreadId = threadRes?.thread?.id;
      if (!newThreadId) {
        return { ok: false, errorCode: 'THREAD_START_FAILED', error: 'codex app-server did not return thread.id.' };
      }

      const agentId = `gpt_${randomUUID().slice(0, 8)}`;
      const agent = {
        agentId,
        requestId: requestId || null,
        role,
        cwd: cwdCheck.cwd,
        mode: resolved.mode,
        appliedTurnMode: resolved.mode,
        appliedTurnModel: extractServerRawModel(threadRes),
        sandbox: resolved.sandbox,
        model: resolved.model,
        profile: resolved.profile,
        reasoningEffort: resolved.reasoningEffort,
        developerInstructions: developerInstructions || null,
        ephemeral: Boolean(ephemeral),
        resumed: false,
        forked: false,
        rolledOver: false,
        rolloverReason: null,
        taskKey: validTaskKey || null,
        parentThreadId: null,
        previousThreadId: null,
        forkedFromTaskKey: null,
        clientGeneration: this._currentClientGeneration(client),
        authFingerprint: authSync.authFingerprint,
        threadId: newThreadId,
        state: 'running',
        activeTurnId: null,
        lastTurnId: null,
        turns: new Map(),
        events: [],
        pendingUserInput: null,
        lastMessagePreview: '',
        lastSummary: null,
        lastPlan: null,
        cumulativeFileChanges: [],
        completedTurnCount: 0,
        currentTurnPrompt: prompt.trim(),
        interruptedPrompt: null,
        lastError: null,
        lastErrorCode: null,
        quotaExhausted: false,
        quotaResetsAt: null,
        retryAfterSec: null,
        checkpointSavedAt: null,
        checkpointThreadId: null,
        lastCheckpointError: null,
        lastTaskBindingError: null,
        tokenUsage: null,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };

      this.agents.set(agentId, agent);
      this.threadToAgent.set(newThreadId, agentId);
      const persistRes = this._persistTaskBinding(agent, { allowRebind: Boolean(validTaskKey && resetTask) });
      if (!persistRes.ok) {
        this._cleanupOrphanAgent(agent);
        return {
          ok: false,
          errorCode: persistRes.errorCode,
          error: persistRes.error,
          ...(validTaskKey ? { taskKey: validTaskKey } : {}),
        };
      }
      if (validTaskKey && resetTask) {
        try {
          if (priorResetTask?.threadId && priorResetTask.threadId !== newThreadId) {
            this.taskStore.removeCheckpoint(priorResetTask.threadId);
          }
          this.taskStore.removeCheckpointsByTaskKey(validTaskKey, { exceptThreadId: newThreadId });
        } catch (cleanErr) {
          this._recordEvent(agent, 'checkpoint_cleanup_failed', safeError(cleanErr));
        }
        // W3-G07: detach superseded taskKey from ALL other in-memory agents regardless of state.
        this._detachTaskKeyFromOtherAgents(validTaskKey, agentId);
      }
      this._recordEvent(agent, 'agent_spawned', `Spawned ${role} (${resolved.model}, ${resolved.sandbox}, ephemeral=${agent.ephemeral}) in ${cwdCheck.cwd}`);

      return await this._startInitialOrResumedTurn({
        agent,
        client,
        input,
        rawPrompt: prompt.trim(),
        effort: resolved.reasoningEffort,
        outputSchema,
        resumed: false,
        forked: false,
        rolledOver: false,
        authReloaded: Boolean(authSync.authReloaded),
        authReloadDeferred: Boolean(authSync.deferred),
        resumedFromCheckpoint: false,
      });
    } finally {
      op.release();
    }
  }

  async _rolloverToNewThread({
    existingAgent = null,
    previousThreadId,
    parentThreadId = null,
    forked = false,
    isInitialForkOperation = false,
    forkedFromTaskKey = null,
    taskKey = null,
    requestId = null,
    role = 'gpt-worker',
    cwd,
    resolved,
    developerInstructions = null,
    ephemeral = false,
    files = [],
    images = [],
    outputSchema = null,
    savedCheckpoint = null,
    rawTurnPrompt = null,
    effectiveNewPrompt = null,
    resumedFromCheckpoint = false,
    resumeCheckpoint = true,
    rolloverReason,
    allowTaskRebind = false,
    authSync,
    client,
  }) {
    const lastSummary = redactSensitiveText(existingAgent?.lastSummary || existingAgent?.lastMessagePreview || savedCheckpoint?.lastSummary || null);
    const lastPlan = redactSensitiveText(existingAgent?.lastPlan || savedCheckpoint?.lastPlan || null);
    const lastFileChanges = mergeFileChanges(savedCheckpoint?.lastFileChanges || [], existingAgent?.cumulativeFileChanges || []);
    const priorInterruptedPrompt = existingAgent?.interruptedPrompt
      || (existingAgent && existingAgent.state !== 'completed' ? existingAgent.currentTurnPrompt : null)
      || savedCheckpoint?.interruptedPrompt
      || null;

    // G09 / A12: separate initial promptless fork from persisted agent.forked history so forked children resume their own interrupted tasks on rollover.
    const includeInterruptedInPacket = Boolean(
      !isInitialForkOperation
      && resumeCheckpoint !== false
      && priorInterruptedPrompt,
    );
    const shouldRunTurn = Boolean(
      effectiveNewPrompt
      || (resumedFromCheckpoint && !isInitialForkOperation && resumeCheckpoint !== false && priorInterruptedPrompt),
    );

    let input = null;
    if (shouldRunTurn) {
      const packetRes = buildRolloverContinuationPacket({
        taskKey: taskKey || existingAgent?.taskKey || savedCheckpoint?.taskKey || null,
        role: role || existingAgent?.role || savedCheckpoint?.role || 'gpt-worker',
        previousThreadId,
        lastSummary,
        lastPlan,
        lastFileChanges,
        interruptedPrompt: includeInterruptedInPacket ? priorInterruptedPrompt : null,
        newPrompt: resumedFromCheckpoint ? null : effectiveNewPrompt,
        rolloverReason,
      });
      if (!packetRes.ok) {
        return {
          ...packetRes,
          previousThreadId,
          ...(taskKey || existingAgent?.taskKey ? { taskKey: taskKey || existingAgent?.taskKey } : {}),
        };
      }
      try {
        input = buildContextUserInput({ env: this.env, prompt: packetRes.text, cwd, files, images });
      } catch (err) {
        return { ok: false, errorCode: 'INVALID_ATTACHMENT', error: safeError(err) };
      }
    }
    const generation = this._currentClientGeneration(client);
    if (!this._ownsClient(client, generation)) return this._cancelledWork();

    this._advanceWorkEpoch();
    let threadRes;
    try {
      threadRes = await client.startThread({
        cwd,
        model: resolved.model,
        sandbox: resolved.sandbox,
        approvalPolicy: 'never',
        developerInstructions: developerInstructions ?? existingAgent?.developerInstructions ?? null,
        ephemeral: Boolean(ephemeral),
      });
    } catch (err) {
      if (!this._ownsClient(client, generation)) return this._cancelledWork();
      return {
        ok: false,
        errorCode: 'ROLLOVER_FAILED',
        error: `Account rollover failed: ${safeError(err)}`,
        ...(existingAgent ? { agentId: existingAgent.agentId, threadId: existingAgent.threadId } : {}),
        ...(taskKey ? { taskKey } : {}),
      };
    }
    if (!this._ownsClient(client, generation)) return this._cancelledWork();
    const newThreadId = threadRes?.thread?.id;
    if (!newThreadId) {
      return { ok: false, errorCode: 'THREAD_START_FAILED', error: 'codex app-server did not return thread.id during account rollover.' };
    }

    const appliedTurnModel = extractServerRawModel(threadRes);
    const effectiveTaskKey = taskKey || existingAgent?.taskKey || null;
    const createdFreshAgent = !existingAgent;
    let agent = existingAgent;
    if (agent) {
      if (agent.threadId && this.threadToAgent.get(agent.threadId) === agent.agentId) {
        this.threadToAgent.delete(agent.threadId);
      }
      agent.requestId = requestId || agent.requestId;
      agent.role = role || agent.role;
      agent.cwd = cwd;
      agent.mode = resolved.mode;
      agent.appliedTurnMode = resolved.mode;
      agent.appliedTurnModel = appliedTurnModel;
      agent.sandbox = resolved.sandbox;
      agent.model = resolved.model;
      agent.profile = resolved.profile;
      agent.reasoningEffort = resolved.reasoningEffort;
      if (developerInstructions !== undefined && developerInstructions !== null) {
        agent.developerInstructions = developerInstructions;
      }
      agent.ephemeral = Boolean(ephemeral);
      agent.resumed = false;
      agent.forked = Boolean(forked || agent.forked);
      agent.rolledOver = true;
      agent.rolloverReason = rolloverReason;
      agent.taskKey = effectiveTaskKey;
      agent.parentThreadId = parentThreadId || agent.parentThreadId || null;
      agent.previousThreadId = previousThreadId;
      agent.forkedFromTaskKey = forkedFromTaskKey || agent.forkedFromTaskKey || null;
      agent.clientGeneration = this._currentClientGeneration(client);
      agent.authFingerprint = authSync.authFingerprint;
      agent.threadId = newThreadId;
      agent.activeTurnId = null;
      agent.pendingUserInput = null;
      agent.lastError = null;
      agent.lastErrorCode = null;
      agent.quotaExhausted = false;
      agent.quotaResetsAt = null;
      agent.retryAfterSec = null;
      agent.cumulativeFileChanges = lastFileChanges;
      agent.lastSummary = lastSummary;
      agent.lastPlan = lastPlan;
      // W3-G10: clear prior thread's checkpoint markers when switching to newThreadId.
      agent.checkpointSavedAt = null;
      agent.checkpointThreadId = null;
      agent.state = shouldRunTurn ? 'running' : 'completed';
      agent.updatedAt = nowIso();
    } else {
      const agentId = `gpt_${randomUUID().slice(0, 8)}`;
      agent = {
        agentId,
        requestId: requestId || null,
        role: role || savedCheckpoint?.role || 'gpt-worker',
        cwd,
        mode: resolved.mode,
        appliedTurnMode: resolved.mode,
        appliedTurnModel,
        sandbox: resolved.sandbox,
        model: resolved.model,
        profile: resolved.profile,
        reasoningEffort: resolved.reasoningEffort,
        developerInstructions: developerInstructions || null,
        ephemeral: Boolean(ephemeral),
        resumed: false,
        forked: Boolean(forked),
        rolledOver: true,
        rolloverReason,
        taskKey: effectiveTaskKey,
        parentThreadId: parentThreadId || null,
        previousThreadId,
        forkedFromTaskKey: forkedFromTaskKey || null,
        clientGeneration: this._currentClientGeneration(client),
        authFingerprint: authSync.authFingerprint,
        threadId: newThreadId,
        state: shouldRunTurn ? 'running' : 'completed',
        activeTurnId: null,
        lastTurnId: null,
        turns: new Map(),
        events: [],
        pendingUserInput: null,
        lastMessagePreview: lastSummary ? lastSummary.slice(-500) : '',
        lastSummary,
        lastPlan,
        cumulativeFileChanges: lastFileChanges,
        completedTurnCount: savedCheckpoint?.completedTurnCount || 0,
        currentTurnPrompt: shouldRunTurn ? (rawTurnPrompt || effectiveNewPrompt || null) : null,
        interruptedPrompt: includeInterruptedInPacket ? priorInterruptedPrompt : null,
        lastError: null,
        lastErrorCode: null,
        quotaExhausted: false,
        quotaResetsAt: null,
        retryAfterSec: null,
        checkpointSavedAt: null,
        checkpointThreadId: null,
        lastCheckpointError: null,
        lastTaskBindingError: null,
        tokenUsage: null,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };
      this.agents.set(agentId, agent);
    }

    this.threadToAgent.set(newThreadId, agent.agentId);
    const persistRes = this._persistTaskBinding(agent, {
      allowRebind: Boolean(allowTaskRebind),
      expectedPreviousThreadId: previousThreadId,
    });
    if (!persistRes.ok) {
      if (createdFreshAgent) {
        this._cleanupOrphanAgent(agent);
      } else {
        agent.state = 'failed';
      }
      return {
        ok: false,
        errorCode: persistRes.errorCode,
        error: persistRes.error,
        previousThreadId,
        ...(effectiveTaskKey ? { taskKey: effectiveTaskKey } : {}),
      };
    }
    if (allowTaskRebind && effectiveTaskKey) {
      this._detachTaskKeyFromOtherAgents(effectiveTaskKey, agent.agentId);
    }
    const cleanupPreviousCheckpointId = (!isInitialForkOperation && previousThreadId && !agent.ephemeral) ? previousThreadId : null;
    this._recordEvent(agent, 'agent_rolled_over', `Rolled over thread ${previousThreadId} -> ${newThreadId} (${rolloverReason})`, {
      previousThreadId,
      threadId: newThreadId,
      rolloverReason,
      authReloaded: Boolean(authSync.authReloaded),
      resumedFromCheckpoint: Boolean(resumedFromCheckpoint),
    });

    if (!shouldRunTurn) {
      const savedNewCp = this._saveAgentCheckpoint(agent, {
        state: 'completed',
        interruptedPromptOverride: null,
      });
      if (!savedNewCp.ok && !savedNewCp.skipped) {
        return {
          ok: false,
          errorCode: savedNewCp.errorCode || 'TASK_STORE_IO_ERROR',
          error: savedNewCp.error,
          agentId: agent.agentId,
          threadId: agent.threadId,
          previousThreadId,
          ...(agent.taskKey ? { taskKey: agent.taskKey } : {}),
        };
      }
      if (savedNewCp.saved && cleanupPreviousCheckpointId) {
        try {
          this.taskStore.removeCheckpoint(cleanupPreviousCheckpointId);
        } catch (cleanErr) {
          this._recordEvent(agent, 'checkpoint_cleanup_failed', safeError(cleanErr));
        }
      }
      return {
        ok: true,
        deduplicated: false,
        resumed: false,
        forked: Boolean(agent.forked),
        rolledOver: true,
        rolloverReason,
        previousThreadId,
        authReloaded: Boolean(authSync.authReloaded),
        authReloadDeferred: Boolean(authSync.deferred),
        authFingerprint: authSync.authFingerprint,
        resumedFromCheckpoint: false,
        agentId: agent.agentId,
        threadId: agent.threadId,
        parentThreadId: agent.parentThreadId || null,
        ...(agent.forkedFromTaskKey ? { sourceTaskKey: agent.forkedFromTaskKey } : {}),
        taskKey: agent.taskKey || null,
        turnId: null,
        state: 'completed',
        cwd: agent.cwd,
        mode: agent.mode,
        model: agent.model,
        reasoningEffort: agent.reasoningEffort,
        ephemeral: agent.ephemeral,
        cursor: this.globalSeq,
      };
    }

    const preservedPromptMeta = includeInterruptedInPacket
      ? combinePreservedPromptWithMeta(priorInterruptedPrompt, effectiveNewPrompt, resumedFromCheckpoint)
      : {
        text: effectiveNewPrompt || rawTurnPrompt || null,
        tailTruncated: Boolean(typeof (effectiveNewPrompt || rawTurnPrompt) === 'string' && (effectiveNewPrompt || rawTurnPrompt).length > MAX_INTERRUPTED_PROMPT_CHARS),
      };
    const preservedPrompt = preservedPromptMeta.text
      || rawTurnPrompt
      || (includeInterruptedInPacket ? priorInterruptedPrompt : null)
      || effectiveNewPrompt
      || null;
    agent.interruptedPromptTruncated = Boolean(preservedPromptMeta.tailTruncated);

    return this._startInitialOrResumedTurn({
      agent,
      client,
      input,
      rawPrompt: preservedPrompt,
      effort: resolved.reasoningEffort,
      outputSchema,
      resumed: false,
      forked: Boolean(agent.forked),
      rolledOver: true,
      rolloverReason,
      previousThreadId,
      authReloaded: Boolean(authSync.authReloaded),
      authReloadDeferred: Boolean(authSync.deferred),
      resumedFromCheckpoint: Boolean(resumedFromCheckpoint),
      cleanupPreviousCheckpointId,
    });
  }

  async _resumeExistingThread({
    rawThreadId,
    taskKey = null,
    explicitTaskKeyProvided = false,
    savedTask = null,
    requestId,
    role,
    prompt,
    cwd,
    profile,
    rawProfileProvided,
    model,
    mode,
    hasExplicitMode = false,
    reasoningEffort,
    explicitEphemeral,
    files,
    images,
    developerInstructions,
    outputSchema,
    authSync,
    shutdownEpoch = this._shutdownEpoch,
    resumeCheckpoint = true,
    allowAccountRollover = true,
  }) {
    const threadCheck = validateThreadId(rawThreadId);
    if (!threadCheck.ok) {
      return threadCheck;
    }
    const validThreadId = threadCheck.threadId;

    if (explicitEphemeral === true) {
      return {
        ok: false,
        errorCode: 'INVALID_EPHEMERAL',
        error: 'Cannot set ephemeral=true when resuming an existing persisted threadId.',
      };
    }

    const explicitPromptProvided = prompt !== undefined && prompt !== null;
    if (explicitPromptProvided && (typeof prompt !== 'string' || !prompt.trim())) {
      return { ok: false, errorCode: 'INVALID_PROMPT', error: 'prompt must be a non-empty string when provided.' };
    }

    const existingAgentId = this.threadToAgent.get(validThreadId);
    const existingAgent = existingAgentId ? this.agents.get(existingAgentId) : null;
    if (existingAgent && ACTIVE_AGENT_STATES.has(existingAgent.state)) {
      return {
        ok: false,
        errorCode: 'THREAD_BUSY',
        error: `Thread "${validThreadId}" is already active on agent "${existingAgent.agentId}" (state=${existingAgent.state}).`,
        agentId: existingAgent.agentId,
        threadId: validThreadId,
      };
    }

    // A11 / G06: when both threadId and taskKey are explicitly passed, verify they belong to the same thread.
    if (explicitTaskKeyProvided && taskKey) {
      const inMemByTask = this._findInMemoryAgentByTaskKey(taskKey);
      const cpByTask = this.taskStore.getCheckpointByTaskKey(taskKey);
      if (
        (inMemByTask && inMemByTask.threadId !== validThreadId)
        || (savedTask && savedTask.threadId && savedTask.threadId !== validThreadId)
        || (cpByTask && cpByTask.threadId && cpByTask.threadId !== validThreadId)
        || (existingAgent && existingAgent.taskKey && existingAgent.taskKey !== taskKey)
      ) {
        return {
          ok: false,
          errorCode: 'TASK_THREAD_MISMATCH',
          error: `taskKey "${taskKey}" is bound to a different thread than "${validThreadId}".`,
          threadId: validThreadId,
          taskKey,
        };
      }
    }

    // Strict thread-scoped checkpoint lookup (never cross-pull another thread's checkpoint by taskKey).
    const savedCheckpoint = this.taskStore.getCheckpointByThreadId(validThreadId);

    // G03: fail closed if auth reload is deferred and this thread/checkpoint is blocked by quota or auth errors.
    if (authSync?.deferred && (isQuotaOrAuthBlockedRecord(existingAgent) || isQuotaOrAuthBlockedRecord(savedCheckpoint))) {
      return {
        ok: false,
        errorCode: 'AUTH_RELOAD_DEFERRED',
        error: `Auth hot reload is deferred while ${authSync.activeAgents} active agent(s) are still running; wait for active agents to finish or call gpt_doctor({ reloadAuth: true, forceReload: true }) before resuming quota/auth-blocked thread "${validThreadId}".`,
        authReloaded: false,
        authReloadDeferred: true,
        activeAgents: authSync.activeAgents,
        threadId: validThreadId,
        ...(taskKey ? { taskKey } : {}),
      };
    }

    let effectivePrompt = explicitPromptProvided ? prompt.trim() : null;
    let rawTurnPrompt = explicitPromptProvided ? prompt.trim() : null;
    let resumedFromCheckpoint = false;

    if (!explicitPromptProvided && resumeCheckpoint !== false) {
      const candidateInterruptedPrompt = existingAgent?.interruptedPrompt
        || (existingAgent && existingAgent.state !== 'completed' ? existingAgent.currentTurnPrompt : null)
        || savedCheckpoint?.interruptedPrompt
        || null;
      const canRecover = isPromptlessRecoveryEligible(existingAgent)
        || isPromptlessRecoveryEligible(savedCheckpoint);
      const promptTailTruncated = Boolean(
        existingAgent?.interruptedPromptTruncated || savedCheckpoint?.interruptedPromptTruncated,
      );
      if (canRecover && promptTailTruncated) {
        return {
          ok: false,
          errorCode: 'CHECKPOINT_PROMPT_TRUNCATED',
          error: `Persisted interruptedPrompt for thread "${validThreadId}" was truncated at the ${MAX_INTERRUPTED_PROMPT_CHARS}-char checkpoint limit. Supply an explicit prompt to continue safely instead of running a truncated prompt.`,
          threadId: validThreadId,
          ...(taskKey ? { taskKey } : {}),
          interruptedPromptTruncated: true,
        };
      }
      if (canRecover && candidateInterruptedPrompt) {
        effectivePrompt = buildCheckpointResumePrompt(candidateInterruptedPrompt, savedCheckpoint);
        rawTurnPrompt = candidateInterruptedPrompt;
        resumedFromCheckpoint = true;
      }
    }
    const hasPrompt = Boolean(effectivePrompt);

    let cwdCheck = null;
    if (cwd !== undefined) {
      cwdCheck = validateWorkspaceCwd(cwd, this.env);
      if (!cwdCheck.ok) {
        return cwdCheck;
      }
    }

    const hasExplicitModelOrProfile = (model !== undefined && model !== null) || rawProfileProvided;
    const precheck = selectModelAndEffort({
      model,
      profile,
      reasoningEffort,
      mode,
      liveModels: null,
      strictEffortWhenUnverified: false,
      env: this.env,
    });
    if (!precheck.ok) {
      return precheck;
    }

    const earlyCwd = cwdCheck?.cwd || savedTask?.cwd || savedCheckpoint?.cwd || existingAgent?.cwd || null;
    const authoritativeCurrentMode = [existingAgent?.mode, savedTask?.mode].find(
      (m) => typeof m === 'string' && Object.prototype.hasOwnProperty.call(SANDBOX_BY_MODE, m),
    ) || null;
    const checkpointValidMode = (
      typeof savedCheckpoint?.mode === 'string'
      && Object.prototype.hasOwnProperty.call(SANDBOX_BY_MODE, savedCheckpoint.mode)
    )
      ? savedCheckpoint.mode
      : null;
    const isRecoverableCp = Boolean(
      resumedFromCheckpoint || (savedCheckpoint && isRecoverableCheckpointRecord(savedCheckpoint)),
    );
    let resumeKnownMode = null;
    if (hasExplicitMode) {
      resumeKnownMode = precheck.mode;
    } else {
      const baseKnownMode = authoritativeCurrentMode || checkpointValidMode || null;
      resumeKnownMode = (
        isRecoverableCp
        && checkpointValidMode
        && baseKnownMode
        && isStricterMode(checkpointValidMode, baseKnownMode)
      )
        ? checkpointValidMode
        : baseKnownMode;
    }
    const earlyMode = resumeKnownMode;
    const op = this._reserveOperation({
      cwd: earlyCwd,
      mode: earlyMode,
      excludeAgentId: existingAgent?.agentId || null,
      agentId: existingAgent?.agentId || null,
      threadId: validThreadId,
      taskKey: taskKey || existingAgent?.taskKey || savedCheckpoint?.taskKey || null,
      requestId: requestId || null,
    });
    if (!op.ok) {
      return op.error;
    }

    try {
      const work = await this._prepareWork(authSync, shutdownEpoch);
      const failure = this._dispatchError(work, authSync, shutdownEpoch);
      if (failure) return failure;
      const { client, liveModels } = work;

      let explicitResolved = null;
      if (hasExplicitModelOrProfile) {
        explicitResolved = selectModelAndEffort({
          model,
          profile,
          reasoningEffort,
          mode,
          liveModels,
          env: this.env,
        });
        if (!explicitResolved.ok) {
          return explicitResolved;
        }
      }

      const prevAuthFp = existingAgent?.authFingerprint || savedCheckpoint?.authFingerprint || savedTask?.authFingerprint || null;
      const currentAuthFp = authSync?.authFingerprint || this._activeAuthFingerprint();
      const authSwitched = resolveAuthRelation(prevAuthFp, this._authBinding(currentAuthFp)) === 'different';

      // A10: durable context requires persisted binding or checkpoint matching THIS threadId, never an arbitrary unbound taskKey.
      const taskMatchesThread = Boolean(savedTask && savedTask.threadId === validThreadId);
      const checkpointMatchesThread = Boolean(savedCheckpoint && savedCheckpoint.threadId === validThreadId);
      const matchingExistingAgent = (existingAgent && existingAgent.threadId === validThreadId) ? existingAgent : null;
      const matchingCheckpoint = checkpointMatchesThread ? savedCheckpoint : null;
      const matchingTask = taskMatchesThread ? savedTask : null;
      const hasDurableContext = Boolean(
        taskMatchesThread
        || checkpointMatchesThread
        || (existingAgent && !existingAgent.ephemeral && existingAgent.threadId === validThreadId),
      );

      const knownResumeModel = explicitResolved
        ? explicitResolved.model
        : this._pickNonRetiredCandidate([
          matchingExistingAgent?.model,
          matchingTask?.model,
          matchingCheckpoint?.model,
        ]);

      let resumeRes;
      try {
        this._advanceWorkEpoch();
        resumeRes = await client.resumeThread({
          threadId: validThreadId,
          cwd: cwdCheck?.cwd || null,
          model: knownResumeModel || null,
          sandbox: resumeKnownMode ? SANDBOX_BY_MODE[resumeKnownMode] : null,
          approvalPolicy: 'never',
          developerInstructions: developerInstructions || null,
          excludeTurns: true,
        });
        if (!this._ownsClient(client, work.generation)) return this._cancelledWork(shutdownEpoch);
      } catch (err) {
        if (hasDurableContext && isRolloverEligibleFailure(err)) {
          if (allowAccountRollover === false) {
            return {
              ok: false,
              errorCode: 'ACCOUNT_ROLLOVER_DISABLED',
              error: `Cross-account rollover disabled while resuming thread "${validThreadId}": ${safeError(err)}`,
              threadId: validThreadId,
              ...(taskKey ? { taskKey } : {}),
              authReloaded: Boolean(authSync?.authReloaded),
            };
          }

          const rolloverCwdRaw = cwdCheck?.cwd || savedTask?.cwd || savedCheckpoint?.cwd || existingAgent?.cwd || process.cwd();
          const rolloverCwdCheck = validateWorkspaceCwd(rolloverCwdRaw, this.env);
          if (!rolloverCwdCheck.ok) {
            return rolloverCwdCheck;
          }
          const rolloverModeInput = hasExplicitMode
            ? mode
            : (resumeKnownMode || 'rw');
          const rolloverResolved = this._resolveModelAndEffortFromSources({
            sources: [matchingExistingAgent, matchingCheckpoint, matchingTask],
            hasExplicitModelOrProfile,
            model,
            profile,
            reasoningEffort,
            mode: rolloverModeInput,
            liveModels,
          });
          if (!rolloverResolved.ok) {
            return rolloverResolved;
          }
          const rolloverBusy = op.update({ cwd: rolloverCwdCheck.cwd, mode: rolloverResolved.mode });
          if (rolloverBusy) {
            return rolloverBusy;
          }
          const rolloverReason = authSwitched ? 'account_switch_resume_failed' : 'cross_account_thread_rejected';
          const rollover = await this._rolloverToNewThread({
            existingAgent,
            previousThreadId: validThreadId,
            parentThreadId: savedTask?.parentThreadId || existingAgent?.parentThreadId || null,
            forked: Boolean(existingAgent?.forked),
            isInitialForkOperation: false,
            forkedFromTaskKey: savedTask?.forkedFromTaskKey || existingAgent?.forkedFromTaskKey || null,
            taskKey: taskKey || existingAgent?.taskKey || savedCheckpoint?.taskKey || null,
            requestId,
            role: role || savedTask?.role || savedCheckpoint?.role || existingAgent?.role || 'gpt-worker',
            cwd: rolloverCwdCheck.cwd,
            resolved: rolloverResolved,
            developerInstructions,
            ephemeral: false,
            files,
            images,
            outputSchema,
            savedCheckpoint,
            rawTurnPrompt,
            effectiveNewPrompt: explicitPromptProvided ? prompt.trim() : null,
            resumedFromCheckpoint,
            resumeCheckpoint,
            rolloverReason,
            authSync: authSync || { authReloaded: false, deferred: false, authFingerprint: currentAuthFp },
            client,
          });
          if (existingAgent && rollover.errorCode === 'ROLLOVER_FAILED') {
            recordRolloverFailure(existingAgent, rollover.error);
          }
          return rollover;
        }

        const resetHint = taskKey ? ` Pass resetTask=true to start a fresh thread for taskKey "${taskKey}".` : '';
        return {
          ok: false,
          errorCode: 'THREAD_RESUME_FAILED',
          error: `${safeError(err)}${resetHint}`,
          threadId: validThreadId,
          ...(taskKey ? { taskKey } : {}),
        };
      }

      const finalCwdRaw = cwdCheck?.cwd
        || resumeRes?.cwd
        || resumeRes?.thread?.cwd
        || savedTask?.cwd
        || savedCheckpoint?.cwd
        || existingAgent?.cwd
        || process.cwd();
      const finalCwdCheck = validateWorkspaceCwd(finalCwdRaw, this.env);
      if (!finalCwdCheck.ok) {
        return finalCwdCheck;
      }

      const remoteResumeMode = sandboxPolicyToMode(resumeRes?.sandbox) || null;
      const remoteResumeRawModel = extractServerRawModel(resumeRes);
      const remoteResumeAppliedModel = normalizeServerAppliedModel(remoteResumeRawModel, this.env);
      const candidateBaseMode = remoteResumeMode || resumeKnownMode || 'rw';
      const resolvedModeInput = hasExplicitMode
        ? mode
        : (resumeKnownMode && isStricterMode(resumeKnownMode, candidateBaseMode)
          ? resumeKnownMode
          : candidateBaseMode);
      const resolved = this._resolveModelAndEffortFromSources({
        sources: [
          matchingExistingAgent,
          matchingCheckpoint,
          matchingTask,
          ...(resumeRes?.thread ? [{ ...resumeRes.thread, isRemote: true }] : []),
          ...(resumeRes ? [{ ...resumeRes, isRemote: true }] : []),
        ],
        hasExplicitModelOrProfile,
        model,
        profile,
        reasoningEffort,
        mode: resolvedModeInput,
        liveModels,
        remoteAppliedModel: remoteResumeAppliedModel,
      });
      if (!resolved.ok) {
        return resolved;
      }

      const busyErr = op.update({ cwd: finalCwdCheck.cwd, mode: resolved.mode });
      if (busyErr) {
        return busyErr;
      }

      let input = null;
      if (hasPrompt) {
        try {
          input = buildContextUserInput({ env: this.env, prompt: effectivePrompt, cwd: finalCwdCheck.cwd, files, images });
        } catch (err) {
          return { ok: false, errorCode: 'INVALID_ATTACHMENT', error: safeError(err) };
        }
      }

      const resolvedThreadId = resumeRes?.thread?.id || validThreadId;
      const effectiveTaskKey = taskKey || existingAgent?.taskKey || savedCheckpoint?.taskKey || null;
      const prevAgentSnapshot = existingAgent
        ? {
          state: existingAgent.state,
          mode: existingAgent.mode,
          sandbox: existingAgent.sandbox,
          model: existingAgent.model,
          profile: existingAgent.profile,
          reasoningEffort: existingAgent.reasoningEffort,
          appliedTurnMode: remoteResumeMode,
          appliedTurnModel: remoteResumeRawModel,
          authFingerprint: existingAgent.authFingerprint,
          lastError: existingAgent.lastError,
          lastErrorCode: existingAgent.lastErrorCode,
          quotaExhausted: existingAgent.quotaExhausted,
          quotaResetsAt: existingAgent.quotaResetsAt,
          retryAfterSec: existingAgent.retryAfterSec,
          currentTurnPrompt: existingAgent.currentTurnPrompt,
          interruptedPrompt: existingAgent.interruptedPrompt,
          interruptedPromptTruncated: Boolean(existingAgent.interruptedPromptTruncated),
        }
        : (savedCheckpoint
          ? {
            state: savedCheckpoint.lastState || 'failed',
            mode: (isRecoverableCp && checkpointValidMode && isStricterMode(checkpointValidMode, resolved.mode))
              ? checkpointValidMode
              : resolved.mode,
            sandbox: SANDBOX_BY_MODE[
              (isRecoverableCp && checkpointValidMode && isStricterMode(checkpointValidMode, resolved.mode))
                ? checkpointValidMode
                : resolved.mode
            ] || resolved.sandbox,
            model: resolved.model,
            profile: resolved.profile,
            reasoningEffort: resolved.reasoningEffort,
            appliedTurnMode: remoteResumeMode,
            appliedTurnModel: remoteResumeRawModel,
            authFingerprint: savedCheckpoint.authFingerprint || prevAuthFp || null,
            lastError: null,
            lastErrorCode: savedCheckpoint.lastErrorCode || null,
            quotaExhausted: Boolean(savedCheckpoint.quotaExhausted),
            quotaResetsAt: savedCheckpoint.quotaResetsAt || null,
            retryAfterSec: savedCheckpoint.retryAfterSec ?? null,
            currentTurnPrompt: savedCheckpoint.interruptedPrompt || null,
            interruptedPrompt: savedCheckpoint.interruptedPrompt || null,
            interruptedPromptTruncated: Boolean(savedCheckpoint.interruptedPromptTruncated),
          }
          : null);

      let agent = existingAgent;
      const createdFreshAgent = !agent;
      if (agent) {
        agent.requestId = requestId || agent.requestId;
        agent.role = role || agent.role;
        agent.cwd = finalCwdCheck.cwd;
        agent.mode = resolved.mode;
        agent.appliedTurnMode = remoteResumeMode;
        agent.appliedTurnModel = remoteResumeRawModel;
        agent.sandbox = resolved.sandbox;
        agent.model = resolved.model;
        agent.profile = resolved.profile;
        agent.reasoningEffort = resolved.reasoningEffort;
        if (developerInstructions !== undefined && developerInstructions !== null) {
          agent.developerInstructions = developerInstructions;
        }
        agent.ephemeral = false;
        agent.resumed = true;
        agent.rolledOver = false;
        agent.rolloverReason = null;
        agent.taskKey = effectiveTaskKey;
        agent.clientGeneration = this._currentClientGeneration(client);
        agent.authFingerprint = hasPrompt ? (prevAuthFp || currentAuthFp) : currentAuthFp;
        agent.threadId = resolvedThreadId;
        agent.activeTurnId = null;
        agent.pendingUserInput = null;
        if (!hasPrompt) {
          agent.lastError = null;
          agent.lastErrorCode = null;
          agent.quotaExhausted = false;
          agent.quotaResetsAt = null;
          agent.retryAfterSec = null;
        }
        agent.state = hasPrompt ? 'running' : 'completed';
        agent.updatedAt = nowIso();
      } else {
        const agentId = `gpt_${randomUUID().slice(0, 8)}`;
        agent = {
          agentId,
          requestId: requestId || null,
          role: role || savedCheckpoint?.role || 'gpt-worker',
          cwd: finalCwdCheck.cwd,
          mode: resolved.mode,
          appliedTurnMode: remoteResumeMode,
          appliedTurnModel: remoteResumeRawModel,
          sandbox: resolved.sandbox,
          model: resolved.model,
          profile: resolved.profile,
          reasoningEffort: resolved.reasoningEffort,
          developerInstructions: developerInstructions || null,
          ephemeral: false,
          resumed: true,
          forked: false,
          rolledOver: false,
          rolloverReason: null,
          taskKey: effectiveTaskKey,
          parentThreadId: savedTask?.parentThreadId || null,
          previousThreadId: savedTask?.previousThreadId || savedCheckpoint?.previousThreadId || null,
          forkedFromTaskKey: savedTask?.forkedFromTaskKey || null,
          clientGeneration: this._currentClientGeneration(client),
          authFingerprint: hasPrompt ? (prevAuthFp || currentAuthFp) : currentAuthFp,
          threadId: resolvedThreadId,
          state: hasPrompt ? 'running' : 'completed',
          activeTurnId: null,
          lastTurnId: null,
          turns: new Map(),
          events: [],
          pendingUserInput: null,
          lastMessagePreview: savedCheckpoint?.lastSummary ? redactSensitiveText(savedCheckpoint.lastSummary).slice(-500) : '',
          lastSummary: redactSensitiveText(savedCheckpoint?.lastSummary),
          lastPlan: redactSensitiveText(savedCheckpoint?.lastPlan),
          cumulativeFileChanges: savedCheckpoint?.lastFileChanges ? [...savedCheckpoint.lastFileChanges] : [],
          completedTurnCount: savedCheckpoint?.completedTurnCount || 0,
          currentTurnPrompt: savedCheckpoint?.interruptedPrompt || null,
          interruptedPrompt: savedCheckpoint?.interruptedPrompt || null,
          interruptedPromptTruncated: Boolean(savedCheckpoint?.interruptedPromptTruncated),
          lastError: null,
          lastErrorCode: savedCheckpoint?.lastErrorCode || null,
          quotaExhausted: Boolean(savedCheckpoint?.quotaExhausted),
          quotaResetsAt: savedCheckpoint?.quotaResetsAt || null,
          retryAfterSec: savedCheckpoint?.retryAfterSec ?? null,
          checkpointSavedAt: savedCheckpoint?.checkpointSavedAt || null,
          checkpointThreadId: savedCheckpoint?.checkpointSavedAt ? resolvedThreadId : null,
          lastCheckpointError: null,
          lastTaskBindingError: null,
          tokenUsage: null,
          createdAt: nowIso(),
          updatedAt: nowIso(),
        };
        this.agents.set(agentId, agent);
      }

      this.threadToAgent.set(resolvedThreadId, agent.agentId);
      if (!hasPrompt) {
        const persistRes = this._persistTaskBinding(agent);
        if (!persistRes.ok) {
          if (createdFreshAgent) {
            this._cleanupOrphanAgent(agent);
          }
          return {
            ok: false,
            errorCode: persistRes.errorCode,
            error: persistRes.error,
            threadId: resolvedThreadId,
            ...(agent.taskKey ? { taskKey: agent.taskKey } : {}),
          };
        }
      }
      this._recordEvent(agent, 'agent_resumed', `Resumed thread ${resolvedThreadId} (${resolved.model}, ${resolved.sandbox}) in ${finalCwdCheck.cwd}`);

      if (!hasPrompt) {
        return {
          ok: true,
          deduplicated: false,
          resumed: true,
          forked: Boolean(agent.forked),
          rolledOver: false,
          authReloaded: Boolean(authSync?.authReloaded),
          authReloadDeferred: Boolean(authSync?.deferred),
          authFingerprint: currentAuthFp,
          resumedFromCheckpoint: false,
          agentId: agent.agentId,
          threadId: agent.threadId,
          parentThreadId: agent.parentThreadId || null,
          previousThreadId: agent.previousThreadId || null,
          taskKey: agent.taskKey || null,
          turnId: agent.lastTurnId,
          state: 'completed',
          cwd: agent.cwd,
          mode: agent.mode,
          model: agent.model,
          reasoningEffort: agent.reasoningEffort,
          ephemeral: false,
          cursor: this.globalSeq,
        };
      }

      const preservedPromptMeta = resumeCheckpoint !== false
        ? combinePreservedPromptWithMeta(
          prevAgentSnapshot?.interruptedPrompt,
          explicitPromptProvided ? prompt.trim() : null,
          resumedFromCheckpoint,
        )
        : {
          text: rawTurnPrompt,
          tailTruncated: Boolean(typeof rawTurnPrompt === 'string' && rawTurnPrompt.length > MAX_INTERRUPTED_PROMPT_CHARS),
        };
      const preservedPrompt = preservedPromptMeta.text || rawTurnPrompt;
      agent.interruptedPromptTruncated = Boolean(preservedPromptMeta.tailTruncated);

      return await this._startInitialOrResumedTurn({
        agent,
        client,
        input,
        rawPrompt: preservedPrompt,
        effort: resolved.reasoningEffort,
        outputSchema,
        resumed: true,
        forked: Boolean(agent.forked),
        rolledOver: false,
        authReloaded: Boolean(authSync?.authReloaded),
        authReloadDeferred: Boolean(authSync?.deferred),
        resumedFromCheckpoint,
        targetAuthFingerprint: currentAuthFp,
        prevAgentSnapshot,
        rolloverFallback: hasDurableContext
          ? {
            allowAccountRollover,
            authSwitched,
            savedCheckpoint,
            resolved,
            files,
            images,
            developerInstructions,
            explicitPrompt: explicitPromptProvided ? prompt.trim() : null,
            resumeCheckpoint,
            authSync: authSync || { authReloaded: false, deferred: false, authFingerprint: currentAuthFp },
          }
          : null,
      });
    } finally {
      op.release();
    }
  }

  /**
   * Fork an existing persisted GPT thread via `thread/fork`, inheriting full history and
   * prompt-cache prefix into an independent child branch.
   */
  async forkAgent(params = {}) {
    const rawRequestId = params?.requestId;
    const requestId = typeof rawRequestId === 'string' && rawRequestId.trim() ? rawRequestId.trim() : null;
    if (requestId && this._inFlightRequestPromises.has(requestId)) {
      const firstResult = await this._inFlightRequestPromises.get(requestId);
      if (firstResult?.ok && this.requestIdIndex.has(requestId)) {
        const existing = this.agents.get(this.requestIdIndex.get(requestId));
        if (existing) {
          return this._buildDeduplicatedResponse(existing, { includeForkSource: true });
        }
      }
      return firstResult?.ok ? { ...firstResult, deduplicated: true, cursor: this.globalSeq } : firstResult;
    }
    if (requestId && this.requestIdIndex.has(requestId)) {
      const existing = this.agents.get(this.requestIdIndex.get(requestId));
      if (existing) {
        return this._buildDeduplicatedResponse(existing, { includeForkSource: true });
      }
      this.requestIdIndex.delete(requestId);
    }

    const workPromise = this._forkAgentInternal(params)
      .then((res) => {
        if (requestId && res?.ok === true && res?.agentId) {
          this.requestIdIndex.set(requestId, res.agentId);
        }
        return res;
      })
      .catch((err) => {
        const tsErr = classifyTaskStoreError(err);
        if (tsErr) return { ok: false, ...tsErr };
        throw err;
      });
    if (requestId) {
      this._inFlightRequestPromises.set(requestId, workPromise);
      try {
        return await workPromise;
      } finally {
        this._inFlightRequestPromises.delete(requestId);
      }
    }
    return workPromise;
  }

  async _forkAgentInternal(params = {}) {
    const {
      requestId,
      sourceAgentId,
      sourceThreadId,
      threadId,
      sourceTaskKey,
      taskKey,
      resetTask = false,
      role,
      prompt,
      cwd,
      profile,
      model,
      mode,
      reasoningEffort,
      ephemeral = false,
      lastTurnId,
      beforeTurnId,
      files = [],
      images = [],
      developerInstructions,
      outputSchema,
      reloadAuth = false,
      allowAccountRollover = true,
    } = params;

    if (params.ephemeral !== undefined && typeof params.ephemeral !== 'boolean') {
      return { ok: false, errorCode: 'INVALID_EPHEMERAL', error: 'ephemeral must be a boolean.' };
    }
    if (params.resetTask !== undefined && typeof params.resetTask !== 'boolean') {
      return { ok: false, errorCode: 'INVALID_PARAM', error: 'resetTask must be a boolean.' };
    }
    if (params.reloadAuth !== undefined && typeof params.reloadAuth !== 'boolean') {
      return { ok: false, errorCode: 'INVALID_PARAM', error: 'reloadAuth must be a boolean.' };
    }
    if (params.allowAccountRollover !== undefined && typeof params.allowAccountRollover !== 'boolean') {
      return { ok: false, errorCode: 'INVALID_PARAM', error: 'allowAccountRollover must be a boolean.' };
    }

    const shutdownEpoch = this._shutdownEpoch;
    const authSync = await this._syncAuthState({ reloadAuth });
    if (this._shuttingDown || this._shutdownEpoch !== shutdownEpoch) {
      return this._appServerNotRunning();
    }
    if (authSync && authSync.ok === false) {
      return {
        ok: false,
        errorCode: authSync.errorCode,
        error: authSync.error,
        ...(authSync.agentId ? { agentId: authSync.agentId } : {}),
        ...(authSync.threadId ? { threadId: authSync.threadId } : {}),
        authReloaded: false,
        authReloadDeferred: Boolean(authSync.deferred),
      };
    }
    if (authSync?.authReloaded && authSync.cleanRefresh === false) {
      return {
        ok: false,
        errorCode: 'AUTH_RELOAD_DEFERRED',
        error: 'Authentication refresh did not settle cleanly. Retry the operation.',
        authReloaded: true,
        authReloadDeferred: true,
      };
    }
    if (reloadAuth === true && authSync.deferred) {
      return {
        ok: false,
        errorCode: 'AUTH_RELOAD_DEFERRED',
        error: `Explicit reloadAuth=true deferred while ${authSync.activeAgents} active agent(s) are still running; wait for active agents to finish or call gpt_doctor({ reloadAuth: true, forceReload: true }).`,
        authReloaded: false,
        authReloadDeferred: true,
        activeAgents: authSync.activeAgents,
      };
    }

    let validTaskKey = null;
    if (taskKey !== undefined && taskKey !== null) {
      const taskCheck = validateTaskKey(taskKey);
      if (!taskCheck.ok) {
        return taskCheck;
      }
      validTaskKey = taskCheck.taskKey;
      if (params.ephemeral === true) {
        return {
          ok: false,
          errorCode: 'INVALID_EPHEMERAL',
          error: 'Cannot set ephemeral=true when using persistent taskKey.',
        };
      }
    }

    if (lastTurnId !== undefined && lastTurnId !== null && beforeTurnId !== undefined && beforeTurnId !== null) {
      return {
        ok: false,
        errorCode: 'INVALID_FORK_RANGE',
        error: 'lastTurnId and beforeTurnId cannot be combined.',
      };
    }

    let validLastTurnId = null;
    if (lastTurnId !== undefined && lastTurnId !== null) {
      const check = validateTurnId(lastTurnId, 'lastTurnId');
      if (!check.ok) return check;
      validLastTurnId = check.turnId;
    }

    let validBeforeTurnId = null;
    if (beforeTurnId !== undefined && beforeTurnId !== null) {
      const check = validateTurnId(beforeTurnId, 'beforeTurnId');
      if (!check.ok) return check;
      validBeforeTurnId = check.turnId;
    }

    const rawSourceThreadId = sourceThreadId ?? threadId;
    let sourceAgent = null;
    let savedSourceTask = null;
    let resolvedSourceThreadId = null;
    let resolvedSourceTaskKey = null;

    if (sourceAgentId !== undefined && sourceAgentId !== null) {
      sourceAgent = this.agents.get(sourceAgentId) || null;
      if (!sourceAgent) {
        return { ok: false, errorCode: 'AGENT_NOT_FOUND', error: `Unknown sourceAgentId: ${sourceAgentId}` };
      }
      resolvedSourceThreadId = sourceAgent.threadId;
      resolvedSourceTaskKey = sourceAgent.taskKey || null;
      if (resolvedSourceTaskKey) {
        savedSourceTask = this.taskStore.get(resolvedSourceTaskKey);
      }
    } else if (rawSourceThreadId !== undefined && rawSourceThreadId !== null) {
      const threadCheck = validateThreadId(rawSourceThreadId);
      if (!threadCheck.ok) {
        return threadCheck;
      }
      resolvedSourceThreadId = threadCheck.threadId;
      const mappedId = this.threadToAgent.get(resolvedSourceThreadId);
      if (mappedId) {
        sourceAgent = this.agents.get(mappedId) || null;
      }
      if (sourceAgent?.taskKey) {
        savedSourceTask = this.taskStore.get(sourceAgent.taskKey);
        resolvedSourceTaskKey = sourceAgent.taskKey;
      }
    } else if (sourceTaskKey !== undefined && sourceTaskKey !== null) {
      const srcTaskCheck = validateTaskKey(sourceTaskKey);
      if (!srcTaskCheck.ok) {
        return srcTaskCheck;
      }
      resolvedSourceTaskKey = srcTaskCheck.taskKey;
      sourceAgent = this._findInMemoryAgentByTaskKey(resolvedSourceTaskKey);
      savedSourceTask = this.taskStore.get(resolvedSourceTaskKey);
      const savedSrcCp = this.taskStore.getCheckpointByTaskKey(resolvedSourceTaskKey);
      resolvedSourceThreadId = sourceAgent?.threadId || savedSourceTask?.threadId || savedSrcCp?.threadId || null;
      if (!resolvedSourceThreadId) {
        return {
          ok: false,
          errorCode: 'TASK_NOT_FOUND',
          error: `No saved thread found for sourceTaskKey "${resolvedSourceTaskKey}".`,
        };
      }
    } else {
      return {
        ok: false,
        errorCode: 'MISSING_SOURCE',
        error: 'One of sourceAgentId, sourceThreadId, or sourceTaskKey is required.',
      };
    }

    if (sourceAgent?.ephemeral === true) {
      return {
        ok: false,
        errorCode: 'EPHEMERAL_SOURCE_THREAD',
        error: 'Cannot fork an ephemeral thread; spawn the source thread with ephemeral=false first.',
      };
    }

    if (sourceAgent && ACTIVE_AGENT_STATES.has(sourceAgent.state) && !validBeforeTurnId) {
      return {
        ok: false,
        errorCode: 'SOURCE_THREAD_BUSY',
        error: `Source agent "${sourceAgent.agentId}" is currently ${sourceAgent.state}. Wait for completion or interrupt before forking (or specify beforeTurnId).`,
      };
    }

    if (validTaskKey && resolvedSourceTaskKey && validTaskKey === resolvedSourceTaskKey && !resetTask) {
      return {
        ok: false,
        errorCode: 'INVALID_TASK_KEY',
        error: `Fork taskKey "${validTaskKey}" matches sourceTaskKey. Choose a distinct taskKey or set resetTask=true to reassign it.`,
      };
    }

    const hasPrompt = prompt !== undefined && prompt !== null;
    if (hasPrompt && (typeof prompt !== 'string' || !prompt.trim())) {
      return { ok: false, errorCode: 'INVALID_PROMPT', error: 'prompt must be a non-empty string when provided.' };
    }

    let cwdCheck = null;
    if (cwd !== undefined) {
      cwdCheck = validateWorkspaceCwd(cwd, this.env);
      if (!cwdCheck.ok) {
        return cwdCheck;
      }
    }

    const selectedProfile = profile === undefined || profile === null ? 'balanced' : profile;
    const hasExplicitModelOrProfile = (model !== undefined && model !== null) || (profile !== undefined && profile !== null);
    const hasExplicitMode = mode !== undefined && mode !== null;

    const precheck = selectModelAndEffort({
      model,
      profile: selectedProfile,
      reasoningEffort,
      mode,
      liveModels: null,
      strictEffortWhenUnverified: false,
      env: this.env,
    });
    if (!precheck.ok) {
      return precheck;
    }

    const earlySourceCheckpoint = this.taskStore.getCheckpointByThreadId(resolvedSourceThreadId);
    const earlyForkCwd = cwdCheck?.cwd || sourceAgent?.cwd || earlySourceCheckpoint?.cwd || savedSourceTask?.cwd || null;
    const earlyForkMode = hasExplicitMode
      ? precheck.mode
      : pickStrictestMode(sourceAgent?.mode, earlySourceCheckpoint?.mode, savedSourceTask?.mode);
    const op = this._reserveOperation({
      cwd: earlyForkCwd,
      mode: earlyForkMode,
      taskKey: validTaskKey || null,
      requestId: requestId || null,
    });
    if (!op.ok) {
      return op.error;
    }

    try {
      const work = await this._prepareWork(authSync, shutdownEpoch);
      const failure = this._dispatchError(work, authSync, shutdownEpoch);
      if (failure) return failure;
      const { client, liveModels } = work;

      let explicitResolved = null;
      if (hasExplicitModelOrProfile) {
        explicitResolved = selectModelAndEffort({
          model,
          profile: selectedProfile,
          reasoningEffort,
          mode,
          liveModels,
          env: this.env,
        });
        if (!explicitResolved.ok) {
          return explicitResolved;
        }
      }

      const savedSourceCheckpoint = this.taskStore.getCheckpointByThreadId(resolvedSourceThreadId);
      const prevAuthFp = sourceAgent?.authFingerprint || savedSourceCheckpoint?.authFingerprint || savedSourceTask?.authFingerprint || null;
      const currentAuthFp = authSync.authFingerprint;
      const authSwitched = resolveAuthRelation(prevAuthFp, this._authBinding(currentAuthFp)) === 'different';
      const sourceTaskMatches = Boolean(savedSourceTask && savedSourceTask.threadId === resolvedSourceThreadId);
      const sourceCheckpointMatches = Boolean(savedSourceCheckpoint && savedSourceCheckpoint.threadId === resolvedSourceThreadId);
      const matchingSourceAgent = (sourceAgent && sourceAgent.threadId === resolvedSourceThreadId) ? sourceAgent : null;
      const matchingSourceCheckpoint = sourceCheckpointMatches ? savedSourceCheckpoint : null;
      const matchingSourceTask = sourceTaskMatches ? savedSourceTask : null;
      const hasDurableContext = Boolean(
        sourceTaskMatches
        || sourceCheckpointMatches
        || (sourceAgent && !sourceAgent.ephemeral && sourceAgent.threadId === resolvedSourceThreadId),
      );
      const effectiveSourceCheckpoint = savedSourceCheckpoint || (sourceAgent ? {
        taskKey: sourceAgent.taskKey,
        role: sourceAgent.role,
        lastSummary: sourceAgent.lastSummary || sourceAgent.lastMessagePreview,
        lastPlan: sourceAgent.lastPlan,
        lastFileChanges: sourceAgent.cumulativeFileChanges,
        completedTurnCount: sourceAgent.completedTurnCount,
      } : null);

      const knownForkModel = explicitResolved
        ? explicitResolved.model
        : this._pickNonRetiredCandidate([
          matchingSourceAgent?.model,
          matchingSourceTask?.model,
          matchingSourceCheckpoint?.model,
        ]);

      let forkRes;
      try {
        this._advanceWorkEpoch();
        forkRes = await client.forkThread({
          threadId: resolvedSourceThreadId,
          cwd: cwdCheck?.cwd || null,
          model: knownForkModel || null,
          sandbox: hasExplicitMode ? precheck.sandbox : null,
          approvalPolicy: 'never',
          developerInstructions: developerInstructions || null,
          ephemeral: Boolean(ephemeral),
          excludeTurns: true,
          lastTurnId: validLastTurnId,
          beforeTurnId: validBeforeTurnId,
        });
        if (!this._ownsClient(client, work.generation)) return this._cancelledWork(shutdownEpoch);
      } catch (err) {
        if (hasDurableContext && isRolloverEligibleFailure(err)) {
          // A13: fail closed if an explicit turn boundary was requested.
          if (validBeforeTurnId || validLastTurnId) {
            return {
              ok: false,
              errorCode: 'FORK_ROLLOVER_RANGE_UNSUPPORTED',
              error: `Cannot roll over cross-account fork with explicit turn boundary (${validBeforeTurnId ? `beforeTurnId=${validBeforeTurnId}` : `lastTurnId=${validLastTurnId}`}).`,
              parentThreadId: resolvedSourceThreadId,
              authReloaded: Boolean(authSync.authReloaded),
            };
          }
          if (allowAccountRollover === false) {
            return {
              ok: false,
              errorCode: 'ACCOUNT_ROLLOVER_DISABLED',
              error: `Cross-account rollover disabled while forking thread "${resolvedSourceThreadId}": ${safeError(err)}`,
              parentThreadId: resolvedSourceThreadId,
              authReloaded: Boolean(authSync.authReloaded),
            };
          }
          const rolloverCwdRaw = cwdCheck?.cwd || sourceAgent?.cwd || savedSourceTask?.cwd || savedSourceCheckpoint?.cwd || process.cwd();
          const rolloverCwdCheck = validateWorkspaceCwd(rolloverCwdRaw, this.env);
          if (!rolloverCwdCheck.ok) {
            return rolloverCwdCheck;
          }
          const rolloverModeInput = hasExplicitMode
            ? mode
            : (pickStrictestMode(matchingSourceAgent?.mode, matchingSourceCheckpoint?.mode, matchingSourceTask?.mode) || 'rw');
          const rolloverResolved = this._resolveModelAndEffortFromSources({
            sources: [matchingSourceAgent, matchingSourceCheckpoint, matchingSourceTask],
            hasExplicitModelOrProfile,
            model,
            profile: selectedProfile,
            reasoningEffort,
            mode: rolloverModeInput,
            liveModels,
          });
          if (!rolloverResolved.ok) {
            return rolloverResolved;
          }
          const rolloverBusy = op.update({ cwd: rolloverCwdCheck.cwd, mode: rolloverResolved.mode });
          if (rolloverBusy) {
            return rolloverBusy;
          }
          const agentRole = role || (sourceAgent?.role ? `${sourceAgent.role}-fork` : 'gpt-fork');
          const rolloverReason = authSwitched ? 'account_switch_fork_failed' : 'cross_account_thread_rejected';
          return await this._rolloverToNewThread({
            existingAgent: null,
            previousThreadId: resolvedSourceThreadId,
            parentThreadId: resolvedSourceThreadId,
            forked: true,
            isInitialForkOperation: true,
            forkedFromTaskKey: resolvedSourceTaskKey || null,
            taskKey: validTaskKey || null,
            requestId,
            role: agentRole,
            cwd: rolloverCwdCheck.cwd,
            resolved: rolloverResolved,
            developerInstructions,
            ephemeral: Boolean(ephemeral),
            files,
            images,
            outputSchema,
            savedCheckpoint: effectiveSourceCheckpoint,
            rawTurnPrompt: hasPrompt ? prompt.trim() : null,
            effectiveNewPrompt: hasPrompt ? prompt.trim() : null,
            resumedFromCheckpoint: false,
            resumeCheckpoint: false,
            rolloverReason,
            allowTaskRebind: Boolean(validTaskKey && resetTask),
            authSync,
            client,
          });
        }

        return {
          ok: false,
          errorCode: 'THREAD_FORK_FAILED',
          error: safeError(err),
          parentThreadId: resolvedSourceThreadId,
        };
      }

      const forkedThreadId = forkRes?.thread?.id;
      if (!forkedThreadId) {
        return {
          ok: false,
          errorCode: 'THREAD_FORK_FAILED',
          error: 'codex app-server did not return forked thread.id.',
          parentThreadId: resolvedSourceThreadId,
        };
      }

      const finalCwdRaw = cwdCheck?.cwd
        || forkRes?.cwd
        || forkRes?.thread?.cwd
        || sourceAgent?.cwd
        || savedSourceTask?.cwd
        || savedSourceCheckpoint?.cwd
        || process.cwd();
      const finalCwdCheck = validateWorkspaceCwd(finalCwdRaw, this.env);
      if (!finalCwdCheck.ok) {
        return finalCwdCheck;
      }

      const remoteForkMode = sandboxPolicyToMode(forkRes?.sandbox) || null;
      const remoteForkRawModel = extractServerRawModel(forkRes);
      const remoteForkAppliedModel = normalizeServerAppliedModel(remoteForkRawModel, this.env);
      const localForkMode = pickStrictestMode(
        matchingSourceAgent?.mode,
        matchingSourceCheckpoint?.mode,
        matchingSourceTask?.mode,
      );
      const resolvedModeInput = hasExplicitMode
        ? mode
        : (pickStrictestMode(localForkMode, remoteForkMode) || 'rw');
      const resolved = this._resolveModelAndEffortFromSources({
        sources: [
          matchingSourceAgent,
          matchingSourceCheckpoint,
          matchingSourceTask,
          ...(forkRes?.thread ? [{ ...forkRes.thread, isRemote: true }] : []),
          ...(forkRes ? [{ ...forkRes, isRemote: true }] : []),
        ],
        hasExplicitModelOrProfile,
        model,
        profile: selectedProfile,
        reasoningEffort,
        mode: resolvedModeInput,
        liveModels,
        remoteAppliedModel: remoteForkAppliedModel,
      });
      if (!resolved.ok) {
        return resolved;
      }

      const busyErr = op.update({ cwd: finalCwdCheck.cwd, mode: resolved.mode });
      if (busyErr) {
        return busyErr;
      }

      let input = null;
      if (hasPrompt) {
        try {
          input = buildContextUserInput({ env: this.env, prompt, cwd: finalCwdCheck.cwd, files, images });
        } catch (err) {
          return { ok: false, errorCode: 'INVALID_ATTACHMENT', error: safeError(err) };
        }
      }

      const hasTurnRangeCutoff = Boolean(validBeforeTurnId || validLastTurnId);
      const agentId = `gpt_${randomUUID().slice(0, 8)}`;
      const agentRole = role || (sourceAgent?.role ? `${sourceAgent.role}-fork` : 'gpt-fork');
      const agent = {
        agentId,
        requestId: requestId || null,
        role: agentRole,
        cwd: finalCwdCheck.cwd,
        mode: resolved.mode,
        appliedTurnMode: remoteForkMode,
        appliedTurnModel: remoteForkRawModel,
        sandbox: resolved.sandbox,
        model: resolved.model,
        profile: resolved.profile,
        reasoningEffort: resolved.reasoningEffort,
        developerInstructions: developerInstructions || null,
        ephemeral: Boolean(ephemeral),
        resumed: false,
        forked: true,
        rolledOver: false,
        rolloverReason: null,
        taskKey: validTaskKey || null,
        parentThreadId: resolvedSourceThreadId,
        previousThreadId: null,
        forkedFromTaskKey: resolvedSourceTaskKey || null,
        clientGeneration: this._currentClientGeneration(client),
        authFingerprint: currentAuthFp,
        threadId: forkedThreadId,
        state: hasPrompt ? 'running' : 'completed',
        activeTurnId: null,
        lastTurnId: null,
        turns: new Map(),
        events: [],
        pendingUserInput: null,
        lastMessagePreview: '',
        // G12: never copy post-cutoff summary/plan/fileChanges when forking at an explicit turn boundary.
        lastSummary: hasTurnRangeCutoff ? null : redactSensitiveText(sourceAgent?.lastSummary || savedSourceCheckpoint?.lastSummary || null),
        lastPlan: hasTurnRangeCutoff ? null : redactSensitiveText(sourceAgent?.lastPlan || savedSourceCheckpoint?.lastPlan || null),
        cumulativeFileChanges: hasTurnRangeCutoff ? [] : (sourceAgent?.cumulativeFileChanges ? [...sourceAgent.cumulativeFileChanges] : []),
        completedTurnCount: 0,
        currentTurnPrompt: hasPrompt ? prompt.trim() : null,
        interruptedPrompt: null,
        lastError: null,
        lastErrorCode: null,
        quotaExhausted: false,
        quotaResetsAt: null,
        retryAfterSec: null,
        checkpointSavedAt: null,
        checkpointThreadId: null,
        lastCheckpointError: null,
        lastTaskBindingError: null,
        tokenUsage: null,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };

      this.agents.set(agentId, agent);
      this.threadToAgent.set(forkedThreadId, agentId);
      if (!hasPrompt) {
        const persistRes = this._persistTaskBinding(agent, { allowRebind: Boolean(validTaskKey && resetTask) });
        if (!persistRes.ok) {
          this._cleanupOrphanAgent(agent);
          return {
            ok: false,
            errorCode: persistRes.errorCode,
            error: persistRes.error,
            parentThreadId: resolvedSourceThreadId,
            ...(validTaskKey ? { taskKey: validTaskKey } : {}),
          };
        }
        if (validTaskKey && resetTask) {
          this._detachTaskKeyFromOtherAgents(validTaskKey, agentId);
        }
      }
      this._recordEvent(agent, 'agent_forked', `Forked ${forkedThreadId} from ${resolvedSourceThreadId} (${resolved.model}, ${resolved.sandbox}) in ${finalCwdCheck.cwd}`);

      if (!hasPrompt) {
        return {
          ok: true,
          deduplicated: false,
          resumed: false,
          forked: true,
          rolledOver: false,
          authReloaded: Boolean(authSync.authReloaded),
          authReloadDeferred: Boolean(authSync.deferred),
          authFingerprint: currentAuthFp,
          agentId: agent.agentId,
          threadId: agent.threadId,
          parentThreadId: agent.parentThreadId,
          previousThreadId: null,
          sourceTaskKey: agent.forkedFromTaskKey,
          taskKey: agent.taskKey,
          turnId: null,
          state: 'completed',
          cwd: agent.cwd,
          mode: agent.mode,
          model: agent.model,
          reasoningEffort: agent.reasoningEffort,
          ephemeral: agent.ephemeral,
          cursor: this.globalSeq,
        };
      }

      // A14: provide controlled rolloverFallback on initial startTurn for forkAgent.
      return await this._startInitialOrResumedTurn({
        agent,
        client,
        input,
        rawPrompt: prompt.trim(),
        effort: resolved.reasoningEffort,
        outputSchema,
        resumed: false,
        forked: true,
        rolledOver: false,
        authReloaded: Boolean(authSync.authReloaded),
        authReloadDeferred: Boolean(authSync.deferred),
        resumedFromCheckpoint: false,
        targetAuthFingerprint: currentAuthFp,
        allowTaskRebind: Boolean(validTaskKey && resetTask),
        rolloverFallback: hasDurableContext
          ? {
            allowAccountRollover,
            authSwitched,
            forked: true,
            isNewForkChild: true,
            allowTaskRebind: Boolean(validTaskKey && resetTask),
            sourceThreadId: resolvedSourceThreadId,
            validBeforeTurnId,
            validLastTurnId,
            savedCheckpoint: effectiveSourceCheckpoint,
            resolved,
            files,
            images,
            developerInstructions,
            explicitPrompt: prompt.trim(),
            resumeCheckpoint: false,
            authSync,
          }
          : null,
      });
    } finally {
      op.release();
    }
  }

  async _startInitialOrResumedTurn({
    agent,
    client,
    input,
    rawPrompt = null,
    effort,
    outputSchema,
    resumed,
    forked = false,
    rolledOver = false,
    rolloverReason = null,
    previousThreadId = null,
    authReloaded = false,
    authReloadDeferred = false,
    resumedFromCheckpoint = false,
    rolloverFallback = null,
    cleanupPreviousCheckpointId = null,
    prevAgentSnapshot = null,
    targetAuthFingerprint = null,
    allowTaskRebind = false,
  }) {
    // A08 / G11: set pre-turn running state and target fingerprint BEFORE awaiting startTurn,
    // so fast same-chunk terminal notifications are never overwritten and save up-to-date metadata.
    const startSeqBefore = this.globalSeq;
    const attemptedMode = agent.mode;
    const attemptedSandbox = agent.sandbox;
    const attemptedModel = agent.model;
    const attemptedEffort = effort;
    const attemptedInterruptedPromptTruncated = Boolean(agent.interruptedPromptTruncated);
    const preCallSnapshot = prevAgentSnapshot || {
      state: agent.state,
      mode: agent.mode,
      sandbox: agent.sandbox,
      appliedTurnMode: agent.appliedTurnMode,
      appliedTurnModel: agent.appliedTurnModel || null,
      model: agent.model,
      profile: agent.profile,
      reasoningEffort: agent.reasoningEffort,
      authFingerprint: agent.authFingerprint,
      lastError: agent.lastError,
      lastErrorCode: agent.lastErrorCode,
      quotaExhausted: agent.quotaExhausted,
      quotaResetsAt: agent.quotaResetsAt,
      retryAfterSec: agent.retryAfterSec,
      currentTurnPrompt: agent.currentTurnPrompt,
      interruptedPrompt: agent.interruptedPrompt,
      interruptedPromptTruncated: Boolean(agent.interruptedPromptTruncated),
    };
    // A failed turn cannot undo a successful thread/resume or thread/start on the server.
    const restoreLocalState = () => {
      const { appliedTurnModel, appliedTurnMode } = agent;
      Object.assign(agent, preCallSnapshot, { appliedTurnModel, appliedTurnMode });
    };

    if (rawPrompt) {
      agent.currentTurnPrompt = rawPrompt;
    }
    if (targetAuthFingerprint) {
      agent.authFingerprint = targetAuthFingerprint;
    }
    agent.state = 'running';
    agent.lastError = null;
    agent.lastErrorCode = null;
    agent.quotaExhausted = false;
    agent.quotaResetsAt = null;
    agent.retryAfterSec = null;

    // G02: force explicit sandboxPolicy on every disk resume or when effective mode differs from server-applied turn mode.
    const needsExplicitSandboxPolicy = Boolean(
      resumed
      || resumedFromCheckpoint
      || agent.mode !== agent.appliedTurnMode,
    );
    const needsExplicitTurnModel = Boolean(
      resumed
      || resumedFromCheckpoint
      || !agent.appliedTurnModel
      || agent.model !== agent.appliedTurnModel
      || isRetiredModel(agent.appliedTurnModel, this.env),
    );

    let turnRes;
    try {
      this._advanceWorkEpoch();
      turnRes = await client.startTurn({
        threadId: agent.threadId,
        input,
        effort,
        outputSchema,
        sandboxPolicy: needsExplicitSandboxPolicy ? TURN_SANDBOX_POLICY_BY_MODE[agent.mode] : null,
        model: needsExplicitTurnModel ? agent.model : null,
      });
    } catch (err) {
      if (rolloverFallback && !rolledOver && isRolloverEligibleFailure(err)) {
        // A13: fail closed on explicit fork turn range.
        if (rolloverFallback.forked && (rolloverFallback.validBeforeTurnId || rolloverFallback.validLastTurnId)) {
          if (rolloverFallback.isNewForkChild) {
            this._cleanupOrphanAgent(agent);
          } else {
            restoreLocalState();
            if (ACTIVE_AGENT_STATES.has(agent.state)) agent.state = 'failed';
          }
          return {
            ok: false,
            errorCode: 'FORK_ROLLOVER_RANGE_UNSUPPORTED',
            error: `Cannot roll over cross-account fork with explicit turn boundary (${rolloverFallback.validBeforeTurnId ? `beforeTurnId=${rolloverFallback.validBeforeTurnId}` : `lastTurnId=${rolloverFallback.validLastTurnId}`}).`,
            parentThreadId: rolloverFallback.sourceThreadId || agent.parentThreadId || null,
            authReloaded: Boolean(authReloaded),
          };
        }

        if (rolloverFallback.allowAccountRollover === false) {
          if (rolloverFallback.isNewForkChild) {
            this._cleanupOrphanAgent(agent);
          } else {
            restoreLocalState();
            if (ACTIVE_AGENT_STATES.has(agent.state)) agent.state = 'failed';
          }
          return {
            ok: false,
            errorCode: 'ACCOUNT_ROLLOVER_DISABLED',
            error: `Cross-account rollover disabled after turn/start failed: ${safeError(err)}`,
            agentId: agent.agentId,
            threadId: agent.threadId,
            ...(agent.taskKey ? { taskKey: agent.taskKey } : {}),
            authReloaded: Boolean(authReloaded),
          };
        }

        // A15: guard rollover itself so a thrown/failed startThread never leaks a phantom 'running' agent.
        const originalThreadId = agent.threadId;
        try {
          const rolloverRes = await this._rolloverToNewThread({
            existingAgent: agent,
            previousThreadId: rolloverFallback.sourceThreadId || agent.threadId,
            parentThreadId: rolloverFallback.sourceThreadId || agent.parentThreadId || null,
            forked: Boolean(rolloverFallback.forked || agent.forked),
            isInitialForkOperation: Boolean(rolloverFallback.isNewForkChild),
            forkedFromTaskKey: agent.forkedFromTaskKey || null,
            taskKey: agent.taskKey || null,
            requestId: agent.requestId || null,
            role: agent.role,
            cwd: agent.cwd,
            resolved: rolloverFallback.resolved,
            developerInstructions: rolloverFallback.developerInstructions,
            ephemeral: Boolean(agent.ephemeral),
            files: rolloverFallback.files,
            images: rolloverFallback.images,
            outputSchema,
            savedCheckpoint: rolloverFallback.savedCheckpoint,
            rawTurnPrompt: rawPrompt,
            effectiveNewPrompt: rolloverFallback.explicitPrompt,
            resumedFromCheckpoint,
            resumeCheckpoint: rolloverFallback.resumeCheckpoint !== false,
            rolloverReason: rolloverFallback.forked
              ? (rolloverFallback.authSwitched ? 'account_switch_fork_failed' : 'cross_account_thread_rejected')
              : (rolloverFallback.authSwitched ? 'account_switch_resume_failed' : 'cross_account_thread_rejected'),
            allowTaskRebind: Boolean(rolloverFallback.allowTaskRebind),
            authSync: rolloverFallback.authSync,
            client,
          });
          if (!rolloverRes?.ok) {
            if (rolloverFallback.isNewForkChild) {
              this._cleanupOrphanAgent(agent);
            } else if (agent.threadId === originalThreadId) {
              restoreLocalState();
              if (rolloverRes?.errorCode === 'ROLLOVER_FAILED') {
                recordRolloverFailure(agent, rolloverRes.error);
              } else {
                if (ACTIVE_AGENT_STATES.has(agent.state)) agent.state = 'failed';
                agent.activeTurnId = null;
                agent.pendingUserInput = null;
                agent.lastError ||= redactSensitiveText(rolloverRes?.error) || safeError(err);
              }
            }
          }
          return rolloverRes;
        } catch (rolloverErr) {
          if (rolloverFallback.isNewForkChild) {
            this._cleanupOrphanAgent(agent);
          } else {
            if (agent.threadId === originalThreadId) restoreLocalState();
            recordRolloverFailure(agent, safeError(rolloverErr));
          }
          return {
            ok: false,
            errorCode: 'ROLLOVER_FAILED',
            error: `Account rollover failed: ${safeError(rolloverErr)}`,
            agentId: agent.agentId,
            threadId: agent.threadId,
            ...(agent.taskKey ? { taskKey: agent.taskKey } : {}),
          };
        }
      }

      restoreLocalState();
      const checkpointMode = isStricterMode(preCallSnapshot.mode, attemptedMode)
        ? preCallSnapshot.mode
        : attemptedMode;
      agent.mode = checkpointMode;
      agent.sandbox = SANDBOX_BY_MODE[checkpointMode] || attemptedSandbox;
      agent.interruptedPromptTruncated = attemptedInterruptedPromptTruncated;
      if (rawPrompt) {
        agent.currentTurnPrompt = rawPrompt;
      }
      agent.state = 'failed';
      agent.activeTurnId = null;
      agent.pendingUserInput = null;
      agent.lastError = safeError(err);
      agent.lastErrorCode = null;
      agent.quotaExhausted = false;
      agent.quotaResetsAt = null;
      agent.retryAfterSec = null;
      this._applyErrorClassification(agent, err, 'TURN_START_FAILED');
      const cpResult = this._saveAgentCheckpoint(agent, {
        state: 'failed',
        mode: checkpointMode,
        model: attemptedModel,
        reasoningEffort: attemptedEffort,
        interruptedPromptTruncatedOverride: attemptedInterruptedPromptTruncated,
      });
      if (cpResult.saved && cleanupPreviousCheckpointId) {
        try {
          this.taskStore.removeCheckpoint(cleanupPreviousCheckpointId);
        } catch (cleanErr) {
          this._recordEvent(agent, 'checkpoint_cleanup_failed', safeError(cleanErr));
        }
      }
      this._recordEvent(agent, 'turn_start_failed', safeError(err), {
        errorCode: agent.lastErrorCode,
        quotaExhausted: Boolean(agent.quotaExhausted),
        quotaResetsAt: agent.quotaResetsAt,
      });
      return {
        ok: false,
        errorCode: agent.lastErrorCode || 'TURN_START_FAILED',
        error: safeError(err),
        agentId: agent.agentId,
        threadId: agent.threadId,
        ...(agent.taskKey ? { taskKey: agent.taskKey } : {}),
        quotaExhausted: Boolean(agent.quotaExhausted),
        quotaResetsAt: agent.quotaResetsAt || null,
        retryAfterSec: agent.retryAfterSec ?? null,
        checkpointSaved: Boolean(cpResult.saved),
        checkpointSavedAt: cpResult.saved ? cpResult.checkpoint.checkpointSavedAt : null,
        ...(cpResult.error ? { checkpointSaveError: cpResult.error } : {}),
      };
    }

    // G10: post-startTurn bookkeeping & local cleanup run OUTSIDE startTurn's error catch so an already-accepted remote turn is never flipped to failed.
    agent.appliedTurnMode = agent.mode;
    agent.appliedTurnModel = agent.model;
    if (targetAuthFingerprint) {
      agent.authFingerprint = targetAuthFingerprint;
    }

    const turnId = turnRes?.turn?.id || null;
    const existingTurn = turnId ? agent.turns.get(turnId) : null;
    const alreadyProgressed = Boolean(
      (existingTurn && existingTurn.status !== 'inProgress')
      || (this.globalSeq > startSeqBefore && (TERMINAL_TURN_STATES.has(agent.state) || agent.state === 'waiting_input')),
    );

    if (turnId && !existingTurn) {
      if (!alreadyProgressed) {
        agent.activeTurnId = turnId;
      }
      agent.lastTurnId = turnId;
      retainTurn(agent, turnId, {
        turnId,
        status: turnRes?.turn?.status || 'inProgress',
        text: '',
        deltaBuffer: '',
        plan: '',
        commands: [],
        fileChanges: [],
        error: null,
        errorCode: null,
        quotaExhausted: false,
        startedAt: nowIso(),
        completedAt: null,
      });
    }

    const bindingRes = this._persistTaskBinding(agent, { allowRebind: Boolean(allowTaskRebind) });
    if (allowTaskRebind && bindingRes.ok && agent.taskKey) {
      this._detachTaskKeyFromOtherAgents(agent.taskKey, agent.agentId);
    }
    let checkpointCleanupError = null;
    if (cleanupPreviousCheckpointId) {
      // W3-G10: verify checkpoint belongs to THIS new threadId before ever removing the previous thread's checkpoint.
      let newCheckpointReady = Boolean(agent.checkpointSavedAt && agent.checkpointThreadId === agent.threadId);
      if (!newCheckpointReady) {
        const cpNew = this._saveAgentCheckpoint(agent, {
          state: agent.state,
          interruptedPromptOverride: agent.state === 'completed' && !agent.quotaExhausted ? null : rawPrompt,
        });
        newCheckpointReady = Boolean(cpNew.ok && cpNew.saved && agent.checkpointThreadId === agent.threadId);
        if (!cpNew.ok && !cpNew.skipped) {
          checkpointCleanupError = cpNew.error;
          this._recordEvent(agent, 'checkpoint_cleanup_failed', `Skipped removing old checkpoint ${cleanupPreviousCheckpointId}: ${cpNew.error}`);
        }
      }
      if (newCheckpointReady) {
        try {
          this.taskStore.removeCheckpoint(cleanupPreviousCheckpointId);
        } catch (cleanErr) {
          checkpointCleanupError = safeError(cleanErr);
          this._recordEvent(agent, 'checkpoint_cleanup_failed', checkpointCleanupError);
        }
      }
    }

    return {
      ok: true,
      deduplicated: false,
      resumed,
      forked,
      rolledOver: Boolean(rolledOver),
      ...(rolloverReason ? { rolloverReason } : {}),
      previousThreadId: previousThreadId || agent.previousThreadId || null,
      authReloaded: Boolean(authReloaded),
      authReloadDeferred: Boolean(authReloadDeferred),
      authFingerprint: agent.authFingerprint || this._activeAuthFingerprint(),
      resumedFromCheckpoint: Boolean(resumedFromCheckpoint),
      agentId: agent.agentId,
      threadId: agent.threadId,
      parentThreadId: agent.parentThreadId || null,
      ...(agent.forkedFromTaskKey ? { sourceTaskKey: agent.forkedFromTaskKey } : {}),
      taskKey: agent.taskKey || null,
      turnId: agent.activeTurnId || agent.lastTurnId,
      state: agent.state,
      cwd: agent.cwd,
      mode: agent.mode,
      model: agent.model,
      reasoningEffort: agent.reasoningEffort,
      ephemeral: agent.ephemeral,
      ...(!bindingRes.ok ? { taskBindingSaved: false, taskBindingErrorCode: bindingRes.errorCode, taskBindingError: bindingRes.error } : {}),
      ...(checkpointCleanupError ? { checkpointCleanupError } : {}),
      cursor: this.globalSeq,
    };
  }

  /**
   * Inject mid-turn guidance via `turn/steer` (or answer `waiting_input` if paused).
   */
  async steerAgent({ agentId, message, answers } = {}) {
    const agent = this.agents.get(agentId);
    if (!agent) {
      return { ok: false, errorCode: 'AGENT_NOT_FOUND', error: `Unknown agentId: ${agentId}` };
    }
    if (agent.state === 'waiting_input' && agent.pendingUserInput) {
      return this._answerPendingUserInput(agent, { prompt: message, answers });
    }
    if (agent.state !== 'running' || !agent.activeTurnId) {
      return {
        ok: false,
        errorCode: 'AGENT_NOT_RUNNING',
        error: `Agent "${agentId}" is in state "${agent.state}". Use gpt_followup for a new turn on completed/interrupted agents.`,
      };
    }
    if (typeof message !== 'string' || !message.trim()) {
      return { ok: false, errorCode: 'INVALID_MESSAGE', error: 'message must be a non-empty string.' };
    }

    const client = this._ensureClient();
    this._advanceWorkEpoch();
    const { threadId, activeTurnId: expectedTurnId } = agent;
    await client.steerTurn({
      threadId,
      expectedTurnId,
      input: [{ type: 'text', text: message.trim(), text_elements: [] }],
    });
    this._recordEvent(agent, 'turn_steered', redactSensitiveText(message.trim()).slice(0, 200), null, expectedTurnId);
    return {
      ok: true,
      agentId,
      threadId,
      turnId: expectedTurnId,
      state: agent.state,
      cursor: this.globalSeq,
    };
  }

  async _answerPendingUserInput(agent, { prompt, answers } = {}) {
    const pending = agent.pendingUserInput;
    if (!pending) {
      return { ok: false, errorCode: 'NO_PENDING_INPUT', error: `Agent "${agent.agentId}" is not waiting on user input.` };
    }
    const client = this._ensureClient();
    const responsePayload = formatUserInputAnswers(pending.questions, answers, prompt);
    this._advanceWorkEpoch();
    const sent = client.respondSuccess(pending.rpcId, responsePayload);
    if (!sent) {
      return { ok: false, errorCode: 'APP_SERVER_NOT_RUNNING', error: 'Cannot respond: app-server process is not running.' };
    }
    agent.pendingUserInput = null;
    agent.state = 'running';
    this._recordEvent(agent, 'user_input_answered', 'Submitted user input answers');
    return {
      ok: true,
      agentId: agent.agentId,
      threadId: agent.threadId,
      turnId: agent.activeTurnId || agent.lastTurnId,
      state: agent.state,
      resumedFromInput: true,
      cursor: this.globalSeq,
    };
  }

  /**
   * Continue an existing persistent agent thread with a follow-up turn (or resolve pending user input),
   * resume from a persisted quota/interruption checkpoint without re-supplying prompt,
   * or hot-reload and roll over across background account switches.
   */
  async followupAgent(params = {}) {
    try {
      return await this._followupAgentInternal(params);
    } catch (err) {
      const tsErr = classifyTaskStoreError(err);
      if (tsErr) return { ok: false, ...tsErr };
      throw err;
    }
  }

  async _followupAgentInternal(params = {}) {
    const {
      agentId,
      threadId,
      taskKey,
      prompt,
      cwd,
      model,
      mode,
      files = [],
      images = [],
      effort,
      reasoningEffort,
      answers,
      outputSchema,
      reloadAuth = false,
      resumeCheckpoint = true,
      allowAccountRollover = true,
    } = params;

    if (cwd !== undefined) {
      const checked = validateWorkspaceCwd(cwd, this.env);
      if (!checked.ok) return checked;
    }
    if (params.reloadAuth !== undefined && typeof params.reloadAuth !== 'boolean') {
      return { ok: false, errorCode: 'INVALID_PARAM', error: 'reloadAuth must be a boolean.' };
    }
    if (params.resumeCheckpoint !== undefined && typeof params.resumeCheckpoint !== 'boolean') {
      return { ok: false, errorCode: 'INVALID_PARAM', error: 'resumeCheckpoint must be a boolean.' };
    }
    if (params.allowAccountRollover !== undefined && typeof params.allowAccountRollover !== 'boolean') {
      return { ok: false, errorCode: 'INVALID_PARAM', error: 'allowAccountRollover must be a boolean.' };
    }

    const shutdownEpoch = this._shutdownEpoch;
    const authSync = await this._syncAuthState({ reloadAuth });
    if (this._shuttingDown || this._shutdownEpoch !== shutdownEpoch) {
      return this._appServerNotRunning();
    }
    if (authSync && authSync.ok === false) {
      return {
        ok: false,
        errorCode: authSync.errorCode,
        error: authSync.error,
        ...(authSync.agentId ? { agentId: authSync.agentId } : {}),
        ...(authSync.threadId ? { threadId: authSync.threadId } : {}),
        authReloaded: false,
        authReloadDeferred: Boolean(authSync.deferred),
      };
    }
    if (authSync?.authReloaded && authSync.cleanRefresh === false) {
      return {
        ok: false,
        errorCode: 'AUTH_RELOAD_DEFERRED',
        error: 'Authentication refresh did not settle cleanly. Retry the operation.',
        authReloaded: true,
        authReloadDeferred: true,
      };
    }
    if (reloadAuth === true && authSync.deferred) {
      return {
        ok: false,
        errorCode: 'AUTH_RELOAD_DEFERRED',
        error: `Explicit reloadAuth=true deferred while ${authSync.activeAgents} active agent(s) are still running; wait for active agents to finish or call gpt_doctor({ reloadAuth: true, forceReload: true }).`,
        authReloaded: false,
        authReloadDeferred: true,
        activeAgents: authSync.activeAgents,
      };
    }

    let validTaskKey = null;
    if (taskKey !== undefined && taskKey !== null) {
      const taskCheck = validateTaskKey(taskKey);
      if (!taskCheck.ok) {
        return taskCheck;
      }
      validTaskKey = taskCheck.taskKey;
    }

    let validThreadId = null;
    if (threadId !== undefined && threadId !== null) {
      const threadCheck = validateThreadId(threadId);
      if (!threadCheck.ok) {
        return threadCheck;
      }
      validThreadId = threadCheck.threadId;
    }

    // G06: resolve in-memory agentId/threadId and ephemeral checks BEFORE touching taskStore.
    let agent = null;
    if (agentId !== undefined && agentId !== null) {
      agent = this.agents.get(agentId) || null;
      if (!agent) {
        return { ok: false, errorCode: 'AGENT_NOT_FOUND', error: `Unknown agentId: ${agentId}` };
      }
      if (validThreadId && agent.threadId !== validThreadId) {
        return {
          ok: false,
          errorCode: 'AGENT_THREAD_MISMATCH',
          error: `Agent "${agent.agentId}" belongs to thread "${agent.threadId}", not "${validThreadId}".`,
          agentId: agent.agentId,
          threadId: validThreadId,
        };
      }
    } else if (validThreadId) {
      const mappedId = this.threadToAgent.get(validThreadId);
      if (mappedId) {
        agent = this.agents.get(mappedId) || null;
      }
    } else if (validTaskKey) {
      agent = this._findInMemoryAgentByTaskKey(validTaskKey);
    }

    if (agent && agent.ephemeral === true && validTaskKey) {
      return {
        ok: false,
        errorCode: 'INVALID_EPHEMERAL',
        error: `Cannot attach persistent taskKey "${validTaskKey}" to ephemeral agent "${agent.agentId}".`,
        agentId: agent.agentId,
      };
    }

    if (agent && validTaskKey && agent.taskKey && agent.taskKey !== validTaskKey) {
      return {
        ok: false,
        errorCode: 'TASK_THREAD_MISMATCH',
        error: `Agent "${agent.agentId}" is bound to taskKey "${agent.taskKey}", not "${validTaskKey}".`,
        agentId: agent.agentId,
        threadId: agent.threadId,
        taskKey: validTaskKey,
      };
    }

    // G06 / A11: verify validTaskKey does not belong to another thread (in memory or in TaskStore) before proceeding.
    const resolvedTargetThreadId = agent ? agent.threadId : validThreadId;
    if (validTaskKey && resolvedTargetThreadId && !agent?.ephemeral) {
      const inMemByTask = this._findInMemoryAgentByTaskKey(validTaskKey);
      const savedByTask = this.taskStore.get(validTaskKey);
      const cpByTask = this.taskStore.getCheckpointByTaskKey(validTaskKey);
      if (
        (inMemByTask && inMemByTask.threadId !== resolvedTargetThreadId)
        || (savedByTask && savedByTask.threadId && savedByTask.threadId !== resolvedTargetThreadId)
        || (cpByTask && cpByTask.threadId && cpByTask.threadId !== resolvedTargetThreadId)
      ) {
        return {
          ok: false,
          errorCode: 'TASK_THREAD_MISMATCH',
          error: `taskKey "${validTaskKey}" is bound to a different thread than "${resolvedTargetThreadId}".`,
          ...(agent ? { agentId: agent.agentId } : {}),
          threadId: resolvedTargetThreadId,
          taskKey: validTaskKey,
        };
      }
    }

    if (!agent) {
      if (validThreadId) {
        return this._spawnAgentEntry({
          threadId: validThreadId,
          ...(validTaskKey ? { taskKey: validTaskKey } : {}),
          prompt,
          cwd,
          model,
          mode,
          reasoningEffort: effort ?? reasoningEffort,
          files,
          images,
          outputSchema,
          reloadAuth: false,
          resumeCheckpoint,
          allowAccountRollover,
        }, authSync, shutdownEpoch);
      }
      if (validTaskKey) {
        const saved = this.taskStore.get(validTaskKey);
        const savedCp = this.taskStore.getCheckpointByTaskKey(validTaskKey);
        const targetThreadId = saved?.threadId || savedCp?.threadId || null;
        if (!targetThreadId) {
          return {
            ok: false,
            errorCode: 'TASK_NOT_FOUND',
            error: `No saved thread found for taskKey "${validTaskKey}". Use gpt_spawn_agent with taskKey to create one.`,
          };
        }
        return this._spawnAgentEntry({
          threadId: targetThreadId,
          taskKey: validTaskKey,
          prompt,
          cwd,
          model,
          mode,
          reasoningEffort: effort ?? reasoningEffort,
          files,
          images,
          outputSchema,
          reloadAuth: false,
          resumeCheckpoint,
          allowAccountRollover,
        }, authSync, shutdownEpoch);
      }
      return { ok: false, errorCode: 'AGENT_NOT_FOUND', error: `Unknown agentId: ${agentId}` };
    }
    if (agent.state === 'closed') {
      if ((validThreadId || validTaskKey) && !agent.ephemeral) {
        return this._spawnAgentEntry({
          threadId: agent.threadId,
          ...(validTaskKey || agent.taskKey ? { taskKey: validTaskKey || agent.taskKey } : {}),
          prompt,
          cwd: cwd ?? agent.cwd,
          model,
          ...(mode !== undefined ? { mode } : {}),
          reasoningEffort: effort ?? reasoningEffort ?? agent.reasoningEffort,
          files,
          images,
          outputSchema,
          reloadAuth: false,
          resumeCheckpoint,
          allowAccountRollover,
        }, authSync, shutdownEpoch);
      }
      return { ok: false, errorCode: 'AGENT_CLOSED', error: `Agent "${agent.agentId}" is closed.` };
    }
    if (agent.state === 'waiting_input' && agent.pendingUserInput) {
      return this._answerPendingUserInput(agent, { prompt, answers });
    }
    if (agent.state === 'running') {
      return {
        ok: false,
        errorCode: 'AGENT_BUSY',
        error: `Agent "${agent.agentId}" already has turn "${agent.activeTurnId}" running. Use gpt_steer or gpt_interrupt first.`,
      };
    }

    // Strict thread-scoped checkpoint lookup (A11); ephemeral agents skip TaskStore entirely (B1).
    const savedCheckpoint = agent.ephemeral ? null : this.taskStore.getCheckpointByThreadId(agent.threadId);

    // G03: fail closed if auth reload is deferred and this agent/checkpoint is blocked by quota or auth errors.
    if (authSync.deferred && (isQuotaOrAuthBlockedRecord(agent) || isQuotaOrAuthBlockedRecord(savedCheckpoint))) {
      return {
        ok: false,
        errorCode: 'AUTH_RELOAD_DEFERRED',
        error: `Auth hot reload is deferred while ${authSync.activeAgents} active agent(s) are still running; wait for active agents to finish or call gpt_doctor({ reloadAuth: true, forceReload: true }) before resuming quota/auth-blocked agent "${agent.agentId}".`,
        authReloaded: false,
        authReloadDeferred: true,
        activeAgents: authSync.activeAgents,
        agentId: agent.agentId,
        threadId: agent.threadId,
        ...(validTaskKey || agent.taskKey ? { taskKey: validTaskKey || agent.taskKey } : {}),
      };
    }

    const explicitPromptProvided = prompt !== undefined && prompt !== null;
    let effectivePrompt = null;
    let rawTurnPrompt = null;
    let resumedFromCheckpoint = false;

    if (explicitPromptProvided) {
      if (typeof prompt !== 'string' || !prompt.trim()) {
        return { ok: false, errorCode: 'INVALID_PROMPT', error: 'prompt must be a non-empty string.' };
      }
      effectivePrompt = prompt.trim();
      rawTurnPrompt = prompt.trim();
    } else if (resumeCheckpoint !== false) {
      const candidateInterruptedPrompt = agent.interruptedPrompt
        || (agent.state !== 'completed' ? agent.currentTurnPrompt : null)
        || savedCheckpoint?.interruptedPrompt
        || null;
      const canRecover = isPromptlessRecoveryEligible(agent) || isPromptlessRecoveryEligible(savedCheckpoint);
      const promptTailTruncated = Boolean(
        agent.interruptedPromptTruncated || savedCheckpoint?.interruptedPromptTruncated,
      );
      if (canRecover && promptTailTruncated) {
        return {
          ok: false,
          errorCode: 'CHECKPOINT_PROMPT_TRUNCATED',
          error: `Persisted interruptedPrompt for thread "${agent.threadId}" was truncated at the ${MAX_INTERRUPTED_PROMPT_CHARS}-char checkpoint limit. Supply an explicit prompt to continue safely instead of running a truncated prompt.`,
          agentId: agent.agentId,
          threadId: agent.threadId,
          ...(validTaskKey || agent.taskKey ? { taskKey: validTaskKey || agent.taskKey } : {}),
          interruptedPromptTruncated: true,
        };
      }
      if (canRecover && candidateInterruptedPrompt) {
        effectivePrompt = buildCheckpointResumePrompt(candidateInterruptedPrompt, savedCheckpoint);
        rawTurnPrompt = candidateInterruptedPrompt;
        resumedFromCheckpoint = true;
      }
    }

    if (!effectivePrompt) {
      return { ok: false, errorCode: 'INVALID_PROMPT', error: 'prompt must be a non-empty string.' };
    }

    // A16: honor stricter saved checkpoint mode during promptless recovery if caller did not explicitly override mode.
    const nextMode = mode !== undefined && mode !== null
      ? mode
      : (resumedFromCheckpoint && savedCheckpoint?.mode && isStricterMode(savedCheckpoint.mode, agent.mode)
        ? savedCheckpoint.mode
        : agent.mode);
    const hasExplicitFollowupModel = model !== undefined && model !== null;
    const explicitFollowupEffort = effort ?? reasoningEffort;

    let input;
    try {
      input = buildContextUserInput({ env: this.env, prompt: effectivePrompt, cwd: agent.cwd, files, images });
    } catch (err) {
      return { ok: false, errorCode: 'INVALID_ATTACHMENT', error: safeError(err) };
    }

    const op = this._reserveOperation({
      cwd: agent.cwd,
      mode: nextMode,
      excludeAgentId: agent.agentId,
      agentId: agent.agentId,
      threadId: agent.threadId,
      taskKey: validTaskKey || agent.taskKey || null,
    });
    if (!op.ok) {
      return op.error;
    }

    try {
      const work = await this._prepareWork(authSync, shutdownEpoch);
      const failure = this._dispatchError(work, authSync, shutdownEpoch);
      if (failure) return failure;
      const { client, liveModels } = work;

      const effortCheck = this._resolveModelAndEffortFromSources({
        sources: [agent],
        hasExplicitModelOrProfile: hasExplicitFollowupModel,
        model,
        profile: agent.profile,
        reasoningEffort: explicitFollowupEffort,
        mode: nextMode,
        liveModels,
      });
      if (!effortCheck.ok) {
        return effortCheck;
      }

      const busyErr = op.update({ cwd: agent.cwd, mode: effortCheck.mode });
      if (busyErr) {
        return busyErr;
      }

      const modeChanged = effortCheck.mode !== agent.mode;
      const modelChanged = effortCheck.model !== agent.model;
      const prevAuthFp = agent.authFingerprint || savedCheckpoint?.authFingerprint || null;
      const currentAuthFp = authSync.authFingerprint;
      const authSwitched = resolveAuthRelation(prevAuthFp, this._authBinding(currentAuthFp)) === 'different';
      const hasDurableContext = !agent.ephemeral && Boolean(
        agent.taskKey
        || savedCheckpoint
        || agent.lastSummary
        || agent.lastPlan
        || (agent.cumulativeFileChanges && agent.cumulativeFileChanges.length > 0)
        || agent.interruptedPrompt
        || agent.completedTurnCount > 0,
      );

      const tryRollover = async (err) => {
        if (!hasDurableContext || !isRolloverEligibleFailure(err)) {
          return null;
        }
        if (allowAccountRollover === false) {
          return {
            ok: false,
            errorCode: 'ACCOUNT_ROLLOVER_DISABLED',
            error: `Cross-account rollover disabled for agent "${agent.agentId}" (thread "${agent.threadId}"): ${safeError(err)}`,
            agentId: agent.agentId,
            threadId: agent.threadId,
            ...(agent.taskKey || validTaskKey ? { taskKey: agent.taskKey || validTaskKey } : {}),
            authReloaded: Boolean(authSync.authReloaded),
          };
        }
        const rolloverReason = authSwitched ? 'account_switch_resume_failed' : 'cross_account_thread_rejected';
        try {
          const rolloverRes = await this._rolloverToNewThread({
            existingAgent: agent,
            previousThreadId: agent.threadId,
            parentThreadId: agent.parentThreadId || null,
            forked: Boolean(agent.forked),
            isInitialForkOperation: false,
            forkedFromTaskKey: agent.forkedFromTaskKey || null,
            taskKey: validTaskKey || agent.taskKey || null,
            requestId: agent.requestId || null,
            role: agent.role,
            cwd: agent.cwd,
            resolved: effortCheck,
            developerInstructions: agent.developerInstructions || null,
            ephemeral: false,
            files,
            images,
            outputSchema,
            savedCheckpoint,
            rawTurnPrompt,
            effectiveNewPrompt: explicitPromptProvided ? prompt.trim() : null,
            resumedFromCheckpoint,
            resumeCheckpoint,
            rolloverReason,
            authSync,
            client,
          });
          if (rolloverRes?.errorCode === 'ROLLOVER_FAILED') {
            recordRolloverFailure(agent, rolloverRes.error);
          } else if (!rolloverRes?.ok) {
            if (ACTIVE_AGENT_STATES.has(agent.state)) agent.state = 'failed';
            agent.activeTurnId = null;
            agent.pendingUserInput = null;
            agent.lastError = redactSensitiveText(rolloverRes?.error) || agent.lastError;
          }
          return rolloverRes;
        } catch (rolloverErr) {
          recordRolloverFailure(agent, safeError(rolloverErr));
          return {
            ok: false,
            errorCode: 'ROLLOVER_FAILED',
            error: `Account rollover failed: ${safeError(rolloverErr)}`,
            agentId: agent.agentId,
            threadId: agent.threadId,
            ...(agent.taskKey ? { taskKey: agent.taskKey } : {}),
          };
        }
      };

      const currentGen = this._currentClientGeneration(client);
      const needsResume = agent.clientGeneration !== currentGen;
      if (needsResume) {
        if (agent.ephemeral) {
          return {
            ok: false,
            errorCode: 'EPHEMERAL_THREAD_LOST',
            error: `Thread "${agent.threadId}" was ephemeral and cannot be resumed after app-server restart.`,
          };
        }
        let resumeRes;
        try {
          this._advanceWorkEpoch();
          resumeRes = await client.resumeThread({
            threadId: agent.threadId,
            cwd: agent.cwd,
            model: effortCheck.model,
            sandbox: SANDBOX_BY_MODE[effortCheck.mode],
            approvalPolicy: 'never',
            excludeTurns: true,
          });
          if (!this._ownsClient(client, work.generation)) return this._cancelledWork(shutdownEpoch);
        } catch (err) {
          const rolloverOutcome = await tryRollover(err);
          if (rolloverOutcome) {
            return rolloverOutcome;
          }
          return {
            ok: false,
            errorCode: 'THREAD_RESUME_FAILED',
            error: safeError(err),
            agentId: agent.agentId,
            threadId: agent.threadId,
          };
        }
        agent.clientGeneration = currentGen;
        agent.appliedTurnMode = sandboxPolicyToMode(resumeRes?.sandbox) || null;
        agent.appliedTurnModel = extractServerRawModel(resumeRes);
      }

      // G11 / A08: snapshot pre-call state, then apply target policy/model/fingerprint and merged prompt BEFORE awaiting startTurn
      // so fast same-chunk terminal notifications persist up-to-date policy and never lose prior interruptedPrompt.
      const startSeqBefore = this.globalSeq;
      const preCallSnapshot = {
        state: agent.state,
        mode: agent.mode,
        sandbox: agent.sandbox,
        appliedTurnMode: agent.appliedTurnMode,
        appliedTurnModel: agent.appliedTurnModel || null,
        model: agent.model,
        reasoningEffort: agent.reasoningEffort,
        authFingerprint: agent.authFingerprint,
        taskKey: agent.taskKey,
        lastError: agent.lastError,
        lastErrorCode: agent.lastErrorCode,
        quotaExhausted: agent.quotaExhausted,
        quotaResetsAt: agent.quotaResetsAt,
        retryAfterSec: agent.retryAfterSec,
        currentTurnPrompt: agent.currentTurnPrompt,
        interruptedPrompt: agent.interruptedPrompt,
        interruptedPromptTruncated: Boolean(agent.interruptedPromptTruncated),
      };

      const combinedMeta = resumeCheckpoint !== false
        ? combinePreservedPromptWithMeta(
          agent.interruptedPrompt || savedCheckpoint?.interruptedPrompt,
          explicitPromptProvided ? prompt.trim() : null,
          resumedFromCheckpoint,
        )
        : {
          text: rawTurnPrompt,
          tailTruncated: Boolean(typeof rawTurnPrompt === 'string' && rawTurnPrompt.length > MAX_INTERRUPTED_PROMPT_CHARS),
        };
      const combinedPromptForFailure = combinedMeta.text || rawTurnPrompt;
      const combinedPromptTailTruncated = Boolean(combinedMeta.tailTruncated);

      // G02: send explicit sandboxPolicy whenever resuming, changing mode, recovering from checkpoint, or diverging from server-applied turn mode.
      const needsExplicitSandboxPolicy = Boolean(
        needsResume
        || modeChanged
        || resumedFromCheckpoint
        || effortCheck.mode !== preCallSnapshot.appliedTurnMode,
      );
      const effectiveAppliedModel = agent.appliedTurnModel;
      const needsExplicitTurnModel = Boolean(
        needsResume
        || modelChanged
        || resumedFromCheckpoint
        || !effectiveAppliedModel
        || effortCheck.model !== effectiveAppliedModel
        || isRetiredModel(effectiveAppliedModel, this.env),
      );

      agent.state = 'running';
      agent.mode = effortCheck.mode;
      agent.sandbox = effortCheck.sandbox;
      agent.model = effortCheck.model;
      agent.reasoningEffort = effortCheck.reasoningEffort;
      agent.authFingerprint = currentAuthFp;
      agent.currentTurnPrompt = combinedPromptForFailure;
      agent.interruptedPromptTruncated = combinedPromptTailTruncated;
      agent.lastError = null;
      agent.lastErrorCode = null;
      agent.quotaExhausted = false;
      agent.quotaResetsAt = null;
      agent.retryAfterSec = null;

      let turnRes;
      try {
        this._advanceWorkEpoch();
        turnRes = await client.startTurn({
          threadId: agent.threadId,
          input,
          effort: effortCheck.reasoningEffort,
          outputSchema,
          sandboxPolicy: needsExplicitSandboxPolicy ? TURN_SANDBOX_POLICY_BY_MODE[effortCheck.mode] : null,
          model: needsExplicitTurnModel ? effortCheck.model : null,
        });
      } catch (err) {
        // Restore pre-call state (including appliedTurnMode) before checking rollover so ACCOUNT_ROLLOVER_DISABLED leaves state untouched.
        Object.assign(agent, preCallSnapshot);
        const rolloverOutcome = await tryRollover(err);
        if (rolloverOutcome) {
          return rolloverOutcome;
        }
        // G02 / A16: persist least-privilege mode on checkpoint and agent WITHOUT overwriting appliedTurnMode (server still runs preCallSnapshot.appliedTurnMode).
        const checkpointMode = isStricterMode(preCallSnapshot.mode, effortCheck.mode)
          ? preCallSnapshot.mode
          : effortCheck.mode;
        agent.mode = checkpointMode;
        agent.sandbox = SANDBOX_BY_MODE[checkpointMode] || effortCheck.sandbox;
        agent.currentTurnPrompt = combinedPromptForFailure;
        agent.interruptedPromptTruncated = combinedPromptTailTruncated;
        agent.state = 'failed';
        agent.activeTurnId = null;
        agent.pendingUserInput = null;
        agent.lastError = safeError(err);
        agent.lastErrorCode = null;
        agent.quotaExhausted = false;
        agent.quotaResetsAt = null;
        agent.retryAfterSec = null;
        this._applyErrorClassification(agent, err, 'TURN_START_FAILED');
        const cpResult = this._saveAgentCheckpoint(agent, {
          state: 'failed',
          mode: checkpointMode,
          model: effortCheck.model,
          reasoningEffort: effortCheck.reasoningEffort,
          interruptedPromptTruncatedOverride: combinedPromptTailTruncated,
        });
        this._recordEvent(agent, 'turn_start_failed', safeError(err), {
          errorCode: agent.lastErrorCode,
          quotaExhausted: Boolean(agent.quotaExhausted),
          quotaResetsAt: agent.quotaResetsAt,
        });
        return {
          ok: false,
          errorCode: agent.lastErrorCode || 'TURN_START_FAILED',
          error: safeError(err),
          agentId: agent.agentId,
          threadId: agent.threadId,
          ...(agent.taskKey ? { taskKey: agent.taskKey } : {}),
          quotaExhausted: Boolean(agent.quotaExhausted),
          quotaResetsAt: agent.quotaResetsAt || null,
          retryAfterSec: agent.retryAfterSec ?? null,
          checkpointSaved: Boolean(cpResult.saved),
          checkpointSavedAt: cpResult.saved ? cpResult.checkpoint.checkpointSavedAt : null,
          ...(cpResult.error ? { checkpointSaveError: cpResult.error } : {}),
        };
      }

      // G02 / G10: server accepted the turn with effortCheck.mode; update appliedTurnMode and isolate local task binding write.
      agent.appliedTurnMode = effortCheck.mode;
      agent.appliedTurnModel = effortCheck.model;
      if (validTaskKey && !agent.taskKey && !agent.ephemeral) {
        agent.taskKey = validTaskKey;
      }
      const bindingRes = this._persistTaskBinding(agent);

      const turnId = turnRes?.turn?.id || null;
      const existingTurn = turnId ? agent.turns.get(turnId) : null;
      const alreadyProgressed = Boolean(
        (existingTurn && existingTurn.status !== 'inProgress')
        || (this.globalSeq > startSeqBefore && (TERMINAL_TURN_STATES.has(agent.state) || agent.state === 'waiting_input')),
      );

      if (turnId && !existingTurn) {
        if (!alreadyProgressed) {
          agent.activeTurnId = turnId;
        }
        agent.lastTurnId = turnId;
        retainTurn(agent, turnId, {
          turnId,
          status: turnRes?.turn?.status || 'inProgress',
          text: '',
          deltaBuffer: '',
          plan: '',
          commands: [],
          fileChanges: [],
          error: null,
          errorCode: null,
          quotaExhausted: false,
          startedAt: nowIso(),
          completedAt: null,
        });
      }
      this._recordEvent(agent, 'followup_started', `Follow-up turn ${turnId} started`);

      return {
        ok: true,
        resumed: Boolean(needsResume),
        rolledOver: false,
        authReloaded: Boolean(authSync.authReloaded),
        authReloadDeferred: Boolean(authSync.deferred),
        authFingerprint: currentAuthFp,
        resumedFromCheckpoint: Boolean(resumedFromCheckpoint),
        agentId: agent.agentId,
        threadId: agent.threadId,
        parentThreadId: agent.parentThreadId || null,
        previousThreadId: agent.previousThreadId || null,
        taskKey: agent.taskKey || null,
        turnId: agent.activeTurnId || agent.lastTurnId,
        state: agent.state,
        mode: agent.mode,
        model: agent.model,
        reasoningEffort: agent.reasoningEffort,
        ...(!bindingRes.ok ? { taskBindingSaved: false, taskBindingErrorCode: bindingRes.errorCode, taskBindingError: bindingRes.error } : {}),
        cursor: this.globalSeq,
      };
    } finally {
      op.release();
    }
  }

  /**
   * Interrupt a running turn cleanly without destroying the thread.
   */
  async interruptAgent({ agentId } = {}) {
    const agent = this.agents.get(agentId);
    if (!agent) {
      return { ok: false, errorCode: 'AGENT_NOT_FOUND', error: `Unknown agentId: ${agentId}` };
    }
    if (agent.state !== 'running' || !agent.activeTurnId) {
      return {
        ok: false,
        errorCode: 'AGENT_NOT_RUNNING',
        error: `Agent "${agentId}" has no active turn to interrupt (state=${agent.state}).`,
      };
    }

    const client = this._ensureClient();
    const turnId = agent.activeTurnId;
    this._advanceWorkEpoch();
    await client.interruptTurn({ threadId: agent.threadId, turnId });
    this._recordEvent(agent, 'interrupt_requested', `Interrupt requested for turn ${turnId}`);
    return {
      ok: true,
      agentId,
      threadId: agent.threadId,
      turnId,
      state: agent.state,
      cursor: this.globalSeq,
    };
  }

  /**
   * Event-driven wait across one or more agents without polling loops.
   * Defaults to `waitFor: 'terminal'` (wakes when any watched agent completes, fails,
   * is interrupted, closes, or enters `waiting_input`), or `waitFor: 'any_event'` to stream deltas.
   */
  async waitAgents({ agentIds = [], sinceCursor = 0, timeoutMs = 30_000, waitFor = 'terminal' } = {}) {
    const ids = Array.isArray(agentIds) && agentIds.length > 0
      ? agentIds
      : [...this.agents.values()].filter((a) => a.state !== 'closed').map((a) => a.agentId);

    const missing = ids.filter((id) => !this.agents.has(id));
    if (missing.length > 0) {
      return { ok: false, errorCode: 'AGENT_NOT_FOUND', error: `Unknown agentId(s): ${missing.join(', ')}` };
    }

    const collectSnapshot = () => {
      const agentsSummary = ids.map((id) => {
        const a = this.agents.get(id);
        const turn = a.lastTurnId ? a.turns.get(a.lastTurnId) : null;
        return {
          agentId: a.agentId,
          role: a.role,
          state: a.state,
          cwd: a.cwd,
          mode: a.mode,
          model: a.model,
          reasoningEffort: a.reasoningEffort,
          ephemeral: a.ephemeral,
          threadId: a.threadId,
          parentThreadId: a.parentThreadId || null,
          previousThreadId: a.previousThreadId || null,
          taskKey: a.taskKey || null,
          turnId: a.activeTurnId || a.lastTurnId,
          lastMessagePreview: a.lastMessagePreview,
          pendingQuestions: a.pendingUserInput?.questions || null,
          fileChangeCount: turn ? turn.fileChanges.length : 0,
          commandCount: turn ? turn.commands.length : 0,
          lastError: a.lastError,
          errorCode: a.lastErrorCode || null,
          lastErrorCode: a.lastErrorCode || null,
          quotaExhausted: Boolean(a.quotaExhausted),
          quotaResetsAt: a.quotaResetsAt || null,
          retryAfterSec: a.retryAfterSec ?? null,
          checkpointSavedAt: a.checkpointSavedAt || null,
          hasInterruptedPrompt: Boolean(a.interruptedPrompt || (a.state !== 'completed' && a.currentTurnPrompt)),
          authFingerprint: a.authFingerprint || null,
        };
      });
      const events = ids
        .flatMap((id) => this.agents.get(id).events)
        .filter((ev) => ev.seq > sinceCursor)
        .sort((a, b) => a.seq - b.seq);
      return { agentsSummary, events, cursor: this.globalSeq };
    };

    const isWakeConditionMet = (snapshot) => {
      const anyTerminalOrWaiting = snapshot.agentsSummary.some((a) => TERMINAL_TURN_STATES.has(a.state));
      if (anyTerminalOrWaiting) return true;
      return waitFor === 'any_event' && snapshot.events.length > 0;
    };

    const initial = collectSnapshot();
    if (ids.length === 0 || isWakeConditionMet(initial) || timeoutMs <= 0) {
      return { ok: true, timedOut: false, ...initial };
    }

    return new Promise((resolve) => {
      let settled = false;
      const watched = new Set(ids);

      const finish = (timedOut) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.off('agent-event', onEvent);
        resolve({ ok: true, timedOut, ...collectSnapshot() });
      };

      const onEvent = (ev) => {
        if (!watched.has(ev.agentId)) return;
        const agentState = this.agents.get(ev.agentId)?.state;
        if (TERMINAL_TURN_STATES.has(agentState) || (waitFor === 'any_event' && ev.seq > sinceCursor)) {
          finish(false);
        }
      };

      const timer = setTimeout(() => finish(true), timeoutMs);
      timer.unref?.();
      this.on('agent-event', onEvent);
    });
  }

  /**
   * Read full paged result and structured execution telemetry for an agent turn.
   */
  getResult({ agentId, turnId, offset = 0, limit = 16000 } = {}) {
    const agent = this.agents.get(agentId);
    if (!agent) {
      return { ok: false, errorCode: 'AGENT_NOT_FOUND', error: `Unknown agentId: ${agentId}` };
    }

    if (turnId !== undefined && !agent.turns.has(turnId)) {
      return { ok: false, errorCode: 'TURN_NOT_FOUND', error: 'The requested turn is unknown or no longer retained.' };
    }
    const latestTurnId = agent.lastTurnId || agent.activeTurnId;
    const targetTurnId = turnId || latestTurnId;
    // A failed rollover may leave the previous turn as the last recorded turn.
    const isHistoricalTurn = turnId !== undefined
      && (turnId !== latestTurnId || agent.lastErrorCode === 'ROLLOVER_FAILED');
    const turn = targetTurnId ? agent.turns.get(targetTurnId) : null;
    const fullText = turn ? (turn.text || turn.deltaBuffer || '') : '';
    const page = sliceUtf16Safe(fullText, offset, limit);

    let rawCheckpoint = null;
    let checkpointReadError = null;
    if (!agent.ephemeral) {
      try {
        rawCheckpoint = this.taskStore.getCheckpointByThreadId(agent.threadId);
      } catch (err) {
        rawCheckpoint = null;
        const tsErr = classifyTaskStoreError(err);
        checkpointReadError = tsErr ? tsErr.error : (safeError(err));
      }
    }
    const checkpointMeta = projectCheckpointMetadata(rawCheckpoint, {
      currentBinding: this._authBinding(),
      scopeCwd: agent.cwd,
    });

    const effectiveError = isHistoricalTurn ? (turn?.error || null) : (agent.lastError || turn?.error || null);
    const effectiveErrorCode = isHistoricalTurn ? (turn?.errorCode || null) : (agent.lastErrorCode || null);
    const effectiveQuotaExhausted = isHistoricalTurn ? Boolean(turn?.quotaExhausted) : Boolean(agent.quotaExhausted);
    const effectiveResetsAt = (isHistoricalTurn ? turn?.quotaResetsAt : agent.quotaResetsAt) ?? null;
    const effectiveRetryAfterSec = (isHistoricalTurn ? turn?.retryAfterSec : agent.retryAfterSec) ?? null;

    return {
      ok: true,
      agentId: agent.agentId,
      role: agent.role,
      threadId: agent.threadId,
      parentThreadId: agent.parentThreadId || null,
      previousThreadId: agent.previousThreadId || null,
      taskKey: agent.taskKey || null,
      turnId: targetTurnId,
      state: isHistoricalTurn && turn ? turn.status : agent.state,
      model: agent.model,
      reasoningEffort: agent.reasoningEffort,
      cwd: agent.cwd,
      mode: agent.mode,
      ephemeral: agent.ephemeral,
      errorCode: effectiveErrorCode,
      lastErrorCode: effectiveErrorCode,
      quotaExhausted: effectiveQuotaExhausted,
      quotaResetsAt: effectiveResetsAt,
      retryAfterSec: effectiveRetryAfterSec,
      checkpointSavedAt: agent.checkpointSavedAt || checkpointMeta?.checkpointSavedAt || null,
      ...(agent.lastCheckpointError ? { checkpointSaveError: agent.lastCheckpointError } : {}),
      ...(checkpointReadError ? { checkpointReadError } : {}),
      authFingerprint: agent.authFingerprint || null,
      ...page,
      structured: {
        plan: turn?.plan || (isHistoricalTurn ? null : agent.lastPlan) || null,
        commands: turn?.commands || [],
        fileChanges: turn?.fileChanges || [],
        tokenUsage: agent.tokenUsage || null,
        pendingQuestions: isHistoricalTurn ? null : (agent.pendingUserInput?.questions || null),
        error: effectiveError,
        errorCode: effectiveErrorCode,
        quotaExhausted: effectiveQuotaExhausted,
        quotaResetsAt: effectiveResetsAt,
        retryAfterSec: effectiveRetryAfterSec,
        checkpoint: checkpointMeta,
      },
    };
  }

  listAgents({ includeClosed = false, includeSavedTasks = true, cwd = undefined } = {}) {
    const scopeCwdCheck = this._normalizeScopeCwd(cwd);
    if (!scopeCwdCheck.ok) {
      return scopeCwdCheck;
    }
    const list = [];
    for (const a of this.agents.values()) {
      if (!includeClosed && a.state === 'closed') continue;
      list.push({
        agentId: a.agentId,
        role: a.role,
        state: a.state,
        cwd: a.cwd,
        mode: a.mode,
        model: a.model,
        reasoningEffort: a.reasoningEffort,
        ephemeral: a.ephemeral,
        threadId: a.threadId,
        parentThreadId: a.parentThreadId || null,
        previousThreadId: a.previousThreadId || null,
        taskKey: a.taskKey || null,
        activeTurnId: a.activeTurnId,
        lastTurnId: a.lastTurnId,
        hasPendingInput: Boolean(a.pendingUserInput),
        errorCode: a.lastErrorCode || null,
        lastErrorCode: a.lastErrorCode || null,
        quotaExhausted: Boolean(a.quotaExhausted),
        quotaResetsAt: a.quotaResetsAt || null,
        retryAfterSec: a.retryAfterSec ?? null,
        checkpointSavedAt: a.checkpointSavedAt || null,
        authFingerprint: a.authFingerprint || null,
        createdAt: a.createdAt,
        updatedAt: a.updatedAt,
      });
    }
    let savedTasks = [];
    let checkpoints = [];
    let recoverableCheckpoints = [];
    if (includeSavedTasks) {
      try {
        savedTasks = this.taskStore.list();
        checkpoints = this._getProjectedCheckpoints({ onlyRecoverable: false, scopeCwd: scopeCwdCheck.cwd });
        recoverableCheckpoints = this._getProjectedCheckpoints({ onlyRecoverable: true, scopeCwd: scopeCwdCheck.cwd });
      } catch (err) {
        const tsErr = classifyTaskStoreError(err);
        if (tsErr) {
          return { ok: false, ...tsErr };
        }
        throw err;
      }
    }
    return {
      ok: true,
      cursor: this.globalSeq,
      agents: list,
      ...(includeSavedTasks ? {
        savedTasks,
        checkpoints,
        recoverableCheckpoints,
      } : {}),
    };
  }

  async closeAgent({ agentId, forgetTask = false } = {}) {
    const agent = this.agents.get(agentId);
    if (!agent) {
      return { ok: false, errorCode: 'AGENT_NOT_FOUND', error: `Unknown agentId: ${agentId}` };
    }
    if (agent.state === 'closed') {
      let forgotTask = false;
      if (forgetTask && !agent.ephemeral) {
        try {
          if (agent.taskKey) {
            const currentBinding = this.taskStore.get(agent.taskKey);
            if (currentBinding && currentBinding.threadId === agent.threadId) {
              forgotTask = this.taskStore.remove(agent.taskKey) || forgotTask;
            }
            agent.taskKey = null;
          }
          if (agent.threadId) {
            forgotTask = this.taskStore.removeCheckpoint(agent.threadId) || forgotTask;
          }
        } catch (err) {
          const tsErr = classifyTaskStoreError(err);
          if (tsErr) {
            return { ok: false, ...tsErr, agentId, state: 'closed', alreadyClosed: true, forgotTask: false };
          }
          throw err;
        }
      } else if (forgetTask) {
        agent.taskKey = null;
      }
      return { ok: true, agentId, state: 'closed', alreadyClosed: true, forgotTask };
    }

    if (agent.pendingUserInput && this.client?.isRunning()) {
      const answers = formatUserInputAnswers(agent.pendingUserInput.questions, null, null);
      this._advanceWorkEpoch();
      this.client.respondSuccess(agent.pendingUserInput.rpcId, answers);
      agent.pendingUserInput = null;
    }

    if (agent.state === 'running' && agent.activeTurnId && this.client?.isRunning()) {
      try {
        this._advanceWorkEpoch();
        await this.client.interruptTurn({ threadId: agent.threadId, turnId: agent.activeTurnId });
      } catch {
        // Best-effort turn interrupt during close.
      }
    }

    agent.activeTurnId = null;
    agent.state = 'closed';
    this._recordEvent(agent, 'agent_closed', 'Agent closed');
    let forgotTask = false;
    let storeError = null;
    if (forgetTask && !agent.ephemeral) {
      try {
        if (agent.taskKey) {
          const currentBinding = this.taskStore.get(agent.taskKey);
          if (currentBinding && currentBinding.threadId === agent.threadId) {
            forgotTask = this.taskStore.remove(agent.taskKey) || forgotTask;
          }
          agent.taskKey = null;
        }
        if (agent.threadId) {
          forgotTask = this.taskStore.removeCheckpoint(agent.threadId) || forgotTask;
        }
      } catch (err) {
        const tsErr = classifyTaskStoreError(err);
        if (tsErr) {
          storeError = tsErr;
        } else {
          throw err;
        }
      }
    } else if (forgetTask) {
      agent.taskKey = null;
    }
    this._pruneClosedAgents();

    const anyRemainingActive = [...this.agents.values()].some((a) => ACTIVE_AGENT_STATES.has(a.state));
    if (storeError) {
      return {
        ok: false,
        ...storeError,
        agentId,
        state: 'closed',
        forgotTask: false,
        anyRemainingActive,
      };
    }
    return {
      ok: true,
      agentId,
      state: 'closed',
      forgotTask,
      anyRemainingActive,
    };
  }

  shutdown() {
    if (this._shutdownPromise) {
      return this._shutdownPromise;
    }
    const shutdownEpoch = ++this._shutdownEpoch;
    this._shuttingDown = true;
    this.pendingAuthReload = false;
    for (const wake of [...this._pendingDrainWaiters]) {
      try {
        wake('shutdown');
      } catch {
        // Waiter already settled.
      }
    }
    if (this._reloadTransaction) this._invalidateAuth();
    else this._invalidateCatalogCache();
    for (const agent of this.agents.values()) {
      if (agent.state !== 'closed') {
        agent.state = 'closed';
        agent.activeTurnId = null;
        agent.pendingUserInput = null;
        this._recordEvent(agent, 'agent_closed', 'Agent closed due to shutdown');
      }
    }
    const client = this.client;
    this.client = null;
    // Begin closing synchronously so an already queued RPC cannot write after closure.
    // Promise cleanup runs after publication even for a missing client or a sync throw.
    const promise = (async () => client ? client.close() : { exited: true, method: 'none' })()
      .finally(() => {
        if (this._shutdownEpoch === shutdownEpoch) this._shuttingDown = false;
        if (this._shutdownPromise === promise) this._shutdownPromise = null;
      });
    this._shutdownPromise = promise;
    return promise;
  }
}
