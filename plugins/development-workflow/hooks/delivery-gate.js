#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { fileURLToPath } = require('node:url');
const { assertNoLinkedAncestors, isWithin } = require('./session-rules');
const { detectHookHost, findProjectRoot, parseHookInput, readStdinSafe, resolveHome } = require('./task-utils');

const writes = new Set(['write_file', 'edit_file', 'write', 'edit', 'replace_file_content', 'multi_replace_file_content']);
const reads = new Set(['read_file', 'read', 'view_file']);
const emptyState = () => ({
  schemaVersion: 1, compacted: false, loadedSkills: [], warnedKeys: {},
  handoffTouched: false, lastTurnToken: '', stopErrorStrikes: 0, stopWarned: false,
});

function checks() {
  // Companion installations ship the same two runtime modules without a discoverable skills tree.
  return fs.existsSync(path.join(__dirname, '../skills'))
    ? require('../skills/dw-tooling/scripts/check-delivery')
    : require('../lib/dw-tooling/scripts/check-delivery');
}

function guard(file) {
  assertNoLinkedAncestors(path.parse(file).root, file);
}

function statePath(payload, env) {
  const home = resolveHome(env);
  let file;
  if (payload.artifactDirectoryPath) {
    const marker = require('./session-start').resolveSessionMarkerPath(payload, home);
    if (!marker) return null;
    file = path.join(marker.scratchDir, '.dw-turn-state.json');
  } else {
    const id = payload.session_id || payload.conversationId || payload.cwd || 'default';
    const name = crypto.createHash('sha256').update(String(id)).digest('hex').slice(0, 24);
    file = path.resolve(os.tmpdir(), 'dw-turn-state', name + '.json');
  }
  if (isWithin(path.join(home, '.gemini/config'), file)) return null;
  guard(file);
  return file;
}

