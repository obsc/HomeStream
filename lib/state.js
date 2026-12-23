'use strict';
// Reading and writing the small JSON files that can't be made again (accounts, watch progress, fixed titles).
// A power cut or an unplugged USB drive can leave a file empty or half written. So a new version is on the disk before it
// takes the old one's place, a "<name>.bak" keeps the last good copy, and a damaged file is set aside and read from that
// copy, instead of starting empty and then saving the emptiness over everything.
const fs = require('fs');
const path = require('path');

const BUSY = ['EPERM', 'EBUSY', 'EACCES']; // a virus scanner or backup has the file open for a moment (Windows)
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bakOf = (file) => `${file}.bak`;
let serial = 0;
const tmpOf = (file) => `${file}.${process.pid}.${(serial += 1)}.tmp`;

function parseFile(file) {
  const data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  if (!data || typeof data !== 'object') throw new Error('not a JSON object');
  return data;
}

/** Read a state file. Missing: `fallback` (someone may have deleted it on purpose, so the copy is not brought back).
 *  Damaged: set aside as "<name>.bad-<time>" and read from the last good copy. */
function read(file, fallback) {
  let problem;
  for (let i = 0; i < 5; i++) {
    try { return parseFile(file); } catch (e) {
      if (e.code === 'ENOENT') return fallback;
      problem = e;
      if (!BUSY.includes(e.code)) break;
      sleepSync(100 * (i + 1));
    }
  }
  const name = path.basename(file);
  console.error(`[state] ${name} could not be read: ${problem.message.replace(/[\u0000-\u001f]/g, ' ')}`);
  try { fs.copyFileSync(file, `${file}.bad-${Date.now()}`); } catch { /* unreadable: nothing to keep */ }
  try {
    const data = parseFile(bakOf(file));
    console.error(`[state] ${name}: using the last good copy from ${fs.statSync(bakOf(file)).mtime.toISOString()}`);
    return data;
  } catch { return fallback; }
}

function put(file, text, mode) {
  const tmp = tmpOf(file);
  try {
    const fd = fs.openSync(tmp, 'w', mode);
    try { fs.writeFileSync(fd, text); try { fs.fsyncSync(fd); } catch { /* a drive that can't */ } } finally { fs.closeSync(fd); }
    for (let i = 0; ; i++) {
      try { fs.renameSync(tmp, file); return; } catch (e) {
        if (!BUSY.includes(e.code) || i === 3) throw e;
        sleepSync(40 * (i + 1));
      }
    }
  } catch (e) { try { fs.unlinkSync(tmp); } catch { /* */ } throw e; }
}

async function putAsync(file, text, mode, cancelled) {
  const tmp = tmpOf(file);
  try {
    const fh = await fs.promises.open(tmp, 'w', mode);
    try { await fh.writeFile(text); await fh.sync().catch(() => {}); } finally { await fh.close(); }
    for (let i = 0; ; i++) {
      if (cancelled()) { await fs.promises.unlink(tmp).catch(() => {}); return false; }
      try { await fs.promises.rename(tmp, file); return true; } catch (e) {
        if (!BUSY.includes(e.code) || i === 3) throw e;
        await sleep(40 * (i + 1));
      }
    }
  } catch (e) { await fs.promises.unlink(tmp).catch(() => {}); throw e; }
}

// How old the copy of a big, often saved file (library.json) may get. Small files are copied on every save, so that a removed
// account or a changed password can't come back from an old copy.
const BIG = 1 << 20;
const BAK_EVERY = 6 * 3600e3;
function copyDue(file, text) {
  if (text.length < BIG) return true;
  try { return Date.now() - fs.statSync(bakOf(file)).mtimeMs > BAK_EVERY; } catch { return true; }
}

const syncWrites = new Map(); // file -> how many synchronous saves it has had
const queues = new Map(); // file -> its last queued save

/** `copy: false`: for files that can be made again, which need no copy. */
function write(file, text, { mode, copy = true } = {}) {
  syncWrites.set(file, (syncWrites.get(file) || 0) + 1);
  put(file, text, mode);
  if (copy && copyDue(file, text)) try { put(bakOf(file), text, mode); } catch (e) { console.error(`[state] no copy of ${path.basename(file)}: ${e.message}`); }
}

/** The same without holding up the server. Saves of one file go one after the other, and one that is still waiting when a
 *  synchronous save comes (on the way out) is dropped: it holds older data. */
function writeAsync(file, text, { mode, copy = true, cancelled = () => false } = {}) {
  const at = syncWrites.get(file);
  const old = () => cancelled() || syncWrites.get(file) !== at;
  const job = (queues.get(file) || Promise.resolve()).catch(() => {}).then(async () => {
    if (old() || !await putAsync(file, text, mode, old)) return;
    if (copy && copyDue(file, text)) await putAsync(bakOf(file), text, mode, old).catch((e) => console.error(`[state] no copy of ${path.basename(file)}: ${e.message}`));
  });
  queues.set(file, job);
  const done = () => { if (queues.get(file) === job) queues.delete(file); };
  job.then(done, done);
  return job;
}

module.exports = { read, write, writeAsync };
