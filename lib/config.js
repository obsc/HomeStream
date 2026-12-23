'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const CONFIG_PATH = process.env.HOMESTREAM_CONFIG || path.join(ROOT, 'config.json');

/** Detect low-power hosts (Raspberry Pi / small Linux ARM SBCs, <= 2 CPU cores, or <= 4 GiB RAM).
 *  Returns a human-readable reason string, or null on normal PCs, Apple Silicon Macs, and larger servers. */
function detectWeakHardware(sys = { platform: process.platform, arch: process.arch, cpus: os.cpus().length, totalMem: os.totalmem() }) {
  const reasons = [];
  if (sys.platform === 'linux' && /^(arm|arm64)$/.test(sys.arch) && sys.cpus <= 4) reasons.push(`Linux ${sys.arch} SBC (${sys.cpus} cores)`);
  if (sys.cpus > 0 && sys.cpus <= 2) reasons.push(`${sys.cpus} CPU ${sys.cpus === 1 ? 'core' : 'cores'}`);
  if (sys.totalMem > 0 && sys.totalMem <= 4 * 1024 ** 3) reasons.push(`${(sys.totalMem / 1024 ** 3).toFixed(1)} GiB RAM`);
  return reasons.length ? reasons.join(', ') : null;
}

const defaults = {
  // Folder (or folders) to watch for movies and shows.
  mediaDirs: [path.join(ROOT, 'Media')],
  port: 8420,
  // Free key from https://www.themoviedb.org/settings/api (v3 "API Key" or v4 "Read Access Token").
  tmdbApiKey: '',
  // Optional free key from https://subdl.com/panel/api for searching SubDL subtitles.
  subdlApiKey: '',
  language: 'en-US',
  // Subtitle languages to show in the player menu ("all", or an array like ["en", "es"]).
  subtitleLanguages: 'all',
  // Optional online subtitle search (off by default; local sidecar and embedded subtitles always work).
  fetchSubtitles: false,
  // Where library data, artwork, subtitles and iPhone-ready copies are kept.
  dataDir: path.join(ROOT, 'data'),
  // Minimal Raspberry Pi / low-power mode: serve files directly + extract/serve text subtitles only.
  // "auto": turn on automatically on weak hardware (Raspberry Pi / small Linux ARM SBC, <= 2 CPU cores, or <= 4 GiB RAM).
  // true / false: force on or off (also controllable via --direct-only, --no-direct-only, or HOMESTREAM_DIRECT_ONLY=1/0).
  directOnly: 'auto',
  // "cache": make an iPhone-ready MP4 copy (lossless remux) of files Safari can't play as-is.
  // "replace": turn MKVs into MP4s that play directly and delete the MKV (same video and audio; all subtitle
  //            tracks and fonts are kept in a "<name>.mks" beside the MP4). Others still get a copy.
  // "off": never pre-convert; convert live while playing instead.
  optimize: 'cache',
  // "replace" waits at least this long after a file last changed. 0: until it is finished (lib/arriving.js), its subtitles are out
  // and missing ones have been searched for.
  replaceAfterMinutes: 0,
  // Check and fix subtitle timing against speech in the background while nothing plays (lib/timing.js).
  subtitleTiming: true,
  // Watch Party files above this bitrate (Mbps) are converted down to 1080p @ 8 Mbps so a party never saturates upload;
  // files at or below this bitrate (incl. most 4K HEVC releases at 5-10 Mbps) play untouched with zero transcoding.
  partyMaxMbps: 12,
  // Where the iPhone-ready copies go (default: <dataDir>/optimized). Big 4K files make big copies.
  cacheDir: '',
  // Remove the least recently used copies when they take more than this many GB (0 = no limit).
  cacheLimitGB: 300,
  // Never let those copies leave less free space than this on their drive.
  minFreeGB: 50,
  // Extra names this PC is opened by on the home network, for example ["media.example.com"] pointing at its home address.
  // Home addresses, plain computer names and .local/.lan names always work.
  allowedHosts: [],
  // Allow slow CPU video re-encoding when no GPU encoder (NVIDIA/Intel/AMD) is found.
  allowSoftwareTranscode: false,
  // How often to do a full re-scan as a safety net, on top of live folder watching.
  rescanMinutes: 10,
  ffmpegPath: 'ffmpeg',
  ffprobePath: 'ffprobe',
};