// Serialize short read/modify/write operations across hook processes. Leave an identical reset untouched.
function updateState(payload, env, action) {
  let file;
  try { file = statePath(payload, env); }
  catch { return action(emptyState(), false); }
  if (!file) return action(emptyState(), false);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  guard(file);
  const lock = file + '.lock';
  const until = Date.now() + 500;
  while (true) {
    try { fs.mkdirSync(lock, { mode: 0o700 }); break; }
    catch (error) {
      if (error.code !== 'EEXIST' || Date.now() >= until) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try {
    guard(file);
    const original = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const state = original ? JSON.parse(original) : emptyState();
    if (state.schemaVersion !== 1 || !Array.isArray(state.loadedSkills) || !state.warnedKeys) throw new Error('Invalid state');
    const result = action(state, true);
    const next = JSON.stringify(state) + '\n';
    if (original !== next) {
      const temp = path.join(lock, 'next');
      guard(temp);
      fs.writeFileSync(temp, next, { flag: 'wx', mode: 0o600 });
      try {
        guard(file);
        fs.renameSync(temp, file);
      } catch (error) {
        fs.unlinkSync(temp);
        throw error;
      }
    }
    return result;
  } finally {
    fs.rmdirSync(lock);
  }
}

function markCompactionReset(payload, env = process.env) {
  try {
    updateState(payload, env, state => {
      Object.assign(state, { compacted: true, loadedSkills: [], warnedKeys: {}, stopErrorStrikes: 0, stopWarned: false });
    });
  } catch { /* State is optional on hosts with restricted scratch storage. */ }
}

function absolute(raw, base = process.cwd()) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  return /^file:/i.test(raw) ? fileURLToPath(raw) : path.resolve(base, raw.replace(/\\/g, '/'));
}

function workspace(payload, env) {
  const cwd = absolute(payload.cwd || payload.workspacePaths?.[0] || env.CLAUDE_PROJECT_DIR) || process.cwd();
  return { cwd, root: findProjectRoot(cwd, { home: resolveHome(env) }) };
}

function classify(file, payload, env) {
  const { cwd, root } = workspace(payload, env);
  const target = absolute(file, cwd);
  if (!target) return {};
  const key = target.replace(/\\/g, '/').toLowerCase();
  const relative = path.relative(root, target).replace(/\\/g, '/').toLowerCase();
  const handoff = /^docs\/handoff\/(?!snapshots(?:\/|$))/.test(relative);
  const nested = /(?:^|\/)(?:skills|test)\//.test(relative);
  const sameDir = process.platform === 'win32'
    ? path.dirname(target).toLowerCase() === cwd.toLowerCase()
    : path.dirname(target) === cwd;
  const rootDoc = !nested && sameDir ? path.basename(target).toLowerCase() : relative;
  const release = /^(?:changelog|release[^/]*)\.md$/.test(rootDoc);
  const artifact = absolute(payload.artifactDirectoryPath);
  const markdown = key.endsWith('.md') && (handoff || release || rootDoc === 'readme.md'
    || (artifact && isWithin(artifact, target) && !isWithin(path.join(artifact, 'scratch'), target)));
  return { key, handoff, release, markdown };
}

function candidate(args) {
  const edits = Array.isArray(args.Edits) ? args.Edits : [];
  const chunks = Array.isArray(args.ReplacementChunks) ? args.ReplacementChunks : [];
  return [args.Content, args.Replacement, args.content, args.new_string, args.CodeContent,
    ...edits.map(e => e?.Replacement), ...chunks.map(c => c?.ReplacementContent)]
    .filter(s => typeof s === 'string').join('\n');
}

function explain(issues) {
  return issues.slice(0, 5).map(issue => issue.rule + ' — ' + issue.message).join('\n');
}

function checkTool(event, payload, env) {
  const name = String(payload.toolCall?.name || payload.toolName || payload.tool_name || '').toLowerCase();
  let args = payload.toolCall?.args ?? payload.toolInput ?? payload.tool_input ?? payload.toolArgs ?? payload.toolArguments ?? payload.args ?? {};
  if (typeof args === 'string') args = JSON.parse(args);
  const file = args.TargetFile || args.AbsolutePath || args.FilePath || args.Path
    || args.file_path || args.path || args.filePath || args.target_file || args.absolute_path;
  const post = event === 'PostToolUse';
  if (post && reads.has(name)) {
    const skill = /(?:^|\/)(dw-writing|dw-wrapup|dw-handoff)\/skill\.md$/.exec(
      String(file).replace(/\\/g, '/').toLowerCase());
    if (skill) updateState(payload, env, state => {
      if (!state.loadedSkills.includes(skill[1])) state.loadedSkills.push(skill[1]);
    });
    return;
  }
  if (!post && (name === 'exit_plan_mode' || name === 'exitplanmode')) {
    const plan = args.plan ?? args.Plan;
    if (typeof plan !== 'string' || !/收尾|交接|handoff|git\s+push|merge|发版|release/i.test(plan)
      || (/dw-writing/i.test(plan) && /check[-:]delivery/i.test(plan) && /Re-plan if/i.test(plan))) return;
    return updateState(payload, env, (state, persistent) => {
      const key = 'exit_plan_mode::plan-gate';
      if (!persistent || state.warnedKeys[key]) return;
      state.warnedKeys[key] = true;
      return 'Include dw-writing, check-delivery and a “Re-plan if” condition in this plan.';
    });
  }
  if (!writes.has(name)) return;
  const target = classify(file, payload, env);
  if (post ? !target.handoff : !target.markdown) return;
  return updateState(payload, env, (state, persistent) => {
    if (!post) {
      const required = ['dw-writing'];
      if (target.handoff) required.push('dw-handoff');
      if (target.release) required.push('dw-wrapup');
      const missing = required.filter(id => !state.loadedSkills.includes(id));
      if (state.compacted && missing.length) return 'Read first after compaction: ' + missing.map(id => id + '/SKILL.md').join(', ');
      const { errors, warnings } = checks().checkDeliveryText(candidate(args));
      if (errors.length) return explain(errors);
      const fresh = warnings.filter(({ rule }) => !state.warnedKeys[target.key + '::' + rule]);
      if (persistent && fresh.length) {
        for (const { rule } of fresh) state.warnedKeys[target.key + '::' + rule] = true;
        return explain(fresh);
      }
    }
    if (target.handoff) state.handoffTouched = true;
  });
}

function readReply(payload) {
  if (typeof payload.last_assistant_message === 'string') return payload.last_assistant_message;
  const transcript = absolute(payload.transcriptPath);
  if (!transcript) return null;
  const full = path.join(path.dirname(transcript), 'transcript_full.jsonl');
  for (const file of new Set([full, transcript])) {
    let fd, tail;
    try {
      guard(file);
      const stat = fs.lstatSync(file);
      if (!stat.isFile()) continue;
      fd = fs.openSync(file, 'r');
      const size = Math.min(1024 * 1024, stat.size);
      const buf = Buffer.alloc(size);
      const n = fs.readSync(fd, buf, 0, size, stat.size - size);
      tail = buf.toString('utf8', 0, n).split(/\r?\n/);
      if (size < stat.size) tail.shift();
    } catch { continue; }
    finally { if (fd !== undefined) fs.closeSync(fd); }
    for (let i = tail.length - 1; i >= 0; i--) {
      if (!tail[i].trim()) continue;
      const entry = JSON.parse(tail[i]);
      if ((entry.type ?? entry.stepType ?? entry.step_type) !== 'PLANNER_RESPONSE') continue;
      const calls = entry.tool_calls ?? entry.toolCalls;
      if (calls !== undefined && (!Array.isArray(calls) || calls.length)) continue;
      if (typeof entry.content === 'string') return entry.content;
    }
    return null;
  }
  return null;
}

function checkStop(payload, env, native) {
  if (native && payload.terminationReason && payload.terminationReason !== 'NO_TOOL_CALL') return {};
  const reply = readReply(payload);
  if (!reply) return {};
  const continuing = payload.continuationActive === true || payload.stop_hook_active === true
    || (Number.isSafeInteger(payload.executionNum) && payload.executionNum > 0);
  const { checkDeliveryText, checkHandoffDir } = checks();
  const { errors, warnings } = checkDeliveryText(reply);
  return updateState(payload, env, (state, persistent) => {
    if (!persistent) return {};
    if (!continuing) {
      state.stopErrorStrikes = 0;
      state.stopWarned = false;
    }
    if (state.handoffTouched) {
      const result = checkHandoffDir(path.join(workspace(payload, env).root, 'docs/handoff'));
      errors.push(...result.errors);
      warnings.push(...result.warnings);
    }
    if (errors.length) {
      if (state.stopErrorStrikes >= 2) return {};
      state.stopErrorStrikes++;
    } else {
      if (!warnings.length || continuing || state.stopWarned || payload.continuationActive || payload.stop_hook_active) return {};
      state.stopWarned = true;
    }
    return { decision: native ? 'continue' : 'block', reason: explain(errors.length ? errors : warnings) };
  });
}

function handleDelivery(payload, env = process.env, argv = process.argv) {
  if (!payload) return {};
  const event = argv.find(a => a.startsWith('--event='))?.slice(8) || payload.hookEventName || payload.hook_event_name;
  const native = detectHookHost(payload, env, argv) === 'antigravity';
  try {
    if (event === 'Stop') return checkStop(payload, env, native);
    if (event !== 'PreToolUse' && event !== 'PostToolUse') return {};
    const reason = checkTool(event, payload, env);
    if (event === 'PostToolUse') return {};
    if (native) return reason ? { decision: 'deny', reason } : { decision: 'allow' };
    return { hookSpecificOutput: { hookEventName: event, permissionDecision: reason ? 'deny' : 'allow',
      ...(reason ? { permissionDecisionReason: reason } : {}) } };
  } catch {
    if (event !== 'PreToolUse') return {};
    return native ? { decision: 'allow' } : { hookSpecificOutput: { hookEventName: event, permissionDecision: 'allow' } };
  }
}

module.exports = { handleDelivery, markCompactionReset };
if (require.main === module) process.stdout.write(JSON.stringify(handleDelivery(parseHookInput(readStdinSafe()))) + '\n');
