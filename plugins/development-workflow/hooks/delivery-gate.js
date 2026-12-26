#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { fileURLToPath } = require('node:url');
const { assertNoLinkedAncestors, isWithin } = require('./session-rules');
const { detectHookHost, findProjectRoot, parseHookInput, readStdinSafe, resolveHome } = require('./task-utils');

const writes = new Set(['write_file', 'edit_file', 'write', 'edit', 'multiedit', 'apply_patch', 'replace_file_content', 'multi_replace_file_content']);
const reads = new Set(['read_file', 'read', 'view_file']);
const emptyState = () => ({
  schemaVersion: 1, compacted: false, loadedSkills: [], warnedKeys: {},
  handoffTouched: false, lastTurnToken: '', stopErrorStrikes: 0, stopWarned: false,
});

function checks() {
  // Companion installations ship these checks outside the discoverable skills tree.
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
    const tmpRoot = fs.realpathSync(os.tmpdir());
    const dir = process.platform === 'win32' ? 'dw-turn-state' : 'dw-turn-state-' + process.getuid();
    file = path.join(tmpRoot, dir, name + '.json');
    assertNoLinkedAncestors(tmpRoot, file);
  }
  if (isWithin(path.join(home, '.gemini/config'), file)) return null;
  guard(file);
  return file;
}

function parseState(original) {
  try {
    const state = JSON.parse(original);
    if (state?.schemaVersion === 1 && Array.isArray(state.loadedSkills)
      && state.loadedSkills.every(id => typeof id === 'string')
      && state.warnedKeys && Object.getPrototypeOf(state.warnedKeys) === Object.prototype
      && Object.values(state.warnedKeys).every(value => value === true)
      && typeof state.compacted === 'boolean' && typeof state.handoffTouched === 'boolean'
      && Number.isSafeInteger(state.stopErrorStrikes) && state.stopErrorStrikes >= 0
      && typeof state.lastTurnToken === 'string'
      && typeof state.stopWarned === 'boolean') return state;
  } catch { /* Malformed state is recoverable. */ }
  return emptyState();
}

