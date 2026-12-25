import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setImmediate as nextEventLoopTurn } from 'node:timers/promises';
import { GptAgentManager, computeAuthFingerprint, resolveAuthRelation } from '../src/agent-manager.js';
import { AppServerClient } from '../src/app-server-client.js';
import { TaskStore } from '../src/task-store.js';

const ASTRA = 'gpt-6.3-astra';
const RETIRED = 'gpt-6-astra';
const TOKEN_MARKER = 'fixture-credential-511-never-persist';
const IDS = [ASTRA, 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra'];
const FAST = { modelListRetryDelaysMs: [0, 0] };
const FORCE = { reloadAuth: true, forceReload: true };

function model(id) {
  return {
    id, model: id, displayName: id, hidden: false, isDefault: id === ASTRA,
    defaultReasoningEffort: 'low',
    supportedReasoningEfforts: ['low', 'medium', 'high', 'max', 'ultra'].map(reasoningEffort => ({ reasoningEffort })),
  };
}

function page(ids = IDS, nextCursor = null) {
  return { data: ids.map(model), nextCursor };
}

function fault(message) {
  return { code: -32003, message };
}

function ok(result) {
  assert.equal(result.ok, true, result.errorCode + ' ' + result.error);
  return result;
}

function fails(result, code) {
  assert.equal(result.ok, false, 'Expected ' + code);
  assert.equal(result.errorCode, code, result.error);
}

function catalog(doc, ids = IDS) {
  assert.deepEqual(ok(doc).models.map(m => m.model), ids);
}

function promptOf(call) {
  return call.params.input.map(item => item.text).join('\n');
}

// A referenced watchdog keeps the in-process stdio fixture alive across unref'ed
// production timers. It is a failure bound, never a synchronization primitive.
async function within(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(label + ' exceeded ' + ms + 'ms')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// The transport speaks newline-delimited JSON-RPC to a real AppServerClient.
// Each child owns a session. Persistent threads survive restarts on the same
// account. Neither the auth reply nor notifications identify the account.
class Wire {
  constructor(env, clock) {
    this.env = env;
    this.clock = clock;
    this.authFile = path.join(env.CODEX_HOME, 'auth.json');
    this.configFile = path.join(env.CODEX_HOME, 'config.toml');
    this.mtime = Date.now();
    this.account = 'A';
    this.children = [];
    this.requests = [];
    this.threads = new Map();
    this.turns = new Map();
    this.actions = new Map();
    this.gates = [];
    this.timers = new Set();
    this.errors = [];
    this.list = () => page();
    this.postListHook = null;
    this.writeAuth();
  }

  writeAuth(account = this.account) {
    this.account = account;
    this.mtime += 3000;
    fs.writeFileSync(this.authFile, JSON.stringify({ token: TOKEN_MARKER + this.mtime, account }));
    const stamp = new Date(this.mtime);
    fs.utimesSync(this.authFile, stamp, stamp);
    return computeAuthFingerprint(this.env);
  }

  writeConfig(content = 'model = "gpt-6.3-astra"\n') {
    this.mtime += 3000;
    fs.writeFileSync(this.configFile, `${content}# ${this.mtime}\n`);
    const stamp = new Date(this.mtime);
    fs.utimesSync(this.configFile, stamp, stamp);
    return computeAuthFingerprint(this.env);
  }

  calls(method) {
    return this.requests.filter(req => req.method === method);
  }

  get processStarts() { return this.calls('initialize').length; }
  get authChecks() { return this.calls('getAuthStatus').map(req => req.params); }
  get lists() { return this.calls('model/list'); }
  get current() { return this.children.at(-1); }

  next(method, action) {
    const actions = this.actions.get(method) ?? [];
    actions.push(action);
    this.actions.set(method, actions);
  }

  // Pause exactly one incoming RPC before the reply. The tests drive both ends.
  gate(method, observe) {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    this.gates.push(release.resolve);
    this.next(method, req => {
      observe?.(req);
      entered.resolve(req);
      return release.promise;
    });
    return { entered: entered.promise, release: release.resolve };
  }

  notify(method, params = {}, child = this.current) {
    child.send({ method, params });
  }

  notifyOn(method, notification = 'account/updated') {
    const delivered = Promise.withResolvers();
    this.next(method, req => {
      this.notify(notification, {}, req.child);
      delivered.resolve();
    });
    return delivered.promise;
  }

  // Only the scripted server writes the synthetic token during this RPC.
  // Supports deterministic post-list delivery (zero wall-clock races) or explicit virtual-timer delayMs.
  rotateNext(options = null) {
    const delivered = Promise.withResolvers();
    const cfg = typeof options === 'number'
      ? { delayMs: options }
      : (options === 'after-list' ? { notifyAfterList: true, advanceMs: 56 } : (options || {}));
    this.onRefresh = child => {
      this.writeAuth();
      if (cfg.notifyAfterList) {
        const advanceMs = cfg.advanceMs ?? 56;
        this.postListHook = listChild => {
          if (listChild !== child) return false;
          setImmediate(() => {
            if (child.exitCode === null) {
              this.clock?.advance(advanceMs);
              this.notify('account/updated', {}, child);
            }
            delivered.resolve();
          });
          return true;
        };
      } else if (cfg.delayMs !== undefined) {
        const timer = setTimeout(() => {
          this.timers.delete(timer);
          this.clock?.advance(cfg.delayMs);
          if (child.exitCode === null) {
            this.notify('account/updated', {}, child);
          }
          delivered.resolve();
        }, cfg.delayMs);
        this.timers.add(timer);
      } else {
        delivered.resolve();
      }
    };
    return delivered.promise;
  }

  spawn() {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      pid: 0, exitCode: null, signalCode: null, index: this.children.length + 1,
    });
    this.children.push(child);
    child.send = msg => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
    child.finish = (code = 0) => {
      if (child.exitCode !== null) return;
      child.exitCode = code;
      if (!child.delayExit) child.emit('exit', code, null);
      child.emit('close', code, null);
    };
    child.kill = () => child.finish();
    child.stdin.once('finish', () => child.finish());
    const input = createInterface({ input: child.stdin });
    // The fake server shares the client stream. readline forwards its injected errors.
    input.on('error', err => {
      if (err !== child.expectedInputFailure) this.errors.push(err);
    });
    input.on('line', line => {
      const msg = JSON.parse(line);
      if (msg.id === undefined) return;
      const req = { ...msg, child };
      this.requests.push(req);
      this.reply(req).catch(err => {
        this.errors.push(err);
        child.send({ id: msg.id, error: fault(err.message) });
      });
    });
    return child;
  }

  async reply(req) {
    const { id, method, child, params } = req;
    const action = this.actions.get(method)?.shift();
    if (action) await action(req);
    const respond = result => child.send({ id, result });
    const reject = error => child.send({ id, error });
    if (req.error) return reject(req.error);

    switch (method) {
      case 'initialize':
        child.account = this.account;
        return respond({ userAgent: 'offline-matrix/0.180.0', platformOs: process.platform });
      case 'getAuthStatus':
        if (params.refreshToken) {
          const refresh = this.onRefresh;
          this.onRefresh = null;
          refresh?.(child);
          child.account = this.account;
        }
        return respond({
          authMethod: 'chatgpt',
          authToken: null,
          requiresOpenaiAuth: req.requiresOpenaiAuth !== undefined ? req.requiresOpenaiAuth : true,
        });
      case 'model/list': {
        const result = this.list(req, this.lists.indexOf(req) + 1);
        const out = result.error ? reject(result.error) : respond(result);
        if (this.postListHook && this.postListHook(child)) {
          this.postListHook = null;
        }
        return out;
      }
      case 'thread/start':
      case 'thread/resume':
      case 'thread/fork': {
        const source = this.threads.get(params.threadId);
        if (method !== 'thread/start') {
          if (!source || source.ephemeral) return reject(fault('Thread not found'));
          if (source.owner !== child.account) return reject(fault('Thread belongs to another account'));
        }
        const threadId = method === 'thread/resume' ? params.threadId : 'thread_' + (this.threads.size + 1);
        // Server model is independent of params.model when req.serverModel is explicitly configured.
        const wireModel = req.serverModel !== undefined ? req.serverModel : (params.model ?? source?.model);
        const threadModel = req.threadModel !== undefined ? req.threadModel : wireModel;
        const topModel = req.topModel !== undefined ? req.topModel : wireModel;
        const thread = {
          id: threadId, owner: child.account, cwd: params.cwd ?? source?.cwd,
          model: wireModel,
          sandbox: params.sandbox ?? source?.sandbox, ephemeral: params.ephemeral ?? false,
        };
        this.threads.set(threadId, thread);
        const defaultSandboxType = thread.sandbox === 'read-only'
          ? 'readOnly'
          : (thread.sandbox === 'danger-full-access' ? 'dangerFullAccess' : 'workspaceWrite');
        const serverSandbox = req.serverSandbox !== undefined ? req.serverSandbox : { type: defaultSandboxType };
        const serverEffort = req.serverEffort !== undefined
          ? req.serverEffort
          : (wireModel === RETIRED ? 'high' : 'low');
        return respond({
          thread: { id: threadId, cwd: thread.cwd, model: threadModel, ephemeral: thread.ephemeral },
          cwd: thread.cwd,
          model: topModel,
          modelProvider: 'openai',
          approvalsReviewer: 'user',
          reasoningEffort: serverEffort,
          sandbox: serverSandbox,
        });
      }
      case 'turn/start': {
        const thread = this.threads.get(params.threadId);
        if (!thread || thread.owner !== child.account) return reject(fault('Thread not accessible'));
        if (params.model) thread.model = params.model;
        const turn = { id: 'turn_' + this.calls('turn/start').length, status: 'inProgress' };
        this.turns.set(thread.id, { child, turn });
        respond({ turn });
        if (!req.omitTurnStarted) return this.notify('turn/started', { threadId: thread.id, turn }, child);
        return;
      }
      case 'turn/steer':
        return respond({ turnId: params.expectedTurnId });
      case 'turn/interrupt':
        return respond({});
      default:
        throw new Error('Unexpected RPC ' + method);
    }
  }

  complete(threadId, status) {
    const { child, turn } = this.turns.get(threadId);
    this.turns.delete(threadId);
    this.notify('turn/completed', { threadId, turn: { id: turn.id, status } }, child);
  }

  dispose() {
    for (const release of this.gates) release();
    for (const timer of this.timers) clearTimeout(timer);
    for (const child of this.children) {
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    }
    assert.deepEqual(this.errors, [], 'Unexpected fake-server failure');
    for (const check of this.authChecks) assert.equal(check.includeToken, false);
  }
}

