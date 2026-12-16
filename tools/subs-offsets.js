#!/usr/bin/env node
'use strict';
// 16 SpongeBob episodes (season 2-3 double episodes) carry two English tracks in their .mks: the second is in time with
// the audio, the first runs 5-10 s early, drifting a little through the episode (found by tools/subs-library-check.js).
// Tracks inside a video are never edited. This measures, line by line, how far the early track is from its in-time twin
// (the same lines, matched by their words), smooths that, and records it in data/subs-offsets.json:
//   { "<fileId>/<track>": [[ms into the track, ms to add], ...] }
// tools/subs-recase.js then writes the moved copy as data/subs/<id>/<track>.cased.vtt (which the server sends instead)
// and moves a Chinese file beside the video that was translated from the early track the same way.
//
//   node tools/subs-offsets.js [--show KEY]     every video with two English tracks inside it that disagree by 0.7 s+
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const z = require('./subs-zh');
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const db = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'library.json'), 'utf8'));
const OUT = path.join(ROOT, 'data', 'subs-offsets.json');
const argv = process.argv.slice(2);
const SHOW = argv.includes('--show') ? argv[argv.indexOf('--show') + 1] : '';

const words = (t) => new Set(t.toLowerCase().replace(/<[^>]+>|\[[^\]]*\]|\([^)]*\)/g, ' ').match(/[a-z']+/g) || []);
const cuesOf = (file) => z.parseAny(z.decode(fs.readFileSync(file)).text).cues.filter((c) => c.text && c.text.trim()).map((c) => ({ ...c, w: words(c.text) }));
const med = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[s.length >> 1] : NaN; };

// Where each line of A turns up in B: [A start, B start - A start] for lines with 3+ words that match well.
function matches(A, B) {
  const out = [];
  for (const a of A) {
    if (a.w.size < 3) continue;
    let best = null;
    for (const b of B) {
      if (Math.abs(b.start - a.start) > 20000) continue;
      let n = 0; for (const x of a.w) if (b.w.has(x)) n++;
      const j = n / (a.w.size + b.w.size - n);
      if (j >= 0.6 && (!best || j > best.j)) best = { j, d: b.start - a.start };
    }
    if (best) out.push([a.start, best.d]);
  }
  return out;
}
// Each point replaced by the median of its 15 neighbours: one mismatched line can't pull the timing.
const smooth = (pts) => pts.map(([t], i) => [t, med(pts.slice(Math.max(0, i - 7), i + 8).map((p) => p[1]))]);
const audioOffset = (cues, speech) => { const iv = z.speechIv(cues); const b = z.bestShift(iv, speech, { ratios: [1], range: 15000, centre: 0 }); return { offset: b.offset, fit: b.score / Math.max(1, z.totalLen(iv)) }; };

// Kept: those tools/subs-own-timing.js measured.
let offsets = {}; try { offsets = JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch { /* first time */ }
for (const f of Object.values(db.files)) {
  if (!f.sidecar || !f.itemKey || (SHOW && f.itemKey !== SHOW) || !fs.existsSync(f.path)) continue;
  const en = (f.sidecar.subtitles || []).filter((s) => /^en/i.test(String(s.language || '')) && !s.forced);
  if (en.length !== 2) continue;
  const sd = path.join(ROOT, 'data', 'subs', f.id);
  const [x, y] = en.map((s) => ({ track: `m${s.index}`, file: path.join(sd, `m${s.index}.vtt`) }));
  if (!fs.existsSync(x.file) || !fs.existsSync(y.file)) continue;
  x.cues = cuesOf(x.file); y.cues = cuesOf(y.file);
  const pts = matches(x.cues, y.cues);
  if (pts.length < 50 || Math.abs(med(pts.map((p) => p[1]))) < 700) continue;
  // The audio says which of the two is in time.
  const speech = z.speechFromAudio(cfg.ffmpegPath, f.path);
  const ax = audioOffset(x.cues, speech); const ay = audioOffset(y.cues, speech);
  const [bad, good, back] = Math.abs(ay.offset) + 500 <= Math.abs(ax.offset) ? [x, y, 1] : Math.abs(ax.offset) + 500 <= Math.abs(ay.offset) ? [y, x, -1] : [];
  const name = path.basename(f.path);
  if (!bad) { console.log(`${name}: ${x.track} and ${y.track} are ${(med(pts.map((p) => p[1])) / 1000).toFixed(1)} s apart and the audio can't tell which is right; left alone`); continue; }
  const curve = smooth(back === 1 ? pts : matches(y.cues, x.cues));
  offsets[`${f.id}/${bad.track}`] = curve.map(([t, d]) => [t, d]);
  console.log(`${name}: ${bad.track} moved by ${(curve[0][1] / 1000).toFixed(1)} s at the start to ${(curve[curve.length - 1][1] / 1000).toFixed(1)} s at the end, to match ${good.track} (audio: ${bad.track} ${((bad === x ? ax : ay).offset / 1000).toFixed(1)} s, ${good.track} ${((good === x ? ax : ay).offset / 1000).toFixed(1)} s); ${curve.length} matched lines`);
}
fs.writeFileSync(OUT, `${JSON.stringify(offsets)}\n`);
console.log(`${Object.keys(offsets).length} tracks to move, in ${OUT}`);
