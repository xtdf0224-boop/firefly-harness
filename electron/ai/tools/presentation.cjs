// A local, editable PowerPoint. The file tool owns path checks, approval and publication.
'use strict';

/**
 * What one call may carry. The whole deck travels as the arguments of a single tool call, so it has to fit in one model reply:
 * API tool turns get 16 000 output tokens at least (live.ts), shared with any reasoning. 6 000 characters of slide text stays well
 * inside that with the JSON around it. The limits count per file: a longer deck is made as several files, each with all of them.
 */
const LIMITS = { slides: 30, title: 40, bullets: 6, bullet: 80, total: 6000 };

/** What the model is told when its create_presentation call was cut by the output limit (agent.cjs uses it instead of the
 *  generic hint, which suggests write_file: a .pptx written as text would not open). */
const TRUNCATED = `create_presentation 的参数被输出长度上限截断了，没有生成文件。内容多就拆成几个 .pptx 文件分别生成，例如 汇报-1.pptx、汇报-2.pptx（一个文件的标题和要点合计最多 ${LIMITS.total} 字，每个文件各自计算），或精简每页的文字。不要用 write_file 写 .pptx。`;

const definition = {
  name: 'create_presentation', toolId: 'write_file',
  description: `在工作文件夹新建可编辑的 PowerPoint (.pptx)，由萤火本地生成，并核对页数与文件结构。已有同名文件时请选择新文件名。slides 按顺序填写实际内容。这个文件的全部文字随这一次调用发出：标题和要点合计最多 ${LIMITS.total} 字（每个文件各自计算，不是整份演示的总字数）。内容更多时请拆成几个 .pptx 文件分别生成，每个文件都可以写到 ${LIMITS.total} 字；或精简这个文件的要点。`,
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '目标 .pptx 路径，例如 项目汇报.pptx。' },
      slides: {
        type: 'array', description: `按演示顺序填写 1 到 ${LIMITS.slides} 页。`,
        items: {
          type: 'object',
          properties: {
            title: { type: 'string', description: `页标题，单行，最多 ${LIMITS.title} 字。` },
            bullets: { type: 'array', items: { type: 'string' }, description: `本页 0 到 ${LIMITS.bullets} 条要点，每条单行、最多 ${LIMITS.bullet} 字（不能含换行，子要点另列一条）。封面可留空。` },
          },
          required: ['title', 'bullets'],
        },
      },
    },
    required: ['path', 'slides'],
  },
};

function check(path, slides) {
  if (typeof path !== 'string' || !/\.pptx$/i.test(path)) return '请提供以 .pptx 结尾的文件路径。';
  if (!Array.isArray(slides) || !slides.length || slides.length > LIMITS.slides) return `一个 .pptx 文件需要 1 到 ${LIMITS.slides} 页；内容更多时请拆成几个 .pptx 文件，每个文件最多 ${LIMITS.slides} 页。`;
  const validText = (s, max) => typeof s === 'string' && s.length <= 2 * max && s.trim() &&
    [...s].length <= max && !/[\u0000-\u001f\u007f\ufffe\uffff]/.test(s) && s.isWellFormed();
  let total = 0;
  for (const [i, slide] of slides.entries()) {
    if (!slide || !validText(slide.title, LIMITS.title)) return `第 ${i + 1} 页需要 1 到 ${LIMITS.title} 字的单行标题（不能含换行或制表符）。`;
    if (!Array.isArray(slide.bullets) || slide.bullets.length > LIMITS.bullets || !slide.bullets.every(t => validText(t, LIMITS.bullet))) {
      return `第 ${i + 1} 页可填 0 到 ${LIMITS.bullets} 条要点，每条 1 到 ${LIMITS.bullet} 字的单行文字（不能含换行或制表符，子要点另列一条）。`;
    }
    total += [...slide.title].length + slide.bullets.reduce((n, t) => n + [...t].length, 0);
  }
  if (total > LIMITS.total) return `这个文件的标题和要点共 ${total} 字，一个文件最多 ${LIMITS.total} 字（每个文件各自计算）：请拆成几个 .pptx 文件分别生成，或精简这个文件的要点。`;
  return '';
}