async function fixture(run, options = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge511-'));
  const env = {
    HOME: tmp, USERPROFILE: tmp, CODEX_HOME: path.join(tmp, 'fake-home'),
    GPT_BRIDGE_STATE_DIR: path.join(tmp, 'state'), CODEX_PATH: path.join(tmp, 'offline-codex'),
  };
  const cwd = path.join(tmp, 'work');
  const clock = { now: 1_000_000, advance(ms) { this.now += ms; } };
  let wire;
  const managers = [];
  try {
    fs.mkdirSync(env.CODEX_HOME);
    fs.mkdirSync(cwd);
    const store = new TaskStore({ env });
    wire = new Wire(env, clock);
    const makeManager = (config = options) => {
      const manager = new GptAgentManager({
        env,
        taskStore: store,
        nowMs: () => clock.now,
        clientFactory: () => new AppServerClient({ env, spawnFn: () => wire.spawn() }),
        ...config,
      });
      managers.push(manager);
      return manager;
    };
    const manager = makeManager();
    const spawn = (params = {}) => manager.spawnAgent({
      cwd, mode: 'ro', model: ASTRA, reasoningEffort: 'max', prompt: 'Evaluate fixture', ...params,
    });
    await within(run({ manager, wire, store, env, cwd, clock, spawn, makeManager }), 8000, 'Fixture');
  } finally {
    try {
      for (const manager of managers) await manager.shutdown();
    } finally {
      try {
        wire?.dispose();
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
  }
}

async function finish(manager, wire, operation, status = 'completed') {
  const started = ok(await operation);
  wire.complete(started.threadId, status);
  const waited = ok(await manager.waitAgents({ agentIds: [started.agentId], timeoutMs: 1000 }));
  assert.equal(waited.timedOut, false);
  assert.equal(waited.agentsSummary[0].state, status);
  return started;
}

async function checkpoint(f, taskKey) {
  const agent = await finish(f.manager, f.wire, f.spawn({ taskKey }), 'interrupted');
  assert.equal(f.store.getCheckpointByThreadId(agent.threadId).lastState, 'interrupted');
  return agent;
}

function relations(manager, doc, agent) {
  const list = ok(manager.listAgents());
  const find = entries => entries.find(cp => cp.threadId === agent.threadId);
  const result = ok(manager.getResult({ agentId: agent.agentId }));
  return [
    find(ok(doc).recoverableCheckpoints), find(list.checkpoints),
    find(list.recoverableCheckpoints), result.structured.checkpoint,
  ].map(cp => {
    assert.equal(cp?.threadId, agent.threadId, 'Expected a projected checkpoint on each surface');
    return cp.sameAccount;
  });
}

async function expectReload(manager, wire) {
  const before = wire.processStarts;
  const doc = ok(await manager.doctor());
  assert.equal(doc.auth.authReloaded, true);
  assert.equal(wire.processStarts, before + 1);
  assert.deepEqual(wire.authChecks.at(-1), { includeToken: false, refreshToken: true });
  return doc;
}

async function refresh(manager, wire, mode = 'after-list') {
  const delivered = wire.rotateNext(mode);
  const doc = ok(await manager.doctor({ reloadAuth: true }));
  assert.equal(doc.auth.authReloaded, true);
  await delivered;
  return doc;
}

// Refresh-induced and independent notifications have the same wire shape.
test('T01: a file rewrite and one trailing account update settle without a reload loop', () =>
  fixture(async ({ manager, wire, env, spawn }) => {
    const before = ok(await manager.doctor());
    const refreshed = await refresh(manager, wire, 'after-list');
    const fp = computeAuthFingerprint(env);
    assert.notEqual(fp, before.auth.authFingerprint);
    const next = ok(await manager.doctor());
    const agent = await finish(manager, wire, spawn());
    catalog(refreshed);
    catalog(next);
    assert.deepEqual([next.auth.authReloaded, agent.authReloaded, wire.processStarts], [false, false, 2]);
    assert.deepEqual([refreshed.auth.authFingerprint, next.auth.authFingerprint, agent.authFingerprint], [fp, fp, fp]);
    assert.deepEqual(wire.authChecks.map(c => c.refreshToken), [false, true, false]);
  }));

test('T02: idle diagnosis never refreshes and an empty reload shares one retry budget', async () => {
  await fixture(async ({ manager, wire }) => {
    ok(await manager.doctor({ reloadAuth: false }));
    ok(await manager.doctor({ reloadAuth: false }));
    assert.deepEqual(wire.authChecks, [
      { includeToken: false, refreshToken: false }, { includeToken: false, refreshToken: false },
    ]);
  });
  await fixture(async ({ manager, wire }) => {
    wire.list = () => page([]);
    const doc = ok(await manager.doctor({ reloadAuth: true }));
    assert.deepEqual(wire.authChecks, [{ includeToken: false, refreshToken: true }]);
    catalog(doc, []);
    assert.equal(wire.lists.length, 3, 'One initial discovery and exactly two retries across reload + doctor');
  }, FAST);
});

test('T03: [EMIT_ACCOUNT_UPDATED] during the first spawn turn after refresh forces the next reload', () =>
  fixture(async ({ manager, wire, spawn }) => {
    ok(await manager.doctor());
    wire.rotateNext();
    const delivered = wire.notifyOn('turn/start');
    const agent = await finish(manager, wire, spawn({ reloadAuth: true, prompt: '[EMIT_ACCOUNT_UPDATED]' }));
    await delivered;
    assert.equal(agent.authReloaded, true);
    assert.equal(wire.processStarts, 2);
    await expectReload(manager, wire);
  }));

test('T04: fork, resume, follow-up, steer and interrupt RPC notifications always invalidate authentication', async () => {
  for (const method of ['thread/fork', 'thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt']) {
    await fixture(async ({ manager, wire, spawn }) => {
      const parent = await finish(manager, wire, spawn());
      wire.rotateNext();
      const delivered = wire.notifyOn(method);
      const agent = method === 'thread/fork'
        ? ok(await manager.forkAgent({ sourceAgentId: parent.agentId, reloadAuth: true, prompt: 'branch' }))
        : (method === 'thread/resume'
          ? ok(await manager.spawnAgent({ threadId: parent.threadId, reloadAuth: true, prompt: 'resume' }))
          : ok(await manager.followupAgent({ agentId: parent.agentId, reloadAuth: true, prompt: 'continue' })));
      assert.equal(agent.authReloaded, true, method);
      if (method === 'turn/steer') ok(await manager.steerAgent({ agentId: agent.agentId, message: 'narrow scope' }));
      if (method === 'turn/interrupt') ok(await manager.interruptAgent({ agentId: agent.agentId }));
      await delivered;
      await finish(manager, wire, agent, method === 'turn/interrupt' ? 'interrupted' : 'completed');
      assert.equal(wire.calls(method).at(-1).child.index, 2, method);
      await expectReload(manager, wire);
    });
  }
});

test('T05: a second account update after a controlled rotation is never absorbed', () =>
  fixture(async ({ manager, wire }) => {
    ok(await manager.doctor());
    await refresh(manager, wire, 'after-list');
    wire.notify('account/updated');
    await expectReload(manager, wire);
  }));

test('T06: auth/* remains actionable even when a token rotation could explain an account update', async () => {
  for (const method of ['auth/updated', 'auth/tokenRefreshed']) {
    await fixture(async ({ manager, wire }) => {
      ok(await manager.doctor());
      await refresh(manager, wire, null);
      wire.notify(method);
      await expectReload(manager, wire);
    });
  }
});

test('T07: a true refresh without a stat change grants no account notification exemption', () =>
  fixture(async ({ manager, wire, env }) => {
    const first = ok(await manager.doctor());
    const reload = ok(await manager.doctor({ reloadAuth: true }));
    assert.equal(reload.auth.authReloaded, true);
    assert.equal(computeAuthFingerprint(env), first.auth.authFingerprint);
    wire.notify('account/updated');
    await expectReload(manager, wire);
  }));

test('T08: an account update delivered 320ms after rotation is outside both reconciliation windows', t =>
  fixture(async ({ manager, wire, clock }) => {
    ok(await manager.doctor());
    await nextEventLoopTurn();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const delivered = wire.rotateNext({ delayMs: 320 });
      const pending = manager.doctor({ reloadAuth: true });
      await nextEventLoopTurn();
      t.mock.timers.tick(120);
      clock.advance(120);
      await nextEventLoopTurn();
      const doc = ok(await pending);
      assert.equal(doc.auth.authReloaded, true);
      t.mock.timers.tick(200);
      await delivered;
      await nextEventLoopTurn();
    } finally {
      t.mock.timers.reset();
    }
    await expectReload(manager, wire);
  }));

test('T09: buffered account, logout, completion and exit from a replaced server cannot affect a live turn', () =>
  fixture(async ({ manager, wire, spawn }) => {
    ok(await manager.doctor());
    const old = wire.current;
    // Let close settle on stdio closure and deliver the old exit callback later.
    old.delayExit = true;
    ok(await manager.doctor({ reloadAuth: true }));
    const active = ok(await spawn());
    assert.notEqual(wire.current, old);
    wire.notify('account/updated', {}, old);
    wire.notify('auth/logout', {}, old);
    wire.notify('turn/completed', {
      threadId: active.threadId, turn: { id: active.turnId, status: 'failed', error: { message: 'stale' } },
    }, old);
    old.emit('exit', 0, null);
    assert.equal(ok(manager.getResult({ agentId: active.agentId })).state, 'running');
    await finish(manager, wire, active);
    assert.equal(ok(await manager.doctor()).auth.authReloaded, false);
    assert.equal(wire.processStarts, 2);
  }));

test('T10: an ephemeral turn survives an idle check after rotation with +56ms update but cannot cross a real switch', () =>
  fixture(async ({ manager, wire, spawn }) => {
    ok(await manager.doctor());
    const delivered = wire.rotateNext({ notifyAfterList: true, advanceMs: 56 });
    const agent = await finish(manager, wire, spawn({ ephemeral: true, reloadAuth: true }));
    await delivered;
    assert.equal(agent.ephemeral, true);
    const same = ok(await manager.doctor());
    assert.equal(same.auth.authReloaded, false, 'Unexpected restart would destroy the ephemeral thread');
    const next = () => manager.followupAgent({ agentId: agent.agentId, prompt: 'continue' });
    const followed = await finish(manager, wire, next());
    assert.equal(followed.threadId, agent.threadId);
    assert.equal(wire.processStarts, 2);
    wire.writeAuth('B');
    await expectReload(manager, wire);
    fails(await next(), 'EPHEMERAL_THREAD_LOST');
    assert.equal(wire.calls('thread/resume').length, 0);
  }));

test('T11: quota and auth errors independently require reload after a self-refresh', async () => {
  for (const code of ['QUOTA_EXHAUSTED', 'AUTH_REQUIRED']) {
    await fixture(async ({ manager, wire, spawn }) => {
      ok(await manager.doctor());
      wire.rotateNext();
      wire.next('turn/start', req => { req.error = fault(code); });
      const failed = await spawn({ reloadAuth: true });
      fails(failed, code);
      assert.equal(ok(manager.getResult({ agentId: failed.agentId })).errorCode, code);
      await expectReload(manager, wire);
    });
  }
});

// Check identity through every public projection of the same persisted record.
test('T12: two controlled rotations preserve A continuity and a rejected resume uses the generic reason', () =>
  fixture(async f => {
    const { manager, wire } = f;
    const a = await checkpoint(f, 'alpha');
    await refresh(manager, wire, 'after-list');
    await refresh(manager, wire, 'after-list');
    const doc = ok(await manager.doctor());
    const seen = relations(manager, doc, a);
    wire.next('thread/resume', req => { req.error = fault('Thread not found'); });
    const rolled = await finish(manager, wire, manager.followupAgent({ agentId: a.agentId, prompt: 'continue' }));
    assert.equal(rolled.rolledOver, true);
    assert.deepEqual({ seen, reason: rolled.rolloverReason }, {
      seen: [true, true, true, true], reason: 'cross_account_thread_rejected',
    });
  }));

test('T13: A to B opens a new lineage and only B survives B1 for resume and fork', () =>
  fixture(async f => {
    const { manager, wire } = f;
    const a = await checkpoint(f, 'alpha');
    wire.writeAuth('B');
    await expectReload(manager, wire);
    const b = await checkpoint(f, 'beta');
    await refresh(manager, wire, 'after-list');
    const doc = ok(await manager.doctor());
    const alpha = relations(manager, doc, a);
    const beta = relations(manager, doc, b);
    const resume = allowAccountRollover => manager.spawnAgent({
      threadId: a.threadId, prompt: 'recover alpha', allowAccountRollover,
    });
    const fork = allowAccountRollover => manager.forkAgent({
      sourceThreadId: a.threadId, prompt: 'branch alpha', allowAccountRollover,
    });
    const starts = wire.calls('thread/start').length;
    fails(await resume(false), 'ACCOUNT_ROLLOVER_DISABLED');
    fails(await fork(false), 'ACCOUNT_ROLLOVER_DISABLED');
    assert.equal(wire.calls('thread/start').length, starts);
    const branch = await finish(manager, wire, fork(true));
    const recovered = await finish(manager, wire, resume(true));
    assert.equal(branch.rolloverReason, 'account_switch_fork_failed');
    assert.equal(recovered.rolloverReason, 'account_switch_resume_failed');
    assert.deepEqual(alpha, [false, false, false, false]);
    assert.deepEqual(beta, [true, true, true, true]);
  }));

test('T14: afp_none is unknown in either direction and never exempts an update or proves a switch', () =>
  fixture(async f => {
    const { manager, wire, env } = f;
    fs.rmSync(wire.authFile);
    assert.equal(computeAuthFingerprint(env), 'afp_none');
    const keyless = await checkpoint(f, 'keyless');
    const reload = ok(await manager.doctor({ reloadAuth: true }));
    const bothMissing = relations(manager, reload, keyless);
    wire.notify('account/updated');
    await expectReload(manager, wire);
    wire.writeAuth();
    const nowFile = relations(manager, await expectReload(manager, wire), keyless);
    const file = await checkpoint(f, 'file');
    fs.rmSync(wire.authFile);
    const nowMissing = relations(manager, await expectReload(manager, wire), file);
    wire.next('thread/resume', req => { req.error = fault('Thread not found'); });
    const rolled = await finish(manager, wire, manager.spawnAgent({
      threadId: keyless.threadId, prompt: 'recover', reloadAuth: true,
    }));
    assert.equal(rolled.rolledOver, true);
    assert.deepEqual({ relations: [...bothMissing, ...nowFile, ...nowMissing], reason: rolled.rolloverReason }, {
      relations: Array(12).fill(null), reason: 'cross_account_thread_rejected',
    });
  }));

test('T15: accepted same-account resumes, forks and follow-ups keep their threads across A1 and A2', () =>
  fixture(async ({ manager, wire, spawn }) => {
    const parent = await finish(manager, wire, spawn());
    const other = await finish(manager, wire, spawn());
    await refresh(manager, wire, 'after-list');
    await refresh(manager, wire, 'after-list');
    const resumed = await finish(manager, wire, manager.spawnAgent({ threadId: parent.threadId, prompt: 'resume' }));
    const forked = await finish(manager, wire, manager.forkAgent({ sourceThreadId: parent.threadId, prompt: 'fork' }));
    const followed = await finish(manager, wire, manager.followupAgent({ agentId: other.agentId, prompt: 'continue' }));
    for (const result of [resumed, forked, followed]) assert.equal(result.rolledOver, false);
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.threadId, parent.threadId);
    assert.equal(forked.forked, true);
    assert.equal(forked.parentThreadId, parent.threadId);
    assert.equal(followed.resumed, true);
    assert.equal(followed.threadId, other.threadId);
  }));

