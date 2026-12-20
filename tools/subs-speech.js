#!/usr/bin/env node
'use strict';
// Do a subtitle's lines appear when people talk? (Kong, Dec 13 2026: "make sure the timings line up with people talking too")
// Processor only, no model: the loudness of the voice band (the centre channel where there is one, that is where films put
// speech), against a signal that is 1 while a line is shown. The delay at which the two agree best is how far the subtitle
// is off; its height over the other delays says how sure that is. Each part of the video is also measured on its own (drift).
//
//   node tools/subs-speech.js "<video>" "<subtitle>" [...more subtitles]
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const z = require('./subs-zh.js');
const STEP = 50; // ms
const REACH = 8000; // ms looked at to either side
const PARTS = 4;

/** Loudness of the voice band in dB per 50 ms. channels: of the first audio track. */
function loudness(ffmpeg, video, channels = 2) {
  return new Promise((resolve, reject) => {
    const centre = channels >= 5 ? 'pan=mono|c0=FC,' : '';
    const p = spawn(ffmpeg, ['-v', 'error', '-nostdin', '-threads', '1', '-i', video, '-map', '0:a:0', '-af', `${centre}highpass=f=250,lowpass=f=3000`, '-ac', '1', '-ar', '8000', '-f', 's16le', '-'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    try { os.setPriority(p.pid, os.constants.priority.PRIORITY_LOW); } catch { /* */ }
    const out = []; const per = 8 * STEP; let e = 0; let n = 0; let odd = null; let err = '';
    p.stdout.on('data', (b) => {
      if (odd) { b = Buffer.concat([odd, b]); odd = null; }
      const end = b.length & ~1; if (end < b.length) odd = b.subarray(end);
      for (let i = 0; i < end; i += 2) { const v = b.readInt16LE(i); e += v * v; if (++n === per) { out.push(10 * Math.log10(e / per + 1)); e = 0; n = 0; } }
    });
    p.stderr.on('data', (d) => { err = (err + d).slice(-500); });
    p.on('error', reject);
    p.on('close', () => (out.length > 600 ? resolve(Float32Array.from(out)) : reject(new Error(err.trim() || 'no audio'))));
  });
}
/** x minus its average over the 20 s around it, so that loud and quiet scenes count the same. */
function flat(x) {
  const w = 10000 / STEP; const s = new Float64Array(x.length + 1); for (let i = 0; i < x.length; i++) s[i + 1] = s[i] + x[i];
  return Float32Array.from(x, (v, i) => { const a = Math.max(0, i - w); const b = Math.min(x.length, i + w + 1); return v - (s[b] - s[a]) / (b - a); });
}
function best(a, b, from, to) {
  const r = REACH / STEP; const score = [];
  for (let d = -r; d <= r; d++) {
    let ab = 0; let aa = 0; let bb = 0;
    for (let i = Math.max(from, -d, 0); i < Math.min(to, a.length - Math.max(0, d)); i++) { const x = a[i + d]; const y = b[i]; ab += x * y; aa += x * x; bb += y * y; }
    score.push(ab / Math.sqrt(aa * bb || 1));
  }
  let k = 0; score.forEach((v, i) => { if (v > score[k]) k = i; });
  const far = score.filter((_, i) => Math.abs(i - k) * STEP > 1500); const mean = far.reduce((p, v) => p + v, 0) / far.length;
  const sd = Math.sqrt(far.reduce((p, v) => p + (v - mean) ** 2, 0) / far.length);
  return { offset: (k - r) * STEP, height: +score[k].toFixed(3), sure: +((score[k] - mean) / (sd || 1)).toFixed(1), now: +score[r].toFixed(3) };
}
/** cues against loudness(): { offset (ms to add to the subtitle), height, sure, now, talk, parts: [{ offset, sure }] } */
function activity(cues, n) {
  const on = new Float32Array(n);
  for (const c of cues) if (c.end - c.start < 10000) {
    on.fill(1, Math.max(0, Math.round(c.start / STEP)), Math.max(0, Math.round(Math.min(c.end, c.start + 7000) / STEP)));
  }
  return flat(on);
}
// Measure what will actually play, without searching for a second corrective delay.
function score(cues, loud) {
  const a = flat(loud), b = activity(cues, loud.length);
  let ab = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) {
    ab += a[i] * b[i]; aa += a[i] * a[i]; bb += b[i] * b[i];
  }
  return ab / Math.sqrt(aa * bb || 1);
}
function check(cues, loud) {
  const n = loud.length, a = flat(loud), b = activity(cues, n);
  const r = best(a, b, 0, n);
  // Share of lines with sound above the level around them in their first two seconds.
  const lines = cues.filter((c) => c.end - c.start < 10000 && c.start / STEP + 2 < n);
  r.talk = +(lines.filter((c) => { let m = -99; for (let i = Math.round(c.start / STEP); i < Math.min(n, Math.round(Math.min(c.end, c.start + 2000) / STEP)); i++) m = Math.max(m, a[i]); return m > 3; }).length / Math.max(1, lines.length)).toFixed(3);
  r.parts = Array.from({ length: PARTS }, (_, i) => { const q = best(a, b, Math.floor((n * i) / PARTS), Math.floor((n * (i + 1)) / PARTS)); return { offset: q.offset, sure: q.sure }; });
  return r;
}
/** The same lines moved to the speech, one delay per stretch (a cut or an ad break makes the delay jump): the delays that fit
 *  best over 20 s blocks, where every jump has to earn JUMP. Returns { cues, moves: [{ at, offset }] }. */
// (0.012: lines moved on purpose went back to within 0.1-0.4 s in 8 episodes; at 0.008 songs already pulled lines 4 s off.)
const JUMP = 0.012;
function align(cues, loud) {
  const a = flat(loud), b = activity(cues, loud.length);
  const r = 4000 / STEP; const D = 2 * r + 1; const size = 20000 / STEP; const blocks = Math.ceil(a.length / size);
  let aa = 0; let bb = 0; for (let i = 0; i < a.length; i++) { aa += a[i] * a[i]; bb += b[i] * b[i]; } const norm = Math.sqrt(aa * bb) || 1;
  let sum = new Float64Array(D); const from = [];
  for (let k = 0; k < blocks; k++) {
    let top = 0; for (let d = 1; d < D; d++) if (sum[d] > sum[top]) top = d;
    const next = new Float64Array(D); const back = new Int16Array(D);
    for (let d = 0; d < D; d++) {
      let s = 0; for (let i = k * size; i < Math.min((k + 1) * size, b.length); i++) { const x = i + d - r; if (x >= 0 && x < a.length) s += a[x] * b[i]; }
      const jump = k && sum[top] - JUMP > sum[d]; back[d] = jump ? top : d; next[d] = (jump ? sum[top] - JUMP : sum[d]) + s / norm;
    }
    from.push(back); sum = next;
  }
  let d = 0; for (let i = 1; i < D; i++) if (sum[i] > sum[d]) d = i;
  const off = new Array(blocks); for (let k = blocks - 1; k >= 0; k--) { off[k] = (d - r) * STEP; d = from[k][d]; }
  const sorted = [...cues].sort((x, y) => x.start - y.start); const use = sorted.map((c) => off[Math.min(blocks - 1, Math.max(0, Math.floor(c.start / STEP / size)))]);
  // Two delays meet at the longest silence within 20 s of the change, not in the middle of a conversation.
  for (let i = 1; i < sorted.length; i++) if (use[i] !== use[i - 1]) {
    const o1 = use[i - 1]; const o2 = use[i]; let cut = i; let gap = -1;
    for (let j = 1; j < sorted.length; j++) if (Math.abs(sorted[j].start - sorted[i].start) <= 20000 && sorted[j].start - sorted[j - 1].end > gap) { gap = sorted[j].start - sorted[j - 1].end; cut = j; }
    for (let j = cut; j < i; j++) use[j] = o2; for (let j = i; j < cut; j++) use[j] = o1;
    i = Math.max(i, cut);
  }
  const moves = []; use.forEach((o, i) => { if (!i || o !== use[i - 1]) moves.push({ at: sorted[i].start, offset: o }); });
  const out = sorted.map((c, i) => ({ ...c, start: Math.max(0, c.start + use[i]), end: Math.max(1, c.end + use[i]) }));
  for (let i = 1; i < out.length; i++) if (use[i] !== use[i - 1] && sorted[i - 1].end <= sorted[i].start && out[i - 1].end > out[i].start) out[i - 1].end = Math.max(out[i - 1].start + 300, out[i].start);
  return { cues: out, moves };
}
/** loudness() of a video file, kept in data/speech so that it is read only once. */
function speechCache(video, size) {
  const key = require('crypto').createHash('sha1').update(`${video.toLowerCase()}|${size}`).digest('hex').slice(0, 20);
  return require('path').join(__dirname, '..', 'data', 'speech', key + '.db');
}
async function loudnessOf(video, ffmpeg) {
  const file = speechCache(video, fs.statSync(video).size);
  const dir = require('path').dirname(file);
  if (fs.existsSync(file)) return Float32Array.from(fs.readFileSync(file), (v) => v / 2.5);
  const l = await loudness(ffmpeg, video, channelsOf(ffmpeg, video));
  fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(`${file}.part`, Uint8Array.from(l, (v) => Math.min(255, Math.round(v * 2.5)))); fs.renameSync(`${file}.part`, file);
  return l;
}
function channelsOf(ffmpeg, video) {
  return Number(execFileSync(ffmpeg.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1'), ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=channels', '-of', 'csv=p=0', video], { encoding: 'utf8', windowsHide: true }).trim().split('\n')[0]) || 2;
}
const FITS = 0.1; // agreement with the speech: 0.14-0.42 for right subtitles, at most 0.08 for another episode's (Dec 13 2026)
/** The subtitle moved to the speech, or the verdict that it doesn't belong there: { cues, height, moved (largest move, ms),
 *  moves, bad }. own: lines of a track that came with the video; when those don't fit the sound either (a film full of
 *  music), the sound can't tell and nothing is refused or moved. */
