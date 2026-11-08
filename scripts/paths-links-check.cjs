// Links must be read and classified before anything follows them. No test may contact a UNC target,
// even when the old realpath-first branch is temporarily restored for the regression check.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');

const networkText = (p) => /^[\\/]{2}/.test(String(p)) || /^[\\/]\?\?[\\/]/.test(String(p));
const ioError = (code) => Object.assign(new Error(`fixture: ${code}`), { code });
const statOf = (kind) => ({
  isSymbolicLink: () => kind === 'link', isDirectory: () => kind === 'dir', isFile: () => kind === 'file',
  size: kind === 'file' ? 12 : 0, nlink: 1,
});

module.exports = async function pathsLinksChecks({ req, fixture, rm, eq, expect, isWin }) {
  const P = req('./electron/ai/tools/paths.cjs');
  // A separate tool instance captures this Worker constructor. Restore the shared modules at once;
  // the rest of check:apitools must keep its real workers. Even a regression cannot start one here.
  const threads = req('node:worker_threads'), originalWorker = threads.Worker;
  const modules = ['./electron/ai/tools/files.cjs', './electron/ai/tools/index.cjs'].map((p) => req.resolve(p));
  const cached = modules.map((p) => req.cache[p]);
  let T, workerStarts = 0;
  try {
    threads.Worker = class { constructor() { workerStarts++; throw new Error('fixture: worker blocked'); } };
    for (const p of modules) delete req.cache[p];
    T = req('./electron/ai/tools/index.cjs');
  } finally {
    threads.Worker = originalWorker;
    modules.forEach((p, i) => { if (cached[i]) req.cache[p] = cached[i]; else delete req.cache[p]; });
  }
  const share = String.raw`\\192.0.2.1\share`;
  const remoteFile = `${share}\\x.ps1`;
  const below = (parent, file) => {
    const a = P.keyOf(parent), b = P.keyOf(file);
    return a === b || b.startsWith(a.endsWith(path.sep) ? a : a + path.sep);
  };

  // A: the generator is driven entirely by a table; none of these paths reach the host filesystem.
  if (isWin) {
    const base = String.raw`C:\paths-links`;
    const work = path.join(base, 'work');
    const J = (...p) => path.join(work, ...p);
    const outside = path.join(base, 'outside');
    const guardFake = (table, violations, op, file) => {
      const key = P.keyOf(file);
      if (!/^[A-Za-z]:[\\/]/.test(file) || networkText(file) || [...table].some(([p, node]) => node.kind === 'link' && below(p, file) && (op === 'realpath' || p !== key))) {
        violations.push([op, file]);
        throw ioError('EACCES');
      }
    };
    const probe = J('guard-link'), probeViolations = [];
    const probeTable = new Map([[P.keyOf(probe), { kind: 'link' }]]);
    for (const [name, op, file, denied] of [
      ['realpath on a link', 'realpath', probe, true],
      ['lstat below a link', 'lstat', path.join(probe, 'child'), true],
      ['lstat on a link', 'lstat', probe, false],
      ['readlink on a link', 'readlink', probe, false],
      ['UNC argument', 'lstat', remoteFile, true],
      ['non-drive-absolute argument', 'lstat', String.raw`\Device\Mup\192.0.2.1\share\x.ps1`, true],
    ]) {
      const before = probeViolations.length;
      let error, threw = false;
      try { guardFake(probeTable, probeViolations, op, file); } catch (e) { error = e.code; threw = true; }
      eq(`A: detector self-test: ${name}`, [error, threw, probeViolations.length - before], [denied ? 'EACCES' : undefined, denied, denied ? 1 : 0]);
    }
    probeViolations.length = 0;
    function fakeCase(name, setup, input, wanted, cwd = work, maxYields = 1999) {
      const table = new Map();
      const put = (file, kind, target, error) => {
        table.set(P.keyOf(file), { kind, target, error });
        for (let parent = path.dirname(file); ; parent = path.dirname(parent)) {
          if (!table.has(P.keyOf(parent))) table.set(P.keyOf(parent), { kind: 'dir' });
          if (parent === path.dirname(parent)) break;
        }
      };
      const link = (file, target, error) => put(file, 'link', target, error);
      put(work, 'dir');
      put(outside, 'dir');
      put(J('x.txt'), 'file');
      setup({ put, link });
      const violations = [];
      let yields = 0;
      const gen = P._internals.canonicalGen(input, cwd);
      let step = gen.next();
      while (!step.done && yields < 2000) {
        yields++;
        const [op, file] = step.value;
        let res;
        try {
          guardFake(table, violations, op, file);
          const node = table.get(P.keyOf(file));
          if (op === 'lstat') {
            if (!node) throw ioError('ENOENT');
            res = statOf(node.kind);
          } else if (op === 'readlink') {
            if (node?.kind !== 'link') throw ioError('EINVAL');
            if (node.error) throw ioError(node.error);
            res = node.target;
          } else if (op === 'realpath') res = file;
          else throw new Error(`Unexpected generator operation: ${op}`);
          res = { v: res };
        } catch (e) { res = { e }; }
        step = gen.next(res);
      }
      const r = step.done ? step.value : { error: 'fixture yield limit exceeded' };
      expect(`A: ${name}: bounded walk`, step.done && yields <= maxYields, { yields, maxYields });
      if (wanted.error) {
        expect(`A: ${name}: error names the requested link`, r.error === wanted.error, r);
        if (wanted.loop) eq(`A: ${name}: ELOOP propagates`, r.loop, true);
      } else {
        eq(`A: ${name}: result`, [r.real, r.exists, r.linked, r.network], wanted);
        if (r.network) eq(`A: ${name}: no target stat`, r.stat, null);
        else if (r.exists) expect(`A: ${name}: local file stat`, r.stat?.isFile() && r.stat.size === 12 && r.stat.nlink === 1, r);
      }
      eq(`A: ${name}: no unsafe I/O`, violations, []);
    }
    const net = (real, linked = true) => [path.join(real), false, linked, true];
    const local = (real, linked = true) => [real, true, linked, false];
    const dangling = (name) => ({ error: `“${name}”是指向不存在或无法访问的位置的链接（悬空链接），已拒绝。` });
    const loop = (name) => ({ error: `“${name}”的链接绕成了圈。`, loop: true });
    for (const target of [remoteFile, String.raw`\\?\UNC\192.0.2.1\share\x.ps1`, '//192.0.2.1/share/x.ps1',
      String.raw`\??\UNC\192.0.2.1\share\x.ps1`, String.raw`\??\GLOBALROOT\Device\Mup\192.0.2.1\share\x.ps1`,
      String.raw`\\.\C:\x.ps1`, String.raw`\??\Volume{fixture}\x.ps1`, String.raw`\\?\C:\x.ps1`, '/??/UNC/192.0.2.1/share/x.ps1']) {
      fakeCase(`link text ${target}`, ({ link }) => link(J('a.ps1'), target), J('a.ps1'), net(target));
    }
    for (const target of [String.raw`\Device\Mup\192.0.2.1\share\x.ps1`, String.raw`\GLOBAL??\UNC\192.0.2.1\share\x.ps1`, String.raw`\DosDevices\UNC\192.0.2.1\share\x.ps1`]) {
      fakeCase(`root-relative namespace text ${target}`, ({ link }) => link(J('a'), target), J('a'), dangling('a'), work, 10);
    }
    fakeCase('network directory with a missing suffix', ({ link }) => link(J('ud'), share), J('ud', 'new', 'f.ps1'), net(`${share}\\new\\f.ps1`));
    fakeCase('two local links before UNC', ({ link }) => {
      link(J('a.ps1'), J('b.ps1')); link(J('b.ps1'), J('c.ps1')); link(J('c.ps1'), remoteFile);
    }, J('a.ps1'), net(remoteFile));
    fakeCase('relative dot segments before UNC', ({ link, put }) => {
      put(J('sub'), 'dir'); link(J('a.ps1'), String.raw`sub\..\b.ps1`); link(J('b.ps1'), remoteFile);
    }, J('a.ps1'), net(remoteFile));
    fakeCase('relative parent before UNC', ({ link }) => {
      link(J('sub', 'a.ps1'), String.raw`..\x`); link(J('x'), remoteFile);
    }, J('sub', 'a.ps1'), net(remoteFile));
    fakeCase('network link in the middle of a target', ({ link }) => {
      link(J('m.ps1'), path.join(outside, 'd', 'f.ps1')); link(path.join(outside, 'd'), share);
    }, J('m.ps1'), net(`${share}\\f.ps1`));
    fakeCase('network link in the suffix after a local link', ({ link, put }) => {
      put(path.join(outside, 'd'), 'dir'); link(J('m'), path.join(outside, 'd')); link(path.join(outside, 'd', 'ud'), share);
    }, J('m', 'ud', 'x.ps1'), net(remoteFile));
    fakeCase('local absolute target', ({ link }) => link(J('a'), J('x.txt')), J('a'), local(J('x.txt')));
    fakeCase('root-relative target', ({ link }) => link(J('a'), String.raw`\paths-links\work\x.txt`), J('a'), local(J('x.txt')));
    fakeCase('relative target uses the resolved parent', ({ link, put }) => {
      put(path.join(outside, 'sub'), 'dir'); put(path.join(outside, 'x.txt'), 'file');
      link(J('alias'), path.join(outside, 'sub')); link(path.join(outside, 'sub', 'a'), String.raw`..\x.txt`);
    }, J('alias', 'a'), local(path.join(outside, 'x.txt')));
    fakeCase('ordinary missing suffix stays a new file', () => {}, J('missing', 'x.txt'), [J('missing', 'x.txt'), false, false, false]);
    fakeCase('missing target', ({ link }) => link(J('a'), J('missing')), J('a'), dangling('a'));
    fakeCase('readlink failure', ({ link }) => link(J('a'), J('x.txt'), 'EACCES'), J('a'), dangling('a'));
    fakeCase('nested readlink failure names the outer link', ({ link }) => {
      link(J('a'), J('b')); link(J('b'), J('x.txt'), 'EACCES');
    }, J('a'), dangling('a'));
    for (const text of ['D:foo', 'D:']) fakeCase(`drive-relative ${text}`, ({ link }) => link(J('a'), text), J('a'), dangling('a'));
    fakeCase('self cycle', ({ link }) => link(J('a'), J('a')), J('a'), loop('a'));
    fakeCase('two-node cycle', ({ link }) => { link(J('a'), J('b')); link(J('b'), J('a')); }, J('a'), loop('a'));
    for (const count of [32, 33]) {
      fakeCase(`${count} total link hops`, ({ link }) => {
        for (let i = 0; i < count; i++) link(J(`h${i}`), i + 1 === count ? J('x.txt') : J(`h${i + 1}`));
      }, J('h0'), count === 32 ? local(J('x.txt')) : loop('h0'));
    }
    fakeCase('40 parent links share one budget', ({ link }) => link(J('f'), work), J(...Array(40).fill('f'), 'x.txt'), loop('f'));
    fakeCase('work folder link is not counted as linked', ({ link, put }) => {
      link(J('wd'), outside); put(path.join(outside, 'x.txt'), 'file');
    }, J('wd', 'x.txt'), local(path.join(outside, 'x.txt'), false), J('wd'));
    fakeCase('network link above the work folder is not counted as linked', ({ link }) => link(J('wd'), share),
      J('wd', 'sub', 'x.ps1'), net(`${share}\\sub\\x.ps1`, false), J('wd', 'sub'));
  } else console.log('  skip A: Windows link-text classification');

  // Keep zone resolution in an empty fixture home as well. Restore caches along with the environment.
  async function withFixture(body) {
    const fx = fixture();
    const home = os.homedir;
    const env = { APPDATA: process.env.APPDATA, LOCALAPPDATA: process.env.LOCALAPPDATA };
    try {
      os.homedir = () => path.join(fx.base, 'home');
      process.env.APPDATA = path.join(fx.base, 'home', 'AppData', 'Roaming');
      process.env.LOCALAPPDATA = path.join(fx.base, 'home', 'AppData', 'Local');
      P._internals.clearCache();
      await body(fx);
    } finally {
      os.homedir = home;
      for (const [key, value] of Object.entries(env)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      P._internals.clearCache();
      const root = path.resolve(os.tmpdir());
      if (!below(root, path.resolve(fx.base)) || P.keyOf(root) === P.keyOf(fx.base)) throw new Error('Fixture cleanup escaped the temp folder');
      rm(fx.base);
    }
  }

  // The guards intercept sync, promise and callback calls before forwarding to native code.
  // lstat/readlink may inspect a local link itself, but never a child of it; other operations may do neither.
  async function guardedLinks(layer, links, mock, body, mapped = []) {
    const saved = [];
    const wrappers = [];
    const calls = { realpath: [], lstat: [], readlink: [], content: [], violations: [] };
    const twoPaths = new Set(['rename', 'copyFile', 'cp', 'symlink', 'link']);
    let testingUnsafe = false;
    const guardEq = (label, actual, wanted) => {
      eq(label, actual, wanted);
      if (!isDeepStrictEqual(actual, wanted)) throw new Error(`${label}: guard self-test failed; body must not run`);
    };
    // Check before delegating: self-tests pass real UNC paths to every wrapper, so forwarding first
    // would actually connect to the network.
    const inspect = (file, op, mode) => {
      if (['lstat', 'readlink', 'realpath'].includes(op)) calls[op].push([file, mode]);
      else calls.content.push([op, file, mode]);
      const link = links.find((l) => P.keyOf(l.file) === P.keyOf(file));
      const beneath = links.some((l) => below(l.file, file));
      const disk = mapped.find((m) => P.keyOf(m.file) === P.keyOf(file));
      const throughDisk = mapped.some((m) => below(m.file, file));
      if (networkText(file) || /^[\\/](?![\\/])/.test(String(file)) || (beneath && (!(op === 'lstat' || op === 'readlink') || !link))
        || (throughDisk && (!disk || !(op === 'lstat' || op === 'realpath') || (disk.kind === 'missing' && op !== 'lstat')))) {
        calls.violations.push([op, String(file)]);
        throw ioError('EACCES'); // Never delegate a dangerous argument, even during regression testing.
      }
      if (disk?.kind === 'missing' && op === 'lstat') throw ioError('ENOENT');
      if (disk) return { value: op === 'lstat' ? statOf(disk.kind) : disk.target };
      if (mock && link) return { value: op === 'lstat' ? statOf('link') : link.target };
    };
    const replace = (object, key, op, mode) => {
      const original = object[key];
      if (typeof original !== 'function') throw new Error(`Missing fs guard target: ${mode} ${key}`);
      saved.push(() => { object[key] = original; });
      const inspectArgs = (args) => {
        const result = inspect(args[0], op, mode);
        if (twoPaths.has(op)) inspect(args[1], op, mode);
        return result;
      };
      const invoke = function (...args) {
        const result = inspectArgs(args);
        if (result) return result.value;
        // Even a broken guard cannot delegate a negative self-test to the host filesystem.
        if (testingUnsafe) throw new Error('Guard delegated an unsafe self-test');
        return original.apply(this, args);
      };
      let wrapper;
      if (mode === 'promise') wrapper = async function (...args) { return invoke.apply(this, args); };
      else if (mode === 'callback') wrapper = function (file, ...args) {
        const callback = args[args.length - 1];
        let result;
        try {
          result = inspectArgs([file, ...args]);
          if (!result && testingUnsafe) throw new Error('Guard delegated an unsafe self-test');
        } catch (e) { process.nextTick(() => callback(e)); return; }
        if (result) {
          process.nextTick(() => callback(null, result.value));
          return;
        }
        return original.call(this, file, ...args);
      };
      else wrapper = function (...args) {
        try { return invoke.apply(this, args); } catch (e) { if (op === 'exists') return false; throw e; }
      };
      // The JS realpath wrappers must retain the native spies that were installed first.
      if (object === fs && (key === 'realpathSync' || key === 'realpath')) Object.assign(wrapper, { native: original.native });
      object[key] = wrapper;
      wrappers.push({ object, key, op, mode });
    };
    try {
      for (const op of ['lstat', 'readlink', 'stat', 'open', 'readFile', 'access', 'readdir', 'opendir', 'writeFile', 'appendFile', 'mkdir', 'unlink',
        'rename', 'copyFile', 'rm', 'rmdir', 'truncate', 'chmod', 'utimes', 'cp', 'symlink', 'link']) {
        replace(fs, `${op}Sync`, op, 'sync');
        replace(fs.promises, op, op, 'promise');
        replace(fs, op, op, 'callback');
      }
      replace(fs, 'existsSync', 'exists', 'sync');
      replace(fs.realpathSync, 'native', 'realpath', 'sync');
      replace(fs.promises, 'realpath', 'realpath', 'promise');
      replace(fs.realpath, 'native', 'realpath', 'callback');
      replace(fs, 'realpathSync', 'realpath', 'sync');
      replace(fs, 'realpath', 'realpath', 'callback');

      for (const { object, key, op, mode } of wrappers) {
        // Two-path operations must reject UNC in either position before doing anything native.
        const local = path.join(path.dirname(links[0].file), 'guard-unused');
        const probes = twoPaths.has(op) ? [[remoteFile, local], [local, remoteFile]] : [op === 'open' ? [remoteFile, 'r'] : [remoteFile]];
        for (const [index, args] of probes.entries()) {
          const before = calls.violations.length;
          const label = `${layer}: guard self-test: ${mode} ${key} path ${index + 1}`;
          testingUnsafe = true;
          try {
            if (mode === 'promise') {
              const error = await object[key](...args).then(() => null, (e) => e.code);
              guardEq(label, [error, calls.violations.length - before], ['EACCES', 1]);
            } else if (mode === 'callback') {
              const result = await new Promise((resolve) => {
                let sameTick = true;
                try { object[key](...args, (e) => resolve([e?.code, !sameTick])); } catch (e) { resolve([e.code, false]); }
                sameTick = false;
              });
              guardEq(label, [...result, calls.violations.length - before], ['EACCES', true, 1]);
            } else {
              let result, error, threw = false;
              try { result = object[key](...args); } catch (e) { error = e.code; threw = true; }
              if (op === 'exists') guardEq(label, [result, threw, calls.violations.length - before], [false, false, 1]);
              else guardEq(label, [error, threw, calls.violations.length - before], ['EACCES', true, 1]);
            }
          } finally { testingUnsafe = false; }
        }
      }
      const allowedBefore = calls.violations.length;
      const linkStat = fs.lstatSync(links[0].file);
      guardEq(`${layer}: guard self-test allows lstat on the link itself`, [linkStat.isSymbolicLink(), calls.violations.length - allowedBefore], [true, 0]);
      const linkText = fs.readlinkSync(links[0].file);
      guardEq(`${layer}: guard self-test allows readlink on the link itself`, [typeof linkText === 'string' && linkText.length > 0, calls.violations.length - allowedBefore], [true, 0]);
      let childError;
      testingUnsafe = true;
      try { fs.lstatSync(path.join(links[1].file, 'child')); } catch (e) { childError = e.code; }
      finally { testingUnsafe = false; }
      guardEq(`${layer}: guard self-test rejects lstat below a link`, [childError, calls.violations.length - allowedBefore], ['EACCES', 1]);
      for (const entries of Object.values(calls)) entries.length = 0;
      await body(calls);
    } finally { for (const restore of saved.reverse()) restore(); }
  }

  const cleanFields = (value) => {
    if (typeof value === 'string') return value.isWellFormed() && !/[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/u.test(value);
    return !value || typeof value !== 'object' || Object.values(value).every(cleanFields);
  };
  // JSON escapes C0, but retains many Unicode invisibles; keep those out of failure diagnostics too.
  const note = (value) => JSON.stringify(value)?.replace(/[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/gu,
    (ch) => ch.split('').map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`).join(''));
  function modelOutput(label, output) {
    expect(`${label}: model output is well-formed Unicode`, typeof output === 'string' && output.isWellFormed(), note(output));
    expect(`${label}: every model output line is clean`, typeof output === 'string' && output.split('\n').every(cleanFields), note(output));
  }
  function networkReason(label, message, { write = false, special = false, prefix = share } = {}) {
    const text = typeof message === 'string' ? message : '';
    const shown = text.match(/（实际位置：([\s\S]*)）。(?:萤火不读写网络位置；|只能写|需要的话请让用户)[\s\S]*$/u)?.[1];
    const diagnostic = note(message);
    // Check properties of the result, not a second implementation of the formatter.
    expect(`${label}: explains the right kind of refusal`, special
      ? text.includes('不支持的特殊路径') && !text.includes('网络位置')
      : text.includes('这是网络位置') && text.includes('萤火不读写网络位置'), diagnostic);
    expect(`${label}: advice matches the operation`, write
      ? text.includes('只能写工作文件夹里的文件') && !text.includes('拷进')
      : text.includes('需要的话请让用户先把文件拷进工作文件夹。') && !text.includes('只能写'), diagnostic);
    expect(`${label}: text is well-formed Unicode`, typeof message === 'string' && message.isWellFormed(), diagnostic);
    expect(`${label}: no hidden or unassigned characters remain`, cleanFields(text), diagnostic);
    expect(`${label}: actual location has a recognizable prefix`, shown?.startsWith(prefix), diagnostic);
    expect(`${label}: actual location and message are bounded`, typeof shown === 'string' && shown.length <= 161 && text.length <= 220, diagnostic);
    const end = shown?.replace(/…$/, '');
    // An uncut share root legitimately ends in a Windows separator; inspect the truncation boundary.
    expect(`${label}: no partial escape at the cut`, typeof end === 'string'
      && (!shown.endsWith('…') || !/\\(?:u(?:\{[0-9a-f]*)?)?$/i.test(end)), diagnostic);
    return shown;
  }
  async function networkTools(layer, ctx, file, dir, calls, wording = {}) {
    for (const [tool, args] of [
      ['read_file', { path: file }],
      ['read_file', { path: `${dir}/x.ps1` }],
      ['list_directory', { path: dir }],
      ['glob', { path: dir, pattern: '*.ps1' }],
      ['search_file_content', { path: dir, pattern: 'x' }],
      ['write_file', { path: `${dir}/x.ps1`, content: 'x' }],
      ['write_file', { path: `${dir}/new.txt`, content: 'x' }],
      ['edit_file', { path: `${dir}/x.ps1`, old_string: 'a', new_string: 'b' }],
      ['create_presentation', { path: `${dir}/new.pptx`, slides: [{ title: 'Fixture', bullets: ['One'] }] }],
    ]) {
      const label = `${layer}: ${tool} ${args.path}`;
      const start = calls.content.length, workers = workerStarts;
      const resolved = P.resolve(args.path, ctx);
      const reasonOptions = { ...wording, write: ['write_file', 'edit_file', 'create_presentation'].includes(tool) };
      const p = await T.prepare(tool, args, ctx);
      eq(`${label}: prepare refuses without approval fields`, [p.ok, p.mustAsk, p.blockedPath, p.reason], [false, undefined, undefined, undefined]);
      networkReason(`${label}: prepare`, p.error, reasonOptions);
      // These are the prepare fields consumed by agent.refuse for the card and the saved task.
      expect(`${label}: all refusal event fields are clean`, cleanFields(p), note(p));
      eq(`${label}: prepare does no content I/O`, calls.content.length, start);
      eq(`${label}: prepare starts no search worker`, workerStarts, workers);
      eq(`${label}: prepare has no unsafe I/O`, calls.violations, []);

      // Supply the approval snapshot explicitly: the second assessment must still refuse.
      const approved = P.snapshot(resolved);
      const result = await T.execute(tool, { ...args, expect: approved }, ctx);
      eq(`${label}: approved execute refuses`, result.ok, false);
      networkReason(`${label}: execute`, result.display, reasonOptions);
      modelOutput(`${label}: execute`, result.output);
      expect(`${label}: model receives the same safe reason`, result.output.includes(result.display)
        && (cleanFields(resolved.real) || !result.output.includes(resolved.real)), note(result));
      eq(`${label}: execute does no content I/O`, calls.content.length, start);
      eq(`${label}: execute starts no search worker`, workerStarts, workers);
      eq(`${label}: execute has no unsafe I/O`, calls.violations, []);
    }
  }

  async function publicChecks(layer, fx, links, mock) {
    const { J } = fx;
    const ctx = fx.ctx();
    const file = path.basename(links[0].file), dir = path.basename(links[1].file);
    await guardedLinks(layer, links, mock, async (calls) => {
      for (const input of [file, `${dir}/x.ps1`]) {
        const sync = P.resolve(input, ctx);
        const async = await P.resolveAsync(input, ctx);
        for (const [kind, r] of [['sync', sync], ['async', async]]) {
          eq(`${layer}: ${kind} resolve ${input}`, [r.error, r.real, r.exists, r.linked, r.network], [undefined, remoteFile, false, true, true]);
        }
        eq(`${layer}: sync/async agree for ${input}`, sync, async);
        eq(`${layer}: resolve ${input} has no unsafe I/O`, calls.violations, []);
      }
      const short = P.resolve(file, ctx);
      eq(`${layer}: clean short read refusal is complete`, P.assess(short, 'read', ctx).error,
        String.raw`这是网络位置（实际位置：\\192.0.2.1\share\x.ps1）。萤火不读写网络位置；需要的话请让用户先把文件拷进工作文件夹。`);
      eq(`${layer}: clean short write refusal is complete`, P.assess(short, 'write', ctx).error,
        String.raw`这是网络位置（实际位置：\\192.0.2.1\share\x.ps1）。萤火不读写网络位置；只能写工作文件夹里的文件。`);
      await networkTools(layer, ctx, file, dir, calls);
      for (const command of [`powershell -File ${file}`, `python ${dir}/x.py`]) {
        const p = await T.prepare('run_shell_command', { command }, ctx);
        expect(`${layer}: command leaves linked scripts unchecked: ${command}`, p.ok && !p.display?.scripts?.length && !p.input?.scripts?.length
          && p.reason?.includes('经过链接的脚本路径（不跟随链接，没有检查）'), p);
        eq(`${layer}: command has no unsafe I/O: ${command}`, calls.violations, []);
      }
      const before = calls.realpath.length;
      const sync = P.resolve('a.txt', ctx), async = await P.resolveAsync('a.txt', ctx);
      expect(`${layer}: ordinary file still resolves`, !sync.error && sync.exists && sync.isFile && !sync.linked && !sync.network, sync);
      eq(`${layer}: ordinary file sync/async agree`, sync, async);
      expect(`${layer}: both realpath spies see the positive control`, ['sync', 'promise'].every((mode) => calls.realpath.slice(before).some(([file, m]) => m === mode && P.keyOf(file) === P.keyOf(J('a.txt')))), calls.realpath);
      expect(`${layer}: both lstat and readlink spies see the link`, ['sync', 'promise'].every((mode) => ['lstat', 'readlink'].every((op) => calls[op].some(([f, m]) => m === mode && P.keyOf(f) === P.keyOf(links[0].file)))), calls);
      eq(`${layer}: no content was read, listed or written`, calls.content, []);
      eq(`${layer}: all I/O stayed safe`, calls.violations, []);
    });
  }

  function removeLinks(links) {
    const errors = [];
    for (const { file, type } of [...links].reverse()) {
      try {
        try { fs.unlinkSync(file); } catch (e) {
          if (type !== 'dir' && type !== 'junction') throw e;
          fs.rmdirSync(file);
        }
      } catch (e) { errors.push(e); }
    }
    if (errors.length) throw new AggregateError(errors, `Failed to remove ${errors.length} fixture link(s)`);
  }

  if (isWin) {
    await withFixture(async (fx) => {
      const ctx = fx.ctx(), before = workerStarts;
      const defs = T.definitions(ctx);
      for (const [name, help] of [
        ['guidance', T.guidance(defs, ctx)],
        ...defs.filter((d) => d.name === 'read_file')
          .map((d) => [d.name, d.parameters.properties.path.description]),
      ]) {
        expect(`B: ${name} distinguishes local approval from network refusal`, help.includes('以外的本地位置每次都要用户确认')
          && help.includes(String.raw`\\服务器\共享`) && help.includes('映射成盘符的网络盘')
          && help.includes('指向它们的链接') && help.includes('直接拒绝'), help);
      }
      const guide = T.guidance(defs, ctx);
      expect('B: guidance separates outside local reads from the write boundary', guide.includes('读工作文件夹和技能文件夹以外的本地位置每次都要用户确认')
        && guide.includes('写只能写工作文件夹里的文件。'), note(guide));
      const diagnosticSample = '\n\u202e\u3164\u2800\u{e0041}\ud800';
      const diagnostic = note(diagnosticSample);
      let decoded;
      try { decoded = JSON.parse(diagnostic); } catch { /* the assertion below reports invalid JSON */ }
      eq('B: failure diagnostics remain reversible JSON', decoded === diagnosticSample, true);
      expect('B: failure diagnostics contain no raw hostile characters', cleanFields(diagnostic), diagnostic);
      eq('B: ordinary filenames keep their ZWJ emoji', P.visible('👩\u200d💻'), '👩\u200d💻');
      const local = await T.execute('glob', { path: '.', pattern: '*.txt', expect: P.snapshot(P.resolve('.', ctx)) }, ctx);
      eq('B: Worker spy catches a local search without starting a thread', [local.ok, workerStarts - before], [false, 1]);
      const links = [{ file: fx.J('unc.ps1'), target: remoteFile }, { file: fx.J('ud'), target: share }];
      await publicChecks('B', fx, links, true);
    });
    await withFixture(async (fx) => {
      const links = [{ file: fx.J('unc-real.ps1'), target: remoteFile, type: 'file' }, { file: fx.J('ud-real'), target: share, type: 'dir' }];
      const created = [];
      try {
        try {
          for (const l of links) {
            fs.symlinkSync(l.target, l.file, l.type); // Explicit type: Node must not stat the UNC target to guess it.
            created.push(l);
          }
        } catch (e) {
          if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(e.code)) throw e;
          console.log('  skip C: this host cannot create symbolic links (needs Developer Mode or admin)');
          return;
        }
        for (const l of links) {
          const text = fs.readlinkSync(l.file);
          expect(`C: libuv returns UNC text for ${path.basename(l.file)}`, text.startsWith('\\\\'), text);
        }
        await publicChecks('C', fx, links, false);
      } finally {
        // Remove each reparse point itself before the fixture's recursive cleanup can see it.
        removeLinks(created);
      }
    });
  } else console.log('  skip B/C: Windows UNC links');

  // D: real local junctions. Native realpath may run here, but every argument is recorded so that
  // reverting to realpath(link) is observable even when it returns the correct local target.
  await withFixture(async (fx) => {
    const { J, base, outside } = fx;
    const links = [];
    const junction = (file, target) => { fs.symlinkSync(target, file, 'junction'); links.push(file); };
    try {
      const realBase = fs.realpathSync.native(base), realWork = fs.realpathSync.native(fx.work);
      const chain = (count, i) => path.join(realWork, `chain${count}-${i}`);
      const expected = fs.realpathSync.native(path.join(outside, 'o.txt'));
      const deep = fs.realpathSync.native(path.join(outside, 'deep', 'secret.txt'));
      const self = fs.realpathSync.native(J('loop', 'in.txt'));
      junction(path.join(base, 'jc2'), outside); junction(J('jc1'), path.join(base, 'jc2'));
      junction(path.join(base, 'viaj'), outside); junction(J('jm'), path.join(base, 'viaj', 'deep'));
      junction(path.join(base, 'cyc2'), J('cyc1')); junction(J('cyc1'), path.join(base, 'cyc2'));
      // Boundary cases start and stay under canonical paths, so temp-folder aliases cost no extra hops.
      for (const count of [32, 33]) {
        for (let i = count - 1; i >= 0; i--) junction(chain(count, i), i === count - 1 ? path.join(realBase, 'outside') : chain(count, i + 1));
      }
      const monitored = [...links, J('loop', 'self'), J('dangle')];
      for (const [input, real, error, cwd] of [
        ['jc1/o.txt', expected], ['jm/secret.txt', deep], ['cyc1/o.txt', null, '“cyc1”的链接绕成了圈。'],
        ['chain32-0/o.txt', expected, null, realWork], ['chain33-0/o.txt', null, '“chain33-0”的链接绕成了圈。', realWork],
        ['loop/self/in.txt', self], ['dangle/x.txt', null, '“dangle”是指向不存在或无法访问的位置的链接（悬空链接），已拒绝。'],
      ]) {
        const calls = [], violations = [];
        const syncRealpath = fs.realpathSync.native, asyncRealpath = fs.promises.realpath;
        const record = (file, mode) => {
          calls.push([file, mode]);
          if (networkText(file)) { violations.push(file); throw ioError('EACCES'); }
        };
        try {
          fs.realpathSync.native = function (file, ...args) { record(file, 'sync'); return syncRealpath.call(this, file, ...args); };
          fs.promises.realpath = async function (file, ...args) { record(file, 'async'); return asyncRealpath.call(this, file, ...args); };
          const ctx = cwd ? fx.ctx({ cwd }) : fx.ctx();
          const sync = P.resolve(input, ctx), async = await P.resolveAsync(input, ctx);
          for (const [mode, r] of [['sync', sync], ['async', async]]) {
            if (error) eq(`D: ${mode} ${input}: error names the requested link`, r.error, error);
            else eq(`D: ${mode} ${input}: local target`, [r.error, r.real, r.exists, r.linked, r.network], [undefined, real, true, true, false]);
          }
          eq(`D: ${input}: sync/async agree`, sync, async);
          eq(`D: ${input}: realpath never receives a junction or its child`, calls.filter(([p]) => monitored.some((l) => below(l, p))), []);
          eq(`D: ${input}: no network I/O`, violations, []);
          if (!error) expect(`D: ${input}: both native realpath spies were exercised`, ['sync', 'async'].every((mode) => calls.some(([p, m]) => m === mode && P.keyOf(p) === P.keyOf(real))), calls);
        } finally {
          fs.realpathSync.native = syncRealpath;
          fs.promises.realpath = asyncRealpath;
        }
      }
    } finally {
      removeLinks(links.map((file) => ({ file, type: 'junction' })));
    }
  });

  if (isWin) {
    // E: only the link's text is hostile; input paths (and the refusal card's glance) are ordinary names.
    await withFixture(async (fx) => {
      const ctx = fx.ctx();
      const links = [{ file: fx.J('hostile.ps1'), target: remoteFile }, { file: fx.J('hostile-dir'), target: share }];
      await guardedLinks('E', links, true, async (calls) => {
        async function checkTarget(name, target, escapes = [], cut = false, special = false) {
          links[1].target = target;
          links[0].target = `${links[1].target}\\x.ps1`;
          const wording = { special, prefix: special ? target : share };
          const r = P.resolve('hostile.ps1', ctx);
          eq(`E: ${name}: link text remains network metadata only`, [r.network, r.exists, r.linked], [true, false, true]);
          for (const op of ['read', 'list', 'write']) {
            // Network refusal takes precedence over zones, outside writes, read-only and link questions.
            const a = P.assess({ ...r, zone: 'forbidden', sensitive: true, gitInternal: true, hardLinks: true }, op, { ...ctx, readOnly: true });
            const shown = networkReason(`E: ${name}: assess ${op}`, a.error, { ...wording, write: op === 'write' });
            eq(`E: ${name}: assess ${op} has no approval metadata`, [a.mustAsk, a.blockedPath, a.reason, a.risk], [false, '', '', undefined]);
            expect(`E: ${name}: assess ${op} has no hidden event text`, cleanFields(a), note(a));
            for (const escaped of escapes) expect(`E: ${name}: assess ${op} shows ${escaped}`, a.error.includes(escaped), note(a.error));
            if (cut) expect(`E: ${name}: assess ${op} stops before the whole boundary fragment`, shown?.endsWith('x…'), note(a.error));
            if (name === 'long') eq(`E: long: assess ${op} fills the budget plus ellipsis`, shown?.length, 161);
            if (name === 'emoji fits boundary') {
              eq(`E: fitting emoji: assess ${op} fills the budget plus ellipsis`, shown?.length, 161);
              expect(`E: fitting emoji: assess ${op} keeps both code units`, shown?.endsWith('😀…'), note(a.error));
            }
            if (name === 'closing marker') eq(`E: closing marker: assess ${op} keeps the whole location`, shown, r.real);
            if (name === 'variation selector') expect(`E: assess ${op} intentionally escapes FE0F`, a.error.includes('\\u{fe0f}') && !a.error.includes('\ufe0f'), note(a.error));
            if (name === 'ZWJ') expect(`E: assess ${op} intentionally escapes ZWJ in refusal text`, a.error.includes('\\u{200d}') && !a.error.includes('\u200d'), note(a.error));
          }
          eq(`E: ${name}: earlier resolution errors still win`, P.assess({ ...r, error: 'fixture: prior error' }, 'write', ctx).error, 'fixture: prior error');
          await networkTools(`E ${name}`, ctx, 'hostile.ps1', 'hostile-dir', calls, wording);
        }
        // The prefixes put a two-unit code point, or an eight-character escape, across the budget.
        const boundary = (at, text) => 'x'.repeat(at - share.length - 1) + text;
        for (const [name, text, escapes, cut] of [
          ['newline', 'line\nbreak', ['\\n']], ['bidi', 'left\u202eright', ['\\u{202e}']],
          ['long', 'line\n\u202e' + 'x'.repeat(10000), ['\\n', '\\u{202e}']],
          ['emoji fits boundary', boundary(158, '😀'), []],
          ['emoji boundary', boundary(159, '😀'), [], true],
          ['CJK boundary', boundary(159, '𠮷'), [], true],
          ['escape boundary', boundary(156, '\u202e'), [], true],
          ['zero width', 'a\u200bb', ['\\u{200b}']], ['ZWJ', '👩\u200d💻', ['\\u{200d}']],
          ['Hangul filler', 'a\u3164b', ['\\u{3164}']], ['Braille blank', 'a\u2800b', ['\\u{2800}']],
          ['default ignorables', 'a\u034f\u115f\u1160\u17b4\u17b5\u180b\u180c\u180d\u180e\u180f\uffa0b',
            ['\\u{34f}', '\\u{115f}', '\\u{1160}', '\\u{17b4}', '\\u{17b5}', '\\u{180b}', '\\u{180c}', '\\u{180d}', '\\u{180e}', '\\u{180f}', '\\u{ffa0}']],
          ['closing marker', 'a）。b', []],
          ['line separator', 'a\u2028b', ['\\u{2028}']], ['paragraph separator', 'a\u2029b', ['\\u{2029}']],
          ['BOM', 'a\ufeffb', ['\\u{feff}']], ['tag', 'a\u{e0041}b', ['\\u{e0041}']],
          ['variation selector', 'a\ufe0fb', ['\\u{fe0f}']], ['supplementary selector', 'a\u{e0100}b', ['\\u{e0100}']],
          ['private use', 'a\ue000b', ['\\u{e000}']], ['supplementary private use', 'a\u{f0000}b', ['\\u{f0000}']],
          ['unassigned', 'a\u0378b', ['\\u{378}']],
          ['CR', 'a\rb', ['\\r']], ['NUL', 'a\u0000b', ['\\u{0}']], ['ESC', 'a\u001b[31mb', ['\\u{1b}[31m']],
          ['C1', 'a\u0085b', ['\\u{85}']], ['isolate', 'a\u2066b', ['\\u{2066}']], ['direction', 'a\u200eb', ['\\u{200e}']],
          ['lone high surrogate', 'a\ud800b', ['\\u{d800}']], ['lone low surrogate', 'a\udc00b', ['\\u{dc00}']],
        ]) {
          await checkTarget(name, `${share}\\${text}`, escapes, cut);
        }
        for (const target of [String.raw`\\?\C:\data`, String.raw`\\.\C:\data`, String.raw`\??\C:\data`]) {
          await checkTarget(`special ${target}`, target, [], false, true);
        }
        for (const [name, target, real, special] of [
          ['Chinese', String.raw`\\服务器\共享\文件.txt`, String.raw`\\服务器\共享\文件.txt`, false],
          ['spaces', String.raw`\\nas\项目 资料\a b.txt`, String.raw`\\nas\项目 资料\a b.txt`, false],
          ['plain emoji', String.raw`\\nas\📁 报表\x`, String.raw`\\nas\📁 报表\x`, false],
          ['special UNC', String.raw`\\?\UNC\192.0.2.1\share\x`, String.raw`\\?\UNC\192.0.2.1\share\x`, true],
          ['special slashes', '//?/C:/data', String.raw`\\?\C:\data`, true],
        ]) {
          links[0].target = target;
          const r = P.resolve('hostile.ps1', ctx);
          eq(`E: ${name}: resolved location`, r.real, real);
          for (const op of ['read', 'write']) {
            const message = P.assess(r, op, ctx).error;
            const shown = networkReason(`E: ${name}: ${op}`, message, { write: op === 'write', special, prefix: real });
            eq(`E: ${name}: ${op} preserves the full location verbatim`, shown, real);
            expect(`E: ${name}: ${op} needs no Unicode escapes`, !message.includes('\\u{'), note(message));
            if (special) eq(`E: ${name}: ${op} explicitly refuses the special spelling`, message,
              `这是萤火不支持的特殊路径写法（实际位置：${real}）。${op === 'write' ? '只能写工作文件夹里的文件。' : '需要的话请让用户先把文件拷进工作文件夹。'}`);
          }
        }
        eq('E: hostile text never causes content I/O', calls.content, []);
        eq('E: hostile text never reaches a native filesystem call', calls.violations, []);
      });
    });

    // F: a drive-absolute path becomes UNC only at realpath. No drive is actually mapped.
    await withFixture(async (fx) => {
      const ctx = fx.ctx();
      const links = [{ file: fx.J('guard.ps1'), target: remoteFile }, { file: fx.J('guard-dir'), target: share }];
      const mapped = [
        { file: fx.J('mapped.ps1'), target: remoteFile, kind: 'file' },
        { file: fx.J('mapped-dir'), target: share, kind: 'dir' },
        { file: fx.J('mapped-dir', 'x.ps1'), target: remoteFile, kind: 'file' },
        { file: fx.J('mapped-dir', 'new.txt'), target: `${share}\\new.txt`, kind: 'missing' },
        { file: fx.J('mapped-dir', 'new.pptx'), target: `${share}\\new.pptx`, kind: 'missing' },
      ];
      await guardedLinks('F', links, true, async (calls) => {
        for (const m of mapped) {
          expect(`F: ${path.basename(m.file)} is a drive-absolute fixture path`, /^[A-Za-z]:[\\/]/.test(m.file) && below(fx.work, m.file), m.file);
          const canonical = P._internals.runSync(P._internals.canonicalGen(m.file, fx.work));
          const exists = m.kind !== 'missing';
          eq(`F: ${path.basename(m.file)} keeps existence but discards stat`, [canonical.real, canonical.exists, canonical.stat, canonical.linked, canonical.network], [m.target, exists, null, false, true]);
          const sync = P.resolve(m.file, ctx), async = await P.resolveAsync(m.file, ctx);
          eq(`F: ${path.basename(m.file)} resolves as network with no file type`, [sync.error, sync.real, sync.exists, sync.isFile, sync.isDir, sync.linked, sync.network], [undefined, m.target, exists, false, false, false, true]);
          eq(`F: ${path.basename(m.file)} sync/async agree`, sync, async);
          if (!exists) {
            eq(`F: ${path.basename(m.file)} realpath only receives the existing prefix`, calls.realpath.filter(([file]) => P.keyOf(file) === P.keyOf(m.file)), []);
            expect(`F: ${path.basename(m.file)} both lstat spies saw the missing child`, ['sync', 'promise'].every((mode) => calls.lstat.some(([file, m0]) => m0 === mode && P.keyOf(file) === P.keyOf(m.file))), calls.lstat);
          }
        }
        await networkTools('F mapped drive', ctx, 'mapped.ps1', 'mapped-dir', calls);
        expect('F: both realpath spies returned the simulated UNC target', ['sync', 'promise'].every((mode) => calls.realpath.some(([file, m]) => m === mode && P.keyOf(file) === P.keyOf(mapped[0].file))), calls.realpath);
        eq('F: mapped paths never cause content I/O', calls.content, []);
        eq('F: mapped paths never reach a native filesystem call', calls.violations, []);
      }, mapped);
    });

    // G: real local approval snapshots, then a mocked link swap before execution.
    await withFixture(async (fx) => {
      const ctx = fx.ctx({ confirmAll: true });
      const prepared = [];
      for (const [tool, args, exists] of [
        ['read_file', { path: 'a.txt' }, true], ['write_file', { path: 'a.txt', content: 'replacement' }, true],
        ['edit_file', { path: 'a.txt', old_string: 'line1', new_string: 'replacement' }, true],
        ['create_presentation', { path: 'new.pptx', slides: [{ title: 'Fixture', bullets: ['One'] }] }, false],
        ['list_directory', { path: 'src' }, true],
      ]) {
        const p = await T.prepare(tool, args, ctx);
        expect(`G: ${tool} prepares a local approval snapshot`, p.ok && p.mustAsk && p.input?.expect?.exists === exists
          && !p.input.expect.linked && !networkText(p.input.expect.real), note(p));
        if (!p.ok) throw new Error('Local TOCTOU fixture could not prepare');
        prepared.push([tool, p.input]);
      }
      const links = [
        { file: fx.J('a.txt'), target: remoteFile }, { file: fx.J('guard-dir'), target: share },
        { file: fx.J('new.pptx'), target: `${share}\\new.pptx` }, { file: fx.J('src'), target: share },
      ];
      const pptTemps = () => fs.readdirSync(fx.work).filter((name) => /^\.ff-ppt-.*\.tmp$/.test(name));
      eq('G: local work folder starts without presentation temp files', pptTemps(), []);
      await guardedLinks('G', links, true, async (calls) => {
        for (const [tool, input] of prepared) {
          const workers = workerStarts;
          const result = await T.execute(tool, input, ctx);
          eq(`G: ${tool} refuses the swapped path`, result.ok, false);
          networkReason(`G: ${tool} after local approval`, result.display, { write: ['write_file', 'edit_file', 'create_presentation'].includes(tool) });
          modelOutput(`G: ${tool} after local approval`, result.output);
          expect(`G: ${tool} assesses before comparing snapshots`, !result.output.includes('文件在等待确认期间变了') && result.output.includes(result.display), note(result));
          eq(`G: ${tool} does no content I/O`, calls.content, []);
          eq(`G: ${tool} starts no worker`, workerStarts, workers);
          eq(`G: ${tool} has no unsafe I/O`, calls.violations, []);
        }
      });
      // Inspect the real local folder after removing the spies, so this check is not counted as tool I/O.
      eq('G: swapped presentation leaves no temp file beside the old location', pptTemps(), []);
    });
  } else console.log('  skip E/F/G: Windows network refusal fixtures');
};
