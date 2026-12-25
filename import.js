#!/usr/bin/env node
'use strict';
// Turns a Cards Against Humanity print-and-play PDF into a card pack.
//
//   cards-import <file.pdf or https link> "Pack name" [language]
//
// The PDFs hold drawings of words, not text, so this finds the card grid on each
// page and reads every card with OCR (tesseract). Expect a few misread cards: the
// result is two plain text files, and the doubtful ones are listed at the end.
// Language is a tesseract code, default eng (e.g. nld, fra, deu, spa, ces, cat).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const DPI = 300;
const MARK = 'BLANK'; // stamped over each drawn blank so OCR keeps its place in the sentence
const PACKS = path.join(__dirname, 'packs');

const die = (msg) => { console.error(`Error: ${msg}`); process.exit(1); };
const run = (cmd, args) => execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 28 });
const has = (cmd) => !spawnSync(cmd, ['-v'], { stdio: 'ignore' }).error;

// ---------- images: { w, h, px } with 0 = ink, 255 = paper ----------

function readPgm(file) {
  const buf = fs.readFileSync(file);
  const head = buf.subarray(0, 64).toString('latin1').match(/^P5\s+(\d+)\s+(\d+)\s+255\s/);
  if (!head) throw new Error(`Unexpected image format in ${file}`);
  return { w: +head[1], h: +head[2], px: buf.subarray(head[0].length) };
}

function writePgm(file, img) {
  fs.writeFileSync(file, Buffer.concat([Buffer.from(`P5\n${img.w} ${img.h}\n255\n`), img.px]));
}

function crop(img, x, y, w, h, pad = 0) {
  const px = Buffer.alloc((w + 2 * pad) * (h + 2 * pad), 255);
  for (let r = 0; r < h; r++) img.px.copy(px, (r + pad) * (w + 2 * pad) + pad, (y + r) * img.w + x, (y + r) * img.w + x + w);
  return { w: w + 2 * pad, h: h + 2 * pad, px };
}

function erase(img, b) {
  for (let y = b.y0; y <= b.y1; y++) img.px.fill(255, y * img.w + b.x0, y * img.w + b.x1 + 1);
}

function invertIfDark(img) {
  let dark = 0;
  for (let i = 0; i < img.px.length; i += 97) if (img.px[i] < 128) dark++;
  if (dark * 97 < img.px.length / 2) return false;
  for (let i = 0; i < img.px.length; i++) img.px[i] = 255 - img.px[i];
  return true;
}

// Bounding boxes of connected blobs of ink.
function blobs(img) {
  const { w, h, px } = img;
  const seen = new Uint8Array(w * h);
  const out = [];
  const stack = [];
  for (let i = 0; i < px.length; i++) {
    if (seen[i] || px[i] > 140) continue;
    const b = { x0: w, y0: h, x1: 0, y1: 0, n: 0 };
    seen[i] = 1;
    stack.push(i);
    while (stack.length) {
      const j = stack.pop();
      const x = j % w;
      const y = (j - x) / w;
      b.n++;
      if (x < b.x0) b.x0 = x;
      if (x > b.x1) b.x1 = x;
      if (y < b.y0) b.y0 = y;
      if (y > b.y1) b.y1 = y;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const k = ny * w + nx;
          if (!seen[k] && px[k] <= 140) { seen[k] = 1; stack.push(k); }
        }
      }
    }
    b.w = b.x1 - b.x0 + 1;
    b.h = b.y1 - b.y0 + 1;
    out.push(b);
  }
  return out;
}

// ---------- finding cards ----------

// Positions of lines that run unbroken for at least half the page. Blanks that happen
// to line up across cards are broken up by the gaps between them.
function gridLines(img, vertical) {
  const [n, len] = vertical ? [img.w, img.h] : [img.h, img.w];
  const hits = [];
  for (let i = 0; i < n; i++) {
    let best = 0;
    let cur = 0;
    for (let j = 0; j < len; j++) {
      cur = img.px[vertical ? j * img.w + i : i * img.w + j] < 160 ? cur + 1 : 0;
      if (cur > best) best = cur;
    }
    if (best > len / 2) hits.push(i);
  }
  const lines = [];
  for (const i of hits) {
    const last = lines[lines.length - 1];
    if (last && i - last.b <= 3) last.b = i;
    else lines.push({ a: i, b: i });
  }
  return lines;
}

