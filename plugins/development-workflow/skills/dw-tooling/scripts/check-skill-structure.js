#!/usr/bin/env node
'use strict';

const fs = require('fs');
const crypto = require('node:crypto');
const path = require('path');
const { ROUTES, SKILL_IDS } = require('../../../hooks/skill-router.js');
const { inspectNativeHooksManifest } = require('../../../hooks/task-utils.js');
const DEFAULT_ROOT = path.resolve(__dirname, '../../..');
const COVERAGE_CATALOG = 'skills/dw-tooling/references/automation-coverage.json';
const COVERAGE_DOC = 'skills/dw-tooling/references/automation-coverage.md';
const RUNTIME_DRAFT = /^(?:CREATION-LOG\.md|TODO\.md|SCRATCH\.md|NOTES\.md|test-.*\.md|.*-pressure\.md)$/i;
// Include native and other source languages when new implementations are added.
// Data, documentation and compiled binaries are not production source files.
const SOURCE_EXTENSION = /\.(?:[cm]?js|jsx|[cm]?ts|tsx|ps1|psm1|cs|fs|fsx|py|sh|bash|c|cc|cpp|cxx|h|hpp|hxx|java|go|rs|rb|pl|php|swift|kt|kts|dart)$/i;

function isProductionSource(file) {
  return /^(?:hooks\/|skills\/[^/]+\/scripts\/).+/.test(file) && SOURCE_EXTENSION.test(file);
}

function isCanonicalRelativePath(value) {
  return typeof value === 'string' && value.length > 0 && !/[\\:\0]/.test(value)
    && !value.startsWith('/') && value.split('/').every(part => part && part !== '.' && part !== '..');
}

