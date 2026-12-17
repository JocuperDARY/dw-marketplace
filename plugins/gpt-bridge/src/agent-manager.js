import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { AppServerClient } from './app-server-client.js';
import { resolveAppServerInvocation } from './codex-binary.js';
import {
  TURN_SANDBOX_POLICY_BY_MODE,
  filterModels,
  getProfiles,
  sandboxPolicyToMode,
  selectModelAndEffort,
  validateThreadId,
  validateTurnId,
} from './model-policy.js';
import { pathsOverlap, resolveProjectFilePath, resolveScopedPath, validateWorkspaceCwd } from './path-policy.js';
import { TaskStore, validateTaskKey } from './task-store.js';

const ACTIVE_AGENT_STATES = new Set(['running', 'waiting_input']);
const TERMINAL_TURN_STATES = new Set(['completed', 'interrupted', 'failed', 'waiting_input', 'closed']);
const DEFAULT_MAX_FILE_BYTES = 128 * 1024;
const DEFAULT_MAX_EVENTS = 500;
const DEFAULT_MAX_RETAINED_CLOSED = 20;

function nowIso() {
  return new Date().toISOString();
}

function buildContextUserInput({ prompt, cwd, files = [], images = [], maxFileBytes = DEFAULT_MAX_FILE_BYTES }) {
  const sections = [];
  if (Array.isArray(files) && files.length > 0) {
    const blocks = [];
    for (const rawFile of files) {
      const { normalized, fullPath } = resolveProjectFilePath(cwd, rawFile);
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
      const { fullPath } = resolveScopedPath(cwd, rawImg, { allowCreate: false, label: 'image' });
      inputs.push({ type: 'localImage', path: fullPath });
    }
  }

  return inputs;
}

function sliceUtf16Safe(text, offset = 0, limit = 16000) {
  const safeOffset = Math.max(0, Math.min(text.length, Math.trunc(offset)));
  const safeLimit = Math.max(1, Math.min(64000, Math.trunc(limit)));
  let end = Math.min(text.length, safeOffset + safeLimit);

  // Avoid splitting a UTF-16 surrogate pair at start or end of slice.
  let start = safeOffset;
  if (start > 0 && start < text.length) {
    const code = text.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) {
      start += 1;
    }
  }
  if (end < text.length && end > start) {
    const prevCode = text.charCodeAt(end - 1);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
      end -= 1;
    }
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

/**
 * Manages persistent GPT subagents over a shared `AppServerClient`.
 */
export class GptAgentManager extends EventEmitter {
  /**
   * @param {{
   *   env?: NodeJS.ProcessEnv,
   *   clientFactory?: () => AppServerClient,
   *   maxEventsPerAgent?: number,
   *   maxRetainedClosed?: number,
   * }} [options]
   */
  constructor(options = {}) {
    super();
    this.env = options.env || process.env;
    this.clientFactory = options.clientFactory || (() => new AppServerClient({ env: this.env }));
    this.maxEventsPerAgent = options.maxEventsPerAgent || DEFAULT_MAX_EVENTS;
    this.maxRetainedClosed = options.maxRetainedClosed || DEFAULT_MAX_RETAINED_CLOSED;

    this.client = null;
    this.agents = new Map();
    this.threadToAgent = new Map();
    this.requestIdIndex = new Map();
    this.taskStore = options.taskStore || new TaskStore({ env: this.env });
    this.globalSeq = 0;
    this.cachedModels = null;
  }

