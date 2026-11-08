// Script references on API command approvals. This is a literal-token scan, not a PowerShell parser:
// it never evaluates variables or follows imports. The execution snapshot is made here, never by the model.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { TextDecoder } = require('node:util');
const P = require('./paths.cjs');
const shell = require('./shell.cjs');

// Mirrored by src/lib/scripts.ts; the API-tools check keeps the two lists equal.
const SCRIPT_EXTENSIONS = ['.ps1', '.psm1', '.bat', '.cmd', '.py', '.pyw', '.js', '.mjs', '.cjs', '.ts', '.vbs', '.wsf', '.sh'];
const SYSTEM_CODE_PAGE = new Set(['.ps1', '.psm1', '.bat', '.cmd', '.vbs', '.wsf']);
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_SCRIPTS = 3;
const MAX_CANDIDATES = 64;
const ESCAPED_NOTE = '脚本里有方向控制符等不可见字符，卡片上写成了 \\u{…}。';
// Display-only additions; command validation keeps its existing character set.
const CARD_CONTROLS = new RegExp(`${shell.BAD_IN_COMMAND.source}|[\\r\\u00ad\\u034f\\u115f\\u1160\\u17b4\\u17b5\\u180b-\\u180f\\u200c-\\u200d\\u2061-\\u206f\\u2800\\u3164\\uffa0\\ufff0-\\ufff8\\u{1bca0}-\\u{1bca3}\\u{1d173}-\\u{1d17a}\\u{e0000}-\\u{e007f}]`, 'gu');
const isScript = (file) => SCRIPT_EXTENSIONS.includes(path.extname(file).toLowerCase());
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
let gbkDecoder;
try { gbkDecoder = new TextDecoder('gbk', { fatal: true }); } catch { /* Some runtimes omit legacy codecs. */ }

const candidatePath = (word) => word.trim().replace(/^-[A-Za-z]+:/, '').replace(/^\{+/, '').replace(/[}>)]+$/, '').replace(/^&\s*/, '').replace(/^\.[\\/]/, '');

