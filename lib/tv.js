'use strict';
// The Samsung TV app (Kong's 2018 Q7FN, Tizen 4.0; app files in tools/tv, its screens in public/tv).
// The TV plays MP4 and MKV files as they are (H.264, HEVC incl. HDR10; AAC, AC-3, E-AC-3, Opus), so most files are
// sent to it untouched. Its player (AVPlay) can't read the fMP4 HLS streams the phone gets, so a file that needs
// converting (AV1 video, DTS/TrueHD/FLAC sound) reaches it as one MPEG-TS stream made by ffmpeg: written to
// data\hls\<sid>\stream.ts and sent while it grows. Seeking asks for a new stream from that point.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const ff = require('./ffmpeg');

// ---------------------------------------------------------------- cross-origin requests from the TV app
// The app runs from files installed on the TV, so its requests come "from" null or file://. Only what the app needs
// is opened to it (never the Sharing settings).
const CORS_PATHS = new Set(['api', 'subs', 'extsubs', 'media', 'live', 'img', 'thumb', 'localimg', 'fonts', 'emotes']);
const CORS_API = new Set(['preview', 'profiles', 'library', 'item', 'play', 'progress', 'clientlog', 'stop', 'events', 'status', 'party']);
/** Adds the headers the TV app needs; answers its pre-flight (OPTIONS) requests itself and then returns true. */
function cors(req, res, a, b) {
  const origin = req.headers.origin;
  if (!origin) return false;
  // Block cross-site web pages (including sandboxed iframes sending Origin: null); Samsung Tizen sends no Sec-Fetch-Site.
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  const tvApp = origin === 'null' || /^(file|app|tizen|wgt|widget):/i.test(origin) || /SMART-TV|Tizen/i.test(req.headers['user-agent'] || '');
  if (!tvApp || !CORS_PATHS.has(a) || (a === 'api' && !CORS_API.has(b))) return false;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  if (req.method !== 'OPTIONS') return false;
  res.writeHead(204, {
    'Access-Control-Allow-Methods': 'GET, POST, HEAD, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Range',
    'Access-Control-Max-Age': '86400',
  });
  res.end();
  return true;
}

// ---------------------------------------------------------------- converted streams
/** ffmpeg options from ff.codecArgs, minus the MP4-only ones (an MPEG-TS has no codec tags or Dolby Vision box). */
function tsCodecArgs(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-tag:v' || args[i] === '-bsf:v' || (args[i] === '-strict' && args[i + 1] === 'unofficial')) { i++; continue; }
    out.push(args[i]);
  }
  return out;
}

/**
 * Start a converted stream of `f` for the TV, from `start` seconds. Registered with the other live sessions in
 * jobs.live, so the usual limits, clean-up and /api/stop apply.
 */
async function startStream(jobs, cfg, f, caps, { audioIdx, start, client }) {
  jobs.makeRoomFor(f.id, client, caps);
  const sid = crypto.randomBytes(8).toString('hex');
  const dir = path.join(jobs.liveRoot, sid);
  fs.mkdirSync(dir, { recursive: true });
  // In a TS the TV is sure to play AAC, AC-3 and E-AC-3; Opus and FLAC are converted.
  const tsCaps = Object.assign({}, caps, { opus: false, flac: false, pick: true });
  const d = ff.decide(f.probe, f.path, tsCaps, audioIdx);
  if (d.mode === 'direct') d.mode = 'remux';
  // A Watch Party viewer's picture is at most 1080p (server.js playPlan sets caps.maxh).
  if (d.mode === 'video' && caps.maxh && f.probe.video && f.probe.video.height > caps.maxh) { d.maxHeight = caps.maxh; d.downscaled = true; }
  const codec = tsCodecArgs(ff.codecArgs(f.probe, d, { hevcOk: !!caps.hevc, eac3Ok: !!caps.eac3, audioIdx, live: true }));
  // Software encoding can't do 4K in real time: 1080p then.
  let downscaled = !!d.downscaled;
  if (d.mode === 'video' && (!ff.getEncoder() || ff.getEncoder() === 'libx264') && f.probe.video && f.probe.video.height > 1080) {
    const i = codec.indexOf('-vf');
    if (i >= 0) codec[i + 1] = codec[i + 1].split(',').filter((x) => !x.startsWith('scale=')).concat('scale=-2:1080').join(',');
    else codec.push('-vf', 'scale=-2:1080');
    downscaled = true;
  }
  // Omit -nostdin so jobs.stopFfmpeg() can send 'q' for graceful NVENC shutdown instead of hitting 2s SIGKILL.
  const args = ['-hide_banner', '-loglevel', 'error', '-y'];
  // A copied video starts at the keyframe before `start`: the sound must start there too, or the TV may not find it
  // (with an exact seek the sound would begin seconds after the picture).
  if (start > 0) args.push(...(d.mode === 'video' ? [] : ['-noaccurate_seek']), '-ss', String(start));
  args.push('-i', f.path, ...codec, '-max_muxing_queue_size', '2048', '-muxdelay', '0', '-muxpreload', '0', '-f', 'mpegts', 'stream.ts');
  const proc = spawn(cfg.ffmpegPath, args, { windowsHide: true, cwd: dir });
  let err = '';
  let spawnFailed = false;
  proc.on('error', (e) => { spawnFailed = true; err = (err + ' ' + (e && e.message || e)).slice(-2000); });
  proc.stderr.on('data', (x) => { err = (err + x).slice(-2000); });
  proc.on('close', (code) => { if (code && jobs.live.has(sid)) console.error(`[tv] ffmpeg exited ${code}: ${err.trim().split('\n').pop()}`); });
  // Track the session immediately so stopAll() or concurrent errors never orphan ffmpeg while keyframeAt runs.
  const sess = { proc, dir, fileId: f.id, lastAccess: Date.now(), offset: start, mode: d.mode, stream: true, client };
  jobs.live.set(sid, sess);
  // A copied video really starts at the keyframe before `start`; know exactly where, so subtitles line up.
  let offset = start;
  if (start > 0 && d.mode !== 'video') offset = await ff.keyframeAt(f.path, start, f.probe.startTime).catch(() => start);
  sess.offset = offset;
  console.log(`[tv] ${d.mode} stream of ${path.basename(f.path)} from ${Math.round(start)}s`);
  // Give the TV something to read first: half a megabyte, or the whole stream if it's shorter.
  const file = path.join(dir, 'stream.ts');
  const until = Date.now() + (d.mode === 'video' ? 60e3 : 20e3);
  let size = 0;
  while (Date.now() < until) {
    try { size = fs.statSync(file).size; } catch { size = 0; }
    if (size >= 512 * 1024 || spawnFailed || proc.exitCode !== null || proc.signalCode !== null) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!size) { await jobs.stopLive(sid); throw new Error(`Could not start stream: ${err.trim().split('\n').pop() || 'timeout'}`); }
  const enc = ff.getEncoder() || 'libx264';
  const a = f.probe.audio[audioIdx];
  const audioCopied = a && ff.audioOk(a, tsCaps) && d.mode !== 'audio' && !(d.mode === 'video' && !d.audioCopy);
  return {
    sid, mode: d.mode, offset, downscaled,
    sent: {
      video: d.mode === 'video' ? (caps.hevc && enc.startsWith('hevc') ? 'hevc' : 'h264') : f.probe.video.codec,
      audio: !a ? null : audioCopied ? a.codec : (a.channels || 2) > 2 && caps.eac3 ? 'eac3' : 'aac',
      bitrate: d.mode === 'video' ? null : f.probe.bitrate,
    },
  };
}

