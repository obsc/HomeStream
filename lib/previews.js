'use strict';
const { execFile } = require('node:child_process');

const WORKERS = 2;  // FFmpeg runs at once
const WAITING = 4;  // requests kept for a free worker; the newest goes first and the oldest is let go

// The library resolves the file. A client can only choose a timestamp.
function previews(binary, run = execFile) {
  const cache = new Map();
  const jobs = new Map(); // key -> { key, job, start, finish }: being made or waiting
  const waiting = [];
  let running = 0;

  const grab = (file, second, keyframesOnly) => new Promise((resolve) => {
    // Only keyframes are decoded: with -noaccurate_seek the picture is one anyway, and big 4K files take seconds otherwise.
    run(binary, ['-nostdin', '-v', 'error', '-threads', '1', ...(keyframesOnly ? ['-skip_frame', 'nokey'] : []),
      '-noaccurate_seek', '-ss', String(second),
      '-protocol_whitelist', 'file', '-i', file.path, '-map', '0:V:0', '-frames:v', '1', '-an',
      '-vf', 'scale=288:162:force_original_aspect_ratio=decrease', '-threads', '1', '-q:v', '5', '-f', 'mjpeg', 'pipe:1'],
    { windowsHide: true, encoding: 'buffer', timeout: 12000, maxBuffer: 128 * 1024 },
    (error, frame) => resolve({ frame: !error && frame?.length ? frame : undefined, timedOut: !!error?.killed }));
  });

  function next() {
    while (running < WORKERS && waiting.length) {
      running++;
      waiting.pop().start();
    }
  }

  return async (file, at) => {
    const duration = file?.probe?.duration;
    if (!file?.probe?.video || !(duration > 0) || !/^\d{1,6}$/.test(at) || Number(at) >= duration) return;
    const second = Math.floor(Number(at) / 5) * 5;
    const key = [file.id, file.size, file.mtimeMs, second].join(':');
    if (cache.has(key)) return cache.get(key);
    if (jobs.has(key)) {
      const i = waiting.findIndex((w) => w.key === key);
      if (i >= 0) waiting.push(...waiting.splice(i, 1)); // asked for again: it is the newest now
      return jobs.get(key).job;
    }
    const entry = { key };
    entry.job = new Promise((resolve) => { entry.finish = (frame) => { jobs.delete(key); resolve(frame); }; });
    entry.start = async () => {
      let frame;
      try {
        let made = await grab(file, second, true);
        if (!made.frame && !made.timedOut) made = await grab(file, second, false); // no marked keyframe near here
        frame = made.frame;
        if (frame) {
          if (cache.size >= 128) cache.delete(cache.keys().next().value);
          cache.set(key, frame);
        }
      } finally {
        running--;
        entry.finish(frame);
        next();
      }
    };
    jobs.set(key, entry);
    waiting.push(entry);
    next();
    if (waiting.length > WAITING) waiting.shift().finish();
    return entry.job;
  };
}
module.exports = { previews };