// Refuse changes that reverse cues, add overlaps or reduce reading time.
function safeTiming(original, candidate) {
  return original.length === candidate.length && candidate.every((c, i) => {
    const o = original[i], prev = candidate[i - 1];
    return c.start >= 0 && c.end > c.start && c.end - c.start >= o.end - o.start &&
      (!prev || (c.start >= prev.start && (original[i - 1].end > o.start || prev.end <= c.start)));
  });
}
function fit(cues, loud, own) {
  const before = check(cues, loud);
  const initial = score(cues, loud);
  let winner = { cues, height: initial, moved: 0, moves: [] };
  function consider(candidate, moves) {
    const moved = moves.reduce((m, x) => Math.max(m, Math.abs(x.offset)), 0);
    if (moved < 200 || !safeTiming(cues, candidate)) return;
    const height = score(candidate, loud);
    if (height >= FITS && height >= winner.height + 0.005) {
      winner = { cues: candidate, height, moved, moves, was: before.now };
    }
  }
  // Test the full +/-8s peak first. Only prefer individual cuts if they improve on it.
  if (cues.length >= 10 && before.sure >= 3 && Math.abs(before.offset) >= 200) {
    const d = before.offset;
    consider(cues.map(c => ({ ...c, start: c.start + d, end: c.end + d })), [{ at: cues[0].start, offset: d }]);
  }
  if (cues.length >= 10) {
    const local = align(cues, loud);
    consider(local.cues, local.moves);
  }
  // Weak evidence is not enough to discard a track with a plausible peak.
  winner.bad = cues.length >= 10 && before.height > 0 && winner.height < FITS && before.height < FITS && (!own || score(own, loud) >= FITS * 1.5);
  winner.height = +winner.height.toFixed(3);
  return winner;
}
/** Share of cues whose start lands within `tol` ms of a reference cue start. */
function cueStartHits(cues, refStarts, shift = 0, tol = 250) {
  let hit = 0;
  for (const c of cues) {
    const t = c.start + shift; let lo = 0; let hi = refStarts.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (refStarts[m] < t) lo = m + 1; else hi = m; }
    const d = Math.min(lo < refStarts.length ? Math.abs(refStarts[lo] - t) : Infinity, lo > 0 ? Math.abs(refStarts[lo - 1] - t) : Infinity);
    if (d <= tol) hit++;
  }
  return hit / Math.max(1, cues.length);
}
/** Align a speech-timed subtitle closely to a partner language (e.g. English) for crisp dual-subtitle display:
 *  1) Removes small residual release offsets (60-600 ms) that leave two languages blinking out of sync.
 *  2) Gently snaps 1-to-1 overlapping cue edges within 350 ms so both languages appear and vanish together.
 *  Never degrades voice alignment (checked against `loud` when given) and never clips or overlaps cues. */
