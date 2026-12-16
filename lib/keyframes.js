'use strict';
// Where a video's keyframes are, read from the file's own index without reading the video itself: the Cues of a
// Matroska file, the sample tables of an MP4. A re-wrapped (copied) stream can only start or be cut at a keyframe, so
// knowing them up front lets lib/jobs.js offer such a stream as the whole title at once, with a full seek bar.
// (Kong, Dec 14 2026: Planet Earth's re-wrapped stream showed a seek bar of 30 seconds, growing only as fast as the
// busy drive let the re-wrap run, and another computer waited 16 seconds for it to start.)
//
// Times are seconds from the start of the file, the way ffmpeg's -ss counts them. null when the index can't be read.
const fs = require('fs');

const cache = new Map(); // path|size|mtime -> times
const inflight = new Map(); // path|size|mtime -> Promise

async function keyframes(f) {
  const key = `${f.path}|${f.size}|${f.mtimeMs}`;
  if (cache.has(key)) return cache.get(key);
  if (inflight.has(key)) return inflight.get(key);
  const job = (async () => {
    let times = null;
    const h = await fs.promises.open(f.path, 'r');
    try {
      const head = Buffer.alloc(16);
      await h.read(head, 0, 16, 0);
      if (head.readUInt32BE(0) === 0x1a45dfa3) times = await mkvKeyframes(h);
      else if (head.toString('latin1', 4, 8) === 'ftyp') times = await mp4Keyframes(h);
    } catch { times = null; } finally { await h.close(); }
    if (times) {
      const start = (f.probe && f.probe.startTime) || 0;
      // ffmpeg's output counts from the file's start time (its earliest packet, often a few ms before the first frame)
      times = [...new Set(times.map((t) => Math.round((t - start) * 1e6) / 1e6))].filter((t) => t > -1).sort((a, b) => a - b);
      if (!times.length || Math.abs(times[0]) > 0.5) times = null;
    }
    if (cache.size > 200) cache.clear();
    cache.set(key, times);
    return times;
  })().finally(() => { if (inflight.get(key) === job) inflight.delete(key); });
  inflight.set(key, job);
  return job;
}

async function readAt(h, pos, len) {
  const b = Buffer.alloc(len);
  const { bytesRead } = await h.read(b, 0, len, pos);
  return b.subarray(0, bytesRead);
}

// ---------------------------------------------------------------- Matroska
// EBML: an element is an ID (1-4 bytes, length marker kept), a size (1-8 bytes, marker removed) and its data.
function vint(b, i, keepMarker) {
  const first = b[i];
  if (first === undefined) return null;
  let len = 1; while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++;
  if (len > 8 || i + len > b.length) return null;
  let v = keepMarker ? first : first & (0xff >> len);
  let allOnes = v === (0xff >> len);
  for (let k = 1; k < len; k++) { v = v * 256 + b[i + k]; if (b[i + k] !== 0xff) allOnes = false; }
  return { v, len, unknown: !keepMarker && allOnes };
}
function* elements(b, from = 0, to = b.length) {
  let i = from;
  while (i < to) {
    const id = vint(b, i, true); if (!id) return;
    const sz = vint(b, i + id.len, false); if (!sz) return;
    const start = i + id.len + sz.len;
    const size = sz.unknown ? Infinity : sz.v;
    yield { id: id.v, pos: i, start, size, end: start + size };
    if (!Number.isFinite(size)) return;
    i = start + size;
  }
}
const uint = (b, e) => { let v = 0; for (let k = e.start; k < Math.min(e.end, b.length); k++) v = v * 256 + b[k]; return v; };

const ID = { EBML: 0x1a45dfa3, Segment: 0x18538067, SeekHead: 0x114d9b74, Seek: 0x4dbb, SeekID: 0x53ab, SeekPosition: 0x53ac,
  Info: 0x1549a966, TimestampScale: 0x2ad7b1, Tracks: 0x1654ae6b, TrackEntry: 0xae, TrackNumber: 0xd7, TrackType: 0x83,
  Cues: 0x1c53bb6b, CuePoint: 0xbb, CueTime: 0xb3, CueTrackPositions: 0xb7, CueTrack: 0xf7, Cluster: 0x1f43b675 };