function findCells(img) {
  const cols = gridLines(img, true);
  const rows = gridLines(img, false);
  const cells = [];
  const inset = 6;
  for (let r = 0; r + 1 < rows.length; r++) {
    for (let c = 0; c + 1 < cols.length; c++) {
      const x = cols[c].b + inset;
      const y = rows[r].b + inset;
      const w = cols[c + 1].a - inset - x;
      const h = rows[r + 1].a - inset - y;
      if (w > img.w * 0.1 && h > img.h * 0.05) cells.push({ x, y, w, h });
    }
  }
  return cells;
}

// ---------- one card ----------

let stampSource = null;
function stamp(dir, width, capHeight) {
  if (!stampSource) {
    // A one-word PDF, rendered with the same tool that renders the cards.
    const body = `BT /F 72 Tf 20 30 Td (${MARK}) Tj ET`;
    const objs = [
      '<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Kids[3 0 R]/Count 1>>',
      '<</Type/Page/Parent 2 0 R/MediaBox[0 0 340 120]/Contents 4 0 R/Resources<</Font<</F<</Type/Font/Subtype/Type1/BaseFont/Helvetica-Bold>>>>>>>>',
      `<</Length ${body.length}>>stream\n${body}\nendstream`,
    ];
    let pdf = '%PDF-1.4\n';
    const at = objs.map((o, i) => { const p = pdf.length; pdf += `${i + 1} 0 obj${o}endobj\n`; return p; });
    const xref = pdf.length;
    pdf += `xref\n0 5\n0000000000 65535 f \n${at.map((p) => `${String(p).padStart(10, '0')} 00000 n \n`).join('')}trailer<</Size 5/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`;
    fs.writeFileSync(`${dir}/mark.pdf`, pdf);
    run('pdftoppm', ['-r', '150', '-gray', '-singlefile', `${dir}/mark.pdf`, `${dir}/mark`]);
    const img = readPgm(`${dir}/mark.pgm`);
    const bs = blobs(img);
    const x0 = Math.min(...bs.map((b) => b.x0));
    const y0 = Math.min(...bs.map((b) => b.y0));
    stampSource = crop(img, x0, y0, Math.max(...bs.map((b) => b.x1)) - x0 + 1, Math.max(...bs.map((b) => b.y1)) - y0 + 1);
  }
  const s = stampSource;
  const scale = Math.min(capHeight / s.h, width / s.w);
  const w = Math.floor(s.w * scale);
  const h = Math.floor(s.h * scale);
  const px = Buffer.alloc(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sum = 0;
      let n = 0;
      for (let sy = Math.floor(y / scale); sy < Math.max((y + 1) / scale, Math.floor(y / scale) + 1) && sy < s.h; sy++) {
        for (let sx = Math.floor(x / scale); sx < Math.max((x + 1) / scale, Math.floor(x / scale) + 1) && sx < s.w; sx++) {
          sum += s.px[sy * s.w + sx];
          n++;
        }
      }
      px[y * w + x] = n ? sum / n : 255;
    }
  }
  return { w, h, px };
}

