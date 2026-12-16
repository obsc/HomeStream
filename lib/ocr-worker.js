'use strict';
// Turns a picture-based subtitle track (.sup, as on Blu-rays) into a text one (.vtt), so it works in every player,
// including the iPhone's full-screen player and AirPlay. Runs as its own process (started by lib/jobs.js) because
// reading text from pictures keeps a processor core busy for a few minutes per track.
//   node ocr-worker.js <track.sup> <eng|chi|chi_sim|chi_tra|jpn|kor> <out.vtt>   (chi: Chinese, script found by the worker)
// Text recognition is Tesseract 5 (Apache 2.0) compiled to WebAssembly, from tesseract.js-core 6.1.2, with the
// "4.0.0_best_int" language models from @tesseract.js-data, all in lib/vendor/tesseract.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const pgs = require('./pgs');

const VENDOR = path.join(__dirname, 'vendor', 'tesseract');
const CJK = '\\u3000-\\u30ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff\\uff00-\\uffef';

function fmt(t) {
  const ms = Math.max(0, Math.round(t * 1000));
  const h = Math.floor(ms / 3600000); const m = Math.floor((ms % 3600000) / 60000); const s = Math.floor((ms % 60000) / 1000);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;
}
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Tidy what the recogniser read: spaces it puts between Chinese/Japanese characters, "|" read for "I", stray marks. */
function clean(text, lang) {
  let lines = String(text || '').split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (lang === 'eng') {
    lines = lines.map((l) => l.replace(/\|/g, 'I').replace(/^[_=+]+\s*|\s*[_~=+]+$/g, '')
      .replace(/^J (?=\S)/, '♪ ').replace(/ J$/, ' ♪') // the music note is read as a J
      .trim());
  } else { // Chinese and Japanese: no spaces between characters, full-width punctuation after them
    const FULL = { '!': '！', '?': '？', ',': '，', ':': '：', ';': '；' };
    lines = lines.map((l) => l
      .replace(new RegExp(`([${CJK}])\\s*([!?,:;])`, 'gu'), (m, a, p) => a + FULL[p])
      .replace(new RegExp(`([${CJK}])\\s+(?=[${CJK}])`, 'gu'), '$1')
      .replace(/[，、]+(?=[。！？])/gu, '') // a comma read just before a full stop
      .trim());
  }
  // A dash opening a line of dialogue is sometimes read as a tilde.
  return lines.map((l) => l.replace(/^~\s*/, '- ')).filter((l) => /[\p{L}\p{N}]/u.test(l)).join('\n');
}

/** Rows holding each line of text in a grey picture: [{ start, end }]. Thin bands (punctuation, a stray stroke) join the
 *  nearer line. */
function lineBands({ w, h, gray }) {
  const bands = [];
  for (let y = 0; y < h; y++) {
    let ink = false;
    for (let x = 0, i = y * w; x < w; x++, i++) if (gray[i] < 140) { ink = true; break; }
    if (!ink) continue;
    const last = bands[bands.length - 1];
    if (last && last.end === y) last.end = y + 1; else bands.push({ start: y, end: y + 1 });
  }
  for (;;) {
    if (bands.length < 2) break;
    const tall = Math.max(...bands.map((b) => b.end - b.start));
    const i = bands.findIndex((b) => b.end - b.start < tall * 0.45);
    if (i < 0) break;
    const gapPrev = i > 0 ? bands[i].start - bands[i - 1].end : Infinity;
    const gapNext = i < bands.length - 1 ? bands[i + 1].start - bands[i].end : Infinity;
    const j = gapPrev <= gapNext ? i - 1 : i + 1;
    const a = Math.min(i, j);
    bands.splice(a, 2, { start: bands[a].start, end: bands[a + 1].end });
  }
  return bands.length ? bands : [{ start: 0, end: h }];
}

/** One line of a grey picture, with white space above and below. */
function cropRows({ w, h, gray }, b, pad = 6, margin = 12) {
  const from = Math.max(0, b.start - pad); const to = Math.min(h, b.end + pad);
  const H = to - from + margin * 2;
  const out = new Uint8Array(w * H).fill(255);
  out.set(gray.subarray(from * w, to * w), margin * w);
  return { w, h: H, gray: out };
}

