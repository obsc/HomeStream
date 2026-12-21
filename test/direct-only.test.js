'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const EventEmitter = require('node:events');
const { execFileSync, spawn } = require('node:child_process');
const { detectWeakHardware } = require('../lib/config');
const { Jobs } = require('../lib/jobs');
const { Clips } = require('../lib/clips');
const { WebpCache } = require('../lib/webp');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on('error', reject);
  });
}

test('detectWeakHardware flags Pi/ARM SBCs, <=2 CPU cores, and <=4 GiB RAM without false-positiving normal PCs/Macs', () => {
  const GiB = 1024 ** 3;
  assert.match(detectWeakHardware({ platform: 'linux', arch: 'arm64', cpus: 4, totalMem: 3.8 * GiB }), /Linux arm64 SBC.*RAM/);
  assert.match(detectWeakHardware({ platform: 'linux', arch: 'arm64', cpus: 4, totalMem: 8 * GiB }), /Linux arm64 SBC/);
  assert.match(detectWeakHardware({ platform: 'linux', arch: 'arm', cpus: 4, totalMem: 0.5 * GiB }), /Linux arm SBC.*RAM/);
  assert.match(detectWeakHardware({ platform: 'linux', arch: 'x64', cpus: 2, totalMem: 8 * GiB }), /2 CPU cores/);
  assert.match(detectWeakHardware({ platform: 'win32', arch: 'x64', cpus: 4, totalMem: 4 * GiB }), /4\.0 GiB RAM/);

  assert.equal(detectWeakHardware({ platform: 'linux', arch: 'x64', cpus: 4, totalMem: 8 * GiB }), null);
  assert.equal(detectWeakHardware({ platform: 'darwin', arch: 'arm64', cpus: 8, totalMem: 8 * GiB }), null);
  assert.equal(detectWeakHardware({ platform: 'win32', arch: 'x64', cpus: 16, totalMem: 32 * GiB }), null);
  assert.equal(detectWeakHardware({ platform: 'linux', arch: 'arm64', cpus: 16, totalMem: 32 * GiB }), null);
});

