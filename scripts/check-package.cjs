// Packaging check, run after electron-builder (npm run dist:win does it; by hand: npm run check:package -- <outputDir> [--version=X] [--no-run]).
// electron-builder logs "cannot find path for dependency" and still exits 0 when it cannot walk node_modules (for example a
// directory junction), which ships an app that dies at the first require('pptxgenjs'). So this reads app.asar's header itself
// (no @electron/asar needed), checks that every production package of package-lock.json is inside at the locked version, that the
// asarUnpack files really are unpacked, and then runs scripts/package-smoke.cjs with the packaged FireflyHarness.exe as Node
// (ELECTRON_RUN_AS_NODE=1): no window, the app's own code never starts, so the user's profile folder is not touched.
// It checks win-unpacked/, the folder the NSIS installer and the portable exe are both built from.
'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const SMOKE_TIMEOUT_MS = 90_000;
const SMOKE_OK = 'SMOKE-OK ';
/** Files the packaged app must hold besides package.json's main: vite's three pages (vite.config.ts) and the PPT tool. */
const APP_FILES = ['dist/index.html', 'dist/pet.html', 'dist/capture.html', 'electron/ai/tools/presentation.cjs'];

const noBom = (s) => (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s);
const readJson = (file) => JSON.parse(noBom(fs.readFileSync(file, 'utf8')));
const parseJson = (bytes) => JSON.parse(noBom(bytes.toString('utf8')));

/* ───────────────────────── asar ───────────────────────── */

function readFully(fd, length, position) {
  const buf = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const n = fs.readSync(fd, buf, done, length - done, position + done);
    if (!n) throw new Error('app.asar 比头里写的短（文件被截断？）');
    done += n;
  }
  return buf;
}

/** Parse an asar header. Layout (Chromium pickles): [4, headerSize] then [headerSize - 4, jsonLength, json padded to 4]; file data
 *  starts at 8 + headerSize and each packed file is at data start + Number(entry.offset). */
function openAsar(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const total = fs.fstatSync(fd).size;
    if (total < 16) throw new Error('不是有效的 asar 头（文件太短）');
    const lead = readFully(fd, 16, 0);
    const sizePayload = lead.readUInt32LE(0);
    const headerSize = lead.readUInt32LE(4);
    const payload = lead.readUInt32LE(8);
    const jsonLength = lead.readUInt32LE(12);
    if (sizePayload !== 4 || payload !== headerSize - 4 || headerSize !== 8 + ((jsonLength + 3) & ~3) || 8 + headerSize > total) {
      throw new Error('不是有效的 asar 头');
    }
    const header = JSON.parse(readFully(fd, jsonLength, 16).toString('utf8'));
    if (!header || typeof header.files !== 'object') throw new Error('asar 头里没有 files');
    return { file, header, dataStart: 8 + headerSize, total };
  } finally {
    fs.closeSync(fd);
  }
}

/** The header node of a path like 'node_modules/jszip/package.json', or null. */
function findEntry(asar, rel) {
  let node = asar.header;
  for (const part of rel.split('/')) {
    if (!node || !node.files || !Object.hasOwn(node.files, part)) return null;
    node = node.files[part];
  }
  return node;
}

/** A file's bytes: from the archive, or from app.asar.unpacked when the entry is unpacked. null for a missing path, a folder or a
 *  link. Throws when the content does not match the SHA-256 the header records. */
function readEntry(asar, rel) {
  const entry = findEntry(asar, rel);
  if (!entry || entry.files || entry.link) return null;
  let bytes;
  if (entry.unpacked) {
    const real = path.join(`${asar.file}.unpacked`, ...rel.split('/'));
    if (!fs.existsSync(real)) return null;
    bytes = fs.readFileSync(real);
  } else {
    const fd = fs.openSync(asar.file, 'r');
    try { bytes = readFully(fd, entry.size, asar.dataStart + Number(entry.offset)); } finally { fs.closeSync(fd); }
  }
  const want = entry.integrity;
  if (want && /^sha256$/i.test(want.algorithm) && crypto.createHash('sha256').update(bytes).digest('hex') !== want.hash) {
    throw new Error(`${rel} 的内容和 asar 头里记的 SHA-256 对不上`);
  }
  return bytes;
}

