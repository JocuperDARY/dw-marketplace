import fs from 'node:fs';
import { createInterface } from 'node:readline';
import { redactSensitiveText } from './task-store.js';
import { resolveAppServerInvocation, spawnCodexProcess, terminateChildTree } from './codex-binary.js';

const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const MAX_MODEL_LIST_PAGES = 20;
const MAX_MODELS_TOTAL = 1000;
const PKG_VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

// Keep transport metadata available to the manager's classifiers without
// exposing the original message or RPC data on thrown/logged Error objects.
const rpcFailures = new WeakMap();
export function rpcFailureForClassification(err) {
  return rpcFailures.get(err) ?? err;
}

// Keep independent multiline state for stderr and malformed stdout.
function diagnosticWriter(tail, prefix = '') {
  let privateKey = false;
  let previous = '';
  return line => {
    if (!line.trim()) return;
    if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(line)) {
      privateKey = true;
      tail.push(prefix + '[REDACTED_PRIVATE_KEY]');
    }
    if (privateKey) {
      if (/-----END [A-Z0-9 ]*PRIVATE KEY-----/.test(line)) privateKey = false;
      previous = '';
    } else {
      // A quoted JSON value may follow a field name on a separate line.
      const safe = redactSensitiveText(previous + '\n' + line);
      const masked = safe.slice(safe.lastIndexOf('\n') + 1);
      previous = /[:=]\s*$/.test(masked) ? masked.slice(-2048) : '';
      tail.push(prefix + (prefix ? masked.slice(0, 200) : masked.slice(-2048)));
    }
    if (tail.length > 50) tail.shift();
  };
}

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
    this.recordInvalidStdout = diagnosticWriter(this.stderrLines, '[non-json stdout] ');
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
    this.recordInvalidStdout = diagnosticWriter(this.stderrLines, '[non-json stdout] ');
    this.invocation = resolveAppServerInvocation(this.env);

    const child = this.spawnFn(this.invocation, {
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;

    const disconnect = (reason, code = null, signal = null) => {
      if (this.child !== child) return;
      this.child = null;
      this.initializeResult = null;
      for (const [id, entry] of this.pending) {
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.reject(new Error(reason));
      }
      for (const handler of this.exitHandlers) {
        try {
          handler({ code, signal, reason, stderrTail: [...this.stderrLines] });
        } catch {
          // Ignore exit listener errors.
        }
      }
    };
    child.once('exit', (code, signal) => {
      disconnect(`codex app-server exited (code=${code}, signal=${signal})`, code, signal);
    });
    child.stdin?.on('error', err => {
      if (this.child !== child) return;
      disconnect('codex app-server stdin failed: ' + redactSensitiveText(err.message));
      terminateChildTree(child).catch(() => {});
    });

    const spawnFailure = new Promise((_, reject) => {
      child.once('error', (err) => {
        reject(new Error(redactSensitiveText(`Failed to spawn codex app-server (${this.invocation.command}): ${err.message}`)));
      });
    });

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', chunk => {
      if (this.child === child) this._handleStdoutChunk(chunk);
    });

    if (child.stderr) {
      // A credential can span multiple stream chunks.
      const lines = createInterface({ input: child.stderr, crlfDelay: Infinity });
      lines.on('line', diagnosticWriter(this.stderrLines));
    }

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
    if (this.child !== child || !this.isRunning()) throw new Error('App-server stopped during initialization');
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
        this.recordInvalidStdout(rawLine);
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
        const message = String(msg.error.message || `JSON-RPC error ${msg.error.code}`);
        const err = new Error(redactSensitiveText(message));
        err.rpcCode = msg.error.code;
        rpcFailures.set(err, { message, rpcCode: err.rpcCode, rpcData: msg.error.data });
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (msg && typeof msg.method === 'string' && msg.id !== undefined) {
      this._handleServerRequest(msg).catch(err => {
        // A reply can fail after the server request handler has already settled.
        this.recordInvalidStdout('Server request reply failed: ' + (err?.message ?? String(err)));
      });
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
    const line = JSON.stringify(payload) + '\n';
    try {
      this.child.stdin.write(line);
    } catch (err) {
      throw new Error('codex app-server stdin failed: ' + redactSensitiveText(err.message));
    }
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

  async request(method, params = {}, timeoutMs = this.rpcTimeoutMs, expectedGeneration) {
    if (expectedGeneration === undefined) {
      await this.ensureReady();
    } else if (this.closing || !this.isRunning() || this.getGeneration() !== expectedGeneration) {
      throw new Error('App-server closed or changed during pagination');
    }
    return this._sendRequestRaw(method, params, timeoutMs);
  }

  respondSuccess(id, result) {
    if (!this.isRunning()) return false;
    this._writeJson({ jsonrpc: '2.0', id, result });
    return true;
  }

  respondError(id, code, message, data) {
    if (!this.isRunning()) return false;
    const error = { code, message: redactSensitiveText(message), ...(data === undefined ? {} : { data }) };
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
    if (this.closing) throw new Error('App-server closed before model discovery');
    await this.ensureReady();
    const generation = this.getGeneration();
    const models = [];
    const seen = new Set();
    let cursor = null;
    for (let page = 0; page < MAX_MODEL_LIST_PAGES; page++) {
      const res = await this.request('model/list', { includeHidden, limit, cursor }, this.rpcTimeoutMs, generation);
      if (this.closing || !this.isRunning() || this.getGeneration() !== generation) {
        throw new Error('App-server closed or changed during pagination');
      }
      // Only return a complete catalog. A partial result would poison discovery's cache.
      if (!Array.isArray(res?.data)) throw new Error('Invalid model/list page');
      if (models.length + res.data.length > MAX_MODELS_TOTAL) throw new Error('Model list exceeded total limit');
      models.push(...res.data);
      cursor = res.nextCursor;
      if (cursor == null) return models;
      if (typeof cursor !== 'string' || !cursor || seen.has(cursor)) throw new Error('Invalid or repeated model/list cursor');
      if (models.length === MAX_MODELS_TOTAL) throw new Error('Model list exceeded total limit');
      seen.add(cursor);
    }
    throw new Error('Model list exceeded page limit');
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
