'use strict';
// Is a new video whole? (Kong, Dec 14 2026: "automate this as new media is added". 56 of the new Marvel and X-Men downloads
// had blank holes, though qBittorrent showed them as 100%.) lib/arriving.js asks before anything else uses a new file, so
// a damaged one isn't converted (which would delete the original), read for subtitles or searched for. It is looked at
// again as soon as it changes, such as when qBittorrent has downloaded the missing parts.
//
//   node lib/check.js "<video>"     checks one file now
//
// Two tests: no stretch of nothing but zeros (parts a torrent app never wrote; 512 KB and up in the Marvel files), and
// the picture decodes at four places. Results: data/checks.json.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { quietMs, lookAgain } = require('./arriving');

const BLOCK = 64 * 1024;
const HOLE = 4; // blocks in a row: 256 KB
const POINTS = [0.05, 0.35, 0.65, 0.95];

/** Some MKVs keep zeros on purpose: an empty element (Void, id EC, then its length) of up to 2 MB after the header, as in
 *  Your Lie in April. Where that padding ends, or 0 when the zeros around `at` are not exactly such an element. */
async function paddingEnd(h, at) {
  const from = Math.max(0, at - BLOCK - 16); const b = Buffer.alloc(at - from); await h.read(b, 0, b.length, from);
  let s = b.length; while (s > 0 && !b[s - 1]) s--;
  for (let i = s - 1; i >= Math.max(0, s - 9); i--) {
    const len = b[i + 1] ? Math.clz32(b[i + 1]) - 23 : 0; // bytes the length takes
    if (b[i] !== 0xEC || !len || i + 1 + len < s || i + 1 + len > b.length) continue;
    let size = b[i + 1] & (0xFF >> len); for (let k = 1; k < len; k++) size = size * 256 + b[i + 1 + k];
    const end = from + i + 1 + len + size; const e = Buffer.alloc(2);
    if (end > at && (await h.read(e, 0, 2, end - 1)).bytesRead === 2 && !e[0] && e[1]) return end;
  }
  return 0;
}

/** Where the first blank hole starts, -1 (none), or null when stop() said so. */
async function firstHole(file, stop = () => false) {
  const h = await fs.promises.open(file, 'r');
  try {
    const buf = Buffer.alloc(64 * BLOCK); const zeros = Buffer.alloc(BLOCK); let at = 0; let run = 0;
    next: for (;;) {
      if (stop()) return null;
      const { bytesRead } = await h.read(buf, 0, buf.length, at);
      for (let i = 0; i + BLOCK <= bytesRead; i += BLOCK) {
        run = buf.compare(zeros, 0, BLOCK, i, i + BLOCK) === 0 ? run + 1 : 0;
        if (run !== HOLE) continue;
        const hole = at + i - (HOLE - 1) * BLOCK; const end = await paddingEnd(h, hole);
        if (!end) return hole;
        at = end; run = 0; continue next;
      }
      if (bytesRead < buf.length) return -1;
      at += bytesRead;
    }
  } finally { await h.close(); }
}

/** Pictures decoded in the two seconds from `at`. */
function framesAt(ffmpeg, file, at) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpeg, ['-v', 'error', '-nostdin', '-threads', '2', '-ss', at.toFixed(1), '-i', file, '-map', '0:V:0', '-t', '2', '-f', 'null', '-progress', 'pipe:1', '-'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    try { os.setPriority(p.pid, os.constants.priority.PRIORITY_LOW); } catch { /* runs at normal priority */ }
    let out = ''; const limit = setTimeout(() => p.kill(), 3 * 60e3);
    p.stdout.on('data', (d) => { out += d; });
    p.on('error', (e) => { clearTimeout(limit); reject(e); });
    p.on('close', () => { clearTimeout(limit); resolve(Number((out.match(/frame=\s*\d+/g) || ['0']).pop().replace(/\D/g, ''))); });
  });
}

/** What is wrong with a video: '' (nothing), a reason, or null when stop() said so. */
async function problem(ffmpeg, file, duration, stop = () => false) {
  const hole = await firstHole(file, stop);
  if (hole === null) return null;
  if (hole >= 0) return `part of the file is blank or not downloaded yet (from ${Math.round(hole / 1048576)} MB)`;
  for (const q of POINTS) {
    if (stop()) return null;
    // A last subtitle can make the stated length up to 9 % longer than the picture (Demon Slayer S02E05), hence 85 %.
    // shortcut: a video cut off after 85 % passes, compare with the real end of the picture if that ever happens.
    if (!(await framesAt(ffmpeg, file, duration * q)) && !(q === 0.95 && await framesAt(ffmpeg, file, duration * 0.85))) return `no picture at ${Math.round((duration * q) / 60)} min`;
  }
  return '';
}