/* Geometry of LAYOUT_WIDE (13.333 × 7.5 in), in inches. PowerPoint does not apply "shrink text on overflow" when a file is opened
   (only after an edit), so the font sizes are chosen here from an estimate of how many lines each text takes. */
const TITLE_BOX = { x: 0.8, y: 0.45, w: 11.7, h: 1.12 };
const COVER_BOX = { x: 0.8, y: 2.25, w: 11.7, h: 2.6 };
const BODY_BOX = { x: 0.9, y: 1.75, w: 11.55, h: 5.25 };
const INDENT = 22; // bullet indent, pt
const BODY_WIDTH = BODY_BOX.w * 72 - INDENT; // 809.6 pt
const BODY_LIMIT = BODY_BOX.h * 72; // 378 pt
// PowerPoint 16 sets a line of Microsoft YaHei at 1.2 × the size; 1.3 keeps a margin of about 8 % (the estimate must never be low).
const LINE = 1.3;
const GAP = 0.4; // space after a bullet, per point of font size
const FIT = 1.02; // margin on the estimated width of a line
const BOLD = 1.1; // titles are bold: YaHei Bold is 5–8 % wider than Regular on Latin text (msyhbd.ttc against msyh.ttc)
const START = { cover: 40, title: 32, body: 24 }; // the sizes a slide keeps when its text fits
const MIN = { title: 18, body: 12 };
const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]|[\u{20000}-\u{3fffd}]/u;

/* Advance widths of Microsoft YaHei Regular for U+0020..U+007E, in thousandths of an em (C:\Windows\Fonts\msyh.ttc, hmtx / 2048).
   With FIT and LINE the estimate came out at 1.06 to 1.4 times the height PowerPoint 16 measured on 48 slides, never below it
   (5 of them are kept as regression cases in scripts/apitools-check-tools.ts, measuredCases). */
const ASCII_W = [296, 312, 436, 638, 586, 890, 870, 256, 334, 334, 455, 742, 241, 433, 241, 427, 586, 586, 586, 586, 586, 586, 586, 586, 586, 586, 241, 241, 742, 742, 742, 483,
  1031, 704, 627, 669, 762, 550, 531, 744, 773, 294, 396, 635, 513, 977, 813, 815, 612, 815, 653, 577, 573, 747, 676, 1018, 645, 604, 620, 334, 416, 334, 742, 448,
  295, 553, 639, 501, 640, 567, 347, 640, 616, 266, 267, 544, 266, 937, 616, 636, 639, 640, 382, 463, 373, 616, 525, 790, 507, 529, 492, 334, 269, 334, 742];

const EMOJI = /\p{Extended_Pictographic}/u;
const ZERO_WIDTH = /[\u200b-\u200d\u2060\ufe00-\ufe0f\ufeff]/;

/* Letters whose caron YaHei draws as an apostrophe on the right: wider than their ASCII letter. [regular, bold] in ems (msyh.ttc,
   msyhbd.ttc). */
const CARON = { 0x10f: [0.716, 0.785], 0x13e: [0.342, 0.417], 0x165: [0.434, 0.493] };

/** Width of one character in ems: ASCII from the table, CJK and other wide characters 1, zero-width joiners and variation
 *  selectors 0, emoji 1.4 (PowerPoint falls back to Segoe UI Emoji: 1.373), the middle dot 0.241 (bold 0.44: YaHei Bold draws it
 *  wider, 0.439), × and ÷ 0.75 (YaHei 0.742), ď ľ ť their measured widths, other Latin with diacritics (U+00C0–024F) as wide as
 *  its ASCII letter (YaHei: Ö = O 0.815, À = A 0.704), the ones with no ASCII letter (Æ Œ Ø Ł, æ œ ß) 1.01 (Œ 1.006 and œ 1.001
 *  are the widest), an em dash 1.08, anything else 1. `bold` widens all but CJK and emoji by 10 % (Cyrillic and signs such as
 *  № ‰ run wider still in bold; FIT and LINE cover the rest). Too wide is the safe error: too narrow lets text run out of its box. */
