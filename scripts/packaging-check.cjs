// check-package.cjs and package-smoke.cjs against archives built in a temp folder: no built app, no Electron, no window.
// The writer below follows the asar format by hand; the last block cross-checks the reader against the real @electron/asar.
'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

/** Write an asar the way @electron/asar does: [4, headerSize] ++ [headerSize - 4, jsonLength, json padded to 4] ++ file data.
 *  Files named in `unpacked` go to <file>.unpacked and are marked unpacked in the header; `links` maps a path to a link node
 *  (what the header holds for a symbolic link that was not expanded). */
function makeAsar(file, files, unpacked = [], links = {}) {
  const header = { files: {} };
  const chunks = [];
  let offset = 0;
  const parentOf = (parts) => { let dir = header; for (const part of parts.slice(0, -1)) dir = dir.files[part] ??= { files: {} }; return dir; };
  for (const [rel, content] of Object.entries(files)) {
    const bytes = Buffer.from(content);
    const hash = crypto.createHash('sha256').update(bytes).digest('hex');
    const parts = rel.split('/');
    const dir = parentOf(parts);
    const integrity = { algorithm: 'SHA256', hash, blockSize: 4194304, blocks: [hash] };
    if (unpacked.includes(rel)) {
      dir.files[parts.at(-1)] = { size: bytes.length, integrity, unpacked: true };
      const real = path.join(`${file}.unpacked`, ...parts);
      fs.mkdirSync(path.dirname(real), { recursive: true });
      fs.writeFileSync(real, bytes);
    } else {
      dir.files[parts.at(-1)] = { size: bytes.length, integrity, offset: String(offset) };
      chunks.push(bytes);
      offset += bytes.length;
    }
  }
  for (const [rel, target] of Object.entries(links)) {
    const parts = rel.split('/');
    parentOf(parts).files[parts.at(-1)] = { link: target };
  }
  const json = Buffer.from(JSON.stringify(header));
  const padded = (json.length + 3) & ~3;
  const head = Buffer.alloc(16 + padded);
  head.writeUInt32LE(4, 0); head.writeUInt32LE(8 + padded, 4);
  head.writeUInt32LE(4 + padded, 8); head.writeUInt32LE(json.length, 12);
  json.copy(head, 16);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.concat([head, ...chunks]));
}