test('T16: an overwritten external switch inside the refresh RPC still honors the rollover opt-out', () =>
  fixture(async f => {
    const { manager, wire, env } = f;
    const a = await checkpoint(f, 'overwrite');
    const gate = wire.gate('getAuthStatus');
    wire.rotateNext();
    const refreshing = manager.doctor({ reloadAuth: true });
    const req = await gate.entered;
    assert.equal(req.params.refreshToken, true);
    // B is externally selected, then rewritten by the server before the reply.
    // No account identifier is exposed. Only the rejection establishes loss of access.
    const intermediate = wire.writeAuth('B');
    gate.release();
    ok(await refreshing);
    const fpB = computeAuthFingerprint(env);
    assert.notEqual(fpB, intermediate);
    const afterCheck = ok(await manager.doctor());
    assert.equal(afterCheck.auth.authFingerprint, fpB);
    assert.equal(afterCheck.auth.authReloaded, false);
    assert.equal(wire.processStarts, 2);
    const resume = allowAccountRollover => manager.followupAgent({
      agentId: a.agentId, prompt: 'resume after overwrite', allowAccountRollover,
    });
    fails(await resume(false), 'ACCOUNT_ROLLOVER_DISABLED');
    assert.equal(wire.calls('thread/start').length, 1);
    const rolled = await finish(manager, wire, resume(true));
    assert.equal(rolled.rolledOver, true);
    assert.equal(rolled.previousThreadId, a.threadId);
    const text = promptOf(wire.calls('turn/start').at(-1));
    assert.match(text, /\[Checkpoint Continuation Packet\]/);
    assert.match(text, /resume after overwrite/);
  }));

// Change real fixture metadata only after the relevant RPC has arrived.
test('T17: an external switch during initialize precedes the refresh and cannot join A to B', () =>
  fixture(async f => {
    const { manager, wire } = f;
    const a = await checkpoint(f, 'early');
    const gate = wire.gate('initialize');
    const pending = manager.doctor({ reloadAuth: true });
    await gate.entered;
    const fpB = wire.writeAuth('B');
    gate.release();
    const doc = ok(await pending);
    assert.equal(wire.authChecks.at(-1).refreshToken, true);
    assert.deepEqual(relations(manager, doc, a), [false, false, false, false]);
    assert.equal(doc.auth.authFingerprint, fpB);
  }));

test('T18: a post-refresh switch while catalog discovery is gated invalidates the earlier lineage', () =>
  fixture(async f => {
    const { manager, wire, env } = f;
    ok(await manager.doctor());
    await refresh(manager, wire, 'after-list');
    const a1 = await checkpoint(f, 'post-refresh');
    wire.list = ({ child }) => page(['model-' + child.account]);
    const gate = wire.gate('model/list');
    wire.rotateNext();
    const pending = manager.doctor({ reloadAuth: true });
    const req = await gate.entered;
    const refreshed = computeAuthFingerprint(env);
    assert.notEqual(refreshed, a1.authFingerprint);
    const fpB = wire.writeAuth('B');
    assert.notEqual(refreshed, fpB);
    wire.notify('account/updated', {}, req.child);
    gate.release();
    const pendingDoc = ok(await pending);
    catalog(pendingDoc, []);
    const doc = ok(await manager.doctor());
    assert.equal(doc.auth.authFingerprint, fpB);
    catalog(doc, ['model-B']);
    assert.deepEqual(relations(manager, doc, a1), [false, false, false, false]);
    assert.equal(ok(await manager.doctor()).auth.authReloaded, false);
  }));

test('T19: a switch during force-reload interruption leaves the pre-interrupt checkpoint bound to A', () =>
  fixture(async ({ manager, wire, spawn, store }) => {
    const a = ok(await spawn({ taskKey: 'interrupt-switch' }));
    const gate = wire.gate('turn/interrupt');
    const pending = manager.doctor(FORCE);
    await gate.entered;
    assert.equal(store.getCheckpointByThreadId(a.threadId).authFingerprint, a.authFingerprint);
    const fpB = wire.writeAuth('B');
    gate.release();
    const doc = ok(await pending);
    assert.deepEqual(relations(manager, doc, a), [false, false, false, false]);
    assert.equal(doc.auth.authFingerprint, fpB);
  }));

test('T20: deferred A to B to C changes keep A active and reload directly onto C when idle', () =>
  fixture(async ({ manager, wire, spawn }) => {
    const a = ok(await spawn());
    let fp;
    for (const account of ['B', 'C']) {
      fp = wire.writeAuth(account);
      const doc = ok(await manager.doctor());
      assert.equal(doc.auth.authReloadDeferred, true);
      assert.equal(doc.auth.authFingerprint, a.authFingerprint);
      assert.equal(doc.auth.pendingAuthFingerprint, fp);
      assert.equal(wire.processStarts, 1);
      assert.equal(wire.authChecks.at(-1).refreshToken, false);
    }
    await finish(manager, wire, a);
    const next = await expectReload(manager, wire);
    assert.equal(next.auth.authFingerprint, fp);
    assert.equal(next.auth.pendingAuthFingerprint, null);
  }));

// Discovery is measured at the protocol boundary, including pagination.
test('T21: default 80ms and 160ms retries recover a cold catalog on the third request', t =>
  fixture(async ({ manager, wire }) => {
    wire.list = (_, n) => n <= 2 ? page([]) : page();
    // Advance a virtual clock and count actual RPCs, without reading the timer configuration.
    await nextEventLoopTurn();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const pending = manager.doctor();
      await nextEventLoopTurn();
      const counts = [wire.lists.length];
      for (const ms of [79, 1, 159, 1]) {
        t.mock.timers.tick(ms);
        await nextEventLoopTurn();
        counts.push(wire.lists.length);
      }
      assert.deepEqual(counts, [1, 1, 2, 2, 3], 'Discovery counts at 0, 79, 80, 239 and 240ms');
      catalog(await pending);
      catalog(await manager.doctor());
      assert.equal(wire.lists.length, 3, 'Successful discovery is cached');
    } finally {
      t.mock.timers.reset();
    }
  }));

test('T22: a first-call max-effort spawn retries the cold empty catalog before starting its thread', () =>
  fixture(async ({ manager, wire, spawn }) => {
    wire.list = (_, n) => n === 1 ? page([]) : page();
    const agent = await finish(manager, wire, spawn({ model: ASTRA, reasoningEffort: 'max' }));
    assert.equal(agent.model, ASTRA);
    assert.equal(wire.calls('turn/start')[0].params.effort, 'max');
    assert.deepEqual(wire.requests.filter(r => ['model/list', 'thread/start'].includes(r.method)).map(r => r.method),
      ['model/list', 'model/list', 'thread/start']);
    catalog(await manager.doctor());
    assert.equal(wire.lists.length, 2);
  }, FAST));

test('T23: transient list RPC error then empty page recovers the full third catalog', () =>
  fixture(async ({ manager, wire }) => {
    wire.list = (_, n) => {
      if (n === 1) return { error: fault('Transient model service unavailable') };
      return n === 2 ? page([]) : page();
    };
    const doc = ok(await manager.doctor());
    assert.equal(wire.lists.length, 3);
    catalog(doc);
  }, FAST));

test('T24: persistent empty and failed catalogs respect both the retry cap and explicit opt-out', async () => {
  const counts = [];
  for (const modelListRetryDelaysMs of [[], [0, 0]]) {
    for (const response of [page([]), { error: fault('Temporary model service failure') }]) {
      await fixture(async ({ manager, wire }) => {
        wire.list = () => response;
        catalog(await manager.doctor(), []);
        counts.push(wire.lists.length);
      }, { modelListRetryDelaysMs });
    }
  }
  assert.deepEqual(counts, [1, 1, 3, 3]);
});

test('T25: filtering retired and hidden models to zero is a successful raw discovery', () =>
  fixture(async ({ manager, wire }) => {
    wire.list = () => ({ data: [model(RETIRED), { ...model('hidden-only'), hidden: true }], nextCursor: null });
    catalog(await manager.doctor({ includeHidden: false }), []);
    catalog(await manager.doctor({ includeHidden: true }), ['hidden-only']);
    assert.equal(wire.lists.length, 1);
    assert.equal(wire.lists[0].params.includeHidden, true);
  }, FAST));

test('T26: concurrent doctors and read-only spawn share the same cold retry flight', () =>
  fixture(async ({ manager, wire, spawn }) => {
    const gate = wire.gate('model/list');
    wire.list = (_, n) => n === 1 ? page([]) : page();
    const pending = Promise.all([manager.doctor(), spawn({ mode: 'ro' }), manager.doctor()]);
    await gate.entered;
    // Let all already-runnable admissions reach the blocked wire before replying.
    await nextEventLoopTurn();
    gate.release();
    const [first, agent, last] = await pending;
    await finish(manager, wire, agent);
    assert.equal(agent.model, ASTRA);
    assert.equal(wire.processStarts, 1);
    assert.equal(wire.lists.length, 2);
    catalog(first);
    catalog(last);
  }, FAST));

test('T27: shutdown cancels the pending five-second backoff and settles doctor without a second RPC', t =>
  fixture(async ({ manager, wire }) => {
    const gate = wire.gate('model/list');
    wire.list = () => page([]);
    let settled = false;
    await nextEventLoopTurn();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const pending = Promise.allSettled([manager.doctor()]).then(([result]) => {
        settled = true;
        return result;
      });
      await gate.entered;
      gate.release();
      await nextEventLoopTurn();
      const settledBeforeShutdown = settled;
      await manager.shutdown();
      const result = await pending;
      assert.equal(result.status, 'fulfilled', result.reason?.message);
      fails(result.value, 'APP_SERVER_NOT_RUNNING');
      // Advance virtual clock beyond 5000ms to prove the backoff timer was truly cleared.
      t.mock.timers.tick(6000);
      await nextEventLoopTurn();
      assert.equal(wire.lists.length, 1);
      assert.equal(settledBeforeShutdown, false, 'Cold doctor should still be waiting for its first retry');
    } finally {
      t.mock.timers.reset();
    }
  }, { modelListRetryDelaysMs: [5000, 5000] }));

test('T28: exit and force replacement abort a blocked non-zero retry and reject its late catalog', async t => {
  const counts = [];
  for (const reason of ['exit', 'force']) {
    await fixture(async ({ manager, wire }) => {
      const first = wire.gate('model/list');
      const retry = wire.gate('model/list');
      wire.list = ({ child }, n) => {
        if (child.index > 1) return page(['fresh-model']);
        return n === 1 ? page([]) : page(['obsolete-model']);
      };
      await nextEventLoopTurn();
      t.mock.timers.enable({ apis: ['setTimeout'] });
      try {
        const pending = Promise.allSettled([manager.doctor()]);
        const { child } = await first.entered;
        first.release();
        await nextEventLoopTurn();
        t.mock.timers.tick(50);
        await nextEventLoopTurn();
        const blocked = await Promise.race([retry.entered, pending.then(() => null)]);
        if (!blocked) retry.release();
        if (reason === 'exit') child.finish(1);
        const freshPromise = manager.doctor(FORCE);
        t.mock.timers.tick(150);
        await nextEventLoopTurn();
        const fresh = ok(await freshPromise);
        retry.release();
        const [original] = await pending;
        assert.equal(original.status, 'fulfilled', original.reason?.message);
        catalog(fresh, ['fresh-model']);
        await nextEventLoopTurn();
        catalog(await manager.doctor(), ['fresh-model']);
        assert.equal(wire.processStarts, 2, reason);
        assert.equal(wire.lists.filter(req => req.child !== child).length, 1, reason);
        counts.push(wire.lists.filter(req => req.child === child).length);
      } finally {
        t.mock.timers.reset();
      }
    }, { modelListRetryDelaysMs: [50, 5000] });
  }
  assert.deepEqual(counts, [2, 2], 'One initial request and one interrupted retry on each original server');
});

test('T29: an account notification during a stale list response cannot poison subsequent discovery', () =>
  fixture(async ({ manager, wire }) => {
    const gate = wire.gate('model/list');
    wire.list = ({ child }) => page([child.index === 1 ? 'obsolete-model' : 'fresh-model']);
    const first = manager.doctor();
    const { child } = await gate.entered;
    wire.notify('account/updated', {}, child);
    gate.release();
    const firstRes = await first;
    // Same-client stale list must not populate cachedModels even before reload.
    assert.equal(manager.cachedModels, null);
    assert.equal(firstRes.ok, true);
    catalog(firstRes, []);
    catalog(await expectReload(manager, wire), ['fresh-model']);
    catalog(await manager.doctor(), ['fresh-model']);
    assert.equal(wire.lists.length, 2);
  }, FAST));

