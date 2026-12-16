'use strict';
/**
 * Convert Home Stream's non-universal files (1080p AV1 MKVs + >30 Mbps Blu-ray remuxes) into
 * universal direct-play MP4 + .mks sidecars so Windows, Android, iPhone/AirPlay, Samsung 2018 TV,
 * and a future Raspberry Pi can all play them natively with 0% GPU transcoding.
 *
 * Targets:
 *   - AV1 (1080p SDR):       H.264 High 8-bit (avc1, yuv420p) + AAC (copies existing AAC) + .mks subs/fonts
 *   - 4K HDR10/DV remuxes:   4K HEVC 10-bit (hvc1, p010le, HDR10 preserved, ~10-12 Mbps) + AAC 5.1 + .mks subs/fonts
 *   - 1080p SDR remuxes:     1080p H.264 High 8-bit (~8-10 Mbps) + AAC + .mks subs/fonts
 *
 * Safety:
 *   - Writes to <name>.partial.mp4 / .partial.mks (ignored by Home Stream's scanner)
 *   - Full ffprobe verification (codec, resolution, HDR10 signaling, audio count/channels, duration, .mks subs & fonts)
 *   - Moves verified originals into <mediaRoot>/.homestream/originals-backup/ (ignored by Home Stream, instant rollback)
 *     unless --delete-originals is passed
 *   - Automatically pauses before starting a file while anyone is streaming on Home Stream (port 8420 / play.log)
 *
 * Usage:
 *   node tools/convert-universal.js --dry-run
 *   node tools/convert-universal.js --remux
 *   node tools/convert-universal.js --av1
 *   node tools/convert-universal.js --only "Attack on Titan.*S01E01" --out-dir C:\temp\test
 *   node tools/convert-universal.js [--remux] [--av1] [--min-mbps 30] [--limit N] [--delete-originals] [--no-wait]
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const config = require('../lib/config');
const ff = require('../lib/ffmpeg');
const audio = require('../lib/audio');

const cfg = config.load();
ff.init(cfg);

const AUDIO_COPY = new Set(['aac', 'ac3', 'eac3', 'mp3']);
const isCover = (s) => s.codec_type === 'video' && s.disposition && s.disposition.attached_pic;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const gb = (n) => (n / 1e9).toFixed(2);
const mb = (n) => (n / 1e6).toFixed(1);
const LOG_FILE = path.join(cfg.dataDir, 'convert-universal.log');
const PID_FILE = path.join(cfg.dataDir, 'convert-universal.pid');
let logToFile = false;
function log(msg) {
  const line = `${new Date().toISOString().replace('T', ' ').slice(0, 19)} ${msg}`;
  console.log(msg);
  if (logToFile) try { fs.appendFileSync(LOG_FILE, `${line}\n`); } catch { /* */ }
}
function fileIdOf(full) {
  const key = process.platform === 'win32' ? path.resolve(full).toLowerCase() : path.resolve(full);
  return crypto.createHash('sha1').update(key).digest('hex').slice(0, 16);
}
function relFileIdOf(root, full) {
  const rel = root ? path.relative(root, full) : full;
  const key = (process.platform === 'win32' ? rel.toLowerCase() : rel).replace(/\\/g, '/');
  return crypto.createHash('sha1').update(key).digest('hex').slice(0, 16);
}
/** Mirror lib/replace.js moveSubtitles(): copy extracted VTT/ASS/OCR/fonts to newId with m-prefix so .mks subs stay instant. */
function copyExtractedSubs(oldId, newId, subtitles) {
  if (!oldId || !newId || oldId === newId) return;
  const from = path.join(cfg.dataDir, 'subs', oldId);
  const to = path.join(cfg.dataDir, 'subs', newId);
  if (!fs.existsSync(from) || fs.existsSync(to)) return;
  const text = (subtitles || []).filter((s) => s.text);
  const pics = (subtitles || []).filter((s) => !s.text);
  if (!text.length && !pics.length) return;
  let copied = 0;
  try {
    fs.mkdirSync(to, { recursive: true });
    for (const s of pics) {
      for (const ext of ['.vtt', '.cased.vtt', '.ocr.json', '.ocr-failed', '.sup']) {
        const src = path.join(from, `${s.index}${ext}`);
        if (statOf(src)) { fs.copyFileSync(src, path.join(to, `m${s.index}${ext}`)); copied++; }
      }
    }
    for (const s of text) {
      for (const ext of ['.vtt', '.cased.vtt', '.ass']) {
        const src = path.join(from, `${s.index}${ext}`);
        if (statOf(src)) { fs.copyFileSync(src, path.join(to, `m${s.index}${ext}`)); copied++; }
      }
    }
    if (statOf(path.join(from, 'fonts.json'))) { fs.copyFileSync(path.join(from, 'fonts.json'), path.join(to, 'fonts.json')); copied++; }
    if (!copied) fs.rmSync(to, { recursive: true, force: true });
  } catch {
    try { fs.rmSync(to, { recursive: true, force: true }); } catch { /* */ }
  }
}
function copyThumb(root, oldPath, newPath) {
  if (!cfg.thumbsDir) return;
  const src = path.join(cfg.thumbsDir, `${relFileIdOf(root, oldPath)}.jpg`);
  const dst = path.join(cfg.thumbsDir, `${relFileIdOf(root, newPath)}.jpg`);
  if (src !== dst && statOf(src) && !statOf(dst)) {
    try { fs.copyFileSync(src, dst); } catch { /* */ }
  }
}
function postProgress(fileId, position, duration) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ fileId, position, duration, final: true });
    const req = http.request({ hostname: '127.0.0.1', port: cfg.port, path: '/api/progress', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }, timeout: 5000 }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode === 200)); });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.write(body); req.end();
  });
}

