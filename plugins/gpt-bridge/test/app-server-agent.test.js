import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { GptAgentManager } from '../src/agent-manager.js';
import { unwrapCodexLauncher } from '../src/codex-binary.js';

const PACKAGE_ROOT = path.resolve(import.meta.dirname, '..');
const REPO_ROOT = path.resolve(PACKAGE_ROOT, '..', '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeTestEnv(tmp, fakeBin) {
  return {
    ...process.env,
    CODEX_PATH: fakeBin,
    GPT_BRIDGE_STATE_DIR: path.join(tmp, 'bridge-state'),
  };
}

function writeFakeAppServerFixture(dir, stateFile) {
  fs.writeFileSync(
    stateFile,
    JSON.stringify({ modelCalls: 0, threads: [], resumed: [], forked: [], turns: [], steered: [], interrupted: [], approvals: [], userAnswers: [] }, null, 2),
    'utf8',
  );
  const scriptPath = path.join(dir, 'fake-codex-app-server.mjs');
  const scriptSource = `
import fs from 'node:fs';

const statePath = ${JSON.stringify(stateFile)};
function loadState() {
  try {
    return JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch {
    return { modelCalls: 0, threads: [], resumed: [], forked: [], turns: [], steered: [], interrupted: [], approvals: [], userAnswers: [] };
  }
}
function saveState(st) {
  fs.writeFileSync(statePath, JSON.stringify(st, null, 2), 'utf8');
}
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
      send({
        id: msg.id,
        result: {
          userAgent: 'fake-codex/0.173.0 (test)',
          codexHome: '/fake/codex',
          platformFamily: process.platform,
          platformOs: process.platform,
        },
      });
      break;
    }
    case 'getAuthStatus': {
      send({
        id: msg.id,
        result: {
          authMethod: 'chatgpt',
          authToken: null,
          requiresOpenaiAuth: true,
        },
      });
      break;
    }
    case 'model/list': {
      send({
        id: msg.id,
        result: {
          data: [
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
          ],
          nextCursor: null,
        },
      });
      break;
    }
    case 'thread/start': {
      const st = loadState();
      const threadId = 'thr_' + (st.threads.length + seq++);
      st.threads.push({
        threadId,
        cwd: msg.params.cwd,
        model: msg.params.model,
        sandbox: msg.params.sandbox,
        approvalPolicy: msg.params.approvalPolicy,
        ephemeral: Boolean(msg.params.ephemeral),
        reasoningEffort: 'medium',
      });
      saveState(st);
      send({
        id: msg.id,
        result: {
          thread: { id: threadId, ephemeral: Boolean(msg.params.ephemeral) },
          model: msg.params.model,
          modelProvider: 'openai',
          reasoningEffort: 'medium',
          cwd: msg.params.cwd,
          approvalPolicy: msg.params.approvalPolicy,
          sandbox: { type: msg.params.sandbox },
        },
      });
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
      const passedCwd = msg.params.cwd ?? null;
      const passedModel = msg.params.model ?? null;
      const passedSandbox = msg.params.sandbox ?? null;
      if (msg.params.cwd) entry.cwd = msg.params.cwd;
      if (msg.params.model) entry.model = msg.params.model;
      if (msg.params.sandbox) entry.sandbox = msg.params.sandbox;
      st.resumed.push({
        threadId: entry.threadId,
        cwd: entry.cwd,
        model: entry.model,
        sandbox: entry.sandbox,
        passedCwd,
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
      const forkedId = 'thr_fork_' + (st.forked.length + seq++);
      const forkedEntry = {
        threadId: forkedId,
        parentThreadId: source.threadId,
        cwd: msg.params.cwd || source.cwd,
        model: msg.params.model || source.model,
        sandbox: msg.params.sandbox || source.sandbox,
        approvalPolicy: msg.params.approvalPolicy || source.approvalPolicy,
        ephemeral: Boolean(msg.params.ephemeral),
        reasoningEffort: source.reasoningEffort || 'medium',
      };
      st.threads.push(forkedEntry);
      st.forked.push({
        sourceThreadId: source.threadId,
        threadId: forkedId,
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
          thread: { id: forkedId, cwd: forkedEntry.cwd, model: forkedEntry.model, ephemeral: forkedEntry.ephemeral },
          cwd: forkedEntry.cwd,
          model: forkedEntry.model,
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
      const turnId = 'turn_' + (st.turns.length + seq++);
      const promptText = (msg.params.input || []).map((i) => i.text || i.path || '').join('\\n');
      st.turns.push({
        threadId,
        turnId,
        effort: msg.params.effort,
        sandboxPolicy: msg.params.sandboxPolicy || null,
        model: msg.params.model || null,
        promptText,
      });
      saveState(st);
      threadPromptMap.set(turnId, promptText);

      send({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress', items: [], error: null } } });
      send({ method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress', items: [], error: null } } });

      if (promptText.includes('[SLOW_WAIT]')) {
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

    const spawnTool = tools.find((t) => t.name === 'gpt_spawn_agent');
    const followupTool = tools.find((t) => t.name === 'gpt_followup');
    const forkTool = tools.find((t) => t.name === 'gpt_fork_agent');
    assert.equal(spawnTool.inputSchema.properties.reasoningEffort.enum, undefined);
    assert.equal(spawnTool.inputSchema.properties.ephemeral.default, false);
    assert.equal(spawnTool.inputSchema.properties.mode.default, 'rw');
    assert.ok(spawnTool.inputSchema.properties.taskKey);
    assert.equal(followupTool.inputSchema.properties.effort.enum, undefined);
    assert.ok(followupTool.inputSchema.properties.threadId);
    assert.ok(followupTool.inputSchema.properties.taskKey);
    assert.ok(forkTool.inputSchema.properties.sourceTaskKey);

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
    // Prefix-preserving resume omitted sandbox and model when caller did not override them
    assert.equal(state.resumed[0].passedSandbox, null);
    assert.equal(state.resumed[0].passedModel, null);
    assert.equal(state.resumed[1].passedSandbox, null);
    assert.equal(state.resumed[1].passedModel, null);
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
    assert.equal(state.forked[0].passedModel, null, 'omitting model on fork preserves parent cache prefix');
    assert.equal(state.forked[0].lastTurnId, parentTurnId);
    assert.equal(state.forked[1].passedModel, null);
  } finally {
    await manager2.shutdown();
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