test('T30: constructor B5 validation rejects sparse, out-of-range, non-integer delays/window and handles failing runtime clocks', () =>
  fixture(async ({ makeManager, wire }) => {
    const unexpected = [];
    for (const value of [undefined, [], [0], [0, 0], [10, 20], [60000]]) {
      assert.doesNotThrow(() => makeManager({ modelListRetryDelaysMs: value }));
    }
    const sparse = [];
    sparse[1] = 0;
    const tooLong = Array(11).fill(0);
    for (const value of [
      null, '', {}, 123, NaN, Infinity, -Infinity, true, false, -1,
      [null], [''], [{}], [NaN], [Infinity], [-Infinity], [undefined], [-1],
      [true], [false], ['0'], [0.5], [60001], [2147483648], sparse, tooLong,
    ]) {
      try {
        assert.throws(() => makeManager({ modelListRetryDelaysMs: value }));
      } catch (err) {
        if (err.code !== 'ERR_ASSERTION') throw err;
        unexpected.push(value);
      }
    }
    assert.deepEqual(unexpected, [], 'Constructor accepted invalid modelListRetryDelaysMs values');

    for (const badWin of [null, '', {}, NaN, Infinity, -Infinity, true, false, -1, 0.5, 60001, 2147483648]) {
      assert.throws(() => makeManager({ refreshSettlementWindowMs: badWin }), `Expected reject for window ${String(badWin)}`);
    }
    for (const badClock of [null, 123, 'now', {}]) {
      assert.throws(() => makeManager({ nowMs: badClock }), `Expected reject for nowMs ${String(badClock)}`);
    }

    // Constructor must NOT eagerly invoke nowMs, and failing/NaN runtime clock must fail closed without throwing.
    let calls = 0;
    const brokenClockMgr = makeManager({
      nowMs: () => {
        calls += 1;
        if (calls === 1) return NaN;
        throw new Error('clock boom');
      },
    });
    assert.equal(calls, 0, 'Constructor must not invoke nowMs eagerly');
    ok(await brokenClockMgr.doctor());
    wire.rotateNext();
    const reload = ok(await brokenClockMgr.doctor({ reloadAuth: true }));
    assert.equal(reload.auth.authReloaded, true);
    assert.doesNotThrow(() => wire.notify('account/updated'));
    // Because runtime clock failed closed, trailing notification must force reload next time.
    await expectReload(brokenClockMgr, wire);
  }));

test('T31: the second discovery follows nextCursor and combines both pages without spending another retry', () =>
  fixture(async ({ manager, wire }) => {
    wire.list = ({ params }, n) => {
      if (n === 1) return page([]);
      return params.cursor === 'p2' ? page(IDS.slice(2)) : page(IDS.slice(0, 2), 'p2');
    };
    const doc = ok(await manager.doctor());
    assert.deepEqual(wire.lists.map(req => req.params.cursor), [null, null, 'p2']);
    catalog(doc);
  }, FAST));

test('5.2 resume and followup replies bound turns even without turn/started notifications', () =>
  fixture(async ({ manager, wire, spawn }) => {
    const taskKey = 'bounded-turns';
    const omit = req => { req.omitTurnStarted = true; };
    wire.next('turn/start', omit);
    const { agentId } = await finish(manager, wire, spawn({ taskKey }));
    for (let n = 2; n <= 52; n++) {
      wire.next('turn/start', omit);
      const operation = n === 52
        ? spawn({ taskKey, prompt: 'resume' })
        : manager.followupAgent({ agentId, prompt: 'next' });
      const active = ok(await operation);
      const turns = manager.agents.get(agentId).turns;
      assert.equal(active.agentId, agentId);
      assert.equal(turns.size, Math.min(n, 50));
      assert.ok(turns.has(active.turnId));
      await finish(manager, wire, active);
    }
    const turns = manager.agents.get(agentId).turns;
    assert.equal(turns.keys().next().value, 'turn_3');
  }));

test('pending roots defer a stale account before dispatch and retry with a fresh binding', async () => {
  for (const change of ['switch', 'notification', 'shutdown']) {
    await fixture(async ({ manager, wire, spawn, store, cwd, env }) => {
      if (change === 'notification') ok(await manager.doctor());
      const entered = Promise.withResolvers();
      const released = Promise.withResolvers();
      manager.resolveDefaultCwd = () => {
        entered.resolve();
        return released.promise;
      };
      const taskKey = 'root-race';
      const attempt = spawn({ taskKey, cwd: undefined });
      await entered.promise;
      if (change === 'switch') wire.writeAuth('B');
      if (change === 'notification') wire.notify('auth/updated');
      if (change === 'shutdown') await manager.shutdown();
      const starts = wire.processStarts;
      released.resolve(cwd);
      const rejected = await attempt;
      fails(rejected, change === 'shutdown' ? 'APP_SERVER_NOT_RUNNING' : 'AUTH_RELOAD_DEFERRED');
      assert.equal(wire.processStarts, starts);
      assert.equal(wire.calls('thread/start').length, 0);
      assert.equal(wire.calls('turn/start').length, 0);
      assert.equal(store.get(taskKey), null);
      const fresh = await finish(manager, wire, spawn({ taskKey, cwd: undefined }));
      const fp = computeAuthFingerprint(env);
      assert.equal(fresh.authFingerprint, fp);
      assert.equal(store.get(taskKey).authFingerprint, fp);
      assert.equal(wire.threads.get(fresh.threadId).owner, wire.account);
      if (change !== 'shutdown') assert.equal(fresh.authReloaded, true);
    }, FAST);
  }
});

async function pauseRoot(manager, spawn, cwd, params = {}) {
  const entered = Promise.withResolvers();
  const released = Promise.withResolvers();
  manager.resolveDefaultCwd = () => {
    manager.resolveDefaultCwd = () => cwd;
    entered.resolve();
    return released.promise;
  };
  const owner = spawn({ ...params, cwd: undefined });
  await entered.promise;
  return () => {
    released.resolve(cwd);
    return owner;
  };
}

for (const route of ['explicit cwd', 'doctor then implicit cwd']) {
  test('cold deferred auth blocks ' + route + ' during a pending root lookup', () =>
    fixture(async ({ manager, wire, spawn, store, cwd }) => {
      const taskKey = 'root-owner';
      const release = await pauseRoot(manager, spawn, cwd, { taskKey });
      const fpB = wire.writeAuth('B');
      const attempts = [];
      let rootResult;
      try {
        if (route === 'explicit cwd') {
          attempts.push(await spawn({ cwd, mode: 'ro', taskKey: 'intervening' }));
        } else {
          attempts.push(await manager.doctor());
          attempts.push(await spawn({ cwd: undefined, taskKey: 'intervening' }));
        }
      } finally {
        rootResult = await release();
      }
      assert.equal(wire.processStarts, 0);
      assert.equal(wire.calls('thread/start').length, 0);
      assert.equal(wire.calls('turn/start').length, 0);
      for (const result of attempts) {
        fails(result, 'AUTH_RELOAD_DEFERRED');
        assert.equal(result.activeAgents, 1);
        assert.equal(result.authReloaded, false);
        assert.equal(result.authReloadDeferred, true);
      }
      fails(rootResult, 'AUTH_RELOAD_DEFERRED');
      assert.equal(manager._pendingOperations.size, 0);
      assert.equal(store.get(taskKey), null);
      assert.equal(store.get('intervening'), null);

      const retry = await finish(manager, wire, spawn({ taskKey, cwd: undefined }));
      assert.equal(wire.processStarts, 1);
      assert.equal(wire.threads.get(retry.threadId).owner, 'B');
      assert.equal(retry.authFingerprint, fpB);
      assert.equal(store.get(taskKey).authFingerprint, fpB);
    }, FAST));
}

test('a stopped client cannot restart with a deferred binding for resume, fork or follow-up', () =>
  fixture(async ({ manager, wire, spawn, cwd }) => {
    const { threadId, agentId } = await finish(manager, wire, spawn());
    wire.current.finish();
    const release = await pauseRoot(manager, spawn, cwd);
    wire.writeAuth('B');
    const count = wire.requests.length;
    try {
      fails(await spawn({ threadId }), 'AUTH_RELOAD_DEFERRED');
      fails(await manager.forkAgent({ sourceAgentId: agentId, prompt: 'fork' }), 'AUTH_RELOAD_DEFERRED');
      fails(await manager.followupAgent({ agentId, prompt: 'continue' }), 'AUTH_RELOAD_DEFERRED');
      assert.equal(wire.requests.length, count);
    } finally {
      fails(await release(), 'AUTH_RELOAD_DEFERRED');
    }
    assert.equal(manager._pendingOperations.size, 0);
  }, FAST));

test('a running process that failed initialization cannot serve a deferred account', () =>
  fixture(async ({ manager, wire, spawn, cwd }) => {
    wire.next('initialize', req => { req.error = fault('initialization failed'); });
    await assert.rejects(manager.doctor(), /initialization failed/);
    assert.equal(manager.client.isRunning(), true);
    const release = await pauseRoot(manager, spawn, cwd);
    const fpB = wire.writeAuth('B');
    try {
      const diagnosis = await manager.doctor();
      assert.equal(wire.processStarts, 1, 'deferred doctor must not retry initialization');
      fails(diagnosis, 'AUTH_RELOAD_DEFERRED');
      fails(await spawn(), 'AUTH_RELOAD_DEFERRED');
      assert.equal(wire.calls('thread/start').length, 0);
    } finally {
      fails(await release(), 'AUTH_RELOAD_DEFERRED');
    }
    const retry = await finish(manager, wire, spawn());
    assert.equal(wire.threads.get(retry.threadId).owner, 'B');
    assert.equal(retry.authFingerprint, fpB);
    assert.equal(wire.processStarts, 2);
  }, FAST));

test('a switch during cold initialization cannot publish a reusable stale generation', async () => {
  for (const route of ['doctor', 'spawn']) {
    await fixture(async ({ manager, wire, spawn, cwd }) => {
      const release = await pauseRoot(manager, spawn, cwd);
      const gate = wire.gate('initialize');
      const starting = route === 'doctor' ? manager.doctor() : spawn();
      await gate.entered;
      const fpB = wire.writeAuth('B');
      gate.release();
      try {
        fails(await starting, 'AUTH_RELOAD_DEFERRED');
        fails(await manager.doctor(), 'AUTH_RELOAD_DEFERRED');
        fails(await spawn(), 'AUTH_RELOAD_DEFERRED');
        assert.equal(wire.processStarts, 1);
        assert.equal(wire.calls('thread/start').length, 0);
      } finally {
        fails(await release(), 'AUTH_RELOAD_DEFERRED');
      }
      const retry = await finish(manager, wire, spawn());
      assert.equal(retry.authFingerprint, fpB);
      assert.equal(wire.threads.get(retry.threadId).owner, 'B');
      assert.equal(wire.processStarts, 2);
    }, FAST);
  }
});

test('a completed reload remains visible when a later root lookup detects drift', () =>
  fixture(async ({ manager, wire, spawn, cwd }) => {
    const release = await pauseRoot(manager, spawn, cwd, { reloadAuth: true });
    wire.writeAuth('B');
    const result = await release();
    fails(result, 'AUTH_RELOAD_DEFERRED');
    assert.equal(result.authReloaded, true);
    assert.equal(wire.calls('thread/start').length, 0);
  }, FAST));

test('deferred diagnosis loses its binding if the live client exits during the auth RPC', () =>
  fixture(async ({ manager, wire, spawn }) => {
    ok(await spawn());
    wire.writeAuth('B');
    const gate = wire.gate('getAuthStatus');
    const diagnosis = manager.doctor();
    const { child } = await gate.entered;
    child.finish();
    gate.release();
    const result = await diagnosis;
    fails(result, 'AUTH_RELOAD_DEFERRED');
    assert.equal(result.authReloadDeferred, true);
    assert.equal(wire.processStarts, 1);
  }, FAST));

test('cold admission rechecks metadata and invalidation after sync before starting a client', async () => {
  for (const change of ['disk', 'invalidate']) {
    await fixture(async ({ manager, wire, spawn, env }) => {
      const sync = manager._syncAuthState.bind(manager);
      manager._syncAuthState = async options => {
        const result = await sync(options);
        manager._syncAuthState = sync;
        assert.equal(result.deferred, false);
        if (change === 'disk') wire.writeAuth('B');
        else manager._invalidateAuth();
        return result;
      };
      fails(await spawn(), 'AUTH_RELOAD_DEFERRED');
      assert.equal(wire.processStarts, 0);
      assert.equal(manager._pendingOperations.size, 0);
      const retry = await finish(manager, wire, spawn());
      assert.equal(retry.authFingerprint, computeAuthFingerprint(env));
      assert.equal(wire.processStarts, 1);
    }, FAST);
  }
});