function removeStaleLock(lock) {
  const stale = () => {
    const stat = fs.lstatSync(lock);
    return stat.isDirectory() && !stat.isSymbolicLink() && Date.now() - stat.mtimeMs > 5000;
  };
  const reaper = lock + '.reap';
  try {
    if (!stale()) return;
    fs.mkdirSync(reaper, { mode: 0o700 });
    try {
      if (!stale()) return;
      const entries = fs.readdirSync(lock);
      if (entries.length) {
        const next = path.join(lock, 'next');
        if (entries.length !== 1 || entries[0] !== 'next' || !fs.lstatSync(next).isFile()) return;
        fs.unlinkSync(next);
      }
      fs.rmdirSync(lock);
    } finally { fs.rmdirSync(reaper); }
  } catch (error) {
    if (!['ENOENT', 'EEXIST'].includes(error.code)) throw error;
  }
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
  if (!payload.artifactDirectoryPath && process.platform !== 'win32') {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) {
      return action(emptyState(), false);
    }
  }
  const lock = file + '.lock';
  const until = Date.now() + 500;
  while (true) {
    try { fs.mkdirSync(lock, { mode: 0o700 }); break; }
    catch (error) {
      if (error.code !== 'EEXIST' || Date.now() >= until) throw error;
      removeStaleLock(lock);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try {
    guard(file);
    const original = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const state = parseState(original);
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
      Object.assign(state, { compacted: true, loadedSkills: [], warnedKeys: {} });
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
  return { key, handoff, release, markdown, path: target };
}

function candidate(args, file, editing) {
  const parts = [args, args.Edits, args.edits, args.ReplacementChunks].flat().filter(Boolean);
  const snippets = [];
  let source = '';
  if (editing) {
    try {
      guard(file);
      if (fs.lstatSync(file).isFile()) source = fs.readFileSync(file, 'utf8').replace(/\r\n?/g, '\n');
    } catch { /* Check the unwrapped replacement when context is unavailable. */ }
  }
  for (const part of parts) {
    const text = part.Replacement ?? part.ReplacementContent ?? part.new_string
      ?? part.CodeContent ?? part.Content ?? part.content;
    if (typeof text !== 'string') continue;
    const old = part.old_string ?? part.TargetContent ?? part.OldString ?? part.OldText ?? part.Match
      ?? part.OldContent ?? part.Search ?? part.Old;
    const match = typeof old === 'string' && old.replace(/\r\n?/g, '\n');
    const line = part.StartLine ?? part.start_line;
    let offset = match ? source.indexOf(match) : -1;
    if (Number.isInteger(line) && line > 0) {
      const lines = source.split('\n');
      if (line <= lines.length) offset = lines.slice(0, line - 1).join('\n').length + (line > 1 ? 1 : 0);
    }
    const all = match && (part.replace_all || part.AllowMultiple || args.AllowMultiple);
    let inside = '';
    if (offset > 0) {
      const before = pos => checks().scanMarkdown(source.slice(0, source.lastIndexOf('\n', pos - 1) + 1)).fence;
      inside = before(offset);
      // A single matching occurrence in prose makes a bulk edit visible.
      if (all && inside) {
        for (let i = source.indexOf(match); i >= 0; i = source.indexOf(match, i + match.length)) {
          if (!before(i)) { inside = ''; break; }
        }
      }
    }
    snippets.push(inside ? [inside, text, inside].join('\n') : text);
    if (all) source = source.replaceAll(match, () => text);
    else if (match && offset >= 0 && source.startsWith(match, offset)) {
      source = source.slice(0, offset) + text + source.slice(offset + match.length);
    }
  }
  return snippets;
}

function patchFiles(args) {
  const patch = typeof args === 'string' ? args : args.patch ?? args.input ?? args.command;
  if (typeof patch !== 'string') return [];
  // Only file headers and additions inside the patch matter, including in a shell heredoc.
  const files = [];
  const lines = patch.split(/\r?\n/);
  const start = lines.indexOf('*** Begin Patch');
  let additions;
  for (const line of lines.slice(start + 1)) {
    if (line === '*** End Patch') break;
    const header = /^\*\*\* (Add File|Update File|Move to):\s*(.+)$/.exec(line);
    if (header) {
      if (!additions || header[1] !== 'Move to') additions = [[]];
      files.push({ file: header[2].trim(), additions });
    } else if (line.startsWith('*** ')) additions = null;
    else if (line.startsWith('@@') && additions?.at(-1).length) additions.push([]);
    else if (line.startsWith('+') && additions) additions.at(-1).push(line.slice(1));
  }
  return files;
}

function explain(issues) {
  return issues.slice(0, 5).map(issue => issue.rule + ' — ' + issue.message).join('\n');
}

function checkTool(event, payload, env, host) {
  const post = event === 'PostToolUse';
  if (post && (payload.error || payload.tool_response?.is_error === true || payload.tool_result?.isError === true)) return;
  const name = String(payload.toolCall?.name || payload.toolName || payload.tool_name || '').toLowerCase();
  let args = payload.toolCall?.args ?? payload.toolInput ?? payload.tool_input ?? payload.toolArgs ?? payload.toolArguments ?? payload.args ?? {};
  const patch = name === 'apply_patch';
  if (typeof args === 'string' && (!patch || args.trimStart().startsWith('{'))) args = JSON.parse(args);
  const file = args.TargetFile || args.AbsolutePath || args.FilePath || args.Path
    || args.file_path || args.path || args.filePath || args.target_file || args.absolute_path;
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
  const targets = (patch ? patchFiles(args) : [{ file }])
    .map(item => ({ ...classify(item.file, payload, env), additions: item.additions }))
    .filter(target => post ? target.handoff : target.markdown);
  if (!targets.length) return;
  if (post) {
    updateState(payload, env, state => {
      state.handoffTouched = true;
      state.lastTurnToken = crypto.randomUUID();
    });
    return;
  }

  const errors = [], warnings = [];
  for (const target of targets) {
    const snippets = patch ? target.additions.map(hunk => hunk.join('\n'))
      : candidate(args, target.path, name !== 'write' && name !== 'write_file');
    for (const snippet of snippets) {
      const result = checks().checkDeliveryText(snippet, { file: target.key });
      errors.push(...result.errors);
      warnings.push(...result.warnings);
    }
  }
  return updateState(payload, env, (state, persistent) => {
    if (state.compacted && host !== 'codex' && !patch) {
      const required = ['dw-writing'];
      if (targets.some(t => t.handoff)) required.push('dw-handoff');
      if (targets.some(t => t.release)) required.push('dw-wrapup');
      const missing = required.filter(id => !state.loadedSkills.includes(id));
      if (missing.length) return 'Read first after compaction: ' + missing.map(id => id + '/SKILL.md').join(', ');
    }
    if (errors.length) return explain(errors);
    const fresh = warnings.filter(issue => !state.warnedKeys[warningKey(issue)]);
    if (persistent && fresh.length) {
      for (const issue of fresh) state.warnedKeys[warningKey(issue)] = true;
      return explain(fresh);
    }
  });
}

function warningKey({ file, rule }) {
  return file.replace(/\\/g, '/').toLowerCase() + '::' + rule;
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
      let entry;
      try { entry = JSON.parse(tail[i]); } catch { continue; }
      const type = entry?.type ?? entry?.stepType ?? entry?.step_type;
      if (type === 'USER_INPUT') break;
      if (type !== 'PLANNER_RESPONSE') continue;
      const calls = entry.tool_calls ?? entry.toolCalls;
      if (calls !== undefined && (!Array.isArray(calls) || calls.length)) continue;
      if (typeof entry.content === 'string' && entry.content.trim()) return entry.content;
    }
  }
  return null;
}