function parseArgs(argv) {
  const o = { dryRun: false, av1: false, remux: false, minMbps: 30, limit: 0, only: null, outDir: null, deleteOriginals: false, noWait: false, maxSeconds: 0 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') o.dryRun = true;
    else if (a === '--av1') o.av1 = true;
    else if (a === '--remux') o.remux = true;
    else if (a === '--delete-originals') o.deleteOriginals = true;
    else if (a === '--no-wait') o.noWait = true;
    else if (a === '--min-mbps') o.minMbps = Number(argv[++i]) || 30;
    else if (a === '--limit') o.limit = Number(argv[++i]) || 0;
    else if (a === '--only') o.only = new RegExp(argv[++i], 'i');
    else if (a === '--out-dir') o.outDir = path.resolve(argv[++i]);
    else if (a === '--max-seconds') o.maxSeconds = Number(argv[++i]) || 0; // test clip mode
  }
  if (!o.av1 && !o.remux) { o.av1 = true; o.remux = true; }
  return o;
}

function tagValue(s, name) {
  const t = (s && s.tags) || {};
  const k = Object.keys(t).find((x) => x.toUpperCase() === name || x.toUpperCase().startsWith(`${name}-`));
  return k ? t[k] : null;
}
function tagSeconds(v) {
  const m = /^(\d+):(\d+):(\d+(?:\.\d+)?)$/.exec(String(v || '').trim());
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null;
}
function avDuration(raw) {
  const av = (raw.streams || []).filter((s) => (s.codec_type === 'video' && !isCover(s)) || s.codec_type === 'audio');
  const tagged = av.map((s) => tagSeconds(tagValue(s, 'DURATION'))).filter((x) => x > 0);
  if (av.length && tagged.length === av.length) return Math.max(...tagged);
  return Number(raw.format && raw.format.duration) || 0;
}