  _persistTaskBinding(agent) {
    if (!agent?.taskKey || agent.ephemeral) return;
    this.taskStore.upsert({
      taskKey: agent.taskKey,
      threadId: agent.threadId,
      parentThreadId: agent.parentThreadId || null,
      forkedFromTaskKey: agent.forkedFromTaskKey || null,
      role: agent.role,
      cwd: agent.cwd,
      model: agent.model,
      mode: agent.mode,
      reasoningEffort: agent.reasoningEffort,
    });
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

  _ensureClient() {
    if (this.client) return this.client;
    const client = this.clientFactory();
    client.onNotification((msg) => this._handleNotification(msg));
    client.setServerRequestHandler((req) => this._handleServerRequest(req));
    client.onExit((info) => this._handleClientExit(info));
    this.client = client;
    return client;
  }

  _recordEvent(agent, type, summary, data = null) {
    const seq = ++this.globalSeq;
    const entry = {
      seq,
      agentId: agent.agentId,
      turnId: agent.activeTurnId || agent.lastTurnId || null,
      type,
      ts: nowIso(),
      summary,
      ...(data ? { data } : {}),
    };
    agent.events.push(entry);
    if (agent.events.length > this.maxEventsPerAgent) {
      agent.events.shift();
    }
    agent.updatedAt = entry.ts;
    this.emit('agent-event', entry);
    return entry;
  }

  _handleClientExit({ reason }) {
    for (const agent of this.agents.values()) {
      if (ACTIVE_AGENT_STATES.has(agent.state)) {
        agent.state = 'failed';
        agent.lastError = reason;
        agent.pendingUserInput = null;
        this._recordEvent(agent, 'agent_failed', reason);
      }
    }
  }

  _handleNotification(msg) {
    const params = msg.params || {};
    const threadId = params.threadId;
    if (!threadId) return;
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
        if (turnId && !agent.turns.has(turnId)) {
          agent.turns.set(turnId, {
            turnId,
            status: 'inProgress',
            text: '',
            deltaBuffer: '',
            plan: '',
            commands: [],
            fileChanges: [],
            error: null,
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
          agent.lastMessagePreview = item.text.slice(-500);
          this._recordEvent(agent, 'agent_message', item.text.slice(0, 240));
        } else if (item.type === 'plan' && typeof item.text === 'string') {
          if (turn) turn.plan = item.text;
          this._recordEvent(agent, 'plan_updated', item.text.slice(0, 240));
        } else if (item.type === 'commandExecution') {
          const cmdRecord = {
            command: item.command,
            cwd: item.cwd,
            status: item.status,
            exitCode: item.exitCode ?? null,
            durationMs: item.durationMs ?? null,
            outputTail: typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput.slice(-600) : '',
          };
          if (turn) turn.commands.push(cmdRecord);
          this._recordEvent(agent, 'command_executed', `${item.command} (exit=${item.exitCode ?? '?'})`, cmdRecord);
        } else if (item.type === 'fileChange') {
          const changes = Array.isArray(item.changes) ? item.changes.map((c) => ({
            path: c.path,
            kind: c.kind,
          })) : [];
          if (turn) turn.fileChanges.push(...changes);
          this._recordEvent(agent, 'file_changed', `${changes.length} file change(s) (${item.status})`, { changes, status: item.status });
        }
        break;
      }
      case 'thread/tokenUsage/updated': {
        agent.tokenUsage = params.tokenUsage || agent.tokenUsage;
        break;
      }
      case 'error': {
        const errMessage = params.error?.message || 'Codex turn error';
        if (!params.willRetry) {
          agent.lastError = errMessage;
        }
        this._recordEvent(agent, 'error', errMessage, { willRetry: Boolean(params.willRetry) });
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
            turn.error = turnData.error.message;
          }
        }
        agent.activeTurnId = null;
        agent.pendingUserInput = null;
        if (turnData.status === 'interrupted') {
          agent.state = 'interrupted';
        } else if (turnData.status === 'failed') {
          agent.state = 'failed';
          agent.lastError = turnData.error?.message || agent.lastError || 'Turn failed';
        } else {
          agent.state = 'completed';
        }
        this._recordEvent(agent, 'turn_completed', `Turn ${turnId} ${agent.state}`, {
          status: agent.state,
          durationMs: turnData.durationMs ?? null,
        });
        break;
      }
      default:
        break;
    }
  }

  async _handleServerRequest(req) {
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
      this._recordEvent(agent, 'user_input_requested', `Waiting on ${questions.length} question(s)`, { questions });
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

  _checkWorkspaceBusy(targetCwd, targetMode, excludeAgentId = null) {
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
    return null;
  }

  _pruneClosedAgents() {
    const closed = [...this.agents.values()]
      .filter((a) => a.state === 'closed')
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    while (closed.length > this.maxRetainedClosed) {
      const oldest = closed.shift();
      this.agents.delete(oldest.agentId);
      if (oldest.threadId) {
        this.threadToAgent.delete(oldest.threadId);
      }
    }
  }

  /**
   * Non-inference readiness check (`initialize` + `getAuthStatus` + `model/list`).
   */
  async doctor({ includeHidden = false } = {}) {
    const invocation = resolveAppServerInvocation(this.env);
    const client = this._ensureClient();
    const init = await client.ensureReady();
    const auth = await client.getAuthStatus();
    const rawModels = await client.listModels({ includeHidden: true });
    this.cachedModels = rawModels;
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
        savedTaskCount: this.taskStore.list().length,
      },
      capabilities: {
        dynamicReasoningEfforts: true,
        persistentThreads: true,
        threadResume: true,
        threadFork: true,
        taskKeyStore: true,
      },
      activeAgents: [...this.agents.values()].filter((a) => ACTIVE_AGENT_STATES.has(a.state)).length,
    };
  }

  /**
   * Spawn a persistent GPT subagent bound to a workspace `cwd` (or resume a persisted `threadId` / `taskKey`)
   * and start its turn.
   */
  async spawnAgent(params = {}) {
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
    } = params;

    if (requestId && this.requestIdIndex.has(requestId)) {
      const existingId = this.requestIdIndex.get(requestId);
      const existing = this.agents.get(existingId);
      if (existing) {
        return {
          ok: true,
          deduplicated: true,
          resumed: Boolean(existing.resumed),
          forked: Boolean(existing.forked),
          agentId: existing.agentId,
          threadId: existing.threadId,
          parentThreadId: existing.parentThreadId || null,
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
    }

    if (params.ephemeral !== undefined && typeof params.ephemeral !== 'boolean') {
      return { ok: false, errorCode: 'INVALID_EPHEMERAL', error: 'ephemeral must be a boolean.' };
    }
    if (params.resetTask !== undefined && typeof params.resetTask !== 'boolean') {
      return { ok: false, errorCode: 'INVALID_PARAM', error: 'resetTask must be a boolean.' };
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
      });
    }

    if (validTaskKey && !resetTask) {
      const inMemByTask = this._findInMemoryAgentByTaskKey(validTaskKey);
      const savedTask = this.taskStore.get(validTaskKey);
      const savedThreadId = inMemByTask?.threadId || savedTask?.threadId || null;
      if (savedThreadId) {
        return this._resumeExistingThread({
          rawThreadId: savedThreadId,
          taskKey: validTaskKey,
          savedTask: savedTask || inMemByTask,
          requestId,
          role: params.role || savedTask?.role || inMemByTask?.role || 'gpt-worker',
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
        });
      }
    }

    if (typeof prompt !== 'string' || !prompt.trim()) {
      return { ok: false, errorCode: 'INVALID_PROMPT', error: 'prompt must be a non-empty string.' };
    }

    const cwdCheck = validateWorkspaceCwd(cwd ?? process.cwd());
    if (!cwdCheck.ok) {
      return cwdCheck;
    }

    // Syntax + retired-model check BEFORE touching app-server I/O.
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

    const busyErr = this._checkWorkspaceBusy(cwdCheck.cwd, precheck.mode);
    if (busyErr) {
      return busyErr;
    }

    let input;
    try {
      input = buildContextUserInput({ prompt, cwd: cwdCheck.cwd, files, images });
    } catch (err) {
      return { ok: false, errorCode: 'INVALID_ATTACHMENT', error: err.message };
    }

    const client = this._ensureClient();
    await client.ensureReady();
    if (!this.cachedModels) {
      try {
        this.cachedModels = await client.listModels({ includeHidden: true });
      } catch {
        this.cachedModels = [];
      }
    }

    const resolved = selectModelAndEffort({
      model,
      profile: selectedProfile,
      reasoningEffort,
      mode,
      liveModels: this.cachedModels,
      env: this.env,
    });
    if (!resolved.ok) {
      return resolved;
    }

    const threadRes = await client.startThread({
      cwd: cwdCheck.cwd,
      model: resolved.model,
      sandbox: resolved.sandbox,
      approvalPolicy: 'never',
      developerInstructions: developerInstructions || null,
      ephemeral: Boolean(ephemeral),
    });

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
      sandbox: resolved.sandbox,
      model: resolved.model,
      profile: resolved.profile,
      reasoningEffort: resolved.reasoningEffort,
      ephemeral: Boolean(ephemeral),
      resumed: false,
      forked: false,
      taskKey: validTaskKey || null,
      parentThreadId: null,
      forkedFromTaskKey: null,
      clientGeneration: client.getGeneration(),
      threadId: newThreadId,
      state: 'running',
      activeTurnId: null,
      lastTurnId: null,
      turns: new Map(),
      events: [],
      pendingUserInput: null,
      lastMessagePreview: '',
      lastError: null,
      tokenUsage: null,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };

    this.agents.set(agentId, agent);
    this.threadToAgent.set(newThreadId, agentId);
    if (requestId) {
      this.requestIdIndex.set(requestId, agentId);
    }
    this._persistTaskBinding(agent);
    this._recordEvent(agent, 'agent_spawned', `Spawned ${role} (${resolved.model}, ${resolved.sandbox}, ephemeral=${agent.ephemeral}) in ${cwdCheck.cwd}`);

    return this._startInitialOrResumedTurn({
      agent,
      client,
      input,
      effort: resolved.reasoningEffort,
      outputSchema,
      resumed: false,
      forked: false,
    });
  }

  async _resumeExistingThread({
    rawThreadId,
    taskKey = null,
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

    const hasPrompt = prompt !== undefined && prompt !== null;
    if (hasPrompt && (typeof prompt !== 'string' || !prompt.trim())) {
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

    let cwdCheck = null;
    if (cwd !== undefined && cwd !== null) {
      cwdCheck = validateWorkspaceCwd(cwd);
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

    if (cwdCheck && (hasExplicitMode || savedTask?.mode)) {
      const earlyMode = hasExplicitMode ? precheck.mode : savedTask.mode;
      const busyErr = this._checkWorkspaceBusy(cwdCheck.cwd, earlyMode, existingAgent?.agentId);
      if (busyErr) {
        return busyErr;
      }
    }

    const client = this._ensureClient();
    await client.ensureReady();
    if (!this.cachedModels) {
      try {
        this.cachedModels = await client.listModels({ includeHidden: true });
      } catch {
        this.cachedModels = [];
      }
    }

    let explicitResolved = null;
    if (hasExplicitModelOrProfile) {
      explicitResolved = selectModelAndEffort({
        model,
        profile,
        reasoningEffort,
        mode,
        liveModels: this.cachedModels,
        env: this.env,
      });
      if (!explicitResolved.ok) {
        return explicitResolved;
      }
    }

    let resumeRes;
    try {
      resumeRes = await client.resumeThread({
        threadId: validThreadId,
        cwd: cwdCheck?.cwd || null,
        model: explicitResolved ? explicitResolved.model : null,
        sandbox: hasExplicitMode ? precheck.sandbox : null,
        approvalPolicy: 'never',
        developerInstructions: developerInstructions || null,
        excludeTurns: true,
      });
    } catch (err) {
      const resetHint = taskKey ? ` Pass resetTask=true to start a fresh thread for taskKey "${taskKey}".` : '';
      return {
        ok: false,
        errorCode: 'THREAD_RESUME_FAILED',
        error: `${err.message}${resetHint}`,
        threadId: validThreadId,
        ...(taskKey ? { taskKey } : {}),
      };
    }

    const finalCwdRaw = cwdCheck?.cwd || resumeRes?.cwd || resumeRes?.thread?.cwd || savedTask?.cwd || existingAgent?.cwd || process.cwd();
    const finalCwdCheck = validateWorkspaceCwd(finalCwdRaw);
    if (!finalCwdCheck.ok) {
      return finalCwdCheck;
    }

    const resolvedModeInput = hasExplicitMode
      ? mode
      : (sandboxPolicyToMode(resumeRes?.sandbox) || savedTask?.mode || existingAgent?.mode || 'rw');
    const effectiveModelInput = hasExplicitModelOrProfile
      ? (model ?? undefined)
      : (resumeRes?.model || resumeRes?.thread?.model || savedTask?.model || existingAgent?.model || undefined);
    const effectiveEffortInput = reasoningEffort
      ?? resumeRes?.reasoningEffort
      ?? resumeRes?.thread?.reasoningEffort
      ?? savedTask?.reasoningEffort
      ?? existingAgent?.reasoningEffort
      ?? undefined;
    const resolved = selectModelAndEffort({
      model: effectiveModelInput,
      profile,
      reasoningEffort: effectiveEffortInput,
      mode: resolvedModeInput,
      liveModels: this.cachedModels,
      env: this.env,
    });
    if (!resolved.ok) {
      return resolved;
    }

    const busyErr = this._checkWorkspaceBusy(finalCwdCheck.cwd, resolved.mode, existingAgent?.agentId);
    if (busyErr) {
      return busyErr;
    }

    let input = null;
    if (hasPrompt) {
      try {
        input = buildContextUserInput({ prompt, cwd: finalCwdCheck.cwd, files, images });
      } catch (err) {
        return { ok: false, errorCode: 'INVALID_ATTACHMENT', error: err.message };
      }
    }

    const resolvedThreadId = resumeRes?.thread?.id || validThreadId;
    const effectiveTaskKey = taskKey || existingAgent?.taskKey || null;
    let agent = existingAgent;
    if (agent) {
      agent.requestId = requestId || agent.requestId;
      agent.role = role || agent.role;
      agent.cwd = finalCwdCheck.cwd;
      agent.mode = resolved.mode;
      agent.sandbox = resolved.sandbox;
      agent.model = resolved.model;
      agent.profile = resolved.profile;
      agent.reasoningEffort = resolved.reasoningEffort;
      agent.ephemeral = false;
      agent.resumed = true;
      agent.taskKey = effectiveTaskKey;
      agent.clientGeneration = client.getGeneration();
      agent.threadId = resolvedThreadId;
      agent.activeTurnId = null;
      agent.pendingUserInput = null;
      agent.lastError = null;
      agent.state = hasPrompt ? 'running' : 'completed';
      agent.updatedAt = nowIso();
    } else {
      const agentId = `gpt_${randomUUID().slice(0, 8)}`;
      agent = {
        agentId,
        requestId: requestId || null,
        role,
        cwd: finalCwdCheck.cwd,
        mode: resolved.mode,
        sandbox: resolved.sandbox,
        model: resolved.model,
        profile: resolved.profile,
        reasoningEffort: resolved.reasoningEffort,
        ephemeral: false,
        resumed: true,
        forked: false,
        taskKey: effectiveTaskKey,
        parentThreadId: savedTask?.parentThreadId || null,
        forkedFromTaskKey: savedTask?.forkedFromTaskKey || null,
        clientGeneration: client.getGeneration(),
        threadId: resolvedThreadId,
        state: hasPrompt ? 'running' : 'completed',
        activeTurnId: null,
        lastTurnId: null,
        turns: new Map(),
        events: [],
        pendingUserInput: null,
        lastMessagePreview: '',
        lastError: null,
        tokenUsage: null,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };
      this.agents.set(agentId, agent);
    }

    this.threadToAgent.set(resolvedThreadId, agent.agentId);
    if (requestId) {
      this.requestIdIndex.set(requestId, agent.agentId);
    }
    this._persistTaskBinding(agent);
    this._recordEvent(agent, 'agent_resumed', `Resumed thread ${resolvedThreadId} (${resolved.model}, ${resolved.sandbox}) in ${finalCwdCheck.cwd}`);

    if (!hasPrompt) {
      return {
        ok: true,
        deduplicated: false,
        resumed: true,
        forked: Boolean(agent.forked),
        agentId: agent.agentId,
        threadId: agent.threadId,
        parentThreadId: agent.parentThreadId || null,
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

    return this._startInitialOrResumedTurn({
      agent,
      client,
      input,
      effort: resolved.reasoningEffort,
      outputSchema,
      resumed: true,
      forked: Boolean(agent.forked),
    });
  }

  /**
   * Fork an existing persisted GPT thread via `thread/fork`, inheriting full history and
   * prompt-cache prefix into an independent child branch.
   */
  async forkAgent(params = {}) {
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
    } = params;

    if (requestId && this.requestIdIndex.has(requestId)) {
      const existingId = this.requestIdIndex.get(requestId);
      const existing = this.agents.get(existingId);
      if (existing) {
        return {
          ok: true,
          deduplicated: true,
          resumed: Boolean(existing.resumed),
          forked: Boolean(existing.forked),
          agentId: existing.agentId,
          threadId: existing.threadId,
          parentThreadId: existing.parentThreadId || null,
          sourceTaskKey: existing.forkedFromTaskKey || null,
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
    }

    if (params.ephemeral !== undefined && typeof params.ephemeral !== 'boolean') {
      return { ok: false, errorCode: 'INVALID_EPHEMERAL', error: 'ephemeral must be a boolean.' };
    }
    if (params.resetTask !== undefined && typeof params.resetTask !== 'boolean') {
      return { ok: false, errorCode: 'INVALID_PARAM', error: 'resetTask must be a boolean.' };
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
      resolvedSourceThreadId = sourceAgent?.threadId || savedSourceTask?.threadId || null;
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
    if (cwd !== undefined && cwd !== null) {
      cwdCheck = validateWorkspaceCwd(cwd);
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

    if (cwdCheck && hasExplicitMode) {
      const busyErr = this._checkWorkspaceBusy(cwdCheck.cwd, precheck.mode);
      if (busyErr) {
        return busyErr;
      }
    }

    const client = this._ensureClient();
    await client.ensureReady();
    if (!this.cachedModels) {
      try {
        this.cachedModels = await client.listModels({ includeHidden: true });
      } catch {
        this.cachedModels = [];
      }
    }

    let explicitResolved = null;
    if (hasExplicitModelOrProfile) {
      explicitResolved = selectModelAndEffort({
        model,
        profile: selectedProfile,
        reasoningEffort,
        mode,
        liveModels: this.cachedModels,
        env: this.env,
      });
      if (!explicitResolved.ok) {
        return explicitResolved;
      }
    }

    let forkRes;
    try {
      forkRes = await client.forkThread({
        threadId: resolvedSourceThreadId,
        cwd: cwdCheck?.cwd || null,
        model: explicitResolved ? explicitResolved.model : null,
        sandbox: hasExplicitMode ? precheck.sandbox : null,
        approvalPolicy: 'never',
        developerInstructions: developerInstructions || null,
        ephemeral: Boolean(ephemeral),
        excludeTurns: true,
        lastTurnId: validLastTurnId,
        beforeTurnId: validBeforeTurnId,
      });
    } catch (err) {
      return {
        ok: false,
        errorCode: 'THREAD_FORK_FAILED',
        error: err.message,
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

    const finalCwdRaw = cwdCheck?.cwd || forkRes?.cwd || forkRes?.thread?.cwd || sourceAgent?.cwd || savedSourceTask?.cwd || process.cwd();
    const finalCwdCheck = validateWorkspaceCwd(finalCwdRaw);
    if (!finalCwdCheck.ok) {
      return finalCwdCheck;
    }

    const resolvedModeInput = hasExplicitMode
      ? mode
      : (sandboxPolicyToMode(forkRes?.sandbox) || sourceAgent?.mode || savedSourceTask?.mode || 'rw');
    const effectiveModelInput = hasExplicitModelOrProfile
      ? (model ?? undefined)
      : (forkRes?.model || forkRes?.thread?.model || sourceAgent?.model || savedSourceTask?.model || undefined);
    const effectiveEffortInput = reasoningEffort
      ?? forkRes?.reasoningEffort
      ?? forkRes?.thread?.reasoningEffort
      ?? sourceAgent?.reasoningEffort
      ?? savedSourceTask?.reasoningEffort
      ?? undefined;
    const resolved = selectModelAndEffort({
      model: effectiveModelInput,
      profile: selectedProfile,
      reasoningEffort: effectiveEffortInput,
      mode: resolvedModeInput,
      liveModels: this.cachedModels,
      env: this.env,
    });
    if (!resolved.ok) {
      return resolved;
    }

    const busyErr = this._checkWorkspaceBusy(finalCwdCheck.cwd, resolved.mode);
    if (busyErr) {
      return busyErr;
    }

    let input = null;
    if (hasPrompt) {
      try {
        input = buildContextUserInput({ prompt, cwd: finalCwdCheck.cwd, files, images });
      } catch (err) {
        return { ok: false, errorCode: 'INVALID_ATTACHMENT', error: err.message };
      }
    }

    const agentId = `gpt_${randomUUID().slice(0, 8)}`;
    const agentRole = role || (sourceAgent?.role ? `${sourceAgent.role}-fork` : 'gpt-fork');
    const agent = {
      agentId,
      requestId: requestId || null,
      role: agentRole,
      cwd: finalCwdCheck.cwd,
      mode: resolved.mode,
      sandbox: resolved.sandbox,
      model: resolved.model,
      profile: resolved.profile,
      reasoningEffort: resolved.reasoningEffort,
      ephemeral: Boolean(ephemeral),
      resumed: false,
      forked: true,
      taskKey: validTaskKey || null,
      parentThreadId: resolvedSourceThreadId,
      forkedFromTaskKey: resolvedSourceTaskKey || null,
      clientGeneration: client.getGeneration(),
      threadId: forkedThreadId,
      state: hasPrompt ? 'running' : 'completed',
      activeTurnId: null,
      lastTurnId: null,
      turns: new Map(),
      events: [],
      pendingUserInput: null,
      lastMessagePreview: '',
      lastError: null,
      tokenUsage: null,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };

    this.agents.set(agentId, agent);
    this.threadToAgent.set(forkedThreadId, agentId);
    if (requestId) {
      this.requestIdIndex.set(requestId, agentId);
    }
    this._persistTaskBinding(agent);
    this._recordEvent(agent, 'agent_forked', `Forked ${forkedThreadId} from ${resolvedSourceThreadId} (${resolved.model}, ${resolved.sandbox}) in ${finalCwdCheck.cwd}`);

    if (!hasPrompt) {
      return {
        ok: true,
        deduplicated: false,
        resumed: false,
        forked: true,
        agentId: agent.agentId,
        threadId: agent.threadId,
        parentThreadId: agent.parentThreadId,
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

    return this._startInitialOrResumedTurn({
      agent,
      client,
      input,
      effort: resolved.reasoningEffort,
      outputSchema,
      resumed: false,
      forked: true,
    });
  }

  async _startInitialOrResumedTurn({ agent, client, input, effort, outputSchema, resumed, forked = false }) {
    try {
      const turnRes = await client.startTurn({
        threadId: agent.threadId,
        input,
        effort,
        outputSchema,
      });
      const turnId = turnRes?.turn?.id || null;
      if (turnId && !agent.turns.has(turnId)) {
        agent.activeTurnId = turnId;
        agent.lastTurnId = turnId;
        agent.turns.set(turnId, {
          turnId,
          status: turnRes?.turn?.status || 'inProgress',
          text: '',
          deltaBuffer: '',
          plan: '',
          commands: [],
          fileChanges: [],
          error: null,
          startedAt: nowIso(),
          completedAt: null,
        });
      }
      return {
        ok: true,
        deduplicated: false,
        resumed,
        forked,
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
        cursor: this.globalSeq,
      };
    } catch (err) {
      agent.state = 'failed';
      agent.lastError = err.message;
      this._recordEvent(agent, 'turn_start_failed', err.message);
      return {
        ok: false,
        errorCode: 'TURN_START_FAILED',
        error: err.message,
        agentId: agent.agentId,
        threadId: agent.threadId,
      };
    }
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
    const res = await client.steerTurn({
      threadId: agent.threadId,
      expectedTurnId: agent.activeTurnId,
      input: [{ type: 'text', text: message.trim(), text_elements: [] }],
    });
    this._recordEvent(agent, 'turn_steered', message.trim().slice(0, 200));
    return {
      ok: true,
      agentId,
      threadId: agent.threadId,
      turnId: res?.turnId || agent.activeTurnId,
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
   * or transparently resume a persisted `threadId` / `taskKey` across MCP/app-server restarts.
   */
  async followupAgent({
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
  } = {}) {
    let validTaskKey = null;
    if (taskKey !== undefined && taskKey !== null) {
      const taskCheck = validateTaskKey(taskKey);
      if (!taskCheck.ok) {
        return taskCheck;
      }
      validTaskKey = taskCheck.taskKey;
    }

    let agent = agentId ? this.agents.get(agentId) : null;
    if (!agent && threadId !== undefined && threadId !== null) {
      const threadCheck = validateThreadId(threadId);
      if (!threadCheck.ok) {
        return threadCheck;
      }
      const mappedId = this.threadToAgent.get(threadCheck.threadId);
      if (mappedId) {
        agent = this.agents.get(mappedId) || null;
      }
    }
    if (!agent && validTaskKey) {
      agent = this._findInMemoryAgentByTaskKey(validTaskKey);
    }

    if (!agent) {
      if (threadId !== undefined && threadId !== null) {
        return this.spawnAgent({
          threadId,
          ...(validTaskKey ? { taskKey: validTaskKey } : {}),
          prompt,
          cwd,
          model,
          mode,
          reasoningEffort: effort ?? reasoningEffort,
          files,
          images,
          outputSchema,
        });
      }
      if (validTaskKey) {
        const saved = this.taskStore.get(validTaskKey);
        if (!saved?.threadId) {
          return {
            ok: false,
            errorCode: 'TASK_NOT_FOUND',
            error: `No saved thread found for taskKey "${validTaskKey}". Use gpt_spawn_agent with taskKey to create one.`,
          };
        }
        return this.spawnAgent({
          threadId: saved.threadId,
          taskKey: validTaskKey,
          prompt,
          cwd,
          model,
          mode,
          reasoningEffort: effort ?? reasoningEffort,
          files,
          images,
          outputSchema,
        });
      }
      return { ok: false, errorCode: 'AGENT_NOT_FOUND', error: `Unknown agentId: ${agentId}` };
    }
    if (agent.state === 'closed') {
      if ((threadId || validTaskKey) && !agent.ephemeral) {
        return this.spawnAgent({
          threadId: agent.threadId,
          ...(validTaskKey || agent.taskKey ? { taskKey: validTaskKey || agent.taskKey } : {}),
          prompt,
          cwd: cwd || agent.cwd,
          model: model || agent.model,
          ...(mode !== undefined ? { mode } : {}),
          reasoningEffort: effort ?? reasoningEffort ?? agent.reasoningEffort,
          files,
          images,
          outputSchema,
        });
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
    if (typeof prompt !== 'string' || !prompt.trim()) {
      return { ok: false, errorCode: 'INVALID_PROMPT', error: 'prompt must be a non-empty string.' };
    }

    const nextMode = mode !== undefined && mode !== null ? mode : agent.mode;
    const nextModel = model !== undefined && model !== null ? model : agent.model;
    const effectiveEffort = effort ?? reasoningEffort ?? agent.reasoningEffort;

    const client = this._ensureClient();
    await client.ensureReady();
    if (!this.cachedModels) {
      try {
        this.cachedModels = await client.listModels({ includeHidden: true });
      } catch {
        this.cachedModels = [];
      }
    }

    const effortCheck = selectModelAndEffort({
      model: nextModel,
      profile: agent.profile,
      reasoningEffort: effectiveEffort,
      mode: nextMode,
      liveModels: this.cachedModels,
      env: this.env,
    });
    if (!effortCheck.ok) {
      return effortCheck;
    }

    const busyErr = this._checkWorkspaceBusy(agent.cwd, effortCheck.mode, agent.agentId);
    if (busyErr) {
      return busyErr;
    }

    let input;
    try {
      input = buildContextUserInput({ prompt, cwd: agent.cwd, files, images });
    } catch (err) {
      return { ok: false, errorCode: 'INVALID_ATTACHMENT', error: err.message };
    }

    const modeChanged = effortCheck.mode !== agent.mode;
    const modelChanged = effortCheck.model !== agent.model;

    if (agent.clientGeneration !== client.getGeneration()) {
      if (agent.ephemeral) {
        return {
          ok: false,
          errorCode: 'EPHEMERAL_THREAD_LOST',
          error: `Thread "${agent.threadId}" was ephemeral and cannot be resumed after app-server restart.`,
        };
      }
      try {
        await client.resumeThread({
          threadId: agent.threadId,
          cwd: agent.cwd,
          model: modelChanged ? effortCheck.model : null,
          sandbox: modeChanged ? effortCheck.sandbox : null,
          approvalPolicy: 'never',
          excludeTurns: true,
        });
      } catch (err) {
        return {
          ok: false,
          errorCode: 'THREAD_RESUME_FAILED',
          error: err.message,
          agentId: agent.agentId,
          threadId: agent.threadId,
        };
      }
      agent.clientGeneration = client.getGeneration();
    }

    const turnRes = await client.startTurn({
      threadId: agent.threadId,
      input,
      effort: effortCheck.reasoningEffort,
      outputSchema,
      sandboxPolicy: modeChanged ? TURN_SANDBOX_POLICY_BY_MODE[effortCheck.mode] : null,
      model: modelChanged ? effortCheck.model : null,
    });

    agent.state = 'running';
    agent.mode = effortCheck.mode;
    agent.sandbox = effortCheck.sandbox;
    agent.model = effortCheck.model;
    agent.reasoningEffort = effortCheck.reasoningEffort;
    if (validTaskKey && !agent.taskKey) {
      agent.taskKey = validTaskKey;
    }
    this._persistTaskBinding(agent);
    const turnId = turnRes?.turn?.id || null;
    if (turnId) {
      agent.activeTurnId = turnId;
      agent.lastTurnId = turnId;
      if (!agent.turns.has(turnId)) {
        agent.turns.set(turnId, {
          turnId,
          status: turnRes?.turn?.status || 'inProgress',
          text: '',
          deltaBuffer: '',
          plan: '',
          commands: [],
          fileChanges: [],
          error: null,
          startedAt: nowIso(),
          completedAt: null,
        });
      }
    }
    this._recordEvent(agent, 'followup_started', `Follow-up turn ${turnId} started`);

    return {
      ok: true,
      agentId: agent.agentId,
      threadId: agent.threadId,
      parentThreadId: agent.parentThreadId || null,
      taskKey: agent.taskKey || null,
      turnId: agent.activeTurnId || agent.lastTurnId,
      state: agent.state,
      mode: agent.mode,
      model: agent.model,
      reasoningEffort: agent.reasoningEffort,
      cursor: this.globalSeq,
    };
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
          taskKey: a.taskKey || null,
          turnId: a.activeTurnId || a.lastTurnId,
          lastMessagePreview: a.lastMessagePreview,
          pendingQuestions: a.pendingUserInput?.questions || null,
          fileChangeCount: turn ? turn.fileChanges.length : 0,
          commandCount: turn ? turn.commands.length : 0,
          lastError: a.lastError,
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

    const targetTurnId = turnId || agent.lastTurnId || agent.activeTurnId;
    const turn = targetTurnId ? agent.turns.get(targetTurnId) : null;
    const fullText = turn ? (turn.text || turn.deltaBuffer || '') : '';
    const page = sliceUtf16Safe(fullText, offset, limit);

    return {
      ok: true,
      agentId: agent.agentId,
      role: agent.role,
      threadId: agent.threadId,
      parentThreadId: agent.parentThreadId || null,
      taskKey: agent.taskKey || null,
      turnId: targetTurnId,
      state: agent.state,
      model: agent.model,
      reasoningEffort: agent.reasoningEffort,
      cwd: agent.cwd,
      mode: agent.mode,
      ephemeral: agent.ephemeral,
      ...page,
      structured: {
        plan: turn?.plan || null,
        commands: turn?.commands || [],
        fileChanges: turn?.fileChanges || [],
        tokenUsage: agent.tokenUsage || null,
        pendingQuestions: agent.pendingUserInput?.questions || null,
        error: turn?.error || agent.lastError || null,
      },
    };
  }

  listAgents({ includeClosed = false, includeSavedTasks = true } = {}) {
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
        taskKey: a.taskKey || null,
        activeTurnId: a.activeTurnId,
        lastTurnId: a.lastTurnId,
        hasPendingInput: Boolean(a.pendingUserInput),
        createdAt: a.createdAt,
        updatedAt: a.updatedAt,
      });
    }
    return {
      ok: true,
      cursor: this.globalSeq,
      agents: list,
      ...(includeSavedTasks ? { savedTasks: this.taskStore.list() } : {}),
    };
  }

  async closeAgent({ agentId, forgetTask = false } = {}) {
    const agent = this.agents.get(agentId);
    if (!agent) {
      return { ok: false, errorCode: 'AGENT_NOT_FOUND', error: `Unknown agentId: ${agentId}` };
    }
    if (agent.state === 'closed') {
      let forgotTask = false;
      if (forgetTask && agent.taskKey) {
        forgotTask = this.taskStore.remove(agent.taskKey);
      }
      return { ok: true, agentId, state: 'closed', alreadyClosed: true, forgotTask };
    }

    if (agent.pendingUserInput && this.client?.isRunning()) {
      const answers = formatUserInputAnswers(agent.pendingUserInput.questions, null, null);
      this.client.respondSuccess(agent.pendingUserInput.rpcId, answers);
      agent.pendingUserInput = null;
    }

    if (agent.state === 'running' && agent.activeTurnId && this.client?.isRunning()) {
      try {
        await this.client.interruptTurn({ threadId: agent.threadId, turnId: agent.activeTurnId });
      } catch {
        // Best-effort turn interrupt during close.
      }
    }

    agent.activeTurnId = null;
    agent.state = 'closed';
    this._recordEvent(agent, 'agent_closed', 'Agent closed');
    let forgotTask = false;
    if (forgetTask && agent.taskKey) {
      forgotTask = this.taskStore.remove(agent.taskKey);
    }
    this._pruneClosedAgents();

    const anyRemainingActive = [...this.agents.values()].some((a) => ACTIVE_AGENT_STATES.has(a.state));
    return {
      ok: true,
      agentId,
      state: 'closed',
      forgotTask,
      anyRemainingActive,
    };
  }

  async shutdown() {
    for (const agent of this.agents.values()) {
      if (agent.state !== 'closed') {
        agent.state = 'closed';
        agent.activeTurnId = null;
        agent.pendingUserInput = null;
      }
    }
    if (this.client) {
      const client = this.client;
      this.client = null;
      return client.close();
    }
    return { exited: true, method: 'none' };
  }
}
