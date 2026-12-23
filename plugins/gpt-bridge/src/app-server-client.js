import fs from 'node:fs';
import { resolveAppServerInvocation, spawnCodexProcess, terminateChildTree } from './codex-binary.js';

const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const PKG_VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

/**
 * Bidirectional JSON-RPC 2.0 client over stdio for `codex app-server --listen stdio://`.
 */
export class AppServerClient {
  /**
   * @param {{
   *   env?: NodeJS.ProcessEnv,
   *   clientName?: string,
   *   clientTitle?: string,
   *   clientVersion?: string,
   *   rpcTimeoutMs?: number,
   *   spawnFn?: (invocation: any, options: any) => any,
   * }} [options]
   */
  constructor(options = {}) {
    this.env = options.env || process.env;
    this.clientName = options.clientName || 'gpt-bridge';
    this.clientTitle = options.clientTitle || 'GPT Bridge';
    this.clientVersion = options.clientVersion || PKG_VERSION;
    this.rpcTimeoutMs = options.rpcTimeoutMs || DEFAULT_RPC_TIMEOUT_MS;
    this.spawnFn = options.spawnFn || spawnCodexProcess;

    this.child = null;
    this.invocation = null;
    this.initPromise = null;
    this.initializeResult = null;
    this.generation = 0;
    this.nextId = 1;
    this.pending = new Map();
    this.stdoutBuffer = '';
    this.stderrLines = [];
    this.notificationHandlers = new Set();
    this.serverRequestHandler = null;
    this.exitHandlers = new Set();
    this.closing = false;
  }

  onNotification(handler) {
    this.notificationHandlers.add(handler);
    return () => this.notificationHandlers.delete(handler);
  }

  setServerRequestHandler(handler) {
    this.serverRequestHandler = handler;
  }

  onExit(handler) {
    this.exitHandlers.add(handler);
    return () => this.exitHandlers.delete(handler);
  }

  isRunning() {
    return Boolean(this.child && this.child.exitCode === null && this.child.signalCode === null && !this.closing);
  }

  getGeneration() {
    return this.generation;
  }

  getDiagnostics() {
    return {
      running: this.isRunning(),
      pid: this.child?.pid || null,
      invocation: this.invocation,
      initializeResult: this.initializeResult,
      stderrTail: [...this.stderrLines],
    };
  }

  async ensureReady() {
    if (this.isRunning() && this.initializeResult) {
      return this.initializeResult;
    }
    if (this.initPromise) {
      return this.initPromise;
    }
    this.initPromise = this._startAndInitialize().finally(() => {
      this.initPromise = null;
    });
    return this.initPromise;
  }