class Checks {
  /** stop: true while the disk is needed for playback. */
  constructor(cfg, stop) {
    this.cfg = cfg; this.stop = stop; this.file = path.join(cfg.dataDir, 'checks.json'); this.turn = Promise.resolve(); this.now = null;
    this.lastPrune = 0;
    this.onWhole = null; // told when a file has been found whole
    this.waiting = () => false; // see watch()
    try { this.done = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { this.done = {}; }
    this.damagedMap = new Map();
    for (const [p, r] of Object.entries(this.done)) if (r && r.why) this.damagedMap.set(p, r);
  }

  known(f) { const r = this.done[f.path]; return r && r.size === f.size && r.mtimeMs === f.mtimeMs && !lookAgain(r) ? r : null; }

  /** Is this library file whole? null: no answer yet (something started playing). One file is read at a time. */
  whole(f) {
    const r = this.turn.then(async () => {
      if (!this.known(f)) {
        this.now = path.basename(f.path);
        const why = await problem(this.cfg.ffmpegPath, f.path, f.probe.duration, this.stop);
        if (why === null) return null;
        const st = await fs.promises.stat(f.path); // still growing or being written: no answer, the library will notice the change
        if (st.size !== f.size || Math.floor(st.mtimeMs) !== f.mtimeMs) return null;
        const entry = { size: f.size, mtimeMs: f.mtimeMs, why, at: Date.now() };
        this.done[f.path] = entry;
        if (why) this.damagedMap.set(f.path, entry); else this.damagedMap.delete(f.path);
        // Prune removed files asynchronously at most once an hour instead of sync-stating hundreds of paths per check.
        if (Date.now() - this.lastPrune > 3600e3) {
          this.lastPrune = Date.now();
          for (const p of Object.keys(this.done)) {
            try { await fs.promises.access(p); } catch { delete this.done[p]; this.damagedMap.delete(p); }
          }
        }
        const tmp = `${this.file}.tmp`;
        await fs.promises.writeFile(tmp, JSON.stringify(this.done, null, 1));
        await fs.promises.rename(tmp, this.file);
        if (why) console.log(`[check] NOT WHOLE ${path.basename(f.path)}: ${why}. Left alone until the file changes.`);
        else console.log(`[check] ${path.basename(f.path)} is fine`);
        if (!why && this.onWhole) this.onWhole(f.id);
      }
      const k = this.known(f); return k ? !k.why : null;
    }).finally(() => { this.now = null; });
    this.turn = r.catch(() => {});
    return r;
  }

  /** New files are checked even when nothing else asks about them (an MP4 that needs no work done): one every ten seconds at most,
   *  while no other background job reads the disk. */
  watch(lib, jobs, held) {
    const ids = new Set();
    lib.on('file-ready', (f) => { if (!f.replacedFrom && !this.known(f) && Date.now() - Math.max(f.addedAt || 0, f.mtimeMs || 0) < 7 * 864e5) ids.add(f.id); });
    // The newest one that has finished arriving (lib/arriving.js) and isn't on hold; the others stay for later.
    const quiet = (ms) => Date.now() - ms > quietMs();
    const next = () => {
      const list = [];
      for (const id of ids) { const x = lib.file(id); if (!x || !x.probe || this.known(x)) ids.delete(id); else if (quiet(x.mtimeMs)) list.push(x); }
      for (const x of list.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0))) {
        try { if (quiet(fs.statSync(x.path).mtimeMs) && !held(x.path)) return x; } catch { /* gone: the library will notice */ }
      }
      return null;
    };
    this.waiting = () => ids.size > 0 && !!next(); // conversions wait for these (lib/replace.js)
    setInterval(async () => {
      if (!ids.size || this.now || this.stop() || jobs.checking || jobs.backgroundBusy() || jobs.replacer.running) return;
      const f = next();
      if (!f) return;
      const { id } = f; ids.delete(id);
      jobs.checking = id;
      try { if ((await this.whole(f)) === null) ids.add(id); } catch (e) { console.error(`[check] ${f.path}: ${e.message}`); }
      jobs.checking = null;
      jobs.pump();
    }, 10e3).unref();
  }

  /** Files found damaged and not changed since. They count after a quiet day: until then they are most
   *  likely still downloading (a torrent app fills in many files at once, each in pieces). */
  damaged(filesOrLib) {
    if (!this.damagedMap.size) return [];
    const now = Date.now();
    const out = [];
    if (filesOrLib && typeof filesOrLib.fileId === 'function' && filesOrLib.db && filesOrLib.db.files) {
      for (const [p, r] of this.damagedMap) {
        const f = filesOrLib.db.files[filesOrLib.fileId(p)];
        if (f && f.size === r.size && f.mtimeMs === r.mtimeMs && now - f.mtimeMs > 864e5) out.push({ file: path.basename(f.path), why: r.why });
      }
      return out;
    }
    for (const f of filesOrLib || []) {
      const r = this.damagedMap.get(f.path);
      if (r && r.size === f.size && r.mtimeMs === f.mtimeMs && now - f.mtimeMs > 864e5) out.push({ file: path.basename(f.path), why: r.why });
    }
    return out;
  }
}

module.exports = { Checks, problem, firstHole };

if (require.main === module) (async () => {
  const cfg = require('./config').load(); const ff = require('./ffmpeg'); ff.init(cfg);
  const why = await problem(cfg.ffmpegPath, process.argv[2], (await ff.probe(process.argv[2])).duration);
  console.log(why ? `DAMAGED: ${why}` : 'fine'); process.exitCode = why ? 1 : 0;
})().catch((e) => { console.error(e.message); process.exitCode = 2; });
