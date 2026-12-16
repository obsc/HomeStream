#!/usr/bin/env node
'use strict';
// Proofread English made by speech recognition (tools/whisper/run.js) with the local model (tools/translate/llm.js):
// fixes words that were misheard (names above all), drops phrases speech recognition makes up over music, joins lines
// repeated back to back and shortens lines left on screen over silence. Then the Chinese translated from those lines is
// translated again where the English changed.
//
//   node tools/whisper/proof.js --bench data/whisper-bench   writes "<name>.en.proof.srt" beside each ".en.whisper.srt"
//   node tools/whisper/proof.js --show "show:spongebob squarepants"   the show's English from speech recognition, in place
//        (originals copied to data/whisper-backup first), and its "<video>.zh.srt" where it was translated from them;
//        --no-zh leaves the Chinese alone (when tools/translate/run.js --redo follows)
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const z = require(path.join(ROOT, 'tools', 'subs-zh.js'));
const { chat, stopModel } = require(path.join(ROOT, 'tools', 'translate', 'llm.js'));
const { words, align, tokens } = require('./eval.js');
const cfg = { ...JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')), dataDir: path.join(ROOT, 'data') };
const argv = process.argv.slice(2);
const opt = (k, d) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : d);
const log = (l) => { const s = `${new Date().toISOString()} [proof] ${l}`; console.log(s); fs.appendFileSync(path.join(cfg.dataDir, 'whisper.log'), `${s}\n`); };

const SHOW_NAMES = {
  'show:spongebob squarepants': 'SpongeBob SquarePants, Patrick Star, Squidward Tentacles, Mr. Krabs (Eugene Krabs), Plankton, Karen, Sandy Cheeks, Gary, Mrs. Puff, Pearl, Larry the Lobster, Squilliam Fancyson, Mermaid Man, Barnacle Boy, King Neptune, the Flying Dutchman, Bikini Bottom, Krusty Krab, Krabby Patty, Chum Bucket, Jellyfish Fields, Goo Lagoon, Rock Bottom, Shell City',
};
const HALLU = /thanks? (you )?for watching|subscribe|subtitles by|captions by|transcribed by|amara\.org|www\.|\.com\b|please like|see you (in the )?next (video|time)/i;
const wordDist = (a, b) => { const x = tokens([{ text: a }]); const y = tokens([{ text: b }]); return x.length + y.length ? align(x, y).dist : 0; };

/** A misheard word sounds like the right one. Without this the model also "fixed" what was right (Dec 14 2026): Plankton's
 *  "Chum Bucket" became "Krusty Krab", and Mr. Krabs' "me" became "my". */
function soundsAlike(a, b) {
  const x = words(a); const y = words(b);
  while (x.length && y.length && x[0] === y[0]) { x.shift(); y.shift(); }
  while (x.length && y.length && x[x.length - 1] === y[y.length - 1]) { x.pop(); y.pop(); }
  if (!x.length || !y.length || x.join(' ') === 'me') return false; // words only added or dropped
  const p = x.join(''); const q = y.join('');
  let row = [...q, ''].map((_, i) => i);
  for (let i = 1; i <= p.length; i++) { const r = [i]; for (let j = 1; j <= q.length; j++) r[j] = Math.min(row[j] + 1, r[j - 1] + 1, row[j - 1] + (p[i - 1] !== q[j - 1])); row = r; }
  return 1 - row[q.length] / Math.max(p.length, q.length) >= 0.45;
}

