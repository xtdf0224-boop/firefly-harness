// Smoke test of a packaged app, run by scripts/check-package.cjs with the packaged FireflyHarness.exe as Node
// (ELECTRON_RUN_AS_NODE=1): loads electron/ai/tools/presentation.cjs from app.asar, builds a deck and reads it back, and checks
// that pptxgenjs and jszip resolved inside the package. Writes no file and never starts Electron's app.
// `npm run verify` runs it with plain node against the source tree (--no-asar).
//   <runner> scripts/package-smoke.cjs <app.asar | app folder> [--no-asar]    (other --flags, e.g. --user-data-dir, are ignored)
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { insideArchive } = require('./check-package.cjs');

async function main() {
  const args = process.argv.slice(2);
  const target = args.find((a) => !a.startsWith('--'));
  if (!target) throw new Error('用法：package-smoke.cjs <app.asar 或应用文件夹> [--no-asar]');
  const root = path.resolve(target);
  const strict = !args.includes('--no-asar');
  if (strict && !/\.asar$/i.test(root)) throw new Error(`${root} 不是 .asar 文件：要核对 asar 里的依赖就传 app.asar，传源码目录要加 --no-asar`);

  const file = path.join(root, 'electron', 'ai', 'tools', 'presentation.cjs');
  const presentation = require(file);
  const from = createRequire(file);
  const resolved = { pptxgenjs: from.resolve('pptxgenjs'), jszip: from.resolve('jszip') };
  if (strict) {
    // Node answers with real paths: when the output folder (or one above it) is a junction or a symbolic link, the archive's
    // own real path is what they start with.
    const roots = [root];
    try { const real = fs.realpathSync(root); if (real !== root) roots.push(real); } catch { /* keep the path as given */ }
    for (const [name, where] of Object.entries(resolved)) {
      if (!roots.some((r) => insideArchive(where, r))) throw new Error(`${name} 解析到了安装包外面：${where}`);
    }
  }

  const slides = [
    { title: '萤火 · 打包冒烟', bullets: [] },
    { title: 'Packaged build', bullets: ['Everything the tool needs is inside app.asar.', '中文和 English 混排 · 字号与文件结构'] },
    { title: '依赖', bullets: ['pptxgenjs', 'jszip', '·'] },
  ];
  const bad = presentation.check('smoke.pptx', slides);
  if (bad) throw new Error(`presentation.check 拒绝了冒烟用的页面：${bad}`);
  const bytes = Buffer.from(await presentation.render(slides));

  const JSZip = from('jszip'); // the packaged copy, not one from this script's own folder
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
  const count = zip.file(/^ppt\/slides\/slide\d+\.xml$/).length;
  if (count !== slides.length) throw new Error(`生成了 ${count} 页，应该是 ${slides.length} 页`);
  const first = await zip.file('ppt/slides/slide1.xml').async('string');
  if (!first.includes('萤火 · 打包冒烟')) throw new Error('第 1 页里读不到标题（文字编码出了问题？）');
  let raw = 0;
  for (const entry of Object.values(zip.files)) if (!entry.dir) raw += (await entry.async('uint8array')).length;
  const ratio = bytes.length / raw;
  if (!(ratio < 0.6)) throw new Error(`.pptx 没有压缩：${bytes.length} 字节 / 原文 ${raw} 字节 = ${ratio.toFixed(2)}`);

  console.log(`SMOKE-OK ${JSON.stringify({ electron: process.versions.electron || '', node: process.version, slides: count, bytes: bytes.length, raw, resolved })}`);
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : String(e));
  process.exitCode = 1;
});
