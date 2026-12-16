'use strict';
// Picture-based subtitles (PGS, the ".sup" format of Blu-rays): each line of text is a small picture. This reads the
// pictures and when each one shows, so they can be turned into text (lib/ocr-worker.js).
// Format: a run of segments, each "PG" + PTS (90 kHz) + DTS + type + size. A display set is a composition (PCS)
// followed by windows (WDS), palettes (PDS) and objects (ODS, run-length coded bitmaps) and ends with END. A
// composition with no objects clears the screen. Pictures stay run-length coded until they are needed, because a
// film's track holds a thousand or more of them.

const PCS = 0x16; const PDS = 0x14; const ODS = 0x15; const END = 0x80;

/** Pixels of a run-length coded object: one palette index per pixel. */
function decodeRle(data, w, h) {
  const out = new Uint8Array(w * h);
  let x = 0; let y = 0; let i = 0;
  while (i < data.length && y < h) {
    let color = data[i++]; let run = 1;
    if (color === 0) {
      const b = data[i++];
      if (b === 0) { x = 0; y++; continue; } // end of line
      const flags = b >> 6;
      run = b & 0x3f;
      if (flags & 1) run = (run << 8) | data[i++];
      color = flags & 2 ? data[i++] : 0;
    }
    if (color !== 0 && x < w) out.fill(color, y * w + x, y * w + Math.min(x + run, w));
    x += run;
  }
  return out;
}

