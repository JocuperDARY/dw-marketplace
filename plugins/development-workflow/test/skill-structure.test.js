'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { checkSkillStructure, frontmatter, markdownTargets, scanMarkdown } = require('../skills/dw-tooling/scripts/check-skill-structure.js');
const catalogPath = 'skills/dw-tooling/references/automation-coverage.json';

function coverageEntry(overrides = {}) {
  return { path: 'hooks/session-start.js', owner: 'dw-writing', enforcement: 'advisory',
    tests: ['test/sample.test.js'], limits: 'Fixture only; no host acceptance.', ...overrides };
}

function catalog(entries = [coverageEntry()]) {
  return { schemaVersion: 1, scope: 'Source inventory and test references, not execution evidence.', entries };
}

const samples = {
  'development-workflow': '---\nname: development-workflow\ndescription: "Use when coordinating work (workflow)."\n---\n[Writing](../dw-writing/SKILL.md)\n',
  'dw-writing': '---\nname: dw-writing\ndescription: "Use when writing (prose)."\n---\n[Hub](../development-workflow/SKILL.md)\n',
};

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-structure-'));
  const put = (file, value) => {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value));
  };
  put('package.json', { files: ['skills/', 'hooks/', 'rules/', 'test/'] });
  for (const [id, text] of Object.entries(samples)) put('skills/' + id + '/SKILL.md', text);
  put('hooks/hooks.json', { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/session-start.js"' }] }] } });
  put('hooks/session-start.js', "'use strict';\n");
  put('test/sample.test.js', "'use strict';\n");
  put('test/test-manifest.json', { suites: { all: { tests: [{ name: 'sample', command: 'node', args: ['test/sample.test.js'] }] } } });
  put(catalogPath, catalog());
  const options = {
    pluginRoot: root,
    skillIds: ['development-workflow', 'dw-writing'],
    routes: [{ id: 'writing', skills: ['dw-writing'], context: 'Use development-workflow:dw-writing.' }],
  };
  return { root, put, options };
}

const verificationDescription = 'Use when 准备声称变更完成、修复有效、行为等价或性能提升，或需要按一致性、完整性和正确性评估证据 (3C verification: Consistency, Completeness, Correctness, functional equivalence, and evidence audit).';
const header = body => '---\n' + body + '\n---';
const invalidCode = 'SKILL_FRONTMATTER_YAML_INVALID';

function hosts(put) {
  const meta = { name: 'development-workflow', version: '1.0.0', description: 'Fixture' };
  put('package.json', { ...meta, files: ['skills/', 'lib/', 'hooks/', 'rules/', 'test/', 'plugin.json', '.claude-plugin/', '.codex-plugin/', 'hooks.json'] });
  put('.claude-plugin/plugin.json', meta);
  put('.codex-plugin/plugin.json', { ...meta, skills: './skills/' });
  const plugin = { ...meta, displayName: 'Development Workflow', suggestedPrompts: ['验证'] };
  put('plugin.json', plugin);
  const hooks = {
    'dw-session-start': { SessionStart: [{ type: 'command', command: 'node ./hooks/session-start.js --host=antigravity', timeout: 10 }] },
    'dw-skill-router': { PreInvocation: [{ type: 'command', command: 'node ./hooks/skill-router.js --host=antigravity', timeout: 5 }] },
    'dw-delivery-pre-tool': { PreToolUse: [{ matcher: '^(?:write_file|edit_file|replace_file_content|multi_replace_file_content|exit_plan_mode|Write|Edit|MultiEdit|ExitPlanMode|apply_patch)$', hooks: [
      { type: 'command', command: 'node ./hooks/delivery-gate.js --host=antigravity --event=PreToolUse', timeout: 5 },
    ] }] },
    'dw-delivery-post-tool': { PostToolUse: [{ matcher: '^(?:read_file|view_file|Read|write_file|edit_file|replace_file_content|multi_replace_file_content|Write|Edit|MultiEdit|apply_patch)$', hooks: [
      { type: 'command', command: 'node ./hooks/delivery-gate.js --host=antigravity --event=PostToolUse', timeout: 5 },
    ] }] },
    'dw-delivery-stop': { Stop: [
      { type: 'command', command: 'node ./hooks/delivery-gate.js --host=antigravity --event=Stop', timeout: 10 },
    ] },
  };
  const standard = {};
  for (const group of Object.values(hooks)) {
    const [[event, [entry]]] = Object.entries(group);
    const handler = entry.hooks?.[0] || entry;
    const command = handler.command.replace('node ./hooks/', 'node "${CLAUDE_PLUGIN_ROOT}/hooks/')
      .replace(' --host=antigravity', '"');
    standard[event === 'PreInvocation' ? 'UserPromptSubmit' : event] = [
      { matcher: entry.matcher || '', hooks: [{ ...handler, command }] },
    ];
  }
  put('hooks/hooks.json', { hooks: standard });
  put('hooks.json', hooks);
  put('hooks/skill-router.js', '');
  put('hooks/delivery-gate.js', '');
  put('hooks/skill-hashes.json', {
    schemaVersion: 1, algorithm: 'SHA-256', eol: 'lf',
    skills: Object.fromEntries(Object.entries(samples).map(([id, text]) => [
      id, require('node:crypto').createHash('sha256').update(text).digest('hex'),
    ])),
  });
  put(catalogPath, catalog([coverageEntry(), coverageEntry({ path: 'hooks/skill-router.js' }), coverageEntry({ path: 'hooks/delivery-gate.js' })]));
  return { plugin, hooks, standard };
}

const cases = [
  ['five hook groups and LF skill digests are checked independently', ({ put, options }) => {
    const { hooks, standard } = hosts(put);
    for (const broken of [{}, { ...standard, Extra: [] },
      { ...standard, Stop: [{ ...standard.Stop[0], hooks: [{ ...standard.Stop[0].hooks[0], extra: true }] }] },
      { ...standard, Stop: [] }, { ...standard, SessionStart: [null] },
      { ...standard, UserPromptSubmit: [{ matcher: '', hooks: [] }] },
      { ...standard, PreToolUse: [{ ...standard.PreToolUse[0], matcher: '.*' }] },
      { ...standard, PostToolUse: [{ ...standard.PostToolUse[0], hooks: [{ type: 'command', command: '' }] }] }]) {
      put('hooks/hooks.json', { hooks: broken });
      assert(checkSkillStructure(options).issues.some(i => i.code === 'STANDARD_HOOK_INVALID'));
    }
    put('hooks/hooks.json', { hooks: standard });
    for (const key of Object.keys(hooks)) {
      const partial = { ...hooks };
      put('hooks.json', { ...hooks, [key]: { ...hooks[key], enabled: false } });
      assert(checkSkillStructure(options).issues.some(i => i.code === 'ANTIGRAVITY_HOOK_INVALID'), key);
      delete partial[key];
      put('hooks.json', partial);
      assert(checkSkillStructure(options).issues.some(i => i.code === 'ANTIGRAVITY_HOOK_INVALID'));
    }
    put('hooks.json', { ...hooks, 'dw-delivery-pre-tool': { PreToolUse: hooks['dw-delivery-pre-tool'].PreToolUse[0].hooks } });
    assert(checkSkillStructure(options).issues.some(i => i.code === 'ANTIGRAVITY_HOOK_INVALID'));
    put('hooks.json', hooks);
    const file = 'skills/dw-writing/SKILL.md';
    put(file, samples['dw-writing'].replace(/\n/g, '\r\n'));
    assert.deepStrictEqual(checkSkillStructure(options).issues, []);
    put(file, samples['dw-writing'] + 'Changed');
    assert(checkSkillStructure(options).issues.some(i => i.code === 'SKILL_HASH_MISMATCH'));
    put('hooks/skill-hashes.json', { schemaVersion: 1, algorithm: 'SHA-256', eol: 'lf', skills: { 'dw-writing': 'bogus' } });
    assert(checkSkillStructure(options).issues.some(i => i.code === 'SKILL_HASHES_INVALID'));
  }],
  ['any native surface activates host parity and package checks', ({ put, options }) => {
    for (const file of ['plugin.json', 'hooks.json', '.codex-plugin/plugin.json', '.claude-plugin/plugin.json']) {
      put(file, {});
      assert(checkSkillStructure(options).issues.some(i => i.code === 'ASSET_NOT_PACKAGED' && i.file === file));
    }
    const { plugin } = hosts(put);
    assert.deepStrictEqual(checkSkillStructure(options).issues, []);
    for (const change of [{ version: '0' }, { name: 'other' }, { description: 'wrong' }, { skills: './skills/' },
      { displayName: '' }, { displayName: 123 }, { author: 42 }, { repository: [] },
      { repository: { url: 'https://example.com' } },
      { suggestedPrompts: [] }, { suggestedPrompts: ['a', 'b', 'c', 'd'] }, { suggestedPrompts: [null] }]) {
      put('plugin.json', { ...plugin, ...change });
      assert(checkSkillStructure(options).issues.some(i => i.file === 'plugin.json'), JSON.stringify(change));
    }
  }],
  ['native hook arrays have known events and local packaged commands', ({ put, options }) => {
    const { hooks } = hosts(put);
    put('hooks.json', { ...hooks, 'dw-session-start': { enabled: true, ...hooks['dw-session-start'] } });
    assert.deepStrictEqual(checkSkillStructure(options).issues, []);
    for (const group of [{ Stop: [] }, { SessionStart: [] }, { SessionStart: [{ hooks: [] }] },
      { enabled: 'yes', ...hooks['dw-session-start'] },
      { SessionStart: [{ type: 'command', command: 'node ./hooks/missing.js --host=antigravity', timeout: 10 }] }]) {
      put('hooks.json', { ...hooks, 'dw-session-start': group });
      assert(checkSkillStructure(options).issues.some(i => i.file === 'hooks.json'));
    }
  }],
  ['rule headers are optional but validated recursively and limited by UTF-8 byte count', ({ put, options }) => {
    const file = 'rules/example.md';
    for (const text of ['字'.repeat(8000), header('trigger: glob\nglobs: "**/*.js, **/*.ts"'), header('trigger: manual')]) {
      put(file, text);
      assert.deepStrictEqual(checkSkillStructure(options).issues, []);
    }
    put(file, '字'.repeat(8000) + 'x');
    assert(checkSkillStructure(options).issues.some(i => i.code === 'RULE_SIZE_EXCEEDED'));
    put(file, 'ok');
    put('rules/sub/oversize.md', 'x'.repeat(24001));
    assert(checkSkillStructure(options).issues.some(i => i.code === 'RULE_SIZE_EXCEEDED' && i.file === 'rules/sub/oversize.md'));
    put('rules/sub/oversize.md', 'ok');
    put('rules/bad-indent.md', ' ---\ntrigger: bogus\n---\n');
    assert(checkSkillStructure(options).issues.some(i => i.code === 'RULE_FRONTMATTER_INVALID' && i.file === 'rules/bad-indent.md'));
    put('rules/bad-indent.md', 'ok');
    for (const text of ['trigger: model_decision', 'trigger: glob', 'trigger: glob\nglobs: "*.js, "', 'trigger: never', 'trigger: manual\ntrigger: manual']) {
      put(file, header(text));
      assert(checkSkillStructure(options).issues.some(i => i.file === file), text);
    }
  }],
  ['counts LF bytes for skills and rules, including multibyte text and CRLF checkouts', ({ put, options }) => {
    const skill = 'skills/dw-writing/SKILL.md';
    const rule = 'rules/nested/limit.md';
    const prefix = header('name: dw-writing\ndescription: "Use when writing (prose)."') + '\n界\n';
    const body = prefix + 'a'.repeat(17999 - Buffer.byteLength(prefix));
    const ruleBody = '字\n'.repeat(6000);
    for (const eol of ['\n', '\r\n']) {
      put(skill, body.replace(/\n/g, eol));
      put(rule, ruleBody.replace(/\n/g, eol));
      assert.deepStrictEqual(checkSkillStructure(options).issues, []);
      put(skill, (body + 'x').replace(/\n/g, eol));
      put(rule, (ruleBody + 'x').replace(/\n/g, eol));
      assert.deepStrictEqual(checkSkillStructure(options).issues.map(i => [i.file, i.code]), [
        [rule, 'RULE_SIZE_EXCEEDED'], [skill, 'SKILL_SIZE_EXCEEDED'],
      ]);
    }
  }],
  ['counts the final empty line and reports both limits even with invalid metadata', ({ put, options }) => {
    const hub = 'skills/development-workflow/SKILL.md';
    const governance = 'skills/dw-file-governance/SKILL.md';
    options.skillIds.push('dw-file-governance');
    const fill = (name, lines, links = '') => {
      const body = header('name: ' + name + '\ndescription: "Use when testing (limits)."') + '\n' + links;
      return body + '\n'.repeat(lines - body.split('\n').length);
    };
    const guide = fill('development-workflow', 200, '[A](../dw-writing/SKILL.md) [B](../dw-file-governance/SKILL.md)');
    const short = fill('dw-file-governance', 120).replace(/\n/g, '\r\n');
    put(hub, guide);
    put(governance, short);
    assert.deepStrictEqual(checkSkillStructure(options).issues, []);
    put(hub, guide + '\n');
    put(governance, short + '\r\n');
    assert.deepStrictEqual(checkSkillStructure(options).issues.map(i => [i.file, i.code]), [
      [hub, 'SKILL_LINES_EXCEEDED'], [governance, 'SKILL_LINES_EXCEEDED'],
    ]);
    put(governance, 'x'.repeat(18000) + '\n'.repeat(120));
    assert.deepStrictEqual(checkSkillStructure(options).issues.filter(i => i.file === governance).map(i => i.code),
      ['SKILL_SIZE_EXCEEDED', 'SKILL_LINES_EXCEEDED', invalidCode]);
  }],
  ['checks matching Markdown fence characters, lengths and trailing text across the package', ({ put, options }) => {
    const guide = 'skills/dw-writing/references/example.md';
    const sample = ['   ````md', '```js', '[literal](missing.md)', '```', '   ````` \t',
      '~~~text', '```', '~~~~', '```inline```', '    ~~~'].join('\r\n');
    put(guide, sample);
    assert.deepStrictEqual(checkSkillStructure(options).issues, []);
    for (const [file, body] of [
      [guide, '````md\n```\n~~~'], ['rules/guide.md', '~~~\n~~~ trailing'],
      ['hooks/help.md', '   ~~~~\r\n~~~'], ['test/guide.md', '```'],
    ]) {
      put(file, body);
      assert.deepStrictEqual(checkSkillStructure(options).issues.map(i => [i.file, i.code]),
        [[file, 'MARKDOWN_FENCE_UNCLOSED']]);
      put(file, sample);
    }
  }],
  ['keeps author drafts and Markdown fixtures out of runtime and test assets', ({ put, options }) => {
    for (const file of ['rules/test.md', 'skills/dw-writing/references/notes-guide.md',
      'skills/dw-writing/references/pressure.md', 'test/notes.md', 'test/fixtures/nested/case.json']) {
      put(file, '[]');
    }
    assert.deepStrictEqual(checkSkillStructure(options).issues, []);
    const drafts = ['rules/creation-LOG.md', 'rules/sub/TODO.md', 'skills/dw-writing/SCRATCH.md',
      'skills/dw-writing/references/notes.MD', 'skills/dw-writing/test-draft.md', 'rules/sub/qa-pressure.md'];
    const fixtures = ['test/fixtures/sample.md', 'test/fixtures/collaboration/example.MD'];
    for (const file of [...drafts, ...fixtures]) put(file, 'Example');
    const issues = checkSkillStructure(options).issues;
    assert.deepStrictEqual(issues.map(i => [i.file, i.code]).sort(), [
      ...drafts.map(file => [file, 'RUNTIME_DEV_FILE_FORBIDDEN']),
      ...fixtures.map(file => [file, 'PACKAGED_MARKDOWN_FIXTURE_FORBIDDEN']),
    ].sort());
  }],
  ['checks coverage counts on the summary line and exact skill membership in the responsibility table', ({ put, options }) => {
    const file = 'skills/dw-tooling/references/automation-coverage.md';
    const summary = '范围包括 2 个 Skill、1 份规则、1 个生产源码。';
    const section = '## 按职责查看';
    const rows = ['| dw-writing | 文本 |', '| development-workflow | 导航 |'];
    put('rules/guide.md', 'Guide');
    const check = (line, entries, expected, title = section) => {
      put(file, ['# Overview', '', line, '', title, '', '| 职责入口 | 内容 |', '|---|---|', ...entries,
        '', '## 附录', summary, '| other | 其他 |', ''].join('\r\n'));
      assert.deepStrictEqual(checkSkillStructure(options).issues.map(i => [i.file, i.code]),
        expected ? [[file, expected]] : []);
    };
    check(summary, rows);
    for (const bad of ['12 个 Skill、1 份规则、1 个生产源码', summary.replace('1 份', '2 份'),
      summary.replace('1 个生产', '11 个生产'), '正文省略计数。']) {
      check(bad, rows, 'COVERAGE_DOC_COUNT_MISMATCH');
    }
    for (const bad of [rows.slice(1), [...rows, rows[0]], [...rows, '| unknown | ? |'],
      [rows[1], '| wrong | dw-writing |'], [rows[1], '```', rows[0], '```']]) {
      check(summary, bad, 'COVERAGE_DOC_TABLE_MISMATCH');
    }
    check(summary, rows, 'COVERAGE_DOC_TABLE_MISMATCH', '## 历史职责');
  }],
  ['rejects raw control characters and line separators even inside comments', () => {
    for (const char of ['\uFEFF', '\0', '\x08', '\x0b', '\x0c', '\x0e', '\x1f', '\x7f', '\x80',
      '\u0085', '\u0092', '\x9f', '\r', '\u2028', '\u2029', '\ufffe', '\uffff', '\ud800', '\udfff']) {
      for (const line of ['name: "a' + char + 'b"', 'name: "ok" # a' + char + 'b']) {
        assert.throws(() => frontmatter(header(line)), { code: invalidCode, line: 2 }, JSON.stringify(line));
      }
    }
  }],
  ['rejects tabs as YAML separators and escaped UTF-16 surrogate pairs', () => {
    for (const line of ['name:\tok', 'name: \tok', 'name: "ok"\t# comment', "name: 'ok' \t# comment",
      'name: "\\uD83D\\uDE00"', 'name: "x\\ud800\\udc00"', 'name: "\\u0085"']) {
      assert.throws(() => frontmatter(header(line)), { code: invalidCode, line: 2 }, line);
    }
    assert.strictEqual(frontmatter(header('name: "\\\\uD800"')).name, '\\uD800');
  }],
  ['requires strings even when a YAML scalar looks like a word or a number', () => {
    for (const raw of ['null', 'NULL', '~', 'True', 'false', 'FALSE', 'yes', 'off', '0', '-12', '+3.1',
      '1e3', '.5', '0x11', '0o71', '0b10', '1_000', '.NaN', '-.inf', '12:34', '2026-12-17']) {
      assert.throws(() => frontmatter(header('name: ' + raw)), { code: invalidCode, line: 2 }, raw);
      assert.strictEqual(frontmatter(header('name: "' + raw + '"')).name, raw);
    }
  }],
  ['rejects plain YAML merge/default tokens and date or timestamp prefixes', () => {
    for (const raw of ['<<', '=', '2026-12-17  01:02:03', '2026-12-17T12:34', '2026-12-17t12:34']) {
      assert.throws(() => frontmatter(header('name: ' + raw)), { code: invalidCode, line: 2 }, raw);
      assert.strictEqual(frontmatter(header('name: "' + raw + '"')).name, raw);
    }
  }],
  ['rejects non-string YAML mapping keys', () => {
    for (const key of ['on', 'off', 'yes', 'no', 'y', 'n', 'true', 'false', 'null', 'Off', 'YES', 'NuLl']) {
      assert.throws(() => frontmatter(header(key + ': text')), { code: invalidCode, line: 2 }, key);
    }
  }],
  ['enforces the discovery description contract in the structure check itself', ({ put, options }) => {
    for (const value of ['Use when writing (prose).', "'Use when writing (prose).'", '"Use when writing."',
      '"Write (prose)."', '"Use when writing (prose)"', '"Use when writing (prose)." # comment',
      '"Use when writing (prose)." # decoy (prose)."']) {
      put('skills/dw-writing/SKILL.md', header('name: dw-writing\ndescription: ' + value)
        + '\ndescription: "Use when body (decoy)."\n');
      const { issues } = checkSkillStructure(options);
      assert(issues.some(issue => issue.code === 'SKILL_DESCRIPTION_INVALID'), value);
    }
  }],
  ['rejects local schemes, drive paths and incorrect filesystem case', ({ put, options }) => {
    for (const target of ['C:/outside.md', 'C:\\outside.md', 'file:///C:/outside.md', 'FILE:relative.md',
      '../skills/dw-writing/skill.md', '../skills/DW-WRITING/SKILL.md']) {
      put('rules/test.md', '[bad](' + target + ')\n[ok](https://example.com/)\n');
      const issues = checkSkillStructure(options).issues.filter(issue => issue.code.startsWith('LINK_'));
      assert.strictEqual(issues.length, 1, target);
      assert.strictEqual(issues[0].detail, target);
    }
  }],
  ['ignores indented code links and still audits adjacent prose', ({ put, options }) => {
    put('rules/test.md', 'Sample\n\n    [sample](missing.md)\n\t[tab](missing.md)\n\n   [real](broken.md)\n');
    const issues = checkSkillStructure(options).issues.filter(issue => issue.code.startsWith('LINK_'));
    assert.deepStrictEqual(issues.map(issue => [issue.code, issue.detail]), [['LINK_MISSING', 'broken.md']]);
  }],
  ['keeps literal quote markers inside list fences and scans the following prose', () => {
    const text = '- Example\n  ~~~md\n  > quote\n  ~~~\n\n[TODO] [link](missing.md)\n\n~~~md\nfoo\n~~~';
    const result = scanMarkdown(text);
    assert.strictEqual(result.unclosedLine, 0);
    assert.strictEqual(result.prose.trim(), '- Example\n\n[TODO] [link](missing.md)');
    assert.deepStrictEqual(markdownTargets(text), ['missing.md']);
    const shallower = scanMarkdown('> > - ~~~md\n> >   code\n>   ~~~md\n> [TODO]\n>   ~~~');
    assert.strictEqual(shallower.prose, '');
    assert.strictEqual(shallower.unclosedLine, 0);
  }],
  ['recognizes longer matching fences, inline spans, indentation and unclosed blocks', () => {
    const outside = '[c](../../outside.md)';
    const targets = (...lines) => markdownTargets(lines.join('\n'));
    assert.deepStrictEqual(targets('```md', 'x', '````', outside, '```'), ['../../outside.md']);
    assert.deepStrictEqual(targets('f ```md', 'x', '````', outside, '```', ' '), ['../../outside.md']);
    assert.deepStrictEqual(targets('```eval``` is forbidden.', outside, '```'), ['../../outside.md']);
    assert.deepStrictEqual(targets('    ```', outside, '    ```'), ['../../outside.md']);
    assert.deepStrictEqual(targets('   ~~~~md', '~~~', '````', '~~~~ text', outside, '   ~~~~~ \t'), []);
    assert.deepStrictEqual(targets('```md', outside), []);
    assert.deepStrictEqual(targets('```md', '> ```', outside, '```'), []);
    assert.deepStrictEqual(targets('````', '```', outside, '````'), []);
    assert.deepStrictEqual(targets('- ~~~md', '  ' + outside, '  ~~~'), []);
    assert.deepStrictEqual(targets('10. ~~~md', '    code', '    ~~~', outside), ['../../outside.md']);
    assert.deepStrictEqual(targets('- ~~~md', '  code', '- ' + outside), ['../../outside.md']);
    assert.deepStrictEqual(targets('> ~~~md', '> code', '', outside), ['../../outside.md']);
    assert.deepStrictEqual(targets('> > ~~~md', '> > code', '> ' + outside), ['../../outside.md']);
    assert.deepStrictEqual(targets('- Example', '  ~~~md', '  code', '- ' + outside), ['../../outside.md']);
  }],
  ['rejects malformed flat YAML with a one-based source line', () => {
    const invalid = [
      [header('name: dw-verification\ndescription: ' + verificationDescription), 3],
      ['\uFEFF' + header('name: ok'), 1], [' ---\nname: ok\n---', 1],
      ['---\nname: ok', 3], ['---\nname: ok\n ---', 3], ['---\nname: ok\n--- tail', 3],
      [header('name: a\r\nname: b'), 3], [header('constructor: a\nconstructor: b'), 3],
      ...['', ' ', ' name: a', 'Name: a', '# note', 'name:"val"', 'name:', 'name: \t']
        .map(line => [header(line), 2]),
      ...[',foo', '[a]', ']x', '{a}', '}x', '>', '|', '*alias', '&a', '!tag', '%x', '@x', '\x60x',
        '-', '- item', '?', '? key', '?- ', ':', ': item', 'a:', 'a:\tb', '#comment', 'a #comment',
        '"a"junk', '"a"#c', "'a'#c", "'a' junk", '"open', "'open", '"bad\\', '"\\x41"', '"\\q"',
        '"\\u123"', '"\\uD800"', '"\\uDC00"', '"\\uD800x"', '"\\r"', '"\\n"', '"\\t"', '"\\f"',
        '"\\b"', '"\\u0000"', '"\\u007f"', "'a\tb'", 'a\u007fb', 'a\ud800', 'a\u000b', 'a\u000c', '""', "'  '"]
        .map(value => [header('description: ' + value), 2]),
    ];
    for (const [input, line] of invalid) {
      assert.throws(() => frontmatter(input), error => error instanceof SyntaxError
        && error.code === invalidCode && error.line === line && Boolean(error.message), JSON.stringify(input));
    }
  }],
  ['decodes single-line scalars and accepts comments only after separated closing quotes', () => {
    for (const [raw, expected] of [
      [JSON.stringify(verificationDescription), verificationDescription],
      ["'It''s ok'", "It's ok"], ["'a\\b'  # trailing", 'a\\b'],
      ['"quoted: ok # fine" # trailing', 'quoted: ok # fine'],
      ['"a\\"b\\\\c\\/d\\u0041😀"', 'a"b\\c/dA😀'],
      ['https://example.org/url#frag  ', 'https://example.org/url#frag'],
      ['C# foo:bar', 'C# foo:bar'], ['-ok', '-ok'], ['?ok', '?ok'], [':ok', ':ok'],
    ]) {
      const input = header('description: ' + raw).replace(/\n/g, '\r\n') + '\r\n# Body';
      assert.strictEqual(frontmatter(input).description, expected, raw);
    }
  }],
  ['collects YAML errors per file and continues validating other assets', ({ put, options }) => {
    const files = ['skills/development-workflow/SKILL.md', 'skills/dw-writing/SKILL.md'];
    for (const file of files) put(file, header('name: a\ndescription: 3C verification: Consistency'));
    put('rules/missing.md', '[broken](absent.md)');
    const { issues } = checkSkillStructure(options);
    const errors = issues.filter(issue => issue.code === invalidCode);
    assert.deepStrictEqual(errors.map(issue => issue.file).sort(), files);
    for (const issue of errors) assert.match(issue.detail, /line 3\b/i);
    assert(issues.some(issue => issue.code === 'LINK_MISSING'));
  }],
  ['accepts valid structure without modifying files', ({ root, options }) => {
    const before = fs.readFileSync(path.join(root, 'skills/dw-writing/SKILL.md'));
    const result = checkSkillStructure(options);
    assert.strictEqual(result.ok, true, JSON.stringify(result.issues));
    assert.deepStrictEqual(result.skills, ['development-workflow', 'dw-writing']);
    assert.deepStrictEqual(fs.readFileSync(path.join(root, 'skills/dw-writing/SKILL.md')), before);
  }],
  ['finds an unregistered test even when manifest is internally consistent', ({ put, options }) => {
    put('test/forgotten.test.js', "'use strict';\n");
    const result = checkSkillStructure(options);
    assert(result.issues.some(issue => issue.code === 'TEST_NOT_REGISTERED' && issue.file === 'test/forgotten.test.js'));
  }],
  ['rejects missing or out-of-root local links and accepts external URLs', ({ put, options }) => {
    put('rules/example.md', '[missing](../skills/missing/SKILL.md#usage)\n[escape](../../outside.md)\n[web](https://example.com/guide.md)\n');
    const issues = checkSkillStructure(options).issues;
    assert(issues.some(issue => issue.code === 'LINK_MISSING'));
    assert(issues.some(issue => issue.code === 'LINK_OUTSIDE_PLUGIN'));
    assert.strictEqual(issues.filter(issue => issue.code.startsWith('LINK_')).length, 2);
  }],
  ['requires router references and registered skill IDs to name shipped skills', ({ options }) => {
    options.skillIds.push('dw-missing');
    options.routes.push({ id: 'missing', skills: ['dw-missing'], context: 'Use development-workflow:dw-missing.' });
    const issues = checkSkillStructure(options).issues;
    assert(issues.some(issue => issue.code === 'REGISTERED_SKILL_MISSING'));
    assert(issues.some(issue => issue.code === 'ROUTE_TARGET_MISSING'));
  }],
  ['rejects route prose that names a target absent from its declared skills', ({ options }) => {
    options.routes[0].context = 'Use development-workflow:development-workflow.';
    assert(checkSkillStructure(options).issues.some(issue => issue.code === 'ROUTE_TARGET_MISMATCH'));
  }],
  ['detects omitted skill and hook assets in the declared package files', ({ put, options }) => {
    put('package.json', { files: ['skills/development-workflow/', 'test/'] });
    const issues = checkSkillStructure(options).issues;
    assert(issues.some(issue => issue.code === 'ASSET_NOT_PACKAGED' && issue.file === 'skills/dw-writing/SKILL.md'));
    assert(issues.some(issue => issue.code === 'ASSET_NOT_PACKAGED' && issue.file === 'hooks/session-start.js'));
  }],
  ['requires a linked skill reference to be included in the package', ({ put, options }) => {
    put('skills/dw-writing/SKILL.md', '---\nname: dw-writing\ndescription: "Use when writing (prose)."\n---\n[Guide](references/progress.md)\n');
    put('skills/dw-writing/references/progress.md', 'Report observed progress.\n');
    put('package.json', { files: ['skills/development-workflow/', 'skills/dw-writing/SKILL.md', 'hooks/', 'rules/', 'test/'] });
    assert(checkSkillStructure(options).issues.some(issue => issue.code === 'ASSET_NOT_PACKAGED' && issue.file === 'skills/dw-writing/references/progress.md'));
    put('package.json', { files: ['skills/', 'hooks/', 'rules/', 'test/'] });
    assert.strictEqual(checkSkillStructure(options).ok, true);
  }],
  ['detects stale names, missing navigation and missing registered hooks', ({ put, options, root }) => {
    put('skills/dw-writing/SKILL.md', '---\nname: wrong-name\ndescription: "Use when writing (prose)."\n---\n');
    put('skills/development-workflow/SKILL.md', '---\nname: development-workflow\ndescription: "Use when coordinating work (workflow)."\n---\n');
    fs.unlinkSync(path.join(root, 'hooks/session-start.js'));
    const issues = checkSkillStructure(options).issues;
    assert(issues.some(issue => issue.code === 'SKILL_NAME_MISMATCH'));
    assert(issues.some(issue => issue.code === 'SKILL_NOT_IN_HUB'));
    assert(issues.some(issue => issue.code === 'HOOK_MISSING'));
  }],
  ['reports malformed metadata as a validation failure', ({ put, options }) => {
    put('test/test-manifest.json', '{broken json');
    assert(checkSkillStructure(options).issues.some(issue => issue.code === 'JSON_INVALID'));
  }],
  ['requires the coverage catalog and an entry for every production source', ({ put, options, root }) => {
    fs.unlinkSync(path.join(root, catalogPath));
    assert(checkSkillStructure(options).issues.some(issue => issue.code === 'FILE_UNREADABLE' && issue.file === catalogPath));
    put(catalogPath, catalog());
    for (const file of ['skills/dw-writing/scripts/new.js', 'skills/dw-writing/scripts/native/New.cs', 'hooks/new.py']) {
      put(file, '// unclassified source');
    }
    const result = checkSkillStructure(options);
    assert.strictEqual(result.scripts.length, 2);
    assert.strictEqual(result.runtimeSources.length, 4);
    assert.strictEqual(result.issues.filter(issue => issue.code === 'SOURCE_NOT_CATALOGED').length, 3);
  }],
  ['rejects duplicate and dangling source paths', ({ put, options }) => {
    put(catalogPath, catalog([coverageEntry(), coverageEntry(), coverageEntry({ path: 'hooks/missing.js' })]));
    const issues = checkSkillStructure(options).issues;
    assert(issues.some(issue => issue.code === 'COVERAGE_SOURCE_DUPLICATE'));
    assert(issues.some(issue => issue.code === 'COVERAGE_SOURCE_MISSING'));
  }],
  ['requires a shipped owner and existing registered tests', ({ put, options }) => {
    put('test/unregistered.test.js', "'use strict';\n");
    put(catalogPath, catalog([coverageEntry({ owner: 'dw-missing', tests: ['test/missing.test.js', 'test/unregistered.test.js'] })]));
    const issues = checkSkillStructure(options).issues;
    assert(issues.some(issue => issue.code === 'COVERAGE_OWNER_MISSING'));
    assert(issues.some(issue => issue.code === 'COVERAGE_TEST_MISSING'));
    assert(issues.some(issue => issue.code === 'COVERAGE_TEST_NOT_REGISTERED'));
  }],
  ['reports invalid catalog values without crashing', ({ put, options }) => {
    for (const value of ['{invalid', 'null', '[]', '42', '{"schemaVersion":1,"entries":{}}',
      JSON.stringify(catalog([null, 42, [], {}, coverageEntry({ path: '../outside.js' }),
        coverageEntry({ enforcement: 'always-run', tests: [null], limits: '' }),
        coverageEntry({ owner: { toString: null, valueOf: null } })]))]) {
      put(catalogPath, value);
      let result;
      assert.doesNotThrow(() => { result = checkSkillStructure(options); });
      assert.strictEqual(result.ok, false, value);
      assert(result.issues.some(issue => ['JSON_INVALID', 'COVERAGE_CATALOG_INVALID', 'COVERAGE_ENTRY_INVALID'].includes(issue.code)), value);
    }
  }],
  ['requires native production sources to be packaged', ({ put, options }) => {
    const source = 'skills/dw-writing/scripts/native/Helper.cs';
    put(source, 'class Helper {}');
    put(catalogPath, catalog([coverageEntry(), coverageEntry({ path: source, enforcement: 'opt-in-runtime' })]));
    put('package.json', { files: ['skills/development-workflow/', 'skills/dw-writing/SKILL.md', 'skills/dw-tooling/references/', 'hooks/', 'test/'] });
    const result = checkSkillStructure(options);
    assert(result.runtimeSources.includes(source));
    assert(result.issues.some(issue => issue.code === 'ASSET_NOT_PACKAGED' && issue.file === source));
  }],
  ['validates cross-file, same-file, CJK, and duplicate markdown #anchor fragments', ({ put, options }) => {
    put(
      'skills/dw-writing/references/guide.md',
      [
        '# Guide Title',
        '',
        '## 正式书面语、零基础铺垫与风格类比边界',
        '',
        '## Repeated Section',
        '',
        '## Repeated Section',
        '',
        '[self-ok](#repeated-section-1)',
        '[self-bad](#does-not-exist)',
      ].join('\n') + '\n',
    );
    put(
      'skills/dw-writing/SKILL.md',
      [
        '---',
        'name: dw-writing',
        'description: "Use when writing (prose)."',
        '---',
        '[Hub](../development-workflow/SKILL.md)',
        '[cjk-ok](references/guide.md#正式书面语零基础铺垫与风格类比边界)',
        '[dup-ok](references/guide.md#repeated-section-1)',
        '[cross-bad](references/guide.md#missing-anchor)',
      ].join('\n') + '\n',
    );
    const issues = checkSkillStructure(options).issues;
    const anchorIssues = issues.filter(issue => issue.code === 'LINK_ANCHOR_MISSING');
    assert.strictEqual(anchorIssues.length, 2, JSON.stringify(anchorIssues));
    assert(anchorIssues.some(issue => issue.file === 'skills/dw-writing/SKILL.md' && issue.detail === 'references/guide.md#missing-anchor'));
    assert(anchorIssues.some(issue => issue.file === 'skills/dw-writing/references/guide.md' && issue.detail === '#does-not-exist'));
  }],
  ['companion mode validates manifests, hooks, rules without skills/ and rejects bundled skills', ({ root, put, options }) => {
    hosts(put);
    const companionRoot = fs.mkdtempSync(path.join(path.dirname(root), 'dw-comp-'));
    try {
      for (const file of ['.claude-plugin/plugin.json', '.codex-plugin/plugin.json', 'plugin.json', 'package.json', 'hooks.json']) {
        fs.mkdirSync(path.dirname(path.join(companionRoot, file)), { recursive: true });
        fs.copyFileSync(path.join(root, file), path.join(companionRoot, file));
      }
      fs.cpSync(path.join(root, 'hooks'), path.join(companionRoot, 'hooks'), { recursive: true });
      fs.mkdirSync(path.join(companionRoot, 'rules'), { recursive: true });
      for (const name of ['check-delivery.js', 'check-skill-structure.js', 'install-antigravity-plugin.js']) {
        const file = 'lib/dw-tooling/scripts/' + name;
        assert(checkSkillStructure({ ...options, pluginRoot: companionRoot, companion: true })
          .issues.some(i => i.code === 'COMPANION_RUNTIME_MISSING' && i.file === file));
        fs.mkdirSync(path.dirname(path.join(companionRoot, file)), { recursive: true });
        fs.writeFileSync(path.join(companionRoot, file), "'use strict';");
      }
      // Add a valid rule referencing ../skills/ to confirm companion allows external skill links
      fs.writeFileSync(
        path.join(companionRoot, 'rules/development-workflow.md'),
        '---\ntrigger: always_on\n---\n# DW\n[Hub](../skills/development-workflow/SKILL.md)\n',
      );
      assert.deepStrictEqual(checkSkillStructure({ ...options, pluginRoot: companionRoot, companion: true }).issues, []);
      // Broken non-skill link in companion rule still fails
      fs.writeFileSync(
        path.join(companionRoot, 'rules/development-workflow.md'),
        '---\ntrigger: always_on\n---\n# DW\n[Missing](nonexistent.md)\n',
      );
      assert(checkSkillStructure({ ...options, pluginRoot: companionRoot, companion: true }).issues.some(i => i.code === 'LINK_MISSING'));
      // Companion mode rejects present skills/ directory
      fs.mkdirSync(path.join(companionRoot, 'skills/dw-writing'), { recursive: true });
      fs.writeFileSync(path.join(companionRoot, 'skills/dw-writing/SKILL.md'), '---\nname: dw-writing\ndescription: "Use when x (y)."\n---\n');
      assert(checkSkillStructure({ ...options, pluginRoot: companionRoot, companion: true }).issues.some(i => i.code === 'COMPANION_SKILLS_PRESENT'));
    } finally {
      fs.rmSync(companionRoot, { recursive: true, force: true });
    }
  }],
];

for (const [name, run] of cases) {
  const data = fixture();
  try {
    run(data);
    console.log(`ok - ${name}`);
  } catch (error) {
    console.error(`not ok - ${name}\n${error.stack}`);
    process.exitCode = 1;
  } finally {
    // This randomly named fixture is created and used only by this test process.
    fs.rmSync(data.root, { recursive: true, force: true });
  }
}

const current = checkSkillStructure();
if (!current.ok) {
  console.error(JSON.stringify(current.issues, null, 2));
  process.exitCode = 1;
} else {
  assert.strictEqual(current.skills.length, 16);
  assert.strictEqual(current.testFiles.length, 29);
  assert.strictEqual(current.scripts.length, 31, 'Inventory includes command dispatch, platform clients and todo-plan CLI');
  assert.strictEqual(current.runtimeSources.length, 35, 'Inventory includes Windows native, POSIX supervisor, todo-plan and file-governance sources');
  console.log('ok - current plugin has no missing skills, references, route targets or test registrations');
}
if (!process.exitCode) console.log(`${cases.length + 1}/${cases.length + 1} skill structure tests passed`);
