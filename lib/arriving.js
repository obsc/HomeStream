'use strict';
// Is a video still being downloaded? Asked before anything reads a whole new file (subtitles, iPhone copy, MKV to MP4,
// subtitle search). Dec 13 2026: half-downloaded Marvel films were read over and over while the drive was busy saving them.
const fs = require('fs');
const path = require('path');

const DAY = 864e5;
const whole = new Set(); // path|size|mtime of files found to be complete

/** How long a file must be unchanged before it counts as finished. When Windows qBittorrent has "Append .!qB
 *  extension to incomplete files" enabled, files only take their final name once complete (5 s); otherwise 60 s. */
const QBT = process.platform === 'win32' && process.env.APPDATA
  ? path.join(process.env.APPDATA, 'qBittorrent', 'qBittorrent.ini') : '';
let qbt = { checked: 0, mtime: -1, marks: false };
function quietMs() {
  if (QBT && Date.now() - qbt.checked > 10e3) {
    qbt.checked = Date.now();
    try {
      const m = fs.statSync(QBT).mtimeMs;
      if (m !== qbt.mtime) { qbt.marks = /^Session\\AddExtensionToIncompleteFiles=true\s*$/mi.test(fs.readFileSync(QBT, 'utf8')); qbt.mtime = m; }
    } catch { qbt.marks = false; qbt.mtime = -1; }
  }
  return qbt.marks ? 5e3 : 60e3;
}
/** A damaged file that was looked at minutes after its last write may still have been on its way to the disk: one more look, ten minutes later. */
const lookAgain = (r) => !!r.why && r.at - r.mtimeMs < 10 * 60e3 && Date.now() - r.at > 10 * 60e3;

/** Torrent programs give a file its full size at once; parts not there yet read as zeros.
 *  (Dec 13 2026: X-Men First Class got a 41-line Chinese file made from the first part of its own track.) */
async function unfinished(file) {
  const h = await fs.promises.open(file, 'r');
  try {
    const st = await h.stat(); if (Date.now() - st.mtimeMs < quietMs() || fs.existsSync(`${file}.!qB`)) return true;
    const b = Buffer.alloc(4096); const zeros = Buffer.alloc(4096); let empty = 0;
    // Skip the first 2.5 MB header/EBML Void padding region on files > 8 MB so valid MKVs with Void padding don't false-positive.
    const startOff = st.size > 8 * 1024 * 1024 ? Math.min(2.5 * 1024 * 1024, Math.floor(st.size * 0.1)) : 0;
    const span = Math.max(0, st.size - 4096 - startOff);
    for (let i = 0; i < 300; i++) {
      const { bytesRead } = await h.read(b, 0, 4096, Math.floor(startOff + span * (i / 299)));
      if (bytesRead === 4096 && b.equals(zeros) && ++empty > 1) return true;
    }
    return false;
  } finally { await h.close(); }
}

/** Put on hold by hand: data/hold.txt lists folders or files, one path per line (# starts a remark). Cached by mtime so
 *  deleting the file or a line lifts the hold at once without re-reading disk on every check. */
let dataDir = path.join(__dirname, '..', 'data');
function init(cfg) { if (cfg && cfg.dataDir) { dataDir = cfg.dataDir; holdCache.mtime = -1; checksCache.mtime = -1; } }
const holdPath = () => path.join(dataDir, 'hold.txt');
const checksPath = () => path.join(dataDir, 'checks.json');
let holdCache = { checked: 0, mtime: -1, entries: [] };
let checksCache = { checked: 0, mtime: -1, data: {} };

function holdEntries() {
  const now = Date.now();
  if (now - holdCache.checked < 2000) return holdCache.entries;
  holdCache.checked = now;
  try {
    const p = holdPath();
    const m = fs.statSync(p).mtimeMs;
    if (m !== holdCache.mtime) {
      const t = fs.readFileSync(p, 'utf8');
      holdCache.mtime = m;
      holdCache.entries = t.split(/\r?\n/).map((l) => l.replace(/^\uFEFF/, '').trim()).filter((l) => l && !l.startsWith('#'))
        .map((l) => path.resolve(l).toLowerCase());
    }
  } catch { holdCache.mtime = -1; holdCache.entries = []; }
  return holdCache.entries;
}

function checkRecord(file) {
  if (arriving.checks && arriving.checks.done) return arriving.checks.done[file] || null;
  const now = Date.now();
  if (now - checksCache.checked >= 2000) {
    checksCache.checked = now;
    try {
      const p = checksPath();
      const m = fs.statSync(p).mtimeMs;
      if (m !== checksCache.mtime) { checksCache.data = JSON.parse(fs.readFileSync(p, 'utf8')); checksCache.mtime = m; }
    } catch { checksCache.mtime = -1; checksCache.data = {}; }
  }
  return checksCache.data[file] || null;
}

function held(file) {
  // Found damaged and not changed since (lib/check.js)
  try {
    const r = checkRecord(file);
    if (r && r.why && !lookAgain(r) && Math.floor(fs.statSync(file).mtimeMs) === Math.floor(r.mtimeMs)) return true;
  } catch { /* nothing checked yet */ }
  const entries = holdEntries();
  if (!entries.length) return false;
  const p = path.resolve(file).toLowerCase();
  return entries.some((h) => p === h || p.startsWith(h + path.sep));
}

/** The same for a file of the library. Not asked of files older than a week or made by Home Stream itself; a file
 *  found complete is not looked at again until it changes. One that can't be opened counts as still arriving.
 *  quick: only the 300 samples, so that a new video's subtitles come out at once; the whole file is read before anything else is done with it. */
async function arriving(f, quick = false) {
  if (held(f.path)) return true;
  if (f.replacedFrom || Date.now() - Math.max(f.addedAt || 0, f.mtimeMs || 0) > 7 * DAY) return false;
  const key = `${f.path}|${f.size}|${f.mtimeMs}`;
  if (whole.has(key)) return false;
  if (await unfinished(f.path).catch(() => true)) return true;
  if (quick) return false;
  // Damaged, or not looked at yet because something plays: left alone too, until the file changes (lib/check.js).
  if (arriving.checks && !(await arriving.checks.whole(f).catch((e) => console.error(`[check] ${f.path}: ${e.message}`)))) return true;
  whole.add(key);
  return false;
}

module.exports = { init, arriving, unfinished, held, quietMs, lookAgain };