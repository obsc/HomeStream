#!/usr/bin/env node
'use strict';
// Every subtitle we added, checked against when people talk in the video (Kong, Dec 13 2026: "make sure the timings line up
// with people talking too"). Processor and disk only; waits while something plays or a game is on.
//
//   node tools/subs-timing.js [--fix] [--sample N] [--lang ko,zh,en] [--translated] [--only TEXT]
// --each (lib/timing.js, with --only for one video): all of them, but only files the finder added are taken away when they fit
// nowhere, and English files that may have come with the download are only measured.
//
// Looks at the files lib/subfetch.js found (data/subfetch.json); --translated: those we translated (data/subs-translated.txt)
// instead, to run after tools/translate/run.js, which takes its timing from the English. The comparison is in
// tools/subs-speech.js. Without --fix nothing is changed. With it, lines that are off are moved to the speech, and a file that
// fits nowhere goes to data/subs-rejected/<day>, after which the finder looks again. Originals: data/subs-timing-backup.
// Results: data/subs-timing.json (a file is looked at again only when it changed).
const fs = require('fs');
const path = require('path');
const S = require('./subs-speech');
const z = require('./subs-zh');
const { held } = require('../lib/arriving');
const cfg = require('../lib/config').load();
const DATA = cfg.dataDir;
const playing = () => { try { return Date.now() - fs.statSync(path.join(DATA, 'play.log')).mtimeMs < 5 * 60e3; } catch { return false; } };
function englishOf(f) {
  const base = path.join(path.dirname(f.path), path.basename(f.path, path.extname(f.path)));
  const dir = path.join(DATA, 'subs', f.id);
  const tracks = [...((f.probe && f.probe.subtitles) || []).map((s) => ({ s, name: `${s.index}` })),
    ...((f.sidecar && f.sidecar.subtitles) || []).map((s) => ({ s, name: `m${s.index}` }))];
  const cands = [];
  for (const { s, name } of tracks) {
    if (!/^(en|eng)$/i.test(String(s.language || ''))) continue;
    let file = path.join(dir, `${name}.vtt`);
    if (!fs.existsSync(file)) continue;
    const cased = file.replace(/\.vtt$/, '.cased.vtt');
    if (fs.existsSync(cased) && fs.statSync(cased).mtimeMs >= fs.statSync(file).mtimeMs) file = cased;
    const forced = s.forced || /forced|signs?\b|songs?\b/i.test(String(s.title || ''));
    const sdh = /sdh|cc\b|hearing/i.test(String(s.title || ''));
    cands.push({ file, rank: (forced ? 10 : 0) + (sdh ? 1 : 0) });
  }
  if (fs.existsSync(`${base}.en.srt`)) cands.push({ file: `${base}.en.srt`, rank: 5 });
  cands.sort((a, b) => a.rank - b.rank);
  for (const c of cands) {
    const cues = z.parseAny(z.decode(fs.readFileSync(c.file)).text).cues.filter((x) => x.text && x.text.trim());
    if (cues.length >= 50) return { file: c.file, cues };
  }
  return null;
}
const argv = process.argv.slice(2); const val = (n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : '');
const VIDEO = val('--video-id');
const RECHECK = !!VIDEO && argv.includes('--recheck');
const FIX = argv.includes('--fix'); const SAMPLE = Number(val('--sample')) || 0; const LANGS = (val('--lang') || '').split(',').filter(Boolean); const ONLY = val('--only').toLowerCase(); const EACH = argv.includes('--each');
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^﻿/, '')); } catch { return d; } };
const db = read(path.join(DATA, 'library.json'), { files: {} }); const found = read(path.join(DATA, 'subfetch.json'), { files: {} }).files;
const STATE = path.join(DATA, 'subs-timing.json'); const state = read(STATE, {});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const save = () => { fs.writeFileSync(`${STATE}.part`, JSON.stringify(state, null, 1)); fs.renameSync(`${STATE}.part`, STATE); };
const under = (dir, file) => { const to = path.join(dir, file.replace(/^([a-z]):/i, '$1')); fs.mkdirSync(path.dirname(to), { recursive: true }); return to; };

