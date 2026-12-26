#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { fileURLToPath } = require('node:url');
const { scanMarkdown } = require('./check-skill-structure');
const { assertNoLinkedAncestors, isWithin } = require('../../../hooks/session-rules');

const jargon = '门禁 护栏 冻结 账本 统计口径 全量体检 闭环 抓手 赋能 高杠杆 看门狗 水位 兜底'.split(' ');
const informal = '台账 全绿 底座 拍板 单兵'.split(' ');
const exemptDomains = new Set(['example.com', 'example.org', 'example.net', 'users.noreply.github.com']);
const email = /(?<![\w.+%-])[\w.+%-]+@((?:[a-z0-9-]+\.)+[a-z]{2,})\b/gi;
const secret = /-----BEGIN (?:[A-Z0-9 -]+ )?PRIVATE KEY-----|\b(?:sk-(?:proj-)?[\w-]{16,}|gh[pousr]_[\w]{16,}|AIza[\w-]{30,}|AKIA[A-Z0-9]{16}|xox[baprs]-[\w-]{10,})/;
const personalHome = /(?:[a-z]:[\\/]+users|\/(?:users|home))[\\/]+(?!<[^>\n]+>|(?:your-user|username|user|example|tester|alice)(?=[\\/,;:)\]'"，。]|\.(?:\s|$)|$))[^\\/\s<>"']+/i;
const localPath = /(?:file:\/\/(?:localhost)?\/|[a-z]:[\\/]+users[\\/]+|(?<![\w./\\-])\/(?:users|home)\/)(?:[\p{L}\p{N}_.-]+(?: +[\p{L}\p{N}_.-]+)+(?=[\\/)\]"'，。；]|$))?[^\s<>"')\]?#，。；]*/gimu;
const credits = /\bPROPRIETARY_CREDITS\b(?![ \t]*=[ \t]*0(?!\w|\.\d))|\b(?:AI|compute|platform)[ -]+credits?\b|(?:消耗了?|平台|扣除|购买|充值|剩余|可用|计费|花费|支付|(?<!\d)\d+)\s*积分/i;
const change = /(?:从|由)\s*[+-]?\d+(?:\.\d+)?\s*%\s*(?:升至|降至|提高到|提升至|降到|增加到|减少到|变为|增至)\s*[+-]?\d+(?:\.\d+)?\s*%|\bfrom\s+[+-]?\d+(?:\.\d+)?\s*%\s+to\s+[+-]?\d+(?:\.\d+)?\s*%/gi;

// Pair equal-width runs within a paragraph or list item. Advance past each whole span,
// leaving unmatched delimiters and the surrounding prose visible.
function stripSpans(text) {
  return text.split(/(\n\s*\n|\n(?=(?:[ \t]*>)*[ \t]*(?:[-*+]|\d+[.)])\s))/).map(paragraph => {
    const runs = [...paragraph.matchAll(/`+/g)];
    const last = new Map();
    for (const run of runs) {
      const width = run[0].length;
      const previous = last.get(width);
      if (previous) previous.close = run;
      last.set(width, run);
    }
    const output = [];
    let start = 0;
    for (const run of runs) {
      if (run.index < start || !run.close) continue;
      output.push(paragraph.slice(start, run.index), ' ');
      start = run.close.index + run[0].length;
    }
    return output.join('') + paragraph.slice(start);
  }).join('');
}

function listContext(line, inList, quote) {
  const body = line.replace(/^(?: {0,3}>[ \t]?)+/, '');
  // An indented quote can interrupt an outer list without ending it.
  if (body !== line) quote.outer ??= inList && /^\s/.test(line);
  else if (quote.outer !== undefined) {
    inList = quote.outer;
    quote.outer = undefined;
  }
  if (/^\s*(?:[-*+]|\d+[.)])\s/.test(body)) return true;
  return /^\S/.test(body) ? false : inList;
}

function deliveryProse(text, options = {}) {
  let canIndent = true, inList = Boolean(options.inList);
  const quote = {};
  const prose = scanMarkdown(text).prose.split('\n').map(line => {
    inList = listContext(line, inList, quote);
    if (canIndent && !inList && /^(?: {4}| {0,3}\t)/.test(line)) return '';
    canIndent = !line.trim();
    return line;
  }).join('\n');
  return stripSpans(prose)
    .replace(/^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)+\|?[ \t]*$/gm, '');
}

function hasMath(text) {
  const value = text.replace(/\\[\\$]/g, ' ')
    // In a price pair the next dollar starts another amount. Keep numeric
    // expressions intact when the next dollar could instead close the math.
    .replace(/\$\d+(?:,\d{3})*(?:\.\d+)?[kmbt]?(?![\w$]|[.,]\d)(?=[^$\n]*\$\d)/gi, ' ');
  if (/\$\$[^$]+\$\$/.test(value)) return true;
  // Test adjacent dollar positions without consuming a possible next opener.
  for (const match of value.matchAll(/(?=\$([^$\n]+)\$)/g)) {
    const inner = match[1];
    if (!inner.trim() || /^\s|\s$/.test(inner)) continue;
    if (/^\d[\d,.]*(?:-|–|—)$/i.test(inner) && /\d/.test(value[match.index + inner.length + 2])) continue;
    if (/^(?:dw-[a-z0-9-]+|development-workflow|check-updates)\b/i.test(inner)
      && /^(?:dw-|development-workflow|check-updates)/i.test(value.slice(match.index + inner.length + 2))) continue;
    return true;
  }
  return false;
}

function report(errors, warnings, checked, options) {
  return { ok: !errors.length && !(options.strictWarn && warnings.length), errors, warnings, checked };
}

function requireEvidence(content, options, fail) {
  // Status labels and qualifiers often appear in code formatting. Check the original.
  if (options.requireWrapupChecks && (content.match(/\b(?:PASS|NOT_APPLICABLE|HOLD|UNVERIFIED)\b/g) || []).length < 5) {
    fail('wrapup', 'Include all five wrap-up statuses.');
  }
  const required = options.requireQualifiers || [];
  for (const qualifier of (Array.isArray(required) ? required : required.split(',').map(item => item.trim()))) {
    const literal = qualifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!new RegExp('(?<!\\w)' + literal + '(?!\\w)').test(content)) {
      fail('qualifier', 'Restore the required qualifier ' + qualifier);
    }
  }
}

function decodeText(content) {
  if (typeof content === 'string') {
    if (content.includes('\0')) return null;
    return content.startsWith('\uFEFF') ? content.slice(1) : content;
  }
  if (content.includes(0)) return null;
  try { return new TextDecoder('utf-8', { fatal: true }).decode(content); }
  catch { return null; }
}

function hasPersonalHome(prose, { allowedFileRoots = [], allowEmbeddedInAllowedRoots }) {
  for (const [raw] of prose.matchAll(localPath)) {
    const link = /^file:/i.test(raw);
    let text = raw;
    if (link) {
      try { text = decodeURIComponent(raw); } catch { /* Inspect the literal path. */ }
    }
    if (!personalHome.test(text)) continue;
    if (!allowedFileRoots.length || (!link && !allowEmbeddedInAllowedRoots)) return true;
    try {
      const file = link ? fileURLToPath(raw) : raw;
      if (!path.isAbsolute(file) || !allowedFileRoots.some(root => isWithin(root, file))) return true;
      assertNoLinkedAncestors(path.parse(file).root, file);
    } catch { return true; }
  }
  return false;
}

function displayPath(root, file) {
  return isWithin(root, file) ? path.relative(root, file).split(path.sep).join('/') || '.' : path.basename(file);
}

function checkDeliveryText(content, options = {}) {
  const file = options.file ? displayPath(process.cwd(), options.file) : '<text>';
  const errors = [], warnings = [];
  const fail = (rule, message) => errors.push({ file, rule, message });
  const warn = (rule, message) => warnings.push({ file, rule, message });
  content = decodeText(content);
  if (content === null) {
    fail('binary-or-encoding', 'Expected UTF-8 text.');
    return report(errors, warnings, [file], options);
  }
  const prose = deliveryProse(content, options);
  const visible = prose.replace(/file:\/\/(?:localhost)?\/[^\s<>"，。；)]+/gi, ' ');
  if (hasMath(visible)) fail('math', 'Escape paired dollar signs or use inline code.');
  if (/\[(?:TBD|TODO|FIXME)\]/i.test(prose)) fail('placeholder', 'Resolve the placeholder.');
  if (prose.includes('——')) fail('em-dash', 'Remove repeated em dashes.');
  if ([...prose.matchAll(email)].some(m => !exemptDomains.has(m[1].toLowerCase()))) fail('email', 'Remove personal email addresses.');
  if (secret.test(prose)) fail('secret', 'Remove credential-like text.');
  if (hasPersonalHome(prose, options)) fail('home-path', 'Replace personal home paths with placeholders.');
  if (/conversation:\/\//i.test(prose)) fail('conversation', 'Remove private conversation links.');
  if (credits.test(prose)) fail('credits', 'Use portable units for billing.');

  requireEvidence(content, options, fail);
  const plain = visible.replace(/"[^"\n]{1,80}"|“[^”\n]{1,80}”|「[^」\n]{1,80}」/g, ' ')
    .replace(/冻结(?:权重|参数|层)|(?:权重|参数|梯度|层)冻结|门控(?:网络|单元|机制)|MoE\s*门控/g, ' ');
  for (const word of [...jargon, ...informal]) {
    if (plain.includes(word)) warn((jargon.includes(word) ? 'jargon-' : 'informal-') + word, 'Clarify “' + word + '”.');
  }
  if (/(?:^|[，。；,;\s])不是[^，。；\n]{1,30}而是[^，。；\n]{1,30}/.test(plain)) {
    warn('empty-contrast', 'State the action and outcome directly.');
  }
  for (const m of prose.matchAll(change)) {
    const nearby = prose.slice(Math.max(0, m.index - 60), m.index + m[0].length + 60);
    if (!/(?:^|[^a-z])pp\b|百分点|\bpercentage points?\b/i.test(nearby)) {
      warn('percentage-points', 'Specify the change in percentage points (pp).');
      break;
    }
  }
  return report(errors, warnings, [file], options);
}

function checkHandoffDir(directory, options = {}) {
  const root = path.resolve(directory);
  const errors = [], warnings = [], checked = [];
  const fail = (rule, message, file = root) => errors.push({ file: displayPath(root, file), rule, message });
  const key = file => fs.realpathSync.native(file);
  const manifest = path.join(root, 'SHA256SUMS');
  const snapshots = path.join(root, 'snapshots');
  const sealedDirs = new Map();
  const manifestKeys = new Set();
  const listed = new Set();
  const documents = [];
  let snapshotCount = 0;
  function walk(dir, sealedKind = null) {
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) throw new Error('Linked entry refused');
      if (stat.isDirectory()) {
        walk(file, dir === root ? sealedDirs.get(key(file)) : sealedKind);
        continue;
      }
      if (!stat.isFile()) throw new Error('Invalid handoff entry');
      const fileKey = key(file);
      if (manifestKeys.has(fileKey)) continue;
      if (sealedKind) {
        const snapshot = sealedKind === 'snapshots';
        if (snapshot) snapshotCount++;
        if (!listed.has(fileKey)) {
          fail(snapshot ? 'snapshot' : 'backup', (snapshot ? 'Snapshot' : 'Backup') + ' missing from SHA256SUMS.', file);
        }
      } else if (/\.md$/i.test(name)) {
        const content = fs.readFileSync(file);
        if (options.requireWrapupChecks || options.requireQualifiers) documents.push(content);
        const result = checkDeliveryText(content, { file: displayPath(root, file) });
        errors.push(...result.errors);
        warnings.push(...result.warnings);
        checked.push(...result.checked);
      }
    }
  }
  function verifyManifest(baseDir, manifestFile) {
    assertNoLinkedAncestors(path.parse(root).root, manifestFile);
    if (!fs.lstatSync(manifestFile).isFile()) throw new Error('Missing regular SHA256SUMS');
    checked.push(displayPath(root, manifestFile));
    manifestKeys.add(key(manifestFile));
    const sums = decodeText(fs.readFileSync(manifestFile));
    if (sums === null) {
      fail('binary-or-encoding', 'Expected UTF-8 text.', manifestFile);
      return;
    }
    let validEntries = 0;
    for (const line of sums.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const m = /^([a-f0-9]{64}) [ *](.+)$/i.exec(line);
      if (!m || /[:\0]/.test(m[2]) || m[2].split(/[\\/]/).some(p => !p || (p !== '.' && /[. ]$/.test(p)))) {
        fail('checksum-entry', 'Malformed or unsafe SHA256SUMS entry.', manifestFile);
        continue;
      }
      const file = path.resolve(baseDir, m[2].replace(/\\/g, '/'));
      try {
        assertNoLinkedAncestors(baseDir, file);
        if (!isWithin(baseDir, file) || !fs.lstatSync(file).isFile()) throw new Error('Expected a regular file');
        const digest = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
        if (digest !== m[1].toLowerCase()) fail('checksum', 'SHA-256 mismatch.', file);
        else {
          listed.add(key(file));
          validEntries++;
        }
      } catch {
        fail('checksum-entry', 'Missing, linked or unreadable SHA256SUMS target.', file);
      }
    }
    if (!validEntries) fail('checksum-empty', 'SHA256SUMS requires a valid entry.', manifestFile);
  }
  try {
    assertNoLinkedAncestors(path.parse(root).root, root);
    const hasRootManifest = fs.existsSync(manifest);
    if (hasRootManifest) verifyManifest(root, manifest);
    for (const kind of ['snapshots', 'backups']) {
      const dir = path.join(root, kind);
      const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (!stat) continue;
      if (!stat.isDirectory()) throw new Error('Expected a handoff directory');
      const dirKey = key(dir);
      sealedDirs.set(dirKey, kind);
      const covered = new Set();
      if (kind === 'snapshots' && hasRootManifest) {
        for (const file of listed) {
          if (isWithin(dirKey, file)) covered.add(path.relative(dirKey, file).split(path.sep, 1)[0]);
        }
      }
      for (const name of fs.readdirSync(dir)) {
        const bundle = path.join(dir, name);
        const child = fs.lstatSync(bundle);
        if (child.isSymbolicLink()) throw new Error('Linked entry refused');
        if (!child.isDirectory()) continue;
        const local = path.join(bundle, 'SHA256SUMS');
        if (fs.existsSync(local)) verifyManifest(bundle, local);
        else if (kind === 'snapshots' && !covered.has(name)) {
          fail('snapshot', 'Missing snapshot SHA256SUMS.', bundle);
        }
      }
    }
    if (!manifestKeys.size) throw new Error('Missing SHA256SUMS');
    walk(root);
    if (options.requireWrapupChecks || options.requireQualifiers) {
      requireEvidence(documents.join('\n'), options, fail);
    }
    if (fs.existsSync(snapshots) && !snapshotCount) fail('snapshot', 'Empty snapshots directory.', snapshots);
  } catch {
    fail('handoff', 'Missing, unreadable or linked handoff file or directory.');
  }
  return report(errors, warnings, checked, options);
}

function runCheckDelivery(argv = process.argv.slice(2)) {
  const options = {};
  const files = [], directories = [], errors = [], warnings = [], checked = [];
  const invalid = () => { throw new Error('Invalid arguments. Supply --stdin, files or --handoff-dir <dir>.'); };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--strict-warn') options.strictWarn = true;
    else if (arg === '--require-wrapup-checks') options.requireWrapupChecks = true;
    else if (arg === '--stdin') {
      if (files.includes(null)) invalid();
      files.push(null);
    }
    else if (arg === '--handoff-dir' || arg === '--require-qualifiers') {
      const value = argv[++i];
      if (!value?.trim() || value.startsWith('--')) invalid();
      if (arg === '--handoff-dir') directories.push(value);
      else {
        (options.requireQualifiers ??= []).push(...value.split(',').map(s => s.trim()));
        if (options.requireQualifiers.includes('')) invalid();
      }
    } else if (arg !== '--json') {
      if (arg.startsWith('-')) invalid();
      files.push(arg);
    }
  }
  if (!files.length && !directories.length) invalid();
  function collect(result) {
    errors.push(...result.errors);
    warnings.push(...result.warnings);
    checked.push(...result.checked);
  }
  for (const file of files) {
    collect(checkDeliveryText(fs.readFileSync(file ?? 0), { ...options, file: file ?? '<stdin>' }));
  }
  for (const dir of directories) collect(checkHandoffDir(dir, options));
  return report(errors, warnings, checked, options);
}

function main(argv) {
  let result;
  try {
    result = runCheckDelivery(argv);
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    result = report([{ rule: 'usage', message: error.path ? 'Unable to read input (' + error.code + ').' : error.message }], [], [], {});
    process.exitCode = 2;
  }
  if (argv.includes('--json')) console.log(JSON.stringify(result));
  else {
    for (const [level, issues] of [['ERROR', result.errors], ['WARN', result.warnings]]) {
      for (const issue of issues) console.log(level, issue.file || '', issue.rule, issue.message);
    }
    console.log(`${result.checked.length} checked, ${result.errors.length} errors, ${result.warnings.length} warnings`);
  }
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { main, scanMarkdown, listContext, checkDeliveryText, checkHandoffDir, runCheckDelivery };