test('shutdown prevents a queued steering RPC from writing after agent closure', () =>
  fixture(async ({ manager, wire, spawn }) => {
    const { agentId } = ok(await spawn());
    const client = manager.client;
    const steer = manager.steerAgent({ agentId, message: 'queued' });
    const closed = manager.shutdown();
    const [result, shutdown] = await Promise.allSettled([steer, closed]);
    assert.equal(shutdown.status, 'fulfilled');
    assert.equal(result.status, 'rejected');
    assert.equal(client.isRunning(), false);
    assert.equal(wire.calls('turn/steer').length, 0);
    assert.equal(manager.agents.get(agentId).events.at(-1).type, 'agent_closed');
  }));

test('idle shutdown releases its promise before the next start and shutdown', () =>
  fixture(async ({ manager, wire }) => {
    assert.equal((await manager.shutdown()).method, 'none');
    catalog(await manager.doctor());
    const client = manager.client;
    assert.equal(client.isRunning(), true);
    await manager.shutdown();
    assert.equal(client.isRunning(), false);
    catalog(await manager.doctor());
    assert.equal(wire.processStarts, 2);
  }));

test('malformed model records cannot poison discovery or subsequent selection', async () => {
  for (const bad of [null, {}, { id: 7 }, { model: ASTRA, supportedReasoningEfforts: 'low' },
    { id: ASTRA, supportedReasoningEfforts: [null] }, { id: ASTRA, supportedReasoningEfforts: [{}] },
    { id: ' ' + ASTRA, model: ASTRA }, { id: ASTRA, model: '--invalid' }, { model: 'bad id' },
    { model: ASTRA, supportedReasoningEfforts: ['max '] },
    { model: ASTRA, supportedReasoningEfforts: [{ reasoningEffort: 'not/valid' }] },
    { model: ASTRA, defaultReasoningEffort: ' low' }]) {
    await fixture(async ({ manager, wire, spawn }) => {
      wire.list = () => ({ data: [model(ASTRA), bad], nextCursor: null });
      catalog(await manager.doctor(), []);
      assert.equal(manager.cachedModels, null);
      wire.list = () => page();
      await finish(manager, wire, spawn());
      catalog(await manager.doctor());
      assert.equal(wire.lists.length, 2);
    }, FAST);
  }
});

test('concurrent model requests wait for initialization and pagination never reopens a closed child', () =>
  fixture(async ({ manager, wire }) => {
    const gate = wire.gate('initialize');
    const doctor = manager.doctor();
    await gate.entered;
    const client = manager.client;
    const listing = client.listModels();
    await nextEventLoopTurn();
    assert.equal(wire.lists.length, 0);
    gate.release();
    assert.equal((await listing).length, IDS.length);
    catalog(await doctor);
    const count = wire.lists.length;
    wire.list = () => {
      // The first response resolves before the next page can be dispatched.
      queueMicrotask(() => client.close());
      return page([ASTRA], 'more');
    };
    await assert.rejects(client.listModels(), /closed|changed|stopped/i);
    assert.equal(wire.lists.length, count + 1);
    assert.equal(wire.processStarts, 1);
  }));

test('RPC input failures settle pending requests and failed server replies stay handled', () =>
  fixture(async ({ manager, wire }) => {
    await manager.doctor();
    const client = manager.client;
    const gate = wire.gate('model/list');
    const waiting = client.listModels();
    await gate.entered;
    const rejection = assert.rejects(waiting, /stdin/);
    wire.current.expectedInputFailure = new Error('password=' + TOKEN_MARKER);
    wire.current.stdin.emit('error', wire.current.expectedInputFailure);
    await rejection;
    gate.release();
    assert.equal(client.pending.size, 0);
    assert.ok(!JSON.stringify(client.getDiagnostics()).includes(TOKEN_MARKER));
    assert.equal(client.isRunning(), false);
    catalog(await manager.doctor());
    assert.equal(wire.processStarts, 2);
    client.setServerRequestHandler(async () => { throw new Error('handler failure'); });
    client.respondError = () => { throw new Error('reply failed password=' + TOKEN_MARKER); };
    wire.current.send({ id: 'rpc-request', method: 'unknown' });
    await nextEventLoopTurn();
    const tail = client.getDiagnostics().stderrTail.join('\n');
    assert.match(tail, /reply failed/);
    assert.ok(!tail.includes(TOKEN_MARKER));
  }));

test('5.2 incomplete model catalogs cannot be reused on the next discovery', async () => {
  for (const invalid of [() => page([ASTRA], 'repeated'), (_, n) => page([ASTRA], String(n)),
    () => page(Array(1001).fill(ASTRA))]) {
    await fixture(async ({ manager, wire }) => {
      wire.list = invalid;
      catalog(await manager.doctor(), []);
      wire.list = () => page();
      catalog(await manager.doctor());
    }, FAST);
  }
});

test('5.2 a pending MCP root lookup reserves the task key and never displaces persisted cwd', () =>
  fixture(async ({ manager, wire, spawn, cwd, env }) => {
    const entered = Promise.withResolvers();
    const released = Promise.withResolvers();
    manager.resolveDefaultCwd = () => {
      entered.resolve();
      return released.promise;
    };
    const taskKey = 'pending-root';
    const initial = spawn({ taskKey, cwd: undefined });
    await entered.promise;
    try {
      fails(await spawn({ taskKey }), 'TASK_BUSY');
      assert.equal(wire.calls('thread/start').length, 0);
    } finally {
      released.resolve(cwd);
    }
    const agent = await finish(manager, wire, initial);
    manager.resolveDefaultCwd = () => assert.fail('existing thread must not query roots');
    const resumed = await finish(manager, wire, manager.followupAgent({ taskKey, prompt: 'continue' }));
    assert.equal(resumed.threadId, agent.threadId);
    fails(await manager.followupAgent({ taskKey, cwd: null, prompt: 'invalid' }), 'INVALID_CWD');
    fails(await manager.forkAgent({ sourceTaskKey: taskKey, cwd: null }), 'INVALID_CWD');
    fails(await spawn({ taskKey, cwd: null }), 'INVALID_CWD');
    const other = new GptAgentManager({ env: { ...env, GPT_BRIDGE_DEFAULT_CWD: env.CODEX_HOME } });
    try {
      fails(await other.spawnAgent({ prompt: 'new' }), 'FORBIDDEN_CWD');
    } finally {
      await other.shutdown();
    }
  }));

test('5.2 raw RPC errors classify before masking without exposing message or data', () =>
  fixture(async ({ manager, wire, spawn }) => {
    const failure = req => {
      req.error = { ...fault('password=UsageLimitExceeded'), data: { retry_after_sec: 0, message: 'password=' + TOKEN_MARKER } };
    };
    await manager.doctor();
    wire.next('thread/start', failure);
    await assert.rejects(manager.client.startThread({}), err => {
      assert.match(err.message, /REDACTED/);
      assert.ok(!JSON.stringify(err).includes(TOKEN_MARKER));
      return true;
    });
    wire.next('turn/start', failure);
    const result = await spawn();
    fails(result, 'QUOTA_EXHAUSTED');
    assert.match(result.error, /REDACTED/);
    assert.equal(result.retryAfterSec, 0);
  }));

test('5.2 start failures, rollover and split diagnostic lines are masked at manager boundaries', () =>
  fixture(async ({ manager, wire, spawn, store }) => {
    const secret = 'private-test-value';
    const failure = req => { req.error = fault('backend password=' + secret); };
    wire.next('thread/start', failure);
    const start = await spawn();
    fails(start, 'THREAD_START_FAILED');
    assert.match(start.error, /REDACTED/);
    wire.current.stderr.write('password=priv');
    wire.current.stderr.write('ate-test-value\n"password":\n  "' + secret + '"\n');
    wire.current.stderr.write('-----BEGIN PRIVATE KEY-----\n' + secret + '\n-----END PRIVATE KEY-----\n');
    wire.current.stdout.write('-----BEGIN PRIVATE KEY-----\n' + secret + '\n');
    wire.current.stderr.write('independent stream\n');
    wire.current.stdout.write('-----END PRIVATE KEY-----\n');
    const tail = manager.client.getDiagnostics().stderrTail.join('\n');
    assert.match(tail, /independent stream/);
    assert.match(tail, /non-json stdout.*REDACTED_PRIVATE_KEY/);
    assert.match(tail, /REDACTED_PRIVATE_KEY/);
    assert.ok(!tail.includes(secret));
    const taskKey = 'masked-start';
    const parent = await finish(manager, wire, spawn({ taskKey }));
    wire.next('turn/start', failure);
    const prompt = 'a'.repeat(15928) + '\n-----BEGIN PRIVATE KEY-----\n' + secret.repeat(10) + '\n-----END PRIVATE KEY-----';
    const turn = await manager.followupAgent({ agentId: parent.agentId, prompt });
    fails(turn, 'TURN_START_FAILED');
    assert.match(turn.error, /REDACTED/);
    assert.ok(promptOf(wire.calls('turn/start').at(-1)).includes(secret));
    const saved = store.getCheckpointByThreadId(parent.threadId);
    assert.equal(saved.interruptedPromptTruncated, true);
    assert.ok(!saved.interruptedPrompt.includes(secret));
    wire.writeAuth('B');
    wire.next('thread/start', failure);
    const rolled = await spawn({ taskKey });
    fails(rolled, 'ROLLOVER_FAILED');
    assert.match(rolled.error, /REDACTED/);
    assert.ok(!JSON.stringify(rolled).includes(secret));
    await assertRolloverFailure(manager, parent.agentId);
  }));

async function assertRolloverFailure(manager, agentId) {
  const current = manager.getResult({ agentId });
  const { agentsSummary: [summary] } = await manager.waitAgents({ agentIds: [agentId], timeoutMs: 0 });
  for (const result of [summary, current, current.structured]) {
    assert.equal(result.errorCode, 'ROLLOVER_FAILED');
    assert.equal(result.quotaExhausted, false);
    assert.equal(result.retryAfterSec, null);
    assert.equal(result.quotaResetsAt, null);
  }
  assert.equal(current.state, 'failed');
  assert.equal(summary.state, 'failed');
  assert.equal(current.structured.error, summary.lastError);
  assert.match(summary.lastError, /REDACTED/);
}

test('5.2 followup rollover rejection preserves the agent identity and reports a failed state', () =>
  fixture(async ({ manager, spawn, wire }) => {
    const taskKey = 'rejected-followup';
    const { agentId, threadId, turnId } = ok(await spawn({ taskKey }));
    const resetsAt = '2026-12-24T09:00:00Z';
    wire.notify('error', { threadId, willRetry: false,
      error: { message: 'UsageLimitExceeded', retry_after_sec: 0, resets_at: resetsAt } });
    wire.complete(threadId, 'failed');
    assert.equal(manager.getResult({ agentId }).quotaExhausted, true);
    wire.writeAuth('B');
    wire.next('thread/start', req => { req.error = fault('password=' + TOKEN_MARKER); });
    const result = await manager.followupAgent({ agentId, prompt: 'Continue' });
    fails(result, 'ROLLOVER_FAILED');
    assert.equal(result.agentId, agentId);
    assert.equal(result.threadId, threadId);
    assert.equal(result.taskKey, taskKey);
    const current = manager.getResult({ agentId });
    assert.equal(current.state, 'failed');
    assert.match(current.structured.error, /REDACTED/);
    assert.ok(!JSON.stringify(result).includes(TOKEN_MARKER));
    await assertRolloverFailure(manager, agentId);
    const original = ok(manager.getResult({ agentId, turnId }));
    assert.equal(original.errorCode, 'QUOTA_EXHAUSTED');
    assert.equal(original.quotaExhausted, true);
    assert.equal(original.structured.errorCode, 'QUOTA_EXHAUSTED');
    assert.equal(original.structured.quotaExhausted, true);
    assert.match(original.structured.error, /UsageLimitExceeded/);
    for (const report of [original, original.structured]) {
      assert.equal(report.retryAfterSec, 0);
      assert.equal(Date.parse(report.quotaResetsAt), Date.parse(resetsAt));
    }
    const retried = await finish(manager, wire, manager.followupAgent({ agentId, prompt: 'Retry' }));
    assert.notEqual(retried.threadId, threadId);
    const previous = manager.getResult({ agentId, turnId });
    assert.equal(previous.errorCode, 'QUOTA_EXHAUSTED');
    assert.equal(previous.quotaExhausted, true);
  }));