function charEms(c, bold) {
  const o = c.codePointAt(0);
  const k = bold ? BOLD : 1;
  if (o >= 0x20 && o <= 0x7e) return (ASCII_W[o - 0x20] / 1000) * k;
  if (WIDE.test(c)) return 1;
  if (ZERO_WIDTH.test(c)) return 0;
  if (EMOJI.test(c)) return 1.4;
  if (o === 0xb7) return bold ? 0.44 : 0.241;
  if (o === 0xd7 || o === 0xf7) return 0.75 * k;
  if (CARON[o]) return CARON[o][bold ? 1 : 0];
  if (o >= 0xc0 && o <= 0x24f) {
    const base = c.normalize('NFD').charCodeAt(0);
    if (base >= 0x20 && base <= 0x7e) return (ASCII_W[base - 0x20] / 1000) * k;
    return 1.01 * k;
  }
  if (o === 0x2014) return 1.08 * k;
  return k;
}

/** Break units: { space } for a space, { w } for a word. A run of characters that are neither spaces nor wide is one word that
 *  cannot be split; every wide character is a unit of its own (a line may break after any of them). */
function units(text, bold) {
  const out = [];
  let word = 0;
  let inWord = false;
  const flush = () => { if (inWord) { out.push({ w: word }); word = 0; inWord = false; } };
  for (const c of text) {
    if (c === ' ') { flush(); out.push({ space: charEms(c, bold) }); } else if (WIDE.test(c)) { flush(); out.push({ w: 1 }); } else { word += charEms(c, bold); inWord = true; }
  }
  flush();
  return out;
}

/** Lines a text takes in a box `width` points wide at `size` pt: greedy wrapping by words. Spaces at the start of a line are
 *  dropped, and spaces at its end never wrap. A word wider than a line starts on a new line and takes ceil(width / line) lines,
 *  and the next word starts a new line too (a line too many is the safe error). */
function linesAt(text, size, width, bold = false) {
  const limit = width / (size * FIT); // a line, in ems
  let n = 1;
  let cur = 0;
  let gap = 0;
  for (const u of units(text, bold)) {
    if (u.space !== undefined) { if (cur > 0) gap += u.space; continue; }
    if (cur > 0) {
      if (cur + gap + u.w <= limit + 1e-9) { cur += gap + u.w; gap = 0; continue; }
      n += 1;
      cur = 0;
    }
    gap = 0;
    if (u.w > limit) { n += Math.ceil(u.w / limit) - 1; cur = limit; } else cur = u.w;
  }
  return n;
}

/** Height of the points at `size` pt, in points: their lines, plus the space after each point but the last (as render() sets it). */
const bodyHeight = (bullets, size) =>
  bullets.reduce((sum, t) => sum + linesAt(t, size, BODY_WIDTH), 0) * size * LINE + (bullets.length - 1) * Math.round(size * GAP);

/** Font sizes for one slide: the largest that keep the title in its box and every bullet in the body box. */
function layout({ title, bullets }) {
  const cover = !bullets.length;
  const box = cover ? COVER_BOX : TITLE_BOX;
  let titleSize = cover ? START.cover : START.title;
  while (titleSize > MIN.title && linesAt(title, titleSize, box.w * 72, true) * titleSize * LINE > box.h * 72) titleSize -= 1;
  let bodySize = 0;
  if (!cover) {
    bodySize = START.body;
    while (bodySize > MIN.body && bodyHeight(bullets, bodySize) > BODY_LIMIT) bodySize -= 1;
  }
  return { titleSize, bodySize };
}

/** One row per slide for the result the model reads (files.cjs words it): its number, title, points and the sizes layout() gives
 *  it, `shrunk` when a size is below the one a slide keeps when its text fits. */
function summarize(slides) {
  return slides.map((s, i) => {
    const { titleSize, bodySize } = layout(s);
    const cover = !s.bullets.length;
    const shrunk = cover ? titleSize < START.cover : titleSize < START.title || bodySize < START.body;
    return { n: i + 1, title: s.title, bullets: s.bullets.length, titleSize, bodySize, shrunk };
  });
}

/** The proofing language: Chinese when the text has CJK, else English (pptxgenjs ignores theme.lang for runs). */
const langOf = (texts) => (texts.some((t) => WIDE.test(t)) ? 'zh-CN' : 'en-US');