async function proofLines(title, names, cues) {
  const out = cues.map((c) => c.text);
  let changed = 0;
  for (let i = 0; i < cues.length; i += 20) {
    const part = cues.slice(i, i + 20).map((c) => c.text.replace(/\n/g, ' '));
    const before = cues.slice(Math.max(0, i - 5), i).map((c) => c.text.replace(/\n/g, ' '));
    const user = `These subtitle lines of the cartoon "${title}" were written by speech recognition.
Fix only clear speech-recognition mistakes: words that sound like the right word but make no sense here, and misspelled names. Names in the show: ${names}.
Do not rephrase, shorten, add or translate anything; leave lines that are fine exactly as they are.
${before.length ? `Earlier lines (context only):\n${before.map((l) => `- ${l}`).join('\n')}\n` : ''}
Return every line, numbered as given, "N. text", nothing else.

${part.map((l, k) => `${k + 1}. ${l}`).join('\n')}`;
    let got = new Map();
    for (let t = 0; t < 2 && got.size < part.length; t++) {
      const ans = await chat([{ role: 'system', content: 'You are a careful subtitle proofreader.' }, { role: 'user', content: user }], 40 * part.length + 100, 0);
      got = new Map([...ans.matchAll(/^\s*(\d+)[.、:)]\s*(.*)$/gm)].map((m) => [+m[1], m[2].trim()]));
    }
    part.forEach((orig, k) => {
      const fixed = got.get(k + 1);
      if (!fixed || fixed === orig) return;
      const n = words(orig).length; const d = wordDist(orig, fixed);
      // A proofreading change, not a rewrite: a few words at most
      if (d === 0 || d > Math.max(2, Math.ceil(0.4 * n)) || words(fixed).length === 0 || !soundsAlike(orig, fixed)) return;
      out[i + k] = fixed; changed++;
    });
    process.stderr.write(`${i + part.length}/${cues.length}\r`);
  }
  return { texts: out, changed };
}

/** Drops made-up phrases, joins back-to-back repeats, shortens lines held over silence. Returns cues with .from (original start). */
function tidy(cues) {
  const out = []; let dropped = 0; let joined = 0; let shortened = 0;
  for (const c of cues) {
    if (HALLU.test(c.text)) { dropped++; continue; }
    const prev = out[out.length - 1];
    if (prev && words(prev.text).join(' ') === words(c.text).join(' ') && c.start - prev.end < 1500) { prev.end = c.end; joined++; continue; }
    out.push({ ...c, from: c.start });
  }
  for (const c of out) {
    const n = words(c.text).length;
    const max = Math.max(1500, n * 400 + 1200);
    if (c.end - c.start > 7000 && c.end - c.start > max) { c.end = c.start + max; shortened++; }
  }
  return { cues: out, dropped, joined, shortened };
}

async function one(file, outFile, title, names) {
  const cues = z.parseAny(z.decode(fs.readFileSync(file)).text).cues.filter((c) => c.text.trim());
  const t = tidy(cues);
  const p = await proofLines(title, names, t.cues);
  const result = t.cues.map((c, i) => ({ start: c.start, end: c.end, text: p.texts[i], from: c.from, changed: p.texts[i] !== c.text }));
  fs.writeFileSync(`${outFile}.part`, z.toSrt(result), 'utf8'); fs.renameSync(`${outFile}.part`, outFile);
  return { lines: cues.length, changed: p.changed, ...t, result, before: cues };
}

