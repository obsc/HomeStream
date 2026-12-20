'use strict';
const { execFile, spawn } = require('child_process');
const { parseChapters } = require('./chapters');

let cfg;
function init(config) { cfg = config; }

function run(bin, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { maxBuffer: 64 * 1024 * 1024, windowsHide: true, ...opts }, (err, stdout, stderr) => {
      if (err) { err.stderr = stderr; return reject(err); }
      resolve(stdout);
    });
  });
}

async function checkTools() {
  try { await run(cfg.ffprobePath, ['-version']); await run(cfg.ffmpegPath, ['-version']); return true; }
  catch { return false; }
}

/** Everything ffprobe knows about a file's streams and container, as JSON. */
async function probeRaw(file) {
  const out = await run(cfg.ffprobePath, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', '-show_chapters', file], { timeout: 60e3 });
  return JSON.parse(out);
}

const TEXT_SUBS = ['subrip', 'ass', 'ssa', 'mov_text', 'webvtt', 'text'];
function subtitleInfo(streams) {
  const tags = (s) => s.tags || {};
  return streams.filter((s) => s.codec_type === 'subtitle').map((s, i) => ({
    index: i, codec: s.codec_name, language: tags(s).language || null, title: tags(s).title || null,
    forced: !!(s.disposition && s.disposition.forced),
    text: TEXT_SUBS.includes(s.codec_name),
  }));
}

/** Subtitle tracks of a subtitles-only file (the "<name>.mks" kept next to a replaced MKV). */
async function probeSubs(file) {
  return subtitleInfo((await probeRaw(file)).streams || []);
}

/** Turn raw ffprobe JSON into the compact probe shape Home Stream stores. */
function parseProbe(j) {
  const v = j.streams.find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
  const audio = j.streams.filter((s) => s.codec_type === 'audio');
  const subs = j.streams.filter((s) => s.codec_type === 'subtitle');
  const tags = (s) => s.tags || {};
  let hdr = null; let dvProfile = null;
  if (v) {
    const dovi = (v.side_data_list || []).find((d) => /dovi|dolby vision/i.test(d.side_data_type || ''));
    if (dovi) { hdr = 'DV'; dvProfile = dovi.dv_profile != null ? Number(dovi.dv_profile) : null; }
    else if (v.color_transfer === 'smpte2084') hdr = 'HDR10';
    else if (v.color_transfer === 'arib-std-b67') hdr = 'HLG';
  }
  const defA = audio.findIndex((a) => a.disposition && a.disposition.default);
  // MP4s keep a track's name in its handler name (Home Stream writes it there when it converts an MKV); the usual
  // "SoundHandler"-style values are only the muxer's own.
  const handlerTitle = (h) => (h && !/handler|core media|iso ?media|produced by|^(audio|sound|stereo|mono)$/i.test(h) ? h : null);
  return {
    container: j.format.format_name,
    startTime: Number(j.format.start_time) || 0,
    duration: Number(j.format.duration) || 0,
    bitrate: Number(j.format.bit_rate) || 0,
    video: v ? {
      codec: v.codec_name, tag: v.codec_tag_string, profile: v.profile,
      width: v.width, height: v.height, pixFmt: v.pix_fmt, hdr, dvProfile,
      fps: (() => { const [a, b] = String(v.avg_frame_rate || '0/1').split('/').map(Number); return b ? Math.round((a / b) * 100) / 100 : null; })(),
      bitDepth: /10|12/.test(v.pix_fmt || '') ? 10 : 8,
      ...(v.extradata_size != null ? { extradataSize: Number(v.extradata_size) } : {}),
    } : null,
    audio: audio.map((a, i) => ({
      index: i, codec: a.codec_name, profile: a.profile, channels: a.channels,
      language: tags(a).language || null, title: tags(a).title || handlerTitle(tags(a).handler_name),
      default: !!(a.disposition && a.disposition.default),
      commentary: !!(a.disposition && a.disposition.comment) || undefined,
      description: !!(a.disposition && a.disposition.visual_impaired) || undefined,
      atmos: /atmos/i.test(`${a.profile || ''} ${tags(a).title || ''}`),
    })),
    defaultAudio: Math.max(0, defA),
    subtitles: subtitleInfo(subs),
    chapters: parseChapters(j.chapters),
  };
}

/** Read codecs, resolution, HDR and tracks from a file. */
async function probe(file) {
  return parseProbe(await probeRaw(file));
}

/** Time (s) of the keyframe at or before t, which is where a lossless (copy) seek really starts. */
async function keyframeAt(file, t, startTime = 0) {
  const out = await run(cfg.ffprobePath, ['-v', 'error', '-select_streams', 'v:0', '-read_intervals', `${t}%+#1`,
    '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', file], { timeout: 15000 });
  const pts = parseFloat(String(out).trim().split(/\s+/)[0]);
  return Number.isFinite(pts) ? Math.max(0, Math.min(t, pts - startTime)) : t;
}

// ---- What can the device play? -------------------------------------------
// caps come from the browser (canPlayType). The "target" default is an iPhone.
// iPhone 16 Pro Max: HEVC (incl. HDR10/Dolby Vision), AV1 hardware decode, Dolby Digital (+).
// pick: the browser switches between a file's audio tracks itself (Safari does; Chrome plays the default track only).
const IPHONE_CAPS = { hevc: true, av1: true, eac3: true, ac3: true, flac: false, pick: true };

function videoOk(p, caps) {
  const v = p.video;
  if (!v) return true;
  if (v.codec === 'h264') return v.bitDepth === 8;
  if (v.codec === 'hevc') return !!caps.hevc;
  if (v.codec === 'av1') return !!caps.av1;
  return false;
}
function videoNeedsTagFix(p) {
  if (!p.video || p.video.codec !== 'hevc') return false;
  return p.video.dvProfile === 5 ? !['dvh1', 'hvc1'].includes(p.video.tag) : p.video.tag !== 'hvc1';
}

function audioOk(a, caps) {
  if (!a) return true;
  if (['aac', 'mp3'].includes(a.codec)) return true;
  if (a.codec === 'alac') return !!caps.pick; // Apple/Safari native; Chrome/Android/TV cannot decode ALAC
  if (a.codec === 'ac3') return !!caps.ac3;
  if (a.codec === 'eac3') return !!caps.eac3;
  if (a.codec === 'flac') return !!caps.flac;
  if (a.codec === 'opus') return !!caps.opus; // Chrome/Edge MSE (fMP4 HLS) and the Samsung TV app
  return false;
}
/** Can this audio go into a stream (HLS) as it is? Chrome's stream player, used for every stream on a PC or Android,
 *  refuses AAC with more than 6 channels ("Channel Configuration(12) is not supported": Parasite's 7.1, Dec 14 2026),
 *  though it plays it from the file itself. */
function streamAudioOk(a) { return !a || a.codec !== 'aac' || (a.channels || 2) <= 6; }
function isMp4Container(p, file) {
  return /mp4|mov/.test(p.container) && /\.(mp4|m4v|mov)$/i.test(file);
}

/**
 * Decide how a file reaches a device:
 *  direct  - send the file untouched
 *  remux   - same video/audio bits, re-wrapped (lossless, fast)
 *  audio   - copy video, convert only the audio track
 *  video   - re-encode the video (slow; last resort)
 */
function decide(p, file, caps, audioIdx = p.defaultAudio) {
  const a = p.audio[audioIdx] || p.audio[0];
  const vOk = videoOk(p, caps);
  const aOk = audioOk(a, caps);
  if (!vOk) return { mode: 'video', audioCopy: aOk && streamAudioOk(a) };
  // Bitrate cap (e.g. AirPlay >70 Mbps, Sharing limit, or high-bitrate Watch Party files >12 Mbps). Only worth it with a GPU encoder.
  if (caps.maxbr && p.bitrate > caps.maxbr && encoder && encoder !== 'libx264') return { mode: 'video', audioCopy: aOk && streamAudioOk(a), maxBitrate: caps.maxbr };
  if (!aOk) return { mode: 'audio' };
  // The Samsung TV app (caps.tv) plays MKVs, and HEVC whatever its tag, as they are.
  const containerOk = isMp4Container(p, file) || (caps.mkv && /matroska/.test(p.container));
  if (!containerOk || (videoNeedsTagFix(p) && !caps.tv) || !audioFits(p, caps, audioIdx)) return { mode: streamAudioOk(a) ? 'remux' : 'audio' };
  return { mode: 'direct' };
}

/** Will the browser play this audio track from the file itself? Safari can switch to any track (caps.pick). Others
 *  play the file's default track only, and an MP4 that marks several tracks as default may play them all at once. */
function audioFits(p, caps, audioIdx) {
  if (caps.pick || p.audio.length < 2) return true;
  return audioIdx === p.defaultAudio && p.audio.filter((a) => a.default).length <= 1;
}

// ---- Hardware encoders ------------------------------------------------------
let encoder = null;
async function detectEncoder() {
  const candidates = ['hevc_nvenc', 'hevc_qsv', 'hevc_amf', 'hevc_videotoolbox', 'h264_nvenc', 'h264_qsv', 'h264_amf', 'h264_videotoolbox'];
  for (const c of candidates) {
    try {
      await run(cfg.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=640x360:d=0.2',
        '-frames:v', '2', '-c:v', c, '-f', 'null', '-'], { timeout: 15000 });
      encoder = c; return c;
    } catch { /* not available */ }
  }
  encoder = cfg.allowSoftwareTranscode ? 'libx264' : null;
  return encoder;
}
function getEncoder() { return encoder; }

