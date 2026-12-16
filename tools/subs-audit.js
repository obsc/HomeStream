#!/usr/bin/env node
'use strict';
// Check every subtitle file added beside a video ("<video>.zh.srt", "<video>.en.srt") against that video, and move the
// ones that don't belong to it into data/subs-rejected (same folders below it), with the reason in report.txt there.
// Kong (Dec 8 2026): "double check to make sure the subtitles for everything are correct, we don't want the wrong
// subtitles for the wrong media".
//
//   node tools/subs-audit.js [--move] [--show KEY]      (without --move it only reports)
//
// Checks, with the finder's own measures (tools/subs-fetch.js):
//   language   zh: Chinese characters on most lines; en: English words on most lines
//   coverage   the lines span the video: its speech falls inside the subtitle's first..last line
//   line-up    against the video's own subtitle tracks: lines start with the video's own lines well above chance
//              (a film may instead fit the film's speech closely, as Blu-ray picture subtitles give no line starts);
//              with no subtitle track, against speech in the audio (fit only).
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const z = require('./subs-zh');
const { timeTo } = require('../lib/subfetch');

const o = { move: process.argv.includes('--move'), show: process.argv.includes('--show') ? process.argv[process.argv.indexOf('--show') + 1] : '' };
const cfg = { ...JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')), dataDir: path.join(ROOT, 'data') };
const db = JSON.parse(fs.readFileSync(path.join(cfg.dataDir, 'library.json'), 'utf8'));
const OUT = path.join(cfg.dataDir, 'subs-rejected');
const EN_WORDS = /\b(the|you|and|to|is|it|that|what|this|i'm|don't|we|me|my|your|of|in|a)\b/i;

function ownRefs(f, lang) {
  const dir = path.join(cfg.dataDir, 'subs', f.id);
  let names = []; try { names = fs.readdirSync(dir).filter((n) => /\.(vtt|ass)$/i.test(n)); } catch { return []; }
  const tracks = [...((f.probe && f.probe.subtitles) || []).map((s) => ({ s, name: `${s.index}` })),
    ...((f.sidecar && f.sidecar.subtitles) || []).map((s) => ({ s, name: `m${s.index}` }))];
  const refs = [];
  for (const { s, name } of tracks) {
    const file = names.find((n) => n === `${name}.vtt`) || names.find((n) => n === `${name}.ass`);
    if (!file) continue;
    const l = String(s.language || '').toLowerCase();
    const isEn = /^(en|eng)$/.test(l); const isZh = /^(chi|zho|zh|chs|cht)/.test(l);
    const forced = s.forced || /forced|signs?\b|songs?\b/i.test(String(s.title || ''));
    // Never judge a file against itself: English against non-English tracks first, Chinese against English first.
    const rank = lang === 'en' ? (isEn ? 3 : isZh ? 1 : 2) : (isEn ? 1 : isZh ? 3 : 2);
    refs.push({ path: path.join(dir, file), rank: rank + (forced ? 5 : 0) });
  }
  return refs.sort((a, b) => a.rank - b.rank);
}

function loadRef(f, lang, cache) {
  for (const x of ownRefs(f, lang)) {
    try {
      const cues = z.parseAny(z.decode(fs.readFileSync(x.path)).text).cues.filter((c) => c.end - c.start < 15000);
      if (cues.length >= 20) return { kind: 'subtitles', lang: 'x', source: path.basename(x.path), cues, iv: z.speechIv(cues), starts: cues.map((c) => c.start).sort((a, b) => a - b) };
    } catch { /* next */ }
  }
  if (process.argv.includes('--no-audio')) return { kind: 'none', error: 'audio check skipped (--no-audio)' };
  if (!cache.audio) {
    try { cache.audio = { kind: 'audio', source: 'speech in the audio', iv: z.speechFromAudio(cfg.ffmpegPath, f.path) }; } catch (e) { cache.audio = { kind: 'none', error: e.message }; }
  }
  return cache.audio;
}

function langCheck(cues, lang) {
  const n = Math.max(1, cues.length);
  if (lang === 'zh') {
    const zh = cues.filter((c) => z.CJK.test(c.text)).length / n;
    return zh >= 0.7 ? null : `only ${Math.round(zh * 100)}% of lines are Chinese`;
  }
  const en = cues.filter((c) => EN_WORDS.test(c.text) && !z.CJK.test(c.text)).length / n;
  return en >= 0.3 ? null : `only ${Math.round(en * 100)}% of lines look English`;
}

function judge(f, file, lang, cache) {
  const cues = z.parseAny(z.decode(fs.readFileSync(file)).text).cues.filter((c) => c.text && c.text.trim());
  if (cues.length < 20) return { ok: false, why: `only ${cues.length} lines` };
  const bad = langCheck(cues, lang);
  if (bad) return { ok: false, why: bad };
  const dur = (f.probe.duration || 0) * 1000;
  const last = Math.max(...cues.map((c) => c.end));
  if (dur && last > dur + 120e3) return { ok: false, why: `lines run ${Math.round((last - dur) / 60e3)} min past the end of the video` };
  const ref = loadRef(f, lang, cache);
  if (ref.kind === 'none') return { ok: null, why: `nothing to check against (${ref.error})` };
  const t = timeTo(cues, ref, lang);
  if (!t) return { ok: false, why: 'no timing' };
  const r = t.r;
  const m = { ref: ref.source, hits: r.hits, lift: r.lift, fit: r.matchAfter, coverage: r.coverage };
  const movie = f.parsed && f.parsed.type !== 'episode';
  if (ref.kind === 'subtitles') {
    if (r.coverage < 0.8) return { ok: false, why: `covers only ${Math.round(r.coverage * 100)}% of the video`, m };
    if (r.matchAfter >= 0.65 && r.hits >= 0.35 && r.lift >= 0.15) return { ok: true, m };
    if (movie && r.matchAfter >= 0.8) return { ok: true, m };
    return { ok: false, why: `doesn't line up with the video's own subtitles (lines start together ${Math.round((r.hits || 0) * 100)}%, chance ${Math.round(((r.hits || 0) - (r.lift || 0)) * 100)}%, fit ${r.matchAfter})`, m };
  }
  if (r.coverage < 0.7) return { ok: false, why: `covers only ${Math.round(r.coverage * 100)}% of the speech`, m };
  return r.matchAfter >= 0.6 ? { ok: true, m } : { ok: false, why: `doesn't fit the speech in the audio (fit ${r.matchAfter})`, m };
}

function main() {
  const files = Object.values(db.files).filter((f) => f.probe && f.itemKey && (!o.show || f.itemKey === o.show) && fs.existsSync(f.path));
  const perShow = {}; const lines = [];
  const dirs = new Map();
  for (const f of files) {
    const dir = path.dirname(f.path); const base = path.basename(f.path, path.extname(f.path));
    if (!dirs.has(dir)) dirs.set(dir, fs.readdirSync(dir));
    const subs = dirs.get(dir).filter((n) => n.startsWith(`${base}.`) && /\.(zh|en)\.srt$/i.test(n) && n.length === base.length + 7 && !require('../lib/dropped').isUserFile(path.join(dir, n)));
    if (!subs.length) continue;
    const cache = {};
    for (const n of subs) {
      const lang = n.slice(-6, -4).toLowerCase();
      const file = path.join(dir, n);
      const s = perShow[f.itemKey] || (perShow[f.itemKey] = { checked: 0, passed: 0, moved: 0, unchecked: 0 });
      s.checked++;
      let v;
      try { v = judge(f, file, lang, cache); } catch (e) { v = { ok: null, why: `check failed: ${e.message}` }; }
      if (v.ok) { s.passed++; continue; }
      if (v.ok === null) { s.unchecked++; lines.push(`KEPT (unchecked)  ${file}\n    ${v.why}`); continue; }
      s.moved++;
      lines.push(`${o.move ? 'MOVED' : 'WOULD MOVE'}  ${file}\n    ${v.why}${v.m ? `  ${JSON.stringify(v.m)}` : ''}`);
      if (o.move) {
        const dest = path.join(OUT, file.replace(/^([a-z]):/i, '$1'));
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.renameSync(file, dest);
      }
      console.error(`${f.itemKey}: ${n}: ${v.why}`);
    }
  }
  const table = Object.entries(perShow).sort((a, b) => b[1].moved - a[1].moved || a[0].localeCompare(b[0]))
    .map(([k, s]) => `${k.padEnd(60)} checked ${s.checked}, passed ${s.passed}, moved ${s.moved}${s.unchecked ? `, unchecked ${s.unchecked}` : ''}`);
  const report = `Subtitle audit ${new Date().toISOString()}${o.move ? '' : ' (report only, nothing moved)'}\n\n${table.join('\n')}\n\n${lines.join('\n')}\n`;
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, o.move ? 'report.txt' : 'report-preview.txt'), report);
  const tot = Object.values(perShow).reduce((a, s) => ({ checked: a.checked + s.checked, passed: a.passed + s.passed, moved: a.moved + s.moved, unchecked: a.unchecked + s.unchecked }), { checked: 0, passed: 0, moved: 0, unchecked: 0 });
  console.log(JSON.stringify(tot));
}

main();