async function mkvKeyframes(h) {
  const top = await readAt(h, 0, 256 * 1024);
  let seg = null;
  for (const e of elements(top)) { if (e.id === ID.Segment) { seg = e; break; } }
  if (!seg) return null;
  const segStart = seg.start;
  const where = {}; // top-level element id -> position in the file
  let scale = 1e6; let videoTrack = null;
  const seekHeads = [];
  const seenHeads = new Set();
  const visit = (e, b) => {
    if (e.id === ID.SeekHead) {
      seenHeads.add(e.pos);
      for (const s of elements(b, e.start, Math.min(e.end, b.length))) {
        if (s.id !== ID.Seek) continue;
        let sid = null; let pos = null;
        for (const x of elements(b, s.start, s.end)) { if (x.id === ID.SeekID) sid = uint(b, x); if (x.id === ID.SeekPosition) pos = uint(b, x); }
        if (sid !== null && pos !== null && !(sid in where)) where[sid] = segStart + pos;
        if (sid === ID.SeekHead && pos !== null) {
          const target = segStart + pos;
          if (!seenHeads.has(target) && seenHeads.size < 8) { seenHeads.add(target); seekHeads.push(target); }
        }
      }
    } else if (e.id === ID.Info) {
      for (const x of elements(b, e.start, Math.min(e.end, b.length))) if (x.id === ID.TimestampScale) scale = uint(b, x);
    } else if (e.id === ID.Tracks) {
      for (const t of elements(b, e.start, Math.min(e.end, b.length))) {
        if (t.id !== ID.TrackEntry) continue;
        let num = null; let type = null;
        for (const x of elements(b, t.start, t.end)) { if (x.id === ID.TrackNumber) num = uint(b, x); if (x.id === ID.TrackType) type = uint(b, x); }
        if (type === 1 && videoTrack === null) videoTrack = num;
      }
    }
  };
  // The elements before the first cluster (they are near the start), then the ones the SeekHead points to.
  for (const e of elements(top, segStart, top.length)) {
    if (e.id === ID.Cluster) break;
    if (e.end <= top.length) visit(e, top);
    else if (!(e.id in where)) where[e.id] = e.pos; // too big to have been read whole: read it below
    if (!Number.isFinite(e.size)) break;
  }
  const readElement = async (pos, max) => {
    const hb = await readAt(h, pos, 16);
    const [e] = elements(hb);
    if (!e || !Number.isFinite(e.size) || e.size > max) return null;
    const b = await readAt(h, pos, e.start + e.size);
    return { b, e: { ...e, end: e.start + e.size } };
  };
  for (const pos of seekHeads) {
    const r = await readElement(pos, 4 << 20).catch(() => null);
    if (r && r.e.id === ID.SeekHead) visit(r.e, r.b);
  }
  for (const id of [ID.Info, ID.Tracks]) {
    if ((id === ID.Info && scale !== 1e6) || (id === ID.Tracks && videoTrack !== null) || !where[id]) continue;
    const r = await readElement(where[id], 8 << 20).catch(() => null);
    if (r && r.e.id === id) visit(r.e, r.b);
  }
  if (!where[ID.Cues] || videoTrack === null) return null;
  const r = await readElement(where[ID.Cues], 64 << 20);
  if (!r || r.e.id !== ID.Cues) return null;
  const times = [];
  for (const cp of elements(r.b, r.e.start, r.e.end)) {
    if (cp.id !== ID.CuePoint) continue;
    let t = null; let forVideo = false;
    for (const x of elements(r.b, cp.start, cp.end)) {
      if (x.id === ID.CueTime) t = uint(r.b, x);
      if (x.id === ID.CueTrackPositions) for (const y of elements(r.b, x.start, x.end)) if (y.id === ID.CueTrack && uint(r.b, y) === videoTrack) forVideo = true;
    }
    if (t !== null && forVideo) times.push((t * scale) / 1e9);
  }
  return times.length ? times : null;
}

// ---------------------------------------------------------------- MP4
function* boxes(b, from = 0, to = b.length) {
  let i = from;
  while (i + 8 <= to) {
    let size = b.readUInt32BE(i); const type = b.toString('latin1', i + 4, i + 8); let hdr = 8;
    if (size === 1) { if (i + 16 > to) return; size = Number(b.readBigUInt64BE(i + 8)); hdr = 16; }
    else if (size === 0) size = to - i;
    if (size < hdr) return;
    yield { type, start: i + hdr, end: Math.min(i + size, to), full: i + size };
    i += size;
  }
}
const child = (b, box, type) => { for (const x of boxes(b, box.start, box.end)) if (x.type === type) return x; return null; };