/** Send a stream while ffmpeg is still writing it. A Range request starts further in (a player reconnecting). */
function serveStream(req, res, jobs, sid) {
  const isClosed = () => !!(res.writableEnded || res.destroyed || res.closed || (res.stream && (res.stream.closed || res.stream.destroyed)));
  if (isClosed()) return;
  const s = jobs.touchLive(sid);
  if (!s || !s.stream) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Stream ended'); }
  const file = path.join(s.dir, 'stream.ts');
  let pos = 0;
  const range = req.headers.range && /bytes=(\d+)-/.exec(req.headers.range);
  if (range) { try { pos = Math.min(Number(range[1]), fs.statSync(file).size); } catch { pos = 0; } }
  pos -= pos % 188; // whole TS packets
  res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
  if (req.method === 'HEAD') return res.end();
  let fd = null; let closed = false; let inFlight = false; let waitTimer = null;
  // Double-buffer 256 KB read chunks to avoid allocating & copying a fresh 256 KB Buffer on every chunk.
  const bufs = [Buffer.allocUnsafe(256 * 1024), Buffer.allocUnsafe(256 * 1024)];
  let bi = 0;
  const closeFd = () => { if (fd !== null) { const f = fd; fd = null; fs.close(f, () => {}); } };
  const finish = () => {
    closed = true;
    clearTimeout(waitTimer); waitTimer = null;
    res.removeListener('drain', step);
    if (!inFlight) closeFd();
    if (!isClosed()) try { res.end(); } catch { /* */ }
  };
  res.on('close', () => { closed = true; clearTimeout(waitTimer); waitTimer = null; res.removeListener('drain', step); if (!inFlight) closeFd(); });
  const step = () => {
    if (closed || isClosed() || !jobs.live.has(sid)) return finish();
    jobs.touchLive(sid);
    if (fd === null) {
      inFlight = true;
      fs.open(file, 'r', (err, opened) => {
        inFlight = false;
        if (err || closed || isClosed() || !jobs.live.has(sid)) { if (!err && opened != null) fs.close(opened, () => {}); return finish(); }
        fd = opened;
        step();
      });
      return;
    }
    const buf = bufs[bi];
    inFlight = true;
    fs.read(fd, buf, 0, buf.length, pos, (err, n) => {
      inFlight = false;
      if (closed || isClosed() || !jobs.live.has(sid) || err) return finish();
      if (n > 0) {
        pos += n;
        bi ^= 1;
        const ok = res.write(buf.subarray(0, n));
        if (ok) setImmediate(step); else if (!closed && !isClosed()) res.once('drain', step); else finish();
        return;
      }
      if (s.proc.exitCode !== null || s.proc.signalCode !== null) {
        // ffmpeg is done: one last look for anything written just before it stopped
        inFlight = true;
        fs.fstat(fd, (e2, st) => {
          inFlight = false;
          if (closed || isClosed() || !jobs.live.has(sid) || e2) return finish();
          if (st.size > pos) return setImmediate(step);
          return finish();
        });
        return;
      }
      waitTimer = setTimeout(step, 250);
    });
  };
  step();
}

module.exports = { cors, startStream, serveStream };