/** The first link on the way to `rel` (a symbolic link electron-builder did not expand), or null. */
function linkOn(asar, rel) {
  let node = asar.header;
  const parts = rel.split('/');
  for (let i = 0; i < parts.length; i++) {
    if (!node || !node.files || !Object.hasOwn(node.files, parts[i])) return null;
    node = node.files[parts[i]];
    if (node && node.link) return { at: parts.slice(0, i + 1).join('/'), to: node.link };
  }
  return null;
}

/** Top-level package names under the archive's node_modules (scoped ones as @scope/name). */
function packageNames(asar) {
  const names = [];
  const nm = findEntry(asar, 'node_modules');
  for (const [dir, node] of Object.entries((nm && nm.files) || {})) {
    if (dir.startsWith('.')) continue;
    if (dir.startsWith('@')) for (const sub of Object.keys((node && node.files) || {})) names.push(`${dir}/${sub}`);
    else names.push(dir);
  }
  return names;
}

/* ───────────────────────── the production closure ───────────────────────── */

/** Every package npm marks as needed at run time, nested copies included: not dev. A devOptional one is an optional dependency of a
 *  production package that a dev tool also needs (npm's lock flags): electron-builder ships it when it is installed, so it counts
 *  as an optional production package. */
function productionClosure(lock) {
  if (!lock || !lock.packages) throw new Error('package-lock.json 需要是 lockfileVersion 2 或 3（带 packages 字段）');
  const out = [];
  for (const [key, info] of Object.entries(lock.packages)) {
    if (!key.startsWith('node_modules/') || info.link || info.dev) continue;
    out.push({ key, name: key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length), version: info.version, optional: !!(info.optional || info.devOptional) });
  }
  return out;
}

/** Every copy of every package in the archive, nested node_modules included: name → [{ at, version }]. */
function allCopies(asar) {
  const out = new Map();
  const walk = (dir) => {
    const nm = findEntry(asar, dir);
    for (const [entry, node] of Object.entries((nm && nm.files) || {})) {
      if (entry.startsWith('.')) continue;
      const names = entry.startsWith('@') ? Object.keys((node && node.files) || {}).map((sub) => `${entry}/${sub}`) : [entry];
      for (const name of names) {
        const at = `${dir}/${name}`;
        const bytes = readEntry(asar, `${at}/package.json`);
        let version = null;
        if (bytes) { try { version = parseJson(bytes).version; } catch { /* unreadable: no version */ } }
        if (version) out.set(name, [...(out.get(name) || []), { at, version }]);
        if (findEntry(asar, `${at}/node_modules`)) walk(`${at}/node_modules`);
      }
    }
  };
  walk('node_modules');
  return out;
}

/** Where Node would find a lock entry from its parent, nearest first: electron-builder hoists nested copies (it runs yarn's
 *  hoister over the production graph), so 'node_modules/a/node_modules/b' may sit at 'node_modules/b' in the archive. */
function candidates(key) {
  const segs = key.split('node_modules/').filter(Boolean).map((s) => s.replace(/\/$/, ''));
  const name = segs.pop();
  const list = [];
  for (let i = segs.length; i >= 0; i--) list.push(['node_modules', ...segs.slice(0, i).flatMap((p) => [p, 'node_modules']), name].join('/'));
  return list;
}

/** package.json's dependencies must be in the lock as production packages, at the pinned version. */
function checkLock(pkg, lock) {
  const problems = [];
  for (const [name, range] of Object.entries(pkg.dependencies || {})) {
    const info = lock.packages && lock.packages[`node_modules/${name}`];
    if (!info) problems.push(`${name}：package-lock.json 里没有（先 npm install）`);
    else if (info.dev) problems.push(`${name}：在锁文件里是开发依赖`);
    else if (/^\d+\.\d+\.\d+$/.test(range) && info.version !== range) problems.push(`${name}：package.json 写 ${range}，锁文件是 ${info.version}`);
  }
  return problems;
}

/** Each closure package must be in the archive (or its .unpacked folder) at the locked version, at its own path or hoisted. Only
 *  an optional package may be missing (a native one for another platform). The nearest copy decides, as it does for Node: a
 *  right version further up does not make up for a wrong one nearer the package that requires it. The lock's paths are npm's
 *  layout, though, and electron-builder hoists on its own. When nothing at all is on the lock's path (a parent hoisted from a
 *  deeper level takes its nested packages along), the package still passes, with a note saying where, if Node would load the
 *  locked version from where its parent package sits in the archive (its own node_modules, then each one above it); a copy the
 *  parent cannot reach, any copy of a top-level package (the app requires those from the top), and a path that is a link never
 *  pass that way. A wrong version on the path stays a failure (a release check fails closed); when the lock has the package at
 *  several versions and the archive holds the locked one elsewhere, the message says so, as electron-builder may have placed the
 *  versions the other way round between levels and only the dependency graph can tell. */