function prepareCard(dir, page, cell, darkPage) {
  const footTop = Math.floor(cell.h * 0.83);
  const body = crop(page, cell.x, cell.y, cell.w, footTop);
  const foot = crop(page, cell.x, cell.y + footTop - 20, cell.w, cell.h - footTop + 20);

  let found = blobs(body);
  // Stickers and other artwork: far bigger than any letter.
  const art = found.filter((b) => b.w > cell.w * 0.13 && b.h > cell.w * 0.1);
  for (const a of art) erase(body, a);
  found = found.filter((b) => !art.some((a) => b.x0 >= a.x0 && b.x1 <= a.x1 && b.y0 >= a.y0 && b.y1 <= a.y1));

  // Blanks: long thin rules, possibly in several touching or nearly touching pieces.
  const rules = [];
  for (const b of found.filter((f) => f.h <= 10 && f.w >= 35).sort((a, c) => a.x0 - c.x0)) {
    const near = rules.find((r) => Math.abs(r.y0 - b.y0) < 6 && b.x0 - r.x1 < 12);
    if (near) near.x1 = Math.max(near.x1, b.x1);
    else rules.push({ ...b });
  }
  const blanks = rules.filter((r) => r.x1 - r.x0 > cell.w * 0.13);
  const letters = found.filter((b) => b.h > 15 && b.h < 80);
  const heights = letters.map((b) => b.h).sort((a, b) => a - b);
  const cap = heights.length ? heights[Math.floor(heights.length * 0.75)] : 40;
  // "#stop____" and an opening quote touch their blank; ordinary words leave a space.
  const glued = blanks.map((r) => letters.concat(found.filter((b) => b.h <= 15 && b.w < 30)).some((b) =>
    b.x1 < r.x0 + 4 && r.x0 - b.x1 < cap * 0.2 && b.y1 > r.y0 - cap * 1.3 && b.y0 < r.y1));
  for (const r of blanks) {
    erase(body, { x0: r.x0, x1: r.x1, y0: Math.max(0, r.y0 - 1), y1: Math.min(body.h - 1, r.y1 + 1) });
    const m = stamp(dir, r.x1 - r.x0 - 4, cap);
    const top = Math.max(0, r.y0 - 2 - m.h);
    for (let y = 0; y < m.h && top + y < body.h; y++) m.px.copy(body.px, (top + y) * body.w + r.x1 - m.w, y * m.w, (y + 1) * m.w);
  }
  if (!letters.length && !blanks.length) return null;

  // Footer: low-ink sheets label each card with a pill, solid for black cards.
  const fb = blobs(foot);
  const pill = fb.find((b) => b.w > cell.w * 0.12 && b.w > b.h * 2 && b.h > 18 && b.x0 > cell.w * 0.5);
  // The digit in "PICK 2" is a solid dot, above the pill on low-ink sheets.
  const isDot = (b) => b.h > 24 && b.h < 60 && Math.abs(b.w - b.h) < 5 && b.n > b.w * b.h * 0.5 && b.x0 > cell.w * 0.8;
  const footDot = fb.find(isDot);
  const bodyDot = found.find((b) => isDot(b) && b.y0 > cell.h * 0.6);
  return {
    img: crop(body, 0, 0, body.w, body.h, 30),
    isBlack: darkPage || Boolean(pill && pill.n > pill.w * pill.h * 0.55),
    blanks: blanks.length,
    glued: blanks.map((r, i) => ({ y: r.y0, x: r.x0, glued: glued[i] })).sort((a, b) => a.y - b.y || a.x - b.x).map((r) => r.glued),
    pickDot: footDot ? crop(foot, footDot.x0, footDot.y0, footDot.w, footDot.h)
      : bodyDot ? crop(body, bodyDot.x0, bodyDot.y0, bodyDot.w, bodyDot.h) : null,
  };
}

// ---------- reading ----------

function ocr(dir, files, lang, psm, extra = []) {
  fs.writeFileSync(`${dir}/list.txt`, `${files.join('\n')}\n`);
  const tsv = execFileSync('tesseract', [`${dir}/list.txt`, '-', '-l', lang, '--psm', String(psm), '--dpi', String(DPI), ...extra, 'tsv'], {
    stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 28, env: { ...process.env, OMP_THREAD_LIMIT: '1' },
  }).toString();
  const out = files.map(() => ({ words: [], conf: 100 }));
  for (const line of tsv.split('\n')) {
    const f = line.split('\t');
    if (f[0] !== '5' || !f[11] || !f[11].trim()) continue;
    const card = out[Number(f[1]) - 1];
    card.words.push(f[11]);
    if (!f[11].includes(MARK)) card.conf = Math.min(card.conf, Number(f[10]));
  }
  return out;
}