function alignToRef(cues, refCues, loud = null) {
  if (!loud || !Array.isArray(cues) || cues.length < 20 || !Array.isArray(refCues) || refCues.length < 20) {
    return { cues, residualMs: 0, snapped: 0, hitsBefore: 0, hitsAfter: 0 };
  }
  const refs = refCues.filter((r) => r.end > r.start && r.end - r.start < 12000).sort((a, b) => a.start - b.start);
  if (refs.length < 20) return { cues, residualMs: 0, snapped: 0, hitsBefore: 0, hitsAfter: 0 };
  const refStarts = refs.map((r) => r.start);
  let work = [...cues].sort((a, b) => a.start - b.start).map((c) => ({ ...c }));
  const hitsBefore = +cueStartHits(work, refStarts, 0, 250).toFixed(3);
  const voiceBefore = score(work, loud);
  if (voiceBefore < FITS) return { cues, residualMs: 0, snapped: 0, hitsBefore, hitsAfter: hitsBefore };

  // 1. Residual global shift in [-600, +600] ms (20 ms steps)
  let bestDelta = 0; let bestHits = hitsBefore;
  for (let d = -600; d <= 600; d += 20) {
    const h = cueStartHits(work, refStarts, d, 250);
    if (h > bestHits + 1e-6) { bestHits = h; bestDelta = d; }
  }
  let residualMs = 0;
  if (Math.abs(bestDelta) >= 60 && bestHits >= hitsBefore + 0.04 && bestHits >= 0.25) {
    const shifted = work.map((c) => ({ ...c, start: Math.max(0, c.start + bestDelta), end: Math.max(200, c.end + bestDelta) }));
    if (safeTiming(work, shifted) && score(shifted, loud) >= voiceBefore) {
      work = shifted;
      residualMs = bestDelta;
    }
  }

  // 2. Overlap-verified cue-edge snapping (<= 350 ms) with 1-to-1 boundary protection
  const voicePreSnap = score(work, loud);
  const matchedRef = new Array(work.length).fill(-1);
  // A translation can split one cue or span several. Only snap unambiguous pairs.
  const claims = new Uint32Array(refs.length);
  let rHead = 0;
  for (let i = 0; i < work.length; i++) {
    const c = work[i]; const cDur = c.end - c.start;
    if (cDur <= 0 || cDur > 10000) continue;
    while (rHead < refs.length && refs[rHead].end < c.start - 400) rHead++;
    let bestJ = -1, overlaps = 0;
    for (let j = rHead; j < refs.length && refs[j].start <= c.end + 400; j++) {
      const r = refs[j];
      const ov = Math.min(c.end, r.end) - Math.max(c.start, r.start);
      if (ov <= 0) continue;
      overlaps++; claims[j]++;
      const minDur = Math.min(cDur, r.end - r.start);
      if (ov >= 0.5 * minDur && (Math.abs(c.start - r.start) <= 350 || Math.abs(c.end - r.end) <= 350)) {
        bestJ = j;
      }
    }
    if (overlaps === 1) matchedRef[i] = bestJ;
  }

  const cand = work.map((c) => ({ ...c }));
  let snapped = 0;
  for (let i = 0; i < cand.length; i++) {
    const j = matchedRef[i]; if (j < 0) continue;
    if (claims[j] !== 1) continue;
    const r = refs[j];
    const orig = work[i]; const c = cand[i];
    let changed = false;
    if (Math.abs(orig.start - r.start) <= 350 && Math.abs(orig.start - r.start) >= 30) {
      const prevEnd = i > 0 && work[i - 1].end <= orig.start ? cand[i - 1].end : 0;
      const ns = Math.max(prevEnd, r.start);
      if (c.end - ns >= Math.min(500, orig.end - orig.start)) { c.start = ns; changed = true; }
    }
    if (Math.abs(orig.end - r.end) <= 350 && Math.abs(orig.end - r.end) >= 30) {
      const nextStart = i + 1 < work.length && orig.end <= work[i + 1].start ? work[i + 1].start : Infinity;
      const ne = Math.min(nextStart, r.end);
      if (ne - c.start >= Math.min(500, orig.end - orig.start)) { c.end = ne; changed = true; }
    }
    if (c.end - c.start < orig.end - orig.start) cand[i] = { ...orig };
    else if (changed && (c.start !== orig.start || c.end !== orig.end)) snapped++;
  }
  let out = work;
  if (snapped && safeTiming(work, cand) && score(cand, loud) >= voicePreSnap &&
      cueStartHits(cand, refStarts) >= cueStartHits(work, refStarts)) out = cand; else snapped = 0;
  const hitsAfter = +cueStartHits(out, refStarts, 0, 250).toFixed(3);
  if (hitsAfter < hitsBefore || score(out, loud) < voiceBefore) {
    return { cues, residualMs: 0, snapped: 0, hitsBefore, hitsAfter: hitsBefore };
  }
  return { cues: out, residualMs, snapped, hitsBefore, hitsAfter };
}
const cuesOf = (file) => z.parseAny(z.decode(fs.readFileSync(file)).text).cues;
/** Checked already (data/subs-timing-done.txt: time, result, fit, subtitle path or <video id>/<track>; # starts a remark):
 *  true when `key` is listed and `file` hasn't changed since. */
