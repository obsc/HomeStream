'use strict';
const fs = require('node:fs');

function streamRange(req, res, file, st, headers, handle) {
  const etag = headers.ETag;
  const mtimeUtc = headers['Last-Modified'];
  const ifRange = req.headers['if-range'];
  const rangeAllowed = !ifRange || ifRange === etag || ifRange === mtimeUtc;
  const range = rangeAllowed && req.headers.range && /^bytes=(\d*)-(\d*)$/.exec(req.headers.range.trim());
  let start = 0; let end = st.size - 1; let code = 200;
  if (range && (range[1] !== '' || range[2] !== '')) {
    if (range[1] === '' && range[2] !== '') { start = Math.max(0, st.size - Number(range[2])); }
    else { start = Number(range[1] || 0); if (range[2] !== '') end = Math.min(end, Number(range[2])); }
    if (start > end || start >= st.size) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
    code = 206; headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
  }
  const len = end - start + 1;
  headers['Content-Length'] = len;
  res.writeHead(code, headers);
  if (req.method === 'HEAD' || st.size === 0) return res.end();
  const opts = { start, end, highWaterMark: Math.min(512 * 1024, Math.max(16 * 1024, len)) };
  const stream = handle ? handle.createReadStream(opts) : fs.createReadStream(file, opts);
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  if (res.countMedia) stream.on('data', res.countMedia);
  stream.pipe(res);
}

module.exports = { streamRange };