function checkDependencies(asar, closure) {
  const problems = [];
  const warnings = [];
  const lockedVersions = new Map();
  for (const d of closure) lockedVersions.set(d.name, (lockedVersions.get(d.name) || new Set()).add(d.version));
  const byKey = new Map(closure.map((d) => [d.key, d]));
  let copies = null; // read once, when first needed
  const copiesOf = (name) => { copies = copies || allCopies(asar); return copies.get(name) || []; };
  /** The copy of `dep` Node would load for its parent package, wherever the archive put that parent, when it is the locked one. */
  const reachable = (dep) => {
    const cut = dep.key.lastIndexOf('/node_modules/');
    const parent = cut < 0 ? null : byKey.get(dep.key.slice(0, cut));
    if (!parent) return null;
    for (const p of copiesOf(parent.name).filter((c) => c.version === parent.version)) {
      for (let dir = p.at; ;) {
        const up = dir.lastIndexOf('/node_modules/');
        const at = `${dir}/node_modules/${dep.name}`;
        const hit = copiesOf(dep.name).find((c) => c.at === at) || (up < 0 ? copiesOf(dep.name).find((c) => c.at === `node_modules/${dep.name}`) : null);
        if (hit) { if (hit.version === dep.version) return hit; break; } // the nearest copy is the one Node loads
        if (up < 0) break;
        dir = dir.slice(0, up);
      }
    }
    return null;
  };
  for (const dep of closure) {
    let found = false;
    let wrong = null;
    let link = null;
    for (const candidate of candidates(dep.key)) {
      link = link || linkOn(asar, `${candidate}/package.json`);
      const bytes = readEntry(asar, `${candidate}/package.json`);
      if (!bytes) continue;
      let version;
      try { version = parseJson(bytes).version; } catch { version = '（package.json 读不出来）'; }
      if (version === dep.version) found = true;
      else wrong = `${candidate} 是 ${version}`;
      break;
    }
    if (found) continue;
    const label = `${dep.name}@${dep.version}`;
    const elsewhere = () => copiesOf(dep.name).find((c) => c.version === dep.version);
    if (!wrong && !link) {
      const there = reachable(dep);
      if (there) { warnings.push(`${label}：不在锁文件的路径上，在 ${there.at} 找到了这个版本（父包能加载到它）`); continue; }
    }
    if (wrong) {
      const there = lockedVersions.get(dep.name).size > 1 ? elsewhere() : null;
      const hint = there ? `；包里在 ${there.at} 有这个版本：锁文件里 ${dep.name} 有几个版本，electron-builder 可能换了它们的摆放，请对照依赖关系手动确认` : '';
      problems.push(`${label}：版本不对（${wrong}）${hint}`);
    }
    else if (link) problems.push(`${label}：${link.at} 在 app.asar 里是符号链接（指向 ${link.to}），打包时没有展开`);
    else (dep.optional ? warnings : problems).push(`${label}：app.asar 里没有`);
  }
  return { problems, warnings };
}

/** Packages at the top of the archive's node_modules that the closure does not account for: a dev package shipped is a failure,
 *  an unknown one a warning. A name the closure has (perhaps only nested, like pptxgenjs's own @types/node) is accounted for only
 *  at a version the closure locks for it: the project's dev @types/node of the same name is still a dev package. (A locked name
 *  at another version that is not a dev package is left to checkDependencies.) */
function checkStrays(asar, lock, closure) {
  const locked = new Map();
  for (const d of closure) locked.set(d.name, (locked.get(d.name) || new Set()).add(d.version));
  const problems = [];
  const warnings = [];
  for (const name of packageNames(asar)) {
    const bytes = readEntry(asar, `node_modules/${name}/package.json`);
    let version = null;
    try { version = bytes ? parseJson(bytes).version : null; } catch { /* unreadable: not a locked version */ }
    if (locked.has(name) && locked.get(name).has(version)) continue;
    const info = lock.packages && lock.packages[`node_modules/${name}`];
    if (info && info.dev) problems.push(`${name}${version ? `@${version}` : ''}：开发依赖被打进了 app.asar`);
    else if (!locked.has(name)) warnings.push(`${name}：不在生产依赖里，却在 app.asar 里`);
  }
  return { problems, warnings };
}

