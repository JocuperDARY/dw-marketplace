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
  handoffTouched: false, handoffTouchedTurns: Object.create(null), lastTurnToken: '', stopErrorStrikes: 0, stopWarned: false,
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
      && typeof state.stopWarned === 'boolean') {
      const pending = state.handoffTouchedTurns;
      state.handoffTouchedTurns = Object.create(null);
      if (pending && Object.getPrototypeOf(pending) === Object.prototype && Object.values(pending).every(v => v === true)) {
        Object.assign(state.handoffTouchedTurns, pending);
      } else if (pending === undefined && state.handoffTouched && state.handoffTouchedTurn) {
        state.handoffTouchedTurns[state.handoffTouchedTurn] = true;
        state.handoffTouched = false;
      }
      delete state.handoffTouchedTurn;
      return state;
    }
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
  try { return withState(payload, env, action); }
  catch { return action(emptyState(), false); } // Preserve stateless checks if locking or saving fails.
}

function withState(payload, env, action) {
  const file = statePath(payload, env);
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

function allowedFileRoots(payload, env) {
  const { root, cwd } = workspace(payload, env);
  return [root, cwd, absolute(payload.artifactDirectoryPath)].filter(Boolean);
}

function turnKey(payload) {
  return payload.turn_id || payload.turnId || payload.prompt_id || payload.promptId
    || (typeof payload.lastUserInput === 'string' && payload.lastUserInput
      ? crypto.createHash('sha256').update(payload.lastUserInput).digest('hex') : null);
}

function classify(file, payload, env) {
  const { cwd, root } = workspace(payload, env);
  const target = absolute(file, cwd);
  if (!target) return {};
  const key = target.replace(/\\/g, '/').toLowerCase();
  const relative = path.relative(root, target).replace(/\\/g, '/').toLowerCase();
  const handoff = /^docs\/handoff\/(?!(?:snapshots|backups)(?:\/|$))/.test(relative);
  const nested = /(?:^|\/)(?:skills|test)\//.test(relative);
  const sameDir = process.platform === 'win32'
    ? path.dirname(target).toLowerCase() === cwd.toLowerCase()
    : path.dirname(target) === cwd;
  const rootDoc = !nested && sameDir ? path.basename(target).toLowerCase() : relative;
  const release = /^(?:changelog|release[^/]*)\.md$/.test(rootDoc);
  const artifact = absolute(payload.artifactDirectoryPath);
  const repoDoc = handoff || release || rootDoc === 'readme.md';
  const local = !repoDoc && artifact && isWithin(artifact, target) && !isWithin(path.join(artifact, 'scratch'), target);
  const markdown = key.endsWith('.md') && (repoDoc || local);
  return { key, handoff, release, markdown, local, path: target };
}

function readSource(file) {
  try {
    guard(file);
    if (fs.lstatSync(file).isFile()) return fs.readFileSync(file, 'utf8').replace(/\r\n?/g, '\n');
  } catch { /* Check the unwrapped replacement when context is unavailable. */ }
  return '';
}

function fenceBefore(prefix, line) {
  // Include this line's indentation and quote depth so an ended container cannot hide prose.
  const leading = /^(?:[ \t]*>)*[ \t]*/.exec(line)[0];
  return checks().scanMarkdown(prefix + leading + 'x').fence;
}

// Use the real container for every changed line, without checking retained prose.
function changedProse(prefix, text) {
  if (!prefix || prefix.includes('\0') || text.includes('\0')) return { text, inList: false };
  const before = prefix.split('\n');
  const start = before.length - 1;
  const lines = text.split(/\r\n?|\n/);
  const prose = [];
  const quote = {};
  let inList = false;
  const { scanMarkdown, listContext } = checks();
  scanMarkdown(prefix + text, index => {
    if (index < start) inList = listContext(before[index], inList, quote);
    else prose.push(lines[index - start]);
  });
  if (!/^ {0,3}>/.test(before[start])) inList = quote.outer ?? inList;
  return { text: prose.join('\n'), inList };
}

function addSnippet(snippets, item) {
  snippets.set((item.inList ? '1:' : '0:') + item.text, item);
}

function candidate(args, file, name) {
  const editing = name !== 'write' && name !== 'write_file';
  const parts = [args, args.Edits, args.edits, args.ReplacementChunks].flat().filter(Boolean);
  const snippets = new Map();
  let source = editing ? readSource(file) : '';
  for (const part of parts) {
    const text = part.Replacement ?? part.ReplacementContent ?? part.new_string
      ?? part.CodeContent ?? part.Content ?? part.content;
    if (typeof text !== 'string') continue;
    const old = part.old_string ?? part.Target ?? part.target ?? part.TargetContent ?? part.OldString ?? part.OldText ?? part.Match
      ?? part.OldContent ?? part.Search ?? part.Old;
    const match = typeof old === 'string' && old.replace(/\r\n?/g, '\n');
    const line = part.StartLine ?? part.start_line;
    let offset = match ? source.indexOf(match) : -1;
    if (Number.isInteger(line) && line > 0) {
      const lines = source.split('\n');
      if (line <= lines.length) offset = lines.slice(0, line - 1).join('\n').length + (line > 1 ? 1 : 0);
    }
    const all = Boolean(match && (name === 'edit_file' || part.replace_all || part.AllowMultiple || args.AllowMultiple));
    const contexts = new Set();
    const inspect = pos => {
      if (pos <= 0) return addSnippet(snippets, { text, inList: false });
      const start = source.lastIndexOf('\n', pos - 1) + 1;
      const prefix = source.slice(0, start);
      const retained = source.slice(start, match ? pos : undefined);
      if (all) contexts.add(fenceBefore(prefix, retained + text));
      const leading = match ? retained : /^(?:[ \t]*>)*[ \t]*/.exec(retained)[0];
      addSnippet(snippets, changedProse(prefix + leading, text));
    };
    inspect(offset);
    if (all) {
      const hasFence = /`{3,}|~{3,}/.test(text);
      const checkList = /^(?: {4}| {0,3}\t)/m.test(text) && /(?:[-*+]|\d[.)])\s/.test(source);
      for (let i = source.indexOf(match); i >= 0; i = source.indexOf(match, i + match.length)) {
        if (!hasFence && snippets.has('0:' + text) && (!checkList || snippets.has('1:' + text))) break;
        if (i !== offset) inspect(i);
        // Mixed delimiters need a prose check as well as any fence the edit could close.
        if (contexts.size > 1) addSnippet(snippets, { text, inList: false });
      }
    }
    if (all) source = source.replaceAll(match, () => text);
    else if (match && offset >= 0 && source.startsWith(match, offset)) {
      source = source.slice(0, offset) + text + source.slice(offset + match.length);
    }
  }
  return snippets.values();
}

function patchFiles(args) {
  const patch = typeof args === 'string' ? args : args.patch ?? args.input ?? args.command;
  if (typeof patch !== 'string') return [];
  // Keep hunk context for locating edits, but only check added text.
  const files = [];
  const lines = patch.split(/\r?\n/);
  const start = lines.indexOf('*** Begin Patch');
  let additions;
  for (const line of lines.slice(start + 1)) {
    if (line === '*** End Patch') break;
    const header = /^\*\*\* (Add File|Update File|Delete File|Move to):\s*(.+)$/.exec(line);
    if (header?.[1] === 'Delete File') {
      files.push({ file: header[2].trim(), additions: [], deleted: true });
      additions = null;
    } else if (header) {
      if (!additions || header[1] !== 'Move to') additions = [[]];
      const source = header[1] === 'Move to' ? files.at(-1)?.file : null;
      if (source) files.at(-1).additions = [];
      files.push({ file: header[2].trim(), additions, source });
    } else if (additions && line === '*** End of File') additions.at(-1).eof = true;
    else if (line.startsWith('*** ')) additions = null;
    else if (additions && line.startsWith('@@')) {
      if (additions.at(-1).length) additions.push([]);
      additions.at(-1).push(line);
    } else if (additions && /^[ +-]/.test(line)) additions.at(-1).push(line);
  }
  return files;
}

function patchSnippets({ path: file, additions, source: original }) {
  const source = '\n' + readSource(original || file) + '\n';
  const snippets = new Map();
  let cursor = 0, prefix = '';
  for (const hunk of additions) {
    const old = hunk.filter(line => /^[ -]/.test(line)).map(line => line.slice(1));
    const anchor = hunk[0]?.startsWith('@@') && hunk[0].slice(2).trim();
    const at = anchor ? source.indexOf('\n' + anchor + '\n', cursor) : -1;
    const start = at < 0 ? cursor : at + anchor.length + 1;
    const context = old.join('\n');
    const needle = '\n' + context + '\n';
    let offset;
    if (hunk.eof) {
      offset = old.length ? source.lastIndexOf(needle) : -1;
      if (offset < start || !/^\n?$/.test(source.slice(offset + needle.length))) offset = -1;
    } else {
      offset = old.length ? source.indexOf(needle, start) : at < 0 ? -1 : start;
    }
    let before = offset < 0 ? '' : prefix + source.slice(cursor + 1, offset + 1);
    for (let i = 0; i < hunk.length;) {
      const line = hunk[i++];
      if (line.startsWith(' ')) before += line.slice(1) + '\n';
      if (!line.startsWith('+')) continue;
      const added = [line.slice(1)];
      while (hunk[i]?.startsWith('+')) added.push(hunk[i++].slice(1));
      const text = added.join('\n');
      addSnippet(snippets, changedProse(hunk.eof && offset < 0 ? '' : before, text));
      before += text + '\n';
    }
    if (offset >= 0) {
      prefix = before;
      cursor = offset + context.length + (old.length ? 1 : 0);
    }
  }
  return snippets.values();
}

function explain(issues) {
  return issues.slice(0, 5).map(issue => issue.rule + ' — ' + issue.message).join('\n');
}

function checkTool(event, payload, env, host) {
  const post = event === 'PostToolUse';
  if (post && (payload.error || [payload.tool_response, payload.tool_result].some(result =>
    result?.is_error === true || result?.isError === true || result?.error
    || (typeof result?.exit_code === 'number' && result.exit_code !== 0)))) return;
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
    .map(item => ({ ...classify(item.file, payload, env), additions: item.additions,
      source: item.source && absolute(item.source, workspace(payload, env).cwd) }))
    .filter(target => post ? target.handoff : target.markdown && target.additions?.length !== 0);
  if (!targets.length) return;
  if (post) {
    updateState(payload, env, state => {
      const turn = turnKey(payload);
      if (turn === null) state.handoffTouched = true;
      else state.handoffTouchedTurns[turn] = true;
      state.lastTurnToken = crypto.randomUUID();
    });
    return;
  }

  const errors = [], warnings = [];
  for (const target of targets) {
    const snippets = patch ? patchSnippets(target)
      : candidate(args, target.path, name);
    const options = {};
    if (target.local) {
      try {
        guard(target.path);
        options.allowedFileRoots = allowedFileRoots(payload, env);
        options.allowEmbeddedInAllowedRoots = true;
      } catch { /* Linked destinations keep the strict checks. */ }
    }
    for (const snippet of snippets) {
      const result = checks().checkDeliveryText(snippet.text, { ...options, inList: snippet.inList });
      errors.push(...result.errors);
      warnings.push(...result.warnings.map(issue => ({ ...issue, file: target.key })));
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
      if (type === 'USER_INPUT') return null;
      if (type !== 'PLANNER_RESPONSE') continue;
      const calls = entry.tool_calls ?? entry.toolCalls;
      if (calls !== undefined && (!Array.isArray(calls) || calls.length)) continue;
      return typeof entry.content === 'string' && entry.content.trim() ? entry.content : null;
    }
  }
  return null;
}

function checkStop(payload, env, native, retry = true) {
  const continuing = payload.continuationActive === true || payload.stop_hook_active === true
    || (Number.isSafeInteger(payload.executionNum) && payload.executionNum > 0);
  const cancelled = payload.terminationReason && payload.terminationReason !== 'NO_TOOL_CALL';
  if (cancelled) return {};
  const reply = readReply(payload);
  const { checkDeliveryText, checkHandoffDir } = checks();
  const result = checkDeliveryText(reply || '', { allowedFileRoots: allowedFileRoots(payload, env) });
  const turn = turnKey(payload);
  const dir = path.join(workspace(payload, env).root, 'docs/handoff');
  // Never hold the session lock across directory traversal and hashing.
  const observed = updateState(payload, env, state => ({
    touched: turn === null ? state.handoffTouched : Boolean(state.handoffTouchedTurns[turn]),
    token: state.lastTurnToken,
  }));
  const handoff = observed.touched && checkHandoffDir(dir);
  const decision = updateState(payload, env, (state, persistent) => {
    const errors = [...result.errors], warnings = [...result.warnings];
    if (persistent && state.lastTurnToken !== observed.token) {
      if (retry) return null;
      errors.push({ rule: 'handoff', message: 'Handoff changed during verification. Check it again.' });
    }
    function finish() {
      if (observed.touched && state.lastTurnToken === observed.token) {
        if (turn === null) state.handoffTouched = false;
        else delete state.handoffTouchedTurns[turn];
      }
      return {};
    }
    if (!continuing) {
      state.stopErrorStrikes = 0;
      state.stopWarned = false;
    }
    if (!persistent && continuing) return {};
    const fresh = handoff ? handoff.warnings.map(issue => ({ ...issue, file: path.join(dir, issue.file) }))
      .filter(issue => !state.warnedKeys[warningKey(issue)]) : [];
    if (handoff) errors.push(...handoff.errors);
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
  return decision ?? checkStop(payload, env, native, false);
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
