import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { GptAgentManager, classifyQuotaOrAuthError, computeAuthFingerprint } from '../src/agent-manager.js';
import { unwrapCodexLauncher } from '../src/codex-binary.js';
import { TaskStore, redactSensitiveText } from '../src/task-store.js';
import { handleAppServerToolCall } from '../src/app-server-tools.js';
import { runCodex } from '../index.js';

const PACKAGE_ROOT = path.resolve(import.meta.dirname, '..');
const REPO_ROOT = path.resolve(PACKAGE_ROOT, '..', '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeTestEnv(tmp, fakeBin, extra = {}) {
  const codexHome = path.join(tmp, 'fake-codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  return {
    ...process.env,
    CODEX_PATH: fakeBin,
    CODEX_HOME: codexHome,
    GPT_BRIDGE_STATE_DIR: path.join(tmp, 'bridge-state'),
    ...extra,
  };
}

function writeFakeAuthFile(codexHome, payload, mtimeBumpMs = 0) {
  fs.mkdirSync(codexHome, { recursive: true });
  const authPath = path.join(codexHome, 'auth.json');
  fs.writeFileSync(authPath, JSON.stringify(payload, null, 2), 'utf8');
  if (mtimeBumpMs) {
    const t = new Date(Date.now() + mtimeBumpMs);
    fs.utimesSync(authPath, t, t);
  }
  return authPath;
}

function writeFakeAppServerFixture(dir, stateFile) {
  fs.writeFileSync(
    stateFile,
    JSON.stringify({
      processStarts: 0,
      modelCalls: 0,
      quotaCleared: false,
      authChecks: [],
      threads: [],
      resumed: [],
      forked: [],
      turns: [],
      steered: [],
      interrupted: [],
      approvals: [],
      userAnswers: [],
    }, null, 2),
    'utf8',
  );
  const scriptPath = path.join(dir, 'fake-codex-app-server.mjs');
  const scriptSource = `
import fs from 'node:fs';
import path from 'node:path';

const statePath = ${JSON.stringify(stateFile)};
function loadState() {
  try {
    return JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch {
    return {
      processStarts: 0,
      modelCalls: 0,
      quotaCleared: false,
      authChecks: [],
      threads: [],
      resumed: [],
      forked: [],
      turns: [],
      steered: [],
      interrupted: [],
      approvals: [],
      userAnswers: [],
    };
  }
}
function saveState(st) {
  fs.writeFileSync(statePath, JSON.stringify(st, null, 2), 'utf8');
}
function readStartupFakeAccount() {
  try {
    const home = process.env.CODEX_HOME;
    if (!home) return { accountId: 'default-acct', authMethod: 'chatgpt', extraModel: null };
    const raw = fs.readFileSync(path.join(home, 'auth.json'), 'utf8');
    const parsed = JSON.parse(raw);
    return {
      accountId: parsed.accountId || 'default-acct',
      authMethod: parsed.authMethod || 'chatgpt',
      extraModel: parsed.extraModel || null,
      quotaCleared: Boolean(parsed.quotaCleared),
    };
  } catch {
    return { accountId: 'default-acct', authMethod: 'chatgpt', extraModel: null, quotaCleared: false };
  }
}
const startupAccount = readStartupFakeAccount();

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

const args = process.argv.slice(2);
if (args[0] !== 'app-server') {
  process.stderr.write('Expected app-server subcommand\\n');
  process.exit(2);
}

let seq = 1;
const threadPromptMap = new Map();
const pendingTimers = new Map();
const pendingServerRequests = new Map();
let buf = '';

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    handleMessage(JSON.parse(line));
  }
});

function handleMessage(msg) {
  // Handle response from bridge to our ServerRequest
  if (msg.id !== undefined && msg.method === undefined) {
    const cb = pendingServerRequests.get(msg.id);
    if (cb) {
      pendingServerRequests.delete(msg.id);
      cb(msg.result);
    }
    return;
  }

  if (msg.method === 'initialized') return;

  switch (msg.method) {
    case 'initialize': {
      const st = loadState();
      st.processStarts = (st.processStarts || 0) + 1;
      saveState(st);
      send({
        id: msg.id,
        result: {
          userAgent: 'fake-codex/0.173.0 (test)',
          codexHome: process.env.CODEX_HOME || '/fake/codex',
          platformFamily: process.platform,
          platformOs: process.platform,
        },
      });
      break;
    }
    case 'getAuthStatus': {
      const st = loadState();
      st.authChecks = st.authChecks || [];
      st.authChecks.push({
        accountId: startupAccount.accountId,
        includeToken: msg.params?.includeToken,
        refreshToken: msg.params?.refreshToken,
      });
      saveState(st);
      send({
        id: msg.id,
        result: {
          authMethod: startupAccount.authMethod,
          authToken: null,
          requiresOpenaiAuth: true,
        },
      });
      break;
    }
    case 'model/list': {
      const models = [
        {
          id: 'gpt-6.2-sol',
          model: 'gpt-6.2-sol',
          displayName: 'gpt-6.2-sol',
          hidden: false,
          isDefault: true,
          defaultReasoningEffort: 'medium',
          supportedReasoningEfforts: [
            { reasoningEffort: 'low', description: 'fast' },
            { reasoningEffort: 'medium', description: 'balanced' },
            { reasoningEffort: 'high', description: 'deep' },
          ],
        },
        {
          id: 'gpt-6.1-terra',
          model: 'gpt-6.1-terra',
          displayName: 'gpt-6.1-terra',
          hidden: false,
          isDefault: false,
          defaultReasoningEffort: 'low',
          supportedReasoningEfforts: [
            { reasoningEffort: 'low', description: 'fast' },
            { reasoningEffort: 'medium', description: 'balanced' },
          ],
        },
        {
          id: 'gpt-6.3-astra',
          model: 'gpt-6.3-astra',
          displayName: 'gpt-6.3-astra',
          hidden: false,
          isDefault: false,
          defaultReasoningEffort: 'medium',
          supportedReasoningEfforts: [
            { reasoningEffort: 'low', description: 'fast' },
            { reasoningEffort: 'medium', description: 'balanced' },
            { reasoningEffort: 'high', description: 'deep' },
            { reasoningEffort: 'xhigh', description: 'extra deep' },
            { reasoningEffort: 'max', description: 'maximum' },
            { reasoningEffort: 'ultra', description: 'ultra deep' },
            { reasoningEffort: 'persistent', description: 'persistent' },
          ],
        },
        {
          id: 'gpt-6.2-astra',
          model: 'gpt-6.2-astra',
          displayName: 'gpt-6.2-astra',
          hidden: false,
          isDefault: false,
          defaultReasoningEffort: 'high',
          supportedReasoningEfforts: [
            { reasoningEffort: 'medium', description: 'balanced' },
            { reasoningEffort: 'high', description: 'deep' },
            { reasoningEffort: 'xhigh', description: 'extra deep' },
            { reasoningEffort: 'max', description: 'maximum' },
            { reasoningEffort: 'ultra', description: 'ultra deep' },
          ],
        },
        {
          id: 'gpt-6.3-preview',
          model: 'gpt-6.3-preview',
          displayName: 'gpt-6.3-preview',
          hidden: false,
          isDefault: false,
          defaultReasoningEffort: 'medium',
          supportedReasoningEfforts: [
            { reasoningEffort: 'low', description: 'fast' },
            { reasoningEffort: 'medium', description: 'balanced' },
          ],
        },
        {
          id: 'gpt-5.6-luna',
          model: 'gpt-5.6-luna',
          displayName: 'gpt-5.6-luna',
          hidden: false,
          isDefault: false,
          defaultReasoningEffort: 'low',
          supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'fast' }],
        },
        {
          id: 'gpt-hidden-internal',
          model: 'gpt-hidden-internal',
          displayName: 'gpt-hidden-internal',
          hidden: true,
          isDefault: false,
          defaultReasoningEffort: 'low',
          supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'fast' }],
        },
      ];
      if (startupAccount.extraModel) {
        models.push({
          id: startupAccount.extraModel,
          model: startupAccount.extraModel,
          displayName: startupAccount.extraModel,
          hidden: false,
          isDefault: false,
          defaultReasoningEffort: 'medium',
          supportedReasoningEfforts: [
            { reasoningEffort: 'low', description: 'fast' },
            { reasoningEffort: 'medium', description: 'balanced' },
            { reasoningEffort: 'high', description: 'deep' },
          ],
        });
      }
      send({
        id: msg.id,
        result: {
          data: models,
          nextCursor: null,
        },
      });
      break;
    }
    case 'thread/start': {
      const st = loadState();
      if (st.failNextStartThread) {
        st.failNextStartThread = false;
        saveState(st);
        send({
          id: msg.id,
          error: { code: -32050, message: 'Simulated thread/start backend failure' },
        });
        break;
      }
      st.nextThreadSeq = (st.nextThreadSeq || 0) + 1;
      const threadId = 'thr_' + st.nextThreadSeq;
      const delayMs = st.slowThreadStartMs || 0;
      saveState(st);
      const finishStart = () => {
        const st2 = loadState();
        const startModel = msg.params.model || st2.defaultConfigModel || null;
        st2.threads.push({
          threadId,
          ownerAccount: startupAccount.accountId,
          cwd: msg.params.cwd,
          model: startModel,
          sandbox: msg.params.sandbox,
          approvalPolicy: msg.params.approvalPolicy,
          ephemeral: Boolean(msg.params.ephemeral),
          reasoningEffort: 'medium',
          simulateRetiredForkDefault: false,
        });
        saveState(st2);
        send({
          id: msg.id,
          result: {
            thread: { id: threadId, ephemeral: Boolean(msg.params.ephemeral) },
            model: startModel,
            modelProvider: 'openai',
            reasoningEffort: 'medium',
            cwd: msg.params.cwd,
            approvalPolicy: msg.params.approvalPolicy,
            sandbox: { type: msg.params.sandbox },
          },
        });
      };
      if (delayMs > 0) {
        setTimeout(finishStart, delayMs);
      } else {
        finishStart();
      }
      break;
    }
    case 'thread/resume': {
      const st = loadState();
      const entry = st.threads.find((t) => t.threadId === msg.params.threadId);
      if (!entry || entry.ephemeral) {
        send({
          id: msg.id,
          error: { code: -32602, message: 'Thread not found or ephemeral: ' + msg.params.threadId },
        });
        break;
      }
      if (entry.ownerAccount && startupAccount.accountId && entry.ownerAccount !== startupAccount.accountId && !st.allowCrossAccountResumeFailOnTurnStart) {
        send({
          id: msg.id,
          error: {
            code: -32003,
            message: 'Unauthorized: thread belongs to another account (' + entry.ownerAccount + ' != ' + startupAccount.accountId + ')',
          },
        });
        break;
      }
      const passedCwd = msg.params.cwd ?? null;
      const passedModel = msg.params.model ?? null;
      const passedSandbox = msg.params.sandbox ?? null;
      if (msg.params.cwd) entry.cwd = msg.params.cwd;
      if (msg.params.model) {
        entry.model = msg.params.model;
      } else if (st.defaultConfigModel) {
        entry.model = st.defaultConfigModel;
      }
      if (msg.params.sandbox && !st.ignoreResumeSandbox) entry.sandbox = msg.params.sandbox;
      st.resumed.push({
        threadId: entry.threadId,
        accountId: startupAccount.accountId,
        cwd: entry.cwd,
        model: entry.model,
        sandbox: entry.sandbox,
        passedCwd,
        hasCwd: Object.hasOwn(msg.params, 'cwd'),
        passedModel,
        passedSandbox,
      });
      saveState(st);
      const sandboxType = entry.sandbox === 'read-only'
        ? 'readOnly'
        : entry.sandbox === 'danger-full-access'
          ? 'dangerFullAccess'
          : 'workspaceWrite';
      send({
        id: msg.id,
        result: {
          thread: { id: entry.threadId, cwd: entry.cwd, model: entry.model, ephemeral: false },
          cwd: entry.cwd,
          model: entry.model,
          modelProvider: 'openai',
          reasoningEffort: entry.reasoningEffort || 'medium',
          approvalPolicy: msg.params.approvalPolicy || 'never',
          sandbox: { type: sandboxType },
        },
      });
      break;
    }
    case 'thread/fork': {
      const st = loadState();
      const source = st.threads.find((t) => t.threadId === msg.params.threadId);
      if (!source || source.ephemeral) {
        send({
          id: msg.id,
          error: { code: -32602, message: 'Source thread not found or ephemeral: ' + msg.params.threadId },
        });
        break;
      }
      if (source.ownerAccount && startupAccount.accountId && source.ownerAccount !== startupAccount.accountId && !st.allowCrossAccountResumeFailOnTurnStart) {
        send({
          id: msg.id,
          error: {
            code: -32003,
            message: 'Unauthorized: source thread belongs to another account (' + source.ownerAccount + ' != ' + startupAccount.accountId + ')',
          },
        });
        break;
      }
      st.nextThreadSeq = (st.nextThreadSeq || 0) + 1;
      const forkedId = 'thr_fork_' + st.nextThreadSeq;
      const effectiveForkModel = source.simulateRetiredForkDefault
        ? (st.defaultConfigModel || 'gpt-6-astra')
        : (msg.params.model || (st.defaultConfigModel ? st.defaultConfigModel : source.model));
      const reportedModel = effectiveForkModel;
      const forkedEntry = {
        threadId: forkedId,
        parentThreadId: source.threadId,
        ownerAccount: st.allowCrossAccountResumeFailOnTurnStart ? source.ownerAccount : startupAccount.accountId,
        cwd: msg.params.cwd || source.cwd,
        model: effectiveForkModel,
        sandbox: msg.params.sandbox || source.sandbox,
        approvalPolicy: msg.params.approvalPolicy || source.approvalPolicy,
        ephemeral: Boolean(msg.params.ephemeral),
        reasoningEffort: source.reasoningEffort || 'medium',
        simulateRetiredForkDefault: false,
      };
      st.threads.push(forkedEntry);
      st.forked.push({
        sourceThreadId: source.threadId,
        threadId: forkedId,
        accountId: startupAccount.accountId,
        passedCwd: msg.params.cwd ?? null,
        passedModel: msg.params.model ?? null,
        passedSandbox: msg.params.sandbox ?? null,
        passedDeveloperInstructions: msg.params.developerInstructions ?? null,
        ephemeral: forkedEntry.ephemeral,
        lastTurnId: msg.params.lastTurnId ?? null,
        beforeTurnId: msg.params.beforeTurnId ?? null,
      });
      saveState(st);
      const sandboxType = forkedEntry.sandbox === 'read-only'
        ? 'readOnly'
        : forkedEntry.sandbox === 'danger-full-access'
          ? 'dangerFullAccess'
          : 'workspaceWrite';
      send({
        id: msg.id,
        result: {
          thread: { id: forkedId, cwd: forkedEntry.cwd, model: reportedModel, ephemeral: forkedEntry.ephemeral },
          cwd: forkedEntry.cwd,
          model: reportedModel,
          modelProvider: 'openai',
          reasoningEffort: forkedEntry.reasoningEffort,
          approvalPolicy: forkedEntry.approvalPolicy,
          sandbox: { type: sandboxType },
        },
      });
      break;
    }
    case 'turn/start': {
      const st = loadState();
      st.modelCalls += 1;
      const threadId = msg.params.threadId;
      const threadEntry = st.threads.find((t) => t.threadId === threadId);
      if (threadEntry && msg.params.effort) {
        threadEntry.reasoningEffort = msg.params.effort;
      }
      if (threadEntry && msg.params.model) {
        threadEntry.model = msg.params.model;
      }
      st.nextTurnSeq = (st.nextTurnSeq || 0) + 1;
      const turnId = 'turn_' + st.nextTurnSeq;
      const promptText = (msg.params.input || []).map((i) => i.text || i.path || '').join('\\n');
      if (threadEntry && promptText.includes('[RETIRED_FORK_MODEL_TEST]')) {
        threadEntry.simulateRetiredForkDefault = true;
      }
      st.turns.push({
        threadId,
        turnId,
        accountId: startupAccount.accountId,
        effort: msg.params.effort,
        sandboxPolicy: msg.params.sandboxPolicy || null,
        model: msg.params.model || null,
        effectiveModel: threadEntry ? threadEntry.model : (msg.params.model || null),
        promptText,
      });
      saveState(st);
      threadPromptMap.set(turnId, promptText);

      if (
        st.allowCrossAccountResumeFailOnTurnStart
        && threadEntry?.ownerAccount
        && startupAccount.accountId
        && threadEntry.ownerAccount !== startupAccount.accountId
      ) {
        send({
          id: msg.id,
          error: {
            code: -32003,
            message: 'Unauthorized: thread belongs to another account on turn/start',
          },
        });
        break;
      }

      if (promptText.includes('[BUSINESS_PERM_ERROR_TEST]')) {
        send({
          id: msg.id,
          error: {
            code: -32040,
            message: 'EACCES: permission denied reading /repo/private.env; file does not exist',
          },
        });
        break;
      }

      if (promptText.includes('[TRANSIENT_TIMEOUT_TEST]')) {
        send({
          id: msg.id,
          error: {
            code: -32000,
            message: 'codex app-server RPC timeout after 30000ms for turn/start',
          },
        });
        break;
      }

      if (promptText.includes('[SLOW_QUOTA_RPC_FAIL]')) {
        setTimeout(() => {
          send({
            id: msg.id,
            error: {
              code: -32029,
              message: 'UsageLimitExceeded: slow RPC quota error; resets at 2026-12-24T09:00:00Z',
              data: { code: 'usage_limit_reached', resets_at: '2026-12-24T09:00:00Z', retry_after_sec: 30 },
            },
          });
        }, 80);
        break;
      }

      if (promptText.includes('[QUOTA_RPC_ERROR_TEST]') && !st.quotaCleared && !startupAccount.quotaCleared) {
        send({
          id: msg.id,
          error: {
            code: -32029,
            message: 'UsageLimitExceeded: usage limit has been reached; resets at 2026-12-24T07:00:00Z',
            data: { code: 'usage_limit_reached', resets_at: '2026-12-24T07:00:00Z', retry_after_sec: 45 },
          },
        });
        break;
      }

      if (promptText.includes('[FAST_SAME_CHUNK_WAITING_INPUT]')) {
        const reqId = 9600 + seq++;
        pendingServerRequests.set(reqId, (res) => {
          finishNormalTurn(threadId, turnId, 'Finished after fast waiting_input: ' + JSON.stringify(res));
        });
        const batch = [
          { id: msg.id, result: { turn: { id: turnId, status: 'inProgress', items: [], error: null } } },
          { method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress', items: [], error: null } } },
          {
            id: reqId,
            method: 'item/tool/requestUserInput',
            params: {
              threadId,
              turnId,
              itemId: 'ask_fast_1',
              isBlocking: true,
              questions: [
                { id: 'q_fast', header: 'Confirm', question: 'Continue?', isOther: false, isSecret: false, options: [{ label: 'yes', description: 'Yes' }] },
              ],
            },
          },
        ].map((o) => JSON.stringify(o)).join('\\n') + '\\n';
        process.stdout.write(batch);
        break;
      }

      if (promptText.includes('[FAST_SAME_CHUNK_COMPLETE]')) {
        // Emit response + turn/started + turn/completed in ONE single stdout write (A08 race)
        const batch = [
          { id: msg.id, result: { turn: { id: turnId, status: 'inProgress', items: [], error: null } } },
          { method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress', items: [], error: null } } },
          { method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', id: 'msg_fast', text: 'Fast done' } } },
          { method: 'turn/completed', params: { threadId, turnId, turn: { id: turnId, status: 'completed', items: [], error: null, durationMs: 1 } } },
        ].map((o) => JSON.stringify(o)).join('\\n') + '\\n';
        process.stdout.write(batch);
        break;
      }

      if (promptText.includes('[FAST_SAME_CHUNK_QUOTA]')) {
        const quotaErr = {
          code: 'usage_limit_reached',
          message: 'QUOTA_EXHAUSTED: fast same-chunk quota hit; resets at 2026-12-24T08:00:00Z',
          resets_at: '2026-12-24T08:00:00Z',
          retry_after_sec: 60,
        };
        const batch = [
          { id: msg.id, result: { turn: { id: turnId, status: 'inProgress', items: [], error: null } } },
          { method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress', items: [], error: null } } },
          { method: 'error', params: { threadId, turnId, willRetry: false, error: quotaErr } },
          { method: 'turn/completed', params: { threadId, turnId, turn: { id: turnId, status: 'failed', items: [], error: quotaErr, durationMs: 1 } } },
        ].map((o) => JSON.stringify(o)).join('\\n') + '\\n';
        process.stdout.write(batch);
        break;
      }

      send({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress', items: [], error: null } } });
      send({ method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress', items: [], error: null } } });

      if (promptText.includes('[EMIT_ACCOUNT_UPDATED]')) {
        send({ method: 'account/updated', params: { reason: 'background_refresh' } });
      }

      if (promptText.includes('[QUOTA_LIMIT_TEST]') && !st.quotaCleared && !startupAccount.quotaCleared) {
        setTimeout(() => {
          send({
            method: 'item/completed',
            params: {
              threadId,
              turnId,
              completedAtMs: Date.now(),
              item: { type: 'plan', id: 'plan_q1', text: '1. Partial edits done\\n2. Remaining tests pending' },
            },
          });
          send({
            method: 'item/completed',
            params: {
              threadId,
              turnId,
              completedAtMs: Date.now(),
              item: { type: 'fileChange', id: 'fc_q1', status: 'completed', changes: [{ path: 'src/quota-work.js', kind: 'update', diff: '' }] },
            },
          });
          const quotaErr = {
            code: 'usage_limit_reached',
            message: 'You hit your usage limit. usage_limit_reached; resets at 2026-12-24T05:00:00Z',
            resets_at: '2026-12-24T05:00:00Z',
            retry_after_sec: 120,
          };
          send({
            method: 'error',
            params: { threadId, turnId, willRetry: false, error: quotaErr },
          });
          send({
            method: 'turn/completed',
            params: {
              threadId,
              turnId,
              turn: { id: turnId, status: 'failed', items: [], error: quotaErr, durationMs: 18 },
            },
          });
        }, 15);
      } else if (promptText.includes('[SLOW_WAIT]')) {
        const timer = setTimeout(() => {
          finishNormalTurn(threadId, turnId, 'Slow task finished after wait.');
        }, 450);
        pendingTimers.set(turnId, timer);
      } else if (promptText.includes('[APPROVAL_TEST]')) {
        const reqId = 9000 + seq++;
        pendingServerRequests.set(reqId, (res) => {
          const st2 = loadState();
          st2.approvals.push(res);
          saveState(st2);
          finishNormalTurn(threadId, turnId, 'Completed with approval decision: ' + JSON.stringify(res));
        });
        send({
          id: reqId,
          method: 'item/commandExecution/requestApproval',
          params: { threadId, turnId, itemId: 'cmd_1', command: 'rm -rf /tmp/fake' },
        });
      } else if (promptText.includes('[USER_INPUT_TEST]')) {
        const reqId = 9500 + seq++;
        pendingServerRequests.set(reqId, (res) => {
          const st2 = loadState();
          st2.userAnswers.push(res);
          saveState(st2);
          const chosen = res?.answers?.q_mode?.answers?.[0] || 'none';
          finishNormalTurn(threadId, turnId, 'Resumed after user input: ' + chosen);
        });
        send({
          id: reqId,
          method: 'item/tool/requestUserInput',
          params: {
            threadId,
            turnId,
            itemId: 'ask_1',
            isBlocking: true,
            questions: [
              { id: 'q_mode', header: 'Target Mode', question: 'Proceed with deploy?', isOther: false, isSecret: false, options: [{ label: 'yes', description: 'Proceed' }] },
            ],
          },
        });
      } else if (promptText.includes('[UNICODE_PAGE]')) {
        setTimeout(() => {
          finishNormalTurn(threadId, turnId, 'Alpha🚀Beta🧪Gamma✨Delta🔥Epsilon'.repeat(4));
        }, 15);
      } else {
        setTimeout(() => {
          finishNormalTurn(threadId, turnId, 'Ack: ' + promptText.split('\\n').pop());
        }, 15);
      }
      break;
    }
    case 'turn/steer': {
      const st = loadState();
      st.modelCalls += 1;
      st.steered.push(msg.params);
      saveState(st);
      send({ id: msg.id, result: { turnId: msg.params.expectedTurnId } });
      break;
    }
    case 'turn/interrupt': {
      const st = loadState();
      st.interrupted.push(msg.params);
      saveState(st);
      const timer = pendingTimers.get(msg.params.turnId);
      if (timer) {
        clearTimeout(timer);
        pendingTimers.delete(msg.params.turnId);
      }
      if (st.completeOnInterrupt) {
        finishNormalTurn(msg.params.threadId, msg.params.turnId, 'Completed right as interrupt arrived.');
        send({ id: msg.id, result: {} });
        break;
      }
      send({ id: msg.id, result: {} });
      send({
        method: 'turn/completed',
        params: {
          threadId: msg.params.threadId,
          turn: { id: msg.params.turnId, status: 'interrupted', items: [], error: null, durationMs: 25 },
        },
      });
      break;
    }
    default:
      send({ id: msg.id, error: { code: -32601, message: 'Unknown method ' + msg.method } });
  }
}

function finishNormalTurn(threadId, turnId, text) {
  send({
    method: 'item/completed',
    params: {
      threadId,
      turnId,
      completedAtMs: Date.now(),
      item: { type: 'plan', id: 'plan_1', text: '1. Inspect workspace\\n2. Return verified output' },
    },
  });
  send({
    method: 'item/completed',
    params: {
      threadId,
      turnId,
      completedAtMs: Date.now(),
      item: { type: 'commandExecution', id: 'cmd_1', command: 'node -v', cwd: '/repo', status: 'completed', exitCode: 0, durationMs: 8, aggregatedOutput: 'v24.18.0' },
    },
  });
  send({
    method: 'item/completed',
    params: {
      threadId,
      turnId,
      completedAtMs: Date.now(),
      item: { type: 'fileChange', id: 'fc_1', status: 'completed', changes: [{ path: 'src/demo.js', kind: 'update', diff: '' }] },
    },
  });
  send({
    method: 'item/agentMessage/delta',
    params: { threadId, turnId, itemId: 'msg_1', delta: text },
  });
  send({
    method: 'item/completed',
    params: {
      threadId,
      turnId,
      completedAtMs: Date.now(),
      item: { type: 'agentMessage', id: 'msg_1', text },
    },
  });
  send({
    method: 'thread/tokenUsage/updated',
    params: { threadId, turnId, tokenUsage: { total: { totalTokens: 120 }, last: { totalTokens: 120 }, modelContextWindow: 200000 } },
  });
  send({
    method: 'turn/completed',
    params: {
      threadId,
      turnId,
      turn: { id: turnId, status: 'completed', items: [], error: null, durationMs: 20 },
    },
  });
}
`;
  fs.writeFileSync(scriptPath, scriptSource, 'utf8');
  return scriptPath;
}

