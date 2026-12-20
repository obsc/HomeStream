'use strict';
const { execFile } = require('node:child_process');

// The library resolves the file. A client can only choose a timestamp.
function previews(binary, run = execFile) {
  const cache = new Map();
  let active, last = 0;
  return async (file, at) => {
    const duration = file?.probe?.duration;
    if (!file?.probe?.video || !(duration > 0) || !/^\d{1,6}$/.test(at) || Number(at) >= duration) return;
    const second = Math.floor(Number(at) / 5) * 5;
    const key = [file.id, file.size, file.mtimeMs, second].join(':');
    if (cache.has(key)) return cache.get(key);
    if (active?.key === key) return active.job;
    if (active || Date.now() - last < 180) return;
    last = Date.now();
    const job = new Promise(resolve => {
      run(binary, ['-nostdin', '-v', 'error', '-threads', '1', '-noaccurate_seek', '-ss', String(second),
        '-protocol_whitelist', 'file', '-i', file.path, '-map', '0:V:0', '-frames:v', '1', '-an',
        '-vf', 'scale=288:162:force_original_aspect_ratio=decrease', '-threads', '1', '-q:v', '5', '-f', 'mjpeg', 'pipe:1'],
      { windowsHide: true, encoding: 'buffer', timeout: 5000, maxBuffer: 128 * 1024 }, (error, frame) => {
        if (error || !frame?.length) return resolve();
        if (cache.size >= 128) cache.delete(cache.keys().next().value);
        cache.set(key, frame);
        resolve(frame);
      });
    });
    active = { key, job };
    try { return await job; } finally { active = null; }
  };
}
module.exports = { previews };
