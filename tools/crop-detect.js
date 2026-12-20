#!/usr/bin/env node
'use strict';
// Kong (Dec 8 2026), X-Men: subtitles "in the bottom right corner in the black". Some releases keep the black bars of a
// wide movie inside the video (X-Men DOFP is 3840x2160 with the film 2.39:1 in the middle), so the player's "bottom of
// the picture" is the bottom of a black bar. This measures the bars from a few frames of each video and writes
// data/crop.json ({ "<fileId>": { top, bottom } } as fractions of the height; 0 = no bar), which the player uses to
// put subtitles inside the film. Videos with no bars are recorded too, so they aren't measured again.
//
//   node tools/crop-detect.js [--id <fileId>] [--redo]
// Waits while something plays (data/play.log written in the last 5 minutes): it reads the disk.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const cfg = require('../lib/config').load();
const DATA = cfg.dataDir;
const OUT = path.join(DATA, 'crop.json');
const db = JSON.parse(fs.readFileSync(path.join(DATA, 'library.json'), 'utf8'));
const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const only = arg('--id'); const redo = process.argv.includes('--redo');
const out = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : {};
const save = () => fs.writeFileSync(OUT, `${JSON.stringify(out, null, 1)}\n`);
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const playing = () => { try { return Date.now() - fs.statSync(path.join(DATA, 'play.log')).mtimeMs < 5 * 60e3; } catch { return false; } };

/** The picture's rows in one frame at `at` seconds: [y, h] from ffmpeg's cropdetect, or null for a frame too dark to tell. */
function rows(file, at, H) {
  const r = spawnSync(cfg.ffmpegPath || 'ffmpeg', ['-hide_banner', '-nostdin', '-skip_frame', 'nokey', '-ss', at.toFixed(1), '-i', file, '-frames:v', '3',
    '-vf', 'cropdetect=limit=0.1:round=2:reset=0:skip=0', '-an', '-sn', '-f', 'null', '-'], { stdio: ['ignore', 'ignore', 'pipe'], timeout: 60e3 });
  const txt = String(r.stderr || '');
  const all = [...txt.matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)];
  if (!all.length) return null;
  const m = all[all.length - 1]; const h = +m[2]; const y = +m[4];
  return h > H * 0.3 ? [y, h] : null; // a mostly black frame says nothing
}

let n = 0;
for (const f of Object.values(db.files)) {
  if (only ? f.id !== only : (!f.itemKey || (out[f.id] && !redo))) continue;
  const v = f.probe && f.probe.video; const d = f.probe && f.probe.duration;
  if (!v || !v.width || !v.height || !d || !fs.existsSync(f.path)) continue;
  if (v.width / v.height > 1.9) { out[f.id] = { top: 0, bottom: 0 }; continue; } // already cut to the film
  while (playing() && !only) sleep(60e3);
  const got = [0.15, 0.3, 0.45, 0.6, 0.75, 0.9].map((p) => rows(f.path, d * p, v.height)).filter(Boolean);
  if (got.length < 2) { out[f.id] = { top: 0, bottom: 0, unsure: true }; continue; }
  // The tallest picture seen is the film itself (a dark scene only makes it look smaller).
  const [y, h] = got.reduce((a, b) => (b[1] > a[1] ? b : a));
  let top = y / v.height; let bottom = (v.height - y - h) / v.height;
  if (top < 0.03 || bottom < 0.03 || Math.abs(top - bottom) > 0.04) { top = 0; bottom = 0; }
  out[f.id] = { top: +top.toFixed(4), bottom: +bottom.toFixed(4) };
  if (top) console.log(`${path.basename(f.path)}: bars ${(top * 100).toFixed(1)}% / ${(bottom * 100).toFixed(1)}%`);
  if (++n % 20 === 0) save();
}
save();
const bars = Object.values(out).filter((x) => x.top).length;
console.log(`done: ${Object.keys(out).length} videos measured, ${bars} with black bars inside the picture`);