async function mp4Keyframes(h) {
  const st = await h.stat();
  // Find the moov box among the top-level boxes (it may come after the video data).
  let pos = 0; let moov = null;
  while (pos + 8 <= st.size) {
    const hb = await readAt(h, pos, 16);
    let size = hb.readUInt32BE(0); const type = hb.toString('latin1', 4, 8);
    if (size === 1) size = Number(hb.readBigUInt64BE(8)); else if (size === 0) size = st.size - pos;
    if (size < 8) return null;
    if (type === 'moof') return null; // fragmented: no sample tables to read
    if (type === 'moov') { if (size > 256 << 20) return null; moov = await readAt(h, pos, size); break; }
    pos += size;
  }
  if (!moov) return null;
  const root = { start: 8, end: moov.length };
  for (const trak of boxes(moov, root.start, root.end)) {
    if (trak.type !== 'trak') continue;
    const mdia = child(moov, trak, 'mdia'); if (!mdia) continue;
    const hdlr = child(moov, mdia, 'hdlr');
    if (!hdlr || moov.toString('latin1', hdlr.start + 8, hdlr.start + 12) !== 'vide') continue;
    const mdhd = child(moov, mdia, 'mdhd');
    if (!mdhd || mdhd.start + 16 > mdhd.end) return null;
    const timescale = moov[mdhd.start] === 1
      ? (mdhd.start + 24 <= mdhd.end ? moov.readUInt32BE(mdhd.start + 20) : 0)
      : moov.readUInt32BE(mdhd.start + 12);
    if (!timescale) return null;
    const stbl = child(moov, child(moov, mdia, 'minf') || mdia, 'stbl'); if (!stbl) return null;
    const stts = child(moov, stbl, 'stts'); const ctts = child(moov, stbl, 'ctts'); const stss = child(moov, stbl, 'stss');
    if (!stts || !stss) return null; // no sync table: every frame is a keyframe (not worth it)
    // edit list: where the presentation starts in the media's own time
    let mediaTime = 0;
    const edts = child(moov, trak, 'edts'); const elst = edts && child(moov, edts, 'elst');
    if (elst && elst.start + 8 <= elst.end) {
      const v = moov[elst.start]; const n = moov.readUInt32BE(elst.start + 4); let o = elst.start + 8;
      const stride = v === 1 ? 20 : 12;
      for (let k = 0; k < n && o + stride <= elst.end; k++) {
        const mt = v === 1 ? Number(moov.readBigInt64BE(o + 8)) : moov.readInt32BE(o + 4);
        o += stride;
        if (mt >= 0) { mediaTime = mt; break; } // an empty edit (-1) just delays the start
      }
    }
    const stssN = stss.start + 8 <= stss.end ? Math.min(moov.readUInt32BE(stss.start + 4), Math.floor((stss.end - stss.start - 8) / 4)) : 0;
    const sync = [];
    for (let k = 0; k < stssN; k++) sync.push(moov.readUInt32BE(stss.start + 8 + k * 4));
    sync.sort((a, b) => a - b);
    // O(1)-memory run-length cursors over stts & ctts (avoids allocating multi-million-element frame arrays on long 60fps MP4s).
    const sttsN = stts.start + 8 <= stts.end ? Math.min(moov.readUInt32BE(stts.start + 4), Math.floor((stts.end - stts.start - 8) / 8)) : 0;
    const cttsN = ctts && ctts.start + 8 <= ctts.end ? Math.min(moov.readUInt32BE(ctts.start + 4), Math.floor((ctts.end - ctts.start - 8) / 8)) : 0;
    const cttsV = ctts ? moov[ctts.start] : 0;
    let sttsK = 0; let sIdx = 0; let dtsAcc = 0;
    let cttsK = 0; let cIdx = 0;
    const times = [];
    for (let i = 0; i < sync.length; i++) {
      const target = sync[i] - 1;
      if (target < 0) continue;
      while (sttsK < sttsN) {
        const c = moov.readUInt32BE(stts.start + 8 + sttsK * 8);
        const d = moov.readUInt32BE(stts.start + 12 + sttsK * 8);
        if (sIdx + c > target) break;
        dtsAcc += c * d; sIdx += c; sttsK++;
      }
      if (sttsK >= sttsN) break;
      const dCur = moov.readUInt32BE(stts.start + 12 + sttsK * 8);
      const sampleDts = dtsAcc + (target - sIdx) * dCur;
      let sampleOff = 0;
      if (cttsN > 0) {
        while (cttsK < cttsN) {
          const c = moov.readUInt32BE(ctts.start + 8 + cttsK * 8);
          if (cIdx + c > target) break;
          cIdx += c; cttsK++;
        }
        if (cttsK < cttsN) {
          const offPos = ctts.start + 12 + cttsK * 8;
          sampleOff = cttsV === 1 ? moov.readInt32BE(offPos) : moov.readUInt32BE(offPos);
        }
      }
      times.push((sampleDts + sampleOff - mediaTime) / timescale);
    }
    return times.length ? times : null;
  }
  return null;
}

module.exports = { keyframes, mkvKeyframes, mp4Keyframes };
