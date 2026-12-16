#!/usr/bin/env node
'use strict';
// Strict check of subtitle files as the player receives them: every cue's times parse, start < end, starts in order,
// no cue lasting minutes, nothing past the video's end, no "-->" or blank line inside a cue's text, no byte-order mark
// or broken UTF-8 in the middle. Reports per file; exit code 1 when any fails.
//
//   node tools/subs-validate.js [--show KEY] [--generated]     (--generated: only our .en.srt/.zh.srt files)
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const db = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'library.json'), 'utf8'));
const argv = process.argv.slice(2);
const show = argv.includes('--show') ? argv[argv.indexOf('--show') + 1] : '';
const TIME = /^(\d{2,}):([0-5]\d):([0-5]\d)[.,](\d{3})$|^([0-5]\d):([0-5]\d)[.,](\d{3})$/;
const ms = (t) => { const m = t.match(TIME); if (!m) return NaN; return m[1] != null ? ((+m[1] * 60 + +m[2]) * 60 + +m[3]) * 1000 + +m[4] : (+m[5] * 60 + +m[6]) * 1000 + +m[7]; };

function check(file, durMs) {
  const buf = fs.readFileSync(file);
  const bad = [];
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { return ['not UTF-8']; }
  if (text.slice(1).includes('﻿')) bad.push('byte-order mark inside the file');
  text = text.replace(/^﻿/, '').replace(/\r/g, '');
  const blocks = text.split(/\n\n+/);
  let prev = -1; let cues = 0;
  for (const b of blocks) {
    const lines = b.split('\n');
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) continue;
    const m = lines[i].match(/^\s*(\S+)\s+-->\s+(\S+)/);
    if (!m) { bad.push(`bad timing line "${lines[i].slice(0, 60)}"`); continue; }
    const a = ms(m[1]); const e = ms(m[2]);
    cues++;
    if (!Number.isFinite(a) || !Number.isFinite(e)) { bad.push(`unparsable time "${lines[i].slice(0, 60)}"`); continue; }
    if (e <= a) bad.push(`ends before it starts at ${m[1]}`);
    if (e - a > 60e3) bad.push(`lasts ${Math.round((e - a) / 1000)} s at ${m[1]}`);
    if (a < prev - 1000) bad.push(`out of order at ${m[1]}`);
    if (durMs && a > durMs + 60e3) bad.push(`starts after the video ends at ${m[1]}`);
    if (lines.slice(i + 1).some((l) => l.includes('-->'))) bad.push(`"-->" inside the text at ${m[1]}`);
    if (!lines.slice(i + 1).some((l) => l.trim())) bad.push(`empty cue at ${m[1]}`);
    prev = Math.max(prev, a);
  }
  if (!cues) bad.push('no cues');
  // Collapse repeats of the same kind
  const kinds = new Map(); for (const x of bad) { const k = x.replace(/ at .*$/, '').replace(/\d+ s/, 'N s'); kinds.set(k, (kinds.get(k) || []).concat(x)); }
  return [...kinds.entries()].map(([k, v]) => (v.length > 1 ? `${k} (${v.length}x, first: ${v[0]})` : v[0]));
}

const files = Object.values(db.files).filter((f) => f.probe && (!show || f.itemKey === show) && fs.existsSync(f.path));
const dirs = new Map(); let n = 0; let failed = 0; const out = [];
for (const f of files) {
  const dir = path.dirname(f.path); const base = path.basename(f.path, path.extname(f.path));
  if (!dirs.has(dir)) dirs.set(dir, fs.readdirSync(dir));
  const list = dirs.get(dir).filter((x) => x.startsWith(base) && /\.(srt|vtt)$/i.test(x) && (!argv.includes('--generated') || /\.(en|zh)\.srt$/i.test(x))).map((x) => path.join(dir, x));
  if (!argv.includes('--generated')) { const sd = path.join(ROOT, 'data', 'subs', f.id); try { for (const x of fs.readdirSync(sd)) if (x.endsWith('.vtt')) list.push(path.join(sd, x)); } catch { /* none */ } }
  for (const file of list) {
    n++;
    const bad = check(file, (f.probe.duration || 0) * 1000);
    if (bad.length) { failed++; out.push(`${file}\n    ${bad.join('\n    ')}`); }
  }
}
console.log(`${out.join('\n')}\n\n${n} files checked, ${failed} with problems`);
process.exitCode = failed ? 1 : 0;