async function main() {
  if (opt('--bench')) {
    const dir = opt('--bench');
    let T = { lines: 0, changed: 0, dropped: 0, joined: 0, shortened: 0 };
    for (const n of fs.readdirSync(dir).filter((x) => x.endsWith('.en.whisper.srt'))) {
      const out = path.join(dir, n.replace('.en.whisper.srt', '.en.proof.srt'));
      const r = await one(path.join(dir, n), out, 'SpongeBob SquarePants', SHOW_NAMES['show:spongebob squarepants']);
      T = { lines: T.lines + r.lines, changed: T.changed + r.changed, dropped: T.dropped + r.dropped, joined: T.joined + r.joined, shortened: T.shortened + r.shortened };
      console.log(`${n}: ${r.lines} lines, ${r.changed} corrected, ${r.dropped} dropped, ${r.joined} joined, ${r.shortened} shortened`);
    }
    console.log(JSON.stringify(T));
    return;
  }
  const show = opt('--show');
  const db = JSON.parse(fs.readFileSync(path.join(cfg.dataDir, 'library.json'), 'utf8'));
  const tr = require(path.join(ROOT, 'tools', 'translate', 'run.js'));
  const made = new Set(fs.readFileSync(path.join(cfg.dataDir, 'whisper.log'), 'utf8').split('\n').map((l) => (l.match(/\[whisper\] (.+\.en\.srt): \d+ lines/) || [])[1]).filter(Boolean).map((x) => x.toLowerCase()));
  const done = new Set(fs.readFileSync(path.join(cfg.dataDir, 'whisper.log'), 'utf8').split('\n').map((l) => (l.match(/\[proof\] (.+\.en\.srt): /) || [])[1]).filter(Boolean).map((x) => x.toLowerCase()));
  const files = Object.values(db.files).filter((f) => f.itemKey === show && f.probe).sort((a, b) => a.path.localeCompare(b.path));
  const title = (db.items[show] && db.items[show].title) || show;
  const names = SHOW_NAMES[show] || '';
  tr.setNames(tr.GLOSSARY[show]);
  let T = { files: 0, lines: 0, changed: 0, dropped: 0, joined: 0, shortened: 0, zhRedone: 0 };
  for (const f of files) {
    const base = path.join(path.dirname(f.path), path.basename(f.path, path.extname(f.path)));
    const en = `${base}.en.srt`; const zh = `${base}.zh.srt`;
    const name = path.basename(en);
    if (!made.has(name.toLowerCase()) || done.has(name.toLowerCase()) || !fs.existsSync(en)) continue;
    const bdir = path.join(cfg.dataDir, 'whisper-backup'); fs.mkdirSync(bdir, { recursive: true });
    if (!fs.existsSync(path.join(bdir, name))) fs.copyFileSync(en, path.join(bdir, name));
    const r = await one(en, en, title, names);
    // The Chinese made from these lines: same starts. Dropped lines go, joined/shortened lines take the new end, changed lines are translated again.
    let zhRedone = 0;
    if (!argv.includes('--no-zh') && fs.existsSync(zh)) {
      const zc = z.parseAny(z.decode(fs.readFileSync(zh)).text).cues;
      const zAt = new Map(zc.map((c) => [c.start, c]));
      if (r.before.filter((c) => zAt.has(c.start)).length >= 0.9 * r.before.length) {
        if (!fs.existsSync(path.join(bdir, path.basename(zh)))) fs.copyFileSync(zh, path.join(bdir, path.basename(zh)));
        const nz = []; const redo = [];
        for (const c of r.result) { const o = zAt.get(c.from); if (!o) continue; const x = { start: c.start, end: c.end, text: o.text }; nz.push(x); if (c.changed) redo.push({ x, en: c.text }); }
        for (let k = 0; k < redo.length; k += 6) {
          const part = redo.slice(k, k + 6);
          const res = await tr.translateBatch(title, part.map((p) => p.en), []);
          if (res) part.forEach((p, j) => { if (res[j] && !tr.leftover(res[j])) { p.x.text = res[j]; zhRedone++; } });
        }
        fs.writeFileSync(`${zh}.part`, z.toSrt(nz), 'utf8'); fs.renameSync(`${zh}.part`, zh);
      }
    }
    T = { files: T.files + 1, lines: T.lines + r.lines, changed: T.changed + r.changed, dropped: T.dropped + r.dropped, joined: T.joined + r.joined, shortened: T.shortened + r.shortened, zhRedone: T.zhRedone + zhRedone };
    log(`${name}: ${r.lines} lines, ${r.changed} corrected, ${r.dropped} dropped, ${r.joined} joined, ${r.shortened} shortened; Chinese: ${zhRedone} lines translated again`);
  }
  log(`${show}: ${JSON.stringify(T)}`);
}
module.exports = { soundsAlike };
if (require.main === module) main().catch((e) => { console.error(e.stack || e.message); process.exitCode = 1; }).finally(() => { stopModel(); });
