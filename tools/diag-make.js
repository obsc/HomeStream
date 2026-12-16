'use strict';
// Makes short test clips that show which details of a converted MP4 a phone refuses.
// Usage, from the Home Stream folder:  node tools\diag-make.js "<path to an episode .mp4>"
// Writes public\diag\*.mp4, which public\diag.html plays one by one. Media files are only read.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const cfg = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
const ffmpeg = cfg.ffmpegPath || 'ffmpeg';
const src = process.argv[2];
if (!src || !fs.existsSync(src)) { console.error('Give the path of an episode .mp4'); process.exit(1); }
const out = path.join(root, 'public', 'diag');
fs.mkdirSync(out, { recursive: true });

const run = (name, args) => {
  const t0 = Date.now();
  execFileSync(ffmpeg, ['-hide_banner', '-v', 'error', '-nostdin', '-y', ...args], { stdio: 'inherit' });
  console.log(`${name} ok (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
};
const o = (f) => path.join(out, f);
const clip = ['-t', '120', '-i', src];
const mp4 = ['-movflags', '+faststart', '-f', 'mp4'];
const evenAudio = ['-bsf:a', 'setts=ts=N*1024:duration=1024'];
// Two steps: newer ffmpeg rescales after the expression, so first move to 1/24000, then number the frames.
const evenVideo = ['-bsf:v', 'setts=time_base=1/24000,setts=ts=N*1001:duration=1001', '-video_track_timescale', '24000'];

// 1-4: the first two minutes of the episode, as converted, without chapters/tags, and with the timing evened out
run('copy', [...clip, '-map', '0:v:0', '-map', '0:a:0', '-c', 'copy', ...mp4, o('copy.mp4')]);
run('copy-nochap', [...clip, '-map', '0:v:0', '-map', '0:a:0', '-c', 'copy', '-map_chapters', '-1', '-map_metadata', '-1', ...mp4, o('copy-nochap.mp4')]);
run('audio-even', [...clip, '-map', '0:v:0', '-map', '0:a:0', '-c', 'copy', ...evenAudio, ...mp4, o('audio-even.mp4')]);
run('both-even', [...clip, '-map', '0:v:0', '-map', '0:a:0', '-c', 'copy', ...evenAudio, ...evenVideo, ...mp4, o('both-even.mp4')]);
// 5-6: picture only, sound only
run('video-only', [...clip, '-map', '0:v:0', '-c', 'copy', ...mp4, o('video-only.mp4')]);
run('audio-only', [...clip, '-map', '0:a:0', '-c', 'copy', ...mp4, o('audio-only.mp4')]);
// 7-8: a freshly made clip, as is and after the same MKV-to-MP4 conversion the app does
const lavfi = ['-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=24000/1001:d=20', '-f', 'lavfi', '-i', 'sine=f=440:sample_rate=44100:d=20',
  '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k'];
run('ref', [...lavfi, ...mp4, o('ref.mp4')]);
const mkv = o('ref.mkv');
run('ref.mkv', [...lavfi, '-f', 'matroska', mkv]);
run('ref-via-mkv', ['-i', mkv, '-map', '0:v:0', '-map', '0:a?', '-c', 'copy', '-map_metadata', '0', '-map_chapters', '0',
  '-max_muxing_queue_size', '4096', ...mp4, o('ref-via-mkv.mp4')]);
console.log('done');