function checkStop(payload, env, native) {
  const continuing = payload.continuationActive === true || payload.stop_hook_active === true
    || (Number.isSafeInteger(payload.executionNum) && payload.executionNum > 0);
  const cancelled = payload.terminationReason && payload.terminationReason !== 'NO_TOOL_CALL';
  const reply = !cancelled && readReply(payload);
  const { checkDeliveryText, checkHandoffDir } = checks();
  const { errors, warnings } = checkDeliveryText(reply || '');
  // Never hold the session lock across directory traversal and hashing.
  const observed = !cancelled && updateState(payload, env, state =>
    ({ touched: state.handoffTouched, token: state.lastTurnToken }));
  const touched = observed && observed.touched;
  const handoff = touched && checkHandoffDir(path.join(workspace(payload, env).root, 'docs/handoff'));
  return updateState(payload, env, (state, persistent) => {
    function finish() {
      if (cancelled || state.lastTurnToken === observed.token) state.handoffTouched = false;
      return {};
    }
    if (!continuing) {
      state.stopErrorStrikes = 0;
      state.stopWarned = false;
    }
    if (cancelled || !persistent) return finish();
    const fresh = handoff && state.handoffTouched
      ? handoff.warnings.filter(issue => !state.warnedKeys[warningKey(issue)]) : [];
    if (handoff && state.handoffTouched) errors.push(...handoff.errors);
    if (errors.length) {
      if (state.stopErrorStrikes >= 2) return finish();
      state.stopErrorStrikes++;
    } else {
      warnings.push(...fresh);
      if (!warnings.length || continuing || state.stopWarned) return finish();
      for (const issue of fresh) state.warnedKeys[warningKey(issue)] = true;
      state.stopWarned = true;
    }
    return { decision: native ? 'continue' : 'block', reason: explain(errors.length ? errors : warnings) };
  });
}

function handleDelivery(payload, env = process.env, argv = process.argv) {
  if (!payload) return {};
  const event = argv.find(a => a.startsWith('--event='))?.slice(8) || payload.hookEventName || payload.hook_event_name;
  const host = detectHookHost(payload, env, argv);
  const native = host === 'antigravity';
  try {
    if (event === 'Stop') return checkStop(payload, env, native);
    if (event !== 'PreToolUse' && event !== 'PostToolUse') return {};
    const reason = checkTool(event, payload, env, host);
    if (event === 'PostToolUse' || !reason) return {};
    if (native) return { decision: 'deny', reason };
    return { hookSpecificOutput: { hookEventName: event, permissionDecision: 'deny', permissionDecisionReason: reason } };
  } catch {
    return {};
  }
}

module.exports = { handleDelivery, markCompactionReset };
if (require.main === module) process.stdout.write(JSON.stringify(handleDelivery(parseHookInput(readStdinSafe()))) + '\n');