/** Small literal tokenizer: preserve quoted paths, then inspect quoted command wrappers at most twice. */
function* words(command, depth = 0, fallbackOf = []) {
  let text = '';
  let quote = '';
  let quoted = false;
  function* flush() {
    if (text) {
      yield { text, fallbackOf };
      if (quoted && depth < 2 && /[\s"'&]/.test(text)) {
        const head = text.trim().replace(/^-[A-Za-z]+:/, '').replace(/^&\s*/, '');
        const whole = candidatePath(text);
        // Shape only records a dependency. collect decides from the filesystem whether the
        // whole token is a file/link or whether its fragments should be considered instead.
        // Wildcards never become candidates, so fragments must not depend on them.
        const parents = /^(?:[A-Za-z]:[\\/]|[\\/](?![\\/]))/.test(head) && isScript(head) && !/[*?]/.test(whole)
          ? [...fallbackOf, P.fold(whole)] : fallbackOf;
        yield* words(text, depth + 1, parents);
      }
    }
    text = ''; quoted = false;
  }
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === '`' && quote !== "'" && i + 1 < command.length) {
      const next = command[++i];
      if (next === '\r' || next === '\n') { if (next === '\r' && command[i + 1] === '\n') i++; continue; }
      text += ({ '0': '\0', a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' })[next] ?? next;
    } else if (quote) {
      if (c === quote) {
        if (quote === "'" && command[i + 1] === "'") { text += "'"; i++; } else quote = '';
      } else text += c;
    } else if (c === '"' || c === "'") { quote = c; quoted = true; }
    else if (/[\s;|&(),<>]/.test(c)) yield* flush();
    else text += c;
  }
  yield* flush();
}

function candidates(command) {
  const seen = new Map();
  const paths = [];
  let limited = false;
  const directoryChanges = [];
  for (const { text: word, fallbackOf } of words(command)) {
    if (/^(?:cd|Set-Location|sl|Push-Location|pushd)$/i.test(word) || /^-WorkingDirectory(?:$|:)/i.test(word)) directoryChanges.push(fallbackOf);
    const p = candidatePath(word);
    if (!isScript(p) || /[*?]/.test(p)) continue;
    const key = P.fold(p);
    if (!seen.has(key)) {
      if (seen.size === MAX_CANDIDATES) { limited = true; continue; }
      seen.set(key, new Set());
    }
    // The same path may also occur explicitly, or under another wrapper. Preserve distinct
    // contexts in order, while counting and resolving each unique path only once.
    const context = JSON.stringify(fallbackOf);
    if (seen.get(key).has(context)) continue;
    seen.get(key).add(context);
    paths.push({ path: p, key, fallbackOf });
  }
  return { paths, limited, directoryChanges };
}

const eligible = (r) => !r.error && r.exists && r.isFile && !r.linked && !r.hardLinks && !r.network;
const guarded = (r) => r.zone || r.sensitive || r.gitInternal;
const sameStat = (a, b) => a.size === b.size && a.mtimeMs === b.mtimeMs;
const active = (signal) => { if (signal && signal.aborted) throw new Error('检查脚本时已停止。'); };

/** Reject string-only hazards before any I/O, and never resolve a link during the shell scan.
 *  The trusted work root itself may be a junction; only its descendants are checked here. */
async function resolvePlain(candidate, ctx) {
  if (P.checkRaw(candidate)) return null;
  const literal = path.resolve(ctx.cwd, candidate);
  const roots = [ctx.cwd, ctx.realCwd].filter((root) => root && P.within(root, literal)).sort((a, b) => b.length - a.length);
  const root = roots[0] || path.parse(literal).root;
  let current = root;
  for (const part of path.relative(root, literal).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let st;
    try { st = await fs.promises.lstat(current); } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
      throw e;
    }
    if (st.isSymbolicLink()) return { literal, linked: true };
  }
  const r = await P.resolveAsync(candidate, ctx);
  if (r.error) throw new Error(r.error);
  return r;
}

function decode(bytes, extension) {
  // Keep the decoded BOM here; cardText removes exactly one from whole-file previews.
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return { text: bytes.toString('utf16le') };
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    const swapped = Buffer.from(bytes);
    for (let i = 0; i + 1 < swapped.length; i += 2) { const b = swapped[i]; swapped[i] = swapped[i + 1]; swapped[i + 1] = b; }
    return { text: swapped.toString('utf16le') };
  }
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return { text: bytes.toString('utf8') };
  if (bytes.subarray(0, 8192).includes(0)) return { text: null };
  try { return { text: utf8Decoder.decode(bytes) }; } catch { /* Legacy codecs apply only to system-code-page scripts. */ }
  if (!SYSTEM_CODE_PAGE.has(extension)) return { text: bytes.toString('utf8'), encoding: 'utf8' };
  if (gbkDecoder) {
    try { return { text: gbkDecoder.decode(bytes), encoding: 'gbk' }; } catch { /* Preserve a best-effort preview below. */ }
  }
  return { text: bytes.toString('utf8'), encoding: 'unknown' };
}

