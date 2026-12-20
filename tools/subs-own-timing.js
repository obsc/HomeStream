#!/usr/bin/env node
'use strict';
// The subtitles that came inside a video, checked against when people talk, and put right in Home Stream's own copy (Kong, Dec 13
// 2026, about The Good Wife's English, up to 1.4 s off: "Yes fix anything"). The video files are never changed.
//
//   node tools/subs-own-timing.js [--fix] [--show TEXT] [--limit N] [--offline]
//
// Every English, Chinese and Korean track with speech in it (no signs, songs or commentary) is compared with the sound
// (tools/subs-speech.js). Whole stretches that are off are moved. English whose lines are unevenly off gets its times from a
// better-timed release of the same episode, found as lib/subfetch.js finds them and matched by the words: the sound alone
// can't place single lines (tested Dec 13: it made one episode worse). What still doesn't fit is listed, not guessed at.
// Styled (ASS) tracks are only listed: the player draws those from the original script.
//
// --fix writes data/subs/<id>/<track>.cased.vtt, which the server sends instead of <track>.vtt, and keeps a copy in
// data/subs-corrected/<sha1 of the original track>.vtt: lib/jobs.js puts it back whenever the track is read out again.
// English moves also go to data/subs-offsets.json, for tools/subs-recase.js. Subtitle files beside the video that were timed
// to the old English move along where that fits the sound better. Originals: data/subs-timing-backup. Results: data/subs-own-timing.json.
// Processor, disk and network only; waits while something plays or a game is on.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const S = require('./subs-speech');
const z = require('./subs-zh');
const F = require('../lib/subfetch');
const { held } = require('../lib/arriving');
const cfg = require('../lib/config').load();
const DATA = cfg.dataDir; const CORRECTED = path.join(DATA, 'subs-corrected');
const playing = () => { try { return Date.now() - fs.statSync(path.join(DATA, 'play.log')).mtimeMs < 5 * 60e3; } catch { return false; } };
const argv = process.argv.slice(2); const val = (n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : '');
const VIDEO = val('--video-id');
const RECHECK = !!VIDEO && argv.includes('--recheck');
const FIX = argv.includes('--fix'); const SHOW = val('--show').toLowerCase(); const LIMIT = Number(val('--limit')) || Infinity; const OFFLINE = argv.includes('--offline');
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^﻿/, '')); } catch { return d; } };
const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(`${file}.part`, text, 'utf8'); fs.renameSync(`${file}.part`, file); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); const pad = (n) => String(n).padStart(2, '0');
const textOf = (file) => z.decode(fs.readFileSync(file)).text.replace(/\r/g, '');
const STATE = path.join(DATA, 'subs-own-timing.json'); const OFFSETS = path.join(DATA, 'subs-offsets.json');
const backup = (file) => { const to = path.join(DATA, 'subs-timing-backup', file.replace(/^([a-z]):/i, '$1')); if (!fs.existsSync(to)) { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(file, to); } };

// ------------------------------------------------------------------ moves: [[ms into the track, ms to add], ...], straight lines between
function at(curve, t) {
  if (t <= curve[0][0]) return curve[0][1];
  let lo = 0; let hi = curve.length - 1; if (t >= curve[hi][0]) return curve[hi][1];
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (curve[m][0] <= t) lo = m; else hi = m; }
  const [a, x] = curve[lo]; const [b, y] = curve[hi]; return x + ((y - x) * (t - a)) / Math.max(1, b - a);
}
const moveCues = (cues, curve) => cues.map((c) => { const d = Math.round(at(curve, c.start)); return { ...c, start: Math.max(0, c.start + d), end: Math.max(c.start + d + 200, c.end + d) }; });
const ms = (t) => { const p = t.replace(',', '.').split(':').map(Number); return Math.round(p.reduce((a, b) => a * 60 + b, 0) * 1000); };
/** Only the times in the file change; everything else in it stays as it is. */
function moveText(text, curve, comma) {
  const f = (v) => { const s = z.toSrt([{ start: Math.max(0, v), end: Math.max(0, v), text: 'x' }]).split('\r\n')[1].split(' ')[0]; return comma ? s : s.replace(',', '.'); };
  return text.replace(/^((?:\d+:)?\d{1,2}:\d{2}[.,]\d{3})(\s*-->\s*)((?:\d+:)?\d{1,2}:\d{2}[.,]\d{3})/gm, (_, a, mid, b) => { const s = ms(a); const d = Math.round(at(curve, s)); return `${f(s + d)}${mid}${f(Math.max(s + d + 200, ms(b) + d))}`; });
}
const stepCurve = (moves) => moves.flatMap((m, i) => (i ? [[m.at - 1, moves[i - 1].offset], [m.at, m.offset]] : [[m.at, m.offset]]));