let canTonemap = false;
async function detectFilters() {
  try { canTonemap = /\bzscale\b/.test(await run(cfg.ffmpegPath, ['-hide_banner', '-filters'])); } catch { canTonemap = false; }
}

/** ffmpeg arguments for video/audio given a decision. hevcOk: may the output be HEVC. eac3Ok: may surround audio be Dolby Digital Plus. */
function codecArgs(p, decision, { hevcOk, eac3Ok = true, surroundAac = false, audioIdx, live }) {
  const args = ['-map', '0:V:0', '-map', `0:a:${audioIdx}?`];
  if (decision.mode === 'video') {
    let enc = encoder || 'libx264';
    if (!hevcOk && enc.startsWith('hevc')) enc = enc.replace('hevc', 'h264');
    const maxH = Math.min(2160, decision.maxHeight || 2160);
    const h = p.video && p.video.height > maxH ? maxH : null;
    args.push('-c:v', enc);
    const cap = decision.maxBitrate ? Math.floor(decision.maxBitrate * 0.85) : 0;
    const capArgs = cap ? ['-maxrate', String(cap), '-bufsize', String(cap * 2)] : [];
    if (enc === 'libx264') args.push('-preset', live ? 'veryfast' : 'medium', '-crf', '18', ...capArgs);
    else if (enc.endsWith('nvenc')) args.push('-preset', 'p5', '-rc', 'vbr', '-cq', '19', '-b:v', cap ? String(decision.targetBitrate || Math.floor(cap * 0.7)) : '0', ...capArgs);
    else if (enc.endsWith('qsv')) args.push(...(cap ? ['-b:v', String(Math.floor(cap * 0.7)), ...capArgs] : ['-global_quality', '20']));
    else if (enc.endsWith('amf')) args.push('-quality', 'quality', ...(cap ? ['-rc', 'vbr_peak', '-b:v', String(Math.floor(cap * 0.7)), ...capArgs] : ['-rc', 'cqp', '-qp_i', '20', '-qp_p', '22']));
    else if (cap) args.push('-b:v', String(Math.floor(cap * 0.7)), ...capArgs);
    const filters = [];
    if (decision.maxWidth) filters.push(`scale=w='min(iw,${decision.maxWidth})':h='min(ih,${maxH})':force_original_aspect_ratio=decrease:force_divisible_by=2`);
    else if (h) filters.push(`scale=-2:${h}`);
    if (enc.startsWith('hevc')) args.push('-tag:v', 'hvc1', '-pix_fmt', p.video.bitDepth === 10 ? 'p010le' : 'yuv420p');
    else {
      // H.264 is 8-bit SDR: map HDR10/HLG/DV 7-8 to SDR so colors don't look washed out.
      // DV Profile 5 uses proprietary IPTPQc2 without HDR10 base layer (zscale cannot convert it);
      // setparams fills missing primaries/matrix tags on partially-tagged HDR10/HLG encodes.
      if (p.video.hdr && p.video.dvProfile !== 5 && canTonemap) {
        const trc = p.video.hdr === 'HLG' ? 'arib-std-b67' : 'smpte2084';
        filters.push(`setparams=color_primaries=bt2020:color_trc=${trc}:colorspace=bt2020nc`, 'zscale=t=linear:npl=100', 'format=gbrpf32le', 'zscale=p=bt709', 'tonemap=hable:desat=0', 'zscale=t=bt709:m=bt709:r=tv');
      }
      filters.push('format=yuv420p');
    }
    if (filters.length) args.push('-vf', filters.join(','));
  } else {
    args.push('-c:v', 'copy');
    // Dolby Vision profile 5 has no HDR10 fallback, so it must be labelled as Dolby Vision.
    if (p.video && p.video.codec === 'hevc') {
      // Some HEVC MKVs store VPS/SPS/PPS in-band with an empty 23-byte hvcC header; extract them into
      // init.mp4/moov so labelling the stream hvc1/dvh1 does not fail MSE/AVFoundation demuxing (code 4).
      if (p.video.extradataSize == null || p.video.extradataSize <= 23) args.push('-bsf:v', 'hevc_mp4toannexb,extract_extradata');
      args.push('-tag:v', p.video.dvProfile === 5 ? 'dvh1' : 'hvc1');
    }
    // Keep the Dolby Vision box (dvcC/dvvC) in the MP4 segments: ffmpeg only writes it with -strict unofficial.
    // Not for profile 7 (Blu-ray dual layer, Chernobyl's remuxes): Apple devices play only profiles 5 and 8 and may
    // refuse a stream labelled 7. Without the box it plays as the HDR10 picture it carries.
    if (p.video && p.video.hdr === 'DV' && p.video.dvProfile !== 7) args.push('-strict', 'unofficial');
  }
  const a = p.audio[audioIdx];
  const copyAudio = a && (decision.mode === 'direct' || decision.mode === 'remux' || (decision.mode === 'video' && decision.audioCopy));
  if (!a) { /* no audio */ }
  else if (copyAudio) args.push('-c:a', 'copy');
  // Prepared copies on disk get AAC 5.1 (every browser plays it); live streams use E-AC-3 5.1 on devices that decode
  // Dolby Digital Plus (iPhone, AirPlay, Samsung TV) and AAC 5.1 everywhere else (Windows, Android) instead of downmixing to stereo.
  else if ((a.channels || 2) > 2 && eac3Ok && !surroundAac) args.push('-c:a', 'eac3', '-b:a', '640k', '-ac', String(Math.min(a.channels, 6)));
  else if ((a.channels || 2) > 2) args.push('-c:a', 'aac', '-b:a', '512k', '-ac', String(Math.min(a.channels, 6)));
  else args.push('-c:a', 'aac', '-b:a', '256k', '-ac', '2');
  return args;
}

module.exports = { init, run, spawn, checkTools, probe, parseProbe, probeRaw, probeSubs, keyframeAt, decide, codecArgs, detectEncoder, detectFilters, getEncoder, IPHONE_CAPS, audioOk, streamAudioOk, videoOk };