function work() {
  let translatedText = '';
  try { translatedText = fs.readFileSync(path.join(DATA, 'subs-translated.txt'), 'utf8'); } catch { /* none yet */ }
  const translated = new Set(translatedText.split('\n').map((l) => (l.split('\t')[1] || '').toLowerCase()).filter(Boolean));
  const out = [];
  const { isUserFile } = require('../lib/dropped'); // user-dropped files are handled by lib/dropped.js
  for (const f of Object.values(db.files)) {
    if (VIDEO && f.id !== VIDEO) continue;
    if (ONLY && EACH && !ONLY.startsWith(f.path.slice(0, -path.extname(f.path).length).toLowerCase())) continue;
    if (held(f.path)) continue;
    if (!f.probe || !f.itemKey || !fs.existsSync(f.path)) continue;
    const base = f.path.slice(0, -path.extname(f.path).length);
    let sidecars = [];
    if (LANGS.length) sidecars = LANGS.map((l) => ({ l, file: `${base}.${l}.srt` })).filter((x) => fs.existsSync(x.file));
    else {
      const stem = path.basename(base).toLowerCase();
      try {
        for (const n of fs.readdirSync(path.dirname(f.path))) {
          const low = n.toLowerCase();
          if (!low.startsWith(stem + '.') || !low.endsWith('.srt')) continue;
          const tag = low.slice(stem.length + 1, -4);
          if (/^[a-z]{2,3}(-[a-z0-9]{2,8})?$/.test(tag)) sidecars.push({ l: tag.split('-')[0], file: path.join(path.dirname(f.path), n) });
        }
      } catch { /* unreadable dir */ }
    }
    for (const { l, file } of sidecars) {
      if (isUserFile(file, DATA) || (ONLY && !file.toLowerCase().includes(ONLY))) continue;
      const ours = translated.has(file.toLowerCase()); const rec = (found[f.id] || {})[l];
      const added = !ours && !!rec && rec.status === 'ok';
      if (!argv.includes('--all') && !EACH && (argv.includes('--translated') ? !ours : ours || !rec || rec.status !== 'ok')) continue;
      const st = fs.statSync(file); const was = state[file];
      if (!RECHECK && was && was.result !== 'error' && was.mtimeMs === st.mtimeMs && (was.result !== 'would move' && was.result !== 'would reject')) continue;
      if (!RECHECK && S.doneBefore(file, file)) continue;
      out.push({ f, l, file, fix: FIX && !(EACH && l === 'en' && !ours && !added), keep: RECHECK || EACH && !added, copy: /Simplified copy/.test((rec && rec.method) || '') });
    }
  }
  out.sort((a, b) => a.file.localeCompare(b.file));
  if (!SAMPLE || out.length <= SAMPLE) return { all: out.length, list: out };
  return { all: out.length, list: out.filter((_, i) => Math.floor((i * SAMPLE) / out.length) !== Math.floor(((i - 1) * SAMPLE) / out.length)) };
}
(async () => {
  if (VIDEO && !db.files[VIDEO]) throw new Error('Video no longer indexed');
  const { all, list } = work(); const n = {}; const heights = [];
  console.log(`${new Date().toISOString()} ${all} added subtitles to check${SAMPLE ? `, a sample of ${list.length}` : ''}${FIX ? '' : ' (nothing is changed)'}`);
  for (const { f, l, file, copy, fix, keep } of list) {
    if (playing()) { console.log('  waiting: a game or a video is on'); while (playing()) await sleep(30e3); }
    const before = fs.statSync(file);
    let r; let result;
    try {
      const loud = await S.loudnessOf(f.path, cfg.ffmpegPath); const own = l === 'en' ? null : englishOf(f, cfg);
      const ownCues = own && !/\.en\.srt$/i.test(own.file) ? own.cues : null;
      const current = S.cuesOf(file);
      r = S.fit(current, loud, ownCues);
      // A previous pass may have pulled a translation away from the voices.
      // Only reuse original times when the text still matches line for line.
      if (RECHECK && fix) {
        const original = under(path.join(DATA, 'subs-timing-backup'), file);
        if (fs.existsSync(original)) {
          const prior = S.cuesOf(original);
          if (prior.length === current.length && prior.every((c, i) => c.text === current[i].text)) {
            const score = S.score(prior, loud);
            if (score >= 0.1 && score > S.score(r.cues, loud)) {
              r = { cues: prior, was: S.score(current, loud), height: score, restored: true };
            }
          }
        }
      }
      let dual = null;
      if (!r.bad && own && own.cues && own.cues.length >= 20 && S.check(own.cues, loud).now >= 0.1) {
        const d = S.alignToRef(r.cues, own.cues, loud);
        if (d.residualMs || d.snapped >= Math.max(10, Math.round(0.08 * r.cues.length))) {
          r.was ??= r.height;
          r.cues = d.cues;
          r.height = +S.score(d.cues, loud).toFixed(3);
          dual = { residualMs: d.residualMs, snapped: d.snapped, hitsBefore: d.hitsBefore, hitsAfter: d.hitsAfter };
        }
      }
      result = r.bad && !copy ? (fix && !keep ? 'rejected' : 'would reject') : (r.moved || r.restored || dual) ? (fix ? 'moved' : 'would move') : r.height < 0.1 ? 'cannot tell' : 'good';
      r.dual = dual;
    } catch (e) { result = 'error'; r = { error: e.message }; }
    const after = fs.statSync(file);
    if (after.mtimeMs !== before.mtimeMs || after.size !== before.size || after.ino !== before.ino) throw new Error('Subtitle changed while checking');
    if (result === 'moved') {
      const keep = under(path.join(DATA, 'subs-timing-backup'), file);
      if (!fs.existsSync(keep)) fs.copyFileSync(file, keep);
      else if (RECHECK && !fs.existsSync(keep + '.before-v2')) fs.copyFileSync(file, keep + '.before-v2');
      fs.writeFileSync(`${file}.part`, z.toSrt(r.cues), 'utf8'); fs.renameSync(`${file}.part`, file);
    }
    if (result === 'rejected') fs.renameSync(file, under(path.join(DATA, 'subs-rejected', new Date().toISOString().slice(0, 10)), file));
    n[result] = (n[result] || 0) + 1; if (r.height != null) heights.push(r.height);
    state[file] = { mtimeMs: fs.existsSync(file) ? fs.statSync(file).mtimeMs : 0, result, height: r.height, was: r.was, moves: r.moves && r.moves.length ? r.moves : undefined, dual: r.dual || undefined, error: r.error }; save();
    console.log(`${result.padEnd(12)} ${l} ${path.basename(file).slice(0, 70)}  fit ${r.was != null ? `${r.was} to ` : ''}${r.height}${r.moves && r.moves.length ? `  moves ${r.moves.map((m) => `${Math.round(m.at / 1000)}s:${m.offset}ms`).join(' ')}` : ''}${r.dual ? `  dual ${r.dual.hitsBefore}->${r.dual.hitsAfter} (res ${r.dual.residualMs}ms, snap ${r.dual.snapped})` : ''}${r.error ? ` ${r.error}` : ''}`);
  }
  console.log(`finished ${JSON.stringify(n)}`);
})().catch((e) => { console.error(e.stack); process.exitCode = 1; });
