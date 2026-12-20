#!/usr/bin/env node
'use strict';
// Subtitle tracks read out of a video (data/subs/<id>) that are cut off or empty: before Dec 13 2026 a restart or someone
// pressing play in the middle of reading left them half done (see lib/jobs.js, start()).
//
//   node tools/subs-complete-check.js [--fix] [--all]
//
// Suspects first, without touching the videos: an empty track, or one whose last line is more than 3 minutes before the
// last line of the video's other tracks (or 12% of the film before its end). --all: every track. Those are read again from
// the video to a temporary place and compared. --fix: where the new reading has more lines, the old folder is moved to
// data/interrupted-subs-2026-12-13/<id> and the new files take its place; tracks read from pictures stay as they are.
// The list goes to data/subs-complete-check.txt. Waits while something plays.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const ROOT = path.join(__dirname, '..');
const assvtt = require('../lib/assvtt');
const { unfinished, held } = require('../lib/arriving');
const cfg = require('../lib/config').load();
const DATA = cfg.dataDir;
const playing = () => { try { return Date.now() - fs.statSync(path.join(DATA, 'play.log')).mtimeMs < 5 * 60e3; } catch { return false; } };
const FIX = process.argv.includes('--fix'); const ALL = process.argv.includes('--all');
const db = JSON.parse(fs.readFileSync(path.join(DATA, 'library.json'), 'utf8'));
const SUBS = path.join(DATA, 'subs'); const ASIDE = path.join(DATA, 'interrupted-subs-backup');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const report = []; const say = (l) => { console.log(l); report.push(l); };
const styled = (s) => /^(ass|ssa)$/i.test(s.codec || '');
/** { lines, last (seconds) } of a .vtt, or null when it isn't there. */
function measure(file) {
  let t; try { t = fs.readFileSync(file, 'utf8'); } catch { return null; }
  let lines = 0; let last = 0;
  for (const m of t.matchAll(/(?:(\d+):)?(\d{2}):(\d{2})\.\d{3}\s*-->/g)) { lines++; last = Math.max(last, (+m[1] || 0) * 3600 + +m[2] * 60 + +m[3]); }
  return { lines, last };
}
const tracksOf = (f) => [...(f.probe.subtitles || []).filter((s) => s.text).map((s) => ({ s, name: `${s.index}`, from: f.path })),
  ...((f.sidecar && f.sidecar.subtitles) || []).filter((s) => s.text).map((s) => ({ s, name: `m${s.index}`, from: f.sidecar.path, side: true }))];