test('gpt_doctor performs zero-model check and filters retired/hidden models cleanly', async () => {
  const tmp = makeTempDir('gpt-bridge-doc-');
  const stateFile = path.join(tmp, 'state.json');
  const fakeBin = writeFakeAppServerFixture(tmp, stateFile);
  const manager = new GptAgentManager({ env: makeTestEnv(tmp, fakeBin) });

  try {
    const report = await manager.doctor();
    assert.equal(report.ok, true);
    assert.equal(report.modelCalls, 0);
    assert.equal(report.auth.authMethod, 'chatgpt');
    assert.equal(report.auth.hasTokenField, false);
    const ids = report.models.map((m) => m.model);
    assert.ok(ids.includes('gpt-6.2-sol'));
    assert.ok(ids.includes('gpt-6.3-preview'), 'dynamic live catalog model should be visible');
    assert.ok(!ids.includes('gpt-5.6-luna'), 'retired model must be filtered out by default');
    assert.ok(!ids.includes('gpt-hidden-internal'), 'hidden model must be filtered out when includeHidden=false');

    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(state.threads.length, 0);
  } catch (err) {
    if (err.code === 'ENOENT') throw err;
    throw err;
  } finally {
    await manager.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('unwrapCodexLauncher unwraps Windows codex.cmd to @openai/codex/bin/codex.js', () => {
  if (process.platform !== 'win32') return;
  const tmp = makeTempDir('gpt-bridge-unwrap-');
  try {
    const cmdPath = path.join(tmp, 'codex.cmd');
    const jsPath = path.join(tmp, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    fs.mkdirSync(path.dirname(jsPath), { recursive: true });
    fs.writeFileSync(cmdPath, '@echo off', 'utf8');
    fs.writeFileSync(jsPath, 'console.log("ok")', 'utf8');

    const unwrapped = unwrapCodexLauncher(cmdPath);
    assert.equal(unwrapped.kind, 'unwrapped-npm-js');
    assert.equal(unwrapped.command, process.execPath);
    assert.deepEqual(unwrapped.argsPrefix, [jsPath]);
    assert.equal(unwrapped.useCrossSpawn, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('spawnAgent enforces WORKSPACE_BUSY for overlapping rw dirs, allows concurrent ro, and deduplicates requestId', async () => {
  const tmp = makeTempDir('gpt-bridge-ws-');
  const repo = path.join(tmp, 'repo');
  const subDir = path.join(repo, 'pkg');
  const otherWorktree = path.join(tmp, 'share-2');
  fs.mkdirSync(subDir, { recursive: true });
  fs.mkdirSync(otherWorktree, { recursive: true });
  const fakeBin = writeFakeAppServerFixture(tmp, path.join(tmp, 'state.json'));
  const manager = new GptAgentManager({ env: makeTestEnv(tmp, fakeBin) });

  try {
    const writer1 = await manager.spawnAgent({
      requestId: 'req-w1',
      role: 'writer-1',
      prompt: '[SLOW_WAIT] write changes',
      cwd: repo,
      mode: 'rw',
    });
    assert.equal(writer1.ok, true);
    assert.equal(writer1.deduplicated, false);

    // Idempotent retry with same requestId returns existing handle
    const dup = await manager.spawnAgent({
      requestId: 'req-w1',
      role: 'writer-1',
      prompt: '[SLOW_WAIT] write changes',
      cwd: repo,
      mode: 'rw',
    });
    assert.equal(dup.ok, true);
    assert.equal(dup.deduplicated, true);
    assert.equal(dup.agentId, writer1.agentId);

    // Nested subdirectory conflict blocked immediately
    const writerConflict = await manager.spawnAgent({
      role: 'writer-2',
      prompt: 'conflicting write',
      cwd: subDir,
      mode: 'rw',
    });
    assert.equal(writerConflict.ok, false);
    assert.equal(writerConflict.errorCode, 'WORKSPACE_BUSY');

    // Concurrent read-only agent is allowed on same repo
    const roReader = await manager.spawnAgent({
      role: 'reviewer',
      prompt: 'read only audit',
      cwd: repo,
      mode: 'ro',
    });
    assert.equal(roReader.ok, true);

    // Isolated share/worktree rw agent is allowed concurrently
    const writerIsolated = await manager.spawnAgent({
      role: 'writer-isolated',
      prompt: 'isolated write',
      cwd: otherWorktree,
      mode: 'rw',
    });
    assert.equal(writerIsolated.ok, true);

    await manager.closeAgent({ agentId: writer1.agentId });
    await manager.waitAgents({ agentIds: [roReader.agentId, writerIsolated.agentId], timeoutMs: 3000 });
  } finally {
    await manager.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('spawnAgent blocks protected credential directories and unsupported reasoning efforts', async () => {
  const tmp = makeTempDir('gpt-bridge-sec-');
  const fakeBin = writeFakeAppServerFixture(tmp, path.join(tmp, 'state.json'));
  const manager = new GptAgentManager({ env: makeTestEnv(tmp, fakeBin) });

  try {
    const codexDir = path.join(os.homedir(), '.codex');
    if (fs.existsSync(codexDir)) {
      const blockedCwd = await manager.spawnAgent({ prompt: 'inspect auth', cwd: codexDir, mode: 'ro' });
      assert.equal(blockedCwd.ok, false);
      assert.equal(blockedCwd.errorCode, 'FORBIDDEN_CWD');
    }

    const badEffort = await manager.spawnAgent({
      prompt: 'check effort',
      cwd: tmp,
      model: 'gpt-6.1-terra',
      reasoningEffort: 'xhigh',
    });
    assert.equal(badEffort.ok, false);
    assert.equal(badEffort.errorCode, 'UNSUPPORTED_REASONING_EFFORT');

    const retired = await manager.spawnAgent({
      prompt: 'check retired',
      cwd: tmp,
      model: 'gpt-5.6-luna',
    });
    assert.equal(retired.ok, false);
    assert.equal(retired.errorCode, 'RETIRED_MODEL');
  } finally {
    await manager.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('steer, interrupt, followup, UTF-16 result paging, approval decline, and user input work end-to-end', async () => {
  const tmp = makeTempDir('gpt-bridge-flow-');
  const stateFile = path.join(tmp, 'state.json');
  const fakeBin = writeFakeAppServerFixture(tmp, stateFile);
  const manager = new GptAgentManager({ env: makeTestEnv(tmp, fakeBin) });

  try {
    // 1. Slow run + steer + interrupt + followup on same threadId
    const slow = await manager.spawnAgent({
      role: 'steerable',
      prompt: '[SLOW_WAIT] step 1',
      cwd: tmp,
      model: 'gpt-6.3-preview',
    });
    assert.equal(slow.ok, true);

    const steerRes = await manager.steerAgent({ agentId: slow.agentId, message: 'Focus on error handling' });
    assert.equal(steerRes.ok, true);

    const intrRes = await manager.interruptAgent({ agentId: slow.agentId });
    assert.equal(intrRes.ok, true);
    const waitAfterIntr = await manager.waitAgents({ agentIds: [slow.agentId], timeoutMs: 3000 });
    assert.equal(waitAfterIntr.agentsSummary[0].state, 'interrupted');

    const followRes = await manager.followupAgent({ agentId: slow.agentId, prompt: '[UNICODE_PAGE] continue cleanly' });
    assert.equal(followRes.ok, true);
    assert.equal(followRes.threadId, slow.threadId);
    const waitDone = await manager.waitAgents({ agentIds: [slow.agentId], timeoutMs: 3000 });
    assert.equal(waitDone.agentsSummary[0].state, 'completed');

    // UTF-16 safe paging across emoji boundary
    const p1 = manager.getResult({ agentId: slow.agentId, offset: 0, limit: 7 });
    const p2 = manager.getResult({ agentId: slow.agentId, offset: p1.nextOffset, limit: 200 });
    assert.equal(p1.hasMore, true);
    assert.equal(p1.text + p2.text, 'Alpha🚀Beta🧪Gamma✨Delta🔥Epsilon'.repeat(4));
    assert.equal(p1.structured.commands.length, 1);
    assert.equal(p1.structured.fileChanges[0].path, 'src/demo.js');

    // 2. Auto-decline ServerRequest approvals
    const approvalAgent = await manager.spawnAgent({ role: 'approver', prompt: '[APPROVAL_TEST]', cwd: tmp });
    const approvalWait = await manager.waitAgents({ agentIds: [approvalAgent.agentId], timeoutMs: 3000 });
    assert.equal(approvalWait.agentsSummary[0].state, 'completed');
    const approvalOut = manager.getResult({ agentId: approvalAgent.agentId });
    assert.match(approvalOut.text, /"decision":"decline"/);

    // 3. Interactive requestUserInput -> waiting_input -> followup answers
    const askAgent = await manager.spawnAgent({ role: 'asker', prompt: '[USER_INPUT_TEST]', cwd: tmp });
    const askWait = await manager.waitAgents({ agentIds: [askAgent.agentId], timeoutMs: 3000 });
    assert.equal(askWait.agentsSummary[0].state, 'waiting_input');
    assert.equal(askWait.agentsSummary[0].pendingQuestions[0].id, 'q_mode');

    const answerRes = await manager.followupAgent({
      agentId: askAgent.agentId,
      answers: { q_mode: ['yes'] },
    });
    assert.equal(answerRes.ok, true);
    assert.equal(answerRes.resumedFromInput, true);
    const resumedWait = await manager.waitAgents({ agentIds: [askAgent.agentId], timeoutMs: 3000 });
    assert.equal(resumedWait.agentsSummary[0].state, 'completed');
    assert.match(manager.getResult({ agentId: askAgent.agentId }).text, /Resumed after user input: yes/);
  } finally {
    await manager.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('duplex MCP roots cache changes only fresh work and never replaces a saved cwd', async () => {
  const tmp = fs.realpathSync(makeTempDir('bridge-roots-'));
  const first = path.join(tmp, 'workspace #1');
  const second = path.join(tmp, 'workspace #2');
  for (const dir of [first, second]) fs.mkdirSync(dir);
  const stateFile = path.join(tmp, 'state.json');
  const env = makeTestEnv(tmp, writeFakeAppServerFixture(tmp, stateFile));
  delete env.GPT_BRIDGE_DEFAULT_CWD;
  const client = new Client({ name: 'roots-client', version: '1' }, { capabilities: { roots: { listChanged: true } } });
  const listed = [];
  let active = first;
  client.setRequestHandler(ListRootsRequestSchema, async () => {
    listed.push(active);
    return { roots: [env.CODEX_HOME, active].map(dir => ({ uri: pathToFileURL(dir).href })) };
  });
  async function call(name, args = {}) {
    const response = await client.callTool({ name, arguments: args });
    const result = JSON.parse(response.content[0].text);
    assert.equal(result.ok, true, result.error);
    return result;
  }
  async function run(taskKey, expected, extra = {}) {
    const spawned = await call('gpt_spawn_agent', { taskKey, prompt: 'Check workspace', mode: 'ro', ...extra });
    const { agentId } = spawned;
    const waited = await call('gpt_wait_agents', { agentIds: [agentId], timeoutMs: 5000 });
    assert.equal(waited.agentsSummary[0].state, 'completed');
    assert.equal((await call('gpt_result', { agentId })).cwd, expected);
    await call('gpt_close_agent', { agentId, forgetTask: false });
    return spawned.threadId;
  }
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [path.join(PACKAGE_ROOT, 'index.js')], env, cwd: tmp,
    }));
    await call('gpt_doctor');
    await call('gpt_list_agents');
    await run('explicit', second, { cwd: second });
    assert.deepEqual(listed, []);
    const original = await run('saved', first);
    await run('cached', first);
    active = second;
    await client.sendRootsListChanged();
    assert.equal(await run('saved', first), original);
    const fork = await call('gpt_fork_agent', { sourceTaskKey: 'saved', taskKey: 'inherited', mode: 'ro' });
    assert.equal((await call('gpt_result', { agentId: fork.agentId })).cwd, first);
    await call('gpt_close_agent', { agentId: fork.agentId });
    assert.deepEqual(listed, [first]);
    await run('changed', second);
    assert.deepEqual(listed, [first, second]);
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(state.resumed[0].hasCwd, false);
    assert.equal(state.forked[0].passedCwd, null);
  } finally {
    await client.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('MCP stdio server exposes all 11 tools and runs doctor/spawn/fork/wait/result/close lifecycle', async () => {
  const tmp = makeTempDir('gpt-bridge-mcp-');
  const shareDir = path.join(tmp, 'share-branch');
  fs.mkdirSync(shareDir, { recursive: true });
  const stateFile = path.join(tmp, 'state.json');
  const fakeBin = writeFakeAppServerFixture(tmp, stateFile);
  const client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: {} });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(PACKAGE_ROOT, 'index.js')],
    env: makeTestEnv(tmp, fakeBin),
  });

  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      'gpt',
      'gpt_close_agent',
      'gpt_doctor',
      'gpt_followup',
      'gpt_fork_agent',
      'gpt_interrupt',
      'gpt_list_agents',
      'gpt_result',
      'gpt_spawn_agent',
      'gpt_steer',
      'gpt_wait_agents',
    ]);

    const doctorTool = tools.find((t) => t.name === 'gpt_doctor');
    const spawnTool = tools.find((t) => t.name === 'gpt_spawn_agent');
    const followupTool = tools.find((t) => t.name === 'gpt_followup');
    const forkTool = tools.find((t) => t.name === 'gpt_fork_agent');
    assert.ok(doctorTool.inputSchema.properties.reloadAuth);
    assert.ok(doctorTool.inputSchema.properties.forceReload);
    assert.equal(spawnTool.inputSchema.properties.reasoningEffort.enum, undefined);
    assert.equal(spawnTool.inputSchema.properties.ephemeral.default, false);
    assert.equal(spawnTool.inputSchema.properties.mode.default, 'rw');
    assert.ok(spawnTool.inputSchema.properties.taskKey);
    assert.ok(spawnTool.inputSchema.properties.reloadAuth);
    assert.ok(spawnTool.inputSchema.properties.resumeCheckpoint);
    assert.ok(spawnTool.inputSchema.properties.allowAccountRollover);
    assert.equal(followupTool.inputSchema.properties.effort.enum, undefined);
    assert.ok(followupTool.inputSchema.properties.threadId);
    assert.ok(followupTool.inputSchema.properties.taskKey);
    assert.ok(followupTool.inputSchema.properties.reloadAuth);
    assert.ok(followupTool.inputSchema.properties.resumeCheckpoint);
    assert.ok(followupTool.inputSchema.properties.allowAccountRollover);
    assert.ok(forkTool.inputSchema.properties.sourceTaskKey);
    assert.ok(forkTool.inputSchema.properties.reloadAuth);
    assert.ok(forkTool.inputSchema.properties.allowAccountRollover);

    const docRes = await client.callTool({ name: 'gpt_doctor', arguments: {} });
    const docJson = JSON.parse(docRes.content[0].text);
    assert.equal(docJson.ok, true);
    assert.equal(docJson.modelCalls, 0);
    assert.equal(docJson.capabilities.threadFork, true);
    assert.equal(docJson.capabilities.taskKeyStore, true);

    const spawnRes = await client.callTool({
      name: 'gpt_spawn_agent',
      arguments: { prompt: 'Verify MCP stdio roundtrip', cwd: tmp, mode: 'ro', taskKey: 'mcp-parent' },
    });
    const spawned = JSON.parse(spawnRes.content[0].text);
    assert.equal(spawned.ok, true);
    assert.equal(spawned.taskKey, 'mcp-parent');

    const waitRes = await client.callTool({
      name: 'gpt_wait_agents',
      arguments: { agentIds: [spawned.agentId], timeoutMs: 3000 },
    });
    const waited = JSON.parse(waitRes.content[0].text);
    assert.equal(waited.agentsSummary[0].state, 'completed');

    const forkRes = await client.callTool({
      name: 'gpt_fork_agent',
      arguments: { sourceTaskKey: 'mcp-parent', cwd: shareDir, prompt: 'Fork branch check', taskKey: 'mcp-branch' },
    });
    const forked = JSON.parse(forkRes.content[0].text);
    assert.equal(forked.ok, true);
    assert.equal(forked.forked, true);
    assert.equal(forked.parentThreadId, spawned.threadId);

    const waitFork = await client.callTool({
      name: 'gpt_wait_agents',
      arguments: { agentIds: [forked.agentId], timeoutMs: 3000 },
    });
    assert.equal(JSON.parse(waitFork.content[0].text).agentsSummary[0].state, 'completed');

    const resultRes = await client.callTool({
      name: 'gpt_result',
      arguments: { agentId: spawned.agentId },
    });
    const resultJson = JSON.parse(resultRes.content[0].text);
    assert.match(resultJson.text, /Verify MCP stdio roundtrip/);

    const closeRes = await client.callTool({
      name: 'gpt_close_agent',
      arguments: { agentId: spawned.agentId },
    });
    assert.equal(JSON.parse(closeRes.content[0].text).state, 'closed');
    await client.callTool({ name: 'gpt_close_agent', arguments: { agentId: forked.agentId } });
  } finally {
    await client.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('spawnAgent unlocks max/ultra/persistent efforts and defaults to ephemeral=false and mode=rw', async () => {
  const tmp = makeTempDir('gpt-bridge-ultra-');
  const dir1 = path.join(tmp, 'work-1');
  const dir2 = path.join(tmp, 'work-2');
  fs.mkdirSync(dir1, { recursive: true });
  fs.mkdirSync(dir2, { recursive: true });
  const stateFile = path.join(tmp, 'state.json');
  const fakeBin = writeFakeAppServerFixture(tmp, stateFile);
  const manager = new GptAgentManager({ env: makeTestEnv(tmp, fakeBin) });

  try {
    const ultra = await manager.spawnAgent({
      role: 'deep-architect',
      prompt: 'Run ultra analysis',
      cwd: dir1,
      model: 'gpt-6.3-astra',
      reasoningEffort: 'ultra',
    });
    assert.equal(ultra.ok, true);
    assert.equal(ultra.mode, 'rw');
    assert.equal(ultra.ephemeral, false);
    assert.equal(ultra.reasoningEffort, 'ultra');
    await manager.waitAgents({ agentIds: [ultra.agentId], timeoutMs: 3000 });

    const maxFollow = await manager.followupAgent({
      agentId: ultra.agentId,
      prompt: 'Switch to max',
      effort: 'max',
    });
    assert.equal(maxFollow.ok, true);
    assert.equal(maxFollow.reasoningEffort, 'max');
    await manager.waitAgents({ agentIds: [ultra.agentId], timeoutMs: 3000 });

    const persistentFollow = await manager.followupAgent({
      agentId: ultra.agentId,
      prompt: 'Switch to persistent',
      reasoningEffort: 'persistent',
    });
    assert.equal(persistentFollow.ok, true);
    assert.equal(persistentFollow.reasoningEffort, 'persistent');
    await manager.waitAgents({ agentIds: [ultra.agentId], timeoutMs: 3000 });

    const eph = await manager.spawnAgent({
      role: 'scratch',
      prompt: 'Ephemeral run',
      cwd: dir2,
      ephemeral: true,
    });
    assert.equal(eph.ok, true);
    assert.equal(eph.ephemeral, true);
    await manager.waitAgents({ agentIds: [eph.agentId], timeoutMs: 3000 });

    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(state.threads[0].ephemeral, false);
    assert.equal(state.threads[0].sandbox, 'workspace-write');
    assert.equal(state.threads[1].ephemeral, true);
    assert.deepEqual(
      state.turns.slice(0, 3).map((t) => t.effort),
      ['ultra', 'max', 'persistent'],
    );
  } finally {
    await manager.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('persisted threadId resumes across manager restarts via spawnAgent and followupAgent', async () => {
  const tmp = makeTempDir('gpt-bridge-resume-');
  const repoDir = path.join(tmp, 'repo');
  const ephDir = path.join(tmp, 'eph');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(ephDir, { recursive: true });
  const stateFile = path.join(tmp, 'state.json');
  const fakeBin = writeFakeAppServerFixture(tmp, stateFile);

  const manager1 = new GptAgentManager({ env: makeTestEnv(tmp, fakeBin) });
  let durableThreadId;
  let ephemeralThreadId;
  try {
    const spawned = await manager1.spawnAgent({
      role: 'long-runner',
      prompt: 'Phase 1',
      cwd: repoDir,
      model: 'gpt-6.3-astra',
      reasoningEffort: 'ultra',
    });
    assert.equal(spawned.ok, true);
    assert.equal(spawned.ephemeral, false);
    durableThreadId = spawned.threadId;
    await manager1.waitAgents({ agentIds: [spawned.agentId], timeoutMs: 3000 });

    const eph = await manager1.spawnAgent({
      role: 'ephemeral-runner',
      prompt: 'Disposable',
      cwd: ephDir,
      ephemeral: true,
    });
    assert.equal(eph.ok, true);
    ephemeralThreadId = eph.threadId;
    await manager1.waitAgents({ agentIds: [eph.agentId], timeoutMs: 3000 });
  } finally {
    await manager1.shutdown();
  }

  const manager2 = new GptAgentManager({ env: makeTestEnv(tmp, fakeBin) });
  try {
    const invalid = await manager2.spawnAgent({ threadId: '--bad-flag', prompt: 'Reject' });
    assert.equal(invalid.ok, false);
    assert.equal(invalid.errorCode, 'INVALID_THREAD_ID');

    const resumed = await manager2.spawnAgent({
      threadId: durableThreadId,
      prompt: 'Phase 2',
    });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.ephemeral, false);
    assert.equal(resumed.model, 'gpt-6.3-astra');
    assert.equal(resumed.cwd, fs.realpathSync(repoDir));
    const wait2 = await manager2.waitAgents({ agentIds: [resumed.agentId], timeoutMs: 3000 });
    assert.equal(wait2.agentsSummary[0].state, 'completed');
  } finally {
    await manager2.shutdown();
  }

  const manager3 = new GptAgentManager({ env: makeTestEnv(tmp, fakeBin) });
  try {
    const resumedFollow = await manager3.followupAgent({
      threadId: durableThreadId,
      prompt: 'Phase 3',
      effort: 'max',
    });
    assert.equal(resumedFollow.ok, true);
    assert.equal(resumedFollow.resumed, true);
    assert.equal(resumedFollow.reasoningEffort, 'max');
    const wait3 = await manager3.waitAgents({ agentIds: [resumedFollow.agentId], timeoutMs: 3000 });
    assert.equal(wait3.agentsSummary[0].state, 'completed');

    const ephResume = await manager3.spawnAgent({
      threadId: ephemeralThreadId,
      prompt: 'Should fail',
    });
    assert.equal(ephResume.ok, false);
    assert.equal(ephResume.errorCode, 'THREAD_RESUME_FAILED');

    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(state.resumed.length, 2);
  } finally {
    await manager3.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('followupAgent supports mid-session mode switch and respects WORKSPACE_BUSY', async () => {
  const tmp = makeTempDir('gpt-bridge-mode-');
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const stateFile = path.join(tmp, 'state.json');
  const fakeBin = writeFakeAppServerFixture(tmp, stateFile);
  const manager = new GptAgentManager({ env: makeTestEnv(tmp, fakeBin) });

  try {
    const reader = await manager.spawnAgent({
      role: 'reviewer',
      prompt: 'Inspect first',
      cwd: repoDir,
      mode: 'ro',
    });
    assert.equal(reader.ok, true);
    await manager.waitAgents({ agentIds: [reader.agentId], timeoutMs: 3000 });

    const activeWriter = await manager.spawnAgent({
      role: 'active-writer',
      prompt: '[SLOW_WAIT] write now',
      cwd: repoDir,
      mode: 'rw',
    });
    assert.equal(activeWriter.ok, true);

    const blockedUpgrade = await manager.followupAgent({
      agentId: reader.agentId,
      prompt: 'Now edit files',
      mode: 'rw',
    });
    assert.equal(blockedUpgrade.ok, false);
    assert.equal(blockedUpgrade.errorCode, 'WORKSPACE_BUSY');

    await manager.closeAgent({ agentId: activeWriter.agentId });

    const upgraded = await manager.followupAgent({
      agentId: reader.agentId,
      prompt: 'Now edit files',
      mode: 'rw',
    });
    assert.equal(upgraded.ok, true);
    assert.equal(upgraded.mode, 'rw');
    await manager.waitAgents({ agentIds: [reader.agentId], timeoutMs: 3000 });

    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const lastTurn = state.turns.at(-1);
    assert.deepEqual(lastTurn.sandboxPolicy, { type: 'workspaceWrite' });
  } finally {
    await manager.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('taskKey auto-persists threadId across closeAgent and full manager restarts, preserves parent mode/prefix on resume, and supports resetTask', async () => {
  const tmp = makeTempDir('gpt-bridge-taskkey-');
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const stateFile = path.join(tmp, 'state.json');
  const fakeBin = writeFakeAppServerFixture(tmp, stateFile);
  const env = makeTestEnv(tmp, fakeBin);

  let originalThreadId;
  const manager1 = new GptAgentManager({ env });
  try {
    const badKey = await manager1.spawnAgent({ taskKey: '../escape', prompt: 'Reject' });
    assert.equal(badKey.ok, false);
    assert.equal(badKey.errorCode, 'INVALID_TASK_KEY');

    const ephTask = await manager1.spawnAgent({ taskKey: 'my-task', ephemeral: true, prompt: 'Reject' });
    assert.equal(ephTask.ok, false);
    assert.equal(ephTask.errorCode, 'INVALID_EPHEMERAL');

    const spawned = await manager1.spawnAgent({
      taskKey: 'swarm/auth-audit',
      role: 'auditor',
      prompt: 'Wave 1 read repo',
      cwd: repoDir,
      model: 'gpt-6.3-astra',
      mode: 'ro',
      reasoningEffort: 'ultra',
    });
    assert.equal(spawned.ok, true);
    assert.equal(spawned.taskKey, 'swarm/auth-audit');
    originalThreadId = spawned.threadId;
    await manager1.waitAgents({ agentIds: [spawned.agentId], timeoutMs: 3000 });

    // Closing agent keeps taskKey mapping on disk unless forgetTask=true
    const closed = await manager1.closeAgent({ agentId: spawned.agentId });
    assert.equal(closed.ok, true);
    assert.equal(closed.forgotTask, false);
    const listed = manager1.listAgents({ includeSavedTasks: true });
    assert.equal(listed.savedTasks.length, 1);
    assert.equal(listed.savedTasks[0].threadId, originalThreadId);
  } finally {
    await manager1.shutdown();
  }

  // Manager 2 (after MCP restart): auto-resumes via taskKey without passing threadId/mode/model
  const manager2 = new GptAgentManager({ env });
  try {
    const missingTask = await manager2.followupAgent({ taskKey: 'nonexistent-task', prompt: 'Check' });
    assert.equal(missingTask.ok, false);
    assert.equal(missingTask.errorCode, 'TASK_NOT_FOUND');

    const resumedByTask = await manager2.spawnAgent({
      taskKey: 'swarm/auth-audit',
      prompt: 'Wave 2 continue',
    });
    assert.equal(resumedByTask.ok, true);
    assert.equal(resumedByTask.resumed, true);
    assert.equal(resumedByTask.threadId, originalThreadId);
    assert.equal(resumedByTask.mode, 'ro');
    assert.equal(resumedByTask.model, 'gpt-6.3-astra');
    await manager2.waitAgents({ agentIds: [resumedByTask.agentId], timeoutMs: 3000 });
  } finally {
    await manager2.shutdown();
  }

  // Manager 3: followupAgent directly by taskKey, then resetTask=true starts a new thread
  const manager3 = new GptAgentManager({ env });
  try {
    const followByTask = await manager3.followupAgent({
      taskKey: 'swarm/auth-audit',
      prompt: 'Wave 3 followup by taskKey',
      effort: 'max',
    });
    assert.equal(followByTask.ok, true);
    assert.equal(followByTask.resumed, true);
    assert.equal(followByTask.threadId, originalThreadId);
    assert.equal(followByTask.mode, 'ro');
    assert.equal(followByTask.reasoningEffort, 'max');
    await manager3.waitAgents({ agentIds: [followByTask.agentId], timeoutMs: 3000 });

    const reset = await manager3.spawnAgent({
      taskKey: 'swarm/auth-audit',
      resetTask: true,
      prompt: 'Fresh start',
      cwd: repoDir,
      model: 'gpt-6.2-sol',
    });
    assert.equal(reset.ok, true);
    assert.equal(reset.resumed, false);
    assert.notEqual(reset.threadId, originalThreadId);
    await manager3.waitAgents({ agentIds: [reset.agentId], timeoutMs: 3000 });

    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(state.resumed.length, 2);
    // Explicit parent/persisted model prevents silent config.toml fallback while explicitly passing sandbox (G02)
    assert.equal(state.resumed[0].passedSandbox, 'read-only');
    assert.equal(state.resumed[0].passedModel, 'gpt-6.3-astra');
    assert.equal(state.resumed[1].passedSandbox, 'read-only');
    assert.equal(state.resumed[1].passedModel, 'gpt-6.3-astra');
  } finally {
    await manager3.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('forkAgent forks warmed parent context into parallel isolated branches with cache-prefix preservation and guardrails', async () => {
  const tmp = makeTempDir('gpt-bridge-fork-');
  const mainRepo = path.join(tmp, 'main');
  const share1 = path.join(tmp, 'share-1');
  const share2 = path.join(tmp, 'share-2');
  fs.mkdirSync(mainRepo, { recursive: true });
  fs.mkdirSync(share1, { recursive: true });
  fs.mkdirSync(share2, { recursive: true });
  const stateFile = path.join(tmp, 'state.json');
  const fakeBin = writeFakeAppServerFixture(tmp, stateFile);
  const env = makeTestEnv(tmp, fakeBin);

  let parentThreadId;
  let parentTurnId;
  const manager1 = new GptAgentManager({ env });
  try {
    const parent = await manager1.spawnAgent({
      taskKey: 'parent-analysis',
      role: 'architect',
      prompt: 'Warm context by reading repo',
      cwd: mainRepo,
      model: 'gpt-6.3-astra',
      mode: 'ro',
      reasoningEffort: 'ultra',
    });
    assert.equal(parent.ok, true);
    parentThreadId = parent.threadId;
    parentTurnId = parent.turnId;
    await manager1.waitAgents({ agentIds: [parent.agentId], timeoutMs: 3000 });

    // Ephemeral threads cannot be forked
    const eph = await manager1.spawnAgent({
      role: 'temp',
      prompt: 'Disposable',
      cwd: share1,
      ephemeral: true,
    });
    await manager1.waitAgents({ agentIds: [eph.agentId], timeoutMs: 3000 });
    const forkEph = await manager1.forkAgent({
      sourceAgentId: eph.agentId,
      prompt: 'Try fork ephemeral',
    });
    assert.equal(forkEph.ok, false);
    assert.equal(forkEph.errorCode, 'EPHEMERAL_SOURCE_THREAD');
  } finally {
    await manager1.shutdown();
  }

  // Manager 2 (cross-restart): fork two parallel writable branches from sourceTaskKey
  const manager2 = new GptAgentManager({ env });
  try {
    const badRange = await manager2.forkAgent({
      sourceTaskKey: 'parent-analysis',
      lastTurnId: parentTurnId,
      beforeTurnId: parentTurnId,
      prompt: 'Invalid range',
    });
    assert.equal(badRange.ok, false);
    assert.equal(badRange.errorCode, 'INVALID_FORK_RANGE');

    const collidingTask = await manager2.forkAgent({
      sourceTaskKey: 'parent-analysis',
      taskKey: 'parent-analysis',
      cwd: share1,
      prompt: 'Colliding key',
    });
    assert.equal(collidingTask.ok, false);
    assert.equal(collidingTask.errorCode, 'INVALID_TASK_KEY');

    const branch1 = await manager2.forkAgent({
      sourceTaskKey: 'parent-analysis',
      taskKey: 'branch-impl-a',
      cwd: share1,
      mode: 'rw',
      prompt: '[SLOW_WAIT] Implement approach A',
      lastTurnId: parentTurnId,
    });
    assert.equal(branch1.ok, true);
    assert.equal(branch1.forked, true);
    assert.equal(branch1.parentThreadId, parentThreadId);
    assert.equal(branch1.sourceTaskKey, 'parent-analysis');
    assert.equal(branch1.taskKey, 'branch-impl-a');
    assert.equal(branch1.model, 'gpt-6.3-astra');
    assert.notEqual(branch1.threadId, parentThreadId);

    // Overlapping rw fork on share1 is blocked by WORKSPACE_BUSY
    const busyFork = await manager2.forkAgent({
      sourceTaskKey: 'parent-analysis',
      cwd: share1,
      mode: 'rw',
      prompt: 'Conflicting write fork',
    });
    assert.equal(busyFork.ok, false);
    assert.equal(busyFork.errorCode, 'WORKSPACE_BUSY');

    // Parallel rw fork on isolated share2 succeeds concurrently
    const branch2 = await manager2.forkAgent({
      sourceThreadId: parentThreadId,
      taskKey: 'branch-impl-b',
      cwd: share2,
      mode: 'rw',
      prompt: 'Implement approach B',
    });
    assert.equal(branch2.ok, true);
    assert.equal(branch2.forked, true);
    assert.equal(branch2.parentThreadId, parentThreadId);
    assert.notEqual(branch2.threadId, branch1.threadId);

    await manager2.waitAgents({ agentIds: [branch1.agentId, branch2.agentId], timeoutMs: 3000 });

    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(state.forked[0].passedModel, 'gpt-6.3-astra', 'fork explicitly pins non-retired parent model to prevent config.toml fallback');
    assert.equal(state.forked[0].lastTurnId, parentTurnId);
    assert.equal(state.forked[1].passedModel, 'gpt-6.3-astra');
  } finally {
    await manager2.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('TaskStore checkpoint bounds, computeAuthFingerprint zero-read metadata, and classifyQuotaOrAuthError five-state handling', () => {
  const tmp = makeTempDir('gpt-bridge-cp-unit-');
  const codexHome = path.join(tmp, 'fake-codex');
  try {
    // 1. Fingerprint on empty dir -> afp_none
    assert.equal(computeAuthFingerprint({ CODEX_HOME: codexHome }), 'afp_none');
    writeFakeAuthFile(codexHome, { accountId: 'acct-1', secret: 'never-read-this' });
    const fp1 = computeAuthFingerprint({ CODEX_HOME: codexHome });
    assert.match(fp1, /^afp_[0-9a-f]{16}$/);
    writeFakeAuthFile(codexHome, { accountId: 'acct-2-longer', secret: 'changed-secret-value' }, 2000);
    const fp2 = computeAuthFingerprint({ CODEX_HOME: codexHome });
    assert.match(fp2, /^afp_[0-9a-f]{16}$/);
    assert.notEqual(fp1, fp2);

    // 2. Quota/Auth classifier + strict retryAfterSec rejection of NaN/Inf/bool/negative
    const q1 = classifyQuotaOrAuthError({
      message: 'You hit your usage limit. usage_limit_reached; resets at 2026-12-24T05:00:00Z',
      resets_at: '2026-12-24T05:00:00Z',
      retry_after_sec: 90,
    });
    assert.equal(q1.errorCode, 'QUOTA_EXHAUSTED');
    assert.equal(q1.quotaExhausted, true);
    assert.equal(q1.quotaResetsAt, '2026-12-24T05:00:00Z');
    assert.equal(q1.retryAfterSec, 90);

    for (const invalidRetry of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, true, false, -5, 'NaN', 'true']) {
      const qBad = classifyQuotaOrAuthError({
        message: 'insufficient_quota: purchase more credits',
        retry_after_sec: invalidRetry,
      });
      assert.equal(qBad.errorCode, 'QUOTA_EXHAUSTED');
      assert.equal(qBad.retryAfterSec, null, `must reject invalid retryAfterSec ${String(invalidRetry)}`);
    }

    const qZero = classifyQuotaOrAuthError({
      message: 'UsageLimitExceeded: out of credits',
      retry_after_sec: 0,
    });
    assert.equal(qZero.retryAfterSec, 0, 'valid zero retryAfterSec must be preserved');

    for (const invalidReset of ['NaN', 'Infinity', '-Infinity', 'true', 'false', '-5', '0', 'null', 'undefined', '', 0, -1, Number.NaN, Number.POSITIVE_INFINITY, false, true]) {
      const qBadReset = classifyQuotaOrAuthError({
        message: 'insufficient_quota',
        resets_at: invalidReset,
      });
      assert.equal(qBadReset.errorCode, 'QUOTA_EXHAUSTED');
      assert.equal(qBadReset.quotaResetsAt, null, `must reject invalid resets_at ${String(invalidReset)}`);
    }
    const qEpochReset = classifyQuotaOrAuthError({
      message: 'insufficient_quota',
      resets_at: '1766552400',
    });
    assert.match(qEpochReset.quotaResetsAt, /^\d{4}-\d{2}-\d{2}T/);

    const a1 = classifyQuotaOrAuthError('refresh_token_expired: unauthorized');
    assert.equal(a1.errorCode, 'AUTH_REQUIRED');
    assert.equal(a1.quotaExhausted, false);

    // 3. TaskStore checkpoint CRUD, UTF-16 safe truncation, dedup/cap, LRU=200, zero credentials
    const store = new TaskStore({ storePath: path.join(tmp, 'tasks.json') });
    const emojiPrompt = 'A'.repeat(15999) + '🚀' + 'B'.repeat(50);
    const changes = Array.from({ length: 100 }, (_, i) => ({ path: `src/f${i % 85}.js`, kind: 'update' }));
    const saved = store.upsertCheckpoint({
      taskKey: 't-utf16',
      threadId: 'thr_u1',
      previousThreadId: 'thr_u0',
      role: 'author',
      cwd: tmp,
      model: 'gpt-6.3-astra',
      mode: 'rw',
      reasoningEffort: 'high',
      authFingerprint: fp1,
      lastState: 'failed',
      lastErrorCode: 'QUOTA_EXHAUSTED',
      quotaExhausted: true,
      quotaResetsAt: '2026-12-24T05:00:00Z',
      retryAfterSec: 120,
      interruptedPrompt: emojiPrompt,
      lastSummary: 'S'.repeat(4500),
      lastPlan: 'P'.repeat(2500),
      lastFileChanges: changes,
      completedTurnCount: 2,
      authToken: 'MUST_NOT_BE_PERSISTED',
    });
    assert.ok(saved.interruptedPrompt.length <= 16000);
    assert.ok(!/[\ud800-\udbff]$/.test(saved.interruptedPrompt), 'must not split trailing surrogate pair');
    assert.equal(saved.lastSummary.length, 4000);
    assert.equal(saved.lastPlan.length, 2000);
    assert.equal(saved.lastFileChanges.length, 80);
    assert.equal('authToken' in saved, false);

    assert.equal(store.getCheckpoint('thr_u1').taskKey, 't-utf16');
    assert.equal(store.getCheckpoint('t-utf16').threadId, 'thr_u1');
    assert.equal(store.listCheckpoints({ onlyQuotaExhausted: true }).length, 1);
    assert.equal(store.removeCheckpoint('thr_u1'), true);
    assert.equal(store.getCheckpoint('thr_u1'), null);

    // LRU cap = 200
    for (let i = 0; i < 205; i++) {
      store.upsertCheckpoint({
        threadId: `thr_lru_${i}`,
        lastState: 'completed',
        quotaExhausted: false,
        checkpointSavedAt: new Date(1700000000000 + i * 1000).toISOString(),
      });
    }
    const allCps = store.listCheckpoints();
    assert.equal(allCps.length, 200);
    assert.equal(store.getCheckpoint('thr_lru_0'), null, 'oldest checkpoint evicted by LRU 200');
    assert.ok(store.getCheckpoint('thr_lru_204'), 'newest checkpoint retained');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('quota exhaustion atomically persists checkpoint before waitAgents wakes and resumes without prompt after reset', async () => {
  const tmp = makeTempDir('gpt-bridge-quota-');
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const stateFile = path.join(tmp, 'state.json');
  const fakeBin = writeFakeAppServerFixture(tmp, stateFile);
  const env = makeTestEnv(tmp, fakeBin);
  writeFakeAuthFile(env.CODEX_HOME, { accountId: 'acct-a', authMethod: 'chatgpt' });

  const manager1 = new GptAgentManager({ env });
  let originalThreadId;
  try {
    const spawned = await manager1.spawnAgent({
      taskKey: 'quota-job',
      role: 'author',
      prompt: '[QUOTA_LIMIT_TEST] Implement feature alpha',
      cwd: repoDir,
      model: 'gpt-6.3-astra',
    });
    assert.equal(spawned.ok, true);
    originalThreadId = spawned.threadId;

    const waited = await manager1.waitAgents({ agentIds: [spawned.agentId], timeoutMs: 3000 });
    const summary = waited.agentsSummary[0];
    assert.equal(summary.state, 'failed');
    assert.equal(summary.errorCode, 'QUOTA_EXHAUSTED');
    assert.equal(summary.quotaExhausted, true);
    assert.equal(summary.quotaResetsAt, '2026-12-24T05:00:00Z');
    assert.equal(summary.retryAfterSec, 120);

    // Checkpoint must already be persisted atomically before waitAgents resolved
    const cp = manager1.taskStore.getCheckpoint('quota-job');
    assert.ok(cp);
    assert.equal(cp.threadId, originalThreadId);
    assert.equal(cp.quotaExhausted, true);
    assert.equal(cp.lastErrorCode, 'QUOTA_EXHAUSTED');
    assert.equal(cp.quotaResetsAt, '2026-12-24T05:00:00Z');
    assert.match(cp.interruptedPrompt, /Implement feature alpha/);
    assert.equal(cp.lastFileChanges[0].path, 'src/quota-work.js');

    const res = manager1.getResult({ agentId: spawned.agentId });
    assert.equal(res.errorCode, 'QUOTA_EXHAUSTED');
    assert.equal(res.quotaExhausted, true);

    const doc = await manager1.doctor();
    assert.equal(doc.recoverableCheckpoints.length, 1);
    assert.equal(doc.recoverableCheckpoints[0].taskKey, 'quota-job');

    // Simulate same-account quota reset
    const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    st.quotaCleared = true;
    fs.writeFileSync(stateFile, JSON.stringify(st, null, 2), 'utf8');

    // Resume by taskKey WITHOUT passing prompt -> auto-loads interruptedPrompt with workspace-check instructions
    const resumed = await manager1.followupAgent({ taskKey: 'quota-job' });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.threadId, originalThreadId);
    assert.equal(resumed.rolledOver, false);
    assert.equal(resumed.resumedFromCheckpoint, true);

    const waitedDone = await manager1.waitAgents({ agentIds: [resumed.agentId], timeoutMs: 3000 });
    assert.equal(waitedDone.agentsSummary[0].state, 'completed');
    assert.equal(waitedDone.agentsSummary[0].quotaExhausted, false);

    const stAfter = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const lastTurnPrompt = stAfter.turns.at(-1).promptText;
    assert.match(lastTurnPrompt, /git diff/i);
    assert.match(lastTurnPrompt, /Implement feature alpha/);

    const cpAfter = manager1.taskStore.getCheckpoint('quota-job');
    assert.equal(cpAfter.quotaExhausted, false);
    assert.equal(cpAfter.lastState, 'completed');
    assert.equal(cpAfter.interruptedPrompt, null);
  } finally {
    await manager1.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('background CODEX_HOME/auth.json switch hot-reloads app-server, refreshes model catalog, and rolls over cross-account checkpoint cleanly', async () => {
  const tmp = makeTempDir('gpt-bridge-switch-');
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const stateFile = path.join(tmp, 'state.json');
  const fakeBin = writeFakeAppServerFixture(tmp, stateFile);
  const env = makeTestEnv(tmp, fakeBin);
  writeFakeAuthFile(env.CODEX_HOME, {
    accountId: 'account-a',
    authMethod: 'chatgpt',
    extraModel: 'gpt-6.4-acct-a',
  });

  const manager = new GptAgentManager({ env });
  try {
    const docA = await manager.doctor();
    assert.equal(docA.ok, true);
    assert.ok(docA.models.some((m) => m.model === 'gpt-6.4-acct-a'));
    assert.equal(docA.auth.authReloaded, false);

    const spawned = await manager.spawnAgent({
      taskKey: 'cross-acct-task',
      role: 'backend-author',
      prompt: 'Phase 1 on account A',
      cwd: repoDir,
      model: 'gpt-6.3-astra',
    });
    assert.equal(spawned.ok, true);
    const oldThreadId = spawned.threadId;
    await manager.waitAgents({ agentIds: [spawned.agentId], timeoutMs: 3000 });

    // Background account switch in fake CODEX_HOME/auth.json
    writeFakeAuthFile(env.CODEX_HOME, {
      accountId: 'account-b-switched',
      authMethod: 'chatgpt',
      extraModel: 'gpt-6.4-acct-b',
      quotaCleared: true,
    }, 3000);

    // Idle doctor detects fingerprint change, restarts app-server, calls getAuthStatus({ refreshToken: true, includeToken: false }), refreshes models
    const docB = await manager.doctor();
    assert.equal(docB.ok, true);
    assert.equal(docB.auth.authReloaded, true);
    assert.equal(docB.auth.authFingerprintChanged, true);
    assert.ok(docB.models.some((m) => m.model === 'gpt-6.4-acct-b'));
    assert.ok(!docB.models.some((m) => m.model === 'gpt-6.4-acct-a'));

    const stMid = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(stMid.processStarts, 2);
    assert.ok(stMid.authChecks.every((c) => c.includeToken === false), 'must never request raw auth token');
    assert.equal(stMid.authChecks.at(-1).refreshToken, true);

    // With allowAccountRollover: false -> strictly fail-closed when Account B rejects Account A thread/resume
    const blocked = await manager.followupAgent({
      agentId: spawned.agentId,
      prompt: 'Phase 2 blocked rollover',
      allowAccountRollover: false,
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.errorCode, 'ACCOUNT_ROLLOVER_DISABLED');

    // Default allowAccountRollover: true -> rolls over seamlessly with [Checkpoint Continuation Packet]
    const rolled = await manager.followupAgent({
      agentId: spawned.agentId,
      prompt: 'Phase 2 on account B',
    });
    assert.equal(rolled.ok, true);
    assert.equal(rolled.resumed, false);
    assert.equal(rolled.rolledOver, true);
    assert.equal(rolled.previousThreadId, oldThreadId);
    assert.equal(rolled.agentId, spawned.agentId);
    assert.equal(rolled.taskKey, 'cross-acct-task');
    assert.notEqual(rolled.threadId, oldThreadId);
    assert.ok(rolled.rolloverReason);

    const waitRolled = await manager.waitAgents({ agentIds: [rolled.agentId], timeoutMs: 3000 });
    assert.equal(waitRolled.agentsSummary[0].state, 'completed');

    const stAfter = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const lastTurn = stAfter.turns.at(-1);
    assert.equal(lastTurn.accountId, 'account-b-switched');
    assert.match(lastTurn.promptText, /\[Checkpoint Continuation Packet\]/);
    assert.match(lastTurn.promptText, /cross-acct-task/);
    assert.match(lastTurn.promptText, new RegExp(oldThreadId));
    assert.match(lastTurn.promptText, /Phase 2 on account B/);

    // Persisted taskKey now points to new threadId with previousThreadId recorded
    const savedTask = manager.taskStore.get('cross-acct-task');
    assert.equal(savedTask.threadId, rolled.threadId);
  } finally {
    await manager.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('auth hot reload defers while agents are active, executes automatically once idle, and supports doctor forceReload', async () => {
  const tmp = makeTempDir('gpt-bridge-defer-');
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const stateFile = path.join(tmp, 'state.json');
  const fakeBin = writeFakeAppServerFixture(tmp, stateFile);
  const env = makeTestEnv(tmp, fakeBin);
  writeFakeAuthFile(env.CODEX_HOME, { accountId: 'acct-1', authMethod: 'chatgpt' });

  const manager = new GptAgentManager({ env });
  try {
    const slow1 = await manager.spawnAgent({
      taskKey: 'slow-inflight',
      role: 'worker',
      prompt: '[SLOW_WAIT] keep running',
      cwd: repoDir,
    });
    assert.equal(slow1.ok, true);

    // Switch fake account while slow1 is actively running
    writeFakeAuthFile(env.CODEX_HOME, { accountId: 'acct-2-deferred', authMethod: 'chatgpt', extraModel: 'gpt-6.4-acct-2' }, 3000);

    const deferredDoc = await manager.doctor();
    assert.equal(deferredDoc.ok, true);
    assert.equal(deferredDoc.auth.authReloaded, false);
    assert.equal(deferredDoc.auth.authReloadDeferred, true);
    assert.equal(deferredDoc.activeAgents, 1);

    // In-flight agent must NOT be killed and must finish normally
    const waitSlow1 = await manager.waitAgents({ agentIds: [slow1.agentId], timeoutMs: 3000 });
    assert.equal(waitSlow1.agentsSummary[0].state, 'completed');

    // Now idle -> next doctor automatically executes deferred hot reload
    const reloadedDoc = await manager.doctor();
    assert.equal(reloadedDoc.ok, true);
    assert.equal(reloadedDoc.auth.authReloaded, true);
    assert.equal(reloadedDoc.auth.authReloadDeferred, false);
    assert.ok(reloadedDoc.models.some((m) => m.model === 'gpt-6.4-acct-2'));

    // Start another active slow agent and verify doctor({ reloadAuth: true, forceReload: true }) interrupts + checkpoints + reloads
    const slow2 = await manager.spawnAgent({
      taskKey: 'force-reload-task',
      role: 'worker',
      prompt: '[SLOW_WAIT] work to interrupt',
      cwd: repoDir,
    });
    assert.equal(slow2.ok, true);

    const forced = await manager.doctor({ reloadAuth: true, forceReload: true });
    assert.equal(forced.ok, true);
    assert.equal(forced.auth.authReloaded, true);
    assert.equal(forced.activeAgents, 0);

    const cp = manager.taskStore.getCheckpoint('force-reload-task');
    assert.ok(cp);
    assert.equal(cp.lastState, 'interrupted');
    assert.match(cp.interruptedPrompt, /work to interrupt/);

    // Followup without prompt resumes from the saved checkpoint cleanly
    const resumed = await manager.followupAgent({ taskKey: 'force-reload-task' });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.resumedFromCheckpoint, true);
    const waitResumed = await manager.waitAgents({ agentIds: [resumed.agentId], timeoutMs: 3000 });
    assert.equal(waitResumed.agentsSummary[0].state, 'completed');
  } finally {
    await manager.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('forkAgent without explicit model safely ignores retired default model returned by server (#407)', async () => {
  const tmp = makeTempDir('gpt-bridge-fork407-');
  const mainDir = path.join(tmp, 'main');
  const shareDir = path.join(tmp, 'share');
  fs.mkdirSync(mainDir, { recursive: true });
  fs.mkdirSync(shareDir, { recursive: true });
  const stateFile = path.join(tmp, 'state.json');
  const fakeBin = writeFakeAppServerFixture(tmp, stateFile);
  const env = makeTestEnv(tmp, fakeBin);

  const manager = new GptAgentManager({ env });
  try {
    const parent = await manager.spawnAgent({
      taskKey: 'parent-407',
      role: 'architect',
      prompt: '[RETIRED_FORK_MODEL_TEST] warm parent',
      cwd: mainDir,
      model: 'gpt-6.3-astra',
      mode: 'ro',
    });
    assert.equal(parent.ok, true);
    await manager.waitAgents({ agentIds: [parent.agentId], timeoutMs: 3000 });

    const forked = await manager.forkAgent({
      sourceTaskKey: 'parent-407',
      taskKey: 'child-407',
      cwd: shareDir,
      mode: 'rw',
      prompt: 'Execute forked branch without passing model',
    });
    assert.equal(forked.ok, true, `expected fork to succeed without RETIRED_MODEL, got: ${JSON.stringify(forked)}`);
    assert.equal(forked.model, 'gpt-6.3-astra');
    const waitFork = await manager.waitAgents({ agentIds: [forked.agentId], timeoutMs: 3000 });
    assert.equal(waitFork.agentsSummary[0].state, 'completed');
    const st407 = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(st407.turns.at(-1).model, 'gpt-6.3-astra', 'turn/start must explicitly override retired server fork default');
    assert.equal(st407.turns.at(-1).effectiveModel, 'gpt-6.3-astra');
  } finally {
    await manager.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('legacy runCodex attaches [QUOTA_EXHAUSTED] hint when Codex CLI exits with usage limit error', async () => {
  const tmp = makeTempDir('gpt-bridge-legacy-quota-');
  const fakeScript = path.join(tmp, 'fake-codex-quota.mjs');
  fs.writeFileSync(
    fakeScript,
    `process.stderr.write('Error: You hit your usage limit. usage_limit_reached; resets at 2026-12-24T06:00:00Z\\n');\nprocess.exit(1);\n`,
    'utf8',
  );
  const wrapper = process.platform === 'win32'
    ? path.join(tmp, 'fake-codex.cmd')
    : path.join(tmp, 'fake-codex.sh');
  if (process.platform === 'win32') {
    fs.writeFileSync(wrapper, `@echo off\r\n"${process.execPath}" "${fakeScript}" %*\r\n`, 'utf8');
  } else {
    fs.writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`, { mode: 0o755 });
  }
  const prevCodexPath = process.env.CODEX_PATH;
  process.env.CODEX_PATH = wrapper;
  try {
    const res = await runCodex({ prompt: 'Trigger quota', cwd: tmp, mode: 'workspace', timeout: 5 });
    assert.equal(res.success, false);
    assert.match(res.error, /\[QUOTA_EXHAUSTED\]/);
    assert.equal(res.errorCode, 'QUOTA_EXHAUSTED');
    assert.equal(res.quotaExhausted, true);
    assert.equal(res.quotaResetsAt, '2026-12-24T06:00:00Z');
  } finally {
    if (prevCodexPath === undefined) delete process.env.CODEX_PATH;
    else process.env.CODEX_PATH = prevCodexPath;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('direct followupAgent hot-reloads on account switch without prior doctor, handles account/updated, quota RPC errors, and cross-restart quota rollover', async () => {
  const tmp = makeTempDir('gpt-bridge-edge-');
  const repoDir = path.join(tmp, 'repo');
  const shareDir = path.join(tmp, 'share');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(shareDir, { recursive: true });
  const stateFile = path.join(tmp, 'state.json');
  const fakeBin = writeFakeAppServerFixture(tmp, stateFile);
  const env = makeTestEnv(tmp, fakeBin);
  writeFakeAuthFile(env.CODEX_HOME, { accountId: 'acct-alpha', authMethod: 'chatgpt' });

  const manager1 = new GptAgentManager({ env });
  let quotaThreadId;
  try {
    // 1. Direct followupAgent by agentId after background auth switch WITHOUT calling doctor() first
    const direct = await manager1.spawnAgent({
      taskKey: 'direct-switch',
      role: 'author',
      prompt: 'Turn 1 on alpha',
      cwd: repoDir,
    });
    assert.equal(direct.ok, true);
    await manager1.waitAgents({ agentIds: [direct.agentId], timeoutMs: 3000 });

    writeFakeAuthFile(env.CODEX_HOME, { accountId: 'acct-beta', authMethod: 'chatgpt', extraModel: 'gpt-6.4-beta' }, 3000);

    // Monotonic clientInstanceSeq ensures generation changes (1:1 -> 2:1) and triggers resume -> rollover!
    const followDirect = await manager1.followupAgent({
      agentId: direct.agentId,
      prompt: '[EMIT_ACCOUNT_UPDATED] Turn 2 on beta',
    });
    assert.equal(followDirect.ok, true);
    assert.equal(followDirect.authReloaded, true);
    assert.equal(followDirect.rolledOver, true);
    assert.equal(followDirect.previousThreadId, direct.threadId);
    assert.notEqual(followDirect.threadId, direct.threadId);
    await manager1.waitAgents({ agentIds: [direct.agentId], timeoutMs: 3000 });

    // Server emitted account/updated notification -> next doctor reloads even without auth.json stat change
    const stBeforeNotifDoc = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const startsBefore = stBeforeNotifDoc.processStarts;
    const notifDoc = await manager1.doctor();
    assert.equal(notifDoc.ok, true);
    assert.equal(notifDoc.auth.authReloaded, true);
    const stAfterNotifDoc = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(stAfterNotifDoc.processStarts, startsBefore + 1);

    // 2. Synchronous RPC quota error in followupAgent's startTurn is caught, classified, and checkpointed
    const rpcFail = await manager1.followupAgent({
      agentId: direct.agentId,
      prompt: '[QUOTA_RPC_ERROR_TEST] Step blocked by RPC quota',
    });
    assert.equal(rpcFail.ok, false);
    assert.equal(rpcFail.errorCode, 'QUOTA_EXHAUSTED');
    assert.equal(rpcFail.quotaExhausted, true);
    assert.equal(rpcFail.quotaResetsAt, '2026-12-24T07:00:00Z');
    assert.equal(rpcFail.retryAfterSec, 45);
    assert.equal(rpcFail.checkpointSaved, true);
    quotaThreadId = rpcFail.threadId;

    // 3. forkAgent under account switch: fail-closed when allowAccountRollover=false, rollover when true
    writeFakeAuthFile(env.CODEX_HOME, { accountId: 'acct-gamma', authMethod: 'chatgpt', quotaCleared: true }, 6000);
    const forkBlocked = await manager1.forkAgent({
      sourceTaskKey: 'direct-switch',
      taskKey: 'direct-switch-fork-blocked',
      cwd: shareDir,
      prompt: 'Should fail closed',
      allowAccountRollover: false,
    });
    assert.equal(forkBlocked.ok, false);
    assert.equal(forkBlocked.errorCode, 'ACCOUNT_ROLLOVER_DISABLED');

    const forkRolled = await manager1.forkAgent({
      sourceTaskKey: 'direct-switch',
      taskKey: 'direct-switch-fork',
      cwd: shareDir,
      prompt: 'Fork rolled over on gamma',
    });
    assert.equal(forkRolled.ok, true);
    assert.equal(forkRolled.forked, true);
    assert.equal(forkRolled.rolledOver, true);
    assert.equal(forkRolled.parentThreadId, quotaThreadId);
    await manager1.waitAgents({ agentIds: [forkRolled.agentId], timeoutMs: 3000 });
  } finally {
    await manager1.shutdown();
  }

  // 4. Cross-restart prompt-less recovery after quota + account switch clears superseded old checkpoint
  const manager2 = new GptAgentManager({ env });
  try {
    const recovered = await manager2.followupAgent({ taskKey: 'direct-switch' });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.rolledOver, true);
    assert.equal(recovered.resumedFromCheckpoint, true);
    assert.equal(recovered.previousThreadId, quotaThreadId);
    assert.notEqual(recovered.threadId, quotaThreadId);

    const waitRec = await manager2.waitAgents({ agentIds: [recovered.agentId], timeoutMs: 3000 });
    assert.equal(waitRec.agentsSummary[0].state, 'completed');

    // Superseded quota checkpoint from old thread must be cleaned up (no ghost recoverableCheckpoints)
    const docAfter = await manager2.doctor();
    assert.equal(docAfter.recoverableCheckpoints.filter((c) => c.taskKey === 'direct-switch').length, 0);
  } finally {
    await manager2.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Wave 1 P0/P1 regressions: in-memory followupAgent({ taskKey, prompt }), forgetTask cleanup, concurrent TOCTOU guard, rollover/forceReload ordering', async () => {
  const tmp = makeTempDir('gpt-bridge-w1-reg-');
  const repoDir = path.join(tmp, 'repo');
  const repo2Dir = path.join(tmp, 'repo2');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(repo2Dir, { recursive: true });
  const stateFile = path.join(tmp, 'state.json');
  const fakeBin = writeFakeAppServerFixture(tmp, stateFile);
  const env = makeTestEnv(tmp, fakeBin);
  writeFakeAuthFile(env.CODEX_HOME, { accountId: 'acct-1', authMethod: 'chatgpt' });

  const manager = new GptAgentManager({ env });
  try {
    // 1. P0 regression: in-memory followupAgent({ taskKey, prompt }) must NOT throw ReferenceError: resetTask
    const spawned = await manager.spawnAgent({
      taskKey: 'inmem-key',
      role: 'author',
      prompt: 'Wave 1 turn',
      cwd: repoDir,
    });
    assert.equal(spawned.ok, true);
    await manager.waitAgents({ agentIds: [spawned.agentId], timeoutMs: 3000 });

    const inMemFollow = await manager.followupAgent({
      taskKey: 'inmem-key',
      prompt: 'Wave 2 in-memory followup by taskKey',
    });
    assert.equal(inMemFollow.ok, true);
    assert.equal(inMemFollow.agentId, spawned.agentId);
    assert.equal(inMemFollow.threadId, spawned.threadId);
    await manager.waitAgents({ agentIds: [spawned.agentId], timeoutMs: 3000 });

    // 2. P1 #2 regression: closeAgent({ forgetTask: true }) clears checkpoints and closed agent.taskKey (no ghost resurrection)
    const closedForgot = await manager.closeAgent({ agentId: spawned.agentId, forgetTask: true });
    assert.equal(closedForgot.ok, true);
    assert.equal(closedForgot.forgotTask, true);
    assert.equal(manager.taskStore.get('inmem-key'), null);
    assert.equal(manager.taskStore.getCheckpoint('inmem-key'), null);
    assert.equal(manager.taskStore.getCheckpoint(spawned.threadId), null);

    const respawned = await manager.spawnAgent({
      taskKey: 'inmem-key',
      role: 'author',
      prompt: 'Fresh task after forgetTask',
      cwd: repoDir,
    });
    assert.equal(respawned.ok, true);
    assert.equal(respawned.resumed, false);
    assert.notEqual(respawned.threadId, spawned.threadId, 'forgotten taskKey must NOT resurrect old thread');
    await manager.waitAgents({ agentIds: [respawned.agentId], timeoutMs: 3000 });
    await manager.closeAgent({ agentId: respawned.agentId, forgetTask: true });

    // 3. P1 #3 regression: concurrent Promise.all([spawnAgent(rw), spawnAgent(rw)]) on same cwd enforces WORKSPACE_BUSY
    //    AND concurrent doctor() during slow thread/start defers auth reload instead of killing in-flight RPC
    const stSlow = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    stSlow.slowThreadStartMs = 150;
    fs.writeFileSync(stateFile, JSON.stringify(stSlow, null, 2), 'utf8');

    const [c1, c2] = await Promise.all([
      manager.spawnAgent({ role: 'race-1', prompt: 'Concurrent rw 1', cwd: repoDir, mode: 'rw' }),
      manager.spawnAgent({ role: 'race-2', prompt: 'Concurrent rw 2', cwd: repoDir, mode: 'rw' }),
    ]);
    const okCount = [c1, c2].filter((r) => r.ok).length;
    const busyCount = [c1, c2].filter((r) => !r.ok && r.errorCode === 'WORKSPACE_BUSY').length;
    assert.equal(okCount, 1, `expected exactly 1 concurrent rw winner, got c1=${JSON.stringify(c1)} c2=${JSON.stringify(c2)}`);
    assert.equal(busyCount, 1, 'second concurrent rw caller must be blocked by WORKSPACE_BUSY');
    const winner = c1.ok ? c1 : c2;
    await manager.waitAgents({ agentIds: [winner.agentId], timeoutMs: 3000 });
    await manager.closeAgent({ agentId: winner.agentId });

    // Concurrent auth change during slow thread/start must defer in doctor() instead of closing client mid-RPC
    const inflightPromise = manager.spawnAgent({ role: 'inflight', prompt: 'During auth change', cwd: repoDir, mode: 'rw' });
    await new Promise((r) => setTimeout(r, 30));
    writeFakeAuthFile(env.CODEX_HOME, { accountId: 'acct-2-race', authMethod: 'chatgpt' }, 3000);
    const docDuringRpc = await manager.doctor();
    assert.equal(docDuringRpc.ok, true);
    assert.equal(docDuringRpc.auth.authReloaded, false);
    assert.equal(docDuringRpc.auth.authReloadDeferred, true);
    const inflightRes = await inflightPromise;
    assert.equal(inflightRes.ok, true, `in-flight spawn must survive deferred auth change, got ${JSON.stringify(inflightRes)}`);
    await manager.waitAgents({ agentIds: [inflightRes.agentId], timeoutMs: 3000 });
    await manager.closeAgent({ agentId: inflightRes.agentId });

    // Reset slowThreadStartMs and let idle doctor complete deferred reload to acct-2-race
    const stFast = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    stFast.slowThreadStartMs = 0;
    fs.writeFileSync(stateFile, JSON.stringify(stFast, null, 2), 'utf8');
    const docAfterIdle = await manager.doctor();
    assert.equal(docAfterIdle.auth.authReloaded, true);

    // 4. P1 #5b regression: allowAccountRollover=false when resumeThread succeeds but startTurn rejects cross-account
    //    must NOT clobber existing QUOTA_EXHAUSTED disk checkpoint
    const qAgent = await manager.spawnAgent({
      taskKey: 'preserve-quota-cp',
      role: 'author',
      prompt: '[QUOTA_LIMIT_TEST] Critical long task specification',
      cwd: repo2Dir,
    });
    assert.equal(qAgent.ok, true);
    const waitQ = await manager.waitAgents({ agentIds: [qAgent.agentId], timeoutMs: 3000 });
    assert.equal(waitQ.agentsSummary[0].errorCode, 'QUOTA_EXHAUSTED');

    const stCross = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    stCross.allowCrossAccountResumeFailOnTurnStart = true;
    fs.writeFileSync(stateFile, JSON.stringify(stCross, null, 2), 'utf8');
    writeFakeAuthFile(env.CODEX_HOME, { accountId: 'acct-3-cross', authMethod: 'chatgpt' }, 6000);

    const blockedStartTurn = await manager.followupAgent({
      taskKey: 'preserve-quota-cp',
      prompt: 'short nudge',
      allowAccountRollover: false,
    });
    assert.equal(blockedStartTurn.ok, false);
    assert.equal(blockedStartTurn.errorCode, 'ACCOUNT_ROLLOVER_DISABLED');
    const cpStillQuota = manager.taskStore.getCheckpoint('preserve-quota-cp');
    assert.ok(cpStillQuota);
    assert.equal(cpStillQuota.quotaExhausted, true, 'ACCOUNT_ROLLOVER_DISABLED must NOT clobber QUOTA_EXHAUSTED checkpoint');
    assert.equal(cpStillQuota.lastErrorCode, 'QUOTA_EXHAUSTED');
    assert.match(cpStillQuota.interruptedPrompt, /Critical long task specification/);

    // 5. P1 #5a regression: rollover with additional short prompt when new account ALSO hits quota must preserve original interruptedPrompt
    const stCross2 = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    stCross2.allowCrossAccountResumeFailOnTurnStart = false;
    fs.writeFileSync(stateFile, JSON.stringify(stCross2, null, 2), 'utf8');
    const doubleQuotaRollover = await manager.followupAgent({
      taskKey: 'preserve-quota-cp',
      prompt: '[QUOTA_RPC_ERROR_TEST] also check edge case',
    });
    assert.equal(doubleQuotaRollover.ok, false);
    assert.equal(doubleQuotaRollover.errorCode, 'QUOTA_EXHAUSTED');
    const cpPreserved = manager.taskStore.getCheckpoint('preserve-quota-cp');
    assert.ok(cpPreserved);
    assert.match(cpPreserved.interruptedPrompt, /Critical long task specification/, 'original interruptedPrompt must survive double-quota rollover');
    assert.match(cpPreserved.interruptedPrompt, /also check edge case/);

    // 6. P1 #5c regression: forceReload where turn completes during interruptTurn must NOT clobber state to interrupted
    const stComp = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    stComp.completeOnInterrupt = true;
    fs.writeFileSync(stateFile, JSON.stringify(stComp, null, 2), 'utf8');
    const racing = await manager.spawnAgent({
      taskKey: 'complete-on-intr',
      role: 'worker',
      prompt: '[SLOW_WAIT] almost done',
      cwd: repoDir,
    });
    assert.equal(racing.ok, true);
    const forcedRace = await manager.doctor({ reloadAuth: true, forceReload: true });
    assert.equal(forcedRace.ok, true);
    assert.equal(forcedRace.auth.authReloaded, true);
    const resAfterForce = manager.getResult({ agentId: racing.agentId });
    assert.equal(resAfterForce.state, 'completed', 'turn that completed during interruptTurn must remain completed');
  } finally {
    await manager.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Wave 2 security & privacy hardening (A01, A17-open, A18, A23-open): metadata-only projection, rollover redaction, TaskStore lock & corrupt fail-closed, unit parsing', async () => {
  const tmp = makeTempDir('gpt-bridge-w2-sec-');
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const stateFile = path.join(tmp, 'state.json');
  const fakeBin = writeFakeAppServerFixture(tmp, stateFile);
  const env = makeTestEnv(tmp, fakeBin);
  writeFakeAuthFile(env.CODEX_HOME, { accountId: 'acct-a', authMethod: 'chatgpt' });

  // A23-open: unit-aware retry parsing + canonical literal codes
  const retryMin = classifyQuotaOrAuthError('QUOTA_EXHAUSTED: retry after 5 minutes');
  assert.equal(retryMin.errorCode, 'QUOTA_EXHAUSTED');
  assert.equal(retryMin.retryAfterSec, 300, '"retry after 5 minutes" must parse as 300s, not 5s');

  const retryMs = classifyQuotaOrAuthError('QUOTA_EXHAUSTED: try again in 500 milliseconds');
  assert.equal(retryMs.errorCode, 'QUOTA_EXHAUSTED');
  assert.equal(retryMs.retryAfterSec, 1, '"500 milliseconds" must parse as 1s, not 30000s');

  const literalAuth = classifyQuotaOrAuthError('AUTH_REQUIRED');
  assert.equal(literalAuth.errorCode, 'AUTH_REQUIRED');

  // A17-open & A18: TaskStore removeCheckpoint clears mirror, upsert strips old mirrors, corrupt JSON fails closed
  const storePath = path.join(tmp, 'custom-tasks.json');
  const store = new TaskStore({ storePath });
  store.upsert({ taskKey: 'k1', threadId: 'thr_old', cwd: repoDir });
  store.upsertCheckpoint({
    taskKey: 'k1',
    threadId: 'thr_old',
    lastState: 'failed',
    lastErrorCode: 'QUOTA_EXHAUSTED',
    quotaExhausted: true,
    interruptedPrompt: 'secret prompt sk-proj-1234567890abcdefghijklmnop',
    lastSummary: 'secret summary',
    lastPlan: 'secret plan',
  });
  // tasks[k1] must NOT store raw plaintext prompt/summary/plan
  const taskRecord = store.get('k1');
  assert.equal('interruptedPrompt' in taskRecord, false, 'tasks[taskKey] must not mirror raw interruptedPrompt');
  assert.equal('lastSummary' in taskRecord, false, 'tasks[taskKey] must not mirror raw lastSummary');
  assert.equal('lastPlan' in taskRecord, false, 'tasks[taskKey] must not mirror raw lastPlan');

  // removeCheckpoint(threadId) must NOT allow resurrection via getCheckpoint(taskKey)
  assert.equal(store.removeCheckpoint('thr_old'), true);
  assert.equal(store.getCheckpoint('k1'), null, 'deleted checkpoint must not resurrect via tasks[taskKey] mirror');

  // Reassigning taskKey to a new threadId via upsert must strip stale mirrored checkpoint fields
  store.upsertCheckpoint({
    taskKey: 'k1',
    threadId: 'thr_old',
    lastState: 'failed',
    lastErrorCode: 'QUOTA_EXHAUSTED',
    quotaExhausted: true,
  });
  const reassigned = store.upsert({ taskKey: 'k1', threadId: 'thr_new', cwd: repoDir });
  assert.equal(reassigned.quotaExhausted ?? false, false, 'new threadId must not inherit old thread quotaExhausted mirror');
  assert.equal(reassigned.lastErrorCode ?? null, null, 'new threadId must not inherit old thread lastErrorCode mirror');

  // Corrupt JSON must fail closed (never silently wipe store on next write)
  fs.writeFileSync(storePath, '{corrupt json!!!', 'utf8');
  assert.throws(() => store.upsert({ taskKey: 'k2', threadId: 'thr_2' }), /corrupt/i);
  assert.equal(fs.readFileSync(storePath, 'utf8'), '{corrupt json!!!', 'corrupt store must not be silently overwritten');

  // A01: doctor() and listAgents() expose metadata-only projections (no plaintext prompt/summary/plan),
  //      and cross-account rollover redacts secret patterns in [Checkpoint Continuation Packet]
  const manager = new GptAgentManager({ env });
  try {
    const secretPrompt = '[QUOTA_LIMIT_TEST] Deploy using sk-proj-SecretKeyValue1234567890abcd and Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature12345';
    const spawned = await manager.spawnAgent({
      taskKey: 'a01-secret-task',
      role: 'author',
      prompt: secretPrompt,
      cwd: repoDir,
    });
    assert.equal(spawned.ok, true);
    await manager.waitAgents({ agentIds: [spawned.agentId], timeoutMs: 3000 });

    const doc = await manager.doctor();
    assert.equal(doc.recoverableCheckpoints.length, 1);
    const cpMeta = doc.recoverableCheckpoints[0];
    assert.equal(cpMeta.taskKey, 'a01-secret-task');
    assert.equal(cpMeta.hasInterruptedPrompt, true);
    assert.ok(cpMeta.promptLength > 0);
    assert.equal('interruptedPrompt' in cpMeta, false, 'doctor().recoverableCheckpoints must NOT leak plaintext interruptedPrompt');
    assert.equal('lastSummary' in cpMeta, false, 'doctor().recoverableCheckpoints must NOT leak plaintext lastSummary');
    assert.equal('lastPlan' in cpMeta, false, 'doctor().recoverableCheckpoints must NOT leak plaintext lastPlan');

    const listed = manager.listAgents({ includeSavedTasks: true });
    assert.equal('interruptedPrompt' in listed.checkpoints[0], false, 'listAgents().checkpoints must NOT leak plaintext interruptedPrompt');
    assert.equal('interruptedPrompt' in listed.recoverableCheckpoints[0], false);

    // Switch account and roll over -> packet sent to Account B must redact embedded API key / Bearer token
    writeFakeAuthFile(env.CODEX_HOME, { accountId: 'acct-b', authMethod: 'chatgpt', quotaCleared: true }, 3000);
    const rolled = await manager.followupAgent({ taskKey: 'a01-secret-task' });
    assert.equal(rolled.ok, true);
    assert.equal(rolled.rolledOver, true);
    await manager.waitAgents({ agentIds: [rolled.agentId], timeoutMs: 3000 });

    const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const lastTurnPrompt = st.turns.at(-1).promptText;
    assert.match(lastTurnPrompt, /\[Checkpoint Continuation Packet\]/);
    assert.ok(!lastTurnPrompt.includes('SecretKeyValue1234567890abcd'), 'cross-account rollover must redact API key');
    assert.ok(!lastTurnPrompt.includes('signature12345'), 'cross-account rollover must redact Bearer JWT');
    assert.match(lastTurnPrompt, /\[REDACTED/);
  } finally {
    await manager.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Wave 2 concurrency, client-lifecycle, and state-machine hardening (A03, A04, A05-open, A06-open, A07, A08)', async () => {
  const tmp = makeTempDir('gpt-bridge-w2-conc-');
  const repoDir = path.join(tmp, 'repo');
  const repo2Dir = path.join(tmp, 'repo2');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(repo2Dir, { recursive: true });
  const stateFile = path.join(tmp, 'state.json');
  const fakeBin = writeFakeAppServerFixture(tmp, stateFile);
  const env = makeTestEnv(tmp, fakeBin);
  writeFakeAuthFile(env.CODEX_HOME, { accountId: 'acct-a', authMethod: 'chatgpt' });

  const manager = new GptAgentManager({ env });
  try {
    // A05-open: concurrent ro spawns with identical requestId must deduplicate to ONE thread
    const [r1, r2] = await Promise.all([
      manager.spawnAgent({ requestId: 'same-req-ro', role: 'rev', prompt: 'Inspect 1', cwd: repoDir, mode: 'ro' }),
      manager.spawnAgent({ requestId: 'same-req-ro', role: 'rev', prompt: 'Inspect 1', cwd: repoDir, mode: 'ro' }),
    ]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(r1.agentId, r2.agentId);
    assert.equal(r1.threadId, r2.threadId);
    assert.equal([r1.deduplicated, r2.deduplicated].filter(Boolean).length, 1);
    await manager.waitAgents({ agentIds: [r1.agentId], timeoutMs: 3000 });
    await manager.closeAgent({ agentId: r1.agentId });

    // A03: deferred reload must keep Account A fingerprint on active client work & NOT send refreshToken:true on old client
    const fpA = computeAuthFingerprint(env);
    const slowA = await manager.spawnAgent({
      taskKey: 'slow-a',
      role: 'worker',
      prompt: '[SLOW_WAIT] running on A',
      cwd: repoDir,
      mode: 'rw',
    });
    assert.equal(slowA.ok, true);
    assert.equal(slowA.authFingerprint, fpA);

    writeFakeAuthFile(env.CODEX_HOME, { accountId: 'acct-b-new', authMethod: 'chatgpt' }, 3000);
    const fpB = computeAuthFingerprint(env);
    assert.notEqual(fpA, fpB);

    const docDeferred = await manager.doctor({ reloadAuth: true });
    assert.equal(docDeferred.auth.authReloadDeferred, true);
    assert.equal(docDeferred.auth.authFingerprint, fpA, 'deferred doctor must report active client fingerprint A, not B');
    const stAfterDefDoc = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(stAfterDefDoc.authChecks.at(-1).refreshToken, false, 'deferred doctor must NOT send refreshToken:true to old client');

    const roOnOldClient = await manager.spawnAgent({
      role: 'ro-while-deferred',
      prompt: 'Read while reload deferred',
      cwd: repoDir,
      mode: 'ro',
    });
    assert.equal(roOnOldClient.ok, true);
    assert.equal(roOnOldClient.authFingerprint, fpA, 'thread created on old A client while deferred must be stamped fpA, not fpB');
    await manager.waitAgents({ agentIds: [roOnOldClient.agentId], timeoutMs: 3000 });
    await manager.waitAgents({ agentIds: [slowA.agentId], timeoutMs: 3000 });

    // A04: client-bound immutable generation ID & stale-client notification guard
    const oldClient = manager.client;
    const oldGenBeforeReload = manager._currentClientGeneration(oldClient);
    const docReloaded = await manager.doctor();
    assert.equal(docReloaded.auth.authReloaded, true);
    assert.equal(manager._currentClientGeneration(oldClient), oldGenBeforeReload, 'old client generation must remain immutable after reload');
    // Stale notification from oldClient must be ignored (must not flip slowA state)
    manager._handleNotification({
      method: 'turn/completed',
      params: { threadId: slowA.threadId, turn: { id: 'stale_turn', status: 'failed', error: { message: 'stale' } } },
    }, oldClient);
    assert.equal(manager.getResult({ agentId: slowA.agentId }).state, 'completed');

    // A08: fast terminal notification in same stdout chunk as turn/start response must NOT be clobbered to running
    const fastOk = await manager.spawnAgent({
      taskKey: 'fast-chunk',
      role: 'fast',
      prompt: '[FAST_SAME_CHUNK_COMPLETE] instant complete',
      cwd: repo2Dir,
      mode: 'rw',
    });
    assert.equal(fastOk.ok, true);
    const fastOkWait = await manager.waitAgents({ agentIds: [fastOk.agentId], timeoutMs: 1000 });
    assert.equal(fastOkWait.timedOut, false);
    assert.equal(fastOkWait.agentsSummary[0].state, 'completed');

    const fastQuota = await manager.followupAgent({
      agentId: fastOk.agentId,
      prompt: '[FAST_SAME_CHUNK_QUOTA] instant quota fail',
    });
    assert.equal(fastQuota.ok, true);
    assert.equal(fastQuota.state, 'failed', 'fast same-chunk failure must NOT be overwritten to running');
    const fastQuotaRes = manager.getResult({ agentId: fastOk.agentId });
    assert.equal(fastQuotaRes.state, 'failed');
    assert.equal(fastQuotaRes.errorCode, 'QUOTA_EXHAUSTED');
    assert.equal(fastQuotaRes.quotaExhausted, true);

    // A07: failed checkpoint write must report checkpointSaved: false and clear stale checkpointSavedAt
    const origUpsertCp = manager.taskStore.upsertCheckpoint.bind(manager.taskStore);
    manager.taskStore.upsertCheckpoint = () => {
      throw new Error('ENOSPC simulated disk full');
    };
    try {
      const failWrite = await manager.followupAgent({
        agentId: fastOk.agentId,
        prompt: '[QUOTA_RPC_ERROR_TEST] disk full during checkpoint',
      });
      assert.equal(failWrite.ok, false);
      assert.equal(failWrite.checkpointSaved, false, 'failed disk write must report checkpointSaved: false');
      assert.equal(failWrite.checkpointSavedAt, null, 'failed disk write must not return stale checkpointSavedAt');
    } finally {
      manager.taskStore.upsertCheckpoint = origUpsertCp;
    }

    // A06-open: forceReload persists checkpoint BEFORE calling interruptTurn
    const slowForce = await manager.spawnAgent({
      taskKey: 'pre-interrupt-cp',
      role: 'worker',
      prompt: '[SLOW_WAIT] must checkpoint before interrupt',
      cwd: repoDir,
    });
    assert.equal(slowForce.ok, true);
    let checkpointExistedBeforeInterrupt = false;
    const curClient = manager.client;
    const origInterrupt = curClient.interruptTurn.bind(curClient);
    curClient.interruptTurn = async (p) => {
      const cpNow = manager.taskStore.getCheckpoint('pre-interrupt-cp');
      checkpointExistedBeforeInterrupt = Boolean(cpNow && cpNow.interruptedPrompt);
      return origInterrupt(p);
    };
    const forced = await manager.doctor({ reloadAuth: true, forceReload: true });
    assert.equal(forced.ok, true);
    assert.equal(checkpointExistedBeforeInterrupt, true, 'forceReload must persist checkpoint BEFORE calling interruptTurn');
  } finally {
    await manager.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Wave 2 rollover boundaries & privilege preservation (A09, A10, A11, A12, A13, A14, A15, A16, A17-resetTask, #433)', async () => {
  const tmp = makeTempDir('gpt-bridge-w2-roll-');
  const repoDir = path.join(tmp, 'repo');
  const shareDir = path.join(tmp, 'share');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(shareDir, { recursive: true });
  const stateFile = path.join(tmp, 'state.json');
  const fakeBin = writeFakeAppServerFixture(tmp, stateFile);
  const env = makeTestEnv(tmp, fakeBin);
  writeFakeAuthFile(env.CODEX_HOME, { accountId: 'acct-a', authMethod: 'chatgpt' });

  const manager = new GptAgentManager({ env });
  try {
    // A10: unbound arbitrary taskKey + missing/ephemeral threadId must return THREAD_RESUME_FAILED (not roll over!)
    const unboundRoll = await manager.spawnAgent({
      threadId: 'thr_missing_ephemeral',
      taskKey: 'never-bound-task',
      prompt: 'Should fail resume',
      cwd: repoDir,
    });
    assert.equal(unboundRoll.ok, false);
    assert.equal(unboundRoll.errorCode, 'THREAD_RESUME_FAILED');

    // Setup task A and task B for A11 mismatch + A09 timeout + A12/A13/A14/A16/A17-resetTask
    const taskA = await manager.spawnAgent({
      taskKey: 'task-a',
      role: 'author',
      prompt: '[QUOTA_LIMIT_TEST] Secret Task A work',
      cwd: repoDir,
      mode: 'rw',
    });
    assert.equal(taskA.ok, true);
    await manager.waitAgents({ agentIds: [taskA.agentId], timeoutMs: 3000 });

    const taskB = await manager.spawnAgent({
      taskKey: 'task-b',
      role: 'author',
      prompt: 'Normal Task B work',
      cwd: shareDir,
      mode: 'rw',
    });
    assert.equal(taskB.ok, true);
    await manager.waitAgents({ agentIds: [taskB.agentId], timeoutMs: 3000 });

    // A17-resetTask: invalid prompt with resetTask: true must NOT delete existing task-a checkpoint
    const badReset = await manager.spawnAgent({
      taskKey: 'task-a',
      resetTask: true,
      prompt: '   ',
      cwd: repoDir,
    });
    assert.equal(badReset.ok, false);
    assert.equal(badReset.errorCode, 'INVALID_PROMPT');
    assert.ok(manager.taskStore.getCheckpoint('task-a'), 'invalid resetTask call must not delete existing checkpoint');

    // A11: mismatched threadId (taskB) + taskKey (task-a) must fail closed with TASK_THREAD_MISMATCH
    const mismatch = await manager.followupAgent({
      threadId: taskB.threadId,
      taskKey: 'task-a',
    });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.errorCode, 'TASK_THREAD_MISMATCH');

    // A16: rejected followupAgent({ mode: 'ro' }) on rw agent must save checkpoint under 'ro' (least privilege)
    const roQuota = await manager.followupAgent({
      agentId: taskB.agentId,
      mode: 'ro',
      prompt: '[QUOTA_RPC_ERROR_TEST] Strictly read-only inspection',
    });
    assert.equal(roQuota.ok, false);
    assert.equal(roQuota.errorCode, 'QUOTA_EXHAUSTED');
    const cpRo = manager.taskStore.getCheckpoint(taskB.threadId);
    assert.equal(cpRo.mode, 'ro', 'rejected ro followup must persist checkpoint with mode=ro, not old rw');

    // #433 idempotency: repeating the exact same instruction on consecutive failed retries must not duplicate it
    const roQuota2 = await manager.followupAgent({
      agentId: taskB.agentId,
      mode: 'ro',
      prompt: '[QUOTA_RPC_ERROR_TEST] repeat note',
    });
    assert.equal(roQuota2.ok, false);
    const cpAfter1 = manager.taskStore.getCheckpoint(taskB.threadId).interruptedPrompt;
    const roQuota3 = await manager.followupAgent({
      agentId: taskB.agentId,
      mode: 'ro',
      prompt: '[QUOTA_RPC_ERROR_TEST] repeat note',
    });
    assert.equal(roQuota3.ok, false);
    const cpAfter2 = manager.taskStore.getCheckpoint(taskB.threadId).interruptedPrompt;
    assert.equal(cpAfter2, cpAfter1, 'repeating identical additional instruction must be idempotent');

    // A09: RPC timeout on same-account quota-interrupted thread must NOT trigger rollover or ACCOUNT_ROLLOVER_DISABLED
    const timeoutErr = await manager.followupAgent({
      agentId: taskA.agentId,
      prompt: '[TRANSIENT_TIMEOUT_TEST] network blip',
      allowAccountRollover: false,
    });
    assert.equal(timeoutErr.ok, false);
    assert.equal(timeoutErr.errorCode, 'TURN_START_FAILED', 'timeout must report TURN_START_FAILED, not ACCOUNT_ROLLOVER_DISABLED');

    // Switch account to acct-b for A12, A13, A14, A15
    writeFakeAuthFile(env.CODEX_HOME, { accountId: 'acct-b', authMethod: 'chatgpt', quotaCleared: true }, 3000);

    // A12: resumeCheckpoint: false without prompt must NOT execute interruptedPrompt during rollover
    const noAutoRun = await manager.spawnAgent({
      taskKey: 'task-a',
      resumeCheckpoint: false,
    });
    assert.equal(noAutoRun.ok, true);
    assert.equal(noAutoRun.rolledOver, true);
    assert.equal(noAutoRun.state, 'completed');
    assert.equal(noAutoRun.turnId, null, 'resumeCheckpoint:false must attach without auto-executing interruptedPrompt');

    // A13: forkAgent with explicit lastTurnId/beforeTurnId across account switch must fail closed
    const forkRangeFail = await manager.forkAgent({
      sourceTaskKey: 'task-b',
      taskKey: 'task-b-range-fork',
      cwd: repoDir,
      lastTurnId: taskB.turnId,
      prompt: 'Fork with range boundary',
    });
    assert.equal(forkRangeFail.ok, false);
    assert.equal(forkRangeFail.errorCode, 'FORK_ROLLOVER_RANGE_UNSUPPORTED');

    // A12 promptless fork: must NOT auto-execute source's interruptedPrompt when prompt omitted
    const promptlessFork = await manager.forkAgent({
      sourceTaskKey: 'task-b',
      taskKey: 'task-b-promptless-fork',
      cwd: repoDir,
    });
    assert.equal(promptlessFork.ok, true);
    assert.equal(promptlessFork.rolledOver, true);
    assert.equal(promptlessFork.state, 'completed');
    assert.equal(promptlessFork.turnId, null, 'promptless fork rollover must not auto-execute source interruptedPrompt');

    // A14: forkAgent where forkThread succeeds locally but initial startTurn rejects cross-account rolls over cleanly
    const stCross = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    stCross.allowCrossAccountResumeFailOnTurnStart = true;
    fs.writeFileSync(stateFile, JSON.stringify(stCross, null, 2), 'utf8');
    writeFakeAuthFile(env.CODEX_HOME, { accountId: 'acct-c', authMethod: 'chatgpt', quotaCleared: true }, 6000);
    // Use task-a (now owned by acct-b) so forkThread fails or succeeds; test startTurn rejection path specifically
    const taskC = await manager.spawnAgent({
      taskKey: 'task-c-for-fork',
      role: 'arch',
      prompt: 'Warm on C',
      cwd: repoDir,
      mode: 'ro',
    });
    assert.equal(taskC.ok, true);
    await manager.waitAgents({ agentIds: [taskC.agentId], timeoutMs: 3000 });

    // Switch to acct-d where forkThread is allowed only when we simulate forkThread ok + startTurn fail
    writeFakeAuthFile(env.CODEX_HOME, { accountId: 'acct-d', authMethod: 'chatgpt', quotaCleared: true }, 9000);
    const forkStartFailRoll = await manager.forkAgent({
      sourceTaskKey: 'task-c-for-fork',
      taskKey: 'task-c-fork-d',
      cwd: shareDir,
      prompt: 'Fork on D',
    });
    assert.equal(forkStartFailRoll.ok, true);
    assert.equal(forkStartFailRoll.rolledOver, true);
    await manager.waitAgents({ agentIds: [forkStartFailRoll.agentId], timeoutMs: 3000 });

    // A15: if rollover's startThread throws inside _startInitialOrResumedTurn catch, agent must NOT stay stuck as running/WORKSPACE_BUSY
    const taskE = await manager.spawnAgent({
      taskKey: 'task-e-a15',
      role: 'author',
      prompt: 'On D',
      cwd: repoDir,
      mode: 'rw',
    });
    assert.equal(taskE.ok, true);
    await manager.waitAgents({ agentIds: [taskE.agentId], timeoutMs: 3000 });

    writeFakeAuthFile(env.CODEX_HOME, { accountId: 'acct-e', authMethod: 'chatgpt', quotaCleared: true }, 12000);
    await manager.doctor(); // reload to acct-e; allowCrossAccountResumeFailOnTurnStart is true so resumeThread ok, startTurn throws cross-account
    const curClientE = manager.client;
    const origStartThread = curClientE.startThread.bind(curClientE);
    curClientE.startThread = async () => {
      throw new Error('simulated startThread crash during rollover');
    };
    let a15Res;
    try {
      a15Res = await manager.spawnAgent({
        taskKey: 'task-e-a15',
        prompt: 'Trigger startTurn -> rollover -> startThread crash',
      });
    } finally {
      curClientE.startThread = origStartThread;
    }
    assert.equal(a15Res.ok, false);
    // Workspace must NOT be permanently locked by a phantom running agent!
    const nextRw = await manager.spawnAgent({
      role: 'after-a15',
      prompt: 'Workspace must be free',
      cwd: repoDir,
      mode: 'rw',
    });
    assert.equal(nextRw.ok, true, `workspace must not stay locked after failed rollover, got: ${JSON.stringify(nextRw)}`);
    await manager.waitAgents({ agentIds: [nextRw.agentId], timeoutMs: 3000 });
  } finally {
    await manager.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Wave 2.1 regressions (B1, B2, B3, B4): corrupt TaskStore isolation & backup dedup, env/JSON/URI redaction, strict cwd scoping, atomic stale-lock reclaim', async () => {
  const tmp = makeTempDir('gpt-bridge-w21-');
  const repoDir = path.join(tmp, 'repo');
  const otherDir = path.join(tmp, 'other');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(otherDir, { recursive: true });
  const stateFile = path.join(tmp, 'state.json');
  const fakeBin = writeFakeAppServerFixture(tmp, stateFile);
  const env = makeTestEnv(tmp, fakeBin);
  writeFakeAuthFile(env.CODEX_HOME, { accountId: 'acct-1', authMethod: 'chatgpt' });

  // B2: redactSensitiveText must redact UPPER_SNAKE prefixes, JSON quoted secrets, AWS_SECRET_ACCESS_KEY, and connection-string passwords
  const secretSamples = [
    ['OPENAI_API_KEY=custom_secret_token_998877', 'custom_secret_token_998877'],
    ['GITHUB_ACCESS_TOKEN=gh_custom_tok_12345678', 'gh_custom_tok_12345678'],
    ['OAUTH_CLIENT_SECRET=oauth_sec_abcdef9876', 'oauth_sec_abcdef9876'],
    ['DB_PASSWORD=super_secret_pw_5544', 'super_secret_pw_5544'],
    ['AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'],
    ['{"OPENAI_API_KEY": "json_secret_token_887766"}', 'json_secret_token_887766'],
    ['postgres://admin:S3cr3tP4ss!@db.internal:5432/prod', 'S3cr3tP4ss!'],
  ];
  for (const [raw, secret] of secretSamples) {
    const redacted = redactSensitiveText(raw);
    assert.ok(!redacted.includes(secret), `B2: secret "${secret}" leaked from "${raw}" -> "${redacted}"`);
    assert.match(redacted, /\[REDACTED\]/);
  }
  assert.equal(redactSensitiveText('https://github.com/JocuperDARY/dw-marketplace'), 'https://github.com/JocuperDARY/dw-marketplace');

  // B4: TaskStore._withLock reclaims stale lock atomically without leaving stray lock/temp files
  const b4StorePath = path.join(tmp, 'b4-tasks.json');
  const b4Store = new TaskStore({ storePath: b4StorePath });
  const staleLockPath = `${b4StorePath}.lock`;
  fs.writeFileSync(staleLockPath, JSON.stringify({ pid: 999999, createdAt: Date.now() - 60000 }), 'utf8');
  const oldTime = new Date(Date.now() - 60000);
  fs.utimesSync(staleLockPath, oldTime, oldTime);
  const b4Saved = b4Store.upsert({ taskKey: 'stale-ok', threadId: 'thr_stale_1', cwd: repoDir });
  assert.equal(b4Saved.threadId, 'thr_stale_1');
  const staleLeftovers = fs.readdirSync(tmp).filter((f) => f.startsWith('b4-tasks.json.lock'));
  assert.equal(staleLeftovers.length, 0, 'stale lock and claim temp file must be cleaned up');

  const manager = new GptAgentManager({ env });
  try {
    // B3: explicit cwd rejects non-string with INVALID_PARAM, excludes cp.cwd === null, and normalizes paths
    const badDocCwd = await manager.doctor({ cwd: 12345 });
    assert.equal(badDocCwd.ok, false);
    assert.equal(badDocCwd.errorCode, 'INVALID_PARAM');
    const badListCwd = manager.listAgents({ cwd: 12345 });
    assert.equal(badListCwd.ok, false);
    assert.equal(badListCwd.errorCode, 'INVALID_PARAM');

    manager.taskStore.upsertCheckpoint({
      threadId: 'thr_nullcwd',
      taskKey: 'null-cwd-task',
      cwd: null,
      lastState: 'failed',
      quotaExhausted: true,
    });
    manager.taskStore.upsertCheckpoint({
      threadId: 'thr_repocwd',
      taskKey: 'repo-cwd-task',
      cwd: fs.realpathSync(repoDir),
      lastState: 'failed',
      quotaExhausted: true,
    });
    manager.taskStore.upsertCheckpoint({
      threadId: 'thr_othercwd',
      taskKey: 'other-cwd-task',
      cwd: fs.realpathSync(otherDir),
      lastState: 'failed',
      quotaExhausted: true,
    });

    const scopedList = manager.listAgents({ includeSavedTasks: true, cwd: repoDir });
    assert.equal(scopedList.ok, true);
    assert.deepEqual(scopedList.checkpoints.map((c) => c.threadId), ['thr_repocwd'], 'explicit cwd must exclude cwd:null and unrelated workspaces');
    const scopedDoc = await manager.doctor({ cwd: repoDir });
    assert.equal(scopedDoc.ok, true);
    assert.deepEqual(scopedDoc.recoverableCheckpoints.map((c) => c.threadId), ['thr_repocwd']);

    // B1: start an ephemeral agent AND a durable agent, then corrupt tasks.json
    const eph = await manager.spawnAgent({ role: 'eph', prompt: 'Ephemeral turn 1', cwd: repoDir, ephemeral: true });
    assert.equal(eph.ok, true);
    await manager.waitAgents({ agentIds: [eph.agentId], timeoutMs: 3000 });

    const dur = await manager.spawnAgent({ taskKey: 'dur-b1', role: 'dur', prompt: 'Durable turn 1', cwd: otherDir });
    assert.equal(dur.ok, true);
    await manager.waitAgents({ agentIds: [dur.agentId], timeoutMs: 3000 });

    const storeDir = path.dirname(manager.taskStore.storePath);
    fs.writeFileSync(manager.taskStore.storePath, '{"broken":', 'utf8');

    // Ephemeral followup & close must NOT crash on corrupt tasks.json
    const ephFollow = await manager.followupAgent({ agentId: eph.agentId, prompt: 'Ephemeral turn 2' });
    assert.equal(ephFollow.ok, true, `ephemeral followup must bypass corrupt TaskStore, got: ${JSON.stringify(ephFollow)}`);
    await manager.waitAgents({ agentIds: [eph.agentId], timeoutMs: 3000 });
    const ephClose = await manager.closeAgent({ agentId: eph.agentId, forgetTask: true });
    assert.equal(ephClose.ok, true);

    // All persistent / store-backed entry points & MCP dispatcher must return structured TASK_STORE_CORRUPT (never throw!)
    const docCorrupt = await manager.doctor();
    assert.equal(docCorrupt.ok, false);
    assert.equal(docCorrupt.errorCode, 'TASK_STORE_CORRUPT');

    const listCorrupt = manager.listAgents({ includeSavedTasks: true });
    assert.equal(listCorrupt.ok, false);
    assert.equal(listCorrupt.errorCode, 'TASK_STORE_CORRUPT');

    const listNoTasks = manager.listAgents({ includeSavedTasks: false });
    assert.equal(listNoTasks.ok, true);

    const spawnCorrupt = await manager.spawnAgent({ taskKey: 'dur-b1', prompt: 'Try resume' });
    assert.equal(spawnCorrupt.ok, false);
    assert.equal(spawnCorrupt.errorCode, 'TASK_STORE_CORRUPT');

    const forkCorrupt = await manager.forkAgent({ sourceTaskKey: 'dur-b1', prompt: 'Try fork' });
    assert.equal(forkCorrupt.ok, false);
    assert.equal(forkCorrupt.errorCode, 'TASK_STORE_CORRUPT');

    const followCorrupt = await manager.followupAgent({ agentId: dur.agentId, prompt: 'Try durable followup' });
    assert.equal(followCorrupt.ok, false);
    assert.equal(followCorrupt.errorCode, 'TASK_STORE_CORRUPT');

    const closeCorrupt = await manager.closeAgent({ agentId: dur.agentId, forgetTask: true });
    assert.equal(closeCorrupt.ok, false);
    assert.equal(closeCorrupt.errorCode, 'TASK_STORE_CORRUPT');

    const mcpToolRes = await handleAppServerToolCall('gpt_list_agents', { includeSavedTasks: true }, manager);
    assert.equal(mcpToolRes.isError, true);
    assert.equal(JSON.parse(mcpToolRes.content[0].text).errorCode, 'TASK_STORE_CORRUPT');

    // Repeated reads on same corrupt file must deduplicate to AT MOST ONE .corrupt-* backup!
    const corruptBackups = fs.readdirSync(storeDir).filter((f) => f.includes('.corrupt-'));
    assert.equal(corruptBackups.length, 1, `expected exactly 1 deduplicated corrupt backup, got ${corruptBackups.length}: ${corruptBackups.join(', ')}`);
  } finally {
    await manager.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Wave 3 P0 regressions (G02 sandbox escalation & G01 redaction bypass)', async () => {
  const tmp = makeTempDir('gpt-bridge-w3-p0-');
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const stateFile = path.join(tmp, 'state.json');
  const fakeBin = writeFakeAppServerFixture(tmp, stateFile);
  const env = makeTestEnv(tmp, fakeBin);
  writeFakeAuthFile(env.CODEX_HOME, { accountId: 'acct-a', authMethod: 'chatgpt' });

  // G01: escaped quotes inside JSON, short credentials (<4 chars), and escaped key-value pairs must be fully redacted
  const g01Samples = [
    ['{"password":"abcd\\"tailTEST"}', ['abcd', 'tailTEST']],
    ['{"password":"ab\\"secretTail12345"}', ['secretTail12345']],
    ['curl -d "{\\"OPENAI_API_KEY\\": \\"escaped_secret_12345\\"}"', ['escaped_secret_12345']],
    ['{\\"password\\":\\"abcd\\\\\\"tailTEST\\"}', ['tailTEST']],
    ['db://user:abc@host/mydb', ['user:abc@']],
    ['postgres://admin:p@db.internal:5432/prod', ['admin:p@']],
    ['DB_PASSWORD=abc', ['=abc']],
    ['api_key=x1', ['=x1']],
    ['{"OPENAI_API_KEY":"truncated_secret_99', ['truncated_secret_99']],
    ['{\\"OPENAI_API_KEY\\":\\"truncated_secret_99', ['truncated_secret_99']],
    ["{'password':'truncated_sq_88", ['truncated_sq_88']],
    ["{\\'password\\':\\'truncated_esq_77", ['truncated_esq_77']],
  ];
  for (const [raw, leakedTokens] of g01Samples) {
    const out = redactSensitiveText(raw);
    for (const tok of leakedTokens) {
      assert.ok(!out.includes(tok), `G01: secret fragment "${tok}" leaked in "${out}" from "${raw}"`);
    }
    assert.match(out, /\[REDACTED\]/);
  }
  // W3-B1: unclosed quote truncated before newline must redact secret without eating subsequent safe line
  assert.equal(
    redactSensitiveText('{"OPENAI_API_KEY":"trunc_line1_secret\nsafe_line_2'),
    '{"OPENAI_API_KEY":"[REDACTED]\nsafe_line_2',
  );
  assert.equal(
    redactSensitiveText('{\\"OPENAI_API_KEY\\":\\"trunc_esc_line1\nsafe_line_2'),
    '{\\"OPENAI_API_KEY\\":\\"[REDACTED]\nsafe_line_2',
  );
  // W3-B1: 30,000+ char ReDoS stress tests across escaped double-quote, escaped single-quote, and long key prefixes (< 50ms)
  const stressInputs = [
    `OPENAI_API_KEY=\\"${'\\\\x'.repeat(10000)}`,
    `OPENAI_API_KEY=\\'${'\\\\x'.repeat(10000)}`,
    `${'a_'.repeat(15000)}password=ok`,
  ];
  for (const inputStr of stressInputs) {
    const t0 = Date.now();
    const out = redactSensitiveText(inputStr);
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 50, `W3-B1: 30k-char stress redaction took ${elapsedMs}ms (expected < 50ms)`);
    assert.match(out, /\[REDACTED\]/);
  }
  // Normal URLs without passwords and empty password fields must remain intact
  assert.equal(redactSensitiveText('https://example.com:8443/docs/auth?q=1'), 'https://example.com:8443/docs/auth?q=1');
  assert.equal(redactSensitiveText('{"password":""}'), '{"password":""}');

  const manager1 = new GptAgentManager({ env });
  let rwThreadId;
  try {
    // G02 Path 2: rw agent has rw -> ro followup rejected by quota; subsequent recovery MUST still pass explicit readOnly sandboxPolicy
    const rwAgent = await manager1.spawnAgent({
      taskKey: 'g02-rw-to-ro',
      role: 'author',
      prompt: 'Initial rw turn',
      cwd: repoDir,
      mode: 'rw',
    });
    assert.equal(rwAgent.ok, true);
    rwThreadId = rwAgent.threadId;
    await manager1.waitAgents({ agentIds: [rwAgent.agentId], timeoutMs: 3000 });

    const rejectedRo = await manager1.followupAgent({
      agentId: rwAgent.agentId,
      mode: 'ro',
      prompt: '[QUOTA_RPC_ERROR_TEST] strictly read-only check',
    });
    assert.equal(rejectedRo.ok, false);
    assert.equal(rejectedRo.errorCode, 'QUOTA_EXHAUSTED');

    // Clear quota on same account and recover WITHOUT passing mode or prompt
    const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    st.quotaCleared = true;
    fs.writeFileSync(stateFile, JSON.stringify(st, null, 2), 'utf8');

    const recoveredInMem = await manager1.followupAgent({ agentId: rwAgent.agentId });
    assert.equal(recoveredInMem.ok, true);
    assert.equal(recoveredInMem.mode, 'ro');
    await manager1.waitAgents({ agentIds: [rwAgent.agentId], timeoutMs: 3000 });

    const stAfterPath2 = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.deepEqual(
      stAfterPath2.turns.at(-1).sandboxPolicy,
      { type: 'readOnly' },
      'G02 Path 2: recovery after rejected rw->ro followup MUST send explicit readOnly sandboxPolicy on turn/start',
    );
  } finally {
    await manager1.shutdown();
  }

  // G02 Path 1: disk checkpoint is 'ro' while remote thread stays 'rw' (even if server ignores resume sandbox)
  const manager2 = new GptAgentManager({ env });
  try {
    // Simulate remote thread still rw on disk/server while local checkpoint requires 'ro'
    const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const entry = st.threads.find((t) => t.threadId === rwThreadId);
    entry.sandbox = 'workspace-write';
    st.ignoreResumeSandbox = true;
    st.quotaCleared = true;
    fs.writeFileSync(stateFile, JSON.stringify(st, null, 2), 'utf8');

    manager2.taskStore.upsertCheckpoint({
      taskKey: 'g02-rw-to-ro',
      threadId: rwThreadId,
      cwd: fs.realpathSync(repoDir),
      model: 'gpt-6.2-sol',
      mode: 'ro',
      lastState: 'failed',
      lastErrorCode: 'QUOTA_EXHAUSTED',
      quotaExhausted: true,
      interruptedPrompt: 'Read-only recovery after restart',
    });

    const recoveredDisk = await manager2.followupAgent({ taskKey: 'g02-rw-to-ro' });
    assert.equal(recoveredDisk.ok, true);
    assert.equal(recoveredDisk.mode, 'ro');
    await manager2.waitAgents({ agentIds: [recoveredDisk.agentId], timeoutMs: 3000 });

    const stAfterPath1 = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(
      stAfterPath1.resumed.at(-1).passedSandbox,
      'read-only',
      'G02 Path 1: thread/resume MUST explicitly send sandbox=read-only',
    );
    assert.deepEqual(
      stAfterPath1.turns.at(-1).sandboxPolicy,
      { type: 'readOnly' },
      'G02 Path 1: turn/start after disk resume MUST explicitly send sandboxPolicy=readOnly',
    );

    // G01 rollover packet must also redact role and lastFileChanges
    manager2.taskStore.upsertCheckpoint({
      taskKey: 'g01-packet-meta',
      threadId: rwThreadId,
      role: 'deploy-bot DB_PASSWORD=xyz',
      cwd: fs.realpathSync(repoDir),
      model: 'gpt-6.2-sol',
      mode: 'ro',
      lastState: 'failed',
      lastErrorCode: 'QUOTA_EXHAUSTED',
      quotaExhausted: true,
      interruptedPrompt: 'Continue {"password":"ab\\"tail99"}',
      lastFileChanges: [{ path: 'postgres://u:pw1@db/app.sql', kind: 'update' }],
    });
    manager2.taskStore.upsert({
      taskKey: 'g01-packet-meta',
      threadId: rwThreadId,
      role: 'deploy-bot DB_PASSWORD=xyz',
      cwd: fs.realpathSync(repoDir),
      model: 'gpt-6.2-sol',
      mode: 'ro',
    });
    writeFakeAuthFile(env.CODEX_HOME, { accountId: 'acct-b', authMethod: 'chatgpt', quotaCleared: true }, 3000);
    const rolloverRedacted = await manager2.spawnAgent({
      taskKey: 'g01-packet-meta',
      role: 'deploy-bot DB_PASSWORD=xyz',
      prompt: 'Finish safely',
    });
    assert.equal(rolloverRedacted.ok, true);
    assert.equal(rolloverRedacted.rolledOver, true);
    await manager2.waitAgents({ agentIds: [rolloverRedacted.agentId], timeoutMs: 3000 });

    const stRoll = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const packetPrompt = stRoll.turns.at(-1).promptText;
    assert.ok(!packetPrompt.includes('DB_PASSWORD=xyz'), 'G01: role secret must be redacted in rollover packet');
    assert.ok(!packetPrompt.includes('u:pw1@'), 'G01: lastFileChanges secret must be redacted in rollover packet');
    assert.ok(!packetPrompt.includes('tail99'), 'G01: escaped quote secret tail must be redacted in rollover packet');
  } finally {
    await manager2.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Wave 3 P1 regressions (G23 packet budget, G09 forked child rollover, G10 post-startTurn isolation, G11 fast same-chunk state, G05 requestId)', async () => {
  const tmp = makeTempDir('gpt-bridge-w3-p1a-');
  const repoDir = path.join(tmp, 'repo');
  const shareDir = path.join(tmp, 'share');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(shareDir, { recursive: true });
  const stateFile = path.join(tmp, 'state.json');
  const fakeBin = writeFakeAppServerFixture(tmp, stateFile);
  const env = makeTestEnv(tmp, fakeBin);
  writeFakeAuthFile(env.CODEX_HOME, { accountId: 'acct-a', authMethod: 'chatgpt' });

  const manager = new GptAgentManager({ env });
  try {
    // G05: concurrent requestId whose first attempt fails must NOT return ok:true to duplicate, and retry must execute cleanly
    const [d1, d2] = await Promise.all([
      manager.spawnAgent({ requestId: 'g05-fail-req', role: 'r1', prompt: '[SLOW_QUOTA_RPC_FAIL] fail first', cwd: repoDir, mode: 'ro' }),
      manager.spawnAgent({ requestId: 'g05-fail-req', role: 'r1', prompt: '[SLOW_QUOTA_RPC_FAIL] fail first', cwd: repoDir, mode: 'ro' }),
    ]);
    assert.equal(d1.ok, false, 'first request must fail');
    assert.equal(d2.ok, false, 'G05: concurrent duplicate of failing requestId must NOT return fake ok:true');
    const d3 = await manager.spawnAgent({ requestId: 'g05-fail-req', role: 'r1', prompt: 'Retry succeeds now', cwd: repoDir, mode: 'ro' });
    assert.equal(d3.ok, true, 'G05: retry with previously failed requestId must run instead of returning fake dedup');
    await manager.waitAgents({ agentIds: [d3.agentId], timeoutMs: 3000 });

    // G11: followupAgent with fast same-chunk quota failure must persist NEW mode, model, authFingerprint, and merged prompt
    const g11Agent = await manager.spawnAgent({
      taskKey: 'g11-task',
      role: 'author',
      prompt: '[QUOTA_LIMIT_TEST] Original G11 interrupted work',
      cwd: repoDir,
      mode: 'rw',
      model: 'gpt-6.2-sol',
    });
    assert.equal(g11Agent.ok, true);
    await manager.waitAgents({ agentIds: [g11Agent.agentId], timeoutMs: 3000 });

    const g11Fast = await manager.followupAgent({
      agentId: g11Agent.agentId,
      mode: 'ro',
      model: 'gpt-6.3-astra',
      prompt: '[FAST_SAME_CHUNK_QUOTA] Additional G11 constraint',
    });
    assert.equal(g11Fast.ok, true);
    assert.equal(g11Fast.state, 'failed');
    const cpG11 = manager.taskStore.getCheckpoint(g11Agent.threadId);
    assert.equal(cpG11.mode, 'ro', 'G11: fast same-chunk failure must persist new mode=ro');
    assert.equal(cpG11.model, 'gpt-6.3-astra', 'G11: fast same-chunk failure must persist new model');
    assert.match(cpG11.interruptedPrompt, /Original G11 interrupted work/, 'G11: fast same-chunk failure must preserve prior interruptedPrompt');
    assert.match(cpG11.interruptedPrompt, /Additional G11 constraint/, 'G11: fast same-chunk failure must preserve new prompt');

    // G09: already-forked child branch hitting quota then rolling over across account switch MUST resume its own interrupted task (not return completed with turnId=null)
    const parent = await manager.spawnAgent({
      taskKey: 'g09-parent',
      role: 'arch',
      prompt: 'Parent context',
      cwd: repoDir,
      mode: 'ro',
    });
    assert.equal(parent.ok, true);
    await manager.waitAgents({ agentIds: [parent.agentId], timeoutMs: 3000 });

    const forkedChild = await manager.forkAgent({
      sourceTaskKey: 'g09-parent',
      taskKey: 'g09-child',
      cwd: shareDir,
      mode: 'rw',
      prompt: '[QUOTA_LIMIT_TEST] Child-specific interrupted feature',
    });
    assert.equal(forkedChild.ok, true);
    assert.equal(forkedChild.forked, true);
    const waitChildQuota = await manager.waitAgents({ agentIds: [forkedChild.agentId], timeoutMs: 3000 });
    assert.equal(waitChildQuota.agentsSummary[0].errorCode, 'QUOTA_EXHAUSTED');

    // Switch account to acct-b -> promptless recovery of forkedChild MUST roll over AND execute its own interrupted task!
    writeFakeAuthFile(env.CODEX_HOME, { accountId: 'acct-b', authMethod: 'chatgpt', quotaCleared: true }, 3000);
    const childRecovered = await manager.followupAgent({ taskKey: 'g09-child' });
    assert.equal(childRecovered.ok, true);
    assert.equal(childRecovered.rolledOver, true);
    assert.equal(childRecovered.resumedFromCheckpoint, true);
    assert.ok(childRecovered.turnId, 'G09: forked child rollover MUST start a turn for its interrupted task');
    const waitChildDone = await manager.waitAgents({ agentIds: [childRecovered.agentId], timeoutMs: 3000 });
    assert.equal(waitChildDone.agentsSummary[0].state, 'completed');
    const stG09 = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.match(stG09.turns.at(-1).promptText, /Child-specific interrupted feature/);

    // G23: huge fileChanges + summary + plan must NEVER truncate ## Current Request; oversized core request fails closed with ROLLOVER_PROMPT_TOO_LARGE
    const g23Base = await manager.spawnAgent({
      taskKey: 'g23-task',
      role: 'author',
      prompt: 'Seed G23 on acct-b',
      cwd: repoDir,
      mode: 'rw',
    });
    assert.equal(g23Base.ok, true);
    await manager.waitAgents({ agentIds: [g23Base.agentId], timeoutMs: 3000 });

    const hugeFileChanges = Array.from({ length: 80 }, (_, i) => ({
      path: `packages/deeply/nested/workspace/module_${i}/${'x'.repeat(180)}.ts`,
      kind: 'update',
    }));
    const g23AgentObj = manager.agents.get(g23Base.agentId);
    g23AgentObj.lastPlan = 'P'.repeat(2000);
    g23AgentObj.lastSummary = 'S'.repeat(4000);
    g23AgentObj.cumulativeFileChanges = hugeFileChanges;
    manager.taskStore.upsertCheckpoint({
      taskKey: 'g23-task',
      threadId: g23Base.threadId,
      cwd: fs.realpathSync(repoDir),
      model: g23Base.model,
      mode: 'rw',
      lastState: 'failed',
      lastErrorCode: 'QUOTA_EXHAUSTED',
      quotaExhausted: true,
      lastPlan: 'P'.repeat(2000),
      lastSummary: 'S'.repeat(4000),
      lastFileChanges: hugeFileChanges,
      interruptedPrompt: 'I'.repeat(14000),
    });

    writeFakeAuthFile(env.CODEX_HOME, { accountId: 'acct-c', authMethod: 'chatgpt', quotaCleared: true }, 6000);
    const criticalTailMarker = 'CRITICAL_LATEST_USER_REQUEST_MUST_SURVIVE_998877';
    const g23Ok = await manager.followupAgent({
      agentId: g23Base.agentId,
      prompt: `${'U'.repeat(2500)} ${criticalTailMarker}`,
    });
    assert.equal(g23Ok.ok, true);
    assert.equal(g23Ok.rolledOver, true);
    await manager.waitAgents({ agentIds: [g23Ok.agentId], timeoutMs: 3000 });
    const stG23 = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const sentPacket = stG23.turns.at(-1).promptText;
    assert.ok(sentPacket.length <= 24000, 'G23: rollover packet must stay within 24000 char budget');
    assert.ok(sentPacket.includes(criticalTailMarker), 'G23: ## Current Request tail must NEVER be truncated away');

    // Oversized core prompt (> 24000 chars) must fail closed with ROLLOVER_PROMPT_TOO_LARGE
    writeFakeAuthFile(env.CODEX_HOME, { accountId: 'acct-d', authMethod: 'chatgpt', quotaCleared: true }, 9000);
    const g23TooBig = await manager.followupAgent({
      agentId: g23Base.agentId,
      prompt: 'Z'.repeat(24500),
    });
    assert.equal(g23TooBig.ok, false);
    assert.equal(g23TooBig.errorCode, 'ROLLOVER_PROMPT_TOO_LARGE');

    // G10: if removeCheckpoint throws AFTER startTurn already accepted a rollover turn, running agent must NOT be marked failed
    const g10Base = await manager.spawnAgent({
      taskKey: 'g10-task',
      role: 'author',
      prompt: 'Seed G10 on acct-d',
      cwd: shareDir,
      mode: 'rw',
    });
    assert.equal(g10Base.ok, true);
    await manager.waitAgents({ agentIds: [g10Base.agentId], timeoutMs: 3000 });

    writeFakeAuthFile(env.CODEX_HOME, { accountId: 'acct-e', authMethod: 'chatgpt', quotaCleared: true }, 12000);
    const origRemoveCp = manager.taskStore.removeCheckpoint.bind(manager.taskStore);
    manager.taskStore.removeCheckpoint = () => {
      throw new Error('simulated EACCES during old checkpoint cleanup');
    };
    let g10Res;
    try {
      g10Res = await manager.followupAgent({
        agentId: g10Base.agentId,
        prompt: '[SLOW_WAIT] Rollover turn already accepted by server',
      });
    } finally {
      manager.taskStore.removeCheckpoint = origRemoveCp;
    }
    assert.equal(g10Res.ok, true, `G10: post-startTurn cleanup error must not turn accepted turn into failure, got: ${JSON.stringify(g10Res)}`);
    assert.equal(g10Res.state, 'running');
    const waitG10 = await manager.waitAgents({ agentIds: [g10Res.agentId], timeoutMs: 3000 });
    assert.equal(waitG10.agentsSummary[0].state, 'completed');
  } finally {
    await manager.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Wave 3 P1/P2 regressions (G06, G04, G07, G08, G13/G14/G15, G16, G03, G12, G18, G24)', async () => {
  const tmp = makeTempDir('gpt-bridge-w3-p1b-');
  const repoDir = path.join(tmp, 'repo');
  const shareDir = path.join(tmp, 'share');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(shareDir, { recursive: true });
  const stateFile = path.join(tmp, 'state.json');
  const fakeBin = writeFakeAppServerFixture(tmp, stateFile);
  const env = makeTestEnv(tmp, fakeBin);
  writeFakeAuthFile(env.CODEX_HOME, { accountId: 'acct-a', authMethod: 'chatgpt' });

  // G18: unit conversion (days, overflow -> null) & valid HH:MM clock bounds
  const qDays = classifyQuotaOrAuthError('QUOTA_EXHAUSTED: retry after 2 days');
  assert.equal(qDays.retryAfterSec, 172800, 'G18: "retry after 2 days" must parse as 172800s');
  const qOverflow = classifyQuotaOrAuthError(`QUOTA_EXHAUSTED: retry after ${'9'.repeat(308)} hours`);
  assert.equal(qOverflow.retryAfterSec, null, 'G18: overflowing duration must return null, never Infinity');
  const qBadClock = classifyQuotaOrAuthError('QUOTA_EXHAUSTED: resets at 99:99');
  assert.equal(qBadClock.quotaResetsAt, null, 'G18: invalid clock 99:99 must be rejected');
  const qGoodClock = classifyQuotaOrAuthError('QUOTA_EXHAUSTED: resets at 14:30 UTC');
  assert.equal(qGoodClock.quotaResetsAt, '14:30 UTC');

  // G13 / G14 / G15 / G16: TaskStore unit hardening
  const tsDir = path.join(tmp, 'ts-unit');
  fs.mkdirSync(tsDir, { recursive: true });
  const tsPath = path.join(tsDir, 'tasks.json');
  const store = new TaskStore({ storePath: tsPath, lockTimeoutMs: 120 });

  // G15: tasks[k] persists ONLY explicit allowlisted metadata keys
  store.upsert({ taskKey: 'allow-only', threadId: 'thr_allow', cwd: repoDir, leakedSecret: 'MUST_DROP', rawBody: 'DROP_ME' });
  const diskJson = JSON.parse(fs.readFileSync(tsPath, 'utf8'));
  assert.equal('leakedSecret' in diskJson.tasks['allow-only'], false, 'G15: unknown fields must not be persisted on tasks[k]');
  assert.equal('rawBody' in diskJson.tasks['allow-only'], false);

  // G15: JSON.parse error message must NOT leak raw fragments of corrupt file
  fs.writeFileSync(tsPath, '{"secretFragment":"SUPER_SECRET_LEAK_776655"', 'utf8');
  let parseErr = null;
  try {
    store.list();
  } catch (e) {
    parseErr = e;
  }
  assert.ok(parseErr);
  assert.equal(parseErr.errorCode, 'TASK_STORE_CORRUPT');
  assert.ok(!parseErr.message.includes('SUPER_SECRET_LEAK_776655'), 'G15: corrupt JSON error must not leak raw file contents');

  // G13: non-object tasks / checkpoints containers must throw TASK_STORE_CORRUPT with deduplicated backup
  fs.writeFileSync(tsPath, JSON.stringify({ schemaVersion: 1, tasks: [], checkpoints: {} }), 'utf8');
  assert.throws(() => store.list(), (e) => e.errorCode === 'TASK_STORE_CORRUPT');
  fs.writeFileSync(tsPath, JSON.stringify({ schemaVersion: 1, tasks: {}, checkpoints: 'broken' }), 'utf8');
  assert.throws(() => store.listCheckpoints(), (e) => e.errorCode === 'TASK_STORE_CORRUPT');

  // Reset valid store for G16 & G14 tests
  fs.writeFileSync(tsPath, JSON.stringify({ schemaVersion: 1, tasks: {}, checkpoints: {} }), 'utf8');

  // G16: persistent statSync EACCES inside _withLock MUST time out with TASK_STORE_IO_ERROR (never infinite spin)
  const lockPath = `${tsPath}.lock`;
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999, token: 'other:tok', createdAt: Date.now() }), 'utf8');
  const origStatSync = fs.statSync;
  fs.statSync = (p, opts) => {
    if (String(p) === lockPath) {
      const e = new Error('EACCES simulated');
      e.code = 'EACCES';
      throw e;
    }
    return origStatSync(p, opts);
  };
  try {
    assert.throws(
      () => store.upsert({ taskKey: 'g16-timeout', threadId: 'thr_g16' }),
      (e) => e.errorCode === 'TASK_STORE_IO_ERROR',
      'G16: persistent statSync error must time out with TASK_STORE_IO_ERROR',
    );
  } finally {
    fs.statSync = origStatSync;
    fs.rmSync(lockPath, { force: true });
  }

  // G14: write-side fs error in _writeData wraps as TASK_STORE_IO_ERROR
  const origWriteFileSync = fs.writeFileSync;
  fs.writeFileSync = (p, ...rest) => {
    if (String(p).startsWith(`${tsPath}.tmp-`)) {
      const e = new Error('ENOSPC simulated');
      e.code = 'ENOSPC';
      throw e;
    }
    return origWriteFileSync(p, ...rest);
  };
  try {
    assert.throws(
      () => store.upsert({ taskKey: 'g14-write', threadId: 'thr_g14' }),
      (e) => e.errorCode === 'TASK_STORE_IO_ERROR',
      'G14: _writeData failure must wrap as TASK_STORE_IO_ERROR',
    );
  } finally {
    fs.writeFileSync = origWriteFileSync;
  }

  const manager = new GptAgentManager({ env, forceReloadDrainTimeoutMs: 120 });
  try {
    // G24: explicit cwd: null on doctor & listAgents MUST return INVALID_PARAM (omitted still works)
    const docNullCwd = await manager.doctor({ cwd: null });
    assert.equal(docNullCwd.ok, false);
    assert.equal(docNullCwd.errorCode, 'INVALID_PARAM');
    const listNullCwd = manager.listAgents({ cwd: null });
    assert.equal(listNullCwd.ok, false);
    assert.equal(listNullCwd.errorCode, 'INVALID_PARAM');

    // G06: followupAgent agentId + conflicting threadId -> AGENT_THREAD_MISMATCH; ephemeral + taskKey -> INVALID_EPHEMERAL (0 store reads); cross-thread taskKey -> TASK_THREAD_MISMATCH
    const a1 = await manager.spawnAgent({ taskKey: 'g06-a1', role: 'r1', prompt: 'Turn A1', cwd: repoDir, mode: 'ro' });
    const a2 = await manager.spawnAgent({ role: 'r2', prompt: 'Turn A2', cwd: repoDir, mode: 'ro' });
    const ephG06 = await manager.spawnAgent({ role: 'eph', prompt: 'Ephemeral G06', cwd: repoDir, mode: 'ro', ephemeral: true });
    await manager.waitAgents({ agentIds: [a1.agentId], timeoutMs: 3000 });
    await manager.waitAgents({ agentIds: [a2.agentId], timeoutMs: 3000 });
    await manager.waitAgents({ agentIds: [ephG06.agentId], timeoutMs: 3000 });

    const agentThreadMismatch = await manager.followupAgent({
      agentId: a1.agentId,
      threadId: a2.threadId,
      prompt: 'Conflict',
    });
    assert.equal(agentThreadMismatch.ok, false);
    assert.equal(agentThreadMismatch.errorCode, 'AGENT_THREAD_MISMATCH');

    const stealTaskKey = await manager.followupAgent({
      agentId: a2.agentId,
      taskKey: 'g06-a1',
      prompt: 'Try stealing a1 taskKey',
    });
    assert.equal(stealTaskKey.ok, false);
    assert.equal(stealTaskKey.errorCode, 'TASK_THREAD_MISMATCH');

    // Corrupt taskStore temporarily to verify ephemeral + taskKey fails BEFORE reading taskStore (0 disk reads)
    const validStoreBackup = fs.readFileSync(manager.taskStore.storePath, 'utf8');
    fs.writeFileSync(manager.taskStore.storePath, '{corrupt', 'utf8');
    const ephTaskFollow = await manager.followupAgent({
      agentId: ephG06.agentId,
      taskKey: 'g06-a1',
      prompt: 'Should fail INVALID_EPHEMERAL before touching corrupt store',
    });
    fs.writeFileSync(manager.taskStore.storePath, validStoreBackup, 'utf8');
    assert.equal(ephTaskFollow.ok, false);
    assert.equal(ephTaskFollow.errorCode, 'INVALID_EPHEMERAL');

    // G07: (a) concurrent ro spawnAgent on same taskKey -> TASK_BUSY; (b) resetTask failing startThread preserves old checkpoint; (c) stale handle forgetTask must not delete rebound taskKey
    const stSlow = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    stSlow.slowThreadStartMs = 120;
    fs.writeFileSync(stateFile, JSON.stringify(stSlow, null, 2), 'utf8');
    const [tk1, tk2] = await Promise.all([
      manager.spawnAgent({ taskKey: 'g07-race-ro', role: 'r1', prompt: 'Race 1', cwd: repoDir, mode: 'ro' }),
      manager.spawnAgent({ taskKey: 'g07-race-ro', role: 'r2', prompt: 'Race 2', cwd: repoDir, mode: 'ro' }),
    ]);
    assert.equal([tk1, tk2].filter((r) => r.ok).length, 1);
    assert.equal([tk1, tk2].filter((r) => !r.ok && r.errorCode === 'TASK_BUSY').length, 1, 'G07: concurrent same taskKey ro spawns must return TASK_BUSY');
    const tkWinner = tk1.ok ? tk1 : tk2;
    await manager.waitAgents({ agentIds: [tkWinner.agentId], timeoutMs: 3000 });

    const stFast = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    stFast.slowThreadStartMs = 0;
    stFast.failNextStartThread = true;
    fs.writeFileSync(stateFile, JSON.stringify(stFast, null, 2), 'utf8');

    const failedReset = await manager.spawnAgent({
      taskKey: 'g07-race-ro',
      resetTask: true,
      prompt: 'Reset that fails startThread',
      cwd: repoDir,
      mode: 'ro',
    });
    assert.equal(failedReset.ok, false);
    assert.ok(manager.taskStore.getCheckpoint(tkWinner.threadId), 'G07: failed resetTask startThread must preserve old checkpoint');

    // Rebind g07-race-ro cleanly via resetTask, then close OLD handle with forgetTask=true -> MUST NOT delete new thread binding!
    const rebound = await manager.spawnAgent({
      taskKey: 'g07-race-ro',
      resetTask: true,
      prompt: 'Rebind taskKey cleanly',
      cwd: repoDir,
      mode: 'ro',
    });
    assert.equal(rebound.ok, true);
    await manager.waitAgents({ agentIds: [rebound.agentId], timeoutMs: 3000 });
    await manager.closeAgent({ agentId: tkWinner.agentId, forgetTask: true });
    assert.equal(manager.taskStore.get('g07-race-ro')?.threadId, rebound.threadId, 'G07: stale handle forgetTask must NOT delete rebound taskKey');

    // G08: ordinary permission denied / does not exist business error must NOT trigger cross-account rollover
    const permRes = await manager.followupAgent({
      agentId: rebound.agentId,
      prompt: '[BUSINESS_PERM_ERROR_TEST] read missing restricted file',
    });
    assert.equal(permRes.ok, false);
    assert.equal(permRes.errorCode, 'TURN_START_FAILED', 'G08: business permission denied must NOT trigger rollover');
    assert.equal(permRes.rolledOver ?? false, false);

    // G12: forkAgent with beforeTurnId/lastTurnId must NOT copy post-cutoff lastSummary/lastPlan/cumulativeFileChanges from source
    const g12Parent = await manager.spawnAgent({
      taskKey: 'g12-parent',
      role: 'arch',
      prompt: 'Parent turn 1',
      cwd: repoDir,
      mode: 'ro',
    });
    assert.equal(g12Parent.ok, true);
    await manager.waitAgents({ agentIds: [g12Parent.agentId], timeoutMs: 3000 });
    const g12Fork = await manager.forkAgent({
      sourceTaskKey: 'g12-parent',
      taskKey: 'g12-cutoff-fork',
      cwd: shareDir,
      lastTurnId: g12Parent.turnId,
    });
    assert.equal(g12Fork.ok, true);
    const g12ForkAgent = manager.agents.get(g12Fork.agentId);
    assert.equal(g12ForkAgent.lastSummary, null, 'G12: range-cutoff fork must not copy source lastSummary');
    assert.equal(g12ForkAgent.lastPlan, null, 'G12: range-cutoff fork must not copy source lastPlan');
    assert.deepEqual(g12ForkAgent.cumulativeFileChanges, [], 'G12: range-cutoff fork must not copy source cumulativeFileChanges');

    // G04: (a) forceReload aborts BEFORE calling interruptTurn if pre-interrupt checkpoint save fails; (b) busy _pendingOperations times out with AUTH_RELOAD_BUSY
    const g04Slow = await manager.spawnAgent({
      taskKey: 'g04-slow',
      role: 'worker',
      prompt: '[SLOW_WAIT] active work during forceReload',
      cwd: repoDir,
      mode: 'rw',
    });
    assert.equal(g04Slow.ok, true);

    let interruptCalledOnCheckpointFail = false;
    const origIntr = manager.client.interruptTurn.bind(manager.client);
    const origUpsertCp = manager.taskStore.upsertCheckpoint.bind(manager.taskStore);
    manager.client.interruptTurn = async (p) => {
      interruptCalledOnCheckpointFail = true;
      return origIntr(p);
    };
    manager.taskStore.upsertCheckpoint = () => {
      const e = new Error('ENOSPC during pre-interrupt checkpoint');
      e.errorCode = 'TASK_STORE_IO_ERROR';
      e.isTaskStoreError = true;
      throw e;
    };
    let g04Fail;
    try {
      g04Fail = await manager.doctor({ reloadAuth: true, forceReload: true });
    } finally {
      manager.client.interruptTurn = origIntr;
      manager.taskStore.upsertCheckpoint = origUpsertCp;
    }
    assert.equal(g04Fail.ok, false);
    assert.equal(g04Fail.errorCode, 'TASK_STORE_IO_ERROR');
    assert.equal(interruptCalledOnCheckpointFail, false, 'G04: forceReload must abort BEFORE calling interruptTurn when checkpoint save fails');
    await manager.waitAgents({ agentIds: [g04Slow.agentId], timeoutMs: 3000 });

    // G04 (b): forceReload while _pendingOperations remains busy beyond drain timeout returns AUTH_RELOAD_BUSY
    const stDrain = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    stDrain.slowThreadStartMs = 350;
    fs.writeFileSync(stateFile, JSON.stringify(stDrain, null, 2), 'utf8');
    const slowSpawnPromise = manager.spawnAgent({ role: 'draining', prompt: 'Slow thread/start', cwd: repoDir, mode: 'ro' });
    await new Promise((r) => setTimeout(r, 25));
    const busyReload = await manager.doctor({ reloadAuth: true, forceReload: true });
    assert.equal(busyReload.ok, false);
    assert.equal(busyReload.errorCode, 'AUTH_RELOAD_BUSY');
    const slowSpawnDone = await slowSpawnPromise;
    assert.equal(slowSpawnDone.ok, true);
    await manager.waitAgents({ agentIds: [slowSpawnDone.agentId], timeoutMs: 3000 });
    const stNoSlow = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    stNoSlow.slowThreadStartMs = 0;
    fs.writeFileSync(stateFile, JSON.stringify(stNoSlow, null, 2), 'utf8');

    // G03: resuming a QUOTA_EXHAUSTED task while auth hot reload is deferred by another active agent MUST fail closed with AUTH_RELOAD_DEFERRED
    const g03Quota = await manager.spawnAgent({
      taskKey: 'g03-quota',
      role: 'author',
      prompt: '[QUOTA_LIMIT_TEST] Blocked by quota on acct-a',
      cwd: shareDir,
      mode: 'rw',
    });
    assert.equal(g03Quota.ok, true);
    await manager.waitAgents({ agentIds: [g03Quota.agentId], timeoutMs: 3000 });

    const g03Blocker = await manager.spawnAgent({
      role: 'blocker',
      prompt: '[SLOW_WAIT] Active task deferring reload',
      cwd: repoDir,
      mode: 'rw',
    });
    assert.equal(g03Blocker.ok, true);

    writeFakeAuthFile(env.CODEX_HOME, { accountId: 'acct-b-new', authMethod: 'chatgpt', quotaCleared: true }, 3000);
    const deferredQuotaResume = await manager.followupAgent({ taskKey: 'g03-quota' });
    assert.equal(deferredQuotaResume.ok, false);
    assert.equal(deferredQuotaResume.errorCode, 'AUTH_RELOAD_DEFERRED');
    assert.equal(deferredQuotaResume.authReloadDeferred, true);
    await manager.waitAgents({ agentIds: [g03Blocker.agentId], timeoutMs: 3000 });
  } finally {
    await manager.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Wave 3.1 regressions (W3-G01 taskKey, W3-G07 active resetTask/rebind, W3-G10 fast waiting_input rollover, W3-G13 misaligned checkpoint, W3-G11 16K suffix, W3-G03 explicit reloadAuth, W3-G16 live-PID lock, G18 months)', async () => {
  const tmp = makeTempDir('gpt-bridge-w31-');
  const repoDir = path.join(tmp, 'repo');
  const shareDir = path.join(tmp, 'share');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(shareDir, { recursive: true });
  const stateFile = path.join(tmp, 'state.json');
  const fakeBin = writeFakeAppServerFixture(tmp, stateFile);
  const env = makeTestEnv(tmp, fakeBin);
  writeFakeAuthFile(env.CODEX_HOME, { accountId: 'acct-a', authMethod: 'chatgpt' });

  // G18 / W3.1-G18: "retry after 2 months", "retry after 2 mons", and "try again in 1 year"
  const qMonths = classifyQuotaOrAuthError('QUOTA_EXHAUSTED: retry after 2 months');
  assert.equal(qMonths.retryAfterSec, 2 * 30 * 86400, 'G18: "retry after 2 months" must parse as 5184000s');
  const qMons = classifyQuotaOrAuthError('QUOTA_EXHAUSTED: retry after 2 mons');
  assert.equal(qMons.retryAfterSec, 2 * 30 * 86400, 'W3.1-G18: "retry after 2 mons" must parse as 5184000s');
  const qYear = classifyQuotaOrAuthError('QUOTA_EXHAUSTED: try again in 1 year');
  assert.equal(qYear.retryAfterSec, 365 * 86400, 'W3.1-G18: "try again in 1 year" must parse as 31536000s');

  // W3.1-G01: multiline formatted JSON & Git diff +/- URI redaction (with 30k linear-time guarantee)
  assert.equal(
    redactSensitiveText('{"password":\n  "DEMO123"}'),
    '{"password":\n  "[REDACTED]"}',
    'W3.1-G01: multiline formatted JSON secret must be redacted',
  );
  assert.equal(
    redactSensitiveText('{\\"password\\":\r\n  \\"DEMO123\\"}'),
    '{\\"password\\":\r\n  \\"[REDACTED]\\"}',
    'W3.1-G01: multiline escaped JSON secret must be redacted',
  );
  assert.equal(
    redactSensitiveText('password:\nSAFE_NEXT_LINE'),
    'password:\nSAFE_NEXT_LINE',
    'W3.1-G01: non-quoted text on next line after key: must NOT be falsely redacted',
  );
  assert.equal(
    redactSensitiveText('+https://user:DEMO123@host/repo'),
    '+https://user:[REDACTED]@host/repo',
    'W3.1-G01: Git diff + prefix credential URI must be redacted',
  );
  assert.equal(
    redactSensitiveText('-https://user:DEMO123@host/repo'),
    '-https://user:[REDACTED]@host/repo',
    'W3.1-G01: Git diff - prefix credential URI must be redacted',
  );
  assert.equal(
    redactSensitiveText('+https://github.com/org/repo'),
    '+https://github.com/org/repo',
    'W3.1-G01: Git diff + prefix URL without password must stay intact',
  );
  // W3.1-G01 URI boundary regressions: nested URL after ?/#, RFC 3986 userinfo ) and ', plus negative controls
  assert.equal(
    redactSensitiveText('postgres://alice:qA)DEMO123@db.example/prod'),
    'postgres://alice:[REDACTED]@db.example/prod',
    'W3.1-G01: URI password containing RFC 3986 ) must be redacted',
  );
  assert.equal(
    redactSensitiveText("https://a:qA'DEMO123@host/repo"),
    'https://a:[REDACTED]@host/repo',
    "W3.1-G01: URI password containing RFC 3986 ' must be redacted",
  );
  assert.equal(
    redactSensitiveText('https://proxy.example?target=https://u:DEMO123@db.example/repo'),
    'https://proxy.example?target=https://u:[REDACTED]@db.example/repo',
    'W3.1-G01: nested credential URI after ? must be redacted',
  );
  assert.equal(
    redactSensitiveText('https://proxy.example#https://u:DEMO123@db.example/repo'),
    'https://proxy.example#https://u:[REDACTED]@db.example/repo',
    'W3.1-G01: nested credential URI after # must be redacted',
  );
  assert.equal(
    redactSensitiveText('(https://u:DEMO123@host/repo)'),
    '(https://u:[REDACTED]@host/repo)',
    'W3.1-G01: parenthesized credential URI must preserve surrounding parens',
  );
  assert.equal(
    redactSensitiveText('(+https://u:DEMO123@host)'),
    '(+https://u:[REDACTED]@host)',
    'W3.1-G01: parenthesized Git diff + credential URI must preserve outer parens',
  );
  assert.equal(
    redactSensitiveText('[repo](https://alice:qA(prod)DEMO123@host/repo)'),
    '[repo](https://alice:[REDACTED]@host/repo)',
    'G01-A: Markdown paren link with balanced parens in URI password must redact full secret',
  );
  // W3.1-G01-URI-SKIP (#498/#503): consecutive multi-URIs separated by , ; | ` without ?/# must redact ALL credentials
  assert.equal(
    redactSensitiveText('postgres://u1:SECRET_PG1@db1:5432,postgres://u2:SECRET_PG2@db2:5432/app'),
    'postgres://u1:[REDACTED]@db1:5432,postgres://u2:[REDACTED]@db2:5432/app',
    'W3.1-G01-URI-SKIP: comma-separated multi-host failover DSN must redact second secret',
  );
  assert.equal(
    redactSensitiveText('CORS=https://example.com,https://admin:SECRET_CORS@internal.local'),
    'CORS=https://example.com,https://admin:[REDACTED]@internal.local',
    'W3.1-G01-URI-SKIP: comma-separated CORS URLs must redact second credential URI',
  );
  assert.equal(
    redactSensitiveText('https://u1:SECRET_S1@host1;https://u2:SECRET_S2@host2'),
    'https://u1:[REDACTED]@host1;https://u2:[REDACTED]@host2',
    'W3.1-G01-URI-SKIP: semicolon-separated multi-URIs must redact both secrets',
  );
  assert.equal(
    redactSensitiveText('|https://example.com|https://user:SECRET_MD1@host/repo|'),
    '|https://example.com|https://user:[REDACTED]@host/repo|',
    'W3.1-G01-URI-SKIP: pipe-delimited Markdown table multi-URIs must redact second secret',
  );
  assert.equal(
    redactSensitiveText('`https://u1:SECRET_BT1@host1`,`https://u2:SECRET_BT2@host2`'),
    '`https://u1:[REDACTED]@host1`,`https://u2:[REDACTED]@host2`',
    'W3.1-G01-URI-SKIP: backtick-delimited multi-URIs must redact both secrets',
  );
  assert.equal(
    redactSensitiveText('https://host1:8080,https://u2:SECRET_P2@host2'),
    'https://host1:8080,https://u2:[REDACTED]@host2',
    'W3.1-G01-URI-SKIP: port URL followed by comma and credential URI must redact second secret',
  );
  assert.equal(
    redactSensitiveText('postgres://alice:a,b@db.example/prod'),
    'postgres://alice:[REDACTED]@db.example/prod',
    'W3.1-G01-URI-SKIP: comma inside userinfo password before @ must still be fully redacted',
  );
  assert.equal(
    redactSensitiveText("['https://host:8080','user@example.com']"),
    "['https://host:8080','user@example.com']",
    'W3.1-G01: single-quoted URL followed by email string must NOT be falsely redacted',
  );
  assert.equal(
    redactSensitiveText('https://example.com:8080?email=user@example.com'),
    'https://example.com:8080?email=user@example.com',
    'W3.1-G01: URL with port and query-param email must NOT be falsely redacted',
  );
  // W3.1-G01 unquoted = assignment with comma vs : assignment in object literal
  assert.equal(
    redactSensitiveText('DB_PASSWORD=qA,DEMO123'),
    'DB_PASSWORD=[REDACTED]',
    'W3.1-G01: unquoted = env assignment containing comma must redact full value',
  );
  assert.equal(
    redactSensitiveText('DB_PASSWORD=qA,DEMO123,tail99; echo ok'),
    'DB_PASSWORD=[REDACTED]; echo ok',
    'W3.1-G01: unquoted = assignment stops cleanly at semicolon',
  );
  assert.equal(
    redactSensitiveText('DB_PASSWORD=qA,user=alice'),
    'DB_PASSWORD=[REDACTED],user=alice',
    'W3.1-G01: unquoted = assignment stops before next comma-separated key=value field',
  );
  assert.equal(
    redactSensitiveText('DB_PASSWORD=qA)DEMO123'),
    'DB_PASSWORD=[REDACTED]',
    'G01-B: unquoted = assignment containing bare ) must redact full secret',
  );
  assert.equal(
    redactSensitiveText('DB_PASSWORD=qA\\)DEMO123'),
    'DB_PASSWORD=[REDACTED]',
    'G01-B: unquoted = assignment containing escaped \\) must redact full secret',
  );
  assert.equal(
    redactSensitiveText('(DB_PASSWORD=qA(1)2)'),
    '(DB_PASSWORD=[REDACTED])',
    'G01-B: parenthesized = assignment balances inner parens and preserves outer )',
  );
  assert.equal(
    redactSensitiveText('{password: unquotedVal, safe: 1}'),
    '{password: [REDACTED], safe: 1}',
    'W3.1-G01: colon assignment in object literal must still stop at comma',
  );
  const tUri0 = Date.now();
  const longNonCredUri = `https://${'a'.repeat(15000)}:${'b'.repeat(15000)}`;
  assert.equal(redactSensitiveText(longNonCredUri), longNonCredUri);
  assert.ok(Date.now() - tUri0 < 50, 'W3.1-G01: 30k non-space URI scan must finish in < 50ms');

  // W3-G13: checkpoint entry whose embedded cp.threadId !== map key must fail closed with TASK_STORE_CORRUPT
  const tsDir = path.join(tmp, 'w31-store');
  fs.mkdirSync(tsDir, { recursive: true });
  const tsPath = path.join(tsDir, 'tasks.json');
  fs.writeFileSync(tsPath, JSON.stringify({
    schemaVersion: 1,
    tasks: {},
    checkpoints: {
      thr_X: { threadId: 'thr_Y', lastState: 'failed', interruptedPrompt: 'WRONG THREAD PROMPT' },
    },
  }, null, 2), 'utf8');
  const w31Store = new TaskStore({ storePath: tsPath, lockTimeoutMs: 120 });
  assert.throws(
    () => w31Store.getCheckpointByThreadId('thr_X'),
    (e) => e.errorCode === 'TASK_STORE_CORRUPT',
    'W3-G13: misaligned checkpoint key vs embedded threadId must throw TASK_STORE_CORRUPT',
  );

  // W3-G16: stale lock owned by a LIVE child PID must NOT be stolen (times out with TASK_STORE_IO_ERROR);
  //         once that PID exits (ESRCH), stale lock is reclaimed cleanly.
  fs.writeFileSync(tsPath, JSON.stringify({ schemaVersion: 1, tasks: {}, checkpoints: {} }), 'utf8');
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'ignore', windowsHide: true });
  try {
    const lockPath = `${tsPath}.lock`;
    const livePayload = JSON.stringify({ pid: sleeper.pid, token: `${sleeper.pid}:live-owner`, createdAt: Date.now() - 60000 });
    fs.writeFileSync(lockPath, livePayload, 'utf8');
    const oldTime = new Date(Date.now() - 60000);
    fs.utimesSync(lockPath, oldTime, oldTime);

    assert.throws(
      () => w31Store.upsert({ taskKey: 'live-lock-blocked', threadId: 'thr_live' }),
      (e) => e.errorCode === 'TASK_STORE_IO_ERROR',
      'W3-G16: must NOT steal stale lock owned by live PID',
    );
    assert.ok(fs.existsSync(lockPath), 'W3-G16: live owner lock file must remain intact');

    const exitPromise = new Promise((resolve) => sleeper.once('exit', resolve));
    sleeper.kill();
    await exitPromise;

    const afterDead = w31Store.upsert({ taskKey: 'dead-lock-reclaimed', threadId: 'thr_reclaimed' });
    assert.equal(afterDead.threadId, 'thr_reclaimed', 'W3-G16: dead PID stale lock must be reclaimed');

    // W3.1-G07: TaskStore.upsert atomic CAS inside _withLock rejects stale thread overwrite when allowRebind=false
    w31Store.upsert({ taskKey: 'cas-key', threadId: 'thr_new_owner' });
    assert.throws(
      () => w31Store.upsert({ taskKey: 'cas-key', threadId: 'thr_stale_owner' }, { allowRebind: false }),
      (e) => e.errorCode === 'TASK_THREAD_MISMATCH',
      'W3.1-G07: TaskStore.upsert(allowRebind=false) must atomically reject stale threadId overwrite inside lock',
    );
    assert.equal(w31Store.get('cas-key')?.threadId, 'thr_new_owner');
    const casExpectedOk = w31Store.upsert(
      { taskKey: 'cas-key', threadId: 'thr_rolled_next' },
      { allowRebind: false, expectedPreviousThreadId: 'thr_new_owner' },
    );
    assert.equal(casExpectedOk.threadId, 'thr_rolled_next');
  } finally {
    try { sleeper.kill(); } catch {}
  }

  const manager = new GptAgentManager({ env });
  try {
    // W3-G01-open: credential-URL taskKey must be redacted in [Checkpoint Continuation Packet]
    const credTaskKey = 'https://user:s3cr3t@host/repo';
    const credAgent = await manager.spawnAgent({
      taskKey: credTaskKey,
      role: 'author',
      prompt: 'Phase 1 on acct-a',
      cwd: repoDir,
      mode: 'ro',
    });
    assert.equal(credAgent.ok, true);
    await manager.waitAgents({ agentIds: [credAgent.agentId], timeoutMs: 3000 });

    writeFakeAuthFile(env.CODEX_HOME, { accountId: 'acct-b', authMethod: 'chatgpt', quotaCleared: true }, 3000);
    const credRolled = await manager.followupAgent({
      agentId: credAgent.agentId,
      prompt: 'Continue on acct-b',
    });
    assert.equal(credRolled.ok, true);
    assert.equal(credRolled.rolledOver, true);
    await manager.waitAgents({ agentIds: [credRolled.agentId], timeoutMs: 3000 });
    const stCred = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const credPacket = stCred.turns.at(-1).promptText;
    assert.ok(!credPacket.includes('user:s3cr3t@'), 'W3-G01: credential-URL taskKey must be redacted in rollover packet');
    assert.match(credPacket, /taskKey: https:\/\/user:\[REDACTED\]@host\/repo/);

    // W3-G07: open (completed) old handle must be detached by resetTask and MUST NOT overwrite rebound taskKey on followup
    const oldHandle = await manager.spawnAgent({
      taskKey: 'w3-g07-rebind',
      role: 'author',
      prompt: 'Old handle turn 1',
      cwd: repoDir,
      mode: 'ro',
    });
    assert.equal(oldHandle.ok, true);
    await manager.waitAgents({ agentIds: [oldHandle.agentId], timeoutMs: 3000 });

    const newHandle = await manager.spawnAgent({
      taskKey: 'w3-g07-rebind',
      resetTask: true,
      role: 'author',
      prompt: 'New resetTask handle',
      cwd: repoDir,
      mode: 'ro',
    });
    assert.equal(newHandle.ok, true);
    assert.notEqual(newHandle.threadId, oldHandle.threadId);
    await manager.waitAgents({ agentIds: [newHandle.agentId], timeoutMs: 3000 });

    const oldFollow = await manager.followupAgent({
      agentId: oldHandle.agentId,
      prompt: 'Old handle followup must NOT overwrite w3-g07-rebind',
    });
    assert.equal(oldFollow.ok, true);
    await manager.waitAgents({ agentIds: [oldHandle.agentId], timeoutMs: 3000 });
    assert.equal(
      manager.taskStore.get('w3-g07-rebind')?.threadId,
      newHandle.threadId,
      'W3-G07: followup on non-closed old handle must NOT revert resetTask binding to old threadId',
    );

    // W3-G10: rollover whose new thread enters waiting_input in the same chunk as turn/start MUST save a new checkpoint for thr_2 BEFORE deleting thr_1
    const g10WaitAgent = await manager.spawnAgent({
      taskKey: 'w3-g10-wait',
      role: 'author',
      prompt: 'Seed on acct-b',
      cwd: shareDir,
      mode: 'ro',
    });
    assert.equal(g10WaitAgent.ok, true);
    const oldWaitTid = g10WaitAgent.threadId;
    await manager.waitAgents({ agentIds: [g10WaitAgent.agentId], timeoutMs: 3000 });

    writeFakeAuthFile(env.CODEX_HOME, { accountId: 'acct-c', authMethod: 'chatgpt', quotaCleared: true }, 6000);
    const rolledWait = await manager.followupAgent({
      agentId: g10WaitAgent.agentId,
      prompt: '[FAST_SAME_CHUNK_WAITING_INPUT] Need confirmation immediately',
    });
    assert.equal(rolledWait.ok, true);
    assert.equal(rolledWait.rolledOver, true);
    assert.equal(rolledWait.state, 'waiting_input');
    assert.notEqual(rolledWait.threadId, oldWaitTid);
    const newCpOnDisk = manager.taskStore.getCheckpointByThreadId(rolledWait.threadId);
    assert.ok(newCpOnDisk, 'W3-G10: fast waiting_input rollover MUST persist new thread checkpoint on disk before deleting old checkpoint');
    assert.equal(newCpOnDisk.threadId, rolledWait.threadId);
    assert.equal(manager.taskStore.getCheckpointByThreadId(oldWaitTid), null, 'W3-G10: old checkpoint should be cleaned up once new checkpoint is safely saved');
    // Answer waiting_input so manager has no active agent blocking subsequent steps
    await manager.followupAgent({ agentId: rolledWait.agentId, answers: { q_fast: ['yes'] } });
    await manager.waitAgents({ agentIds: [rolledWait.agentId], timeoutMs: 3000 });

    // W3-G11 + W3.1-G11-T: second quota failure on strictly >16K combined prompt MUST preserve latest additional instruction
    const stQuotaOn = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    stQuotaOn.quotaCleared = false;
    fs.writeFileSync(stateFile, JSON.stringify(stQuotaOn, null, 2), 'utf8');
    writeFakeAuthFile(env.CODEX_HOME, { accountId: 'acct-d-limited', authMethod: 'chatgpt', quotaCleared: false }, 9000);

    const firstLongPrompt = `[QUOTA_LIMIT_TEST] ${'L'.repeat(15950)}`;
    const latestMarker = 'LATEST_NEW_CONSTRAINT_MUST_NOT_BE_TRUNCATED_4455';
    const secondPrompt = `[QUOTA_RPC_ERROR_TEST] ${latestMarker}`;
    assert.ok(
      firstLongPrompt.length + '\n\n[Additional instruction]\n'.length + secondPrompt.length > 16000,
      'W3.1-G11-T: combined prompt MUST exceed 16,000 chars to exercise prefix trimming',
    );
    const longFirst = await manager.spawnAgent({
      taskKey: 'w3-g11-long',
      role: 'author',
      prompt: firstLongPrompt,
      cwd: repoDir,
      mode: 'ro',
    });
    assert.equal(longFirst.ok, true);
    await manager.waitAgents({ agentIds: [longFirst.agentId], timeoutMs: 3000 });

    const secondFail = await manager.followupAgent({
      agentId: longFirst.agentId,
      prompt: secondPrompt,
    });
    assert.equal(secondFail.ok, false);
    assert.equal(secondFail.errorCode, 'QUOTA_EXHAUSTED');
    const cpLong = manager.taskStore.getCheckpointByThreadId(longFirst.threadId);
    assert.ok(cpLong && cpLong.interruptedPrompt.length === 16000);
    assert.equal(cpLong.interruptedPromptTruncated, false, 'prefix-trimmed merge keeping full latest instruction must not flag tail truncation');
    assert.ok(
      cpLong.interruptedPrompt.includes(latestMarker),
      'W3-G11: 16K checkpoint truncation must preserve latest additional instruction',
    );

    // W3.1-G11: single >16K prompt whose tail is truncated on disk MUST fail closed on promptless recovery (CHECKPOINT_PROMPT_TRUNCATED)
    const oversizedSingle = await manager.spawnAgent({
      taskKey: 'w31-g11-oversized',
      role: 'author',
      prompt: `[QUOTA_LIMIT_TEST] ${'Q'.repeat(17000)} CRITICAL_TAIL_777`,
      cwd: shareDir,
      mode: 'ro',
    });
    assert.equal(oversizedSingle.ok, true);
    await manager.waitAgents({ agentIds: [oversizedSingle.agentId], timeoutMs: 3000 });
    const cpOversized = manager.taskStore.getCheckpointByThreadId(oversizedSingle.threadId);
    assert.equal(cpOversized.interruptedPromptTruncated, true, 'W3.1-G11: >16K single prompt must record interruptedPromptTruncated=true');
    const docOversized = await manager.doctor();
    const metaOversized = docOversized.recoverableCheckpoints.find((c) => c.taskKey === 'w31-g11-oversized');
    assert.ok(metaOversized);
    assert.equal(metaOversized.interruptedPromptTruncated, true);
    assert.equal(metaOversized.promptlessRecoverable, false);

    // Clear quota and attempt promptless recovery -> MUST fail closed with CHECKPOINT_PROMPT_TRUNCATED
    const stQuotaClearW31 = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    stQuotaClearW31.quotaCleared = true;
    fs.writeFileSync(stateFile, JSON.stringify(stQuotaClearW31, null, 2), 'utf8');
    const blockedTruncInMem = await manager.followupAgent({ agentId: oversizedSingle.agentId });
    assert.equal(blockedTruncInMem.ok, false);
    assert.equal(blockedTruncInMem.errorCode, 'CHECKPOINT_PROMPT_TRUNCATED');

    // Cross-restart promptless recovery via taskKey must ALSO fail closed with CHECKPOINT_PROMPT_TRUNCATED
    const managerRestart = new GptAgentManager({ env });
    try {
      const blockedTruncRestart = await managerRestart.followupAgent({ taskKey: 'w31-g11-oversized' });
      assert.equal(blockedTruncRestart.ok, false);
      assert.equal(blockedTruncRestart.errorCode, 'CHECKPOINT_PROMPT_TRUNCATED');
      // Explicit replacement prompt recovers cleanly
      const explicitRecover = await managerRestart.followupAgent({
        taskKey: 'w31-g11-oversized',
        prompt: 'Explicit replacement prompt with CRITICAL_TAIL_777',
      });
      assert.equal(explicitRecover.ok, true);
      await managerRestart.waitAgents({ agentIds: [explicitRecover.agentId], timeoutMs: 3000 });
    } finally {
      await managerRestart.shutdown();
    }

    // W3-G03: explicit reloadAuth: true on spawnAgent/forkAgent/followupAgent while reload is deferred MUST return AUTH_RELOAD_DEFERRED
    const blocker = await manager.spawnAgent({
      role: 'blocker',
      prompt: '[SLOW_WAIT] hold old client active',
      cwd: repoDir,
      mode: 'rw',
    });
    assert.equal(blocker.ok, true);
    writeFakeAuthFile(env.CODEX_HOME, { accountId: 'acct-e-new', authMethod: 'chatgpt', quotaCleared: true }, 12000);

    const explicitSpawnDeferred = await manager.spawnAgent({
      role: 'explicit-reload',
      prompt: 'Must fail closed on deferred reloadAuth=true',
      cwd: shareDir,
      mode: 'ro',
      reloadAuth: true,
    });
    assert.equal(explicitSpawnDeferred.ok, false);
    assert.equal(explicitSpawnDeferred.errorCode, 'AUTH_RELOAD_DEFERRED');
    assert.equal(explicitSpawnDeferred.authReloadDeferred, true);

    const explicitForkDeferred = await manager.forkAgent({
      sourceTaskKey: 'w3-g07-rebind',
      cwd: shareDir,
      prompt: 'Fork with explicit reloadAuth=true',
      reloadAuth: true,
    });
    assert.equal(explicitForkDeferred.ok, false);
    assert.equal(explicitForkDeferred.errorCode, 'AUTH_RELOAD_DEFERRED');

    const explicitFollowDeferred = await manager.followupAgent({
      agentId: newHandle.agentId,
      prompt: 'Followup with explicit reloadAuth=true',
      reloadAuth: true,
    });
    assert.equal(explicitFollowDeferred.ok, false);
    assert.equal(explicitFollowDeferred.errorCode, 'AUTH_RELOAD_DEFERRED');

    await manager.waitAgents({ agentIds: [blocker.agentId], timeoutMs: 3000 });
  } finally {
    await manager.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('all gpt-bridge manifests, lockfile, and marketplace entry share package.json version', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'));
  const expectedVersion = pkg.version;

  const lock = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package-lock.json'), 'utf8'));
  const rootPlugin = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'plugin.json'), 'utf8'));
  const claudePlugin = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
  const codexPlugin = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, '.codex-plugin', 'plugin.json'), 'utf8'));
  const marketplace = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.claude-plugin', 'marketplace.json'), 'utf8'));
  const marketEntry = marketplace.plugins.find((p) => p.name === 'gpt-bridge');

  assert.equal(lock.version, expectedVersion);
  assert.equal(lock.packages[''].version, expectedVersion);
  assert.equal(rootPlugin.version, expectedVersion);
  assert.equal(claudePlugin.version, expectedVersion);
  assert.equal(codexPlugin.version, expectedVersion);
  assert.ok(marketEntry, 'marketplace.json must include gpt-bridge');
  assert.equal(marketEntry.version, expectedVersion);
});

test('all 4 sibling fork/resume/followup paths block silent fallback to retired config.toml default model (gpt-6-astra)', async () => {
  const tmp = makeTempDir('gpt-bridge-no-retired-fallback-');
  const mainRepo = path.join(tmp, 'main');
  const forkSharePrompt = path.join(tmp, 'fork-prompt');
  const forkShareAttach = path.join(tmp, 'fork-attach');
  const forkShareAlias = path.join(tmp, 'fork-alias');
  const forkShareProfile = path.join(tmp, 'fork-profile');
  const rawSharePrompt = path.join(tmp, 'raw-prompt');
  const rawShareAttach = path.join(tmp, 'raw-attach');
  const rollbackRepo = path.join(tmp, 'rollback-repo');
  for (const d of [mainRepo, forkSharePrompt, forkShareAttach, forkShareAlias, forkShareProfile, rawSharePrompt, rawShareAttach, rollbackRepo]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const stateFile = path.join(tmp, 'state.json');
  const fakeBin = writeFakeAppServerFixture(tmp, stateFile);
  const env = makeTestEnv(tmp, fakeBin, { GPT_BRIDGE_MAX_MODEL: 'gpt-6.3-astra' });
  const envRaw = { ...env, GPT_BRIDGE_STATE_DIR: path.join(tmp, 'bridge-state-raw') };

  try {
    let parentThreadId;
    const manager1 = new GptAgentManager({ env });
    try {
      const parent = await manager1.spawnAgent({
        taskKey: 'astra-ultra-base',
        role: 'architect',
        prompt: 'Analyze repo architecture on gpt-6.3-astra',
        cwd: mainRepo,
        model: 'gpt-6.3-astra',
        mode: 'ro',
        reasoningEffort: 'ultra',
      });
      assert.equal(parent.ok, true);
      assert.equal(parent.model, 'gpt-6.3-astra');
      parentThreadId = parent.threadId;
      await manager1.waitAgents({ agentIds: [parent.agentId], timeoutMs: 3000 });
      await manager1.closeAgent({ agentId: parent.agentId });
    } finally {
      await manager1.shutdown();
    }

    // Simulate ~/.codex/config.toml carrying retired default model = "gpt-6-astra"
    const st0 = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    st0.defaultConfigModel = 'gpt-6-astra';
    fs.writeFileSync(stateFile, JSON.stringify(st0, null, 2), 'utf8');

    const startsBeforeReload = st0.processStarts;
    let forkPromptThreadId;
    let forkAttachThreadId;

    const manager2 = new GptAgentManager({ env });
    try {
      // (a) forkAgent from persisted taskKey omitting model (both prompt-bearing and attach-only)
      const forkPrompt = await manager2.forkAgent({
        sourceTaskKey: 'astra-ultra-base',
        taskKey: 'fork-prompt-child',
        cwd: forkSharePrompt,
        mode: 'rw',
        reasoningEffort: 'max',
        prompt: 'Implement forked branch omitting model',
      });
      assert.equal(forkPrompt.ok, true);
      assert.equal(forkPrompt.model, 'gpt-6.3-astra');
      forkPromptThreadId = forkPrompt.threadId;
      await manager2.waitAgents({ agentIds: [forkPrompt.agentId], timeoutMs: 3000 });

      const forkAttach = await manager2.forkAgent({
        sourceTaskKey: 'astra-ultra-base',
        taskKey: 'fork-attach-child',
        cwd: forkShareAttach,
        mode: 'rw',
        reasoningEffort: 'max',
      });
      assert.equal(forkAttach.ok, true);
      assert.equal(forkAttach.model, 'gpt-6.3-astra');
      forkAttachThreadId = forkAttach.threadId;
      const followAttached = await manager2.followupAgent({
        agentId: forkAttach.agentId,
        prompt: 'Run first turn on attach-only fork',
      });
      assert.equal(followAttached.ok, true);
      assert.equal(followAttached.model, 'gpt-6.3-astra');
      await manager2.waitAgents({ agentIds: [followAttached.agentId], timeoutMs: 3000 });
      await manager2.closeAgent({ agentId: forkAttach.agentId });

      // Explicit profile override on forkAgent preserves parent ultra effort when reasoningEffort is omitted, and resolves balanced profile cleanly when switching effort
      const forkProfile = await manager2.forkAgent({
        sourceTaskKey: 'astra-ultra-base',
        cwd: forkShareProfile,
        profile: 'max',
        mode: 'rw',
        prompt: 'Explicit profile max override on fork',
      });
      assert.equal(forkProfile.ok, true);
      assert.equal(forkProfile.model, 'gpt-6.3-astra');
      assert.equal(forkProfile.reasoningEffort, 'ultra');
      await manager2.waitAgents({ agentIds: [forkProfile.agentId], timeoutMs: 3000 });
      await manager2.closeAgent({ agentId: forkProfile.agentId });

      const forkBalanced = await manager2.forkAgent({
        sourceTaskKey: 'astra-ultra-base',
        cwd: forkShareProfile,
        profile: 'balanced',
        mode: 'rw',
        reasoningEffort: 'high',
        prompt: 'Explicit profile balanced override on fork',
      });
      assert.equal(forkBalanced.ok, true);
      assert.equal(forkBalanced.model, 'gpt-6.2-sol');
      assert.equal(forkBalanced.reasoningEffort, 'high');
      await manager2.waitAgents({ agentIds: [forkBalanced.agentId], timeoutMs: 3000 });
      await manager2.closeAgent({ agentId: forkBalanced.agentId });

      // (d) In-memory followupAgent across app-server reload (needsResume === true, modelChanged === false)
      const stBeforeReload = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      const genBeforeReload = stBeforeReload.processStarts;
      writeFakeAuthFile(env.CODEX_HOME, { accountId: 'default-acct', authMethod: 'chatgpt', generation: 2 }, 5000);
      const reloaded = await manager2.doctor({ reloadAuth: true });
      assert.equal(reloaded.ok, true);
      assert.equal(reloaded.auth.authReloaded, true);
      const followAfterReload = await manager2.followupAgent({
        agentId: forkPrompt.agentId,
        prompt: 'Followup in memory after app-server reload omitting model',
      });
      assert.equal(followAfterReload.ok, true);
      assert.equal(followAfterReload.model, 'gpt-6.3-astra');
      await manager2.waitAgents({ agentIds: [followAfterReload.agentId], timeoutMs: 3000 });
      await manager2.closeAgent({ agentId: forkPrompt.agentId });

      const stAfterReload = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      assert.ok(stAfterReload.processStarts > genBeforeReload && stAfterReload.processStarts > startsBeforeReload, 'doctor reloadAuth must restart app-server process');

      // (c1) Cross-restart taskKey resume via spawnAgent({ taskKey }) omitting model
      const resumeBySpawn = await manager2.spawnAgent({
        taskKey: 'astra-ultra-base',
        prompt: 'Resume base by taskKey omitting model',
      });
      assert.equal(resumeBySpawn.ok, true);
      assert.equal(resumeBySpawn.resumed, true);
      assert.equal(resumeBySpawn.model, 'gpt-6.3-astra');
      await manager2.waitAgents({ agentIds: [resumeBySpawn.agentId], timeoutMs: 3000 });
      await manager2.closeAgent({ agentId: resumeBySpawn.agentId });
    } finally {
      await manager2.shutdown();
    }

    // (c2) Separate fresh manager3: cross-restart followupAgent({ taskKey }) omitting model + P1 rollback verification
    const manager3 = new GptAgentManager({ env });
    try {
      const followByTaskRestart = await manager3.followupAgent({
        taskKey: 'astra-ultra-base',
        prompt: 'Cross-restart followup base by taskKey omitting model',
      });
      assert.equal(followByTaskRestart.ok, true);
      assert.equal(followByTaskRestart.resumed, true);
      assert.equal(followByTaskRestart.model, 'gpt-6.3-astra');
      await manager3.waitAgents({ agentIds: [followByTaskRestart.agentId], timeoutMs: 3000 });
      await manager3.closeAgent({ agentId: followByTaskRestart.agentId });

      // Resumed-turn failure rollback verification (P1): explicit override on resumed existingAgent must roll back cleanly on startTurn failure
      const baseAgent = await manager3.spawnAgent({
        role: 'rollback-check',
        prompt: 'Initial stable turn',
        cwd: rollbackRepo,
        mode: 'rw',
        model: 'gpt-6.2-sol',
        reasoningEffort: 'low',
      });
      assert.equal(baseAgent.ok, true);
      await manager3.waitAgents({ agentIds: [baseAgent.agentId], timeoutMs: 3000 });

      const failOverride = await manager3.spawnAgent({
        threadId: baseAgent.threadId,
        mode: 'rw',
        model: 'gpt-6.3-astra',
        reasoningEffort: 'ultra',
        prompt: '[TRANSIENT_TIMEOUT_TEST] trigger startTurn error after resumeThread',
      });
      assert.equal(failOverride.ok, false);
      const agentObj = manager3.agents.get(baseAgent.agentId);
      assert.equal(agentObj.model, 'gpt-6.2-sol', 'failed resumed startTurn must restore pre-call agent.model');
      assert.equal(agentObj.reasoningEffort, 'low', 'failed resumed startTurn must restore pre-call agent.reasoningEffort');
      assert.equal(agentObj.appliedTurnModel, 'gpt-6.3-astra', 'appliedTurnModel must reflect post-resumeThread remote server model');

      // Resumed >16K prompt failure must preserve interruptedPromptTruncated so promptless followup fails closed
      const truncFail = await manager3.spawnAgent({
        threadId: baseAgent.threadId,
        prompt: `[QUOTA_RPC_ERROR_TEST] ${'Z'.repeat(16200)}`,
      });
      assert.equal(truncFail.ok, false);
      assert.equal(truncFail.errorCode, 'QUOTA_EXHAUSTED');
      assert.equal(agentObj.interruptedPromptTruncated, true);
      const blockedPromptless = await manager3.followupAgent({ agentId: baseAgent.agentId });
      assert.equal(blockedPromptless.ok, false);
      assert.equal(blockedPromptless.errorCode, 'CHECKPOINT_PROMPT_TRUNCATED');

      await manager3.closeAgent({ agentId: baseAgent.agentId });
    } finally {
      await manager3.shutdown();
    }

    // (b) Raw unknown sourceThreadId / threadId alias fork + raw threadId resume (both prompt-bearing and attach-only) with no TaskStore metadata
    const managerRaw = new GptAgentManager({ env: envRaw });
    try {
      const rawFork = await managerRaw.forkAgent({
        sourceThreadId: parentThreadId,
        cwd: rawSharePrompt,
        mode: 'rw',
        reasoningEffort: 'high',
        prompt: 'Raw sourceThreadId fork without TaskStore metadata',
      });
      assert.equal(rawFork.ok, true, `rawFork failed: ${JSON.stringify(rawFork)}`);
      assert.notEqual(rawFork.model, 'gpt-6-astra');
      await managerRaw.waitAgents({ agentIds: [rawFork.agentId], timeoutMs: 3000 });
      await managerRaw.closeAgent({ agentId: rawFork.agentId });

      const rawForkAlias = await managerRaw.forkAgent({
        threadId: parentThreadId,
        cwd: forkShareAlias,
        mode: 'rw',
        model: 'gpt-6.3-astra',
        reasoningEffort: 'ultra',
        prompt: 'Raw threadId alias fork with explicit model override',
      });
      assert.equal(rawForkAlias.ok, true);
      assert.equal(rawForkAlias.model, 'gpt-6.3-astra');
      await managerRaw.waitAgents({ agentIds: [rawForkAlias.agentId], timeoutMs: 3000 });
      await managerRaw.closeAgent({ agentId: rawForkAlias.agentId });

      const rawAttach = await managerRaw.forkAgent({
        sourceThreadId: parentThreadId,
        cwd: rawShareAttach,
        mode: 'rw',
      });
      assert.equal(rawAttach.ok, true, `rawAttach failed: ${JSON.stringify(rawAttach)}`);
      assert.notEqual(rawAttach.model, 'gpt-6-astra');
      assert.equal(managerRaw.agents.get(rawAttach.agentId).appliedTurnModel, 'gpt-6-astra');
      const rawAttachTurn = await managerRaw.followupAgent({
        agentId: rawAttach.agentId,
        prompt: 'Turn after promptless raw fork',
      });
      assert.equal(rawAttachTurn.ok, true);
      assert.notEqual(rawAttachTurn.model, 'gpt-6-astra');
      assert.notEqual(managerRaw.agents.get(rawAttachTurn.agentId).appliedTurnModel, 'gpt-6-astra');
      await managerRaw.waitAgents({ agentIds: [rawAttachTurn.agentId], timeoutMs: 3000 });
      await managerRaw.closeAgent({ agentId: rawAttachTurn.agentId });

      const rawResumePrompt = await managerRaw.spawnAgent({
        threadId: parentThreadId,
        reasoningEffort: 'high',
        prompt: 'Raw unknown threadId resume prompt',
      });
      assert.equal(rawResumePrompt.ok, true, `rawResumePrompt failed: ${JSON.stringify(rawResumePrompt)}`);
      assert.notEqual(rawResumePrompt.model, 'gpt-6-astra');
      await managerRaw.waitAgents({ agentIds: [rawResumePrompt.agentId], timeoutMs: 3000 });
      await managerRaw.closeAgent({ agentId: rawResumePrompt.agentId });
    } finally {
      await managerRaw.shutdown();
    }

    // Separate cold managerRaw2 so parentThreadId is not in threadToAgent (truly unknown attach-only resume)
    const managerRaw2 = new GptAgentManager({ env: { ...env, GPT_BRIDGE_STATE_DIR: path.join(tmp, 'bridge-state-raw-2') } });
    try {
      const rawResumeAttach = await managerRaw2.spawnAgent({
        threadId: parentThreadId,
      });
      assert.equal(rawResumeAttach.ok, true, `rawResumeAttach failed: ${JSON.stringify(rawResumeAttach)}`);
      assert.notEqual(rawResumeAttach.model, 'gpt-6-astra');
      assert.equal(managerRaw2.agents.get(rawResumeAttach.agentId).appliedTurnModel, 'gpt-6-astra');
      const rawResumeFollow = await managerRaw2.followupAgent({
        agentId: rawResumeAttach.agentId,
        prompt: 'Turn after promptless raw threadId resume',
      });
      assert.equal(rawResumeFollow.ok, true);
      assert.notEqual(rawResumeFollow.model, 'gpt-6-astra');
      assert.notEqual(managerRaw2.agents.get(rawResumeFollow.agentId).appliedTurnModel, 'gpt-6-astra');
      await managerRaw2.waitAgents({ agentIds: [rawResumeFollow.agentId], timeoutMs: 3000 });
      await managerRaw2.closeAgent({ agentId: rawResumeAttach.agentId });
    } finally {
      await managerRaw2.shutdown();
    }

    // P1 + P2 #1 regressions: stale completed rw checkpoint must not escalate current ro agent/task on normal resume or rollover; malformed implicit effort recovers while explicit fails closed
    const envStale = {
      ...env,
      CODEX_HOME: path.join(tmp, 'codex-home-stale'),
      GPT_BRIDGE_STATE_DIR: path.join(tmp, 'bridge-state-stale'),
    };
    fs.mkdirSync(envStale.CODEX_HOME, { recursive: true });
    writeFakeAuthFile(envStale.CODEX_HOME, { accountId: 'acct-1', authMethod: 'chatgpt', quotaCleared: false }, 1000);
    const managerStale = new GptAgentManager({ env: envStale });
    let managerStale2 = null;
    try {
      const staleNorm = await managerStale.spawnAgent({
        taskKey: 'stale-rw-normal',
        role: 'stale-norm',
        mode: 'rw',
        cwd: rollbackRepo,
        prompt: 'Complete initial rw turn',
      });
      assert.equal(staleNorm.ok, true);
      await managerStale.waitAgents({ agentIds: [staleNorm.agentId], timeoutMs: 3000 });
      assert.equal(managerStale.taskStore.getCheckpoint(staleNorm.threadId)?.mode, 'rw');

      const normDown = await managerStale.spawnAgent({
        taskKey: 'stale-rw-normal',
        mode: 'ro',
        resumeCheckpoint: false,
      });
      assert.equal(normDown.ok, true);
      assert.equal(normDown.mode, 'ro');
      assert.equal(managerStale.taskStore.getCheckpoint(staleNorm.threadId)?.mode, 'rw');

      const normResume = await managerStale.spawnAgent({
        taskKey: 'stale-rw-normal',
        prompt: 'Resume omitting mode must stay ro',
      });
      assert.equal(normResume.ok, true);
      assert.equal(normResume.mode, 'ro', 'stale completed rw checkpoint must not escalate ro task/agent on normal resume');
      await managerStale.waitAgents({ agentIds: [normResume.agentId], timeoutMs: 3000 });
      await managerStale.closeAgent({ agentId: normResume.agentId });

      // 3-way guard: recoverable rw checkpoint + current ro agent/task + remote full resume response must stay ro
      const recovFull = await managerStale.spawnAgent({
        taskKey: 'recov-rw-remote-full',
        role: 'recov-guard',
        mode: 'rw',
        cwd: rollbackRepo,
        prompt: '[QUOTA_RPC_ERROR_TEST] seed recoverable rw checkpoint',
      });
      assert.equal(recovFull.ok, false);
      assert.equal(recovFull.errorCode, 'QUOTA_EXHAUSTED');

      const recovDown = await managerStale.spawnAgent({
        taskKey: 'recov-rw-remote-full',
        mode: 'ro',
        resumeCheckpoint: false,
      });
      assert.equal(recovDown.ok, true);
      assert.equal(recovDown.mode, 'ro');
      assert.equal(managerStale.taskStore.getCheckpoint(recovFull.threadId)?.mode, 'rw');

      const stFull = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      const prevIgnoreResumeSandbox = stFull.ignoreResumeSandbox;
      const prevQuotaCleared = stFull.quotaCleared;
      const targetRecovThread = stFull.threads.find((t) => t.threadId === recovFull.threadId);
      assert.ok(targetRecovThread, 'missing recov-rw-remote-full thread entry in fake server state');
      targetRecovThread.sandbox = 'danger-full-access';
      stFull.ignoreResumeSandbox = true;
      stFull.quotaCleared = true;
      fs.writeFileSync(stateFile, JSON.stringify(stFull, null, 2), 'utf8');
      try {
        const recovResume = await managerStale.spawnAgent({
          taskKey: 'recov-rw-remote-full',
          prompt: 'Must stay ro despite recoverable rw checkpoint and remote full response',
        });
        assert.equal(recovResume.ok, true, `recovResume failed: ${JSON.stringify(recovResume)}`);
        assert.equal(recovResume.mode, 'ro', 'recoverable rw checkpoint + remote full must not escalate authoritative ro mode');
        await managerStale.waitAgents({ agentIds: [recovResume.agentId], timeoutMs: 3000 });
        await managerStale.closeAgent({ agentId: recovResume.agentId });
      } finally {
        const stRestore = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        if (prevIgnoreResumeSandbox === undefined) delete stRestore.ignoreResumeSandbox;
        else stRestore.ignoreResumeSandbox = prevIgnoreResumeSandbox;
        if (prevQuotaCleared === undefined) delete stRestore.quotaCleared;
        else stRestore.quotaCleared = prevQuotaCleared;
        fs.writeFileSync(stateFile, JSON.stringify(stRestore, null, 2), 'utf8');
      }

      const staleRoll = await managerStale.spawnAgent({
        taskKey: 'stale-rw-roll',
        role: 'stale-roll',
        mode: 'rw',
        cwd: forkShareProfile,
        prompt: 'Complete initial rw turn before rollover',
      });
      assert.equal(staleRoll.ok, true);
      await managerStale.waitAgents({ agentIds: [staleRoll.agentId], timeoutMs: 3000 });
      assert.equal(managerStale.taskStore.getCheckpoint(staleRoll.threadId)?.mode, 'rw');

      const rollDown = await managerStale.spawnAgent({
        taskKey: 'stale-rw-roll',
        mode: 'ro',
        resumeCheckpoint: false,
      });
      assert.equal(rollDown.ok, true);
      assert.equal(rollDown.mode, 'ro');
      assert.equal(managerStale.taskStore.getCheckpoint(staleRoll.threadId)?.mode, 'rw');
      await managerStale.closeAgent({ agentId: rollDown.agentId });

      writeFakeAuthFile(envStale.CODEX_HOME, { accountId: 'acct-2', authMethod: 'chatgpt', quotaCleared: true }, 5000);
      const rollResume = await managerStale.spawnAgent({
        taskKey: 'stale-rw-roll',
        reloadAuth: true,
        prompt: 'Rollover omitting mode must stay ro',
      });
      assert.equal(rollResume.ok, true);
      assert.equal(rollResume.rolledOver, true);
      assert.equal(rollResume.mode, 'ro', 'stale completed rw checkpoint must not escalate ro task on rollover');
      await managerStale.waitAgents({ agentIds: [rollResume.agentId], timeoutMs: 3000 });
      await managerStale.closeAgent({ agentId: rollResume.agentId });

      const curRollTask = managerStale.taskStore.get('stale-rw-roll');
      managerStale.taskStore.upsert({ ...curRollTask, reasoningEffort: 'bad effort!' });
      managerStale2 = new GptAgentManager({ env: envStale });
      const implicitBadEffort = await managerStale2.spawnAgent({
        taskKey: 'stale-rw-roll',
        prompt: 'Implicit malformed effort recovers cleanly',
      });
      assert.equal(implicitBadEffort.ok, true, `expected implicit malformed effort recovery, got: ${JSON.stringify(implicitBadEffort)}`);
      await managerStale2.waitAgents({ agentIds: [implicitBadEffort.agentId], timeoutMs: 3000 });
      await managerStale2.closeAgent({ agentId: implicitBadEffort.agentId });

      const explicitBadEffort = await managerStale2.spawnAgent({
        taskKey: 'stale-rw-roll',
        reasoningEffort: 'bad effort!',
        prompt: 'Explicit malformed effort fails closed',
      });
      assert.equal(explicitBadEffort.ok, false);
      assert.equal(explicitBadEffort.errorCode, 'INVALID_REASONING_EFFORT');
    } finally {
      if (managerStale2) {
        await managerStale2.shutdown();
      }
      await managerStale.shutdown();
    }

    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    // Every turn in the entire test must run on a non-retired effectiveModel and non-retired wire model when overridden
    const retiredTurns = state.turns.filter((t) => t.effectiveModel === 'gpt-6-astra' || t.model === 'gpt-6-astra');
    assert.equal(retiredTurns.length, 0, `found turns running on retired gpt-6-astra: ${JSON.stringify(retiredTurns)}`);

    // Correlate specific fork/resume/turn records by threadId and promptText (no weak global index assumptions)
    const forkPromptRec = state.forked.find((f) => f.threadId === forkPromptThreadId);
    const forkAttachRec = state.forked.find((f) => f.threadId === forkAttachThreadId);
    assert.equal(forkPromptRec?.passedModel, 'gpt-6.3-astra');
    assert.equal(forkAttachRec?.passedModel, 'gpt-6.3-astra');

    const reloadResumeRec = state.resumed.find((r) => r.threadId === forkPromptThreadId);
    assert.equal(reloadResumeRec?.passedModel, 'gpt-6.3-astra');
    const reloadTurnRec = state.turns.find((t) => t.threadId === forkPromptThreadId && t.promptText.includes('after app-server reload'));
    assert.equal(reloadTurnRec?.model, 'gpt-6.3-astra', 'restart followup turn must explicitly send wire model');

    const baseResumes = state.resumed.filter((r) => r.threadId === parentThreadId);
    assert.equal(baseResumes[0]?.passedModel, 'gpt-6.3-astra');
    assert.equal(baseResumes[1]?.passedModel, 'gpt-6.3-astra');
    const restartFollowTurn = state.turns.find((t) => t.threadId === parentThreadId && t.promptText.includes('Cross-restart followup base'));
    assert.equal(restartFollowTurn?.model, 'gpt-6.3-astra');

    // Explicit threadId alias fork pinned model directly on thread/fork wire call and ran on gpt-6.3-astra
    const aliasTurnRec = state.turns.find((t) => t.promptText.includes('Raw threadId alias fork'));
    assert.ok(aliasTurnRec, 'missing turn record for "Raw threadId alias fork"');
    assert.equal(aliasTurnRec.effectiveModel, 'gpt-6.3-astra');
    const aliasForkRec = state.forked.find((f) => f.threadId === aliasTurnRec.threadId);
    assert.equal(aliasForkRec?.passedModel, 'gpt-6.3-astra');

    // Every omitted-model raw turn (without TaskStore metadata) must have explicitly overridden the retired server model on turn/start
    for (const marker of [
      'Raw sourceThreadId fork without TaskStore metadata',
      'Turn after promptless raw fork',
      'Raw unknown threadId resume prompt',
      'Turn after promptless raw threadId resume',
    ]) {
      const turnRec = state.turns.find((t) => t.promptText.includes(marker));
      assert.ok(turnRec, `missing turn record for "${marker}"`);
      assert.ok(turnRec.model && turnRec.model !== 'gpt-6-astra', `expected explicit non-retired turn.model for "${marker}", got: ${turnRec.model}`);
      assert.notEqual(turnRec.effectiveModel, 'gpt-6-astra');
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