function inside(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function invalidYaml(line, reason) {
  const error = new SyntaxError('Line ' + line + ': ' + reason);
  error.code = 'SKILL_FRONTMATTER_YAML_INVALID';
  error.line = line;
  throw error;
}

// The supported subset must remain text in both YAML 1.1 and 1.2 readers.
const INVALID_CHARACTER = /[\x00-\x08\x0a-\x1f\x7f-\x9f\u2028\u2029\ud800-\udfff\ufeff\ufffe\uffff]/u;
function implicitYamlType(value) {
  return /^(?:<<|=|~|null|true|false|yes|no|on|off|[-+]?\.(?:inf|nan))$/i.test(value)
    || /^[-+]?(?:0x[\da-f_]+|0o[0-7_]+|0b[01_]+)$/i.test(value)
    || /^[-+]?(?:\d[\d_]*(?:\.[\d_]*)?|\.[\d_]+)(?:e[-+]?\d[\d_]*)?$/i.test(value)
    || /^[-+]?\d[\d_]*(?::[0-5]?\d)+(?:\.[\d_]*)?$/.test(value)
    || /^\d{4}-\d{2}-\d{2}(?:[ Tt]|$)/.test(value)
    || /^\d{4}-\d\d?-\d\d?(?:$|[Tt ]\d\d?:\d\d:\d\d)/.test(value);
}

// Skill metadata is a flat string map. Only quoted values may have a comment.
function scalar(raw, line) {
  let value;
  if (raw.startsWith('"') || raw.startsWith("'")) {
    const quoted = /^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')/.exec(raw);
    if (!quoted) invalidYaml(line, 'Unclosed quoted scalar');
    if (!/^(?: *| +#.*)$/.test(raw.slice(quoted[0].length))) {
      invalidYaml(line, 'Expected whitespace before a trailing comment');
    }
    if (raw.startsWith('"')) {
      // YAML readers need a Unicode scalar per escape. Skip escaped backslashes.
      for (const escape of quoted[0].matchAll(/\\(?:u[\da-f]{4}|.)/gi)) {
        if (/^\\u[dD][89a-fA-F]/.test(escape[0])) invalidYaml(line, 'Use a literal Unicode character');
      }
      try { value = JSON.parse(quoted[0]); }
      catch { invalidYaml(line, 'Invalid JSON string or escape'); }
    } else {
      value = quoted[0].slice(1, -1).replace(/''/g, "'");
    }
  } else {
    value = raw.replace(/ +$/, '');
    if (implicitYamlType(value)) invalidYaml(line, 'Quote non-string YAML values');
    if (/^[,\[\]{}>|*&!%@\x60]|^(?:[-?:]|\?-)(?:\s|$)|:(?:\s|$)|(?:^|\s)#/.test(value)) {
      invalidYaml(line, 'Quote this scalar to avoid YAML indicators');
    }
  }
  if (!value.trim()) invalidYaml(line, 'Expected a non-empty value');
  if (INVALID_CHARACTER.test(value) || value.includes('\t')) invalidYaml(line, 'Invalid scalar character');
  return value;
}

function frontmatter(content) {
  if (content.startsWith('\uFEFF')) invalidYaml(1, 'Remove the UTF-8 BOM');
  const lines = content.split(/\r?\n/);
  if (lines[0] !== '---' || lines.length === 1) invalidYaml(1, 'Expected opening ---');
  const fields = Object.create(null);
  for (let i = 1; i < lines.length; i++) {
    if (INVALID_CHARACTER.test(lines[i])) invalidYaml(i + 1, 'Invalid frontmatter character');
    if (lines[i] === '---') {
      if (i === 1) invalidYaml(2, 'Expected at least one field');
      return fields;
    }
    const field = /^([a-z][a-z-]*): +([^ \t].*)$/.exec(lines[i]);
    if (!field) invalidYaml(i + 1, 'Expected an unindented key: value');
    const key = field[1];
    if (implicitYamlType(key) || /^[yn]$/i.test(key)) invalidYaml(i + 1, 'Expected a string key');
    if (Object.hasOwn(fields, key)) invalidYaml(i + 1, 'Duplicate key ' + key);
    fields[key] = scalar(field[2], i + 1);
  }
  invalidYaml(lines.length + 1, 'Expected closing ---');
}

function lfBytes(content) {
  return Buffer.byteLength(content.replace(/\r\n/g, '\n'), 'utf8');
}

function scanMarkdown(content, onProse) {
  let fence = '';
  let openingLine = 0, fenceDepth = 0, listIndent = 0;
  let anonymousStart = -1;
  const prose = [];
  const lines = content.split(/\r\n?|\n/);
  for (const [index, line] of lines.entries()) {
    if (fence) {
      // Any further quote markers are literal code, including their indentation.
      let body = line, depth = 0;
      while (depth < fenceDepth) {
        const quote = /^ {0,3}>[ \t]?/.exec(body);
        if (!quote) break;
        body = body.slice(quote[0].length);
        depth++;
      }
      const close = /^( *)(`{3,}|~{3,})[ \t]*$/.exec(body);
      if (depth === fenceDepth && close && close[1].length <= listIndent + 3 && close[2].startsWith(fence)) {
        fence = '';
        continue;
      }
      if (depth === fenceDepth && (!listIndent || !body.trim() || body.search(/\S/) >= listIndent)) continue;
      // The quote or list item ended. Inspect this line in its own context.
      fence = '';
      fenceDepth = 0;
      listIndent = 0;
    }
    const quote = /^(?: {0,3}>[ \t]?)*/.exec(line)[0];
    const depth = quote.split('>').length - 1;
    const body = line.slice(quote.length);
    const item = /^ {0,3}(?:[-*+]|\d+[.)])\s+/.exec(body);
    if (item) listIndent = item[0].length;
    else if (body.trim() && body.search(/\S/) < listIndent) listIndent = 0;
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(body.slice(listIndent));
    if (marker && (marker[1][0] === '~' || !marker[2].includes('`'))) {
      fence = marker[1];
      fenceDepth = depth;
      openingLine = index + 1;
      anonymousStart = marker[2].trim() ? -1 : index;
    } else {
      onProse?.(index);
      prose.push(line);
    }
  }
  const text = prose.join('\n');
  return {
    prose: text,
    linkProse: fence && anonymousStart !== -1 ? prose.concat(lines.slice(anonymousStart + 1)).join('\n') : text,
    fence: fence && '> '.repeat(fenceDepth) + fence,
    unclosedLine: fence ? openingLine : 0,
  };
}

function gfmHeadingSlug(raw) {
  let text = String(raw || '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/(\*\*|__|~~)/g, '')
    .replace(/(^|[\s(])[*_]([^*_]+)[*_](?=[\s).,;:!?]|$)/g, '$1$2')
    .trim()
    .toLowerCase();
  text = text.replace(/[^\p{L}\p{M}\p{N}\s_-]+/gu, '');
  text = text.replace(/\s/g, '-');
  return text;
}

function extractHeadingAnchors(content) {
  const { prose } = scanMarkdown(content);
  const counts = new Map();
  const anchors = new Set();
  for (const match of prose.matchAll(/^[ \t]{0,3}#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/gm)) {
    const base = gfmHeadingSlug(match[1]);
    if (!base) continue;
    const seen = counts.get(base) || 0;
    counts.set(base, seen + 1);
    anchors.add(seen === 0 ? base : `${base}-${seen}`);
  }
  return anchors;
}

function markdownLinks(content) {
  return linksFromProse(scanMarkdown(content).linkProse);
}

function linksFromProse(linkProse) {
  // Four columns of indentation (including a tab stop) mark code samples.
  const prose = linkProse.replace(/^(?: {4}| {0,3}\t).*$/gm, '');
  const links = [];
  for (const match of prose.matchAll(/\[[^\]\n]*\]\(([^)\n]+)\)/g)) {
    const raw = match[1].trim().replace(/^<(.*)>$/, '$1');
    if (/^[a-z][a-z0-9+.-]+:/i.test(raw) && !/^file:/i.test(raw)) continue;
    const hashIdx = raw.indexOf('#');
    const target = hashIdx === -1 ? raw : raw.slice(0, hashIdx);
    const rawAnchor = hashIdx === -1 ? '' : raw.slice(hashIdx + 1);
    let anchor = rawAnchor;
    if (rawAnchor) {
      try { anchor = decodeURIComponent(rawAnchor); } catch { anchor = rawAnchor; }
    }
    if (!target && !anchor) continue;
    links.push({ raw, target, anchor });
  }
  return links;
}

function markdownTargets(content) {
  return markdownLinks(content).map(link => link.target).filter(Boolean);
}

function checkCoverageDoc(prose, skills, ruleCount, sourceCount, add) {
  const lines = prose.split('\n').map(line => line.trim());
  const summary = lines.find(line => line && !line.startsWith('#')) || '';
  const counts = [
    [/(?<![\d.+-])(\d+)\s*个\s*Skill\b/g, skills.length],
    [/(?<![\d.+-])(\d+)\s*份规则/g, ruleCount],
    [/(?<![\d.+-])(\d+)\s*个生产源码/g, sourceCount],
  ];
  if (counts.some(([pattern, expected]) => {
    const matches = [...summary.matchAll(pattern)];
    return matches.length !== 1 || Number(matches[0][1]) !== expected;
  })) {
    add('COVERAGE_DOC_COUNT_MISMATCH', COVERAGE_DOC,
      `Expected ${skills.length} skills, ${ruleCount} rules and ${sourceCount} production sources`);
  }

  const heading = '## 按职责查看';
  const start = lines.indexOf(heading);
  const cells = [];
  if (start !== -1) {
    for (const line of lines.slice(start + 1)) {
      if (/^#{1,2}\s/.test(line)) break;
      if (line.startsWith('|')) cells.push(line.split('|', 3)[1].trim());
    }
  }
  const names = cells.slice(2).map(cell => cell.replace(/^`([^`]+)`$/, '$1')).sort();
  if (start < 0 || start !== lines.lastIndexOf(heading) || !/^:?-+:?$/.test(cells[1])
    || names.length !== skills.length || names.some((name, i) => name !== skills[i])) {
    add('COVERAGE_DOC_TABLE_MISMATCH', COVERAGE_DOC, 'Expected one responsibility row per shipped skill');
  }
}

function checkSkillStructure({ pluginRoot = DEFAULT_ROOT, routes = ROUTES, skillIds = SKILL_IDS, companion = false } = {}) {
  const root = fs.realpathSync(pluginRoot);
  const issues = [];
  const files = [];
  const add = (code, file, detail) => issues.push({ code, file, detail });
  const relative = file => path.relative(root, file).split(path.sep).join('/');
  function read(file) {
    try { return fs.readFileSync(path.join(root, file), 'utf8'); }
    catch (error) { add('FILE_UNREADABLE', file, error.code || 'read_failed'); return null; }
  }
  function json(file) {
    const text = read(file);
    if (text === null) return null;
    try { return JSON.parse(text); }
    catch { add('JSON_INVALID', file, 'Expected valid JSON'); return null; }
  }
  function walk(directory) {
    let entries;
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); }
    catch (error) { add('DIRECTORY_UNREADABLE', relative(directory), error.code || 'read_failed'); return; }
    for (const entry of entries) {
      const target = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) add('SYMLINK_NOT_INSPECTED', relative(target), 'Linked assets are not inspected');
      else if (entry.isDirectory()) walk(target);
      else if (entry.isFile()) files.push(relative(target));
    }
  }
  if (companion && fs.existsSync(path.join(root, 'skills'))) {
    add('COMPANION_SKILLS_PRESENT', 'skills', 'Companion bundle must not duplicate skills/');
  }
  const directories = companion ? ['hooks', 'rules', 'lib'] : ['skills', 'hooks', 'rules', 'test'];
  for (const directory of directories) {
    const target = path.join(root, directory);
    if (!fs.existsSync(target)) continue;
    if (fs.lstatSync(target).isSymbolicLink()) add('SYMLINK_NOT_INSPECTED', directory, 'Linked asset root');
    else walk(target);
  }
  const packageJson = json('package.json');
  const manifest = companion ? null : json('test/test-manifest.json');
  const hooks = json('hooks/hooks.json');
  const declarations = Array.isArray(packageJson && packageJson.files) ? packageJson.files : [];
  // The allowlist is checked here; the package suite checks npm's actual archive selection.
  function requirePackaged(file) {
    const included = declarations.some(entry => typeof entry === 'string' && (
      file === entry.replace(/\/$/, '') || file.startsWith(`${entry.replace(/\/$/, '')}/`)
    ));
    if (!included) add('ASSET_NOT_PACKAGED', file, 'Missing from package.json files declarations');
  }
  const manifests = ['.claude-plugin/plugin.json', 'plugin.json', '.codex-plugin/plugin.json'];
  const surfaces = [...manifests, 'hooks.json'];
  if (companion || surfaces.some(file => fs.existsSync(path.join(root, file)))) {
    surfaces.forEach(requirePackaged);
    const allowed = new Set(['name', 'displayName', 'version', 'description', 'author', 'homepage', 'repository', 'suggestedPrompts']);
    for (const file of manifests) {
      const plugin = json(file);
      for (const field of ['name', 'version', 'description']) {
        if (typeof plugin?.[field] !== 'string' || !plugin[field].trim() || plugin[field] !== packageJson?.[field]) {
          add('PLUGIN_MANIFEST_MISMATCH', file, field + ' must match package.json');
        }
      }
      if (file === '.codex-plugin/plugin.json' && plugin?.skills !== './skills/') {
        add('CODEX_SKILLS_INVALID', file, 'Expected ./skills/');
      }
      if (file !== 'plugin.json') continue;
      for (const key of Object.keys(plugin || {})) {
        if (!allowed.has(key)) add('ANTIGRAVITY_KEY_INVALID', file, key);
      }
      if (Object.hasOwn(plugin || {}, 'displayName') && (typeof plugin.displayName !== 'string' || !plugin.displayName.trim())) {
        add('ANTIGRAVITY_METADATA_INVALID', file, 'displayName must be a non-empty string');
      }
      if (Object.hasOwn(plugin || {}, 'author')) {
        const a = plugin.author;
        const validAuthor = (typeof a === 'string' && a.trim().length > 0)
          || (a && typeof a === 'object' && !Array.isArray(a) && typeof a.name === 'string' && a.name.trim().length > 0);
        if (!validAuthor) add('ANTIGRAVITY_METADATA_INVALID', file, 'author must be a non-empty string or object with name');
      }
      if (Object.hasOwn(plugin || {}, 'repository') && (typeof plugin.repository !== 'string' || !plugin.repository.trim())) {
        add('ANTIGRAVITY_METADATA_INVALID', file, 'repository must be a non-empty string');
      }
      if (Object.hasOwn(plugin || {}, 'homepage') && (typeof plugin.homepage !== 'string' || !plugin.homepage.trim())) {
        add('ANTIGRAVITY_METADATA_INVALID', file, 'homepage must be a non-empty string');
      }
      const prompts = plugin?.suggestedPrompts;
      if (!Array.isArray(prompts) || prompts.length < 1 || prompts.length > 3
        || prompts.some(prompt => typeof prompt !== 'string' || !prompt.trim())) {
        add('ANTIGRAVITY_PROMPTS_INVALID', file, 'Expected one to three non-empty strings');
      }
    }

    const hashFile = 'hooks/skill-hashes.json';
    requirePackaged(hashFile);
    const hashes = json(hashFile);
    const digests = hashes?.skills;
    const ids = Array.isArray(skillIds) ? skillIds : [];
    if (hashes?.schemaVersion !== 1 || hashes.algorithm !== 'SHA-256' || hashes.eol !== 'lf'
      || !digests || typeof digests !== 'object' || Array.isArray(digests)
      || Object.keys(digests).length !== ids.length
      || ids.some(id => typeof digests[id] !== 'string' || !/^[a-f0-9]{64}$/i.test(digests[id]))) {
      add('SKILL_HASHES_INVALID', hashFile, 'Expected one LF SHA-256 digest per registered skill');
    } else if (!companion) {
      for (const id of ids) {
        const file = 'skills/' + id + '/SKILL.md';
        if (!files.includes(file)) continue;
        const content = read(file);
        if (content !== null && crypto.createHash('sha256').update(content.replace(/\r\n?/g, '\n')).digest('hex') !== digests[id].toLowerCase()) {
          add('SKILL_HASH_MISMATCH', file, 'Refresh ' + hashFile);
        }
      }
    }

    if (companion) {
      for (const name of ['check-delivery.js', 'check-skill-structure.js', 'install-antigravity-plugin.js']) {
        const file = 'lib/dw-tooling/scripts/' + name;
        requirePackaged(file);
        if (!files.includes(file) || !read(file)?.trim()) {
          add('COMPANION_RUNTIME_MISSING', file, 'Expected a non-empty companion script');
        }
      }
    }

    const matchers = {
      PreToolUse: '^(?:write_file|edit_file|replace_file_content|multi_replace_file_content|exit_plan_mode|Write|Edit|MultiEdit|ExitPlanMode|apply_patch)$',
      PostToolUse: '^(?:read_file|view_file|Read|write_file|edit_file|replace_file_content|multi_replace_file_content|Write|Edit|MultiEdit|apply_patch)$',
    };
    const native = json('hooks.json');
    try { inspectNativeHooksManifest(native); }
    catch (error) { add('ANTIGRAVITY_HOOK_INVALID', 'hooks.json', error.message); }
    const expected = [
      ['dw-session-start', 'SessionStart', 'hooks/session-start.js', 'node ./hooks/session-start.js --host=antigravity', 10],
      ['dw-skill-router', 'PreInvocation', 'hooks/skill-router.js', 'node ./hooks/skill-router.js --host=antigravity', 5],
      ['dw-delivery-pre-tool', 'PreToolUse', 'hooks/delivery-gate.js', 'node ./hooks/delivery-gate.js --host=antigravity --event=PreToolUse', 5],
      ['dw-delivery-post-tool', 'PostToolUse', 'hooks/delivery-gate.js', 'node ./hooks/delivery-gate.js --host=antigravity --event=PostToolUse', 5],
      ['dw-delivery-stop', 'Stop', 'hooks/delivery-gate.js', 'node ./hooks/delivery-gate.js --host=antigravity --event=Stop', 10],
    ];
    if (Object.keys(native || {}).length !== expected.length) add('ANTIGRAVITY_HOOK_INVALID', 'hooks.json', 'Expected five named groups');
    if (Object.keys(hooks?.hooks || {}).length !== expected.length) {
      add('STANDARD_HOOK_INVALID', 'hooks/hooks.json', 'Expected five hook events');
    }
    for (const [name, event, script, command, timeout] of expected) {
      const standardEvent = event === 'PreInvocation' ? 'UserPromptSubmit' : event;
      const groups = hooks?.hooks?.[standardEvent];
      const registration = groups?.[0];
      const handlersList = registration?.hooks;
      const standard = handlersList?.[0];
      const expectedCommand = 'node "${CLAUDE_PLUGIN_ROOT}/' + script + '"'
        + (script === 'hooks/delivery-gate.js' ? ' --event=' + event : '');
      if (!Array.isArray(groups) || groups.length !== 1 || registration?.matcher !== (matchers[event] || '')
        || !Array.isArray(handlersList) || handlersList.length !== 1 || standard?.type !== 'command'
        || Object.keys(registration).length !== 2 || Object.keys(standard).length !== 3
        || standard.command !== expectedCommand || standard.timeout !== timeout) {
        add('STANDARD_HOOK_INVALID', 'hooks/hooks.json', 'Invalid handler or matcher for ' + standardEvent);
      }
      const group = native?.[name];
      const groupKeys = Object.keys(group || {}).filter(key => key !== 'enabled');
      const enabledOk = !Object.hasOwn(group || {}, 'enabled') || group.enabled === true;
      const handlers = group?.[event];
      const grouped = event === 'PreToolUse' || event === 'PostToolUse';
      const entry = handlers?.[0];
      const validGroup = !grouped || (entry?.matcher === matchers[event] && Object.keys(entry).length === 2
        && Array.isArray(entry.hooks) && entry.hooks.length === 1);
      const handler = grouped ? entry?.hooks?.[0] : entry;
      if (!validGroup || !enabledOk || groupKeys.length !== 1 || groupKeys[0] !== event || !Array.isArray(handlers) || handlers.length !== 1
        || handler?.type !== 'command' || handler.command !== command || handler.timeout !== timeout
        || Object.keys(handler).some(key => !['type', 'command', 'timeout'].includes(key))) {
        add('ANTIGRAVITY_HOOK_INVALID', 'hooks.json', name + ' has an invalid ' + event + ' command or matcher');
      }
      if (!files.includes(script)) add('HOOK_MISSING', 'hooks.json', script);
      requirePackaged(script);
    }
  }

  for (const file of files) {
    if (/^(?:skills|rules)\//.test(file) && RUNTIME_DRAFT.test(path.posix.basename(file))) {
      add('RUNTIME_DEV_FILE_FORBIDDEN', file, 'Remove development notes and test drafts from runtime assets');
    }
    if (/^test\/fixtures\/.*\.md$/i.test(file)) {
      add('PACKAGED_MARKDOWN_FIXTURE_FORBIDDEN', file, 'Use structured data for packaged fixtures');
    }
  }

  const ruleFiles = files.filter(name => /^rules\/.+\.md$/i.test(name));
  for (const file of ruleFiles) {
    requirePackaged(file);
    const content = read(file);
    if (content === null) continue;
    if (lfBytes(content) > 24000) add('RULE_SIZE_EXCEEDED', file, 'Maximum 24000 UTF-8 bytes after LF normalization');
    if (!/^\uFEFF?[ \t]*---[ \t]*(?:\r?\n|$)/.test(content)) continue;
    try {
      const { trigger, description, globs } = frontmatter(content);
      if (!['always_on', 'model_decision', 'glob', 'manual'].includes(trigger)) add('RULE_TRIGGER_INVALID', file, 'Unsupported trigger');
      if (trigger === 'model_decision' && !description) add('RULE_DESCRIPTION_MISSING', file, 'Expected description');
      if (trigger === 'glob') {
        if (!globs) add('RULE_GLOBS_MISSING', file, 'Expected globs');
        else if (globs.split(',').some(segment => !segment.trim())) add('RULE_GLOBS_INVALID', file, 'Empty glob segment');
      }
    } catch (error) {
      add('RULE_FRONTMATTER_INVALID', file, error.message);
    }
  }
  const skillFiles = companion ? [] : files.filter(file => /^skills\/[^/]+\/SKILL\.md$/.test(file));
  const skills = skillFiles.map(file => file.split('/')[1]).sort();
  for (const file of skillFiles) {
    requirePackaged(file);
    const content = read(file);
    if (content === null) continue;
    const skillDir = file.split('/')[1];
    const lineLimit = skillDir === 'dw-file-governance' ? 120 : 200;
    if (lfBytes(content) >= 18000) add('SKILL_SIZE_EXCEEDED', file, 'Expected fewer than 18000 UTF-8 bytes after LF normalization');
    if (content.split(/\r?\n/).length > lineLimit) add('SKILL_LINES_EXCEEDED', file, `Maximum ${lineLimit} lines`);
    let fields;
    try { fields = frontmatter(content); }
    catch (error) {
      if (error.code !== 'SKILL_FRONTMATTER_YAML_INVALID') throw error;
      add('SKILL_FRONTMATTER_YAML_INVALID', file, error.message);
      continue;
    }
    if (fields.name !== skillDir) add('SKILL_NAME_MISMATCH', file, 'Frontmatter name must match its directory');
    if (!fields.description) add('SKILL_DESCRIPTION_MISSING', file, 'Discovery description is required');
    else {
      const metadata = content.split(/\r?\n---(?:\r?\n|$)/, 1)[0];
      if (!/^description: +"Use when (?:[^"\\\r\n]|\\.)+\)\."$/m.test(metadata)
        || !/^Use when .+ \(.+\)\.$/.test(fields.description)) {
        add('SKILL_DESCRIPTION_INVALID', file, 'Expected description: "Use when ... (...)."');
      }
    }
  }
  const registered = Array.isArray(skillIds) ? skillIds : [];
  if (!companion) {
    for (const name of registered) {
      if (!skills.includes(name)) add('REGISTERED_SKILL_MISSING', 'hooks/skill-router.js', String(name));
    }
    for (const name of skills) {
      if (!registered.includes(name)) add('SKILL_NOT_REGISTERED', `skills/${name}/SKILL.md`, 'Missing explicit-call registration');
    }
  }
  if (new Set(registered).size !== registered.length) add('DUPLICATE_SKILL_ID', 'hooks/skill-router.js', 'Skill IDs must be unique');
  // existsSync alone accepts non-portable spelling on case-insensitive volumes.
  const entries = new Map();
  function exactSpelling(target) {
    let current = root;
    for (const part of path.relative(root, target).split(path.sep).filter(Boolean)) {
      if (!entries.has(current)) entries.set(current, new Set(fs.readdirSync(current)));
      if (!entries.get(current).has(part)) return false;
      current = path.join(current, part);
    }
    return true;
  }
  const anchorCache = new Map();
  function getAnchors(relMdFile) {
    if (!anchorCache.has(relMdFile)) {
      const content = read(relMdFile);
      anchorCache.set(relMdFile, content === null ? new Set() : extractHeadingAnchors(content));
    }
    return anchorCache.get(relMdFile);
  }
  const runtimeSources = files.filter(isProductionSource).sort();
  for (const file of files.filter(file => file.toLowerCase().endsWith('.md'))) {
    const { prose, linkProse, unclosedLine } = scanMarkdown(read(file) || '');
    if (unclosedLine) add('MARKDOWN_FENCE_UNCLOSED', file, `Unclosed code fence at line ${unclosedLine}`);
    if (!companion && file === COVERAGE_DOC) checkCoverageDoc(prose, skills, ruleFiles.length, runtimeSources.length, add);
    for (const { raw, target, anchor } of linksFromProse(linkProse)) {
      if (!target) {
        if (anchor && !getAnchors(file).has(anchor.toLowerCase())) {
          add('LINK_ANCHOR_MISSING', file, raw);
        }
        continue;
      }
      if (/^(?:[a-z]:|file:|[/\\])/i.test(target)) {
        add('LINK_OUTSIDE_PLUGIN', file, target);
        continue;
      }
      const resolved = path.resolve(root, path.dirname(file), target);
      if (!inside(root, resolved)) add('LINK_OUTSIDE_PLUGIN', file, target);
      else if (companion && relative(resolved).startsWith('skills/')) continue;
      else if (!fs.existsSync(resolved)) add('LINK_MISSING', file, target);
      else if (!inside(root, fs.realpathSync(resolved))) add('LINK_OUTSIDE_PLUGIN', file, target);
      else if (!exactSpelling(resolved)) add('LINK_CASE_MISMATCH', file, target);
      else {
        const relResolved = relative(resolved);
        // A valid source link can still break after installation if its target is
        // omitted. Check tracked asset paths, excluding npm's automatic root files.
        if (files.includes(relResolved)) requirePackaged(relResolved);
        if (anchor && relResolved.endsWith('.md') && !getAnchors(relResolved).has(anchor.toLowerCase())) {
          add('LINK_ANCHOR_MISSING', file, raw);
        }
      }
    }
  }
  if (!companion) {
    const hub = 'skills/development-workflow/SKILL.md';
    const hubTargets = new Set(markdownTargets(read(hub) || '').map(target => path.resolve(root, path.dirname(hub), target)));
    for (const name of skills.filter(name => name !== 'development-workflow')) {
      if (!hubTargets.has(path.join(root, 'skills', name, 'SKILL.md'))) add('SKILL_NOT_IN_HUB', hub, name);
    }
    const routeIds = new Set();
    for (const route of routes || []) {
      if (routeIds.has(route.id)) add('DUPLICATE_ROUTE_ID', 'hooks/skill-router.js', route.id);
      routeIds.add(route.id);
      const named = [...String(route.context || '').matchAll(/development-workflow:([a-z0-9-]+)/g)].map(match => match[1]);
      const targets = Array.isArray(route.skills) ? route.skills : named;
      if (!targets.length) add('ROUTE_TARGET_MISSING', 'hooks/skill-router.js', `${route.id}: no declared target`);
      if (Array.isArray(route.skills) && (named.some(name => !targets.includes(name)) || targets.some(name => !named.includes(name)))) {
        add('ROUTE_TARGET_MISMATCH', 'hooks/skill-router.js', route.id);
      }
      for (const name of new Set([...targets, ...named])) {
        if (!skills.includes(name)) add('ROUTE_TARGET_MISSING', 'hooks/skill-router.js', `${route.id}: ${name}`);
      }
    }
  }
  for (const groups of Object.values((hooks && hooks.hooks) || {})) {
    for (const group of Array.isArray(groups) ? groups : []) {
      for (const hook of Array.isArray(group?.hooks) ? group.hooks : []) {
        for (const match of String(hook?.command || '').matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}[\\/](hooks[\\/][a-z0-9._-]+\.js)/gi)) {
          const file = match[1].replace(/\\/g, '/');
          if (!files.includes(file)) add('HOOK_MISSING', 'hooks/hooks.json', file);
          requirePackaged(file);
        }
      }
    }
  }
  const scripts = files.filter(file => /^(?:hooks\/|skills\/[^/]+\/scripts\/).+\.(?:js|ps1)$/.test(file));
  let testFiles = [];
  if (!companion) {
    const all = manifest && manifest.suites && manifest.suites.all;
    if (!all || !Array.isArray(all.tests)) add('ALL_SUITE_MISSING', 'test/test-manifest.json', 'An explicit complete suite is required');
    const registeredTests = new Set((all && Array.isArray(all.tests) ? all.tests : []).flatMap(test => test && Array.isArray(test.args) ? test.args : []).filter(arg => typeof arg === 'string' && arg.endsWith('.test.js')));
    testFiles = files.filter(file => /^test\/[^/]+\.test\.js$/.test(file));
    for (const file of testFiles) {
      if (!registeredTests.has(file)) add('TEST_NOT_REGISTERED', file, 'Missing from the all suite');
      requirePackaged(file);
    }
    for (const file of registeredTests) {
      if (!testFiles.includes(file)) add('REGISTERED_TEST_MISSING', 'test/test-manifest.json', file);
    }
    runtimeSources.forEach(requirePackaged);
    requirePackaged(COVERAGE_CATALOG);
    const coverage = json(COVERAGE_CATALOG);
    const validCatalog = coverage && typeof coverage === 'object' && !Array.isArray(coverage)
      && coverage.schemaVersion === 1 && Array.isArray(coverage.entries);
    if (!validCatalog) add('COVERAGE_CATALOG_INVALID', COVERAGE_CATALOG, 'Expected schemaVersion 1 and an entries array');
    const covered = new Set();
    const enforcementModes = new Set(['advisory', 'validation', 'opt-in-runtime']);
    for (const [index, entry] of (validCatalog ? coverage.entries : []).entries()) {
      const label = `entries[${index}]`;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        add('COVERAGE_ENTRY_INVALID', COVERAGE_CATALOG, `${label}: expected an object`);
        continue;
      }
      if (!isCanonicalRelativePath(entry.path)) {
        add('COVERAGE_ENTRY_INVALID', COVERAGE_CATALOG, `${label}: expected a canonical relative source path`);
      } else {
        if (covered.has(entry.path)) add('COVERAGE_SOURCE_DUPLICATE', COVERAGE_CATALOG, entry.path);
        covered.add(entry.path);
        if (!runtimeSources.includes(entry.path)) add('COVERAGE_SOURCE_MISSING', COVERAGE_CATALOG, entry.path);
      }
      if (typeof entry.owner !== 'string' || !skills.includes(entry.owner) || !registered.includes(entry.owner)) {
        add('COVERAGE_OWNER_MISSING', COVERAGE_CATALOG, `${label}: owner must name a shipped, registered skill`);
      }
      if (!enforcementModes.has(entry.enforcement)) add('COVERAGE_ENTRY_INVALID', COVERAGE_CATALOG, `${label}: unknown enforcement`);
      if (typeof entry.limits !== 'string' || !entry.limits.trim()) add('COVERAGE_ENTRY_INVALID', COVERAGE_CATALOG, `${label}: limits are required`);
      if (!Array.isArray(entry.tests) || entry.tests.length === 0) {
        add('COVERAGE_ENTRY_INVALID', COVERAGE_CATALOG, `${label}: at least one registered test is required`);
        continue;
      }
      for (const test of entry.tests) {
        if (!isCanonicalRelativePath(test)) {
          add('COVERAGE_ENTRY_INVALID', COVERAGE_CATALOG, `${label}: invalid test path`);
          continue;
        }
        if (!testFiles.includes(test)) add('COVERAGE_TEST_MISSING', COVERAGE_CATALOG, `${label}: ${test}`);
        if (!registeredTests.has(test)) add('COVERAGE_TEST_NOT_REGISTERED', COVERAGE_CATALOG, `${label}: ${test}`);
      }
    }
    for (const file of runtimeSources) {
      if (!covered.has(file)) add('SOURCE_NOT_CATALOGED', file, 'Missing implementation/owner/test mapping');
    }
  }
  return {
    ok: issues.length === 0,
    scope: 'Read-only metadata, links, declared package assets, routing targets, source coverage and test registration; not executed test coverage, runtime or host acceptance',
    skills, scripts, runtimeSources, testFiles, issues,
  };
}

if (require.main === module) {
  if (process.argv.slice(2).some(arg => arg !== '--json')) {
    console.error('Usage: node check-skill-structure.js [--json]');
    process.exitCode = 2;
  } else {
    const result = checkSkillStructure();
    if (process.argv.includes('--json')) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(`${result.ok ? 'PASS' : 'FAIL'}: ${result.skills.length} skills, ${result.scripts.length} scripts, ${result.runtimeSources.length} runtime sources, ${result.testFiles.length} test files`);
      result.issues.forEach(issue => console.log(`${issue.code}: ${issue.file}: ${issue.detail}`));
      console.log(result.scope);
    }
    process.exitCode = result.ok ? 0 : 1;
  }
}

module.exports = { scanMarkdown, checkSkillStructure, frontmatter, markdownTargets, markdownLinks, gfmHeadingSlug, extractHeadingAnchors };