const OVERRIDE = /<Override\b[^>]*(?:\/>|>\s*<\/Override\s*>)/g;
// An unrecognized or malformed PartName is retained: pruning must not guess at its target.
function partNames(tag) {
  const attr = /\bPartName\s*=\s*(["'])(.*?)\1/.exec(tag);
  if (!attr || /&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);)/.test(attr[2])) return null;
  try {
    const decoded = attr[2].replace(/&([^;]+);/g, (_, entity) => {
      if (entity[0] === '#') {
        const cp = entity[1] === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
        if (![9, 10, 13].includes(cp) && !(cp >= 0x20 && cp <= 0xd7ff) && !(cp >= 0xe000 && cp <= 0xfffd) && !(cp >= 0x10000 && cp <= 0x10ffff)) throw new Error('Invalid XML character');
        return String.fromCodePoint(cp);
      }
      return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[entity];
    });
    return [...new Set([attr[2], decoded, decodeURIComponent(decoded)].map((name) => name.replace(/^\/+/, '').toLowerCase()))];
  } catch { return null; }
}

async function checkParts(zip, count) {
  if (!zip.file('ppt/presentation.xml') || zip.file(/^ppt\/slides\/slide\d+\.xml$/).length !== count) {
    throw new Error('PowerPoint 文件校验失败。');
  }
  const types = zip.file('[Content_Types].xml');
  const xml = types ? await types.async('string') : '';
  if (!(xml.match(OVERRIDE) || []).some((tag) => partNames(tag)?.includes('ppt/presentation.xml'))) {
    throw new Error('PowerPoint 文件校验失败。');
  }
}

async function render(slides) {
  const PptxGenJS = require('pptxgenjs');
  const JSZip = require('jszip');
  const ppt = new PptxGenJS();
  ppt.layout = 'LAYOUT_WIDE';
  ppt.title = slides[0].title;
  ppt.author = 'FireflyHarness';
  ppt.theme = { headFontFace: 'Microsoft YaHei', bodyFontFace: 'Microsoft YaHei', lang: 'zh-CN' };
  for (const s of slides) {
    const { title, bullets } = s;
    const { titleSize, bodySize } = layout(s);
    const lang = langOf([title, ...bullets]);
    const slide = ppt.addSlide();
    slide.background = { color: 'F6F8FA' };
    const box = bullets.length ? TITLE_BOX : COVER_BOX;
    slide.addText(title, {
      ...box, fontSize: titleSize, bold: true, color: '173847', margin: 0, valign: 'middle', lang, fit: 'shrink',
    });
    // All points in one text box, one paragraph each: PowerPoint wraps them in order and they can never overlap. Still editable.
    if (bullets.length) {
      slide.addText(bullets.map((text, i) => ({
        text, options: { bullet: { indent: INDENT }, breakLine: i < bullets.length - 1, paraSpaceAfter: Math.round(bodySize * GAP) },
      })), { ...BODY_BOX, margin: 0, valign: 'top', fontSize: bodySize, color: '234451', lang, fit: 'shrink' });
    }
  }
  // write({ compression: true }) is ignored for 'nodebuffer': pptxgenjs 4 passes the option on only in stream(), else the zip is STORE.
  const bytes = await ppt.stream({ compression: true });
  if (!Buffer.isBuffer(bytes)) throw new Error('PowerPoint 文件生成失败。');
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
  // pptxgenjs can declare parts it never writes (extra slide masters). Keep every real part's
  // declaration and every Default; only dangling Overrides are removed from this generated XML.
  const types = zip.file('[Content_Types].xml');
  if (!types) throw new Error('PowerPoint 文件校验失败。');
  const xml = await types.async('string');
  const entries = new Set(Object.values(zip.files).filter((entry) => !entry.dir).map((entry) => entry.name.toLowerCase()));
  const pruned = xml.replace(OVERRIDE, (tag) => {
    const names = partNames(tag);
    return names !== null && !names.some((name) => entries.has(name)) ? '' : tag;
  });
  zip.file('[Content_Types].xml', pruned);
  await checkParts(zip, slides.length);
  // Repacking without this explicit option would undo stream()'s compression.
  const out = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  await checkParts(await JSZip.loadAsync(out, { checkCRC32: true }), slides.length);
  return out;
}

module.exports = { definition, check, render, layout, linesAt, bodyHeight, summarize, LIMITS, TRUNCATED, BODY_LIMIT };