// OCR slips that no English card would contain on purpose.
function fixEnglish(t) {
  return t
    .replace(/\b(on|to|at|in|of|is|as|for|with)a\b/g, '$1 a')
    .replace(/^Aman\b/, 'A man')
    .replace(/\blam\b/g, 'I am')
    .replace(/\bIl\b/g, 'II')
    .replace(/(^|\s)’['’]?m\b/g, '$1I’m')
    .replace(/\?’s\b/g, '’s')
    .replace(/ a“/g, ' “');
}

function tidy(words, glued, lang) {
  let i = 0;
  let t = words.join(' ')
    .replace(/\|/g, 'I')
    .replace(/[<>~^\\]/g, '')
    .replace(/\s*\bPIC+K\s*\S{0,3}$/i, '')
    .replace(new RegExp(`( ?)${MARK}`, 'g'), (_, space) => (glued[i++] ? '_' : `${space}_`))
    .replace(/(^|\s)(\p{L}+)_/gu, '$1$2 _')
    .replace(/\s+([.,;:?!”])/g, '$1')
    .replace(/_\s*\.\s*com/g, '_.com').replace(/\/ _/g, '/_')
    .replace(/(^|[\s(_])["“”]/g, '$1“').replace(/["“”]($|[\s.,;:?!)])/g, '”$1').replace(/"/g, '”')
    .replace(/(\p{L})['‘`]/gu, '$1’')
    .replace(/_“$/, '_”')
    .replace(/\s+/g, ' ')
    .trim();
  if (lang === 'eng') t = fixEnglish(t);
  // A full stop after a blank is often read as a comma.
  t = t.replace(/_,(?=[”"]?$)/, '_.').replace(/_,(?= (?!I\b|I’)\p{Lu}\p{Ll}*)/gu, '_.');
  if (t.endsWith('_”') || t.endsWith('.“')) t = `${t.slice(0, -1)}”`;
  return t;
}

async function fetchPdf(src, dir) {
  if (!/^https?:\/\//.test(src)) {
    if (!fs.existsSync(src)) die(`No such file: ${src}`);
    return path.resolve(src);
  }
  console.log('Downloading...');
  const res = await fetch(src);
  if (!res.ok) die(`Download failed (${res.status}).`);
  fs.writeFileSync(`${dir}/in.pdf`, Buffer.from(await res.arrayBuffer()));
  return `${dir}/in.pdf`;
}

function ensureTools(lang) {
  const missing = [];
  if (!has('pdftoppm')) missing.push('poppler-utils');
  if (!has('tesseract')) missing.push('tesseract-ocr');
  const langs = has('tesseract') ? run('tesseract', ['--list-langs']).toString().split('\n') : [];
  if (!langs.includes(lang)) missing.push(`tesseract-ocr-${lang.replace(/_/g, '-')}`);
  if (!missing.length) return;
  if (process.getuid() !== 0 || !has('apt-get')) die(`Install these first: ${missing.join(' ')}`);
  console.log(`Installing ${missing.join(', ')} (first time only)...`);
  const env = { ...process.env, DEBIAN_FRONTEND: 'noninteractive', LC_ALL: 'C' };
  const opts = { stdio: ['ignore', 'ignore', 'inherit'], env };
  try {
    execFileSync('apt-get', ['-qq', 'update'], opts);
    execFileSync('apt-get', ['-qq', 'install', '-y', '--no-install-recommends', ...missing], opts);
  } catch { die(`Could not install ${missing.join(' ')}. Is "${lang}" a tesseract language code?`); }
}

async function main() {
  const [src, name, lang = 'eng'] = process.argv.slice(2);
  if (!src || !name) die('Usage: cards-import <file.pdf or https link> "Pack name" [language]');
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._()&'-]{0,39}$/u.test(name)) die('Use a pack name of up to 40 letters, numbers and spaces.');
  if (!/^[a-z]{3}(_[a-z]+)?$/i.test(lang)) die('Language is a three-letter code such as eng, fra or nld.');
  const target = path.join(PACKS, name);
  if (fs.existsSync(target)) die(`There is already a pack called "${name}". Delete ${target} first, or use another name.`);
  ensureTools(lang);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cards-import-'));
  process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
  const pdf = await fetchPdf(src, dir);
  if (fs.readFileSync(pdf).subarray(0, 1024).indexOf('%PDF-') < 0) die('That is not a PDF.');
  const pages = Number((run('pdfinfo', [pdf]).toString().match(/^Pages:\s+(\d+)/m) || [])[1]);

  const cards = { white: [], black: [] };
  const seen = new Set();
  const doubtful = [];
  let repeats = 0;
  for (let p = 1; p <= pages; p++) {
    run('pdftoppm', ['-r', DPI, '-gray', '-singlefile', '-f', p, '-l', p, pdf, `${dir}/page`].map(String));
    const page = readPgm(`${dir}/page.pgm`);
    const dark = invertIfDark(page);
    const found = findCells(page).map((c) => prepareCard(dir, page, c, dark)).filter(Boolean);
    if (!found.length) { console.log(`Page ${p} of ${pages}: no cards`); continue; }
    const files = found.map((c, i) => { const f = `${dir}/card${i}.pgm`; writePgm(f, c.img); return f; });
    const read = ocr(dir, files, lang, 6);
    const count = { white: 0, black: 0 };
    found.forEach((c, i) => {
      let text = tidy(read[i].words, c.glued, lang);
      if (!text) return;
      const kind = c.isBlack ? 'black' : 'white';
      const why = [];
      const blanks = text.split('_').length - 1;
      if (c.isBlack && blanks !== c.blanks) why.push('blanks');
      if (c.isBlack && !blanks && c.pickDot) {
        for (let k = 0; k < c.pickDot.px.length; k++) c.pickDot.px[k] = 255 - c.pickDot.px[k];
        writePgm(`${dir}/dot.pgm`, crop(c.pickDot, 0, 0, c.pickDot.w, c.pickDot.h, 30));
        const digit = ocr(dir, [`${dir}/dot.pgm`], 'eng', 10, ['-c', 'tessedit_char_whitelist=23'])[0].words.join('');
        text += ` [pick ${digit === '3' ? 3 : 2}]`;
        why.push('pick number');
      }
      if (read[i].conf < 50) why.push('spelling');
      const key = `${kind}:${text.toLowerCase().replace(/[^\p{L}\p{N}_]/gu, '')}`;
      if (seen.has(key)) { repeats++; return; }
      seen.add(key);
      cards[kind].push({ p, text });
      count[kind]++;
      if (why.length) doubtful.push(`  ${kind}, page ${p} (${why.join(', ')}): ${text}`);
    });
    console.log(`Page ${p} of ${pages}: ${count.white + count.black} cards`);
  }
  if (!cards.white.length && !cards.black.length) die('No cards found. This needs a PDF with cards in a ruled grid.');

  // Build the folder under a hidden name so a running server never sees half a pack.
  const draft = path.join(PACKS, `.${name}.${process.pid}`);
  fs.mkdirSync(draft, { recursive: true, mode: 0o755 });
  for (const kind of ['white', 'black']) {
    if (!cards[kind].length) continue;
    let page = 0;
    const lines = [];
    for (const c of cards[kind]) {
      if (c.p !== page) { lines.push('', `# PDF page ${c.p}`); page = c.p; }
      lines.push(c.text);
    }
    fs.writeFileSync(path.join(draft, `${kind}.txt`), `${lines.slice(1).join('\n')}\n`, { mode: 0o644 });
  }
  fs.chmodSync(draft, 0o755);
  fs.renameSync(draft, target);

  if (doubtful.length) console.log(`\nWorth checking (${doubtful.length}):\n${doubtful.join('\n')}`);
  console.log(`\nAdded "${name}": ${cards.white.length} white and ${cards.black.length} black cards${repeats ? ` (${repeats} repeats skipped)` : ''}.`);
  console.log(`To correct any, edit the files in ${target}`);
  console.log('The host can switch it on or off in the lobby. No restart needed.');
}

main().catch((e) => die(e.message));
