#!/usr/bin/env node
'use strict';
// English subtitles in ALL CAPS (closed-caption style: "OH, SANDY? YOU'RE A TRASH MONSTER?") in normal sentence case:
// "Oh, Sandy? You're a trash monster?". Kong (Dec 8 2026): "can we make it so that proper capitalization and
// punctuation is there too for all subtitles".
//
//   node tools/subs-recase.js --scan              count, per show, English tracks in capitals (nothing changed)
//   node tools/subs-recase.js --apply [--show KEY]
//
// Names keep their capitals: a word counts as a name when the library's normally-written English subtitles (the same
// show's first, then all) write it with a capital in mid-sentence nearly every time ("SpongeBob", "Bikini Bottom",
// "TV", "OK"). Sentences start with a capital; "I" stays a capital; [sound descriptions] go lower case.
// Tracks inside a video are left as they are: the fixed copy is written beside Home Stream's own copy of the track
// (data/subs/<video>/<track>.cased.vtt), which the server then sends instead. Subtitle files beside a video are fixed in
// place (the original copied to data/subs-library-backup first). Each change is listed in data/subs-recased.txt.
// The same run also gives Chinese lines we translated full-width punctuation where half-width marks sit between
// Chinese characters ("好的,走吧" -> "好的，走吧").
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const z = require('./subs-zh');
const cfg = { ...JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')), dataDir: path.join(ROOT, 'data') };
const db = JSON.parse(fs.readFileSync(path.join(cfg.dataDir, 'library.json'), 'utf8'));
const argv = process.argv.slice(2);
const SHOW = argv.includes('--show') ? argv[argv.indexOf('--show') + 1] : '';
const BACKUP = path.join(cfg.dataDir, 'subs-library-backup');

// ------------------------------------------------------------------ the English tracks of every video
function englishTracks(f, names) {
  const out = []; const sdir = path.join(cfg.dataDir, 'subs', f.id);
  const add = (s, name) => {
    if (!s.text && s.codec !== 'hdmv_pgs_subtitle') return;
    const l = String(s.language || '').toLowerCase();
    if (!/^(en|eng|enm)$/.test(l) && !((!l || l === 'und') && /english/i.test(String(s.title || '')))) return;
    if (s.forced || /forced|signs?\b|songs?\b/i.test(String(s.title || ''))) return; // on-screen text, written as shown
    const file = path.join(sdir, `${name}.vtt`);
    if (fs.existsSync(file)) out.push({ file, inside: true, name: `track ${name}` });
  };
  for (const s of (f.probe && f.probe.subtitles) || []) add(s, `${s.index}`);
  for (const s of (f.sidecar && f.sidecar.subtitles) || []) add(s, `m${s.index}`);
  const dir = path.dirname(f.path); const base = path.basename(f.path, path.extname(f.path)).toLowerCase();
  for (const n of names) {
    const low = n.toLowerCase();
    if (!/\.(srt|vtt)$/.test(low) || !low.startsWith(base)) continue;
    if (low.slice(base.length, -4).split('.').some((t) => /^(en|eng)$/.test(t))) out.push({ file: path.join(dir, n), inside: false, name: n.slice(base.length) });
  }
  return out;
}
const read = (file) => z.decode(fs.readFileSync(file)).text.replace(/\r/g, '');
const unbracket = (s) => s.replace(/\[[^\]]*\]|\([^)]*\)|<[^>]+>|\{[^}]*\}/g, ' ');
function capsShare(text) {
  const body = text.split('\n').filter((l) => !l.includes('-->') && !/^\d+$/.test(l.trim()) && !/^(WEBVTT|NOTE|STYLE)/.test(l)).map(unbracket).join(' ');
  const letters = body.match(/[A-Za-z]/g) || []; const up = body.match(/[A-Z]/g) || [];
  return { share: letters.length ? up.length / letters.length : 0, letters: letters.length };
}

