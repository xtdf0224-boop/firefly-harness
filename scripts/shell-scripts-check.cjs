// Real fixture files, fake process creation: exercise prepare -> execute, including approval-time changes.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { TextDecoder } = require('node:util');

module.exports = async function shellScriptChecks({ req, fixture, rm, write, eq, expect }) {
  const T = req('./electron/ai/tools/index.cjs');
  const shell = req('./electron/ai/tools/shell.cjs');
  const P = req('./electron/ai/tools/paths.cjs');
  const fx = fixture();
  const { J } = fx;
  const ctx = fx.ctx();
  const prepare = (command, extra = {}) => T.prepare('run_shell_command', { command, ...extra }, ctx);
  const scripts = (p) => p.display?.scripts || [];
  const snapshots = (p) => p.input?.scripts || [];
  const names = (p) => scripts(p).map((s) => s.path);
  const body = Array.from({ length: 33 }, (_, i) => `# line ${i + 1}`).join('\n');
  const limit = 2 * 1024 * 1024;
  const reads = [];
  const calls = { lstat: [], realpath: [], open: [] };
  const realOpen = fs.promises.open;
  const realLstat = fs.promises.lstat;
  const realRealpath = fs.promises.realpath;
  const counts = () => Object.values(calls).map((a) => a.length);
  const realKey = (file) => P.keyOf(fs.realpathSync.native(file));
  let busy = '';
  let busyRecheck = '';
  const saved = { ...shell._internals };
  let starts = 0;
  fs.promises.lstat = function (file, ...args) {
    const key = P.keyOf(file);
    calls.lstat.push(key);
    if (busyRecheck && calls.open.includes(busyRecheck) && realKey(file) === busyRecheck) return Promise.reject(Object.assign(new Error('fixture recheck busy'), { code: 'EBUSY' }));
    return realLstat.call(this, file, ...args);
  };
  fs.promises.realpath = function (file, ...args) { calls.realpath.push(P.keyOf(file)); return realRealpath.call(this, file, ...args); };
  fs.promises.open = async function (file, ...args) {
    calls.open.push(P.keyOf(file));
    if (P.keyOf(file) === busy) throw Object.assign(new Error('fixture busy'), { code: 'EBUSY' });
    const handle = await realOpen.call(this, file, ...args);
    const read = handle.read.bind(handle);
    handle.read = (...a) => { reads.push(P.keyOf(file)); return read(...a); };
    return handle;
  };
  shell._internals.searchPath = async () => '';
  shell._internals.powershellExe = () => 'fake-powershell.exe';
  shell._internals.spawn = () => {
    starts++;
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    queueMicrotask(() => child.emit('close', 0));
    return child;
  };
  try {
    write(J('a.ps1'), body);
    write(J('sub dir', 'b.py'), 'print("hello")');
    write(J('c.mjs'), 'console.log("c")');
    write(J('UPPER.PS1'), 'Write-Output upper');
    write(J('d.sh'), 'echo d');
    write(J('e.cmd'), 'echo e');
    for (const file of ['x.ps1', 'x.bat', 'x.py', 'space name.ps1']) write(J(file), '# fixture');
    write(J('not-script.txt'), 'text');
    write(path.join(fx.outside, 'o.py'), 'OUTSIDE-PRIVATE');
    const beforePositive = counts();
    const positive = await prepare('powershell -File ./a.ps1');
    expect('I/O spies have a positive control: a.ps1 is checked and read', positive.ok && calls.lstat.length > beforePositive[0] && reads.includes(realKey(J('a.ps1'))), counts());
    if (process.platform === 'win32') {
      for (const command of [
        String.raw`powershell -File \\192.0.2.1\s\x.ps1`, String.raw`& //192.0.2.1/s/x.ps1`,
        String.raw`python "\\?\UNC\h\s\x.py"`, String.raw`\\.\C:\x.ps1`, String.raw`"&.\\\h\s\x.ps1"`,
        'C:x.ps1', 'a.ps1:s.ps1', 'CON.ps1', 'NUL.bat', 'http://h/x.ps1', 'file://h/s/x.ps1',
        String.raw`\\h@SSL\DavWWWRoot\x.ps1`,
      ]) {
        const before = counts();
        const p = await prepare(command);
        expect(`unsafe literal is ignored without an outside-file claim: ${command}`, p.ok && !scripts(p).length && !p.reason.includes('工作文件夹以外'), p);
        eq(`unsafe literal causes no lstat, realpath or open: ${command}`, counts(), before);
      }
    }
    const cases = [
      ['powershell -File .\\a.ps1', ['a.ps1']],
      ['python "sub dir\\b.py" --x', ['sub dir/b.py']],
      ['& .\\a.ps1; node c.mjs', ['a.ps1', 'c.mjs']],
      ["&('./a.ps1') | node 'c.mjs', UPPER.PS1", ['a.ps1', 'c.mjs', 'UPPER.PS1']],
      [`powershell -File "${J('a.ps1')}"`, ['a.ps1']],
      ['a.ps1 ./a.ps1 .\\a.ps1', ['a.ps1']],
      ['*.ps1 a?.ps1 missing.py not-script.txt', []],
      ['node jin/main.ts; python jout/o.py; python dangle/missing.py', []],
      ['a.ps1 c.mjs d.sh e.cmd "sub dir/b.py" ./a.ps1', ['a.ps1', 'c.mjs', 'd.sh']],
      ['powershell -Command "& .\\a.ps1"', ['a.ps1']],
      ['cmd /c "x.bat arg"', ['x.bat']],
      ["-ArgumentList '-File x.ps1'", ['x.ps1']],
      ['-Command "& \'.\\a.ps1\'"', ['a.ps1']],
      ['-File:x.ps1', ['x.ps1']],
      ['& { .\\x.ps1 }', ['x.ps1']],
      ['python x.py>log.txt', ['x.py']],
      ['& ./space` name.ps1', ['space name.ps1']],
    ];
    for (const [command, want] of cases) {
      // Backslashes are Windows separators; use the equivalent local spelling on non-Windows check hosts.
      const local = process.platform === 'win32' ? command : command.replace(/\\/g, '/');
      const p = await prepare(local);
      expect(`script scan prepares: ${command}`, p.ok, p);
      eq(`script paths: ${command}`, names(p), want);
    }
    write(J('scripts', 'run.py'), '# unrelated local script');
    const absoluteWithSpace = path.join(fx.outside, 'my scripts', 'run.py');
    const rel = path.join('scripts', 'run.py');
    write(absoluteWithSpace, '# outside script with spaces');
    for (const spelling of [absoluteWithSpace, `& ${absoluteWithSpace}`, `-File:${absoluteWithSpace}`]) {
      const p = await prepare(`python "${spelling}"`);
      expect('an existing quoted absolute script path is not split into local fragments', p.ok && !scripts(p).length && p.reason.includes('工作文件夹以外的脚本') && !reads.includes(realKey(J('scripts', 'run.py'))) && !reads.includes(realKey(absoluteWithSpace)), p);
    }
    write(J('train.py'), '# train');
    write(J('b.ps1'), '# second script');
    for (const [command, want] of [
      ['-ArgumentList "/c x.bat"', ['x.bat']],
      [`cmd /c "${J('not-installed', 'python.exe')} train.py"`, ['train.py']],
      [`"& ${J('a.ps1')}; & ${J('b.ps1')}"`, ['a.ps1', 'b.ps1']],
      [`powershell -Command "& ${J('a.ps1')}; Get-ChildItem *.py"`, ['a.ps1']],
      [`python "${J('sub dir', 'b.py')}"`, ['sub dir/b.py']],
    ]) {
      const p = await prepare(command);
      expect(`whole-path fallback prepares: ${command}`, p.ok, p);
      eq(`whole-path fallback attaches the intended files: ${command}`, names(p), want);
    }
    const explicitFragment = await prepare(`python "${absoluteWithSpace}"; python ${rel}`);
    eq('a suppressed fallback can still appear as an explicit script reference', names(explicitFragment), ['scripts/run.py']);
    const otherWrapper = await prepare(`python "${absoluteWithSpace}"; python "${J('missing-interpreter')} ${rel}"`);
    eq('a duplicate fallback is eligible under a different, missing whole path', names(otherWrapper), ['scripts/run.py']);
    const quotePS = (text) => `"${text.replace(/`/g, '``').replace(/"/g, '`"')}"`;
    let nested = "powershell -File 'space name.ps1'";
    for (let depth = 1; depth <= 3; depth++) {
      nested = `powershell -Command ${quotePS(nested)}`;
      const p = await prepare(nested);
      expect(`nested command at depth ${depth} prepares`, p.ok, p);
      eq(`quoted command re-tokenization stops after depth two: ${depth}`, names(p), depth <= 2 ? ['space name.ps1'] : []);
    }
    for (const ext of ['.ps1', '.psm1', '.bat', '.cmd', '.py', '.pyw', '.js', '.mjs', '.cjs', '.ts', '.vbs', '.wsf', '.sh']) {
      const file = `extension${ext.toUpperCase()}`;
      write(J(file), '# fixture');
      eq(`script extension accepted, case-insensitively: ${ext}`, names(await prepare(`"${file}"`)), [file]);
    }
    const alias = path.join(fx.base, 'work-alias');
    fs.symlinkSync(fx.work, alias, 'junction');
    const aliased = await T.prepare('run_shell_command', { command: `powershell -File "${J('a.ps1')}"` }, { ...ctx, cwd: alias });
    eq('a work folder reached through a junction still shows a real in-folder path relatively', names(aliased), ['a.ps1']);
    const fallback = await T.prepare('run_shell_command', { command: './a.ps1' }, { ...ctx, realCwd: undefined, cwd: alias });
    eq('a junction work root without realCwd uses the realpath fallback', names(fallback), ['a.ps1']);
    const beforeLink = calls.realpath.length;
    const link = await prepare('python jout/o.py');
    expect('a junction candidate is reported without claiming existence or resolving it', !scripts(link).length && link.reason.includes('命令里还提到 1 个经过链接的脚本路径（不跟随链接，没有检查）：jout/o.py，请自行确认。') && !link.reason.includes('存在但没有附上') && calls.realpath.length === beforeLink, link);
    const beforeDangling = counts();
    const dangling = await prepare('dangle/missing.py');
    expect('a dangling ancestor is described as unchecked, not as an existing script', dangling.ok && !scripts(dangling).length && dangling.reason.includes('经过链接的脚本路径（不跟随链接，没有检查）：dangle/missing.py') && !dangling.reason.includes('存在但没有附上'), dangling);
    eq('a dangling link never reaches realpath or open', counts().slice(1), beforeDangling.slice(1));
    const outLink = path.join(fx.base, 'out-link');
    fs.symlinkSync(fx.outside, outLink, 'junction');
    const beforeExternalLink = counts();
    const externalLink = await prepare(`python "${path.join(outLink, 'o.py')}"`);
    expect('an absolute path outside cwd with a linked ancestor is unchecked and unattached', externalLink.ok && !scripts(externalLink).length && externalLink.reason.includes('经过链接的脚本路径（不跟随链接，没有检查）') && !externalLink.reason.includes('工作文件夹以外的脚本'), externalLink);
    eq('the drive-root lstat branch stops at a link before realpath or open', counts().slice(1), beforeExternalLink.slice(1));
    eq('the external-link prepare stops its last lstat exactly at out-link', calls.lstat.at(-1), P.keyOf(outLink));
    const beforeLinkedSpace = counts();
    const linkedSpace = await prepare(`python "${path.join(outLink, 'my scripts', 'run.py')}"`);
    expect('a linked whole path also suppresses its local fallback fragments', linkedSpace.ok && !scripts(linkedSpace).length && linkedSpace.reason.includes('经过链接的脚本路径'), linkedSpace);
    eq('a linked whole path reads neither the target nor its fallback', counts().slice(1), beforeLinkedSpace.slice(1));
    let leafLink = false;
    try { fs.symlinkSync(J('a.ps1'), J('leaf.ps1'), 'file'); leafLink = true; }
    catch (e) { if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(e.code)) throw e; console.log('  skip file symlink fixture: this host cannot create it'); }
    if (leafLink) {
      const beforeLeaf = counts();
      const leaf = await prepare('leaf.ps1');
      expect('a final-component file symlink is unchecked and unattached', leaf.ok && !scripts(leaf).length && leaf.reason.includes('经过链接的脚本路径（不跟随链接，没有检查）：leaf.ps1'), leaf);
      eq('a final-component file symlink never reaches realpath or open', counts().slice(1), beforeLeaf.slice(1));
    }
    const many = await prepare('a.ps1 c.mjs d.sh e.cmd "sub dir/b.py" ./a.ps1');
    expect('unique scripts beyond three are counted and named scripts are separated with 、', many.reason.includes('另有 2 个没有附上') && many.reason.includes('a.ps1（33 行）、c.mjs（1 行）、d.sh（1 行）'), many.reason);
    const outside = await prepare(`python "${path.join(fx.outside, 'o.py')}"`);
    expect('an existing outside script is named without being attached', scripts(outside).length === 0 && outside.reason.includes(`命令里还提到工作文件夹以外的脚本：${path.join(fx.outside, 'o.py')}，卡片不显示它的内容`), outside);
    expect('no outside script content was read', !reads.includes(realKey(path.join(fx.outside, 'o.py'))));
    const missing = await prepare(`python "${path.join(fx.outside, 'gone.py')}"`);
    expect('a missing outside file is not reported as an existing script', !missing.reason.includes('工作文件夹以外的脚本'));
    fs.mkdirSync(J('directory.py'));
    eq('a directory with a script extension is skipped', names(await prepare('python directory.py')), []);
    fs.mkdirSync(J('nested', 'credentials.ps1'), { recursive: true });
    const sensitiveDirectory = await prepare('cd src; nested/credentials.ps1');
    expect('a sensitive-looking directory is not counted as a script', sensitiveDirectory.ok && !scripts(sensitiveDirectory).length && !/存在但没有附上|改了工作目录/.test(sensitiveDirectory.reason), sensitiveDirectory);
    write(J('hard-target.py'), 'hard linked');
    fs.linkSync(J('hard-target.py'), J('hard.py'));
    for (const file of ['.git/hooks/x.sh', 'credentials.ps1', 'credentials.py']) write(J(file), '# private');
    for (const file of ['hard.py', '.git/hooks/x.sh', 'credentials.ps1']) {
      const skipped = await prepare(`"${file}"`);
      expect(`${file}: an existing omitted script is named`, skipped.ok && !scripts(skipped).length && !snapshots(skipped).length && skipped.reason.includes(`命令里还提到 1 个存在但没有附上的脚本（受保护位置、敏感文件名或有多个硬链接）：${file}，请自行确认。`), skipped);
    }
    const skipMany = await prepare('hard.py credentials.ps1 .git/hooks/x.sh credentials.py');
    expect('omitted scripts list at most three names, then 等', skipMany.reason.includes('4 个存在但没有附上的脚本') && skipMany.reason.includes('hard.py、credentials.ps1、.git/hooks/x.sh等，请自行确认。'), skipMany);
    const manyLinks = await prepare('jout/o.py dangle/missing.py jin/main.ts jout/missing.py');
    expect('linked paths have their own count and at most three names', manyLinks.reason.includes('4 个经过链接的脚本路径') && manyLinks.reason.includes('jout/o.py、dangle/missing.py、jin/main.ts等，请自行确认。') && !manyLinks.reason.includes('存在但没有附上'), manyLinks);
    const protectedFile = path.join(fx.userData, 'private.ps1');
    write(protectedFile, '# private');
    const protectedPlan = await prepare(`"${protectedFile}"`);
    expect('protected app-data script is mentioned without reading or attaching it', protectedPlan.ok && !scripts(protectedPlan).length && protectedPlan.reason.includes('1 个存在但没有附上的脚本') && !reads.includes(realKey(protectedFile)), protectedPlan);
    write(J('busy.ps1'), '# busy');
    busy = realKey(J('busy.ps1'));
    const busyPlan = await prepare('busy.ps1 a.ps1');
    busy = '';
    expect('EBUSY does not reject the command or hide other scripts', busyPlan.ok && busyPlan.reason.includes('busy.ps1 现在读不了（') && busyPlan.reason.includes('卡片没有附上它的内容') && snapshots(busyPlan).length === 1 && names(busyPlan).join() === 'a.ps1', busyPlan);
    write(J('recheck.ps1'), '# readable initially');
    busyRecheck = realKey(J('recheck.ps1'));
    const recheckPlan = await T.prepare('run_shell_command', { command: 'recheck.ps1' }, { ...ctx, cwd: alias });
    busyRecheck = '';
    expect('EBUSY on the post-read path recheck drops both content and snapshot', recheckPlan.ok && recheckPlan.reason.includes('recheck.ps1 现在读不了（') && !scripts(recheckPlan).length && !snapshots(recheckPlan).length, recheckPlan);
    for (const verb of ['cd', 'Set-Location', 'sl', 'Push-Location', 'pushd', '-WorkingDirectory']) {
      const moved = await prepare(`${verb} sub; a.ps1`);
      expect(`${verb}: warns that a mentioned script may not be the one run`, moved.reason.includes('命令里改了工作目录，附上的脚本可能不是实际运行的那个。'), moved);
    }
    expect('directory-change warning matches whole words', !(await prepare('echo cdata a.ps1')).reason.includes('命令里改了工作目录'));
    for (const command of ['cd src; npm test', 'git commit -m "cd fix"', 'cd src; missing.py']) {
      const p = await prepare(command);
      expect('no directory warning without a known script reference', p.ok && !p.reason.includes('改了工作目录'), p);
    }
    for (const reference of ['hard.py', 'dangle/missing.py', `"${path.join(fx.outside, 'o.py')}"`]) {
      const p = await prepare(`cd src; ${reference}`);
      expect('directory warning also covers omitted, linked and outside scripts', p.ok && p.reason.includes('改了工作目录'), p);
    }
    busy = realKey(J('busy.ps1'));
    const busyMoved = await prepare('cd src; busy.ps1');
    busy = '';
    expect('an unreadable script still gets the directory warning', busyMoved.ok && busyMoved.reason.includes('读不了') && busyMoved.reason.includes('改了工作目录'), busyMoved);
    const beforeGit = counts();
    const gitOnly = await T.prepare('run_shell_command', { command: 'git diff -- a.ps1' }, { ...ctx, shellOnlyGit: true });
    expect('git-only mode has no script previews or snapshots', gitOnly.ok && !scripts(gitOnly).length && !snapshots(gitOnly).length, gitOnly);
    eq('git-only mode does no script filesystem scanning', counts(), beforeGit);
    const beforeCap = counts();
    const capped = await prepare(Array.from({ length: 1000 }, (_, i) => `f${i}.py`).join(' '));
    expect('1000 candidates are capped at 64 filesystem probes', capped.ok && capped.reason.includes('命令里提到的路径太多，只检查了前 64 个。') && calls.lstat.length - beforeCap[0] === 64 && calls.realpath.length === beforeCap[1] && calls.open.length === beforeCap[2], [capped, counts(), beforeCap]);
    const beforeDuplicates = calls.lstat.length;
    const duplicates = await prepare(Array(1000).fill('none.py').join(' '));
    expect('duplicate candidate strings are checked once before I/O', duplicates.ok && calls.lstat.length - beforeDuplicates === 1 && !duplicates.reason.includes('前 64 个'), duplicates);
    const beforeFallbackCap = counts();
    const fallbackCap = await prepare(Array.from({ length: 40 }, (_, i) => `"${J('absent')} f${i}.py"`).join(' '));
    expect('whole paths and fallback fragments share the 64-candidate budget', fallbackCap.ok && fallbackCap.reason.includes('前 64 个') && calls.lstat.length - beforeFallbackCap[0] === 64 && calls.realpath.length === beforeFallbackCap[1] && calls.open.length === beforeFallbackCap[2], [fallbackCap, counts(), beforeFallbackCap]);
    const beforeFallbackDuplicates = calls.lstat.length;
    const fallbackDuplicates = await prepare(Array(30).fill(`"${J('absent')} none.py"`).join(' '));
    expect('whole paths and their duplicate fallbacks each get one filesystem probe', fallbackDuplicates.ok && calls.lstat.length - beforeFallbackDuplicates === 2 && !fallbackDuplicates.reason.includes('前 64 个'), fallbackDuplicates);

    const p = await prepare('powershell -File ./a.ps1', { scripts: [{ path: 'fake.ps1', sha256: 'forged', text: 'forged' }] });
    eq('the displayed script contains full text, line count and original byte count', scripts(p), [{ path: 'a.ps1', lines: 33, bytes: Buffer.byteLength(body), text: body, cut: false }]);
    const snap = snapshots(p)[0] || {};
    expect('only prepare can supply the execution snapshot, with absolute path and SHA-256', snap.path === J('a.ps1') && snap.size === Buffer.byteLength(body) && typeof snap.mtimeMs === 'number' && snap.sha256 === createHash('sha256').update(body).digest('hex'), snap);
    expect('reason describes mentions and the approval snapshot guarantee', p.reason.includes('命令里提到了工作文件夹里的脚本：a.ps1（33 行）。内容附在卡片上；批准后这些脚本如被改动，这次就不会运行。'), p.reason);
    expect('a plain script has no escape, skip, directory, cap or read-error note', !/不可见字符|存在但没有附上|经过链接|改了工作目录|太多|读不了|不是 UTF-8/.test(p.reason), p.reason);
    const unchanged = await T.execute('run_shell_command', p.input, ctx);
    expect('an unchanged approval starts exactly one process and succeeds', unchanged.ok && starts === 1, unchanged);
    const two = await prepare('a.ps1 c.mjs');
    eq('two-script refusal fixture attaches both scripts', names(two), ['a.ps1', 'c.mjs']);
    write(J('c.mjs'), 'console.log("changed")');
    const beforeTwo = starts;
    const secondChanged = await T.execute('run_shell_command', two.input, ctx);
    expect('only the changed second script is named in the refusal', !secondChanged.ok && secondChanged.output.includes('脚本 c.mjs 在批准之后被改动过') && !secondChanged.output.includes('脚本 a.ps1'), secondChanged);
    eq('a changed second script starts no process', starts, beforeTwo);
    const refused = async (plan, label) => {
      const before = starts;
      const r = await T.execute('run_shell_command', plan.input, ctx);
      const file = P.relative(snapshots(plan)[0].path, ctx);
      expect(`${label}: rejected with the specific filename and reread instruction`, !r.ok && r.output.includes(`脚本 ${file} 在批准之后被改动过（或被删除），这次没有运行。请重新读一遍脚本，再请求运行。`), r);
      eq(`${label}: no process is started`, starts, before);
    };
    write(J('a.ps1'), `${body}\n# changed`);
    await refused(p, 'content and size changed');
    const deleted = await prepare('node c.mjs');
    fs.unlinkSync(J('c.mjs'));
    await refused(deleted, 'script deleted');
    // Pin hashing independently of size / mtime: use an exactly representable timestamp, then restore it.
    write(J('hash.py'), 'print(1)');
    fs.utimesSync(J('hash.py'), 1700000000, 1700000000);
    const hash = await prepare('python hash.py');
    write(J('hash.py'), 'print(2)');
    fs.utimesSync(J('hash.py'), 1700000000, 1700000000);
    eq('hash fixture really retains size and modification time', [fs.statSync(J('hash.py')).size, fs.statSync(J('hash.py')).mtimeMs], [snapshots(hash)[0]?.size, snapshots(hash)[0]?.mtimeMs]);
    await refused(hash, 'same size and mtime, different hash');
    const touched = await prepare('python hash.py');
    fs.utimesSync(J('hash.py'), 1700000001, 1700000001);
    await refused(touched, 'only mtime changed');
    const linked = await prepare('python "sub dir/b.py"');
    fs.renameSync(J('sub dir'), J('moved-sub'));
    fs.symlinkSync(J('moved-sub'), J('sub dir'), 'junction');
    await refused(linked, 'approved path replaced by a junction to identical contents');

    const gbk = Buffer.from([0x40, 0x65, 0x63, 0x68, 0x6f, 0x20, 0xc4, 0xe3, 0xba, 0xc3]);
    write(J('gbk.bat'), gbk);
    const legacy = await prepare('gbk.bat');
    eq('BOM-less GBK text is decoded for the card', scripts(legacy)[0]?.text, '@echo 你好');
    expect('GBK preview explains the runtime code-page distinction', legacy.reason.includes('gbk.bat 不是 UTF-8 编码，卡片按 GBK 显示；运行时按系统代码页读取。'), legacy);
    eq('GBK decoding preserves the original bytes and snapshot hash', [scripts(legacy)[0]?.bytes, snapshots(legacy)[0]?.sha256], [gbk.length, createHash('sha256').update(gbk).digest('hex')]);
    for (const extension of ['PS1', 'psm1', 'bat', 'cmd', 'vbs', 'wsf']) {
      const file = `code-page.${extension}`;
      write(J(file), gbk);
      const p = await prepare(file);
      eq(`system-code-page script uses GBK: ${extension}`, scripts(p)[0]?.text, '@echo 你好');
      expect(`system-code-page script has the exact GBK note: ${extension}`, p.reason.includes(`${file} 不是 UTF-8 编码，卡片按 GBK 显示；运行时按系统代码页读取。`), p.reason);
    }
    const utf8OnlyBytes = Buffer.from([0x23, 0x20, 0x81, 0x40]);
    for (const extension of ['py', 'pyw', 'js', 'mjs', 'cjs', 'ts', 'sh']) {
      const file = `utf8-only.${extension}`;
      write(J(file), utf8OnlyBytes);
      const p = await prepare(file);
      eq(`UTF-8 script keeps replacement characters and the following ASCII: ${extension}`, scripts(p)[0]?.text, '# \ufffd@');
      expect(`UTF-8 script explains its runtime encoding: ${extension}`, p.reason.includes(`${file} 不是 UTF-8 编码，卡片上的文字可能显示不准；运行时按 UTF-8 读取。`) && !p.reason.includes('GBK'), p.reason);
      eq(`UTF-8 replacement preview retains raw size and hash: ${extension}`, [scripts(p)[0]?.bytes, snapshots(p)[0]?.sha256], [utf8OnlyBytes.length, createHash('sha256').update(utf8OnlyBytes).digest('hex')]);
    }
    const filename = req.resolve('./electron/ai/tools/shell-scripts.cjs');
    const localRequire = createRequire(filename);
    const mod = { exports: {} };
    let gbkProbes = 0;
    class NoGbkDecoder extends TextDecoder {
      constructor(label, options) { if (label === 'gbk') { gbkProbes++; throw new RangeError('fixture: no GBK'); } super(label, options); }
    }
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
      module: mod, exports: mod.exports, Buffer,
      require: (name) => name === 'node:util' ? { TextDecoder: NoGbkDecoder } : localRequire(name),
    }, { filename });
    for (let i = 0; i < 2; i++) {
      const fallback = await mod.exports.collect('gbk.bat', ctx, (text) => ({ text, cut: false }));
      expect('a runtime without GBK shows replacement text with an uncertainty note', fallback.display[0]?.text.includes('\ufffd') && fallback.reason.includes('gbk.bat 不是 UTF-8 编码，卡片上的文字可能显示不准。') && !fallback.reason.includes('按 GBK 显示'), fallback);
      eq('fallback decoding keeps the raw snapshot hash', fallback.input[0]?.sha256, createHash('sha256').update(gbk).digest('hex'));
    }
    eq('legacy decoder support is probed only at module load', gbkProbes, 1);
    write(J('invalid.bat'), Buffer.from([0x81]));
    const invalidEncoding = await prepare('invalid.bat');
    expect('invalid GBK also falls back with an uncertainty note', scripts(invalidEncoding)[0]?.text.includes('\ufffd') && invalidEncoding.reason.includes('卡片上的文字可能显示不准'), invalidEncoding);

    const encodedText = '第一行\r\n第二行\r第三行\n';
    const le = Buffer.from(encodedText, 'utf16le');
    const be = Buffer.from(le).swap16();
    for (const [label, bytes] of [
      ['utf8', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(encodedText)])],
      ['utf16le', Buffer.concat([Buffer.from([0xff, 0xfe]), le])],
      ['utf16be', Buffer.concat([Buffer.from([0xfe, 0xff]), be])],
    ]) {
      const file = `${label}.ps1`;
      write(J(file), bytes);
      const encoded = await prepare(file);
      eq(`${label}: decoded display has normalized newlines, no BOM, no extra final line`, scripts(encoded)[0], { path: file, lines: 3, bytes: bytes.length, text: '第一行\n第二行\n第三行', cut: false });
      eq(`${label}: hash is of the original encoded bytes`, snapshots(encoded)[0]?.sha256, createHash('sha256').update(bytes).digest('hex'));
    }
    for (const [label, bytes] of [
      ['utf8', Buffer.from('\ufeff\ufeff# second BOM')],
      ['utf16le', Buffer.from('\ufeff\ufeff# second BOM', 'utf16le')],
      ['utf16be', Buffer.from('\ufeff\ufeff# second BOM', 'utf16le').swap16()],
    ]) {
      write(J(`double-${label}.ps1`), bytes);
      const p = await prepare(`double-${label}.ps1`);
      eq(`${label}: only the first BOM is stripped`, scripts(p)[0]?.text, '\\u{feff}# second BOM');
      eq(`${label}: two BOMs still hash the original bytes`, snapshots(p)[0]?.sha256, createHash('sha256').update(bytes).digest('hex'));
    }
    write(J('binary.ts'), Buffer.from([35, 0, 65]));
    const binary = await prepare('binary.ts');
    expect('binary script has a snapshot and a truthful no-content reason', binary.ok && scripts(binary)[0]?.binary && scripts(binary)[0]?.text === '' && /^[a-f0-9]{64}$/.test(snapshots(binary)[0]?.sha256 || '') && binary.reason.includes('binary.ts 不是文本文件，卡片不显示内容') && !binary.reason.includes('内容附在卡片上') && !binary.reason.includes('超过 2 MB'), binary);
    write(J('binary.ts'), Buffer.from([35, 0, 66]));
    await refused(binary, 'binary content changed');

    const addedControls = [0x00ad, 0x034f, 0x115f, 0x1160, 0x180e, 0x3164, 0xffa0, 0x2800, 0xe0000, 0xe0041, 0xe007f,
      0x17b4, 0x17b5, 0x180b, 0x180c, 0x180d, 0x180f,
      ...Array.from({ length: 9 }, (_, i) => 0xfff0 + i),
      ...Array.from({ length: 4 }, (_, i) => 0x1bca0 + i),
      ...Array.from({ length: 8 }, (_, i) => 0x1d173 + i)];
    const controls = [0, 1, 7, 8, 11, 12, 14, 31, 127, 128, 159, 0x61c, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x2028, 0x202e, 0x2060, 0x2061, 0x2066, 0x2069, 0x206f, 0xfeff, ...addedControls];
    expect('new display-only invisible characters do not alter command validation', addedControls.every((n) => shell.validate(`echo a${String.fromCodePoint(n)}b`).ok));
    const raw = '\ufeff# first\r\n\r\n\r\n\t# next\r' + String.fromCodePoint(...controls);
    write(J('controls.ps1'), raw);
    const escaped = await prepare('controls.ps1');
    const card = scripts(escaped)[0];
    expect('card normalizes CR, folds blank runs and keeps tabs', card && !card.text.includes('\r') && card.text.includes('省略 2 个空行') && card.text.includes('\t# next\n'), card);
    expect('all invisible controls are escaped with an explanatory reason', controls.every((n) => card.text.includes(`\\u{${n.toString(16).padStart(4, '0')}}`)) && escaped.reason.includes('脚本里有方向控制符等不可见字符，卡片上写成了 \\u{…}。'), escaped);
    eq('display cleanup leaves byte count, line count and snapshot hash unchanged', [card.bytes, card.lines, snapshots(escaped)[0]?.sha256], [Buffer.byteLength(raw), 5, createHash('sha256').update(raw).digest('hex')]);
    const written = await T.prepare('write_file', { path: 'new.ps1', content: raw }, ctx);
    expect('API script writes use the same display cleanup while keeping the original input', written.ok && written.input.content === raw && written.display.content === card.text && written.reason.includes('脚本里有方向控制符等不可见字符'), written);
    const plainWrite = await T.prepare('write_file', { path: 'plain.ps1', content: '# one\r\n# two\r# three' }, ctx);
    expect('ordinary script writes have no escape warning and only normalize newlines', plainWrite.ok && !plainWrite.reason?.includes('不可见字符') && plainWrite.display.content === '# one\n# two\n# three', plainWrite);
    // 87 terminated lines: the old split('\n').length reported 88 for the beta.5 smoke fixture.
    const smokeText = Array.from({ length: 87 }, (_, i) => `# smoke ${i + 1}`).join('\n') + '\n';
    const smokeWrite = await T.prepare('write_file', { path: 'hello.ps1', content: smokeText }, ctx);
    expect('an uncut script write reports 87 source lines with no 80-line or byte-cut claim', smokeWrite.ok && smokeWrite.reason === '共 87 行' && smokeWrite.display.content.includes('# smoke 87') && !smokeWrite.display.contentBytes, smokeWrite.reason);
    const lineCases = [['a\nb', 2], ['a\nb\n', 2], ['a\r\nb', 2], ['a\r\nb\r\n', 2], ['a\rb\r', 2], ['a\nb\n\n', 3], ['\n', 1], ['', 0], ['\ufeff', 0]];
    for (const [i, [content, want]] of lineCases.entries()) {
      const file = `line-count-${i}.ps1`;
      const p = await T.prepare('write_file', { path: file, content }, ctx);
      eq(`write line count and unchanged input for ${JSON.stringify(content)}`, [p.reason, p.input?.content], [`共 ${want} 行`, content]);
      write(J(file), content);
      eq(`run and write agree on source lines for ${JSON.stringify(content)}`, scripts(await prepare(file))[0]?.lines, want);
    }
    const wideScript = Array.from({ length: 120 }, (_, i) => `# ${i} ${'x'.repeat(200)}`).join('\n') + '\n';
    for (const [content, lines] of [[wideScript, 120], ['x'.repeat(T.limits.CARD_BYTES + 1), 1]]) {
      const p = await T.prepare('write_file', { path: 'wide.ps1', content }, ctx);
      expect(`a byte-cut script write reports all ${lines} source lines and the 20 KB cap`, p.ok && p.reason === `共 ${lines} 行，卡片只显示开头 20 KB` && p.display.contentBytes === Buffer.byteLength(content) && Buffer.byteLength(p.display.content) <= T.limits.CARD_BYTES, p.reason);
    }
    const exactCap = await T.prepare('write_file', { path: 'exact-cap.ps1', content: 'x'.repeat(T.limits.CARD_BYTES) }, ctx);
    expect('a script write exactly at 20 KB has a line count and no cut claim', exactCap.ok && exactCap.reason === '共 1 行' && !exactCap.display.contentBytes, exactCap.reason);
    for (const end of ['', '\n', '\r\n']) {
      const content = Array.from({ length: 120 }, (_, i) => `line ${i}`).join(end === '\r\n' ? '\r\n' : '\n') + end;
      const p = await T.prepare('write_file', { path: 'lines.txt', content }, ctx);
      expect(`a plain 120-line write keeps its 80-line note with ending ${JSON.stringify(end)}`, p.ok && p.reason === '共 120 行，卡片只显示前 80 行', p.reason);
    }
    const exactly80 = await T.prepare('write_file', { path: 'exactly80.txt', content: 'line\n'.repeat(80) }, ctx);
    expect('a plain 80-line write ending in a newline has no false 80-line cut note', exactly80.ok && !exactly80.reason?.includes('只显示前 80 行'), exactly80.reason);
    const doubleBomWrite = await T.prepare('write_file', { path: 'double-write.ps1', content: '\ufeff\ufeff# text' }, ctx);
    eq('write cards also strip exactly one BOM', doubleBomWrite.display?.content, '\\u{feff}# text');
    const appendHead = '# header\n';
    const appendFragment = '\ufeff# appended';
    write(J('append-bom.ps1'), appendHead);
    const bomAppend = await T.prepare('write_file', { path: 'append-bom.ps1', content: appendFragment, append: true }, ctx);
    expect('append to a nonempty script escapes a fragment-leading FEFF with a note', bomAppend.ok && bomAppend.display.mode === 'append' && bomAppend.display.content === '\\u{feff}# appended' && bomAppend.reason.includes('脚本里有方向控制符等不可见字符'), bomAppend);
    eq('an append preview preserves the original input fragment', bomAppend.input?.content, appendFragment);
    const appended = await T.execute('write_file', bomAppend.input, ctx);
    expect('the append writes the FEFF inside the file, exactly as the preview warns', appended.ok && fs.readFileSync(J('append-bom.ps1'), 'utf8') === appendHead + appendFragment, appended);
    const bomOverwrite = await T.prepare('write_file', { path: 'append-bom.ps1', content: appendFragment }, ctx);
    expect('overwriting the whole script still strips one BOM without an escape note', bomOverwrite.ok && bomOverwrite.display.mode === 'overwrite' && bomOverwrite.display.content === '# appended' && !bomOverwrite.reason?.includes('不可见字符') && bomOverwrite.input.content === appendFragment, bomOverwrite);
    const variants = '#' + String.fromCodePoint(0xfe00, 0xfe0f, 0xe0100, 0xe01ef);
    const variantWrite = await T.prepare('write_file', { path: 'variants.ps1', content: variants }, ctx);
    expect('variation selectors remain unchanged and have no escape note', variantWrite.ok && variantWrite.display.content === variants && !variantWrite.reason?.includes('不可见字符'), variantWrite);
    const oldText = '# old\u202e\r\n# line';
    const newText = '# new\u200b\r# line';
    write(J('edit.ps1'), oldText);
    const edited = await T.prepare('edit_file', { path: 'edit.ps1', old_string: oldText, new_string: newText }, ctx);
    expect('script edit previews escape both sides and retain the original input', edited.ok && edited.display.old_string === '# old\\u{202e}\n# line' && edited.display.new_string === '# new\\u{200b}\n# line' && edited.input.old_string === oldText && edited.input.new_string === newText && edited.reason.includes('脚本里有方向控制符等不可见字符'), edited);
    const bomOld = '\ufeff# old';
    const bomNew = '\ufeff# new';
    write(J('edit-bom.ps1'), `# header\n${bomOld}`);
    const bomEdit = await T.prepare('edit_file', { path: 'edit-bom.ps1', old_string: bomOld, new_string: bomNew }, ctx);
    expect('a fragment-leading FEFF on both edit sides is escaped, not stripped as a BOM', bomEdit.ok && bomEdit.display.old_string === '\\u{feff}# old' && bomEdit.display.new_string === '\\u{feff}# new' && bomEdit.reason.includes('脚本里有方向控制符等不可见字符'), bomEdit);
    eq('fragment-leading FEFF stays in the actual edit input', [bomEdit.input?.old_string, bomEdit.input?.new_string], [bomOld, bomNew]);
    const expandedText = '\u200b'.repeat(Math.floor(T.limits.CARD_BYTES / 3)) + 'ab';
    eq('escape-expansion fixture is exactly 20 KB before escaping', Buffer.byteLength(expandedText), T.limits.CARD_BYTES);
    write(J('expanded.ps1'), expandedText);
    const expanded = await prepare('expanded.ps1');
    expect('escaping cannot expand a script card beyond 20 KB', scripts(expanded)[0]?.cut && Buffer.byteLength(scripts(expanded)[0]?.text || '') <= T.limits.CARD_BYTES && scripts(expanded)[0]?.text.includes('\\u{200b}'), expanded.reason);
    const expandedEdit = await T.prepare('edit_file', { path: 'expanded.ps1', old_string: expandedText, new_string: expandedText + 'c' }, ctx);
    expect('expanded script edit sides are capped and retain original total byte counts', expandedEdit.ok && Buffer.byteLength(expandedEdit.display.old_string) <= T.limits.CARD_BYTES && Buffer.byteLength(expandedEdit.display.new_string) <= T.limits.CARD_BYTES && expandedEdit.display.oldBytes === T.limits.CARD_BYTES && expandedEdit.display.newBytes === T.limits.CARD_BYTES + 1, expandedEdit.reason);
    const boundaryText = 'x' + expandedText;
    const boundary = await T.prepare('write_file', { path: 'boundary.ps1', content: boundaryText }, ctx);
    expect('a second cut removes an incomplete final escape but keeps the note for complete escapes', boundary.ok && boundary.display.content === 'x' + '\\u{200b}'.repeat(Math.floor((T.limits.CARD_BYTES - 1) / 8)) && boundary.display.contentBytes === Buffer.byteLength(boundaryText) && boundary.reason.includes('脚本里有方向控制符等不可见字符'), boundary.reason);
    for (const keep of [1, 2, 3, 7]) {
      // BEL is one source byte, so only the second cap cuts its eight-character escape.
      const prefix = 'x'.repeat(T.limits.CARD_BYTES - keep);
      const content = prefix + '\x07';
      const p = await T.prepare('write_file', { path: 'cut-escape.ps1', content }, ctx);
      expect(`a cut leaving ${keep} escape characters drops them and omits the escape note`, p.ok && p.display.content === prefix && p.display.contentBytes === Buffer.byteLength(content) && !p.reason?.includes('不可见字符') && p.input.content === content, p.reason);
    }
    const literalPrefix = '\\u{0041}' + 'x'.repeat(T.limits.CARD_BYTES - 9);
    const literalEscape = await T.prepare('write_file', { path: 'literal-escape.ps1', content: literalPrefix + '\x07' }, ctx);
    expect('literal escape-shaped text does not retain the note when all generated escapes were cut', literalEscape.ok && literalEscape.display.content === literalPrefix && !literalEscape.reason?.includes('不可见字符'), literalEscape.reason);
    const normalizedCap = await T.prepare('write_file', { path: 'cr.ps1', content: 'a\r\n'.repeat(8000) }, ctx);
    expect('newlines normalize before the 20 KB display cap', normalizedCap.ok && normalizedCap.display.content.endsWith('a') && normalizedCap.display.content.length === 15999 && !normalizedCap.display.contentBytes, normalizedCap.display.content?.length);
    eq('the script write reason uses the actual normalized cap, not the larger raw byte count', normalizedCap.reason, '共 8000 行');

    const long = '中'.repeat(10000) + '\nlast line';
    write(J('long.py'), long);
    const cut = await prepare('python long.py');
    const shown = scripts(cut)[0] || {};
    expect('20 KB preview cut is byte bounded, preserves Unicode, and retains full counts', shown.cut && shown.bytes === Buffer.byteLength(long) && shown.lines === 2 && Buffer.byteLength(shown.text || '') <= T.limits.CARD_BYTES && !shown.text?.includes('\ufffd'), shown);
    eq('even a cut preview hashes the full script', snapshots(cut)[0]?.sha256, createHash('sha256').update(long).digest('hex'));
    write(J('edge.py'), Buffer.alloc(limit, 35));
    const edge = await prepare('python edge.py');
    expect('exactly 2 MB still has a full-content hash', /^[a-f0-9]{64}$/.test(snapshots(edge)[0]?.sha256 || '') && scripts(edge)[0]?.cut);
    write(J('huge.py'), Buffer.alloc(limit + 1, 35));
    const huge = await prepare('python huge.py');
    const hugeSnap = snapshots(huge)[0] || {};
    expect('over 2 MB: size and mtime only, no content reads or hash', hugeSnap.size === limit + 1 && typeof hugeSnap.mtimeMs === 'number' && !('sha256' in hugeSnap) && !reads.includes(realKey(J('huge.py'))), hugeSnap);
    expect('over 2 MB: no promise of attached content or hashing', scripts(huge)[0]?.text === '' && scripts(huge)[0]?.lines === null && scripts(huge)[0]?.cut && huge.reason.includes('huge.py 超过 2 MB，卡片不显示内容，只核对大小和修改时间。') && !huge.reason.includes('内容附在卡片上'), huge);
    expect('an oversized script still gets the directory warning', (await prepare('cd src; huge.py')).reason.includes('改了工作目录'));
    const hugeResult = await T.execute('run_shell_command', huge.input, ctx);
    expect('unchanged oversized script passes the metadata check without content reads', hugeResult.ok && !reads.includes(realKey(J('huge.py'))), hugeResult);
    fs.appendFileSync(J('huge.py'), '#');
    await refused(huge, 'oversized script size changed');
  } finally {
    fs.promises.open = realOpen;
    fs.promises.lstat = realLstat;
    fs.promises.realpath = realRealpath;
    Object.assign(shell._internals, saved);
    rm(fx.base);
  }
};