let listed = null;
function doneBefore(key, file) {
  if (!listed) {
    listed = new Map(); let t = ''; try { t = fs.readFileSync(require('path').join(__dirname, '..', 'data', 'subs-timing-done.txt'), 'utf8'); } catch { /* none */ }
    for (const l of t.replace(/^\uFEFF/, '').split(/\r?\n/)) { const c = l.split('\t'); if (!l.startsWith('#') && c.length >= 4 && c[1] !== 'rejected') listed.set(c[3].toLowerCase(), Date.parse(c[0])); }
  }
  return fs.statSync(file).mtimeMs <= (listed.get(key.toLowerCase()) || 0);
}
module.exports = { speechCache, loudness, loudnessOf, check, score, safeTiming, align, fit, alignToRef, cueStartHits, cuesOf, doneBefore };

if (require.main === module) (async () => {
  const [video, ...subs] = process.argv.slice(2); const cfg = JSON.parse(fs.readFileSync(`${__dirname}/../config.json`, 'utf8').replace(/^﻿/, ''));
  if (!subs.length) { console.error('usage: node tools/subs-speech.js "<video>" "<subtitle>" ...'); process.exit(64); }
  const loud = await loudnessOf(video, cfg.ffmpegPath);
  for (const s of subs) console.log(s, JSON.stringify({ ...check(cuesOf(s), loud), fit: { ...fit(cuesOf(s), loud), cues: undefined } }));
})().catch((e) => { console.error(e.message); process.exitCode = 1; });