// Force-drain ordering, continuation and thread-level model synchronization.
test('T32: active work defers diagnosis and rejects explicit reloads on spawn, fork and follow-up', () =>
  fixture(async ({ manager, wire, spawn }) => {
    const parent = await finish(manager, wire, spawn());
    const active = ok(await spawn());
    const fpB = wire.writeAuth('B');
    const deferred = ok(await manager.doctor({ reloadAuth: true }));
    assert.equal(deferred.auth.authFingerprint, active.authFingerprint);
    assert.equal(deferred.auth.pendingAuthFingerprint, fpB);
    assert.equal(deferred.auth.authReloadDeferred, true);
    assert.deepEqual(wire.authChecks.at(-1), { includeToken: false, refreshToken: false });
    const count = wire.requests.length;
    const explicit = { reloadAuth: true, prompt: 'require current auth' };
    fails(await spawn(explicit), 'AUTH_RELOAD_DEFERRED');
    fails(await manager.forkAgent({ ...explicit, sourceAgentId: parent.agentId }), 'AUTH_RELOAD_DEFERRED');
    fails(await manager.followupAgent({ ...explicit, agentId: parent.agentId }), 'AUTH_RELOAD_DEFERRED');
    assert.equal(wire.requests.length, count, 'Deferred explicit calls must not dispatch work');
    await finish(manager, wire, active);
    const next = await expectReload(manager, wire);
    assert.equal(next.auth.authFingerprint, fpB);
  }));

test('T33: force reload times out while thread/start is pending and succeeds after release', () =>
  fixture(async ({ manager, wire, spawn }) => {
    const gate = wire.gate('thread/start');
    const pending = spawn();
    const { child } = await gate.entered;
    const busy = await manager.doctor(FORCE);
    fails(busy, 'AUTH_RELOAD_BUSY');
    assert.equal(child.exitCode, null);
    assert.equal(wire.calls('turn/interrupt').length, 0);
    assert.equal(wire.processStarts, 1);
    gate.release();
    await finish(manager, wire, pending);
    const next = ok(await manager.doctor(FORCE));
    assert.equal(next.auth.authReloaded, true);
    assert.equal(wire.processStarts, 2);
  }, { forceReloadDrainTimeoutMs: 40 }));

test('T34: force reload saves the interrupted prompt before interrupt and supports promptless continuation', () =>
  fixture(async ({ manager, wire, store, spawn }) => {
    const taskKey = 'resume-pre-interrupt';
    const prompt = 'Keep the unfinished regression analysis';
    const a = ok(await spawn({ taskKey, prompt }));
    let saved;
    const gate = wire.gate('turn/interrupt', () => { saved = store.getCheckpointByThreadId(a.threadId); });
    const pending = manager.doctor(FORCE);
    const request = await gate.entered;
    assert.equal(request.params.threadId, a.threadId);
    assert.equal(request.params.turnId, a.turnId);
    assert.equal(saved?.lastState, 'interrupted', 'Checkpoint must already exist at RPC receipt');
    assert.equal(saved.lastErrorCode, 'AUTH_RELOAD_INTERRUPTED');
    assert.equal(saved.interruptedPrompt, prompt);
    assert.equal(request.child.exitCode, null);
    gate.release();
    assert.equal(ok(await pending).auth.authReloaded, true);
    const recovered = await finish(manager, wire, manager.followupAgent({ taskKey }));
    assert.equal(recovered.resumedFromCheckpoint, true);
    assert.equal(recovered.threadId, a.threadId);
    assert.ok(promptOf(wire.calls('turn/start').at(-1)).includes(prompt));
  }));

test('T35: three idle doctors observe one restart, one B fingerprint and the same new catalog', () =>
  fixture(async ({ manager, wire }) => {
    wire.list = ({ child }) => page(['model-' + child.account]);
    catalog(await manager.doctor(), ['model-A']);
    const fpB = wire.writeAuth('B');
    const docs = await Promise.all([manager.doctor(), manager.doctor(), manager.doctor()]);
    for (const doc of docs) {
      catalog(doc, ['model-B']);
      assert.equal(doc.auth.authFingerprint, fpB);
    }
    assert.equal(wire.processStarts, 2);
    assert.equal(wire.authChecks.filter(check => check.refreshToken).length, 1);
    assert.equal(docs.filter(doc => doc.auth.authReloaded).length, 1);
  }));

test('T36: end-to-end fork, rotation, follow-up, actual switch, rollover, inspection and close preserve privacy', () =>
  fixture(async ({ manager, wire, store, spawn }) => {
    catalog(await manager.doctor());
    const parent = await finish(manager, wire, spawn({ taskKey: 'parent' }));
    const branch = await finish(manager, wire, manager.forkAgent({
      sourceAgentId: parent.agentId, taskKey: 'branch', prompt: 'inspect evidence',
    }));
    assert.equal(branch.parentThreadId, parent.threadId);
    await refresh(manager, wire, 'after-list');
    const same = ok(manager.getResult({ agentId: branch.agentId })).structured.checkpoint.sameAccount;
    const followed = await finish(manager, wire, manager.followupAgent({ agentId: branch.agentId, prompt: 'verify' }));
    assert.equal(followed.rolledOver, false);
    assert.equal(followed.threadId, branch.threadId);
    const fpB = wire.writeAuth('B');
    const switched = await expectReload(manager, wire);
    assert.equal(switched.auth.authFingerprint, fpB);
    const previous = ok(manager.getResult({ agentId: branch.agentId })).structured.checkpoint;
    assert.equal(previous.sameAccount, false);
    const next = await finish(manager, wire, manager.followupAgent({ agentId: branch.agentId, prompt: 'roll over' }));
    assert.equal(next.rolledOver, true);
    assert.equal(next.rolloverReason, 'account_switch_resume_failed');
    assert.equal(next.previousThreadId, branch.threadId);
    assert.notEqual(next.threadId, branch.threadId);
    const result = ok(manager.getResult({ agentId: next.agentId }));
    const list = ok(manager.listAgents());
    const bound = list.agents.find(agent => agent.agentId === next.agentId);
    const cp = list.checkpoints.find(entry => entry.threadId === next.threadId);
    for (const record of [result, bound, cp, result.structured.checkpoint]) {
      assert.equal(record.previousThreadId, branch.threadId);
      assert.equal(record.threadId, next.threadId);
      assert.equal(record.authFingerprint, fpB);
    }
    assert.equal(cp.sameAccount, true);
    assert.equal(result.structured.checkpoint.sameAccount, true);
    assert.equal(list.checkpoints.find(entry => entry.threadId === parent.threadId).sameAccount, false);
    assert.equal(store.get('branch').threadId, next.threadId);
    for (const agentId of [next.agentId, parent.agentId]) ok(await manager.closeAgent({ agentId }));
    assert.equal(ok(manager.listAgents()).agents.length, 0);
    await manager.shutdown();
    assert.equal(wire.current.exitCode, 0);
    assert.ok(wire.authChecks.length >= 3);
    for (const check of wire.authChecks) assert.equal(check.includeToken, false);
    assert.equal(fs.readFileSync(store.storePath, 'utf8').includes(TOKEN_MARKER), false);
    assert.equal(same, true, 'The controlled A to A1 rotation preserves checkpoint continuity');
    assert.equal(wire.processStarts, 3, 'Only the explicit rotation and the external switch restart the process');
  }));

test('T37: #407 prompted fork pins known parent model and cold raw fork repairs mismatched server default', () =>
  fixture(async ({ manager, wire, spawn, makeManager, env, cwd }) => {
    const parent = await finish(manager, wire, spawn({ reasoningEffort: 'ultra' }));
    const turns = [];
    for (const serverModel of [ASTRA, RETIRED]) {
      wire.next('thread/fork', req => { req.serverModel = serverModel; });
      const child = await finish(manager, wire, manager.forkAgent({
        sourceThreadId: parent.threadId, prompt: 'fork without a model override',
      }));
      assert.equal(child.model, ASTRA);
      assert.equal(child.reasoningEffort, 'ultra');
      assert.equal(wire.calls('thread/fork').at(-1).params.model ?? null, ASTRA);
      const { params } = wire.calls('turn/start').at(-1);
      assert.equal(params.threadId, child.threadId);
      assert.equal(params.effort, 'ultra');
      turns.push(params.model ?? null);
    }
    assert.deepEqual(turns, [null, ASTRA], 'Preserve prefix reuse on match and repair the retired fork default on mismatch');

    // Cold manager with fresh stateDir (no local metadata for sourceThreadId):
    // thread/fork sends params.model === null, and when server returns RETIRED, turn/start sends explicit ASTRA.
    const coldStateDir = path.join(path.dirname(env.GPT_BRIDGE_STATE_DIR), 'cold-state-t37');
    fs.mkdirSync(coldStateDir, { recursive: true });
    const coldEnv = { ...env, GPT_BRIDGE_STATE_DIR: coldStateDir, GPT_BRIDGE_BALANCED_MODEL: ASTRA };
    const coldStore = new TaskStore({ env: coldEnv });
    const coldManager = makeManager({ env: coldEnv, taskStore: coldStore });
    wire.next('thread/fork', req => { req.serverModel = RETIRED; });
    const coldChild = await finish(coldManager, wire, coldManager.forkAgent({
      sourceThreadId: parent.threadId, cwd, mode: 'ro', prompt: 'cold raw fork repair',
    }));
    assert.equal(wire.calls('thread/fork').at(-1).params.model ?? null, null);
    assert.equal(coldChild.model, ASTRA);
    assert.equal(wire.calls('turn/start').at(-1).params.model, ASTRA);
  }));

test('T38: #407 promptless fork, failed turns, same-manager rollback, closed reopen and cross-restart resumes preserve effort and repair model', () =>
  fixture(async ({ manager, wire, spawn, makeManager }) => {
    const parent = await finish(manager, wire, spawn({ taskKey: 'resume-parent', reasoningEffort: 'ultra' }));
    const task = await finish(manager, wire, spawn({ taskKey: 'resume-other', reasoningEffort: 'ultra' }));
    const retryTask = await finish(manager, wire, spawn({ taskKey: 'resume-retry', reasoningEffort: 'ultra' }));
    const inMemTask = await finish(manager, wire, spawn({ taskKey: 'resume-inmem', reasoningEffort: 'ultra' }));
    const closedTask = await finish(manager, wire, spawn({ taskKey: 'resume-closed', reasoningEffort: 'ultra' }));
    const mismatched = req => { req.serverModel = RETIRED; };
    const observed = {};
    const lastTurn = threadId => {
      const { params } = wire.calls('turn/start').at(-1);
      assert.equal(params.threadId, threadId);
      return { model: params.model ?? null, effort: params.effort };
    };
    const promptlessFork = async () => {
      wire.next('thread/fork', mismatched);
      const child = ok(await manager.forkAgent({ sourceThreadId: parent.threadId }));
      assert.equal(child.turnId, null);
      assert.equal(child.model, ASTRA);
      assert.equal(child.reasoningEffort, 'ultra');
      assert.equal(wire.calls('thread/fork').at(-1).params.model ?? null, ASTRA);
      return child;
    };
    const child = await promptlessFork();
    const follow = agent => manager.followupAgent({ agentId: agent.agentId, prompt: 'continue' });
    await finish(manager, wire, follow(child));
    observed.first = lastTurn(child.threadId);
    await finish(manager, wire, follow(child));
    observed.second = lastTurn(child.threadId);

    const retry = await promptlessFork();
    wire.next('turn/start', req => { req.error = fault('Temporary backend capacity failure'); });
    fails(await follow(retry), 'TURN_START_FAILED');
    observed.failed = lastTurn(retry.threadId);
    await finish(manager, wire, follow(retry));
    observed.retry = lastTurn(retry.threadId);

    // Same-manager in-memory agent: restart -> resume returns RETIRED -> startTurn fails with rollover disabled ->
    // next followup must still send explicit model ASTRA (not overwritten back to pre-restart appliedTurnModel).
    await refresh(manager, wire, 'after-list');
    wire.next('thread/resume', mismatched);
    wire.next('turn/start', req => { req.error = fault('Thread belongs to another account'); });
    fails(await manager.spawnAgent({
      threadId: inMemTask.threadId, prompt: 'fail rollback', allowAccountRollover: false,
    }), 'ACCOUNT_ROLLOVER_DISABLED');
    await finish(manager, wire, manager.followupAgent({ agentId: inMemTask.agentId, prompt: 'after rollback' }));
    observed.inMemRollback = lastTurn(inMemTask.threadId);

    // Same-manager closed agent reopen omitting model pins known ASTRA on thread/resume and repairs retired model.
    ok(await manager.closeAgent({ agentId: closedTask.agentId, forgetTask: false }));
    wire.next('thread/resume', mismatched);
    const reopened = await finish(manager, wire, manager.followupAgent({ taskKey: closedTask.taskKey, prompt: 'reopen closed' }));
    assert.equal(wire.calls('thread/resume').at(-1).params.model ?? null, ASTRA);
    assert.equal(reopened.reasoningEffort, 'ultra');
    observed.closedReopen = lastTurn(closedTask.threadId);

    await manager.shutdown();
    const restarted = makeManager();
    for (const [kind, source] of [['byThread', parent], ['byTask', task]]) {
      wire.next('thread/resume', mismatched);
      const operation = kind === 'byThread'
        ? restarted.spawnAgent({ threadId: source.threadId, prompt: 'restore thread' })
        : restarted.followupAgent({ taskKey: source.taskKey, prompt: 'restore binding' });
      const resumed = await finish(restarted, wire, operation);
      assert.equal(resumed.resumed, true);
      assert.equal(resumed.model, ASTRA);
      assert.equal(resumed.reasoningEffort, 'ultra');
      assert.equal(resumed.threadId, source.threadId);
      const rpc = wire.calls('thread/resume').at(-1);
      assert.equal(rpc.params.threadId, source.threadId);
      assert.equal(rpc.params.model ?? null, ASTRA);
      observed[kind] = lastTurn(source.threadId);
      // Second turn converges back to model: null while keeping ultra effort.
      await finish(restarted, wire, restarted.followupAgent({ agentId: resumed.agentId, prompt: 'second turn' }));
      observed[kind + 'Second'] = lastTurn(source.threadId);
    }
    wire.next('thread/resume', mismatched);
    wire.next('turn/start', req => { req.error = fault('Temporary backend capacity failure'); });
    const rejected = await restarted.spawnAgent({ threadId: retryTask.threadId, prompt: 'retry on restart' });
    fails(rejected, 'TURN_START_FAILED');
    assert.equal(wire.calls('thread/resume').at(-1).params.model ?? null, ASTRA);
    observed.failedResume = lastTurn(retryTask.threadId);
    await finish(restarted, wire, restarted.followupAgent({ agentId: rejected.agentId, prompt: 'retry' }));
    observed.retryResume = lastTurn(retryTask.threadId);
    assert.deepEqual(observed, {
      first: { model: ASTRA, effort: 'ultra' },
      second: { model: null, effort: 'ultra' },
      failed: { model: ASTRA, effort: 'ultra' },
      retry: { model: ASTRA, effort: 'ultra' },
      inMemRollback: { model: ASTRA, effort: 'ultra' },
      closedReopen: { model: ASTRA, effort: 'ultra' },
      byThread: { model: ASTRA, effort: 'ultra' },
      byThreadSecond: { model: null, effort: 'ultra' },
      byTask: { model: ASTRA, effort: 'ultra' },
      byTaskSecond: { model: null, effort: 'ultra' },
      failedResume: { model: ASTRA, effort: 'ultra' },
      retryResume: { model: ASTRA, effort: 'ultra' },
    });
  }));

