'use strict';
// Do subtitles come when people talk? Home Stream checks every video's, in the background, and keeps at it: first what is
// in the library, then whatever is added or changes (Kong, Dec 15 2026: "So it's part of the homestream server that'll
// work on it after I restart right").
//
// The work itself is in tools/subs-own-timing.js (tracks that came with the video: a corrected copy in data/subs-corrected
// is shown, the video isn't touched) and tools/subs-timing.js (subtitle files that were added; the old one goes to
// data/subs-timing-backup). One video at a time, each in a process of its own at the lowest priority, ended when something
// plays or a Steam game starts and begun again later. Not started while the drive is busy. Files you added yourself are
// checked by lib/dropped.js. English files that may have come with a download are only measured.
// data/timing.json: what has been looked at. data/subs-timing-report.txt: what doesn't fit and was left alone.
// data/subs-timing-done.txt: every track. "subtitleTiming": false in config.json turns it off.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');

const ROOT = path.join(__dirname, '..');
const { speechCache } = require('../tools/subs-speech');
const { held } = require('./arriving');
const VERSION = 'v2 ';
const DAY = 864e5;
const LIMIT = 45 * 60e3; // a 4K film has to be read from start to end
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms).unref(); });
const run = (cmd, args, ms) => new Promise((resolve) => { execFile(cmd, args, { windowsHide: true, timeout: ms }, (e, out) => resolve(e ? '' : String(out))); });
const LINE = /^(\S.*?)\s+([a-z]{2,3}) (.+?)\s+fit (-?[\d.]+)(?: to (-?[\d.]+))?/;
const FINE = /^(good|re-timed|moved)$/;

class Timing {
  constructor(cfg, lib, jobs) {
    this.cfg = cfg; this.lib = lib; this.jobs = jobs; this.enabled = cfg.subtitleTiming !== false && process.platform === 'win32';
    this.file = path.join(cfg.dataDir, 'timing.json'); this.child = null; this.now = null;
    this.progress = { phase: this.enabled ? 'Starting' : 'Disabled', total: 0, done: 0, deferred: 0, failed: 0, checked: 0, moved: 0 };
    this.failed = new Map(); // video id -> when a tool failed on it: tried again a day later
    this.state = { videos: {}, checked: 0, moved: 0, flagged: 0, rejected: 0 };
    try { Object.assign(this.state, JSON.parse(fs.readFileSync(this.file, 'utf8'))); } catch { /* first run */ }
  }

  start(delay = 5000) {
    if (!this.enabled) return;
    console.log('[timing] on: subtitles are compared with the voices while nothing plays');
    const round = () => this.round().catch((e) => {
      this.now = null;
      this.progress.phase = 'Error · retrying in 10 minutes';
      console.error(`[timing] ${e.stack || e.message}`);
    }).then(() => setTimeout(round, 10 * 60e3).unref());
    setTimeout(round, delay).unref();
  }

  /** The subtitles a video has: "name:time" of each, '' when there are none. */
  async signature(f) {
    const dir = path.join(this.cfg.dataDir, 'subs', f.id); const base = f.path.slice(0, -path.extname(f.path).length); const out = [];
    const look = async (file, name) => { try { const m = Math.floor((await fs.promises.stat(file)).mtimeMs); out.push(`${name}:${m}`); } catch { /* */ } };
    let names = []; try { names = await fs.promises.readdir(dir); } catch { /* none taken out */ }
    for (const n of names.filter((x) => /^m?\d+\.vtt$/.test(x)).sort()) await look(path.join(dir, n), n);
    const stem = path.basename(base).toLowerCase();
    let siblings = []; try { siblings = await fs.promises.readdir(path.dirname(f.path)); } catch { /* */ }
    for (const n of siblings.sort()) {
      const low = n.toLowerCase();
      if (!low.startsWith(stem + '.') || !low.endsWith('.srt')) continue;
      const tag = low.slice(stem.length + 1, -4);
      if (/^[a-z]{2,3}(-[a-z0-9]{2,8})?$/.test(tag)) await look(path.join(path.dirname(f.path), n), tag);
    }
    return { sig: out.join(' ') };
  }