test('config.load enforces bare-minimum settings when directOnly is enabled and honors overrides', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-cfg-direct-'));
  try {
    const media = path.join(tmp, 'media');
    const data = path.join(tmp, 'data');
    fs.mkdirSync(media, { recursive: true });
    const cfgFile = path.join(tmp, 'config.json');
    fs.writeFileSync(cfgFile, JSON.stringify({
      mediaDirs: [media], dataDir: data, directOnly: true,
      optimize: 'replace', allowSoftwareTranscode: true, subtitleTiming: true,
    }));
    const out = execFileSync(process.execPath, ['-e', 'console.log(JSON.stringify(require("./lib/config").load()))'], {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, HOMESTREAM_CONFIG: cfgFile },
      encoding: 'utf8',
    });
    const cfg = JSON.parse(out);
    assert.equal(cfg.directOnly, true);
    assert.equal(cfg.optimize, 'off');
    assert.equal(cfg.allowSoftwareTranscode, false);
    assert.equal(cfg.subtitleTiming, false);
    assert.equal(cfg.imageCacheMB, 24);

    // Env var HOMESTREAM_DIRECT_ONLY=1 overrides config file
    fs.writeFileSync(cfgFile, JSON.stringify({ mediaDirs: [media], dataDir: data, directOnly: false, imageCacheMB: 16 }));
    const out2 = execFileSync(process.execPath, ['-e', 'console.log(JSON.stringify(require("./lib/config").load()))'], {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, HOMESTREAM_CONFIG: cfgFile, HOMESTREAM_DIRECT_ONLY: '1' },
      encoding: 'utf8',
    });
    const cfg2 = JSON.parse(out2);
    assert.equal(cfg2.directOnly, true);
    assert.equal(cfg2.directOnlyReason, 'HOMESTREAM_DIRECT_ONLY');
    assert.equal(cfg2.optimize, 'off');
    assert.equal(cfg2.imageCacheMB, 16);

    // --no-direct-only and HOMESTREAM_DIRECT_ONLY=0 force directOnly off even when config.json sets true
    fs.writeFileSync(cfgFile, JSON.stringify({ mediaDirs: [media], dataDir: data, directOnly: true, optimize: 'cache' }));
    const out3 = execFileSync(process.execPath, ['-e', 'console.log(JSON.stringify(require("./lib/config").load()))', '--', '--no-direct-only'], {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, HOMESTREAM_CONFIG: cfgFile },
      encoding: 'utf8',
    });
    const cfg3 = JSON.parse(out3);
    assert.equal(cfg3.directOnly, false);
    assert.equal(cfg3.optimize, 'cache');

    const out4 = execFileSync(process.execPath, ['-e', 'console.log(JSON.stringify(require("./lib/config").load()))'], {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, HOMESTREAM_CONFIG: cfgFile, HOMESTREAM_DIRECT_ONLY: '0' },
      encoding: 'utf8',
    });
    const cfg4 = JSON.parse(out4);
    assert.equal(cfg4.directOnly, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Jobs, Clips, and WebpCache disable heavy work in directOnly mode while keeping text subtitles', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-direct-units-'));
  try {
    const cfg = { directOnly: true, optimize: 'off', dataDir: tmp, cacheDir: path.join(tmp, 'opt'), clipsDir: path.join(tmp, 'clips'), webpDir: path.join(tmp, 'webp'), ffmpegPath: 'ffmpeg' };
    fs.mkdirSync(cfg.cacheDir, { recursive: true });
    fs.mkdirSync(path.join(tmp, 'subs'), { recursive: true });
    const lib = Object.assign(new EventEmitter(), { db: { files: {}, items: {} }, file: () => null, progress: {} });
    const jobs = new Jobs(cfg, lib);
    const sample = {
      id: 'f1', path: path.join(tmp, 'movie.mkv'), size: 1000, addedAt: Date.now(),
      probe: {
        container: 'matroska', duration: 60, bitrate: 2e6,
        video: { codec: 'hevc', width: 1920, height: 1080, bitDepth: 10 },
        audio: [{ index: 0, codec: 'dts', channels: 6, default: true }], defaultAudio: 0,
        subtitles: [
          { index: 0, codec: 'subrip', language: 'eng', text: true },
          { index: 1, codec: 'hdmv_pgs_subtitle', language: 'eng', text: false },
        ],
      },
    };
    assert.equal(jobs.wantsCopy(sample), false);
    assert.deepEqual(jobs.pictureTracks(sample), []);
    const ov = jobs.overview({ brief: true });
    assert.equal(ov.encoder, 'disabled (directOnly mode)');
    assert.equal(ov.checkingFile, null);
    assert.deepEqual(ov.damaged, []);

    // Enqueues embedded text subtitle extraction without preparing any video copy
    const queued = [];
    jobs.enqueue = (id) => queued.push(id);
    jobs.consider(sample);
    assert.deepEqual(queued, ['f1']);

    const clips = new Clips(cfg);
    await assert.rejects(() => clips.convert({ id: 'c1', file: path.join(tmp, 'a.mp4') }), /directOnly mode/);

    const webp = new WebpCache(cfg);
    webp.enqueue(path.join(tmp, 'p.jpg'), 'poster-a.jpg');
    assert.equal(webp.queue.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('server.js --direct-only serves direct files, extracts subtitles, and refuses live conversions', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-direct-e2e-'));
  let child = null;
  try {
    const media = path.join(tmp, 'Media');
    const data = path.join(tmp, 'data');
    fs.mkdirSync(media, { recursive: true });
    const srt = path.join(tmp, 'src.srt');
    fs.writeFileSync(srt, '1\n00:00:00,000 --> 00:00:01,500\nHello from directOnly\n');
    const mkv = path.join(media, 'Afterglow (2025).mkv');
    // Build a tiny 2s MKV with H.264 video, 2 AAC audio tracks, and 1 embedded SRT subtitle track
    execFileSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc=s=320x180:d=2',
      '-f', 'lavfi', '-i', 'sine=f=440:d=2',
      '-f', 'lavfi', '-i', 'sine=f=880:d=2',
      '-i', srt,
      '-map', '0:v:0', '-map', '1:a:0', '-map', '2:a:0', '-map', '3:s:0',
      '-c:v', 'libx264', '-t', '2', '-c:a', 'aac', '-c:s', 'srt',
      '-metadata:s:a:0', 'language=eng', '-metadata:s:a:1', 'language=jpn',
      '-metadata:s:s:0', 'language=eng',
      mkv,
    ], { windowsHide: true });
    // Also place a sidecar Spanish subtitle beside the video
    fs.writeFileSync(path.join(media, 'Afterglow (2025).es.srt'), '1\n00:00:00,000 --> 00:00:01,500\nHola directo\n');
    // Backdate mtime by 2 minutes so arriving() treats the file as settled immediately
    const past = new Date(Date.now() - 120000);
    fs.utimesSync(mkv, past, past);

    const port = await freePort();
    const cfgFile = path.join(tmp, 'config.json');
    fs.writeFileSync(cfgFile, JSON.stringify({ mediaDirs: [media], dataDir: data, port, tmdbApiKey: '' }));

    const base = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, ['server.js', '--direct-only'], {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, HOMESTREAM_CONFIG: cfgFile },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });

    // Wait for server to respond and index the sample MKV
    let libJson = null;
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch(`${base}/api/library`);
        if (r.ok) {
          const j = await r.json();
          if (j.items && j.items.length > 0) { libJson = j; break; }
        }
      } catch { /* starting */ }
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.ok(libJson && libJson.items.length === 1, `server did not index sample MKV (${stderr})`);
    const itemJson = await (await fetch(`${base}/api/item/${encodeURIComponent(libJson.items[0].key)}`)).json();
    const fileId = itemJson.files[0].id;

    // Wait for background embedded text subtitle extraction to finish (without polling /api/play which yields jobs)
    let status = null;
    for (let i = 0; i < 40; i++) {
      status = await (await fetch(`${base}/api/status?brief=1`)).json();
      if (status.jobs.queued === 0 && status.jobs.running.length === 0 && fs.existsSync(path.join(data, 'subs', fileId, '0.vtt'))) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.equal(status.directOnly, true);
    assert.equal(status.jobs.encoder, 'disabled (directOnly mode)');

    const plan = await (await fetch(`${base}/api/play/${fileId}?hevc=0&av1=0`)).json();
    assert.equal(plan.kind, 'file');
    assert.equal(plan.mode, 'direct');
    assert.equal(plan.directOnly, true);
    assert.ok(plan.url.startsWith(`/media/${fileId}/`));
    assert.equal(plan.audio, null, 'non-inband browser gets no fake server-remux audio menu');
    assert.ok(plan.subtitles.some((s) => s.src.startsWith('/subs/')), 'embedded text subtitle extracted');
    assert.ok(plan.subtitles.some((s) => s.src.startsWith('/extsubs/')), 'sidecar subtitle served');

    // Verify embedded + sidecar VTT endpoints actually serve cue text
    const embSub = plan.subtitles.find((s) => s.src.startsWith('/subs/'));
    const extSub = plan.subtitles.find((s) => s.src.startsWith('/extsubs/'));
    assert.match(await (await fetch(`${base}${embSub.src}`)).text(), /Hello from directOnly/);
    assert.match(await (await fetch(`${base}${extSub.src}`)).text(), /Hola directo/);

    // Safari (pick=1) and Samsung TV (tv=1) still get direct playback + in-band audio tracks
    const safariPlan = await (await fetch(`${base}/api/play/${fileId}?pick=1`)).json();
    assert.equal(safariPlan.kind, 'file');
    assert.equal(safariPlan.directOnly, true);
    assert.equal(safariPlan.audio.inband, true);

    const tvPlan = await (await fetch(`${base}/api/play/${fileId}?tv=1&mkv=1`)).json();
    assert.equal(tvPlan.kind, 'file');
    assert.equal(tvPlan.directOnly, true);
    assert.equal(tvPlan.audio.inband, true);

    // Device fallback retry (nodirect=1) returns clean 415 instead of spawning ffmpeg live stream
    const nd = await fetch(`${base}/api/play/${fileId}?nodirect=1`);
    assert.equal(nd.status, 415);
    const ndJson = await nd.json();
    assert.match(ndJson.error, /directOnly/i);

    // Seek preview and uncached episode thumb return 204 / 404 without decoding video
    const prev = await fetch(`${base}/api/preview/${fileId}?at=1`, { headers: { Referer: `${base}/` } });
    assert.equal(prev.status, 204);
    const thumb = await fetch(`${base}/thumb/${fileId}.jpg`);
    assert.equal(thumb.status, 404);

    // Zero live sessions spawned
    const statusAfter = await (await fetch(`${base}/api/status?brief=1`)).json();
    assert.equal(statusAfter.jobs.liveSessions, 0);
  } finally {
    if (child && child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise((r) => { child.once('exit', r); setTimeout(r, 2000); });
      if (child.exitCode === null) try { child.kill('SIGKILL'); } catch { /* */ }
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