async function main() {
  const [supPath, lang, outPath] = process.argv.slice(2);
  if (!supPath || !lang || !outPath) throw new Error('usage: ocr-worker.js <track.sup> <language> <out.vtt>');
  const started = Date.now();
  const list = pgs.cues(pgs.parse(fs.readFileSync(supPath)));

  const Core = require(path.join(VENDOR, 'tesseract-core-simd-lstm.js'));
  const T = await Core({ locateFile: (p) => path.join(VENDOR, p), print: () => {}, printErr: () => {} });
  const load = (model) => {
    T.FS.writeFile(`/${model}.traineddata`, zlib.gunzipSync(fs.readFileSync(path.join(VENDOR, `${model}.traineddata.gz`))));
    const api = new T.TessBaseAPI();
    if (api.Init(null, model, 1) !== 0) throw new Error(`could not load the ${model} language model`);
    api.SetVariable('user_defined_dpi', '300');
    return api;
  };
  const recognize = (api, img, psm) => {
    api.SetVariable('tessedit_pageseg_mode', psm);
    T.FS.writeFile('/input', pgs.pgm(img));
    if (api.SetImageFile(1, 0) === 1) return { text: '', conf: 0 };
    api.Recognize(null);
    return { text: api.GetUTF8Text(), conf: api.MeanTextConf() };
  };
  // Each line of a picture is read on its own (as one line of text): Tesseract's own layout step splits Chinese set in
  // brush-style fonts into scraps. A line read poorly is tried again as a block, in case two lines touch.
  const readPicture = (api, o, scale) => {
    const img = pgs.toGray(o, scale);
    const lines = lineBands(img).map((b) => {
      const part = cropRows(img, b);
      let r = recognize(api, part, '7');
      if (r.conf < 60) { const block = recognize(api, part, '6'); if (block.conf > r.conf) r = block; }
      return r;
    });
    const kept = lines.filter((r) => r.conf >= 25);
    return { text: kept.map((r) => r.text.trim()).join('\n'), conf: lines.length ? lines.reduce((a, r) => a + r.conf, 0) / lines.length : 0 };
  };
  const scaleOf = (c) => (c.height && c.height < 800 ? 2 : 1); // DVD-sized pictures read better enlarged

  // Chinese: tracks are often not marked Simplified or Traditional (Blu-rays carry several, named alike). Each model
  // writes its own script whatever the picture shows, but reads its own script's characters more confidently: the
  // Traditional model is clearly surer of Traditional pictures (by 7 to 12 points), only slightly less sure of
  // Simplified ones. A sample of pictures read with both decides.
  let model = lang;
  let api;
  if (lang === 'chi') { // Chinese, script not marked
    const sample = list.flatMap((c) => c.objects.map((o) => [o, scaleOf(c)])).filter((_, k) => k % 3 === 0).slice(0, 30);
    const apis = { chi_sim: load('chi_sim'), chi_tra: load('chi_tra') };
    const score = {};
    for (const m of Object.keys(apis)) score[m] = sample.reduce((a, [o, sc]) => a + readPicture(apis[m], o, sc).conf, 0) / (sample.length || 1);
    model = score.chi_tra - score.chi_sim > 4 ? 'chi_tra' : 'chi_sim';
    for (const m of Object.keys(apis)) if (m !== model) apis[m].End();
    api = apis[model];
    process.stderr.write(`script check: Simplified ${Math.round(score.chi_sim)}, Traditional ${Math.round(score.chi_tra)} -> ${model}\n`);
  } else {
    api = load(lang);
  }

  const confs = []; // how sure the recogniser was of each picture (0-100)
  const seen = new Map(); // same picture (a repeat, a sign shown again) -> text already read
  const read = (o, scale) => {
    const look = crypto.createHash('sha1');
    for (const c of o.used) look.update(o.palette.subarray(c * 4, c * 4 + 4));
    const key = `${o.key}.${scale}.${look.digest('hex')}`;
    if (seen.has(key)) return seen.get(key);
    const r = readPicture(api, o, scale);
    confs.push(r.conf);
    const text = clean(r.text, model);
    seen.set(key, text);
    return text;
  };

  const out = [];
  const last = {}; // position -> its latest cue, to join a line that simply carries on (a repeat, a sign that stays)
  for (const c of list) {
    const scale = scaleOf(c);
    // Pictures in the upper part of the screen (signs, a second speaker) get their own cue placed at the top.
    const groups = { top: [], bottom: [] };
    for (const o of [...c.objects].sort((a, b) => a.y - b.y)) {
      const text = read(o, scale);
      if (text) groups[c.height && o.y + o.h / 2 < c.height * 0.4 ? 'top' : 'bottom'].push(text);
    }
    for (const where of ['top', 'bottom']) {
      if (!groups[where].length) continue;
      const text = groups[where].join('\n');
      const prev = last[where];
      if (prev && prev.text === text && prev.end >= c.start - 0.05) { prev.end = Math.max(prev.end, c.end); continue; }
      last[where] = { start: c.start, end: c.end, where, text };
      out.push(last[where]);
    }
  }
  api.End();

  out.sort((a, b) => a.start - b.start);
  const blocks = out.map((q) => `${fmt(q.start)} --> ${fmt(q.end)}${q.where === 'top' ? ' line:8%' : ''}\n${esc(q.text)}`);
  const lines = out.reduce((n, q) => n + q.text.split('\n').length, 0);
  if (!out.length) throw new Error('no text found in the pictures');
  const tmp = `${outPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `WEBVTT\n\n${blocks.join('\n\n')}\n`);
  fs.renameSync(tmp, outPath);
  process.stdout.write(JSON.stringify({ model, confidence: Math.round(confs.reduce((a, b) => a + b, 0) / (confs.length || 1)), cues: blocks.length, pictures: seen.size, lines, seconds: Math.round((Date.now() - started) / 1000) }));
}

main().catch((e) => { process.stderr.write(String(e && e.stack ? e.stack : e)); process.exit(1); });