/** Literal build.asarUnpack paths must be unpacked entries whose file exists in app.asar.unpacked (globs are left to electron-builder). */
function checkUnpacked(asar, patterns) {
  const problems = [];
  for (const rel of patterns) {
    if (/[*?[\]{}]/.test(rel)) continue;
    const entry = findEntry(asar, rel);
    if (!entry || !entry.unpacked) problems.push(`${rel} 应该解包到 app.asar.unpacked（子进程要直接运行它），实际${entry ? '还在 asar 里' : '不在包里'}`);
    else if (!fs.existsSync(path.join(`${asar.file}.unpacked`, ...rel.split('/')))) problems.push(`${rel} 标成了已解包，但 app.asar.unpacked 里没有这个文件`);
  }
  return problems;
}

/** The archive holds this app: its name, the version expected (the source's, or the one a test build was given), the entry files. */
function checkApp(asar, pkg, version = pkg.version) {
  const bytes = readEntry(asar, 'package.json');
  if (!bytes) return ['app.asar 里没有 package.json'];
  const problems = [];
  const inner = parseJson(bytes);
  if (inner.name !== pkg.name || inner.version !== version) {
    problems.push(`app.asar 里是 ${inner.name}@${inner.version}，应该是 ${pkg.name}@${version}（输出目录里是旧的打包结果？测试包请用 --version= 写明它的版本）`);
  }
  for (const rel of [pkg.main, ...APP_FILES]) {
    if (!findEntry(asar, rel)) problems.push(`app.asar 里没有 ${rel}`);
  }
  return problems;
}

/* ───────────────────────── running the packaged exe ───────────────────────── */

/** Whether a module path resolved inside the package: under app.asar (Electron gives unpacked files their app.asar path) or under
 *  app.asar.unpacked. Case and separators do not matter on Windows; a sibling such as app.asar2 is outside. */
function insideArchive(resolved, asarFile, platform = process.platform) {
  const P = platform === 'win32' ? path.win32 : path.posix;
  const norm = (p) => { const r = P.resolve(p); return platform === 'win32' ? r.toLowerCase() : r; };
  const p = norm(resolved);
  return [norm(asarFile), norm(`${asarFile}.unpacked`)].some((root) => p === root || p.startsWith(root + P.sep));
}

/** The environment of the smoke run: Node mode only. NODE_OPTIONS and every ELECTRON_* variable of the caller are dropped. */
function smokeEnv(env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (!/^(NODE_OPTIONS|ELECTRON_.*)$/i.test(k)) out[k] = v;
  out.ELECTRON_RUN_AS_NODE = '1';
  return out;
}

const tail = (text) => String(text || '').trim().split(/\r?\n/).slice(-15).map((l) => `        ${l}`).join('\n');

/** What the smoke run's result means. Pure, so it can be tested without an exe. */
function interpretSmoke(r) {
  if (r.error) {
    return { ok: false, message: r.error.code === 'ETIMEDOUT'
      ? `冒烟脚本 ${SMOKE_TIMEOUT_MS / 1000} 秒没有跑完，已强制结束（若有窗口弹出，说明 RunAsNode 熔断被关了，ELECTRON_RUN_AS_NODE 不起作用）`
      : `没能运行打包出的程序：${r.error.message}` };
  }
  const line = String(r.stdout || '').split(/\r?\n/).reverse().find((l) => l.startsWith(SMOKE_OK));
  if (r.status !== 0 || !line) return { ok: false, message: `冒烟脚本失败（退出码 ${r.status}）`, detail: tail(r.stderr || r.stdout) };
  let info;
  try { info = JSON.parse(line.slice(SMOKE_OK.length)); } catch { return { ok: false, message: '冒烟脚本的输出读不出来', detail: tail(line) }; }
  if (!info.electron) return { ok: false, message: '冒烟脚本没有跑在打包出的 Electron 里（process.versions.electron 是空的）' };
  return { ok: true, message: `打包出的程序（Electron ${info.electron}）能从 app.asar 里生成 PPT：${info.slides} 页，${info.bytes} 字节（原文 ${info.raw} 字节），pptxgenjs 和 jszip 都在包里` };
}