// ------------------------------------------------------------------ names, learned from normally-written subtitles
const WORD = /[A-Za-z][A-Za-z'’]*[A-Za-z]|[A-Za-z]/g;
function learn(texts, dict) {
  for (const text of texts) {
    for (const block of text.split(/\n\n+/)) {
      const lines = block.split('\n').filter((l) => !l.includes('-->') && !/^\d+$/.test(l.trim()));
      const t = unbracket(lines.join(' ')).replace(/\s+/g, ' ');
      // A word is "mid-sentence" when the text before it on the line doesn't end a sentence.
      let m; WORD.lastIndex = 0; let prevEnd = true; let last = 0; let prev = null;
      const count = (key, w, form = w) => {
        const e = dict.get(key) || { cap: 0, low: 0, forms: {} };
        if (/^[A-Z]/.test(w)) { const f = form.replace(/’/g, "'"); e.forms[f] = (e.forms[f] || 0) + 1; e.cap++; } else e.low++;
        dict.set(key, e);
      };
      while ((m = WORD.exec(t))) {
        const gap = t.slice(last, m.index); last = m.index + m[0].length;
        const w = m[0]; const k = w.toLowerCase().replace(/’/g, "'");
        // Two-word names whose second word is an everyday one ("Mermaid Man", "Barnacle Boy"): counted as a pair.
        // (Only when the first word is mid-sentence too, so "So Patrick" at a sentence start doesn't count.)
        const pair = prev && prev.mid && /^\s+$/.test(gap) && /^[A-Z]/.test(prev.w) ? [`${prev.k} ${k}`, `${prev.w} ${w}`] : null;
        const mid = !(/[.!?…:]\s*$|^\s*-\s*$|♪/.test(gap) || (prevEnd && /^\s*$/.test(gap)));
        prev = { w, k, mid }; prevEnd = false;
        if (!mid) continue;
        if (pair) count(pair[0], w, pair[1]);
        if (w.length < 2 && w !== 'I') continue;
        count(k, w);
      }
    }
  }
}
function nameForm(k, show, all) {
  for (const d of [show, all]) {
    const e = d && d.get(k);
    if (e && e.cap + e.low >= 3) {
      if (e.cap >= 2 && e.cap / (e.cap + e.low) >= 0.85) return Object.entries(e.forms).sort((a, b) => b[1] - a[1])[0][0];
      return null; // seen enough in that set and it's a normal word
    }
  }
  return null;
}

// ------------------------------------------------------------------ recasing
function recaseLine(line, startsSentence, show, all) {
  let out = ''; let i = 0; let sentence = startsSentence; let inBracket = 0; let prevK = null; let prevAt = 0; let prevOut = 0;
  const re = /\[|\]|[A-Za-z][A-Za-z'’]*[A-Za-z]|[A-Za-z]|[.!?…]+|:|♪|^-\s|\s-\s/g;
  let m;
  while ((m = re.exec(line))) {
    out += line.slice(i, m.index); i = m.index + m[0].length;
    const tok = m[0];
    if (tok === '[') { inBracket++; out += tok; continue; }
    if (tok === ']') { inBracket = Math.max(0, inBracket - 1); out += tok; continue; }
    // A sentence starts after . ! ? (not after "..."), after a speaker's "NAME:", a music note or a dialogue dash.
    if (/^[.!?…]+$/.test(tok) || tok === ':' || tok === '♪' || /-\s$/.test(tok)) { out += tok; sentence = !/^(\.\.+|…)$/.test(tok); continue; }
    const k = tok.toLowerCase().replace(/’/g, "'");
    if (inBracket) { out += nameForm(k, show, all) || tok.toLowerCase(); continue; }
    let w = tok.toLowerCase();
    const pair = prevK && /^\s+$/.test(line.slice(prevAt, m.index)) && nameForm(`${prevK} ${k}`, show, all);
    // "Patrick's", also written "PATRICK'’S" in these captions
    const base = k.replace(/'+s$/, ''); const owner = base !== k && nameForm(base, show, all);
    const name = pair ? pair.split(' ')[1] : nameForm(k, show, all) || (owner && owner + tok.slice(base.length).toLowerCase());
    if (pair) out = out.slice(0, prevOut) + pair.split(' ')[0] + out.slice(prevOut + prevK.length); // "barnacle Boy" -> "Barnacle Boy"
    prevAt = i; prevK = k; prevOut = out.length;
    if (name) w = name;
    else if (/^i('|’|$)/.test(k) && (k === 'i' || /^i('|’)(m|ll|ve|d)$/.test(k))) w = 'I' + tok.slice(1).toLowerCase();
    if (sentence) w = w[0].toUpperCase() + w.slice(1);
    sentence = false;
    out += w;
  }
  out += line.slice(i);
  return { text: out, endsSentence: (/[.!?♪\]]["'”’)]*\s*$/.test(out) && !/(\.\.+|…)["'”’)]*\s*$/.test(out)) || !/[a-z]/i.test(out) };
}
function recaseCues(cues, show, all) {
  let open = true; let lastEnd = -1e9; let changed = 0;
  for (const c of cues) {
    if (c.start - lastEnd > 4000) open = true; // a long pause starts a new sentence
    const lines = c.text.split('\n');
    const out = [];
    for (const l of lines) {
      // Judge the line without a mixed-case speaker label ("SpongeBob: NO, PATRICK!"); a line that is all
      // [description] is judged on that.
      let cs = capsShare(l.replace(/^[A-Za-z .'-]{1,30}:\s+/, ''));
      if (cs.letters < 2) cs = capsShare(l.replace(/[[\]()]/g, ' '));
      if (cs.letters < 2 || cs.share < 0.8) { out.push(l); if (cs.letters >= 2) open = /[.!?♪\]]["'”’)]*\s*$/.test(l) && !/(\.\.+|…)\s*$/.test(l); continue; }
      const startNew = open || /^\s*-/.test(l);
      const r = recaseLine(l, startNew, show, all);
      out.push(r.text); open = r.endsSentence;
    }
    const t = out.join('\n');
    if (t !== c.text) changed++;
    c.text = t; lastEnd = c.end;
  }
  return changed;
}

// Punctuation stored at the wrong end of each line, as right-to-left subtitle editors leave it:
// "?Are you ready, kids-" -> "-Are you ready, kids?"
const FLIPPED = /^[‎‏‪-‮]*[.?!,…]+[A-Za-z"'(\[]/;
const flipShare = (text) => { const l = text.split('\n').filter((x) => /[A-Za-z]/.test(x) && !x.includes('-->')); return l.length ? l.filter((x) => FLIPPED.test(x)).length / l.length : 0; };
function unflip(cues) {
  let n = 0;
  for (const c of cues) {
    const t = c.text.split('\n').map((l) => {
      // The moved run comes out reversed with brackets mirrored: ":(SQUIDWARD (VOICEOVER" was "SQUIDWARD (VOICEOVER):".
      let m = l.replace(/[‎‏‪-‮]/g, '').match(/^([.?!,…:()]*)(.*?)(-?)\s*$/);
      if (m && m[1] && !/[.?!,…:]/.test(m[1])) m = [m[0], '', m[1] + m[2], m[3]]; // a line that just starts with "(" is fine
      if (!m || (!m[1] && !m[3])) return l;
      const tail = [...m[1]].reverse().map((ch) => (ch === '(' ? ')' : ch === ')' ? '(' : ch)).join('');
      return `${m[3] ? '- ' : ''}${m[2].trim()}${tail}`;
    }).join('\n');
    if (t !== c.text) { c.text = t; n++; }
  }
  return n;
}

// Move each cue by the offset measured around its start (straight line between the measured points).
function retime(cues, curve) {
  const at = (t) => {
    if (t <= curve[0][0]) return curve[0][1];
    for (let i = 1; i < curve.length; i++) if (t <= curve[i][0]) { const [a, da] = curve[i - 1]; const [b, db] = curve[i]; return da + ((db - da) * (t - a)) / Math.max(1, b - a); }
    return curve[curve.length - 1][1];
  };
  for (const c of cues) { const d = Math.round(at(c.start)); c.start = Math.max(0, c.start + d); c.end = Math.max(c.start + 200, c.end + d); }
}
function backup(file) { const dest = path.join(BACKUP, file.replace(/^([a-z]):/i, '$1')); if (fs.existsSync(dest)) return; fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.copyFileSync(file, dest); }
const toVtt = (cues) => `WEBVTT\n\n${cues.map((c) => `${z.toSrt([c]).split('\r\n')[1].replace(/,/g, '.')}\n${c.text}`).join('\n\n')}\n`;

function main() {
  const apply = argv.includes('--apply');
  const files = Object.values(db.files).filter((f) => f.probe && f.itemKey && fs.existsSync(f.path)).sort((a, b) => a.itemKey.localeCompare(b.itemKey) || a.path.localeCompare(b.path));
  const dirs = new Map();
  const byShow = new Map(); const tracks = [];
  for (const f of files) {
    const dir = path.dirname(f.path); if (!dirs.has(dir)) { try { dirs.set(dir, fs.readdirSync(dir)); } catch { dirs.set(dir, []); } }
    for (const t of englishTracks(f, dirs.get(dir))) {
      let text; try { text = read(t.file); } catch { continue; }
      const cs = capsShare(text);
      if (cs.letters < 200) continue;
      t.f = f; t.text = text; t.caps = cs.share >= 0.7; t.flipped = flipShare(text) >= 0.05;
      tracks.push(t);
      const s = byShow.get(f.itemKey) || { tracks: 0, caps: 0, flipped: 0, videos: new Set(), capsVideos: new Set(), flipVideos: new Set(), dict: new Map() };
      s.tracks++; s.videos.add(f.id); if (t.caps) { s.caps++; s.capsVideos.add(f.id); } if (t.flipped) { s.flipped++; s.flipVideos.add(f.id); }
      byShow.set(f.itemKey, s);
    }
  }
  // Learn names from the normally-written tracks
  const all = new Map();
  for (const t of tracks) if (!t.caps) { learn([t.text], all); learn([t.text], byShow.get(t.f.itemKey).dict); }
  const title = (k) => (db.items[k] && db.items[k].title) || k;
  const rows = [...byShow.entries()].filter(([, s]) => s.caps || s.flipped).map(([k, s]) => `  ${title(k)} (${s.videos.size} videos, ${s.tracks} English tracks): in capitals ${s.caps} tracks in ${s.capsVideos.size} videos; punctuation at the wrong end ${s.flipped} tracks in ${s.flipVideos.size} videos`);
  console.log(`English tracks checked: ${tracks.length}; in capitals: ${tracks.filter((t) => t.caps).length}; punctuation at the wrong end: ${tracks.filter((t) => t.flipped).length}\n${rows.join('\n')}`);
  if (!apply) return;
  const log = []; let done = 0; const samples = []; let moved = 0;
  // Early tracks measured by tools/subs-offsets.js: [[ms into the track, ms to add], ...]
  let OFFSETS = {}; try { OFFSETS = JSON.parse(fs.readFileSync(path.join(cfg.dataDir, 'subs-offsets.json'), 'utf8')); } catch { /* none */ }
  for (const t of tracks) t.curve = t.inside && OFFSETS[`${t.f.id}/${path.basename(t.file, '.vtt')}`];
  for (const t of tracks.filter((x) => (x.caps || x.flipped || x.curve) && (!SHOW || x.f.itemKey === SHOW))) {
    const cues = z.parseSrtVtt(t.text);
    const before = cues.map((c) => c.text);
    let n = (t.flipped ? unflip(cues) : 0) + (t.caps ? recaseCues(cues, byShow.get(t.f.itemKey).dict, all) : 0);
    if (t.curve) {
      const starts = new Set(cues.map((c) => c.start));
      retime(cues, t.curve); n += cues.length; moved++;
      // Chinese beside the video that we translated from this early track has its timing: moved the same way, once.
      const zh = t.f.path.slice(0, -path.extname(t.f.path).length) + '.zh.srt';
      if (fs.existsSync(zh)) {
        const zc = z.parseSrtVtt(read(zh));
        if (zc.length && zc.filter((c) => starts.has(c.start)).length >= 0.8 * zc.length) {
          backup(zh); retime(zc, t.curve); fs.writeFileSync(`${zh}.part`, z.toSrt(zc), 'utf8'); fs.renameSync(`${zh}.part`, zh);
          log.push(`${new Date().toISOString()}\t${t.f.path}\tChinese made from ${t.name}\t${zh}\tmoved in time with it`);
        }
      }
    }
    if (!n) continue;
    if (samples.length < 6) for (let i = 10; i < cues.length && samples.length < 6; i += 97) if (before[i] !== cues[i].text) samples.push(`${before[i].replace(/\n/g, ' / ')}  ->  ${cues[i].text.replace(/\n/g, ' / ')}`);
    let out;
    if (t.inside) { out = t.file.replace(/\.vtt$/, '.cased.vtt'); fs.writeFileSync(`${out}.part`, toVtt(cues), 'utf8'); fs.renameSync(`${out}.part`, out); } else { backup(t.file); out = t.file; fs.writeFileSync(`${out}.part`, /\.vtt$/i.test(out) ? toVtt(cues) : z.toSrt(cues), 'utf8'); fs.renameSync(`${out}.part`, out); }
    log.push(`${new Date().toISOString()}\t${t.f.path}\t${t.name}\t${out}\t${n} lines`);
    done++;
  }
  fs.appendFileSync(path.join(cfg.dataDir, 'subs-recased.txt'), log.length ? `${log.join('\n')}\n` : '');
  console.log(`\nRecased ${done} English tracks (${moved} of them also moved in time).\nSamples:\n${samples.join('\n')}`);
}
main();