/** Display only: bound both the source preview and the expanded, folded display text. */
function cardText(text, cutText, { stripBom = true } = {}) {
  const raw = stripBom ? text.replace(/^\ufeff/, '') : text;
  const cut = cutText(raw.replace(/\r\n|\r/g, '\n'));
  let firstEscapeEnd = -1;
  const visible = cut.text.replace(CARD_CONTROLS, (c, offset) => {
    const escape = `\\u{${c.codePointAt(0).toString(16).padStart(4, '0')}}`;
    if (firstEscapeEnd < 0) firstEscapeEnd = offset + escape.length;
    return escape;
  });
  const final = cutText(shell.foldBlankLines(visible));
  const shown = final.cut ? final.text.replace(/\\(?:u(?:\{[0-9a-f]*)?)?$/, '') : final.text;
  // Folding preserves order. A complete first generated escape in the visible prefix is
  // enough; pre-existing literal "\\u{...}" text must not create an escape warning.
  const escaped = firstEscapeEnd >= 0 && shell.foldBlankLines(visible.slice(0, firstEscapeEnd)).length <= shown.length;
  return { text: shown, cut: cut.cut || final.cut, escaped };
}

/** A bounded read through one handle: growing the file during approval cannot cause an unbounded read. */
async function sample(r) {
  const handle = await fs.promises.open(r.real, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink > 1) throw new Error('脚本不再是普通文件，请重新请求运行。');
    const snapshot = { path: r.literal, size: stat.size, mtimeMs: stat.mtimeMs };
    if (stat.size > MAX_BYTES) return { snapshot, text: '', lines: null };
    const bytes = Buffer.alloc(stat.size);
    let at = 0;
    while (at < bytes.length) {
      const read = await handle.read(bytes, at, bytes.length - at, at);
      if (!read.bytesRead) break;
      at += read.bytesRead;
    }
    if (at !== bytes.length || !sameStat(stat, await handle.stat())) throw new Error('读取时脚本变了，请重新请求运行。');
    snapshot.sha256 = createHash('sha256').update(bytes).digest('hex');
    const { text, encoding } = decode(bytes, path.extname(r.real).toLowerCase());
    const counted = text?.replace(/^\ufeff/, '');
    const lines = text === null ? null : counted ? counted.split(/\r\n|\r|\n/).length - (/[\r\n]$/.test(counted) ? 1 : 0) : 0;
    return { snapshot, text: text ?? '', lines, binary: text === null, encoding };
  } finally { await handle.close(); }
}