function runSmoke(exe, asarFile) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'firefly-package-check-'));
  try {
    // --user-data-dir is ignored by the script; it only matters if the RunAsNode fuse were off and the app started anyway: then it
    // would not touch the real profile.
    const r = spawnSync(exe, [path.join(__dirname, 'package-smoke.cjs'), asarFile, `--user-data-dir=${path.join(work, 'user-data')}`], {
      cwd: work, env: smokeEnv(process.env), encoding: 'utf8', timeout: SMOKE_TIMEOUT_MS, windowsHide: true, maxBuffer: 1 << 20,
    });
    return interpretSmoke(r);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

/* ───────────────────────── entry ───────────────────────── */

/** Returns the exit code: 0 all good, 1 a check failed, 2 bad usage. `say` is where the report goes. */
function main(argv, say = console.log) {
  const flags = argv.filter((a) => a.startsWith('--'));
  const rest = argv.filter((a) => !a.startsWith('--'));
  const versionFlag = flags.find((f) => f.startsWith('--version='));
  if (flags.some((f) => f !== '--no-run' && f !== versionFlag) || rest.length > 1 || (versionFlag && !versionFlag.slice(10))) {
    say('用法：node scripts/check-package.cjs [输出目录] [--version=X] [--no-run]（输出目录默认取 package.json 的 build.directories.output，版本默认取 package.json）');
    return 2;
  }
  let good = true;
  const report = (pass, text) => { say(`${pass ? '  ok ' : '  FAIL'} ${text}`); if (!pass) good = false; };
  const list = (lines) => lines.forEach((l) => say(`        ${l}`));
  try {
    const pkg = readJson(path.join(ROOT, 'package.json'));
    const lock = readJson(path.join(ROOT, 'package-lock.json'));
    const out = rest[0] ? path.resolve(rest[0]) : path.resolve(ROOT, (pkg.build && pkg.build.directories && pkg.build.directories.output) || 'release');
    const appDir = path.join(out, 'win-unpacked');
    const asarFile = path.join(appDir, 'resources', 'app.asar');
    const exe = path.join(appDir, `${(pkg.build.win && pkg.build.win.executableName) || pkg.build.productName}.exe`);
    say(`检查打包结果：${out}`);

    const lockProblems = checkLock(pkg, lock);
    report(!lockProblems.length, 'package.json 的运行时依赖和 package-lock.json 一致');
    list(lockProblems);
    if (!fs.existsSync(asarFile)) {
      report(false, `${asarFile} 不存在（先运行 electron-builder；改过 -c.directories.output 时要把那个目录传给本脚本）`);
    } else {
      const asar = openAsar(asarFile);
      const appProblems = checkApp(asar, pkg, versionFlag ? versionFlag.slice(10) : pkg.version);
      report(!appProblems.length, 'app.asar 是这个版本的应用（名字、版本、入口文件）');
      list(appProblems);

      const closure = productionClosure(lock);
      const deps = checkDependencies(asar, closure);
      report(!deps.problems.length, `生产依赖都在 app.asar 里且版本和锁文件一致（${closure.length} 个条目）`);
      list(deps.problems);
      if (deps.problems.length) say('  提示：node_modules 是目录联接 / 符号链接，或没装全时，electron-builder 只在日志里写 "cannot find path for dependency" 然后照常成功退出。请在真实的 node_modules（npm ci）里重新打包。');
      const strays = checkStrays(asar, lock, closure);
      report(!strays.problems.length, 'app.asar 里没有开发依赖');
      list(strays.problems);
      for (const w of [...deps.warnings, ...strays.warnings]) say(`  note ${w}`);

      const unpackProblems = checkUnpacked(asar, pkg.build.asarUnpack || []);
      report(!unpackProblems.length, 'asarUnpack 里的文件都解包在 app.asar.unpacked');
      list(unpackProblems);

      if (argv.includes('--no-run')) say('  note --no-run：没有运行打包出的程序');
      else if (!fs.existsSync(exe)) report(false, `${exe} 不存在`);
      else {
        const smoke = runSmoke(exe, asarFile);
        report(smoke.ok, smoke.message);
        if (smoke.detail) say(smoke.detail);
      }
    }
  } catch (e) {
    report(false, `检查本身出错：${e && e.message}`);
  }
  say(good ? '打包检查通过。' : '打包检查没有通过，不要发这个包。');
  return good ? 0 : 1;
}

module.exports = {
  APP_FILES, openAsar, findEntry, allCopies, readEntry, linkOn, packageNames, productionClosure, candidates, checkLock, checkDependencies, checkStrays, checkUnpacked,
  checkApp, insideArchive, smokeEnv, interpretSmoke, runSmoke, main,
};
if (require.main === module) process.exit(main(process.argv.slice(2)));