/** Short hash of bytes (FNV-1a), to tell pictures apart. */
function hash(bytes) {
  let h = 0x811c9dc5;
  for (let k = 0; k < bytes.length; k++) { h ^= bytes[k]; h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(36);
}

/** The display sets of a .sup file: [{ time, width, height, objects }]. Each object: { x, y, w, h (as shown),
 *  ow, oh, rle, crop, palette (256 x [Y, Cr, Cb, alpha]), used (palette entries its pixels use), forced, key }.
 *  An empty objects list clears the screen. */
function parse(buf) {
  const sets = [];
  const objects = new Map(); // object id -> { w, h, chunks, done, rle, used, id }
  const palettes = new Map(); // palette id -> Uint8Array(1024)
  let cur = null;
  let i = 0;
  while (i + 13 <= buf.length) {
    if (buf[i] !== 0x50 || buf[i + 1] !== 0x47) { i++; continue; } // "PG"
    const time = buf.readUInt32BE(i + 2) / 90000;
    const type = buf[i + 10];
    const size = buf.readUInt16BE(i + 11);
    const seg = buf.subarray(i + 13, i + 13 + size);
    i += 13 + size;
    if (seg.length < size) break;
    if (type === PCS && seg.length >= 11) {
      if (seg[7] & 0x80) { objects.clear(); palettes.clear(); } // epoch start: everything is defined again
      const comps = [];
      let p = 11;
      for (let k = 0; k < seg[10] && p + 8 <= seg.length; k++) {
        const c = { oid: seg.readUInt16BE(p), flags: seg[p + 3], x: seg.readUInt16BE(p + 4), y: seg.readUInt16BE(p + 6) };
        p += 8;
        if (c.flags & 0x80 && p + 8 <= seg.length) { // only part of the object is shown
          c.crop = { x: seg.readUInt16BE(p), y: seg.readUInt16BE(p + 2), w: seg.readUInt16BE(p + 4), h: seg.readUInt16BE(p + 6) };
          p += 8;
        }
        comps.push(c);
      }
      cur = { time, width: seg.readUInt16BE(0), height: seg.readUInt16BE(2), paletteId: seg[9], comps };
    } else if (type === PDS && seg.length >= 2) {
      const pal = palettes.get(seg[0]) || new Uint8Array(1024);
      for (let p = 2; p + 5 <= seg.length; p += 5) pal.set([seg[p + 1], seg[p + 2], seg[p + 3], seg[p + 4]], seg[p] * 4);
      palettes.set(seg[0], pal);
    } else if (type === ODS && seg.length >= 4) {
      const oid = seg.readUInt16BE(0); const seq = seg[3];
      if (seq & 0x80) { // first part: size, then run-length data (larger objects continue in more segments)
        if (seg.length >= 11) objects.set(oid, { w: seg.readUInt16BE(7), h: seg.readUInt16BE(9), chunks: [seg.subarray(11)], done: !!(seq & 0x40) });
      } else {
        const o = objects.get(oid);
        if (o && !o.done) { o.chunks.push(seg.subarray(4)); if (seq & 0x40) o.done = true; }
      }
    } else if (type === END && cur) {
      const pal = palettes.get(cur.paletteId) || new Uint8Array(1024);
      const shown = [];
      for (const c of cur.comps) {
        const o = objects.get(c.oid);
        if (!o || !o.done || !o.w || !o.h) continue;
        if (!o.rle) {
          o.rle = o.chunks.length === 1 ? o.chunks[0] : Buffer.concat(o.chunks);
          o.chunks = null;
          const px = decodeRle(o.rle, o.w, o.h);
          const seen = new Uint8Array(256);
          for (let k = 0; k < px.length; k++) seen[px[k]] = 1;
          o.used = [];
          for (let k = 0; k < 256; k++) if (seen[k]) o.used.push(k); // entry 0 is often see-through, but not always
          o.id = `${hash(o.rle)}.${o.w}x${o.h}`;
        }
        let w = o.w; let h = o.h; let crop = null;
        if (c.crop && c.crop.w && c.crop.h) {
          w = Math.min(c.crop.w, o.w - c.crop.x); h = Math.min(c.crop.h, o.h - c.crop.y);
          if (w <= 0 || h <= 0) continue;
          crop = { x: c.crop.x, y: c.crop.y };
        }
        shown.push({
          x: c.x, y: c.y, w, h, ow: o.w, oh: o.h, rle: o.rle, crop, used: o.used, palette: pal.slice(),
          forced: !!(c.flags & 0x40), key: `${o.id}${crop ? `.${crop.x},${crop.y},${w}x${h}` : ''}`,
        });
      }
      sets.push({ time: cur.time, width: cur.width, height: cur.height, objects: shown.filter((o) => opacity(o) > 8) });
      cur = null;
    }
    // WDS (windows) only matter for drawing on a TV
  }
  return sets;
}

/** How opaque an object is at its strongest pixel (0-255). Fades are palette changes: 0 means invisible. */
function opacity(o) {
  let a = 0;
  for (const c of o.used) a = Math.max(a, o.palette[c * 4 + 3]);
  return a;
}

/** The palette indices of an object as shown (cropped if only part of it is shown). */
function pixels(o) {
  const all = decodeRle(o.rle, o.ow, o.oh);
  if (!o.crop) return all;
  const part = new Uint8Array(o.w * o.h);
  for (let r = 0; r < o.h; r++) part.set(all.subarray((o.crop.y + r) * o.ow + o.crop.x, (o.crop.y + r) * o.ow + o.crop.x + o.w), r * o.w);
  return part;
}

/** When each picture is on screen: [{ start, end, width, height, objects }]. A picture stays until the next display
 *  set; the same pictures shown again (a fade, a repeat) extend it, keeping their most opaque look. */
function cues(sets) {
  const out = [];
  let open = null;
  const same = (a, b) => a.length === b.length && a.every((o, k) => o.key === b[k].key && o.x === b[k].x && o.y === b[k].y);
  const strength = (objs) => objs.reduce((n, o) => n + opacity(o), 0);
  for (const s of sets) {
    if (open && s.objects.length && same(open.objects, s.objects)) { // still showing (a fade in, a palette change)
      if (strength(s.objects) > strength(open.objects)) open.objects = s.objects;
      continue;
    }
    if (open) { open.end = s.time; if (open.end > open.start) out.push(open); open = null; }
    if (s.objects.length) open = { start: s.time, end: null, width: s.width, height: s.height, objects: s.objects };
  }
  if (open) { open.end = open.start + 5; out.push(open); }
  return out;
}

/** A grey picture of an object for text recognition: the letters' fill dark on white, their outline and the
 *  background white, with a margin, enlarged for small (DVD-sized) subtitles. */
function toGray(o, scale = 1, margin = 16) {
  const px = pixels(o);
  const W = o.w * scale + margin * 2; const H = o.h * scale + margin * 2;
  const g = new Uint8Array(W * H).fill(255);
  const top = opacity(o) || 255; // read half-faded pictures at full strength
  // Letters are often light grey rather than white: the brightest solid colour counts as full strength.
  let bright = 0;
  for (const c of o.used) if (o.palette[c * 4 + 3] >= top / 2) bright = Math.max(bright, o.palette[c * 4]);
  const span = Math.max(40, bright - 16);
  const shade = new Uint8Array(256).fill(255);
  for (const c of o.used) {
    const yv = Math.min(1, Math.max(0, (o.palette[c * 4] - 16) / span)); // video range Y
    const a = Math.min(1, o.palette[c * 4 + 3] / top);
    shade[c] = Math.round(255 - 255 * yv * a);
  }
  for (let y = 0; y < o.h * scale; y++) {
    const row = Math.floor(y / scale) * o.w;
    const at = (y + margin) * W + margin;
    for (let x = 0; x < o.w * scale; x++) g[at + x] = shade[px[row + Math.floor(x / scale)]];
  }
  return { w: W, h: H, gray: g };
}

/** PGM (binary greymap) file bytes, which Leptonica (inside Tesseract) reads directly. */
function pgm({ w, h, gray }) {
  return Buffer.concat([Buffer.from(`P5\n${w} ${h}\n255\n`, 'ascii'), Buffer.from(gray.buffer, gray.byteOffset, gray.length)]);
}

module.exports = { parse, cues, pixels, opacity, toGray, pgm, decodeRle };