module.exports = async function packagingChecks({ req, tmp, write, eq, expect }) {
  const cp = req('./scripts/check-package.cjs');
  const ROOT = path.dirname(req.resolve('./package.json'));
  const dir = tmp('packaging');
  let n = 0;
  const open = (files, unpacked, links) => { const f = path.join(dir, `a${n++}.asar`); makeAsar(f, files, unpacked, links); return cp.openAsar(f); };
  const pj = (version) => JSON.stringify({ name: 'x', version });
  const without = (files, key) => { const copy = { ...files }; delete copy[key]; return copy; };

  /* ── the lock and the closure ── */
  const lock = { lockfileVersion: 3, packages: {
    '': {},
    'node_modules/app-lib': { version: '1.2.3' },
    'node_modules/app-lib/node_modules/@types/node': { version: '22.0.0' },
    'node_modules/dep-a': { version: '2.0.0' },
    'node_modules/opt-native': { version: '1.0.0', optional: true },
    'node_modules/@types/node': { version: '26.0.0', dev: true }, // the project's own, of the same name as app-lib's nested one
    'node_modules/dev-tool': { version: '9.0.0', dev: true },
    'node_modules/dev-opt': { version: '1.0.0', devOptional: true },
    'node_modules/linked': { link: true, resolved: '../x' },
  } };
  const closure = cp.productionClosure(lock);
  eq('closure: production packages with nested paths; no dev or link entries',
    closure.map((d) => d.key), ['node_modules/app-lib', 'node_modules/app-lib/node_modules/@types/node', 'node_modules/dep-a', 'node_modules/opt-native', 'node_modules/dev-opt']);
  eq('closure: a devOptional package (a production package\'s optional dependency that a dev tool needs too) counts as optional', closure.filter((d) => d.optional).map((d) => d.name), ['opt-native', 'dev-opt']);
  eq('closure: a scoped nested package keeps its @scope/name', closure[1].name, '@types/node');
  eq('candidates: own nested path first, then each level up to the top',
    cp.candidates('node_modules/a/node_modules/b/node_modules/@s/c'), ['node_modules/a/node_modules/b/node_modules/@s/c', 'node_modules/a/node_modules/@s/c', 'node_modules/@s/c']);
  let bad = ''; try { cp.productionClosure({ lockfileVersion: 1 }); } catch (e) { bad = e.message; }
  expect('closure: a lockfile without packages is refused', /lockfileVersion/.test(bad), bad);

  const pkg = { name: 'demo', version: '1.0.0', main: 'main.cjs' };
  const base = { 'package.json': JSON.stringify(pkg), 'main.cjs': '' };
  for (const rel of cp.APP_FILES) base[rel] = '';
  const good = { ...base, 'node_modules/app-lib/package.json': pj('1.2.3'), 'node_modules/@types/node/package.json': pj('22.0.0'), 'node_modules/dep-a/package.json': pj('2.0.0') };

  /* ── dependencies ── */
  const ok = cp.checkDependencies(open(good), closure);
  eq('a complete archive (nested @types hoisted to the top) has no problems', ok.problems, []);
  expect('an absent optional package is only a warning (devOptional too)', ok.warnings.length === 2 && /opt-native@1\.0\.0/.test(ok.warnings[0]) && /dev-opt@1\.0\.0/.test(ok.warnings[1]), ok);
  const withDevOpt = open({ ...good, 'node_modules/dev-opt/package.json': pj('1.0.0') });
  eq('…and a shipped devOptional package is neither missing nor a stray dev package', [cp.checkDependencies(withDevOpt, closure).problems, cp.checkStrays(withDevOpt, lock, closure).problems, cp.checkStrays(withDevOpt, lock, closure).warnings], [[], [], []]);
  eq('the nested path itself is accepted too', cp.checkDependencies(open({ ...without(good, 'node_modules/@types/node/package.json'), 'node_modules/app-lib/node_modules/@types/node/package.json': pj('22.0.0') }), closure).problems, []);
  eq('a hoisted copy at another version does not hide the locked nested one',
    cp.checkDependencies(open({ ...good, 'node_modules/@types/node/package.json': pj('20.0.0'), 'node_modules/app-lib/node_modules/@types/node/package.json': pj('22.0.0') }), closure).problems, []);
  const nearestWrong = cp.checkDependencies(open({ ...good, 'node_modules/app-lib/node_modules/@types/node/package.json': pj('20.0.0') }), closure);
  expect('the nearest copy decides: a wrong nested copy fails even with the right version hoisted above it (Node loads the nested one)',
    nearestWrong.problems.length === 1 && /@types\/node@22\.0\.0.*版本不对.*app-lib\/node_modules\/@types\/node 是 20\.0\.0/.test(nearestWrong.problems[0]), nearestWrong);
  // electron-builder hoists on its own: two locked versions of one package may sit the other way round between levels.
  const twoLock = { lockfileVersion: 3, packages: { '': {}, 'node_modules/b': { version: '2.0.0' }, 'node_modules/a': { version: '1.0.0' }, 'node_modules/a/node_modules/b': { version: '1.0.0' }, 'node_modules/c': { version: '1.0.0' } } };
  const twoClosure = cp.productionClosure(twoLock);
  const ac = { 'node_modules/a/package.json': pj('1.0.0'), 'node_modules/c/package.json': pj('1.0.0') };
  const swapped = cp.checkDependencies(open({ ...ac, 'node_modules/b/package.json': pj('1.0.0'), 'node_modules/c/node_modules/b/package.json': pj('2.0.0') }), twoClosure);
  expect('two locked versions of one package the other way round (b@1 at the top, b@2 under c): still a failure (a release check fails closed), saying where the locked version is',
    swapped.problems.length === 1 && /b@2\.0\.0.*版本不对.*node_modules\/c\/node_modules\/b 有这个版本.*手动确认/.test(swapped.problems[0]), swapped);
  const oneGone = cp.checkDependencies(open({ ...ac, 'node_modules/b/package.json': pj('1.0.0') }), twoClosure);
  expect('…and a locked version that is nowhere in the archive fails without that hint', oneGone.problems.length === 1 && /b@2\.0\.0.*版本不对/.test(oneGone.problems[0]) && !/有这个版本/.test(oneGone.problems[0]), oneGone);
  const unreachable = cp.checkDependencies(open({ ...ac, 'node_modules/b/package.json': pj('2.0.0'), 'node_modules/z/node_modules/b/package.json': pj('1.0.0') }), twoClosure);
  expect('…b@1 for a, but only under an unrelated z (a would load b@2 from the top): a failure, never a pass', unreachable.problems.length === 1 && /b@1\.0\.0.*版本不对/.test(unreachable.problems[0]), unreachable);
  const deepLock = { lockfileVersion: 3, packages: { '': {}, 'node_modules/a': { version: '1.0.0' }, 'node_modules/a/node_modules/c': { version: '1.0.0' }, 'node_modules/a/node_modules/c/node_modules/b': { version: '3.0.0' } } };
  const deep = cp.checkDependencies(open({ 'node_modules/a/package.json': pj('1.0.0'), 'node_modules/c/package.json': pj('1.0.0'), 'node_modules/c/node_modules/b/package.json': pj('3.0.0') }), cp.productionClosure(deepLock));
  expect('a parent hoisted from a deeper level takes its nested package along: nothing on the lock\'s path, found elsewhere, passes with a note',
    deep.problems.length === 0 && deep.warnings.length === 1 && /b@3\.0\.0.*不在锁文件的路径上.*node_modules\/c\/node_modules\/b/.test(deep.warnings[0]), deep);
  // …but only a copy the parent can load: Node looks in the parent's node_modules, then in each one above it.
  const sharedLock = { lockfileVersion: 3, packages: { '': {}, 'node_modules/a': { version: '1.0.0' }, 'node_modules/a/node_modules/b': { version: '1.0.0' }, 'node_modules/c': { version: '1.0.0' }, 'node_modules/c/node_modules/b': { version: '1.0.0' } } };
  const dropped = cp.checkDependencies(open({ 'node_modules/a/package.json': pj('1.0.0'), 'node_modules/c/package.json': pj('1.0.0'), 'node_modules/c/node_modules/b/package.json': pj('1.0.0') }), cp.productionClosure(sharedLock));
  expect('a copy under an unrelated parent does not count: a\'s b was dropped, c\'s is still there, a would not find it', dropped.problems.length === 1 && /b@1\.0\.0：app\.asar 里没有/.test(dropped.problems[0]) && dropped.warnings.length === 0, dropped);
  const topLock = { lockfileVersion: 3, packages: { '': {}, 'node_modules/j': { version: '3.0.0' }, 'node_modules/p': { version: '1.0.0' } } };
  const topOnlyNested = cp.checkDependencies(open({ 'node_modules/p/package.json': pj('1.0.0'), 'node_modules/p/node_modules/j/package.json': pj('3.0.0') }), cp.productionClosure(topLock));
  expect('a top-level package found only nested somewhere fails (the app requires it from the top)', topOnlyNested.problems.length === 1 && /j@3\.0\.0：app\.asar 里没有/.test(topOnlyNested.problems[0]), topOnlyNested);
  // c's place on the lock's path is a link; a hoisted c with b under it is in the archive, so the off-path rule alone would pass b.
  const linkLock = { lockfileVersion: 3, packages: { '': {}, 'node_modules/a': { version: '1.0.0' }, 'node_modules/a/node_modules/c': { version: '1.0.0' }, 'node_modules/a/node_modules/c/node_modules/b': { version: '3.0.0' } } };
  const linkedOff = cp.checkDependencies(open({ 'node_modules/a/package.json': pj('1.0.0'), 'node_modules/c/package.json': pj('1.0.0'), 'node_modules/c/node_modules/b/package.json': pj('3.0.0') }, [], { 'node_modules/a/node_modules/c': '../../c' }), cp.productionClosure(linkLock));
  expect('a link on the lock\'s path is reported as a link, even when a copy the parent could load is elsewhere', linkedOff.problems.length === 1 && /b@3\.0\.0.*符号链接/.test(linkedOff.problems[0]) && linkedOff.warnings.length === 0, linkedOff);
  eq('allCopies lists every copy, nested and scoped', [...cp.allCopies(open({ 'node_modules/b/package.json': pj('1.0.0'), 'node_modules/c/node_modules/b/package.json': pj('2.0.0'), 'node_modules/@s/p/package.json': pj('3.0.0') })).entries()].map(([n, cs]) => [n, cs.map((c) => c.version)]).sort(), [['@s/p', ['3.0.0']], ['b', ['1.0.0', '2.0.0']]]);
  const missing = cp.checkDependencies(open(without(good, 'node_modules/dep-a/package.json')), closure);
  expect('a missing production package fails and is named with its version', missing.problems.length === 1 && /dep-a@2\.0\.0.*没有/.test(missing.problems[0]), missing);
  const wrongVersion = cp.checkDependencies(open({ ...good, 'node_modules/dep-a/package.json': pj('2.0.1') }), closure);
  expect('a different version than the lock fails and says which one was found', wrongVersion.problems.length === 1 && /dep-a@2\.0\.0.*版本不对.*2\.0\.1/.test(wrongVersion.problems[0]), wrongVersion);
  const noTypes = cp.checkDependencies(open(without(good, 'node_modules/@types/node/package.json')), closure);
  expect('a missing nested package fails even when it only holds types (no leniency)', noTypes.problems.length === 1 && /@types\/node@22\.0\.0/.test(noTypes.problems[0]), noTypes);
  eq('a types-only package at the wrong version fails too', cp.checkDependencies(open({ ...good, 'node_modules/@types/node/package.json': pj('18.0.0') }), closure).problems.length, 1);
  const linked = cp.checkDependencies(open(without(good, 'node_modules/dep-a/package.json'), [], { 'node_modules/dep-a': '../../elsewhere/dep-a' }), closure);
  expect('a package left as a symbolic link in the archive is reported as a link, not as missing',
    linked.problems.length === 1 && /dep-a@2\.0\.0.*符号链接.*elsewhere/.test(linked.problems[0]), linked);
  eq('an unpacked entry is read from app.asar.unpacked', cp.checkDependencies(open(good, ['node_modules/dep-a/package.json']), closure).problems, []);
  const gone = open(good, ['node_modules/dep-a/package.json']);
  fs.unlinkSync(path.join(`${gone.file}.unpacked`, 'node_modules', 'dep-a', 'package.json'));
  expect('an unpacked entry whose file is gone counts as missing', cp.checkDependencies(gone, closure).problems.some((p) => /dep-a/.test(p)));
  eq('a folder and an absent path read as null', [cp.readEntry(open(good), 'node_modules'), cp.readEntry(open(good), 'node_modules/nope/package.json')], [null, null]);

  /* ── a damaged archive ── */
  const tampered = open(good);
  const raw = fs.readFileSync(tampered.file);
  const at = raw.indexOf(Buffer.from(pj('2.0.0')));
  raw.write('2.0.9', at + pj('2.0.0').indexOf('2.0.0'));
  fs.writeFileSync(tampered.file, raw);
  let integrity = ''; try { cp.readEntry(tampered, 'node_modules/dep-a/package.json'); } catch (e) { integrity = e.message; }
  expect('a file whose bytes no longer match the header SHA-256 is refused', /SHA-256/.test(integrity), integrity);
  const garbage = path.join(dir, 'garbage.asar'); fs.writeFileSync(garbage, 'asar'.repeat(16));
  const cut = path.join(dir, 'cut.asar'); fs.writeFileSync(cut, fs.readFileSync(open(good).file).subarray(0, 20));
  for (const [label, file] of [['garbage', garbage], ['truncated', cut]]) {
    let err = ''; try { cp.openAsar(file); } catch (e) { err = e.message; }
    expect(`openAsar refuses a ${label} file`, /asar/.test(err), err);
  }

  /* ── strays, unpacked files, the app itself, the lock against package.json ── */
  const clean = cp.checkStrays(open(good), lock, closure);
  eq('no strays in a clean archive', [clean.problems, clean.warnings], [[], []]);
  const stray = cp.checkStrays(open({ ...good, 'node_modules/dev-tool/package.json': pj('9.0.0'), 'node_modules/mystery/package.json': pj('1.0.0') }), lock, closure);
  expect('a dev package in the archive fails, an unknown one only warns', stray.problems.length === 1 && /dev-tool/.test(stray.problems[0]) && stray.warnings.length === 1 && /mystery/.test(stray.warnings[0]), stray);
  const twin = { ...without(good, 'node_modules/@types/node/package.json'), 'node_modules/app-lib/node_modules/@types/node/package.json': pj('22.0.0'), 'node_modules/@types/node/package.json': pj('26.0.0') };
  const twinStrays = cp.checkStrays(open(twin), lock, closure);
  expect('a dev package that shares its name with a nested production one is still caught (by its version)',
    twinStrays.problems.length === 1 && /@types\/node@26\.0\.0.*开发依赖/.test(twinStrays.problems[0]) && cp.checkDependencies(open(twin), closure).problems.length === 0, twinStrays);
  eq('the production copy hoisted to the top under that shared name is not a stray', cp.checkStrays(open(good), lock, closure).problems, []);
  const spawnFile = 'electron/ai/tools/paths.cjs';
  eq('asarUnpack: an unpacked literal path passes and a glob is left alone', cp.checkUnpacked(open({ ...good, [spawnFile]: '//' }, [spawnFile]), [spawnFile, 'electron/ai/*.cjs']), []);
  expect('asarUnpack: a path still packed in the asar fails', cp.checkUnpacked(open({ ...good, [spawnFile]: '//' }), [spawnFile]).some((p) => /解包/.test(p)));
  expect('asarUnpack: a path missing from the archive fails', cp.checkUnpacked(open(good), [spawnFile]).length === 1);
  const unpackedGone = open({ ...good, [spawnFile]: '//' }, [spawnFile]);
  fs.unlinkSync(path.join(`${unpackedGone.file}.unpacked`, ...spawnFile.split('/')));
  expect('asarUnpack: a path marked unpacked whose file is missing from app.asar.unpacked fails',
    cp.checkUnpacked(unpackedGone, [spawnFile]).some((p) => /app\.asar\.unpacked 里没有/.test(p)));
  eq('the app check passes for the same name and version', cp.checkApp(open(good), pkg), []);
  expect('the app check catches a stale version', cp.checkApp(open({ ...good, 'package.json': JSON.stringify({ ...pkg, version: '0.9.0' }) }), pkg).some((p) => /0\.9\.0/.test(p)));
  expect('the app check catches another app', cp.checkApp(open({ ...good, 'package.json': JSON.stringify({ ...pkg, name: 'other-app' }) }), pkg).some((p) => /other-app@1\.0\.0/.test(p)));
  eq('the app check takes the version a test build was given', [
    cp.checkApp(open({ ...good, 'package.json': JSON.stringify({ ...pkg, version: '1.0.1-beta.3' }) }), pkg, '1.0.1-beta.3'),
    cp.checkApp(open(good), pkg, '1.0.1-beta.3').length,
  ], [[], 1]);
  expect('the app check catches a missing entry file', cp.checkApp(open(without(good, 'main.cjs')), pkg).some((p) => /main\.cjs/.test(p)));
  for (const rel of cp.APP_FILES) {
    expect(`the app check catches a missing ${rel}`, cp.checkApp(open(without(good, rel)), pkg).some((p) => p.includes(rel)));
  }
  eq('lock vs package.json: pinned and ranged dependencies agree', [cp.checkLock({ dependencies: { 'dep-a': '2.0.0' } }, lock), cp.checkLock({ dependencies: { 'dep-a': '^2.0.0' } }, lock)], [[], []]);
  expect('lock vs package.json: a pinned version that differs, a dev package and an unknown one all fail',
    cp.checkLock({ dependencies: { 'dep-a': '2.0.1' } }, lock).length === 1 && cp.checkLock({ dependencies: { 'dev-tool': '9.0.0' } }, lock).length === 1 && cp.checkLock({ dependencies: { nope: '1.0.0' } }, lock).length === 1);

  /* ── this repository's own lock, and what is installed ── */
  const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const rootLock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
  const real = cp.productionClosure(rootLock);
  const names = new Set(real.map((d) => d.name));
  expect('the real closure holds the runtime dependencies and nothing from the toolchain', ['jszip', 'pptxgenjs'].every((x) => names.has(x)) && ['electron', 'electron-builder', 'vite', 'typescript', 'react'].every((x) => !names.has(x)), [...names]);
  eq('package.json dependencies agree with package-lock.json', cp.checkLock(rootPkg, rootLock), []);
  const versionAt = (rel) => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, rel, 'package.json'), 'utf8')).version; } catch { return null; } };
  // npm's own layout is the lock's: the nearest copy on the lock's path is the one Node loads, and the one electron-builder copies.
  const notInstalled = real.filter((d) => {
    if (d.optional) return false;
    const first = cp.candidates(d.key).find((c) => versionAt(c) !== null);
    return first === undefined || versionAt(first) !== d.version;
  });
  eq('the installed node_modules hold every locked production package (what electron-builder will copy)', notInstalled.map((d) => d.key), []);

  /* ── the whole report on a fabricated build output (no exe: --no-run) ── */
  const unpackList = rootPkg.build.asarUnpack;
  const appFiles = { 'package.json': JSON.stringify(rootPkg), [rootPkg.main]: '' };
  for (const rel of cp.APP_FILES) appFiles[rel] = '';
  for (const rel of unpackList) appFiles[rel] = '//';
  for (const d of real) appFiles[`${d.key}/package.json`] = pj(d.version);
  const build = (name, files) => { const out = path.join(dir, name); makeAsar(path.join(out, 'win-unpacked', 'resources', 'app.asar'), files, unpackList); return out; };
  const run = (args) => { const lines = []; const code = cp.main(args, (l) => lines.push(l)); return { code, text: lines.join('\n') }; };
  const full = run(['--no-run', build('out-good', appFiles)]);
  expect('a complete fabricated build passes the whole check', full.code === 0 && !/FAIL/.test(full.text) && /打包检查通过/.test(full.text), full.text);
  const noJszip = run(['--no-run', build('out-nojszip', without(appFiles, 'node_modules/jszip/package.json'))]);
  expect('a build without jszip fails and names it', noJszip.code === 1 && /jszip@3\.10\.1/.test(noJszip.text) && /没有通过/.test(noJszip.text), noJszip.text);
  const staleOut = build('out-stale', { ...appFiles, 'package.json': JSON.stringify({ ...rootPkg, version: '0.0.1' }) });
  const stale = run(['--no-run', staleOut]);
  expect('a build of another version fails and points at --version=', stale.code === 1 && /0\.0\.1/.test(stale.text) && /--version=/.test(stale.text), stale.text);
  const betaOut = build('out-beta', { ...appFiles, 'package.json': JSON.stringify({ ...rootPkg, version: '9.9.9-beta.1' }) });
  eq('a test build passes with --version= naming its version, and fails without it', [run(['--no-run', '--version=9.9.9-beta.1', betaOut]).code, run(['--no-run', betaOut]).code], [0, 1]);
  const none = run(['--no-run', path.join(dir, 'no-such-output')]);
  expect('a missing output folder fails with the reason and still ends with the summary', none.code === 1 && /不存在/.test(none.text) && /没有通过/.test(none.text), none.text);
  const noExe = run([path.join(dir, 'out-good')]);
  const exeName = `${rootPkg.build.win.executableName}.exe`;
  expect('without --no-run, a build output with no program to run fails and names it', noExe.code === 1 && noExe.text.includes(exeName) && /不存在/.test(noExe.text), noExe.text);
  eq('usage errors: an unknown flag, two folders, an empty --version=', [run(['--bogus']).code, run(['a', 'b']).code, run(['--version=']).code], [2, 2, 2]);

  /* ── where a module resolved: inside the package or not ── */
  const A = 'C:\\pkg\\resources\\app.asar';
  eq('insideArchive (Windows): the archive, its unpacked folder, any case or slash', [
    cp.insideArchive('C:\\pkg\\resources\\app.asar\\node_modules\\jszip\\lib\\index.js', A, 'win32'),
    cp.insideArchive('c:/PKG/Resources/APP.ASAR/node_modules/pptxgenjs/dist/pptxgen.cjs.js', A, 'win32'),
    cp.insideArchive('C:\\pkg\\resources\\app.asar.unpacked\\electron\\ai\\tools\\paths.cjs', A, 'win32'),
    cp.insideArchive(A, A, 'win32'),
  ], [true, true, true, true]);
  eq('insideArchive (Windows): siblings with the same prefix and the repository are outside', [
    cp.insideArchive('C:\\pkg\\resources\\app.asar2\\node_modules\\jszip\\lib\\index.js', A, 'win32'),
    cp.insideArchive('C:\\pkg\\resources\\app.asar.unpacked2\\x.js', A, 'win32'),
    cp.insideArchive('C:\\pkg\\resources\\node_modules\\jszip\\lib\\index.js', A, 'win32'),
    cp.insideArchive('G:\\repo\\node_modules\\jszip\\lib\\index.js', A, 'win32'),
  ], [false, false, false, false]);
  eq('insideArchive (POSIX): case matters and a sibling is outside', [
    cp.insideArchive('/opt/app/resources/app.asar/node_modules/jszip/lib/index.js', '/opt/app/resources/app.asar', 'linux'),
    cp.insideArchive('/opt/app/resources/APP.asar/node_modules/x.js', '/opt/app/resources/app.asar', 'linux'),
    cp.insideArchive('/opt/app/resources/app.asar2/x.js', '/opt/app/resources/app.asar', 'linux'),
  ], [true, false, false]);

  /* ── the smoke run: its environment and how its result is read ── */
  eq('smoke environment: Node mode on; NODE_OPTIONS and every ELECTRON_* variable of the caller (any case) dropped',
    cp.smokeEnv({ PATH: 'p', NODE_OPTIONS: '--require x', ELECTRON_ENABLE_LOGGING: '1', electron_run_as_node: '0', Electron_No_Attach_Console: '1', NODE_PATH: 'q' }),
    { PATH: 'p', NODE_PATH: 'q', ELECTRON_RUN_AS_NODE: '1' });
  const line = (o) => `noise\nSMOKE-OK ${JSON.stringify(o)}\n`;
  const info = { electron: '44.5.1', slides: 3, bytes: 10, raw: 50 };
  eq('smoke: a good run', cp.interpretSmoke({ status: 0, stdout: line(info), stderr: '' }).ok, true);
  eq('smoke: exit 0 without the SMOKE-OK line (the app window started instead) fails', cp.interpretSmoke({ status: 0, stdout: 'hello', stderr: '' }).ok, false);
  const crashed = cp.interpretSmoke({ status: 1, stdout: '', stderr: 'Cannot find module jszip' });
  eq('smoke: a non-zero exit fails and shows stderr', [crashed.ok, /jszip/.test(crashed.detail)], [false, true]);
  eq('smoke: a run under plain Node (no electron version) fails', cp.interpretSmoke({ status: 0, stdout: line({ ...info, electron: '' }), stderr: '' }).ok, false);
  eq('smoke: an unreadable SMOKE-OK line fails', cp.interpretSmoke({ status: 0, stdout: 'SMOKE-OK {oops', stderr: '' }).ok, false);
  eq('smoke: a timeout fails', cp.interpretSmoke({ error: Object.assign(new Error('t'), { code: 'ETIMEDOUT' }), status: null }).ok, false);

  /* ── package-smoke.cjs itself, under plain node ── */
  const smoke = (args, env = {}) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'package-smoke.cjs'), ...args], {
    cwd: dir, encoding: 'utf8', timeout: 60_000, windowsHide: true, env: { ...process.env, ...env },
  });
  const okLine = (r) => (r.stdout || '').split(/\r?\n/).find((l) => l.startsWith('SMOKE-OK '));
  const ran = smoke([ROOT, '--no-asar']);
  expect('package-smoke builds a deck from the source tree and reads it back', ran.status === 0 && !!okLine(ran), ran.stderr);
  const got = okLine(ran) ? JSON.parse(okLine(ran).slice(9)) : { slides: 0, bytes: 1, raw: 0 };
  expect('package-smoke: 3 slides, compressed (size under 60% of the parts)', got.slides === 3 && got.bytes / got.raw < 0.6, got);
  const strict = smoke([ROOT]);
  expect('package-smoke: a folder is refused unless --no-asar (it must resolve inside app.asar)', strict.status !== 0 && /\.asar/.test(strict.stderr), strict.stderr);
  // A folder named app.asar stands in for the archive (plain node cannot read a real one): with the tool copied in and the
  // packages only reachable through NODE_PATH they resolve outside it and the strict check refuses; with packages of its own
  // (stubs that hand over the repository's copies) they resolve inside and it passes.
  const fake = path.join(dir, 'fake', 'app.asar');
  write(path.join(fake, 'electron', 'ai', 'tools', 'presentation.cjs'), fs.readFileSync(path.join(ROOT, 'electron', 'ai', 'tools', 'presentation.cjs')));
  const outside = smoke([fake], { NODE_PATH: path.join(ROOT, 'node_modules') });
  expect('package-smoke: packages that resolve outside app.asar are refused', outside.status !== 0 && /安装包外面/.test(outside.stderr), outside.stderr);
  for (const name of ['pptxgenjs', 'jszip']) {
    write(path.join(fake, 'node_modules', name, 'package.json'), JSON.stringify({ name, version: '0.0.0', main: 'index.js' }));
    write(path.join(fake, 'node_modules', name, 'index.js'), `module.exports = require(${JSON.stringify(path.join(ROOT, 'node_modules', name))});\n`);
  }
  const inside = smoke([fake]);
  expect('package-smoke: packages inside app.asar pass the strict check', inside.status === 0 && !!okLine(inside), inside.stderr);
  // The output folder reached through a junction: Node resolves to real paths, which must still count as inside.
  const linkDir = path.join(dir, 'fake-link');
  let junction = false;
  try { fs.symlinkSync(path.dirname(fake), linkDir, 'junction'); junction = true; } catch (e) { console.log(`  note no junction for the check (${e.code}): the real-path case is not run`); }
  if (junction) {
    const viaLink = smoke([path.join(linkDir, 'app.asar')]);
    expect('package-smoke: an archive reached through a junction still passes (resolved paths are real paths)', viaLink.status === 0 && !!okLine(viaLink), viaLink.stderr);
  }
  // runSmoke itself, with plain node standing in for the packaged program: the script runs with the archive as its argument and
  // its SMOKE-OK line comes back, then is refused because no Electron ran it.
  const stand = cp.runSmoke(process.execPath, fake);
  expect('runSmoke runs package-smoke on the archive and reads its answer (plain node: refused for having no Electron)', !stand.ok && /Electron/.test(stand.message), stand);

  /* ── the reader against the real @electron/asar ── */
  let lib = null;
  try { lib = req('@electron/asar'); lib = lib.default || lib; } catch { /* not installed: only the hand-written writer above */ }
  if (!lib) { console.log('  note @electron/asar is not installed: the reader was only checked against the hand-written writer'); return; }
  const src = path.join(dir, 'real-src');
  write(path.join(src, 'package.json'), pj('1.0.0'));
  write(path.join(src, 'node_modules', 'dep-a', 'package.json'), pj('2.0.0'));
  write(path.join(src, 'node_modules', '@scope', 'pkg', 'package.json'), pj('3.0.0'));
  write(path.join(src, 'electron', 'x.keep'), 'unpacked body');
  const dest = path.join(dir, 'real.asar');
  await lib.createPackageWithOptions(src, dest, { unpack: '*.keep' });
  const parsed = cp.openAsar(dest);
  eq('openAsar reads the same header as @electron/asar', parsed.header, lib.getRawHeader(dest).header);
  eq('a packed file is read from the right offset', cp.readEntry(parsed, 'node_modules/dep-a/package.json').toString(), pj('2.0.0'));
  eq('a scoped package is found', cp.readEntry(parsed, 'node_modules/@scope/pkg/package.json').toString(), pj('3.0.0'));
  eq('an unpacked file is read from app.asar.unpacked', cp.readEntry(parsed, 'electron/x.keep').toString(), 'unpacked body');
  eq('packageNames lists plain and scoped packages', cp.packageNames(parsed).sort(), ['@scope/pkg', 'dep-a']);
};
