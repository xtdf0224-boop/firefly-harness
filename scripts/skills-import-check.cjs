// Exercise the public import/confirm/list path with real temporary files and a fake picker.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

module.exports = async function skillsImportChecks({ req, tmp, rm, write, eq, expect }) {
  const base = tmp('skills-import');
  const profile = path.join(base, 'profile');
  const src = path.join(base, 'demo');
  let selected = src;
  const electron = {
    app: { getPath: () => profile }, BrowserWindow: { fromWebContents: () => null },
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [selected] }) },
  };
  const filename = req.resolve('./electron/ai/skills.cjs');
  const mod = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module: mod, exports: mod.exports,
    require: (name) => name === 'electron' ? electron : req(name),
    setTimeout: (fn, ms) => setTimeout(fn, ms).unref(),
  }, { filename });
  const skills = mod.exports;
  const valid = (body) => `---\nname: demo\ndescription: fixture skill\n---\n${body}\n`;
  try {
    skills.createSkill('demo');
    skills.setEnabled('demo', false);
    const dest = path.join(profile, 'skills', 'demo');
    const old = fs.readFileSync(path.join(dest, 'SKILL.md'), 'utf8');
    write(path.join(dest, 'keep.txt'), 'old companion');
    const invalid = [
      ['missing frontmatter', 'broken skill body'],
      ['list description', '---\nname: demo\ndescription: [invalid]\n---\nbody'],
      ['block list description', '---\nname: demo\ndescription:\n  - invalid\n---\nbody'],
      ['numeric description', '---\nname: demo\ndescription: 123\n---\nbody'],
      ['boolean description', '---\nname: demo\ndescription: true\n---\nbody'],
      ['mapping description', '---\nname: demo\ndescription: {key: value}\n---\nbody'],
      ['missing description and body', '---\nname: demo\n---\n\n  '],
      ['blank description and body', '---\nname: demo\ndescription: "  "\n---\n\n  '],
      ['oversized SKILL.md', valid('x'.repeat(201 * 1024))],
      ['source removed while awaiting confirmation', null],
    ];
    for (const [label, text] of invalid) {
      write(path.join(src, 'SKILL.md'), valid('valid before confirmation'));
      const picked = await skills.importSkill(null);
      expect(`${label}: the existing skill requires overwrite confirmation`, picked.conflict === 'demo' && !!picked.token, picked);
      if (text === null) fs.unlinkSync(path.join(src, 'SKILL.md'));
      else write(path.join(src, 'SKILL.md'), text);
      const result = skills.confirmImport(picked.token);
      expect(`${label}: import fails before replacing the installed skill`, !result.ok && /原来的技能没有改动/.test(result.error), result);
      if (/list|numeric|boolean|mapping/.test(label)) expect(`${label}: the error asks for text`, result.error.includes('SKILL.md 的 description 必须是一段文字'), result.error);
      eq(`${label}: the original SKILL.md remains byte-for-byte`, fs.readFileSync(path.join(dest, 'SKILL.md'), 'utf8'), old);
      eq(`${label}: companion files remain`, fs.readFileSync(path.join(dest, 'keep.txt'), 'utf8'), 'old companion');
      // Looked at before list(): list() sweeps leftover .importing- / .replaced- folders, which would hide a failed cleanup.
      eq(`${label}: failed staging is removed`, fs.readdirSync(path.dirname(dest)).filter((name) => name.startsWith('.importing-') || name.startsWith('.replaced-')).length, 0);
      const listed = skills.list().skills.find((entry) => entry.folder === 'demo');
      expect(`${label}: the valid original keeps its disabled state`, !!listed && !listed.error && !listed.enabled, listed);
    }
    write(path.join(src, 'SKILL.md'), valid('replacement body'));
    write(path.join(src, 'new.txt'), 'new companion');
    const picked = await skills.importSkill(null);
    const result = skills.confirmImport(picked.token);
    eq('a successful replacement leaves no staging or backup folder (checked before list() could sweep them)', fs.readdirSync(path.dirname(dest)).filter((name) => name.startsWith('.importing-') || name.startsWith('.replaced-')).length, 0);
    const updated = skills.list().skills.find((entry) => entry.folder === 'demo');
    expect('a valid replacement succeeds and is offered to agents', result.ok && updated.enabled && !updated.error && updated.body === 'replacement body', result);
    eq('the valid replacement includes its companion file', fs.readFileSync(path.join(dest, 'new.txt'), 'utf8'), 'new companion');

    for (const [label, field, body, want] of [
      ['missing description', '', '\n\n正文第一行\n第二行', '正文第一行'],
      ['blank description', 'description: "  "\n', '\n  正文说明\n第二行', '正文说明'],
      ['empty description', 'description:\n', '正文说明', '正文说明'],
      ['null description', 'description: null  \n', '正文说明', '正文说明'],
      ['tilde description', 'description: ~\n', '正文说明', '正文说明'],
      ['heading as description', '', '\n  ### 技能标题\n正文', '技能标题'],
      ['empty block', 'description: |\n', '正文说明', '正文说明'],
      ['empty heading', '', '#\n##\n正文说明', '正文说明'],
      ['hash tag', '', '#tag 说明\n正文', '#tag 说明'],
      ['hash bang', '', '#!\n正文', '#!'],
      ['code fence', '', '```js\ncode', '```js'],
      ['html comment', '', '<!-- 说明 -->\n正文', '<!-- 说明 -->'],
      ['long first line', '', '# ' + '文'.repeat(650), '文'.repeat(600)],
    ]) {
      selected = path.join(base, label.replace(/ /g, '-'));
      const name = path.basename(selected);
      write(path.join(selected, 'SKILL.md'), `---\nname: ${name}\n${field}---\n${body}`);
      const imported = await skills.importSkill(null);
      const entry = skills.list().skills.find((s) => s.folder === name);
      expect(`${label}: imports successfully and is usable`, imported.ok && entry && !entry.error && entry.enabled, imported);
      eq(`${label}: the first non-empty body line supplies the description`, entry && entry.description, want);
      eq(`${label}: the source is marked for the skill page`, entry && entry.descriptionFrom, 'body');
    }
    selected = path.join(base, 'quoted-number');
    write(path.join(selected, 'SKILL.md'), '---\nname: quoted-number\ndescription: "123"\n---\n# body');
    const quoted = await skills.importSkill(null);
    const quotedEntry = skills.list().skills.find((s) => s.folder === 'quoted-number');
    expect('a quoted number remains text and takes precedence over the body', quoted.ok && quotedEntry.description === '123' && !quotedEntry.descriptionFrom, quotedEntry);
    const literals = [
      ...['yes', 'no', 'on', 'off', '1.0 版说明', '[草稿] 周报', '{草稿} 周报', '{Beta} 周报 {可选}', 'Use when: 用户要写周报'].map((s) => [s, s]),
      ["'null'", 'null'], ["'true'", 'true'], ['"123"', '123'],
      ['|\n  第一行\n  第二行', '第一行\n第二行'], ['>\n  甲\n  乙', '甲 乙'],
      ['\n  第一行\n  第二行', '第一行 第二行'],
      ['做 A，\n  也做 B\n  再做 C', '做 A， 也做 B 再做 C'],
      ['做 A\n  详见 https://example.com/x', '做 A 详见 https://example.com/x'],
      ['做 A\n  https://example.com/x', '做 A https://example.com/x'],
      ['做 A\n  C:\\work\\notes', '做 A C:\\work\\notes'],
      ['做 A\n  详见：下文', '做 A 详见：下文'],
      ['\n  https://example.com/x\n  下一行', 'https://example.com/x 下一行'],
      ['\n  C:\\work\\notes', 'C:\\work\\notes'],
      ['\n  详见：下文', '详见：下文'],
      ['1\n  版说明', '1 版说明'],
      ['true\n  表示开关', 'true 表示开关'],
      ['做 A\n  - list item', '做 A'],
      ['做 A\n  author: not a continuation', '做 A'],
      ['做 A\n  version: 1', '做 A'],
      ['做 A\n  version:', '做 A'],
      ['做 A\nauthor: next-key', '做 A'],
    ];
    for (const [i, [field, want]] of literals.entries()) {
      const name = `literal-${i}`;
      selected = path.join(base, name);
      write(path.join(selected, 'SKILL.md'), `---\nname: ${name}\ndescription: ${field}\n---\n# fallback`);
      const imported = await skills.importSkill(null);
      const entry = skills.list().skills.find((s) => s.folder === name);
      expect(`literal ${field}: imports without error`, imported.ok && entry && !entry.error, imported);
      eq(`literal ${field}: description stays text without a body-source mark`, [entry?.description, entry?.descriptionFrom], [want, undefined]);
    }
    selected = path.join(base, 'url-continuation');
    write(path.join(selected, 'SKILL.md'), '---\nname: url-continuation\ndescription:\n  https://example.com/x\n  继续说明\nversion: 1\n---\n# fallback');
    const urlContinued = await skills.importSkill(null);
    const urlEntry = skills.list().skills.find((s) => s.folder === 'url-continuation');
    expect('an empty description takes the URL continuation without consuming the next YAML key', urlContinued.ok && urlEntry.description === 'https://example.com/x 继续说明' && !urlEntry.descriptionFrom && urlEntry.version === '1', urlEntry);
    // Other fields retain the small parser's pre-change treatment of a block marker with trailing spaces.
    selected = path.join(base, 'other-fields');
    write(path.join(selected, 'SKILL.md'), '---\nname: other-fields\nauthor: |  \n  author body\nversion: >  \n  1.0\ndescription: >  \n  描述正文\n---\n# fallback');
    const other = await skills.importSkill(null);
    const otherEntry = skills.list().skills.find((s) => s.folder === 'other-fields');
    expect('only description trims the value before identifying block syntax', other.ok && otherEntry.author === '|' && otherEntry.version === '>' && otherEntry.description === '描述正文', otherEntry);
    selected = path.join(base, 'inline-continuation');
    write(path.join(selected, 'SKILL.md'), '---\nname: inline-continuation\nauthor: original\n  ignored author continuation\nversion: 1.0\n  ignored version continuation\ndescription: 做 A，\n  也做 B\n  再做 C\nmodes: [work]\n---\n# fallback');
    const continued = await skills.importSkill(null);
    const continuedEntry = skills.list().skills.find((s) => s.folder === 'inline-continuation');
    expect('only description consumes inline scalar continuations and stops at the next key', continued.ok && continuedEntry.description === '做 A， 也做 B 再做 C' && !continuedEntry.descriptionFrom && continuedEntry.author === 'original' && continuedEntry.version === '1.0' && continuedEntry.modes.join() === 'work', continuedEntry);
    write(path.join(profile, 'skills', 'no-header', 'SKILL.md'), '# visible body');
    const noHeader = skills.list().skills.find((s) => s.folder === 'no-header');
    expect('a missing frontmatter error has no body-source note', noHeader?.error?.includes('开头缺少') && !noHeader.descriptionFrom, noHeader);

    selected = path.join(base, 'new-invalid');
    write(path.join(selected, 'SKILL.md'), 'invalid first import');
    const fresh = await skills.importSkill(null);
    expect('an invalid first import is rejected too', !fresh.ok && !!fresh.error, fresh);
    eq('an invalid first import leaves no installed directory', fs.existsSync(path.join(profile, 'skills', 'new-invalid')), false);
  } finally {
    rm(base);
  }
};
