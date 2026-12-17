import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveUserPath } from './path-policy.js';

export const TASK_KEY_REGEX = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;

function sleepSyncMs(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // Ignore if SharedArrayBuffer is unavailable.
  }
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
 * Resolve the host-local state file path for persisted `taskKey -> threadId` mappings.
 * Never places state inside `.codex`, `.gemini/config`, `.cc-switch`, or project workspaces.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveTaskStorePath(env = process.env) {
  if (typeof env.GPT_BRIDGE_STATE_DIR === 'string' && env.GPT_BRIDGE_STATE_DIR.trim()) {
    return path.join(path.resolve(resolveUserPath(env.GPT_BRIDGE_STATE_DIR.trim())), 'tasks.json');
  }
  if (process.platform === 'win32') {
    const base = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, 'gpt-bridge', 'tasks.json');
  }
  const stateHome = env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(stateHome, 'gpt-bridge', 'tasks.json');
}

/**
 * Atomic disk-backed index mapping logical `taskKey` names to persisted Codex `threadId` handles.
 */
export class TaskStore {
  /**
   * @param {{ env?: NodeJS.ProcessEnv, storePath?: string | null, maxEntries?: number }} [options]
   */
  constructor({ env = process.env, storePath = null, maxEntries = 500 } = {}) {
    this.env = env;
    this.storePath = storePath || resolveTaskStorePath(env);
    this.maxEntries = maxEntries;
  }

  _readData() {
    try {
      const raw = fs.readFileSync(this.storePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.tasks && typeof parsed.tasks === 'object' && !Array.isArray(parsed.tasks)) {
        return {
          schemaVersion: 1,
          tasks: { ...parsed.tasks },
        };
      }
    } catch {
      // Missing or corrupt file falls back cleanly to an empty store.
    }
    return { schemaVersion: 1, tasks: {} };
  }

  _writeData(data) {
    const entries = Object.entries(data.tasks || {});
    if (entries.length > this.maxEntries) {
      entries.sort((a, b) => String(a[1]?.updatedAt || '').localeCompare(String(b[1]?.updatedAt || '')));
      const excess = entries.length - this.maxEntries;
      for (let i = 0; i < excess; i++) {
        delete data.tasks[entries[i][0]];
      }
    }

    const dir = path.dirname(this.storePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.storePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
    const payload = JSON.stringify(data, null, 2);

    try {
      fs.writeFileSync(tmpPath, payload, 'utf8');
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          fs.renameSync(tmpPath, this.storePath);
          return;
        } catch (err) {
          if ((err?.code === 'EPERM' || err?.code === 'EBUSY') && attempt < 2) {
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
      throw err;
    }
  }

  get(taskKey) {
    const data = this._readData();
    const record = data.tasks[taskKey];
    return record ? { ...record } : null;
  }

  list() {
    const data = this._readData();
    return Object.values(data.tasks)
      .filter((entry) => entry && typeof entry === 'object' && entry.taskKey && entry.threadId)
      .map((entry) => ({ ...entry }))
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  }

  upsert(entry) {
    if (!entry?.taskKey || !entry?.threadId) {
      throw new Error('TaskStore.upsert requires taskKey and threadId');
    }
    const data = this._readData();
    const now = new Date().toISOString();
    const existing = data.tasks[entry.taskKey] || null;
    const saved = {
      ...(existing || {}),
      ...entry,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };
    data.tasks[entry.taskKey] = saved;
    this._writeData(data);
    return { ...saved };
  }

  remove(taskKey) {
    const data = this._readData();
    if (!Object.prototype.hasOwnProperty.call(data.tasks, taskKey)) {
      return false;
    }
    delete data.tasks[taskKey];
    this._writeData(data);
    return true;
  }
}
