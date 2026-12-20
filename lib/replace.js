'use strict';
// "replace" mode (config.json "optimize": "replace"): swap each MKV for an MP4 that iPhones play directly,
// then delete the MKV, so a title takes up its space once instead of twice (MKV + iPhone copy).
//  - The MP4 gets the very same video and audio, copied bit for bit (HEVC is labelled "hvc1" so Apple devices accept it,
//    and Dolby Vision keeps its configuration, so iPhones still show it as Dolby Vision).
//  - Every subtitle track and attached font is copied, untouched, into "<name>.mks" beside the MP4 (a
//    subtitles-only Matroska file). Home Stream shows subtitles from it, so nothing from the MKV is lost.
//  - The MKV is only deleted after the new files have been checked against it. MKVs that would need anything
//    re-encoded (DTS/TrueHD audio, 10-bit H.264...) are left alone and get an iPhone copy as before.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const ff = require('./ffmpeg');
const audio = require('./audio');
const { arriving, quietMs } = require('./arriving');
const { isVideo } = require('./parse');

const AUDIO_OK = new Set(['aac', 'ac3', 'eac3', 'mp3', 'alac']); // play on iPhone and fit in MP4 unchanged
const RECENTLY_PLAYED_MS = 15 * 60e3; // leave a title alone this long after it was last streamed
const RETRY_DELETE_MS = 10 * 60e3;
/** Is qBittorrent still filling in another video of this folder ("<name>.mkv.!qB", written to within a day)? */
function downloading(dir) {
  try { return fs.readdirSync(dir).some((n) => /\.!qB$/i.test(n) && isVideo(n.slice(0, -4)) && Date.now() - fs.statSync(path.join(dir, n)).mtimeMs < 864e5); } catch { return false; }
}
// Raise this when a converter fix could change why an MKV was kept: MKVs kept by an older version get one more try.
// 2: Dolby Vision is kept in the MP4 (before, the check refused MP4s that had lost it).
const KEEP_GEN = 3; // 3: hvc1 label on the video only (a cover picture can't carry it)

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }
function writeJsonAtomic(file, data) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1));
  fs.renameSync(tmp, file);
}
function rm(p) { if (p) { try { fs.rmSync(p, { force: true }); } catch { /* */ } } }
function dirSize(p) {
  let n = 0;
  try { for (const f of fs.readdirSync(p)) { try { n += fs.statSync(path.join(p, f)).size; } catch { /* */ } } } catch { /* */ }
  return n;
}
function statOf(p) { try { return fs.statSync(p); } catch { return null; } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const keyOf = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
const gb = (n) => (n / 1024 ** 3).toFixed(2);

/** Windows antivirus/indexers briefly lock brand-new files: retry a rename for a few seconds. */
async function renameRetry(from, to) {
  for (let i = 0; ; i++) {
    try { fs.renameSync(from, to); return; } catch (e) {
      if (i >= 15 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
      await sleep(400);
    }
  }
}

/** Matroska "DURATION" style tags ("00:23:40.044000000") to seconds. */
function tagValue(s, name) {
  const t = s.tags || {};
  const k = Object.keys(t).find((x) => x.toUpperCase() === name || x.toUpperCase().startsWith(`${name}-`));
  return k ? t[k] : null;
}
function tagSeconds(v) {
  const m = /^(\d+):(\d+):(\d+(?:\.\d+)?)$/.exec(String(v || '').trim());
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null;
}
const isCover = (s) => s.codec_type === 'video' && s.disposition && s.disposition.attached_pic;
/** Length of the video/audio (an MKV's overall length can include a subtitle that ends late). */
function avDuration(raw) {
  const av = (raw.streams || []).filter((s) => (s.codec_type === 'video' && !isCover(s)) || s.codec_type === 'audio');
  const tagged = av.map((s) => tagSeconds(tagValue(s, 'DURATION'))).filter((x) => x > 0);
  if (av.length && tagged.length === av.length) return Math.max(...tagged);
  return Number(raw.format && raw.format.duration) || 0;
}

function outputsFor(src) {
  const dir = path.dirname(src);
  const base = path.basename(src, path.extname(src));
  return {
    mp4: path.join(dir, `${base}.mp4`), mks: path.join(dir, `${base}.mks`),
    tmpMp4: path.join(dir, `${base}.partial.mp4`), tmpMks: path.join(dir, `${base}.partial.mks`),
  };
}

class Replacer {
  constructor(cfg, lib, jobs) {
    this.cfg = cfg; this.lib = lib; this.jobs = jobs;
    this.enabled = cfg.optimize === 'replace';
    this.minAgeMs = Math.max(0, Number(cfg.replaceAfterMinutes) || 0) * 60e3;
    this.statePath = path.join(cfg.dataDir, 'replace.json');
    const st = readJson(this.statePath) || {};
    // current: the replacement in progress (to finish or undo it after a restart)
    // pending: MKVs already replaced that couldn't be deleted yet (still open in another app)
    // kept: MKVs that can't or shouldn't be replaced, with the reason (retried if the file changes, or after a converter fix)
    const kept = Object.fromEntries(Object.entries(st.kept || {}).filter(([, k]) => k && k.gen === KEEP_GEN));
    this.state = { current: st.current || null, pending: st.pending || [], kept, replaced: st.replaced || 0, savedBytes: st.savedBytes || 0 };
    this.queue = [];
    this.running = null;
    this.waitUntil = {};
    this.keptVersion = 1;
    this._keptCache = null;
    for (const p of this.state.pending) lib.hide(p.src);
    lib.on('file-ready', (f) => this.consider(f));
  }

  save() {
    try { writeJsonAtomic(this.statePath, this.state); } catch (e) { console.error(`[replace] could not save ${this.statePath}: ${e.message}`); }
  }

  /** Finish or undo a replacement that was cut short (window closed, PC restarted...). Call before the first scan. */
  recover() {
    const c = this.state.current;
    if (c) {
      if (c.phase === 'renamed') {
        // The MP4 was written and checked; only moving progress/subtitles over and deleting the MKV were left.
        if (c.mp4 && statOf(c.mp4)) {
          const newId = this.lib.fileId(c.mp4);
          this.lib.migrateIds(c.oldId, newId);
          const oldF = this.lib.db.files && this.lib.db.files[c.oldId];
          if (oldF && oldF.probe && oldF.probe.subtitles) this.moveSubtitles(c.oldId, newId, oldF.probe.subtitles);
          this.deleteSource(c.src, c.size, c.mtimeMs);
          console.log(`[replace] finished replacing ${path.basename(c.src)} (interrupted last time)`);
        } else {
          console.log(`[replace] recovery skipped deleting ${path.basename(c.src)} because ${path.basename(c.mp4 || '')} is missing`);
        }
      } else {
        // Not finished: the MKV is untouched. Remove what was written; it is redone later.
        for (const [tmp, fin] of [[c.tmpMp4, c.mp4], [c.tmpMks, c.mks]]) {
          if (!tmp) continue;
          const tmpThere = !!statOf(tmp);
          rm(tmp);
          if (c.phase === 'verified' && !tmpThere && fin) rm(fin); // renamed by us just before the stop
        }
        console.log(`[replace] cleaned up an unfinished conversion of ${path.basename(c.src)}; it will be redone`);
      }
      this.state.current = null;
      this.save();
    }
    this.retryPending(false);
    setInterval(() => this.retryPending(true), RETRY_DELETE_MS).unref();
  }

  /** Why an MKV can't become an MP4 without re-encoding something (null = it can). */
  whyNot(p) {
    if (!p || !p.video) return 'no video track';
    if (!ff.videoOk(p, ff.IPHONE_CAPS)) return `its ${p.video.codec}${p.video.bitDepth === 10 ? ' 10-bit' : ''} video has to be converted for iPhone`;
    const bad = p.audio.find((a) => !AUDIO_OK.has(a.codec));
    if (bad) return `its ${bad.codec.toUpperCase()} audio has to be converted for iPhone`;
    return null;
  }

  /** Will this file be replaced by an MP4 (so it needs no iPhone copy)? */
  willReplace(f) {
    if (!this.enabled || !f || !f.probe || !/\.mkv$/i.test(f.path) || this.whyNot(f.probe)) return false;
    const kept = this.state.kept[keyOf(f.path)];
    return !(kept && kept.size === f.size && kept.mtimeMs === f.mtimeMs);
  }

  consider(f) {
    if (!this.willReplace(f)) return;
    if (this.queue.includes(f.id) || (this.running && this.running.id === f.id)) return;
    this.queue.push(f.id);
    this.schedule(3000);
  }

  schedule(ms) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.pump(), Math.max(0, Math.min(ms, 2 ** 31 - 1)));
  }

  pump() {
    if (!this.enabled || this.running || !this.queue.length) return;
    // Never compete with someone watching, or with other background work.
    if (this.jobs.manualPause || this.jobs.streamingRecently() || this.jobs.backgroundBusy()) return this.schedule(30e3);
    // Subtitles first, then damage checks (the search for missing subtitles waits for them), then conversions (Kong, Dec 15 2026).
    if (this.jobs.subtitlesWaiting() || this.jobs.checking || (this.jobs.checks && this.jobs.checks.waiting())) return this.schedule(30e3);
    const now = Date.now();
    let soonest = Infinity;
    for (const id of [...this.queue]) {
      const f = this.lib.file(id);
      const drop = () => { this.queue = this.queue.filter((x) => x !== id); };
      if (!f || f.id !== id || !this.willReplace(f)) { drop(); continue; }
      const st = statOf(f.path);
      if (!st || st.size !== f.size || Math.floor(st.mtimeMs) !== f.mtimeMs) { drop(); continue; } // gone or changed: the next scan looks again
      // Wait until the download has clearly finished, and leave titles alone while they're being watched.
      const readyAt = Math.max(f.mtimeMs + Math.max(this.minAgeMs, quietMs()), Math.max(this.jobs.lastServedAt(id), f.lastPlayed || 0) + RECENTLY_PLAYED_MS, this.waitUntil[id] || 0);
      if (readyAt > now) { soonest = Math.min(soonest, readyAt); continue; }
      if (this.jobs.subsPending(f)) { soonest = Math.min(soonest, now + 60e3); continue; } // its picture subtitles are being read
      // Not while it is being searched for subtitles, nor (the MKV is deleted) while more videos of its folder are downloading.
      if ((this.jobs.searching && this.jobs.searching(id)) || downloading(path.dirname(f.path))) { soonest = Math.min(soonest, now + 30e3); continue; }
      drop();
      this.running = { id, file: path.basename(f.path), progress: 0 }; // also while it is being checked
      arriving(f).then((yes) => {
        if (!yes && !this.jobs.manualPause && !this.jobs.streamingRecently()) return this.run(f);
        if (yes) this.waitUntil[id] = Date.now() + 15 * 60e3; // still downloading
        this.queue.push(id);
      })
        .catch((e) => { console.error(`[replace] ${path.basename(f.path)}: ${e.stack || e.message}`); })
        .finally(() => { this.running = null; this.jobs.pump(); this.schedule(2000); });
      return;
    }
    if (soonest < Infinity) this.schedule(soonest - now + 1000);
  }

  /** Someone pressed play: stop converting (it starts over later) so the disk is all theirs. */
  pause(exceptId) {
    const r = this.running;
    if (!r || !r.proc || r.id === exceptId || r.cancelled || r.proc.exitCode !== null) return;
    r.cancelled = true;
    try { r.proc.kill('SIGKILL'); } catch { /* */ }
  }

  stop() { this.pause(null); }

  keep(f, reason) {
    this.state.kept[keyOf(f.path)] = { name: path.basename(f.path), size: f.size, mtimeMs: f.mtimeMs, reason, at: Date.now(), gen: KEEP_GEN };
    this.keptVersion += 1;
    this.save();
    console.log(`[replace] keeping ${path.basename(f.path)} as MKV: ${reason}`);
    this.jobs.consider(f); // it gets an iPhone copy instead
  }

  async run(f) {
    const name = path.basename(f.path);
    const p = f.probe;
    const o = outputsFor(f.path);
    if (statOf(o.mp4)) return this.keep(f, `${path.basename(o.mp4)} already exists`);
    if (statOf(o.mks)) return this.keep(f, `${path.basename(o.mks)} already exists`);

    const raw = await ff.probeRaw(f.path);
    const streams = raw.streams || [];
    const videos = streams.filter((s) => s.codec_type === 'video' && !isCover(s));
    const covers = streams.filter(isCover);
    const subs = streams.filter((s) => s.codec_type === 'subtitle');
    const attachments = streams.filter((s) => s.codec_type === 'attachment');
    const other = streams.filter((s) => !['video', 'audio', 'subtitle', 'attachment'].includes(s.codec_type));
    if (videos.length !== 1) return this.keep(f, `it has ${videos.length} video tracks`);
    if (other.length) return this.keep(f, `it has ${other.map((s) => s.codec_type).join(', ')} tracks an MP4 can't hold`);
    const mediaDir = path.dirname(f.path);
    const need = f.size * 1.05;
    const minFree = (Number(this.cfg.minFreeGB) || 0) * 1024 ** 3;
    const freeOn = (d) => { try { const s = fs.statfsSync(d); return s.bavail * s.bsize; } catch { return Infinity; } };
    const sameDrive = () => {
      try {
        if (process.platform === 'win32') return path.parse(path.resolve(mediaDir)).root.toLowerCase() === path.parse(path.resolve(this.jobs.prepRoot)).root.toLowerCase();
        return fs.statSync(mediaDir).dev === fs.statSync(this.jobs.prepRoot).dev;
      } catch { return false; }
    };
    let hasRoom = freeOn(mediaDir) - need >= minFree;
    if (!hasRoom && sameDrive()) { this.jobs.enforceLimit(need); hasRoom = freeOn(mediaDir) - need >= minFree; }
    if (!hasRoom) {
      this.waitUntil[f.id] = Date.now() + 60 * 60e3;
      this.queue.push(f.id);
      console.log(`[replace] not enough free space to convert ${name} (needs ${gb(f.size)} GB plus minFreeGB); trying again in an hour`);
      return;
    }

    // One read of the MKV writes both files: the MP4 (video, audio, chapters, cover picture) and the .mks (all subtitles + fonts).
    const keepSubs = subs.length > 0;
    const tag = p.video.codec === 'hevc' ? [
      ...((p.video.extradataSize == null || p.video.extradataSize <= 23) ? ['-bsf:v:0', 'hevc_mp4toannexb,extract_extradata'] : []),
      '-tag:v:0', p.video.dvProfile === 5 ? 'dvh1' : 'hvc1',
    ] : [];
    // ffmpeg writes the Dolby Vision box (dvcC/dvvC) into an MP4 only with -strict unofficial.
    // Skip for Profile 7 (dual-layer Blu-ray) so Apple devices play the HDR10 base layer instead of refusing the file.
    const dv = p.video.hdr === 'DV' && p.video.dvProfile !== 7 ? ['-strict', 'unofficial'] : [];
    const args = ['-hide_banner', '-v', 'error', '-nostdin', '-xerror', '-nostats', '-progress', 'pipe:1', '-y', '-i', f.path,
      '-map', `0:${videos[0].index}`, '-map', '0:a?'];
    covers.forEach((s) => args.push('-map', `0:${s.index}`));
    args.push('-c', 'copy', ...tag);
    covers.forEach((_s, i) => args.push(`-disposition:v:${i + 1}`, 'attached_pic'));
    // Several audio tracks (e.g. Japanese and English): exactly one is marked default, the one the title starts with
    // (its original language). Releases often mark every track default, and an MP4 that does plays them all at once on
    // Apple devices. Track names (such as "Commentary") go in the handler names, which is where MP4s keep them.
    const startAudio = p.audio.length > 1 ? audio.preferred(p, audio.originOf(this.lib, f)) : null;
    if (startAudio !== null) {
      p.audio.forEach((a, i) => {
        args.push(`-disposition:a:${i}`, i === startAudio ? '+default' : '-default');
        if (a.title) args.push(`-metadata:s:a:${i}`, `handler_name=${a.title}`);
      });
    }
    args.push('-map_metadata', '0', '-map_chapters', '0', '-max_muxing_queue_size', '4096', '-movflags', '+faststart', ...dv, '-f', 'mp4', o.tmpMp4);
    if (keepSubs) {
      args.push('-map', '0:s');
      for (const s of attachments) args.push('-map', `0:${s.index}`);
      args.push('-c', 'copy', '-map_chapters', '-1', '-f', 'matroska', o.tmpMks);
    }
    if (this.jobs.manualPause || this.jobs.streamingRecently()) {
      this.queue.unshift(f.id);
      return;
    }
    this.state.current = {
      phase: 'converting', src: f.path, size: f.size, mtimeMs: f.mtimeMs, oldId: f.id, at: Date.now(),
      mp4: o.mp4, tmpMp4: o.tmpMp4, mks: keepSubs ? o.mks : null, tmpMks: keepSubs ? o.tmpMks : null,
    };
    this.save();
    const kept = [`${subs.length} subtitle track${subs.length === 1 ? '' : 's'}`, attachments.length ? `${attachments.length} attached font${attachments.length === 1 ? '' : 's'}` : null].filter(Boolean).join(' and ');
    console.log(`[replace] converting ${name} to MP4${keepSubs ? ` (keeping its ${kept} in a .mks beside it)` : ''}`);
    const started = Date.now();
    const result = await new Promise((resolve) => {
      const proc = spawn(this.cfg.ffmpegPath, args, { windowsHide: true });
      const job = { id: f.id, file: name, proc, progress: 0, cancelled: false };
      this.running = job;
      let err = '';
      proc.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
      proc.stdout.on('data', (d) => {
        const m = String(d).match(/out_time_us=(\d+)/g);
        if (m && p.duration) job.progress = Math.min(1, Number(m[m.length - 1].split('=')[1]) / 1e6 / p.duration);
      });
      proc.on('error', (e) => resolve({ code: -1, err: e.message, job }));
      proc.on('close', (code) => resolve({ code, err: err.trim(), job }));
    });

    const undo = () => { rm(o.tmpMp4); rm(o.tmpMks); this.state.current = null; this.save(); };
    if (result.job.cancelled) {
      undo();
      this.queue.unshift(f.id);
      console.log(`[replace] paused converting ${name} while you watch; it starts again later`);
      return;
    }
    if (result.code !== 0) {
      undo();
      return this.keep(f, `ffmpeg reported a problem: ${(result.err || `exit code ${result.code}`).split('\n').slice(-2).join(' | ')}`);
    }

    const check = await this.verify(f, raw, o, covers.length, keepSubs ? { subs, attachments: attachments.length } : null, startAudio)
      .catch((e) => ({ problem: e.message }));
    if (check.problem) { undo(); return this.keep(f, `the new MP4 didn't match the MKV (${check.problem})`); }

    // The new files are good. Swap them in.
    this.state.current.phase = 'verified'; this.save();
    const st = statOf(f.path);
    if (!st || st.size !== f.size || Math.floor(st.mtimeMs) !== f.mtimeMs) { undo(); console.log(`[replace] ${name} changed while converting; it will be looked at again`); return; }
    if (statOf(o.mp4) || (keepSubs && statOf(o.mks))) { undo(); return this.keep(f, 'a file with the MP4\'s name appeared meanwhile'); }
    this.lib.hide(o.mp4); // the scanner leaves it to us until it's registered
    let mksDone = false;
    try {
      if (keepSubs) { await renameRetry(o.tmpMks, o.mks); mksDone = true; }
      await renameRetry(o.tmpMp4, o.mp4);
    } catch (e) {
      this.lib.unhide(o.mp4);
      if (mksDone) rm(o.mks);
      undo();
      return this.keep(f, `couldn't rename the new files (${e.code || e.message})`);
    }
    this.state.current.phase = 'renamed'; this.save();

    const newId = this.lib.fileId(o.mp4);
    const copyBytes = dirSize(this.jobs.prepDir(f.id)); // its iPhone copy isn't needed any more
    this.moveSubtitles(f.id, newId, f.probe.subtitles);
    const ms = statOf(o.mks);
    const sidecar = keepSubs && ms ? { path: o.mks, mtimeMs: Math.floor(ms.mtimeMs), subtitles: f.probe.subtitles } : null;
    this.lib.adoptReplacement(f, o.mp4, check.probe, sidecar);
    this.lib.unhide(o.mp4);
    const deleted = this.deleteSource(f.path, f.size, f.mtimeMs);
    this.state.current = null;
    this.state.replaced += 1;
    const mp4Size = (statOf(o.mp4) || {}).size || 0;
    const freed = copyBytes + (deleted ? Math.max(0, f.size - mp4Size - ((ms && ms.size) || 0)) : 0);
    this.state.savedBytes += freed;
    this.save();
    const size = freed >= 1024 ** 3 ? `${gb(freed)} GB` : `${Math.round(freed / 1024 ** 2)} MB`;
    console.log(`[replace] ${name} -> ${path.basename(o.mp4)} in ${Math.round((Date.now() - started) / 1000)}s${deleted ? ', MKV deleted' : ''}${freed ? `, ${size} freed` : ''}`);
  }

  /** Compare the new files with the MKV before anything is deleted. */
  async verify(f, raw, o, coverCount, mksExpect, startAudio = null) {
    const p = f.probe;
    const outRaw = await ff.probeRaw(o.tmpMp4);
    const out = ff.parseProbe(outRaw);
    if (!/mp4|mov/.test(out.container)) return { problem: 'not an MP4' };
    if (!out.video || out.video.codec !== p.video.codec || out.video.width !== p.video.width || out.video.height !== p.video.height) return { problem: 'video differs' };
    if (out.video.hdr !== p.video.hdr) return { problem: `HDR ${p.video.hdr || 'none'} became ${out.video.hdr || 'none'}` };
    if (out.video.dvProfile !== p.video.dvProfile) return { problem: `Dolby Vision profile ${p.video.dvProfile} became ${out.video.dvProfile}` };
    if (out.audio.length !== p.audio.length || out.audio.some((a, i) => a.codec !== p.audio[i].codec || a.channels !== p.audio[i].channels)) return { problem: 'audio tracks differ' };
    if (startAudio !== null && (out.audio.filter((a) => a.default).length !== 1 || !out.audio[startAudio].default)) return { problem: 'more than one default audio track' };
    if (out.subtitles.length) return { problem: 'unexpected subtitle tracks' };
    const outCovers = (outRaw.streams || []).filter(isCover).length;
    if (outCovers !== coverCount) return { problem: `${outCovers} of ${coverCount} cover pictures kept` };
    const want = avDuration(raw);
    if (want && Math.abs(out.duration - want) > Math.max(2, want * 0.002)) return { problem: `${out.duration.toFixed(1)}s long instead of ${want.toFixed(1)}s` };
    const srcV = (raw.streams || []).find((s) => s.codec_type === 'video' && !isCover(s));
    const outV = (outRaw.streams || []).find((s) => s.codec_type === 'video' && !isCover(s));
    const frames = Number(tagValue(srcV, 'NUMBER_OF_FRAMES')) || 0;
    const outFrames = Number(outV && outV.nb_frames) || 0;
    if (frames && outFrames && frames !== outFrames) return { problem: `${outFrames} video frames instead of ${frames}` };
    if ((raw.chapters || []).length !== (outRaw.chapters || []).length) return { problem: `${(outRaw.chapters || []).length} chapters instead of ${(raw.chapters || []).length}` };
    const mksSize = mksExpect ? ((statOf(o.tmpMks) || {}).size || 0) : 0;
    const mp4Size = (statOf(o.tmpMp4) || {}).size || 0;
    if (mp4Size < (f.size - mksSize) * 0.9) return { problem: `the MP4 is only ${Math.round((100 * mp4Size) / f.size)}% of the MKV's size` };
    if (mksExpect) {
      const m = await ff.probeRaw(o.tmpMks);
      const ms = m.streams || [];
      const subs = ms.filter((s) => s.codec_type === 'subtitle');
      const att = ms.filter((s) => s.codec_type === 'attachment');
      if (subs.length !== mksExpect.subs.length || subs.some((s, i) => s.codec_name !== mksExpect.subs[i].codec_name)) return { problem: `${subs.length} of ${mksExpect.subs.length} subtitle tracks kept` };
      if (att.length !== mksExpect.attachments) return { problem: `${att.length} of ${mksExpect.attachments} attached fonts kept` };
    }
    return { probe: out };
  }

  /** Reuse the subtitles already extracted for the MKV (the .mks holds the same tracks in the same order). */
  moveSubtitles(oldId, newId, subtitles) {
    const text = (subtitles || []).filter((s) => s.text); const pics = (subtitles || []).filter((s) => !s.text);
    const from = this.jobs.subsDir(oldId);
    const to = this.jobs.subsDir(newId);
    // Only reuse non-empty tracks (>40 B); a single empty signs/forced track must not discard all valid tracks.
    const goodText = text.filter((s) => (statOf(path.join(from, `${s.index}.vtt`)) || { size: 0 }).size > 40);
    const r = this.jobs.running.get(oldId);
    if (r && r.kind === 'subtitles') return;
    if (!goodText.length && !pics.some((s) => statOf(path.join(from, `${s.index}.ocr.json`)) || statOf(path.join(from, `${s.index}.ocr-failed`)))) return;
    try {
      fs.mkdirSync(to, { recursive: true });
      // Picture subtitles and the text already read from them.
      for (const s of pics) for (const x of ['.vtt', '.cased.vtt', '.ocr.json', '.ocr-failed', '.sup']) { const a = path.join(from, `${s.index}${x}`); if (statOf(a)) fs.renameSync(a, path.join(to, `m${s.index}${x}`)); }
      for (const s of goodText) fs.renameSync(path.join(from, `${s.index}.vtt`), path.join(to, `m${s.index}.vtt`));
      // Styled tracks' original scripts and the font list come along too (made again from the .mks if missing).
      for (const s of goodText) { const a = path.join(from, `${s.index}.cased.vtt`); if (statOf(a)) fs.renameSync(a, path.join(to, `m${s.index}.cased.vtt`)); } // corrected copies
      for (const s of goodText) { const a = path.join(from, `${s.index}.ass`); if (statOf(a)) fs.renameSync(a, path.join(to, `m${s.index}.ass`)); }
      if (statOf(path.join(from, 'fonts.json'))) fs.renameSync(path.join(from, 'fonts.json'), path.join(to, 'fonts.json'));
      if (goodText.length === text.length && this.jobs.subsDone) this.jobs.subsDone.add(newId);
    } catch (e) {
      try { fs.rmSync(to, { recursive: true, force: true }); } catch { /* */ } // they get extracted again from the .mks
    }
  }

  /** Delete the replaced MKV. If another app still has it open, the MP4 takes over now and the MKV goes later. */
  deleteSource(src, size, mtimeMs) {
    const st = statOf(src);
    if (!st) { this.lib.unhide(src); return true; }
    // Never unlink if the source file was replaced or modified since conversion began.
    if (size != null && (st.size !== size || Math.floor(st.mtimeMs) !== Math.floor(mtimeMs))) { this.lib.unhide(src); return false; }
    try {
      fs.unlinkSync(src);
      this.lib.unhide(src);
      return true;
    } catch (e) {
      if (e.code === 'ENOENT') { this.lib.unhide(src); return true; }
      if (!this.state.pending.some((x) => keyOf(x.src) === keyOf(src))) this.state.pending.push({ src, size, mtimeMs, since: Date.now() });
      this.lib.hide(src);
      this.save();
      console.log(`[replace] couldn't delete ${path.basename(src)} yet (${e.code}). Another app, such as a torrent app that is still seeding it, has it open. The MP4 is used meanwhile; trying again every 10 minutes.`);
      return false;
    }
  }

  retryPending(rescan) {
    let changed = false;
    for (const x of [...this.state.pending]) {
      const st = statOf(x.src);
      if (st && st.size === x.size && Math.floor(st.mtimeMs) === x.mtimeMs) {
        try { fs.unlinkSync(x.src); console.log(`[replace] deleted ${path.basename(x.src)} (its MP4 took over earlier)`); } catch { continue; }
      }
      // deleted now, deleted by someone else, or a different file has that name now (then it's left alone)
      this.state.pending = this.state.pending.filter((y) => y !== x);
      this.lib.unhide(x.src);
      changed = true;
    }
    if (changed) { this.save(); if (rescan) this.lib.scan('replaced'); }
  }

  keptList() {
    const sig = `${this.lib.version || 0}:${this.keptVersion}`;
    if (this._keptCache && this._keptCache.sig === sig) return this._keptCache.list;
    const list = Object.values(this.lib.db.files).filter((f) => f.probe && /\.mkv$/i.test(f.path)).map((f) => {
      const k = this.state.kept[keyOf(f.path)];
      const reason = this.whyNot(f.probe) || (k && k.size === f.size && k.mtimeMs === f.mtimeMs ? k.reason : null);
      return reason ? { file: path.basename(f.path), reason } : null;
    }).filter(Boolean);
    this._keptCache = { sig, list };
    return list;
  }

  overview({ brief = false } = {}) {
    const base = {
      enabled: this.enabled,
      running: this.running ? { file: this.running.file, progress: Math.round(this.running.progress * 100) } : null,
      queued: this.queue.length,
      replaced: this.state.replaced,
      savedGB: Number(gb(this.state.savedBytes)),
      waitingToDelete: this.state.pending.map((x) => path.basename(x.src)),
    };
    if (!brief) base.keptAsMkv = this.keptList();
    return base;
  }
}

module.exports = { Replacer, outputsFor };