function load() {
  let user = {};
  if (fs.existsSync(CONFIG_PATH)) {
    try { user = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, '')); }
    catch (e) { console.error(`Could not read ${CONFIG_PATH}: ${e.message}`); process.exit(1); }
  }
  const cfg = { ...defaults, ...user };
  if (typeof cfg.mediaDirs === 'string') cfg.mediaDirs = [cfg.mediaDirs];
  if (user.mediaDir) cfg.mediaDirs = [user.mediaDir];
  if (process.env.HOMESTREAM_MEDIA) cfg.mediaDirs = process.env.HOMESTREAM_MEDIA.split(path.delimiter);
  if (process.env.TMDB_API_KEY) cfg.tmdbApiKey = process.env.TMDB_API_KEY;
  if (process.env.SUBDL_API_KEY) cfg.subdlApiKey = process.env.SUBDL_API_KEY;
  if (process.env.PORT) cfg.port = Number(process.env.PORT);
  const envDirect = String(process.env.HOMESTREAM_DIRECT_ONLY || '').trim().toLowerCase();
  let directOnly = false;
  let directOnlyReason = null;
  if (process.argv.includes('--direct-only')) { directOnly = true; directOnlyReason = 'CLI flag (--direct-only)'; }
  else if (process.argv.includes('--no-direct-only')) { directOnly = false; }
  else if (/^(1|true|yes)$/.test(envDirect)) { directOnly = true; directOnlyReason = 'HOMESTREAM_DIRECT_ONLY'; }
  else if (/^(0|false|no)$/.test(envDirect)) { directOnly = false; }
  else if (cfg.directOnly === true) { directOnly = true; directOnlyReason = 'config.json'; }
  else if (cfg.directOnly === false) { directOnly = false; }
  else {
    const weak = detectWeakHardware();
    if (weak) { directOnly = true; directOnlyReason = `auto: ${weak}`; }
  }
  cfg.directOnly = directOnly;
  cfg.directOnlyReason = directOnlyReason;
  if (cfg.directOnly) {
    cfg.optimize = 'off';
    cfg.allowSoftwareTranscode = false;
    cfg.subtitleTiming = false;
    if (user.imageCacheMB === undefined) cfg.imageCacheMB = 24;
  }
  cfg.mediaDirs = cfg.mediaDirs.map((d) => path.resolve(d));
  cfg.clipsDir = cfg.clipsDir ? path.resolve(ROOT, cfg.clipsDir) : path.join(ROOT, 'Media', 'Game Clips');
  cfg.dataDir = path.resolve(ROOT, cfg.dataDir);
  cfg.cacheDir = cfg.cacheDir ? path.resolve(ROOT, cfg.cacheDir) : path.join(cfg.dataDir, 'optimized');
  // Keep downloaded artwork, extracted episode thumbnails, and portable metadata inside the media folder itself
  // (<mediaRoot>/.homestream) so they travel with the media and never trigger re-fetches on an existing library.
  const mediaRoot = cfg.mediaDirs.find((d) => fs.existsSync(d));
  cfg.mediaMetaDir = mediaRoot ? path.join(mediaRoot, '.homestream') : null;
  cfg.imagesDir = cfg.mediaMetaDir ? path.join(cfg.mediaMetaDir, 'images') : path.join(cfg.dataDir, 'images');
  cfg.thumbsDir = cfg.mediaMetaDir ? path.join(cfg.mediaMetaDir, 'thumbs') : path.join(cfg.dataDir, 'thumbs');
  cfg.webpDir = cfg.mediaMetaDir ? path.join(cfg.mediaMetaDir, 'webp') : path.join(cfg.dataDir, 'webp');
  cfg.mediaMetaFile = cfg.mediaMetaDir ? path.join(cfg.mediaMetaDir, 'metadata.json') : null;
  for (const d of ['subs', 'hls']) fs.mkdirSync(path.join(cfg.dataDir, d), { recursive: true });
  if (cfg.mediaMetaDir) {
    try {
      for (const d of [cfg.imagesDir, cfg.thumbsDir, cfg.webpDir]) fs.mkdirSync(d, { recursive: true });
    } catch (e) {
      if (['EACCES', 'EROFS', 'EPERM'].includes(e && e.code)) {
        cfg.mediaMetaDir = null;
        cfg.mediaMetaFile = null;
        cfg.imagesDir = path.join(cfg.dataDir, 'images');
        cfg.thumbsDir = path.join(cfg.dataDir, 'thumbs');
        cfg.webpDir = path.join(cfg.dataDir, 'webp');
      } else throw e;
    }
  }
  for (const d of [cfg.imagesDir, cfg.thumbsDir, cfg.webpDir, cfg.cacheDir]) fs.mkdirSync(d, { recursive: true });
  return cfg;
}

module.exports = { load, detectWeakHardware, ROOT, CONFIG_PATH };