  async _startAndInitialize() {
    this.closing = false;
    this.initializeResult = null;
    this.stdoutBuffer = '';
    this.stderrLines = [];
    this.invocation = resolveAppServerInvocation(this.env);

    const child = this.spawnFn(this.invocation, {
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;

    const spawnFailure = new Promise((_, reject) => {
      child.once('error', (err) => {
        reject(new Error(`Failed to spawn codex app-server (${this.invocation.command}): ${err.message}`));
      });
    });

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => this._handleStdoutChunk(chunk));

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        if (!line.trim()) continue;
        this.stderrLines.push(line);
        if (this.stderrLines.length > 50) {
          this.stderrLines.shift();
        }
      }
    });

    child.once('exit', (code, signal) => {
      const reason = `codex app-server exited (code=${code}, signal=${signal})`;
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.reject(new Error(reason));
      }
      if (this.child === child) {
        this.child = null;
        this.initializeResult = null;
      }
      for (const handler of this.exitHandlers) {
        try {
          handler({ code, signal, reason, stderrTail: [...this.stderrLines] });
        } catch {
          // Ignore exit listener errors.
        }
      }
    });

    const initRpc = this._sendRequestRaw('initialize', {
      clientInfo: {
        name: this.clientName,
        title: this.clientTitle,
        version: this.clientVersion,
      },
      capabilities: {
        experimentalApi: false,
        requestAttestation: false,
      },
    });

    const result = await Promise.race([initRpc, spawnFailure]);
    this.initializeResult = result;
    this.generation += 1;
    this._writeJson({ jsonrpc: '2.0', method: 'initialized' });
    return result;
  }

  _handleStdoutChunk(chunk) {
    this.stdoutBuffer += chunk;
    let newlineIndex;
    while ((newlineIndex = this.stdoutBuffer.indexOf('\n')) !== -1) {
      const rawLine = this.stdoutBuffer.slice(0, newlineIndex).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      if (!rawLine) continue;

      let msg;
      try {
        msg = JSON.parse(rawLine);
      } catch {
        this.stderrLines.push(`[non-json stdout] ${rawLine.slice(0, 200)}`);
        if (this.stderrLines.length > 50) {
          this.stderrLines.shift();
        }
        continue;
      }

      this._dispatchIncoming(msg);
    }
  }

  _dispatchIncoming(msg) {
    if (msg && msg.id !== undefined && msg.method === undefined) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(msg.id);
      if (msg.error) {
        const err = new Error(msg.error.message || `JSON-RPC error ${msg.error.code}`);
        err.rpcCode = msg.error.code;
        err.rpcData = msg.error.data;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (msg && typeof msg.method === 'string' && msg.id !== undefined) {
      this._handleServerRequest(msg);
      return;
    }

    if (msg && typeof msg.method === 'string') {
      for (const handler of this.notificationHandlers) {
        try {
          handler(msg);
        } catch {
          // Notification observers must not crash the RPC loop.
        }
      }
    }
  }

  async _handleServerRequest(req) {
    if (this.serverRequestHandler) {
      try {
        const handled = await this.serverRequestHandler(req);
        if (handled === true) {
          return;
        }
        if (handled && typeof handled === 'object' && 'result' in handled) {
          this.respondSuccess(req.id, handled.result);
          return;
        }
      } catch (err) {
        this.respondError(req.id, -32000, err.message || 'Server request handler failed');
        return;
      }
    }

    // Fail-closed safe fallback so unknown/unhandled ServerRequests never hang turns.
    switch (req.method) {
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval':
      case 'execCommandApproval':
      case 'applyPatchApproval':
        this.respondSuccess(req.id, { decision: 'decline' });
        break;
      case 'item/permissions/requestApproval':
        this.respondSuccess(req.id, { permissions: {} });
        break;
      case 'mcpServer/elicitation/request':
        this.respondSuccess(req.id, { action: 'cancel' });
        break;
      case 'item/tool/requestUserInput': {
        const questions = Array.isArray(req.params?.questions) ? req.params.questions : [];
        const answers = {};
        for (const q of questions) {
          answers[q.id] = { answers: [] };
        }
        this.respondSuccess(req.id, { answers });
        break;
      }
      default:
        this.respondError(req.id, -32601, `Unsupported client server request: ${req.method}`);
    }
  }

  _writeJson(payload) {
    if (!this.child || !this.child.stdin || !this.child.stdin.writable) {
      throw new Error('codex app-server stdin is not writable');
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  _sendRequestRaw(method, params, timeoutMs = this.rpcTimeoutMs) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`codex app-server RPC timeout after ${timeoutMs}ms for ${method}`));
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, { resolve, reject, timer });
      try {
        this._writeJson({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async request(method, params = {}, timeoutMs = this.rpcTimeoutMs) {
    await this.ensureReady();
    return this._sendRequestRaw(method, params, timeoutMs);
  }

  respondSuccess(id, result) {
    if (!this.isRunning()) return false;
    this._writeJson({ jsonrpc: '2.0', id, result });
    return true;
  }

  respondError(id, code, message, data) {
    if (!this.isRunning()) return false;
    const error = data === undefined ? { code, message } : { code, message, data };
    this._writeJson({ jsonrpc: '2.0', id, error });
    return true;
  }

  /**
   * Non-inference auth metadata check (`includeToken: false` prevents putting secrets on the wire).
   * @param {{ refreshToken?: boolean }} [options]
   */
  async getAuthStatus({ refreshToken = false } = {}) {
    return this.request('getAuthStatus', {
      includeToken: false,
      refreshToken: Boolean(refreshToken),
    });
  }

  /**
   * Fetch all paginated models from `model/list`.
   * @param {{ includeHidden?: boolean, limit?: number }} [options]
   */
  async listModels({ includeHidden = false, limit = 100 } = {}) {
    const models = [];
    let cursor = null;
    do {
      const res = await this.request('model/list', {
        includeHidden,
        limit,
        cursor,
      });
      if (Array.isArray(res?.data)) {
        models.push(...res.data);
      }
      cursor = res?.nextCursor || null;
    } while (cursor);
    return models;
  }

  async startThread({
    cwd,
    model,
    sandbox = 'workspace-write',
    approvalPolicy = 'never',
    developerInstructions = null,
    ephemeral = false,
  }) {
    const params = {
      cwd,
      model,
      sandbox,
      approvalPolicy,
      ephemeral: Boolean(ephemeral),
      experimentalRawEvents: false,
    };
    if (developerInstructions) {
      params.developerInstructions = developerInstructions;
    }
    return this.request('thread/start', params);
  }

  async resumeThread({
    threadId,
    cwd = null,
    model = null,
    sandbox = null,
    approvalPolicy = 'never',
    developerInstructions = null,
    excludeTurns = true,
  }) {
    const params = {
      threadId,
      approvalPolicy,
      excludeTurns: Boolean(excludeTurns),
    };
    if (cwd) params.cwd = cwd;
    if (model) params.model = model;
    if (sandbox) params.sandbox = sandbox;
    if (developerInstructions) params.developerInstructions = developerInstructions;
    return this.request('thread/resume', params);
  }

  async forkThread({
    threadId,
    cwd = null,
    model = null,
    sandbox = null,
    approvalPolicy = 'never',
    developerInstructions = null,
    ephemeral = false,
    excludeTurns = true,
    lastTurnId = null,
    beforeTurnId = null,
  }) {
    const params = {
      threadId,
      approvalPolicy,
      ephemeral: Boolean(ephemeral),
      excludeTurns: Boolean(excludeTurns),
    };
    if (cwd) params.cwd = cwd;
    if (model) params.model = model;
    if (sandbox) params.sandbox = sandbox;
    if (developerInstructions) params.developerInstructions = developerInstructions;
    if (lastTurnId) params.lastTurnId = lastTurnId;
    if (beforeTurnId) params.beforeTurnId = beforeTurnId;
    return this.request('thread/fork', params);
  }

  async startTurn({ threadId, input, effort = null, outputSchema = null, sandboxPolicy = null, model = null, cwd = null }) {
    const params = {
      threadId,
      input,
    };
    if (effort) {
      params.effort = effort;
    }
    if (outputSchema && typeof outputSchema === 'object') {
      params.outputSchema = outputSchema;
    }
    if (sandboxPolicy && typeof sandboxPolicy === 'object') {
      params.sandboxPolicy = sandboxPolicy;
    }
    if (model) {
      params.model = model;
    }
    if (cwd) {
      params.cwd = cwd;
    }
    return this.request('turn/start', params);
  }

  async steerTurn({ threadId, expectedTurnId, input }) {
    return this.request('turn/steer', {
      threadId,
      expectedTurnId,
      input,
    });
  }

  async interruptTurn({ threadId, turnId }) {
    return this.request('turn/interrupt', {
      threadId,
      turnId,
    });
  }

  async close() {
    this.closing = true;
    const child = this.child;
    this.child = null;
    this.initializeResult = null;
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(new Error('AppServerClient closed'));
    }
    if (!child) {
      return { exited: true, method: 'none' };
    }
    return terminateChildTree(child);
  }
}