function suspect(f, tracks) {
  const d = f.probe.duration || 0; const top = Math.max(0, ...tracks.map((t) => (t.old ? t.old.last : 0)));
  const why = [];
  for (const t of tracks) {
    if (!t.old) why.push(`${t.name} missing`); else if (!t.old.lines) why.push(`${t.name} empty`);
    else if (!t.s.forced && t.old.lines > 20 && (top - t.old.last > 180 || (d && t.old.last < d * 0.88 && d - t.old.last > 180))) why.push(`${t.name} ends at ${Math.round(t.old.last / 60)} of ${Math.round(d / 60)} min`);
    else if (!t.s.forced && t.old.lines <= 20 && d > 1200) why.push(`${t.name} only ${t.old.lines} lines`);
  }
  return why;
}
function read(f, tracks, dir) {
  return new Promise((resolve, reject) => {
    const inputs = [...new Set(tracks.map((t) => t.from))]; const args = ['-v', 'error', '-nostdin', '-y', '-threads', '1'];
    if (inputs.length === 1 && tracks[0].side) args.push('-copyts'); // as lib/jobs.js does for a .mks read on its own
    for (const i of inputs) args.push('-i', i);
    for (const t of tracks) args.push('-map', `${inputs.indexOf(t.from)}:s:${t.s.index}`, ...(styled(t.s) ? ['-c:s', 'copy', '-f', 'ass', path.join(dir, `${t.name}.ass`)] : ['-c:s', 'webvtt', '-f', 'webvtt', path.join(dir, `${t.name}.vtt`)]));
    const p = spawn(cfg.ffmpegPath, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }); let err = '';
    try { os.setPriority(p.pid, os.constants.priority.PRIORITY_LOW); } catch { /* */ }
    let stopped = false; const watch = setInterval(() => { if (playing()) { stopped = true; p.kill(); } }, 5000);
    p.stderr.on('data', (d) => { err = (err + d).slice(-600); });
    p.on('error', (e) => { clearInterval(watch); reject(e); });
    p.on('close', (c) => { clearInterval(watch); if (stopped) return resolve(false); if (c) return reject(new Error(err.trim().split('\n').pop() || `ffmpeg ${c}`)); try { for (const t of tracks) if (styled(t.s)) assvtt.convertFile(path.join(dir, `${t.name}.ass`), path.join(dir, `${t.name}.vtt`)); resolve(true); } catch (e) { reject(e); } });
  });
}
(async () => {
  const files = Object.values(db.files).filter((f) => f.probe && !held(f.path) && tracksOf(f).length && fs.existsSync(path.join(SUBS, f.id)) && fs.existsSync(f.path));
  let looked = 0; let cut = 0; let cutTracks = 0; let redone = 0; let partial = 0; const list = [];
  for (const f of files) { const tracks = tracksOf(f).map((t) => ({ ...t, old: measure(path.join(SUBS, f.id, `${t.name}.vtt`)) })); const why = suspect(f, tracks); if (ALL || why.length) list.push({ f, tracks, why }); }
  say(`${new Date().toISOString()} ${files.length} videos with subtitle tracks, ${list.length} to read again and compare${FIX ? '' : ' (nothing is changed)'}`);
  for (const { f, tracks, why } of list) {
    const name = path.basename(f.path);
    if (Date.now() - Math.max(f.addedAt || 0, f.mtimeMs || 0) < 7 * 864e5 && await unfinished(f.path).catch(() => true)) { partial++; say(`still downloading: ${name} (${why.join(', ')})`); continue; }
    const tmp = path.join(ROOT, 'data', 'subs-check-tmp', f.id); let ok = false;
    try {
      while (!ok) { while (playing()) await sleep(30e3); fs.rmSync(tmp, { recursive: true, force: true }); fs.mkdirSync(tmp, { recursive: true }); ok = await read(f, tracks, tmp); }
    } catch (e) { say(`could not read: ${name}: ${e.message}`); fs.rmSync(tmp, { recursive: true, force: true }); continue; }
    looked++;
    const bad = tracks.filter((t) => { t.now = measure(path.join(tmp, `${t.name}.vtt`)); return t.now && t.now.lines > (t.old ? t.old.lines : 0) * 1.02 + 2; });
    if (bad.length) {
      cut++; cutTracks += bad.length;
      say(`CUT OFF: ${name}: ${bad.map((t) => `${t.s.language || '?'} ${t.name} had ${t.old ? t.old.lines : 0} of ${t.now.lines} lines`).join(', ')}`);
      if (FIX) {
        const dir = path.join(SUBS, f.id); let keep = path.join(ASIDE, f.id); for (let i = 2; fs.existsSync(keep); i++) keep = path.join(ASIDE, `${f.id}-${i}`);
        fs.cpSync(dir, keep, { recursive: true });
        for (const n of fs.readdirSync(tmp)) fs.renameSync(path.join(tmp, n), path.join(dir, n));
        for (const t of bad) if (fs.existsSync(path.join(dir, `${t.name}.cased.vtt`))) { fs.unlinkSync(path.join(dir, `${t.name}.cased.vtt`)); say(`  its corrected copy ${t.name}.cased.vtt was made from the cut-off one: to make again (tools/subs-recase.js)`); }
        redone++;
      }
      const base = f.path.slice(0, -path.extname(f.path).length); for (const l of ['zh', 'en', 'ko']) if (fs.existsSync(`${base}.${l}.srt`)) say(`  check ${path.basename(base)}.${l}.srt`);
    } else if (why.length) say(`fine as it is: ${name} (${why.join(', ')})`);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  say(`finished: ${looked} read again, ${cut} videos with ${cutTracks} cut-off tracks, ${redone} put right, ${partial} still downloading`);
  fs.writeFileSync(path.join(ROOT, 'data', 'subs-complete-check.txt'), `${report.join('\n')}\n`);
})().catch((e) => { console.error(e.stack); process.exitCode = 1; });