function rm(p) { if (p) try { fs.rmSync(p, { force: true }); } catch { /* */ } }
function statOf(p) { try { return fs.statSync(p); } catch { return null; } }
async function renameRetry(from, to) {
  for (let i = 0; ; i++) {
    try { fs.renameSync(from, to); return; } catch (e) {
      if (i >= 15 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
      await sleep(400);
    }
  }
}

/** Check whether anyone is currently streaming on the live Home Stream server. */
function isStreamingNow() {
  return new Promise((resolve) => {
    const playLog = path.join(cfg.dataDir, 'play.log');
    try {
      const st = fs.statSync(playLog);
      if (Date.now() - st.mtimeMs < 90e3) {
        // Tail last 2 KB of play.log for recent media/live/playing events
        const fd = fs.openSync(playLog, 'r');
        const len = Math.min(2048, st.size);
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, st.size - len);
        fs.closeSync(fd);
        const lines = buf.toString('utf8').trim().split('\n').slice(-5);
        for (const l of lines) {
          const ts = Date.parse(l.slice(0, 24));
          if (ts && Date.now() - ts < 90e3 && /GET \/(media|live|prep)\/|"(playing|waiting|plan)"/.test(l)) return resolve(true);
        }
      }
    } catch { /* no log */ }
    const req = http.get(`http://127.0.0.1:${cfg.port}/api/status?brief=1`, { timeout: 2000 }, (res) => {
      let b = ''; res.on('data', (d) => { b += d; });
      res.on('end', () => {
        try { const j = JSON.parse(b); resolve(!!(j && j.jobs && j.jobs.liveSessions > 0)); }
        catch { resolve(false); }
      });
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

function planTarget(f, enc) {
  const v = f.probe.video;
  const is4k = (v.height || 0) > 1080;
  const isHdr = !!v.hdr;
  const useHevc = is4k || isHdr;
  const hasNvenc = enc && enc.endsWith('nvenc');
  const videoCodec = useHevc ? 'hevc' : 'h264';
  const vEnc = useHevc ? (hasNvenc ? 'hevc_nvenc' : 'libx265') : (hasNvenc ? 'h264_nvenc' : 'libx264');
  // 4K HDR10 remuxes: crisp 10-12 Mbps HEVC 10-bit preserving HDR10; 1080p AV1/SDR: universal H.264 High 8-bit
  const kind = v.codec === 'av1' ? 'av1' : 'remux';
  const vArgs = [];
  if (vEnc === 'hevc_nvenc') {
    vArgs.push('-c:v', 'hevc_nvenc', '-preset', 'p6', '-rc', 'vbr', '-cq', '18', '-b:v', '10M', '-maxrate', '14M', '-bufsize', '28M', '-tag:v', 'hvc1', '-pix_fmt', 'p010le');
  } else if (vEnc === 'h264_nvenc') {
    const isRemux = kind === 'remux';
    vArgs.push('-c:v', 'h264_nvenc', '-preset', 'p6', '-rc', 'vbr', '-cq', isRemux ? '18' : '23', '-b:v', isRemux ? '8M' : '0', '-maxrate', isRemux ? '12M' : '6M', '-bufsize', isRemux ? '24M' : '12M', '-profile:v', 'high', '-level:v', '4.1', '-pix_fmt', 'yuv420p');
  } else if (vEnc === 'libx265') {
    vArgs.push('-c:v', 'libx265', '-preset', 'medium', '-crf', '18', '-tag:v', 'hvc1', '-pix_fmt', 'yuv420p10le');
  } else {
    vArgs.push('-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-profile:v', 'high', '-level:v', '4.1', '-pix_fmt', 'yuv420p');
  }
  if (isHdr && useHevc) {
    vArgs.push('-color_primaries', 'bt2020', '-color_trc', 'smpte2084', '-colorspace', 'bt2020nc');
  }
  return { kind, videoCodec, vEnc, isHdr, useHevc, vArgs };
}

function buildAudioArgs(p, preferredIdx) {
  const args = [];
  const expect = [];
  p.audio.forEach((a, i) => {
    const ch = Math.min(a.channels || 2, 6);
    // Keep track 0 universally playable on Chrome/Safari/iPhone/TV (AAC); copy existing AAC/AC-3/E-AC-3 on secondary tracks.
    const mustUniversal = i === preferredIdx || i === 0;
    const canCopy = mustUniversal ? a.codec === 'aac' : AUDIO_COPY.has(a.codec);
    if (canCopy) {
      args.push(`-c:a:${i}`, 'copy');
      expect.push({ codec: a.codec, channels: a.channels || 2 });
    } else if (ch > 2) {
      args.push(`-c:a:${i}`, 'aac', `-b:a:${i}`, '512k', `-ac:a:${i}`, String(ch));
      expect.push({ codec: 'aac', channels: ch });
    } else {
      args.push(`-c:a:${i}`, 'aac', `-b:a:${i}`, '256k', `-ac:a:${i}`, String(ch));
      expect.push({ codec: 'aac', channels: ch });
    }
    if (p.audio.length > 1) {
      args.push(`-disposition:a:${i}`, i === preferredIdx ? '+default' : '-default');
    }
    if (a.title) args.push(`-metadata:s:a:${i}`, `handler_name=${a.title}`);
  });
  return { args, expect };
}

async function verifyOutput(f, raw, tmpMp4, tmpMks, target, expectAudio, mksExpect, maxSeconds) {
  const outRaw = await ff.probeRaw(tmpMp4);
  const out = ff.parseProbe(outRaw);
  if (!/mp4|mov/.test(out.container)) return { problem: `container is ${out.container}` };
  if (!out.video) return { problem: 'no video stream' };
  if (out.video.codec !== target.videoCodec) return { problem: `video codec ${out.video.codec} != ${target.videoCodec}` };
  if (out.video.width !== f.probe.video.width || out.video.height !== f.probe.video.height) {
    return { problem: `resolution ${out.video.width}x${out.video.height} != ${f.probe.video.width}x${f.probe.video.height}` };
  }
  if (target.videoCodec === 'hevc' && out.video.tag !== 'hvc1') return { problem: `HEVC tag ${out.video.tag} != hvc1` };
  if (target.isHdr && !out.video.hdr) return { problem: 'lost HDR10 metadata' };
  if (out.audio.length !== expectAudio.length) return { problem: `audio count ${out.audio.length} != ${expectAudio.length}` };
  for (let i = 0; i < expectAudio.length; i++) {
    if (out.audio[i].codec !== expectAudio[i].codec) return { problem: `audio[${i}] codec ${out.audio[i].codec} != ${expectAudio[i].codec}` };
    if (out.audio[i].channels !== expectAudio[i].channels) return { problem: `audio[${i}] ch ${out.audio[i].channels} != ${expectAudio[i].channels}` };
  }
  const wantDur = maxSeconds > 0 ? Math.min(maxSeconds, avDuration(raw)) : avDuration(raw);
  if (wantDur && Math.abs(out.duration - wantDur) > Math.max(2, wantDur * 0.005)) {
    return { problem: `duration ${out.duration.toFixed(1)}s != ${wantDur.toFixed(1)}s` };
  }
  const mp4Size = (statOf(tmpMp4) || {}).size || 0;
  if (mp4Size < 50000) return { problem: `output too small (${mp4Size} B)` };
  if (!maxSeconds && out.bitrate && out.bitrate < 200e3) return { problem: `bitrate suspiciously low (${Math.round(out.bitrate / 1e3)} kbps)` };
  if (mksExpect) {
    const m = await ff.probeRaw(tmpMks);
    const ms = m.streams || [];
    const subs = ms.filter((s) => s.codec_type === 'subtitle');
    const att = ms.filter((s) => s.codec_type === 'attachment');
    if (subs.length !== mksExpect.subs.length) return { problem: `mks subs ${subs.length} != ${mksExpect.subs.length}` };
    if (att.length !== mksExpect.attachments) return { problem: `mks fonts ${att.length} != ${mksExpect.attachments}` };
  }
  return { probe: out, size: mp4Size };
}

let activeProc = null;
let activeTemps = [];
let stopping = false;
function gracefulStop() {
  if (stopping) return;
  stopping = true;
  log('[convert] stop requested; ending current ffmpeg cleanly...');
  if (activeProc && activeProc.exitCode === null) {
    try { activeProc.stdin.write('q'); } catch { /* */ }
    setTimeout(() => { try { if (activeProc && activeProc.exitCode === null) activeProc.kill('SIGKILL'); } catch { /* */ } }, 2500);
  }
}
process.on('SIGINT', gracefulStop);
process.on('SIGTERM', gracefulStop);

function runFfmpeg(args, duration, label) {
  return new Promise((resolve) => {
    // No -nostdin so 'q' can end NVENC gracefully without risking a GPU driver reset.
    const proc = spawn(cfg.ffmpegPath, args, { windowsHide: true });
    activeProc = proc;
    proc.stdin.on('error', () => {});
    let err = '';
    let lastPct = -1;
    const t0 = Date.now();
    proc.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    proc.stdout.on('data', (d) => {
      const m = String(d).match(/out_time_us=(\d+)/g);
      if (m && duration) {
        const sec = Number(m[m.length - 1].split('=')[1]) / 1e6;
        const pct = Math.min(100, Math.round((sec / duration) * 100));
        if (pct >= lastPct + 20) {
          lastPct = pct;
          const speed = sec / Math.max(0.1, (Date.now() - t0) / 1000);
          log(`  [${label}] ${pct}% (${speed.toFixed(1)}x)`);
        }
      }
    });
    proc.on('error', (e) => { activeProc = null; resolve({ code: -1, err: e.message }); });
    proc.on('close', (code) => { activeProc = null; resolve({ code, err: err.trim(), ms: Date.now() - t0 }); });
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  logToFile = !opts.dryRun && !opts.outDir;
  if (logToFile) {
    // Prevent two converter instances from running simultaneously
    try {
      const oldPid = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
      if (oldPid && oldPid !== process.pid) {
        try { process.kill(oldPid, 0); console.error(`[convert] already running (PID ${oldPid}). Exiting.`); process.exit(0); } catch { /* stale */ }
      }
    } catch { /* no pid file */ }
    fs.writeFileSync(PID_FILE, String(process.pid));
    process.on('exit', () => { for (const p of activeTemps) rm(p); try { if (Number(fs.readFileSync(PID_FILE, 'utf8').trim()) === process.pid) fs.unlinkSync(PID_FILE); } catch { /* */ } });
  }
  const enc = await ff.detectEncoder();
  log(`[convert] encoder: ${enc || 'software'} | mode: ${opts.dryRun ? 'DRY RUN' : opts.outDir ? `TEST OUT -> ${opts.outDir}` : opts.deleteOriginals ? 'REPLACE (delete originals)' : 'REPLACE (backup originals in .homestream/originals-backup)'}`);

  const dbPath = path.join(cfg.dataDir, 'library.json');
  const db = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
  const progressMap = (() => { try { return JSON.parse(fs.readFileSync(path.join(cfg.dataDir, 'progress.json'), 'utf8')); } catch { return {}; } })();
  const libStub = { item: (k) => db.items[k] };

  const statePath = path.join(cfg.dataDir, 'convert-universal.json');
  const state = (() => { try { return JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { return { done: {}, failed: {} }; } })();
  const saveState = () => {
    if (opts.dryRun || opts.outDir) return;
    const tmp = `${statePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, statePath);
  };

  let candidates = [];
  for (const f of Object.values(db.files)) {
    if (!f || !f.probe || !f.probe.video || !fs.existsSync(f.path)) continue;
    const isAv1 = f.probe.video.codec === 'av1';
    const isRemux = (f.probe.bitrate || 0) > opts.minMbps * 1e6;
    if (!((opts.av1 && isAv1) || (opts.remux && isRemux))) continue;
    if (opts.only && !opts.only.test(f.path)) continue;
    if (!opts.outDir && state.done[f.path]) continue;
    candidates.push(f);
  }
  // Remuxes first (biggest immediate space & bandwidth savings), then AV1 sorted by path
  candidates.sort((a, b) => {
    const ar = (a.probe.bitrate || 0) > opts.minMbps * 1e6 ? 0 : 1;
    const br = (b.probe.bitrate || 0) > opts.minMbps * 1e6 ? 0 : 1;
    return ar - br || a.path.localeCompare(b.path);
  });
  if (opts.limit > 0) candidates = candidates.slice(0, opts.limit);

  const totalBytes = candidates.reduce((s, f) => s + (f.size || 0), 0);
  const remuxCount = candidates.filter((f) => (f.probe.bitrate || 0) > opts.minMbps * 1e6).length;
  const av1Count = candidates.length - remuxCount;
  log(`[convert] queued: ${candidates.length} files (${remuxCount} remuxes, ${av1Count} AV1), ${gb(totalBytes)} GB source`);

  if (opts.dryRun) {
    for (const f of candidates.slice(0, 40)) {
      const t = planTarget(f, enc);
      console.log(`  [${t.kind.toUpperCase()}] ${path.basename(f.path)} (${mb(f.size)} MB, ${(f.probe.bitrate / 1e6).toFixed(1)} Mbps ${f.probe.video.codec}${f.probe.video.hdr ? '/' + f.probe.video.hdr : ''}) -> ${t.videoCodec.toUpperCase()} (${t.vEnc}) + AAC + ${(f.probe.subtitles || []).length} subs`);
    }
    if (candidates.length > 40) console.log(`  ... and ${candidates.length - 40} more files`);
    return;
  }

  let ok = 0; let fail = 0; let savedBytes = 0;
  for (let idx = 0; idx < candidates.length; idx++) {
    if (stopping) break;
    const f = candidates[idx];
    const name = path.basename(f.path);
    if (!opts.noWait && !opts.outDir) {
      let warned = false;
      while (!stopping && await isStreamingNow()) {
        if (!warned) { log(`[convert] playback active; waiting until idle before starting ${name}...`); warned = true; }
        await sleep(15e3);
      }
      if (stopping) break;
    }

    const dir = opts.outDir || path.dirname(f.path);
    fs.mkdirSync(dir, { recursive: true });
    const base = path.basename(f.path, path.extname(f.path));
    const mp4 = path.join(dir, `${base}.mp4`);
    const mks = path.join(dir, `${base}.mks`);
    const tmpMp4 = path.join(dir, `${base}.partial.mp4`);
    const tmpMks = path.join(dir, `${base}.partial.mks`);
    if (!opts.outDir && f.path.toLowerCase() !== mp4.toLowerCase() && statOf(mp4)) {
      log(`[convert] SKIP ${name}: ${path.basename(mp4)} already exists`);
      continue;
    }
    // Clean any leftover .partial.* from a previous interrupted run of this file
    if (statOf(tmpMp4)) rm(tmpMp4);
    if (statOf(tmpMks)) rm(tmpMks);

    const raw = await ff.probeRaw(f.path);
    const streams = raw.streams || [];
    const subs = streams.filter((s) => s.codec_type === 'subtitle');
    const attachments = streams.filter((s) => s.codec_type === 'attachment');
    const keepSubs = subs.length > 0 && !(opts.maxSeconds > 0 && attachments.length === 0 && false);
    const target = planTarget(f, enc);
    const prefAudio = f.probe.audio.length > 1 ? audio.preferred(f.probe, audio.originOf(libStub, f)) : 0;
    const { args: aArgs, expect: expectAudio } = buildAudioArgs(f.probe, prefAudio);

    const args = ['-hide_banner', '-loglevel', 'error', '-progress', 'pipe:1', '-y', '-i', f.path];
    if (opts.maxSeconds > 0) args.push('-t', String(opts.maxSeconds));
    args.push('-map', '0:V:0', '-map', '0:a?', ...target.vArgs, ...aArgs,
      '-map_metadata', '0', '-map_chapters', '0', '-max_muxing_queue_size', '4096', '-movflags', '+faststart', '-f', 'mp4', tmpMp4);
    if (keepSubs) {
      if (opts.maxSeconds > 0) args.push('-t', String(opts.maxSeconds));
      args.push('-map', '0:s');
      for (const s of attachments) args.push('-map', `0:${s.index}`);
      args.push('-c', 'copy', '-map_chapters', '-1', '-f', 'matroska', tmpMks);
    }

    log(`[${idx + 1}/${candidates.length}] ${name} (${mb(f.size)} MB, ${(f.probe.bitrate / 1e6).toFixed(1)} Mbps) -> ${target.vEnc}${target.isHdr ? ' HDR10' : ''}...`);
    activeTemps = [tmpMp4, tmpMks];
    const dur = opts.maxSeconds > 0 ? Math.min(opts.maxSeconds, f.probe.duration || opts.maxSeconds) : (f.probe.duration || 0);
    const res = await runFfmpeg(args, dur, `${idx + 1}/${candidates.length}`);
    if (stopping) { rm(tmpMp4); rm(tmpMks); activeTemps = []; break; }
    if (res.code !== 0) {
      rm(tmpMp4); rm(tmpMks); activeTemps = []; fail++;
      log(`  FAIL ffmpeg (${res.code}): ${res.err.split('\n').slice(-2).join(' | ')}`);
      state.failed[f.path] = { at: Date.now(), err: res.err.slice(-300) };
      saveState();
      continue;
    }

    const vfy = await verifyOutput(f, raw, tmpMp4, tmpMks, target, expectAudio, keepSubs ? { subs, attachments: attachments.length } : null, opts.maxSeconds)
      .catch((e) => ({ problem: e.message }));
    if (vfy.problem) {
      rm(tmpMp4); rm(tmpMks); activeTemps = []; fail++;
      log(`  FAIL verify: ${vfy.problem}`);
      state.failed[f.path] = { at: Date.now(), err: vfy.problem };
      saveState();
      continue;
    }

    const mksSize = keepSubs ? ((statOf(tmpMks) || {}).size || 0) : 0;
    const outTotal = vfy.size + mksSize;
    if (opts.outDir) {
      await renameRetry(tmpMp4, mp4);
      if (keepSubs) await renameRetry(tmpMks, mks);
      activeTemps = [];
      log(`  OK (test) -> ${path.basename(mp4)} (${mb(vfy.size)} MB, ${(vfy.probe.bitrate / 1e6).toFixed(2)} Mbps, ${vfy.probe.video.codec}/${vfy.probe.video.tag}${vfy.probe.video.hdr ? ' ' + vfy.probe.video.hdr : ''}, audio=[${vfy.probe.audio.map((a) => `${a.codec}/${a.channels}ch`).join(',')}], mks=${keepSubs ? `${subs.length}s+${attachments.length}f` : 'none'}) in ${(res.ms / 1000).toFixed(1)}s`);
      ok++;
      continue;
    }

    // Carry over extracted VTT/ASS/OCR subtitles and .homestream thumbnails BEFORE Home Stream indexes the new MP4.
    const newId = fileIdOf(mp4);
    if (keepSubs) copyExtractedSubs(f.id, newId, f.probe.subtitles);
    copyThumb(f.root, f.path, mp4);

    // Atomic replacement: move original into <mediaRoot>/.homestream/originals-backup/ (or delete if requested)
    try {
      if (keepSubs) await renameRetry(tmpMks, mks);
      if (f.path.toLowerCase() === mp4.toLowerCase()) {
        const backupPath = path.join(cfg.mediaMetaDir || cfg.dataDir, 'originals-backup', f.root ? path.relative(f.root, f.path) : path.basename(f.path));
        if (opts.deleteOriginals) rm(f.path);
        else { fs.mkdirSync(path.dirname(backupPath), { recursive: true }); await renameRetry(f.path, backupPath); }
        await renameRetry(tmpMp4, mp4);
      } else {
        await renameRetry(tmpMp4, mp4);
        const backupPath = path.join(cfg.mediaMetaDir || cfg.dataDir, 'originals-backup', f.root ? path.relative(f.root, f.path) : path.basename(f.path));
        if (opts.deleteOriginals) rm(f.path);
        else { fs.mkdirSync(path.dirname(backupPath), { recursive: true }); await renameRetry(f.path, backupPath); }
      }
      activeTemps = [];
    } catch (e) {
      rm(tmpMp4); rm(tmpMks); activeTemps = []; fail++;
      log(`  FAIL swap: ${e.message}`);
      state.failed[f.path] = { at: Date.now(), err: e.message };
      saveState();
      continue;
    }

    // Preserve saved watch progress if the original file had any (wait briefly for Home Stream watcher to register newId).
    const oldProg = progressMap[f.id];
    if (oldProg && oldProg.position > 0 && !oldProg.finished) {
      setTimeout(() => postProgress(newId, oldProg.position, vfy.probe.duration || oldProg.duration), 12e3).unref();
    }

    const diff = f.size - outTotal;
    savedBytes += diff;
    ok++;
    state.done[f.path] = { at: Date.now(), mp4, mks: keepSubs ? mks : null, oldSize: f.size, newSize: outTotal, bitrate: vfy.probe.bitrate };
    delete state.failed[f.path];
    saveState();
    log(`  OK -> ${path.basename(mp4)} (${mb(f.size)} MB -> ${mb(outTotal)} MB, ${(vfy.probe.bitrate / 1e6).toFixed(2)} Mbps, ${diff >= 0 ? 'saved ' + mb(diff) : '+' + mb(-diff)} MB) in ${(res.ms / 1000).toFixed(1)}s`);
    await sleep(3000); // brief GPU/disk breather between files
  }

  log(`[convert] finished: ${ok} succeeded, ${fail} failed, net space ${savedBytes >= 0 ? 'saved ' + gb(savedBytes) : 'added ' + gb(-savedBytes)} GB`);
}

main().catch((e) => { console.error(e); process.exit(1); });