// Hardening regressions T39-T43 (Wave 4 Dual-Purple verified invariants).
test('T39: Bug1+Bug2 coupling — +56ms trailing account/updated during 80ms cold-catalog backoff recovers full 4 models without reload loop', t =>
  fixture(async ({ manager, wire }) => {
    ok(await manager.doctor());
    let reloadListCalls = 0;
    wire.list = ({ child }) => {
      if (child.index < 2) return page();
      reloadListCalls += 1;
      return reloadListCalls === 1 ? page([]) : page();
    };
    await nextEventLoopTurn();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const delivered = wire.rotateNext({ delayMs: 56 });
      const pending = manager.doctor({ reloadAuth: true });
      await nextEventLoopTurn();
      // +56ms: trailing self-refresh notification arrives mid-80ms catalog backoff.
      t.mock.timers.tick(56);
      await delivered;
      await nextEventLoopTurn();
      // +24ms (80ms total): retry #2 runs and returns full 4 models.
      t.mock.timers.tick(24);
      await nextEventLoopTurn();
      const doc = ok(await pending);
      assert.equal(doc.auth.authReloaded, true);
      catalog(doc, IDS);
      assert.equal(reloadListCalls, 2);
      const idle = ok(await manager.doctor());
      assert.equal(idle.auth.authReloaded, false);
      catalog(idle, IDS);
      assert.equal(wire.processStarts, 2);
    } finally {
      t.mock.timers.reset();
    }
  }));

test('T40: SEC-01/SEC-02/CR-05 — startThread/rollover retired/whitespace model, fork mode bidirectional fail-closed, and effort precedence', () =>
  fixture(async ({ manager, wire, spawn, makeManager, cwd }) => {
    // 1) SEC-01: thread/start returning RETIRED must NOT be masked by || resolved.model.
    wire.next('thread/start', req => { req.serverModel = RETIRED; });
    const startedRetired = await finish(manager, wire, spawn({ taskKey: 'sec01-retired', reasoningEffort: 'ultra' }));
    assert.equal(wire.calls('turn/start').at(-1).params.model, ASTRA);

    // 2) SEC-01 whitespace shadow: thread.model = "   " must NOT shadow valid top-level res.model.
    wire.next('thread/start', req => { req.threadModel = '   '; req.topModel = ASTRA; });
    await finish(manager, wire, spawn({ taskKey: 'sec01-blank-fallback' }));
    assert.equal(wire.calls('turn/start').at(-1).params.model ?? null, null);

    // 3) SEC-01 both blank -> null -> explicit turn/start model.
    wire.next('thread/start', req => { req.threadModel = '   '; req.topModel = ''; });
    await finish(manager, wire, spawn({ taskKey: 'sec01-both-blank' }));
    assert.equal(wire.calls('turn/start').at(-1).params.model, ASTRA);

    // 4) SEC-02: forkAgent from ro parent omitting mode when server returns workspaceWrite stays ro & sends readOnly sandboxPolicy.
    wire.next('thread/fork', req => {
      req.serverSandbox = { type: 'workspaceWrite' };
      req.serverEffort = 'high';
    });
    const forkedFromRo = await finish(manager, wire, manager.forkAgent({
      sourceAgentId: startedRetired.agentId, prompt: 'stay read-only',
    }));
    assert.equal(forkedFromRo.mode, 'ro');
    assert.equal(forkedFromRo.reasoningEffort, 'ultra');
    assert.equal(wire.calls('turn/start').at(-1).params.sandboxPolicy?.type, 'readOnly');

    // 5) SEC-02 cross-restart checkpoint-only sourceThreadId fork (no savedSourceTask) stays ro.
    const cpOnlyParent = await finish(manager, wire, spawn({ mode: 'ro', reasoningEffort: 'ultra' }));
    await manager.shutdown();
    const restarted = makeManager();
    wire.next('thread/fork', req => { req.serverSandbox = { type: 'dangerFullAccess' }; });
    const cpFork = await finish(restarted, wire, restarted.forkAgent({
      sourceThreadId: cpOnlyParent.threadId, prompt: 'checkpoint ro fork',
    }));
    assert.equal(cpFork.mode, 'ro');
    assert.equal(cpFork.reasoningEffort, 'ultra');
    assert.equal(wire.calls('turn/start').at(-1).params.sandboxPolicy?.type, 'readOnly');

    // 6) SEC-02 bidirectional: rw parent when server returns stricter readOnly respects ro.
    const rwParent = await finish(restarted, wire, restarted.spawnAgent({
      cwd, mode: 'rw', model: ASTRA, reasoningEffort: 'ultra', prompt: 'rw parent',
    }));
    wire.next('thread/fork', req => { req.serverSandbox = { type: 'readOnly' }; });
    const tighterFork = await finish(restarted, wire, restarted.forkAgent({
      sourceAgentId: rwParent.agentId, prompt: 'respect stricter server ro',
    }));
    assert.equal(tighterFork.mode, 'ro');

    // 7) SEC-01 rollover: _rolloverToNewThread receiving RETIRED must send explicit turn model.
    wire.writeAuth('B');
    await expectReload(restarted, wire);
    wire.next('thread/start', req => { req.serverModel = RETIRED; });
    const rolled = await finish(restarted, wire, restarted.followupAgent({
      agentId: rwParent.agentId, prompt: 'rollover retired',
    }));
    assert.equal(rolled.rolledOver, true);
    assert.equal(wire.calls('turn/start').at(-1).params.model, ASTRA);
  }));

test('T41: CR-06/SEC-08/SEC-16 — contested refresh never pollutes lineage, config.toml-only yields afp_cfg_ unknown, and lineage caps at 32', () =>
  fixture(async f => {
    const { manager, wire, env } = f;
    // 1) CR-06: external switch A->B during refresh + auth/updated must NOT pollute lineage.
    const a = await checkpoint(f, 'cr06-alpha');
    const gate = wire.gate('getAuthStatus');
    const contested = manager.doctor({ reloadAuth: true });
    const req1 = await gate.entered;
    wire.writeAuth('B');
    wire.notify('auth/updated', {}, req1.child);
    gate.release();
    ok(await contested);
    const cleanB = await expectReload(manager, wire);
    assert.deepEqual(relations(manager, cleanB, a), [false, false, false, false]);

    // 2) CR-06 disputed beforeFp === afterFp with auth/updated must be unidentifiable (null) until next clean reload.
    const bCp = await checkpoint(f, 'cr06-beta');
    const gate2 = wire.gate('getAuthStatus');
    const disputed = manager.doctor({ reloadAuth: true });
    const req2 = await gate2.entered;
    wire.notify('auth/updated', {}, req2.child);
    gate2.release();
    const disputedDoc = ok(await disputed);
    assert.deepEqual(relations(manager, disputedDoc, bCp), [null, null, null, null]);
    const recoveredB = await expectReload(manager, wire);
    assert.deepEqual(relations(manager, recoveredB, bCp), [true, true, true, true]);

    // 3) SEC-16: lineage cap 32 evicts oldest while preserving newest and recent 31.
    const cps = [bCp];
    for (let i = 0; i < 34; i += 1) {
      await refresh(manager, wire, 'after-list');
      if (i === 0 || i === 33) {
        cps.push(await checkpoint(f, 'cap-' + i));
      }
    }
    const afterCap = ok(await manager.doctor());
    assert.deepEqual(relations(manager, afterCap, bCp), [false, false, false, false], 'Earliest rotated fp evicted past cap 32');
    assert.deepEqual(relations(manager, afterCap, cps.at(-1)), [true, true, true, true], 'Newest fp never evicted');

    // 4) SEC-08: config.toml-only yields afp_cfg_<16hex>, triggers reload on edit, yet is unknown & grants no rotation exemption.
    fs.rmSync(wire.authFile);
    const cfg1 = wire.writeConfig('model = "gpt-6.3-astra"\n');
    assert.match(cfg1, /^afp_cfg_[0-9a-f]{16}$/);
    const cfgDoc1 = await expectReload(manager, wire);
    assert.equal(cfgDoc1.auth.authFingerprint, cfg1);
    const cfgCp = await checkpoint(f, 'cfg-only');
    const cfg2 = wire.writeConfig('model = "gpt-6.2-sol"\n');
    assert.notEqual(cfg2, cfg1);
    assert.match(cfg2, /^afp_cfg_[0-9a-f]{16}$/);
    const cfgDoc2 = await expectReload(manager, wire);
    assert.deepEqual(relations(manager, cfgDoc2, cfgCp), [null, null, null, null]);
    wire.notify('account/updated');
    await expectReload(manager, wire);
    assert.equal(resolveAuthRelation(cfg1, { fingerprint: cfg1, lineage: new Set([cfg1]) }), 'unknown');

    // 5) P1-B: !cleanRefresh fails closed on spawnAgent, forkAgent, and followupAgent (zero business RPCs), then recovers cleanly on next call.
    wire.writeAuth('C');
    await expectReload(manager, wire);
    const parentC = await finish(manager, wire, f.spawn({ taskKey: 'p1b-parent' }));
    const bizCount = () => (
      wire.calls('thread/start').length
      + wire.calls('thread/fork').length
      + wire.calls('thread/resume').length
      + wire.calls('turn/start').length
    );
    for (const [label, runOp] of [
      ['spawn', () => f.spawn({ reloadAuth: true, prompt: 'blocked spawn on tainted refresh' })],
      ['fork', () => manager.forkAgent({ sourceAgentId: parentC.agentId, reloadAuth: true, prompt: 'blocked fork on tainted refresh' })],
      ['followup', () => manager.followupAgent({ agentId: parentC.agentId, reloadAuth: true, prompt: 'blocked followup on tainted refresh' })],
    ]) {
      const beforeBiz = bizCount();
      const gateTainted = wire.gate('getAuthStatus');
      const opPromise = runOp();
      const reqT = await gateTainted.entered;
      wire.notify('auth/updated', {}, reqT.child);
      gateTainted.release();
      const resT = await opPromise;
      fails(resT, 'AUTH_RELOAD_DEFERRED');
      assert.equal(resT.authReloaded, true, label);
      assert.equal(resT.authReloadDeferred, true, label);
      assert.equal(bizCount(), beforeBiz, `${label} must not dispatch business RPCs on tainted refresh`);
      // Next call performs a clean reload and succeeds.
      const recoveredOp = await finish(manager, wire, label === 'spawn'
        ? f.spawn({ prompt: 'clean retry spawn' })
        : (label === 'fork'
          ? manager.forkAgent({ sourceAgentId: parentC.agentId, prompt: 'clean retry fork' })
          : manager.followupAgent({ agentId: parentC.agentId, prompt: 'clean retry followup' })));
      assert.equal(recoveredOp.authReloaded, true, label);
    }
  }));