async function collect(command, ctx, cutText, signal) {
  const input = [];
  const display = [];
  if (ctx.shellOnlyGit) return { input, display, reason: '' };
  const outside = [];
  const skipped = new Map();
  const linked = new Map();
  const unreadable = [];
  const encodingNotes = [];
  const seen = new Set();
  const resolved = new Map();
  const fallbackReady = (parents) => parents.every((key) => resolved.get(key) === 'missing');
  let realCwd = ctx.realCwd;
  let omitted = 0;
  let escaped = false;
  const scan = candidates(command);
  for (const { path: candidate, key: candidateKey, fallbackOf } of scan.paths) {
    active(signal);
    if (!fallbackReady(fallbackOf) || resolved.has(candidateKey)) continue;
    resolved.set(candidateKey, 'blocked'); // An unreadable whole path does not justify guessing at fragments.
    try {
      const r = await resolvePlain(candidate, ctx);
      if (!r || (!r.linked && (!r.exists || !r.isFile))) { resolved.set(candidateKey, 'missing'); continue; }
      resolved.set(candidateKey, 'exists');
      const key = P.keyOf(r.real || r.literal);
      if (seen.has(key)) continue;
      seen.add(key);
      if (r.linked) { linked.set(key, P.relative(r.literal, ctx)); continue; }
      if (r.hardLinks || guarded(r)) { skipped.set(key, P.relative(r.literal, ctx)); continue; }
      if (!eligible(r)) continue;
      if (!r.inside) { outside.push(P.visible(r.literal)); continue; } // metadata only, never read outside
      if (input.length === MAX_SCRIPTS) { omitted++; continue; }
      const s = await sample(r);
      const again = await resolvePlain(candidate, ctx);
      if (!again || !eligible(again) || guarded(again) || P.changedSince(P.snapshot(r), again)) throw new Error('读取时脚本路径变了，请重新请求运行。');
      const shown = cardText(s.text, cutText);
      if (!realCwd) realCwd = await fs.promises.realpath(ctx.cwd);
      active(signal);
      escaped ||= shown.escaped;
      input.push(s.snapshot);
      const label = P.visible(path.relative(realCwd, r.real).split(path.sep).join('/'));
      if (s.encoding) encodingNotes.push(s.encoding === 'gbk'
        ? `${label} 不是 UTF-8 编码，卡片按 GBK 显示；运行时按系统代码页读取。`
        : s.encoding === 'utf8' ? `${label} 不是 UTF-8 编码，卡片上的文字可能显示不准；运行时按 UTF-8 读取。`
        : `${label} 不是 UTF-8 编码，卡片上的文字可能显示不准。`);
      display.push({ path: label, lines: s.lines,
        bytes: s.snapshot.size, text: shown.text, cut: s.binary ? false : s.lines === null || shown.cut, ...(s.binary ? { binary: true } : {}) });
    } catch (e) {
      active(signal);
      const why = P.visible(e.code ? P.ioMessage(e) : String(e.message || e)).slice(0, 200);
      unreadable.push(`${P.relative(candidate, ctx)} 现在读不了（${why}），卡片没有附上它的内容。`);
    }
  }
  active(signal);
  const notes = [];
  const attached = display.filter((s) => s.lines !== null);
  if (attached.length) {
    const names = attached.map((s) => `${s.path}（${s.lines} 行）`).join('、');
    notes.push(`命令里提到了工作文件夹里的脚本：${names}。内容附在卡片上；批准后这些脚本如被改动，这次就不会运行。`);
  }
  if (omitted) notes.push(`另有 ${omitted} 个没有附上。`);
  for (const s of display) {
    if (s.binary) notes.push(`${s.path} 不是文本文件，卡片不显示内容。`);
    else if (s.lines === null) notes.push(`${s.path} 超过 2 MB，卡片不显示内容，只核对大小和修改时间。`);
  }
  if (escaped) notes.push(ESCAPED_NOTE);
  if (linked.size) notes.push(`命令里还提到 ${linked.size} 个经过链接的脚本路径（不跟随链接，没有检查）：${[...linked.values()].slice(0, 3).join('、')}${linked.size > 3 ? '等' : ''}，请自行确认。`);
  if (skipped.size) notes.push(`命令里还提到 ${skipped.size} 个存在但没有附上的脚本（受保护位置、敏感文件名或有多个硬链接）：${[...skipped.values()].slice(0, 3).join('、')}${skipped.size > 3 ? '等' : ''}，请自行确认。`);
  notes.push(...encodingNotes);
  notes.push(...unreadable);
  if (outside.length) notes.push(`命令里还提到工作文件夹以外的脚本：${outside.join('、')}，卡片不显示它的内容。`);
  if (scan.directoryChanges.some(fallbackReady) && (input.length || skipped.size || linked.size || outside.length || unreadable.length || omitted)) notes.push('命令里改了工作目录，附上的脚本可能不是实际运行的那个。');
  if (scan.limited) notes.push('命令里提到的路径太多，只检查了前 64 个。');
  return { input, display, reason: notes.join('') };
}

/** Check again immediately before shell.run; any missing, replaced or unreadable script fails closed. */
async function changed(scripts, ctx) {
  for (const expected of scripts || []) {
    try {
      const r = await resolvePlain(expected.path, ctx);
      if (!r || !eligible(r) || !r.inside || guarded(r)) throw new Error('changed');
      const { snapshot } = await sample(r);
      if (!sameStat(expected, snapshot) || expected.sha256 !== snapshot.sha256) throw new Error('changed');
      const again = await resolvePlain(expected.path, ctx);
      if (!again || !eligible(again) || guarded(again) || P.changedSince(P.snapshot(r), again)) throw new Error('changed');
    } catch {
      return `脚本 ${P.relative(expected.path, ctx)} 在批准之后被改动过（或被删除），这次没有运行。请重新读一遍脚本，再请求运行。`;
    }
  }
  return '';
}

module.exports = { collect, changed, cardText, isScript, SCRIPT_EXTENSIONS, ESCAPED_NOTE };
