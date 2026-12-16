'use strict';
// ASS/SSA subtitles to WebVTT, for players that show plain text (iPhone, AirPlay, the browser's own player).
// ffmpeg's converter keeps vector drawings as text ("m 424.82 723 l 574 895 ...") and fails outright on a drawing
// longer than 1 MB ("Buffer too small", [Trix] Demon Slayer S03E03). This one drops drawings, override tags and
// repeats (typesetting draws a sign several times, or once per frame while it moves), keeps italics and bold, and
// puts signs placed at the top of the picture at the top.

const fs = require('fs');

const time = (t) => {
  const m = /^(\d+):(\d\d):(\d\d)[.:](\d+)$/.exec(String(t).trim());
  if (!m) return NaN;
  return ((+m[1] * 60 + +m[2]) * 60 + +m[3]) * 1000 + Math.round(Number(`0.${m[4]}`) * 1000);
};
const stamp = (ms) => {
  const p = (n, w = 2) => String(n).padStart(w, '0');
  const h = Math.floor(ms / 3600e3); const m = Math.floor(ms / 60e3) % 60; const s = Math.floor(ms / 1000) % 60;
  return `${p(h)}:${p(m)}:${p(s)}.${p(ms % 1000, 3)}`;
};
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Alignment of each style: true when it sits at the top (numpad 7-9; SSA's legacy numbers 5-7). */
function styleTops(lines) {
  const tops = new Map();
  let section = ''; let format = null; let legacy = false;
  for (const line of lines) {
    const h = /^\s*\[(.+)\]\s*$/.exec(line);
    if (h) { section = h[1].toLowerCase(); format = null; legacy = section === 'v4 styles'; continue; }
    if (!section.includes('styles')) continue;
    if (/^Format:/i.test(line)) { format = line.slice(7).split(',').map((x) => x.trim().toLowerCase()); continue; }
    if (!/^Style:/i.test(line) || !format) continue;
    const v = line.slice(6).split(',');
    const name = (v[format.indexOf('name')] || '').trim();
    const a = Number(v[format.indexOf('alignment')]);
    tops.set(name, legacy ? a >= 5 && a <= 7 : a >= 7 && a <= 9);
  }
  return tops;
}

/** The text of one event as WebVTT cue text, and whether its own tags put it at the top ('' when nothing shows). */
function eventText(raw) {
  let out = ''; let drawing = false; let top = null; let placed = false;
  const open = []; // 'i' / 'b' tags open, innermost last (closed in order, so WebVTT nests them right)
  const set = (tag, on) => {
    if (on === open.includes(tag)) return;
    if (on) { out += `<${tag}>`; open.push(tag); return; }
    const after = open.splice(open.indexOf(tag));
    out += after.reverse().map((x) => `</${x}>`).join('');
    for (const x of after.reverse().slice(1)) { out += `<${x}>`; open.push(x); }
  };
  // text a release hides on purpose (a "your player doesn't support this" note squashed to nothing, clipped away or
  // fully transparent); not when it is animated (\t), as karaoke that fades in and out is
  let clear = false; let squashX = false; let squashY = false; let clipped = false; let animated = false;
  const re = /\{([^}]*)\}|([^{]+)|\{/g;
  let m;
  while ((m = re.exec(raw))) {
    if (m[1] !== undefined) {
      for (const tag of m[1].split('\\').slice(1)) {
        let t;
        if ((t = /^p(\d+)/.exec(tag))) drawing = Number(t[1]) > 0;
        else if ((t = /^an([1-9])/.exec(tag))) { if (top === null) top = Number(t[1]) >= 7; }
        else if ((t = /^a(\d+)$/.exec(tag))) { if (top === null) top = Number(t[1]) >= 5 && Number(t[1]) <= 7; }
        else if ((t = /^i([01]?)$/.exec(tag))) set('i', t[1] === '1');
        else if ((t = /^b(\d*)$/.exec(tag))) set('b', t[1] !== '' && t[1] !== '0');
        else if (tag === 'r' || /^r\S/.test(tag)) { set('i', false); set('b', false); }
        else if (/^(pos|move)\(/.test(tag)) placed = true;
        else if (/^t\(/.test(tag)) animated = true;
        else if ((t = /^(?:1a|alpha)&H([0-9a-f]{2})/i.exec(tag))) clear = t[1].toUpperCase() === 'FF';
        else if ((t = /^fscx(-?[\d.]+)/.exec(tag))) squashX = Number(t[1]) === 0;
        else if ((t = /^fscy(-?[\d.]+)/.exec(tag))) squashY = Number(t[1]) === 0;
        else if ((t = /^clip\((-?[\d.]+),(-?[\d.]+),(-?[\d.]+),(-?[\d.]+)\)?/.exec(tag))) clipped = Number(t[1]) === Number(t[3]) || Number(t[2]) === Number(t[4]);
      }
    } else if (m[2] !== undefined && !drawing) {
      out += esc(m[2].replace(/\\N/g, '\n').replace(/\\n/g, ' ').replace(/\\h/g, ' '));
    }
  }
  if ((clear || squashX || squashY || clipped) && !animated) return { text: '', top }; // (karaoke fades in and out)
  out += open.reverse().map((x) => `</${x}>`).join('');
  const text = out.split('\n').map((l) => l.replace(/[ \t ]+/g, ' ').trim()).filter((l) => l.replace(/<\/?[ib]>/g, '').trim()).join('\n');
  const plain = text.replace(/<\/?[ib]>/g, '').trim();
  // a lone letter or mark is a piece of a typeset sign drawn letter by letter, not something to read
  if (!plain || (plain.length === 1 && /[\x00-\x7f]/.test(plain))) return { text: '', top };
  return { text, top, placed };
}

// styles and effects of a song's lines (OP1, "ED - Romaji", "OP - Kanji", Insert, karaoke "fx"); signs are left alone
const SONG = /(^|[^a-z])(op|ed|insert|in|kara|karaoke|romaji|rom|kanji|song|lyrics?|fx)\d*([^a-z]|$)/i;

/** WebVTT for an ASS/SSA script. */
function toVtt(ass) {
  const lines = String(ass).replace(/^﻿/, '').split(/\r?\n/);
  const tops = styleTops(lines);
  let section = ''; let format = null;
  const cues = [];
  for (const line of lines) {
    const h = /^\s*\[(.+)\]\s*$/.exec(line);
    if (h) { section = h[1].toLowerCase(); format = null; continue; }
    if (section !== 'events') continue;
    if (/^Format:/i.test(line)) { format = line.slice(7).split(',').map((x) => x.trim().toLowerCase()); continue; }
    if (!/^Dialogue:/i.test(line)) continue; // Comment: lines don't show
    const f = format || ['layer', 'start', 'end', 'style', 'name', 'marginl', 'marginr', 'marginv', 'effect', 'text'];
    const parts = line.slice(9).split(',');
    const textAt = f.indexOf('text');
    const field = (k) => (parts[f.indexOf(k)] || '').trim();
    const start = time(field('start')); const end = time(field('end'));
    if (!(end > start)) continue;
    const { text, top, placed } = eventText(parts.slice(textAt).join(','));
    if (!text) continue;
    const raw = parts.slice(textAt).join(',');
    const song = SONG.test(field('style')) || SONG.test(field('effect')) || /\\[kK][fo]?\d/.test(raw);
    cues.push({ start, end, text, placed: placed && song, top: top === null ? !!tops.get(field('style').replace(/^\*/, '')) : top });
  }
  cues.sort((a, b) => a.start - b.start || a.end - b.end);
  // the same words drawn again (outline and fill as separate events, or once per frame while a sign moves): one cue
  const out = [];
  const open = new Map(); // text+place -> the cue it would continue
  for (const c of cues) {
    const key = `${c.top ? 't' : 'b'}${c.text}`;
    const prev = open.get(key);
    if (prev && c.start <= prev.end + 60) { prev.end = Math.max(prev.end, c.end); continue; }
    open.set(key, c);
    out.push(c);
  }
  // karaoke: a song line is often shown whole and again a syllable at a time ("ta", "ga", "so"...): keep the line
  const plainOf = (c) => c.text.replace(/<\/?[ib]>/g, '').toLowerCase();
  // a sing-along line placed word by word or syllable by syllable (each its own event at its own spot, all appearing
  // together): in plain text it would be a tall column of fragments ("Ya", "mi", "ka", "ke"...), so it is left out
  // (the translation is its own line); only song lines, not a sign listing names
  const piece = (c) => c.placed && !/\s/.test(plainOf(c)) && [...plainOf(c)].length <= 8;
  // (all at once, or revealed one after another while the earlier ones stay up)
  const pieces = out.filter(piece);
  const sungSet = new Set();
  for (let i = 0; i < pieces.length; i++) {
    const c = pieces[i]; let n = 0;
    for (let j = i - 1; j >= 0 && n < 2; j--) if (pieces[j].end > c.start) n++; // sorted by start: earlier ones still up
    for (let j = i + 1; j < pieces.length && pieces[j].start < c.end && n < 2; j++) n++;
    if (n >= 2) sungSet.add(c);
  }
  const sung = (c) => sungSet.has(c);
  const kept = out.filter((c) => {
    if (sung(c)) return false;
    const p = plainOf(c);
    if (p.length > 4) return true;
    return !out.some((o) => o !== c && o.start <= c.start && o.end >= c.end && plainOf(o).length > p.length && plainOf(o).includes(p));
  });
  return `WEBVTT\n\n${kept.map((c) => `${stamp(c.start)} --> ${stamp(c.end)}${c.top ? ' line:5%' : ''}\n${c.text}\n`).join('\n')}`;
}

/** Write <vttPath> from <assPath> (whole file at once, so a player never reads half of it). */
function convertFile(assPath, vttPath) {
  const vtt = toVtt(fs.readFileSync(assPath, 'utf8'));
  const tmp = `${vttPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, vtt);
  fs.renameSync(tmp, vttPath);
  return vtt;
}

module.exports = { toVtt, convertFile };