test('T42: CR-07/SEC-12/H10 — concurrent invalid/dedup/ro spawn does not break settling, public spawn strips _authSync, and B5/prototype/zero-window guards', () =>
  fixture(async ({ manager, wire, spawn, makeManager, cwd }) => {
    ok(await manager.doctor());
    // 1) CR-07: concurrent invalid spawn + ro spawn while doctor reload is settling does not double-fetch or break +56ms settlement.
    const gate = wire.gate('model/list');
    const delivered = wire.rotateNext({ notifyAfterList: true, advanceMs: 56 });
    const reloading = manager.doctor({ reloadAuth: true });
    await gate.entered;
    const invalidSpawn = spawn({ prompt: '' });
    const validRo = spawn({ mode: 'ro', requestId: 'dedup-42' });
    const dupRo = spawn({ mode: 'ro', requestId: 'dedup-42' });
    gate.release();
    const [docRes, invRes, roRes, dupRes] = await Promise.all([reloading, invalidSpawn, validRo, dupRo]);
    await delivered;
    catalog(docRes);
    fails(invRes, 'INVALID_PROMPT');
    ok(roRes);
    assert.equal(ok(dupRes).deduplicated, true);
    await finish(manager, wire, roRes);
    // Settling absorbed +56ms cleanly -> next doctor does NOT reload.
    const idle = ok(await manager.doctor());
    assert.equal(idle.auth.authReloaded, false);
    assert.equal(wire.processStarts, 2);

    // 2) SEC-12: public spawnAgent strips forged _authSync and still runs real auth sync.
    const fpB = wire.writeAuth('B');
    const forgedSpawn = await finish(manager, wire, spawn({
      _authSync: { ok: true, authReloaded: false, deferred: false, authFingerprint: 'afp_0000000000000000' },
    }));
    assert.equal(forgedSpawn.authReloaded, true);
    assert.equal(forgedSpawn.authFingerprint, fpB);

    // 3) H10 + P2-2: resolveAuthRelation strict five-state, malformed afp_bad, & non-Set lineage rejection.
    const validFp = 'afp_0123456789abcdef';
    for (const bad of [null, undefined, '', '   ', ' ' + validFp, validFp + ' ', 'afp_none', 'afp_cfg_0123456789abcdef', 'afp_bad', 'afp_zzzzzzzzzzzzzzzz', 123, true, {}]) {
      assert.equal(resolveAuthRelation(bad, { fingerprint: validFp, lineage: new Set([validFp]) }), 'unknown');
      assert.equal(resolveAuthRelation(validFp, { fingerprint: bad, lineage: new Set([validFp]) }), 'unknown');
    }
    assert.equal(resolveAuthRelation(validFp, { fingerprint: validFp, lineage: new Set([validFp]), identifiable: false }), 'unknown');
    assert.equal(resolveAuthRelation(validFp, { fingerprint: 'afp_fedcba9876543210', lineage: [validFp] }), 'different');
    assert.equal(resolveAuthRelation(validFp, { fingerprint: 'afp_fedcba9876543210', lineage: null }), 'different');

    // 4) P2-1: prototype keys ('toString', 'constructor') in corrupted persisted mode must never pollute strictest-mode merge.
    const protoParent = await finish(manager, wire, spawn({ taskKey: 'proto-parent', mode: 'ro' }));
    const savedProto = manager.taskStore.get('proto-parent');
    manager.taskStore.upsert({ ...savedProto, mode: 'toString' });
    manager.agents.get(protoParent.agentId).mode = 'constructor';
    wire.next('thread/fork', req => { req.serverSandbox = { type: 'readOnly' }; });
    const protoFork = await finish(manager, wire, manager.forkAgent({
      sourceAgentId: protoParent.agentId, cwd, prompt: 'ignore prototype mode keys',
    }));
    assert.equal(protoFork.mode, 'ro');

    // 5) P2-3: refreshSettlementWindowMs: 0 constructs cleanly and settles synchronously without delaying reload.
    const zeroWinMgr = makeManager({ refreshSettlementWindowMs: 0 });
    ok(await zeroWinMgr.doctor());
    wire.rotateNext();
    const zeroReload = ok(await zeroWinMgr.doctor({ reloadAuth: true }));
    assert.equal(zeroReload.auth.authReloaded, true);
    wire.notify('account/updated');
    await expectReload(zeroWinMgr, wire);
  }));

test('T43: CR-08/SEC-21/P1-A — shutdown during force-reload/drain/wait/idle-doctor/ensureReady settles cleanly with APP_SERVER_NOT_RUNNING and recovers', () =>
  fixture(async ({ manager, wire, spawn }) => {
    // 1) Active agent + waitAgents wakes immediately on concurrent shutdown() with exactly ONE agent_closed event.
    const active = ok(await spawn());
    const closedEvents = [];
    manager.on('agent-event', ev => {
      if (ev.agentId === active.agentId && ev.type === 'agent_closed') closedEvents.push(ev);
    });
    const waiting = manager.waitAgents({ agentIds: [active.agentId], timeoutMs: 5000 });
    const startWait = performance.now();
    await Promise.all([manager.shutdown(), manager.shutdown()]);
    const waited = ok(await waiting);
    assert.ok(performance.now() - startWait < 1000, 'waitAgents must wake immediately on shutdown');
    assert.equal(waited.timedOut, false);
    assert.equal(waited.agentsSummary[0].state, 'closed');
    assert.equal(closedEvents.length, 1, 'Must emit agent_closed exactly once even on concurrent shutdown');

    // 2) Recoverable after await shutdown(): fresh doctor succeeds.
    const recovered = ok(await manager.doctor());
    catalog(recovered);
    const startsBefore = wire.processStarts;

    // 3) Shutdown preempting force-reload drain (pending thread/start) settles immediately with APP_SERVER_NOT_RUNNING and spawns zero zombie children.
    const gate = wire.gate('thread/start');
    const pendingSpawn = spawn();
    await gate.entered;
    const reloading = Promise.allSettled([manager.doctor(FORCE)]);
    await nextEventLoopTurn();
    const t0 = performance.now();
    await manager.shutdown();
    const [reloadOutcome] = await within(reloading, 500, 'shutdown-preempted reload');
    assert.ok(performance.now() - t0 < 500, 'shutdown must wake _pendingDrainWaiters without 5s stall');
    assert.equal(reloadOutcome.status, 'fulfilled', reloadOutcome.reason?.message);
    fails(reloadOutcome.value, 'APP_SERVER_NOT_RUNNING');
    assert.equal(wire.processStarts, startsBefore, 'Preempted reload must not respawn a zombie child');
    gate.release();
    await Promise.allSettled([pendingSpawn]);

    // 4) Shutdown preempting getAuthStatus in-flight reload settles fulfilled APP_SERVER_NOT_RUNNING and allows recovery after.
    ok(await manager.doctor());
    const startsMid = wire.processStarts;
    const authGate = wire.gate('getAuthStatus');
    const inFlightReload = Promise.allSettled([manager.doctor({ reloadAuth: true })]);
    await authGate.entered;
    const shutPromise = manager.shutdown();
    authGate.release();
    await shutPromise;
    const [authOutcome] = await within(inFlightReload, 500, 'shutdown-preempted auth refresh');
    assert.equal(authOutcome.status, 'fulfilled', authOutcome.reason?.message);
    fails(authOutcome.value, 'APP_SERVER_NOT_RUNNING');
    assert.equal(wire.processStarts, startsMid + 1);

    // 5) P1-A: idle doctor() preempted during getAuthStatus({ refreshToken: false }) returns fulfilled APP_SERVER_NOT_RUNNING and recovers after.
    ok(await manager.doctor());
    const idleAuthGate = wire.gate('getAuthStatus');
    const idleDoctor = Promise.allSettled([manager.doctor()]);
    const idleAuthReq = await idleAuthGate.entered;
    assert.equal(idleAuthReq.params.refreshToken, false);
    const shutIdle = manager.shutdown();
    idleAuthGate.release();
    await shutIdle;
    const [idleOutcome] = await within(idleDoctor, 500, 'shutdown-preempted idle doctor');
    assert.equal(idleOutcome.status, 'fulfilled', idleOutcome.reason?.message);
    fails(idleOutcome.value, 'APP_SERVER_NOT_RUNNING');

    // 6) P1-A sibling: spawnAgent() preempted during initialize (ensureReady) returns fulfilled APP_SERVER_NOT_RUNNING with zero zombie respawn.
    const initGate = wire.gate('initialize');
    const startsBeforeInit = wire.processStarts;
    const spawnInit = Promise.allSettled([spawn({ prompt: 'preempted during initialize' })]);
    await initGate.entered;
    const shutInit = manager.shutdown();
    initGate.release();
    await shutInit;
    const [spawnOutcome] = await within(spawnInit, 500, 'shutdown-preempted spawn initialize');
    assert.equal(spawnOutcome.status, 'fulfilled', spawnOutcome.reason?.message);
    fails(spawnOutcome.value, 'APP_SERVER_NOT_RUNNING');
    assert.equal(wire.processStarts, startsBeforeInit + 1, 'No zombie child spawned after shutdown');

    const finalDoc = ok(await manager.doctor());
    catalog(finalDoc);
  }, { forceReloadDrainTimeoutMs: 5000 }));

test('T44: LIVE-P0-WRR — absorbs one per-generation workspaceRoutingReady without reload loop while failing closed on duplicates, switches, and unknown reason', () =>
  fixture(async ({ manager, wire, clock, spawn }) => {
    // 1) Pure cold-start doctor() + ephemeral agent: late workspaceRoutingReady does not trigger reload,
    // refreshes catalog on next idle doctor without restart, and preserves the ephemeral thread.
    let routingReady = false;
    wire.list = () => routingReady ? page([...IDS, 'gpt-6.3-routed']) : page(IDS);
    catalog(await manager.doctor(), IDS);
    const eph = await finish(manager, wire, spawn({ ephemeral: true }));
    assert.equal(wire.processStarts, 1);
    routingReady = true;
    wire.notify('account/updated', { authMode: 'chatgpt', planType: 'pro', reason: 'workspaceRoutingReady' });
    const afterColdWrr = ok(await manager.doctor());
    assert.equal(afterColdWrr.auth.authReloaded, false);
    assert.equal(wire.processStarts, 1);
    catalog(afterColdWrr, [...IDS, 'gpt-6.3-routed']);
    const ephFollow = await finish(manager, wire, manager.followupAgent({ agentId: eph.agentId, prompt: 'still alive' }));
    assert.equal(ephFollow.threadId, eph.threadId);
    assert.equal(wire.processStarts, 1);
    ok(await manager.closeAgent({ agentId: eph.agentId }));
    wire.list = () => page(IDS);

    // 2) Reload rotation A -> A1 settled, then +400ms (past 120ms window) late workspaceRoutingReady does not trigger a second reload.
    await refresh(manager, wire, 'after-list');
    assert.equal(wire.processStarts, 2);
    clock.advance(400);
    wire.notify('account/updated', { authMode: 'chatgpt', planType: 'pro', reason: 'workspaceRoutingReady' });
    const afterReloadWrr = ok(await manager.doctor());
    assert.equal(afterReloadWrr.auth.authReloaded, false);
    assert.equal(wire.processStarts, 2);

    // 3) In-flight during getAuthStatus({ refreshToken: true }) without rotation (beforeFp === afterFp):
    // must not increment candidateNotifCount or taint cleanRefresh; subsequent spawnAgent succeeds.
    const gate = wire.gate('getAuthStatus');
    const reloading = manager.doctor({ reloadAuth: true });
    const req = await gate.entered;
    assert.equal(req.params.refreshToken, true);
    wire.notify('account/updated', { authMode: 'chatgpt', planType: 'pro', reason: 'workspaceRoutingReady' }, req.child);
    gate.release();
    const cleanDoc = ok(await reloading);
    assert.equal(cleanDoc.auth.authReloaded, true);
    assert.equal(wire.processStarts, 3);
    const postWrrSpawn = await finish(manager, wire, spawn({ prompt: 'clean after in-flight WRR' }));
    assert.equal(postWrrSpawn.authReloaded, false);
    assert.equal(wire.processStarts, 3);

    // 4) Second workspaceRoutingReady on the SAME client generation fails closed and forces reload on next doctor.
    wire.notify('account/updated', { authMode: 'chatgpt', planType: 'pro', reason: 'workspaceRoutingReady' });
    await expectReload(manager, wire);
    assert.equal(wire.processStarts, 4);

    // 5a) External switch to B before workspaceRoutingReady fails closed and reloads on next doctor.
    const fpB = wire.writeAuth('B');
    wire.notify('account/updated', { authMode: 'chatgpt', planType: 'pro', reason: 'workspaceRoutingReady' });
    const switchedDoc = await expectReload(manager, wire);
    assert.equal(switchedDoc.auth.authFingerprint, fpB);
    assert.equal(wire.processStarts, 5);

    // 5b) account/updated with reason: 'unknown' fails closed and reloads on next doctor.
    wire.notify('account/updated', { authMode: 'chatgpt', planType: 'pro', reason: 'unknown' });
    await expectReload(manager, wire);
    assert.equal(wire.processStarts, 6);
  }));