  /** Videos with subtitles not checked yet: recently added first, then alphabetical. */
  async list() {
    const out = [];
    const counts = this.progress;
    counts.phase = 'Scanning library';
    counts.done = counts.total = counts.deferred = counts.failed = 0;
    for (const f of Object.values(this.lib.db.files)) {
      if (!f.probe || !f.itemKey || f.missingSince || !(f.probe.audio || []).length) continue;
      const fresh = Date.now() - Math.max(f.addedAt || 0, f.mtimeMs || 0) < 7 * DAY;
      const r = this.jobs.checks && this.jobs.checks.known(f);
      // Not yet found whole, or about to become an MP4 (which would make it a new file to read again).
      if ((r && r.why) || (fresh && !f.replacedFrom && !r) || this.jobs.subsPending(f) || (this.jobs.replacer && this.jobs.replacer.willReplace(f)) || held(f.path)) { counts.deferred++; continue; }
      const { sig } = await this.signature(f);
      if (!sig) continue;
      counts.total++;
      if (this.state.videos[f.id] === VERSION + sig) { counts.done++; continue; }
      if (Date.now() - (this.failed.get(f.id) || 0) < DAY) { counts.failed++; continue; }
      const cached = fs.existsSync(speechCache(f.path, f.size));
      const turn = Date.now() - (f.addedAt || 0) < DAY ? 0 : 1;
      out.push({ f, sig, turn, cached });
    }
    return out.sort((a, b) => Number(b.cached) - Number(a.cached) || a.turn - b.turn || a.f.path.localeCompare(b.f.path));
  }