// ------------------------------------------------------------------ times from a better-timed English release
const seq = (t) => t.toLowerCase().replace(/<[^>]+>|\[[^\]]*\]|\([^)]*\)/g, ' ').replace(/[’]/g, "'").match(/[a-z0-9']+/g) || [];
/** Where our lines are in theirs: a curve, and the share of our lines it rests on. Releases split lines differently, so the
 *  first words of each line are looked for in their running text; within a line, time is shared out by word. */
function byWords(ours, theirs) {
  const W = []; for (const c of theirs) { const w = seq(c.text); const long = Math.min(c.end - c.start, 400 * w.length); w.forEach((x, i) => W.push({ x, t: c.start + (long * i) / w.length, first: i === 0 })); }
  const pts = []; let n = 0; let from = 0;
  for (const c of [...ours].sort((a, b) => a.start - b.start)) {
    const w = seq(c.text); if (w.length < 2) continue; n++;
    const k = Math.min(4, w.length); let best = null;
    while (from < W.length && W[from].t < c.start - 8000) from++;
    for (let p = from; p + k <= W.length && W[p].t <= c.start + 8000; p++) {
      let same = 0; while (same < k && W[p + same].x === w[same]) same++;
      if (same < k) continue;
      const score = k + (W[p].first ? 1 : 0) - Math.abs(W[p].t - c.start) / 4000; if (!best || score > best.score) best = { score, d: W[p].t - c.start };
    }
    if (best) pts.push([c.start, best.d]);
  }
  // A line matched to a repeat of itself elsewhere stands out from its neighbours.
  const med = (l) => [...l].sort((a, b) => a - b)[l.length >> 1];
  const curve = pts.filter(([, d], i) => Math.abs(d - med(pts.slice(Math.max(0, i - 4), i + 5).map((p) => p[1]))) <= 1500);
  return { curve, share: curve.length / Math.max(1, n) };
}async function releases(f, item) {
  const p = f.parsed || {}; const ep = p.type === 'episode'; const own = f.replacedFrom || path.basename(f.path); const title = item.title || p.title || '';
  const job = { video: f.path, kind: ep ? 'episode' : 'movie', title, year: Number(item.year || p.year) || null, season: ep ? p.season : null, episode: ep ? p.episode : null, duration: f.probe.duration, names: [title, p.title].filter(Boolean) };
  const found = []; for (const q of [own, ep ? `${title} S${pad(p.season)}E${pad(p.episode)}` : `${title} ${job.year || ''}`.trim()]) { try { found.push(...await F.search(q)); } catch { /* next */ } }
  const out = [];
  for (const { c } of F.rank(found, 'en', job, true).filter((x) => x.m === 2).slice(0, 8)) { try { const cues = F.extract(F.textOf(await F.load(c), 'en'), 'en').cues; if (cues.length > 100) out.push({ name: c.name, cues }); } catch { /* next */ } }
  return out;
}

// ------------------------------------------------------------------ one video
const audio = require('../lib/audio');
const LANG = (s) => {
  const l = String(s.language || '').toLowerCase().split(/[-_]/)[0];
  if (!l || l === 'und' || l === 'zxx') return '';
  if (/^(en|eng|enm)$/.test(l)) return 'en';
  if (/^(zh|chi|zho|cmn|yue|chs|cht)$/.test(l)) return 'zh';
  if (/^(ko|kor)$/.test(l)) return 'ko';
  return audio.langCode(l) || l;
};
function tracksOf(f) {
  const dir = path.join(DATA, 'subs', f.id); const out = [];
  for (const [list, pre] of [[(f.probe && f.probe.subtitles) || [], ''], [(f.sidecar && f.sidecar.subtitles) || [], 'm']]) for (const s of list) {
    const lang = LANG(s); const name = `${pre}${s.index}`; const file = path.join(dir, `${name}.vtt`);
    if (!lang || s.forced || /forced|signs?\b|songs?\b|comment/i.test(String(s.title || '')) || !fs.existsSync(file)) continue;
    const cased = path.join(dir, `${name}.cased.vtt`); const fresh = fs.existsSync(cased) && fs.statSync(cased).mtimeMs >= fs.statSync(file).mtimeMs;
    out.push({ lang, name, file, cased, shown: fresh ? cased : file, styled: /^(ass|ssa)$/i.test(s.codec || '') });
  }
  return out;
}
/** Re-timed before: its corrected copy is newer than the track. */
const corrected = (t) => { try { return fs.statSync(path.join(CORRECTED, `${crypto.createHash('sha1').update(fs.readFileSync(t.file)).digest('hex')}.vtt`)).mtimeMs > fs.statSync(t.file).mtimeMs; } catch { return false; } };
async function one(f, item, offsets) {
  const tracks = tracksOf(f).filter((t) => RECHECK || !S.doneBefore(`${f.id}/${t.name}`, t.file) && !corrected(t)).map((t) => ({ ...t, text: textOf(t.shown) })).map((t) => ({ ...t, cues: z.parseAny(t.text).cues.filter((c) => c.text && c.text.trim()) })).filter((t) => t.cues.length >= 50);
  if (!tracks.length) return [];
  const loud = await S.loudnessOf(f.path, cfg.ffmpegPath);
  for (const t of tracks) t.fit = S.fit(t.cues, loud);
  const top = Math.max(...tracks.map((t) => t.fit.height)); let list = null; const res = [];
  for (const t of tracks) {
    const r = { track: t.name, lang: t.lang, lines: t.cues.length, before: S.check(t.cues, loud).now, after: t.fit.height }; res.push(r);
    let curve = t.fit.moved ? stepCurve(t.fit.moves) : null;
    if (t.fit.height < 0.1) { r.result = top >= 0.15 ? 'does not fit' : 'sound cannot tell'; curve = null; }
    if (t.lang === 'en' && t.fit.height < 0.3 && !OFFLINE && !t.styled) {
      if (!list) list = (await releases(f, item)).map((x) => ({ ...x, fit: S.fit(x.cues, loud) })).sort((a, b) => b.fit.height - a.fit.height);
      let top = t.fit.height + 0.02;
      for (const x of list.filter((y) => y.fit.height >= t.fit.height + 0.02).slice(0, 5)) {
        const m = byWords(t.cues, x.fit.cues); if (m.share < 0.7 || m.curve.length < 50) continue;
        const h = S.check(moveCues(t.cues, m.curve), loud).now; if (h > top) { top = h; curve = m.curve; r.after = h; r.from = x.name; r.share = +m.share.toFixed(2); r.result = undefined; }
      }
    }
    if (!curve) { r.result = r.result || 'good'; continue; }
    const size = t.cues.map((c) => Math.abs(at(curve, c.start))).sort((a, b) => a - b); r.typical = Math.round(size[size.length >> 1]); r.most = Math.round(size[Math.floor(size.length * 0.98)]);
    if (r.most < 200) { r.result = 'good'; continue; }
    if (t.styled) { r.result = 'off, styled: left alone'; continue; }
    if (offsets[`${f.id}/${t.name}`]) { r.result = 'off, moved before: left alone'; continue; }
    const candidate = moveCues(t.cues, curve);
    if (!S.safeTiming(t.cues, candidate) || S.score(candidate, loud) <= S.score(t.cues, loud)) {
      r.result = 'uncertain: left alone'; r.after = r.before; continue;
    }
    r.after = +S.score(candidate, loud).toFixed(3);
    r.result = FIX ? 're-timed' : 'would re-time';
    if (!FIX) continue;
    const moved = moveText(t.text, curve); if (t.shown === t.cased) backup(t.cased);
    put(t.cased, moved); put(path.join(CORRECTED, `${crypto.createHash('sha1').update(fs.readFileSync(t.file)).digest('hex')}.vtt`), moved);
    if (t.lang === 'en') { offsets[`${f.id}/${t.name}`] = curve.map(([a, d]) => [Math.round(a), Math.round(d)]); put(OFFSETS, `${JSON.stringify(offsets)}\n`); }
    if (t.lang !== 'en' || RECHECK) continue;
    // Files beside the video that were timed to this English.
    const base = f.path.slice(0, -path.extname(f.path).length); const starts = new Set(t.cues.map((c) => c.start));
    for (const l of ['zh', 'ko']) {
      const file = `${base}.${l}.srt`; if (!fs.existsSync(file)) continue;
      const text = textOf(file); const cues = z.parseAny(text).cues; const same = cues.filter((c) => starts.has(c.start)).length >= 0.8 * cues.length; // translated from it
      const movedCues = moveCues(cues, curve);
      if (S.safeTiming(cues, movedCues) && S.score(movedCues, loud) >= S.score(cues, loud) + (same ? 0.005 : 0.01)) { backup(file); put(file, moveText(text, curve, true)); (r.along = r.along || []).push(`${l}.srt`); }
    }
  }
  return res;
}
(async () => {
  const db = read(path.join(DATA, 'library.json'), { files: {}, items: {} }); const state = read(STATE, {}); const total = {};
  const files = Object.values(db.files).filter((f) => (!VIDEO || f.id === VIDEO) && f.probe && f.itemKey && (!SHOW || `${f.itemKey} ${f.path}`.toLowerCase().includes(SHOW)) && !held(f.path) && fs.existsSync(f.path)).sort((a, b) => a.path.localeCompare(b.path));
  if (VIDEO && !files.length) throw new Error('Video unavailable for timing');
  let n = 0; console.log(`${new Date().toISOString()} ${files.length} videos${FIX ? '' : ' (nothing is changed)'}`);
  for (const f of files) {
    if (n >= LIMIT) break; const key = f.id; const sig = tracksOf(f).map((t) => `${t.name}:${fs.statSync(t.file).mtimeMs}`).join(' ');
    if (!sig || (!RECHECK && state[key] && state[key].sig === sig && state[key].fix >= FIX)) continue;
    if (playing()) { console.log('  waiting: a game or a video is on'); while (playing()) await sleep(30e3); }
    n++; let res; try { res = await one(f, db.items[f.itemKey] || {}, read(OFFSETS, {})); } catch (e) { console.log(`error        ${path.basename(f.path)}: ${e.message}`); total.error = (total.error || 0) + 1; continue; }
    state[key] = { name: path.basename(f.path), sig, fix: FIX, tracks: res }; put(STATE, JSON.stringify(state, null, 1));
    for (const r of res) { total[r.result] = (total[r.result] || 0) + 1; console.log(`${r.result.padEnd(14)} ${r.lang} ${r.track.padEnd(3)} ${path.basename(f.path).slice(0, 56)}  fit ${r.before} to ${r.after}${r.typical != null ? `, moved ${r.typical} ms typically, ${r.most} at most` : ''}${r.from ? `, times from ${r.from} (${Math.round(r.share * 100)}% of lines matched)` : ''}${r.along ? `, also ${r.along.join(' ')}` : ''}`); }
  }
  console.log(`finished: ${n} videos, tracks ${JSON.stringify(total)}`);
})().catch((e) => { console.error(e.stack); process.exitCode = 1; });
module.exports = { moveText, at, byWords };