  /** A Steam game is running (it wants the processor and the drive for itself). Looked up twice a minute at most. */
  async gaming() {
    if (Date.now() - (this.gameAt || 0) > 30e3) { this.gameAt = Date.now(); this.game = /0x[0-9a-f]*[1-9a-f][0-9a-f]*\s*$/i.test((await run('reg', ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'RunningAppID'], 5000)).trim()); }
    return this.game;
  }
  /** Is the drive busy (a download, a recheck)? Asked while nothing of this runs. */
  async driveBusy(file) {
    const out = await run('typeperf', [`\\LogicalDisk(${path.parse(file).root.slice(0, 2)})\\% Idle Time`, '-sc', '1', '-si', '4'], 15e3);
    const v = Number((out.match(/^"\d[^"]*","([\d.]+)"/m) || [])[1]);
    return Number.isFinite(v) && v < 30; // no answer: not held up by that
  }
  working() { return this.jobs.backgroundBusy() || !!this.jobs.checking || this.jobs.subtitlesWaiting() || !!(this.jobs.replacer && this.jobs.replacer.running); }

  /** One of the tools on one video: its result lines, or null when it was ended. */
  tool(name, args) {
    return new Promise((resolve) => {
      let out = ''; let err = ''; let ended = false;
      const child = spawn(process.execPath, [path.join(ROOT, 'tools', name), ...args], { windowsHide: true, cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
      this.child = child;
      try { os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW); } catch { /* */ }
      child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { err = (err + d).slice(-1000); });
      const killTree = () => {
        if (process.platform === 'win32' && child.pid) { try { spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch { /* */ } }
        try { child.kill(); } catch { /* */ }
      };
      const end = () => { if (child.exitCode !== null || child.signalCode !== null) return; ended = true; killTree(); };
      const watch = setInterval(() => { if (this.jobs.streamingRecently()) end(); else this.gaming().then((g) => { if (g) end(); }); }, 5000);
      const limit = setTimeout(() => { err = `stopped after ${LIMIT / 60e3} minutes`; killTree(); }, LIMIT);
      child.on('error', (e) => { err = e.message; });
      child.on('close', (code) => {
        clearInterval(watch); clearTimeout(limit); this.child = null;
        if (ended) return resolve(null);
        const lines = out.split(/\r?\n/).map((l) => l.match(LINE)).filter(Boolean).map((m) => ({ result: m[1].trim(), lang: m[2], track: m[3].trim().split(/\s/)[0], was: +m[4], fit: +(m[5] || m[4]) }));
        const bad = (out.match(/^error\s.*$/m) || [])[0] || (code ? err.trim().split('\n').pop() || `code ${code}` : '');
        if (bad) lines.push({ result: 'error', lang: '', track: '', note: bad.replace(/\s+/g, ' ') });
        resolve(lines);
      });
    });
  }

  async round() {
    const list = await this.list();
    const p = this.progress;
    this.now = null;
    p.next = null;
    if (!list.length) { p.phase = p.failed ? 'Waiting to retry' : 'Up to date'; return; }
    console.log(`[timing] ${list.length} videos to look at`); let n = 0;
    for (const { f: was, cached } of list) {
      n++;
      p.next = path.basename(was.path);
      for (;;) {
        const reason = this.jobs.streamingRecently() ? 'playback' : await this.gaming() ? 'gaming' :
          !cached && this.working() ? 'media preparation' : !cached && await this.driveBusy(was.path) ? 'disk activity' : '';
        if (!reason) break;
        p.phase = 'Waiting for ' + reason;
        await sleep(30000);
      }
      const f = this.lib.file(was.id); if (!f || f.path !== was.path) continue;
      const { sig } = await this.signature(f); if (!sig || this.state.videos[f.id] === VERSION + sig || held(f.path)) continue;
      const args = ['--fix', '--video-id', f.id];
      if (this.state.videos[f.id] && !this.state.videos[f.id].startsWith(VERSION)) args.push('--recheck');
      p.next = list[n] ? path.basename(list[n].f.path) : null;
      p.phase = 'Checking embedded tracks';
      this.now = path.basename(f.path); const base = f.path.slice(0, -path.extname(f.path).length);
      const own = /(^| )m?\d+\.vtt:/.test(sig) ? await this.tool('subs-own-timing.js', [...args, '--offline']) : [];
      p.phase = 'Checking subtitle files';
      const files = own && /(^| )(en|ko|zh):/.test(sig) ? await this.tool('subs-timing.js', [...args, '--each']) : own && [];
      this.now = null;
      if (!own || !files) { p.phase = 'Interrupted'; continue; } // something plays: its turn comes again in the next round
      const rows = [...own.map((r) => ({ ...r, key: r.track ? `${f.id}/${r.track}` : f.path })), ...files.map((r) => ({ ...r, key: r.lang ? `${base}.${r.lang}.srt` : f.path }))];
      await this.record(f, rows);
      p.checked += rows.filter(r => r.lang).length;
      p.moved += rows.filter(r => ['re-timed', 'moved'].includes(r.result)).length;
      p.phase = 'Between videos';
      if (rows.some((r) => r.result === 'error')) {
        p.failed++;
        this.failed.set(f.id, Date.now()); console.error(`[timing] ${path.basename(f.path)}: ${rows.find((r) => r.result === 'error').note}`);
      } else {
        const after = await this.signature(f);
        const changed = new Set(files.filter(r => r.result === 'moved').map(r => r.lang));
        const stable = value => value.split(' ').filter(part => !changed.has(part.split(':')[0])).join(' ');
        if (after.sig && stable(sig) === stable(after.sig)) {
          this.state.videos[f.id] = VERSION + after.sig;
          p.done++;
        }
      }
      this.save();
      if (n % 25 === 0) console.log(`[timing] ${list.length - n} videos left; so far ${this.state.checked} subtitles checked, ${this.state.moved} corrected, ${this.state.flagged} left alone (data/subs-timing-report.txt), ${this.state.rejected} taken away`);
      await sleep(2000);
    }
    p.next = null;
    p.phase = p.done === p.total ? 'Up to date' : 'Waiting to retry';
  }

  async record(f, rows) {
    const at = new Date().toISOString().slice(0, 19) + 'Z'; let done = ''; let report = '';
    for (const r of rows) {
      if (r.lang) this.state.checked++;
      if (r.result === 're-timed' || r.result === 'moved') this.state.moved++; else if (r.result === 'rejected') this.state.rejected++; else if (r.result !== 'good') this.state.flagged++;
      if (r.lang) done += `${at}\t${r.result}\t${r.was}-${r.fit}\t${r.key}\n`;
      if (!FINE.test(r.result)) report += `${at}\t${r.result}${r.note ? `: ${r.note}` : ''}\t${r.lang}\t${r.fit == null ? '' : r.fit}\t${r.key}\t${path.basename(f.path)}\n`;
      if (r.result === 're-timed' || r.result === 'moved') console.log(`[timing] ${r.lang} subtitles of ${path.basename(f.path)} moved to the voices (fit ${r.was} to ${r.fit})`);
    }
    const add = async (name, head, text) => { if (!text) return; const p = path.join(this.cfg.dataDir, name); if (!fs.existsSync(p)) text = head + text; await fs.promises.appendFile(p, text); };
    await add('subs-timing-done.txt', '# time checked\tresult\tfit with the voices (over 0.10 is right)\tsubtitle file, or <video id>/<track> for one inside a video\n', done);
    await add('subs-timing-report.txt', '# subtitles that don\'t fit the voices, or could not be judged, and were left alone\n# time\twhat\tlanguage\tfit\tsubtitle\tvideo\n', report);
  }

  save() { try { fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(this.state)); fs.renameSync(`${this.file}.tmp`, this.file); } catch (e) { console.error(`[timing] couldn't save: ${e.message}`); } }
  stop() {
    if (!this.child) return;
    if (process.platform === 'win32' && this.child.pid) { try { spawn('taskkill', ['/pid', String(this.child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch { /* */ } }
    try { this.child.kill(); } catch { /* */ }
    this.child = null;
  }
}

module.exports = { Timing, LINE };