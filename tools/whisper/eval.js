#!/usr/bin/env node
'use strict';
// How good are subtitles made by speech recognition? Measured against human subtitles of the same episodes.
//
//   node tools/whisper/eval.js --bench data/whisper-bench [--suffix .en.whisper.srt]
//        word error rate, line start error and character-name accuracy of each "<video>.en.whisper.srt" in the folder,
//        against the English the video already had (its own track, else "<video>.en.srt")
//   node tools/whisper/eval.js --flags [--show KEY]
//        lines worth a second look in the English made by speech recognition (data/whisper.log): repeated lines, words
//        speech recognition makes up over music or silence, lines over 7 s, lines where the audio has no voice
//
// Human subtitles shorten what is said, so the word error rate against them counts some correct words as errors: it is
// an upper bound.
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const z = require(path.join(ROOT, 'tools', 'subs-zh.js'));
const cfg = { ...JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')), dataDir: path.join(ROOT, 'data') };
const db = JSON.parse(fs.readFileSync(path.join(cfg.dataDir, 'library.json'), 'utf8'));
const argv = process.argv.slice(2);
const opt = (k, d) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : d);

const NAMES = ['spongebob', 'patrick', 'squidward', 'krabs', 'plankton', 'sandy', 'gary', 'bikini', 'krusty', 'krab', 'pearl', 'puff', 'larry', 'karen', 'barnacle', 'mermaid', 'neptune', 'squarepants', 'tentacles', 'krabby', 'patty', 'patties'];

function words(text) {
  return text.toLowerCase().replace(/\[[^\]]*\]|\([^)]*\)|♪[^♪]*♪?|<[^>]+>|\{[^}]*\}/g, ' ').replace(/^[a-z .']+:\s/gm, ' ')
    .replace(/[’‘]/g, "'").replace(/[^a-z0-9' ]+/g, ' ').split(/\s+/).map((w) => w.replace(/^'+|'+$/g, '')).filter(Boolean);
}
function tokens(cues) { const out = []; cues.forEach((c, i) => words(c.text).forEach((w, k) => out.push({ w, cue: i, first: k === 0 }))); return out; }

/** Word-level edit distance with alignment: { sub, del, ins, pairs: [[hypIndex, refIndex]] (equal words) }. */
function align(hyp, ref) {
  const n = hyp.length; const m = ref.length;
  const back = new Uint8Array((n + 1) * (m + 1));
  let prev = new Int32Array(m + 1); let cur = new Int32Array(m + 1);
  for (let j = 0; j <= m; j++) { prev[j] = j; back[j] = 2; }
  for (let i = 1; i <= n; i++) {
    cur[0] = i; back[i * (m + 1)] = 1;
    for (let j = 1; j <= m; j++) {
      const eq = hyp[i - 1].w === ref[j - 1].w;
      let best = prev[j - 1] + (eq ? 0 : 1); let b = eq ? 0 : 3;
      if (prev[j] + 1 < best) { best = prev[j] + 1; b = 1; } // hyp word extra (insertion)
      if (cur[j - 1] + 1 < best) { best = cur[j - 1] + 1; b = 2; } // ref word missing (deletion)
      cur[j] = best; back[i * (m + 1) + j] = b;
    }
    [prev, cur] = [cur, prev];
  }
  let i = n; let j = m; let sub = 0; let del = 0; let ins = 0; const pairs = [];
  while (i > 0 || j > 0) {
    const b = back[i * (m + 1) + j];
    if (i > 0 && j > 0 && (b === 0 || b === 3)) { if (b === 0) pairs.push([i - 1, j - 1]); else sub++; i--; j--; } else if (i > 0 && (b === 1 || j === 0)) { ins++; i--; } else { del++; j--; }
  }
  return { sub, del, ins, pairs: pairs.reverse(), dist: prev[m] };
}

function englishRef(f) {
  const dir = path.join(cfg.dataDir, 'subs', f.id);
  const tracks = [...((f.probe && f.probe.subtitles) || []).map((s) => ({ s, name: `${s.index}` })), ...((f.sidecar && f.sidecar.subtitles) || []).map((s) => ({ s, name: `m${s.index}` }))];
  for (const { s, name } of tracks) {
    if (!/^(en|eng)$/i.test(String(s.language || '')) || s.forced) continue;
    const file = path.join(dir, `${name}.vtt`);
    if (fs.existsSync(file)) return { file, source: `own track ${s.index}${s.title ? ` (${s.title})` : ''}` };
  }
  const base = path.join(path.dirname(f.path), path.basename(f.path, path.extname(f.path)));
  return fs.existsSync(`${base}.en.srt`) ? { file: `${base}.en.srt`, source: 'English subtitle file beside the video' } : null;
}
const cuesOf = (file) => z.parseAny(z.decode(fs.readFileSync(file)).text).cues.filter((c) => c.text.trim());
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : NaN; };
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN; };

function bench() {
  const dir = opt('--bench'); const suffix = opt('--suffix', '.en.whisper.srt');
  const byBase = new Map(Object.values(db.files).map((f) => [path.basename(f.path, path.extname(f.path)).toLowerCase(), f]));
  const rows = []; let T = { n: 0, sub: 0, del: 0, ins: 0, nameRef: 0, nameHit: 0 }; const allDiffs = [];
  for (const n of fs.readdirSync(dir).filter((x) => x.toLowerCase().endsWith(suffix)).sort()) {
    const f = byBase.get(n.slice(0, -suffix.length).toLowerCase());
    const ref = f && englishRef(f);
    if (!ref) { rows.push(`${n}: no reference`); continue; }
    const hc = cuesOf(path.join(dir, n)); const rc = cuesOf(ref.file);
    const h = tokens(hc); const r = tokens(rc);
    const a = align(h, r);
    const diffs = [];
    for (const [i, j] of a.pairs) if (h[i].first && r[j].first) diffs.push(hc[h[i].cue].start - rc[r[j].cue].start);
    const matched = new Set(a.pairs.map(([, j]) => j));
    const nameIdx = r.map((t, j) => (NAMES.includes(t.w) ? j : -1)).filter((j) => j >= 0);
    const nameHit = nameIdx.filter((j) => matched.has(j)).length;
    T = { n: T.n + r.length, sub: T.sub + a.sub, del: T.del + a.del, ins: T.ins + a.ins, nameRef: T.nameRef + nameIdx.length, nameHit: T.nameHit + nameHit };
    allDiffs.push(...diffs);
    const wer = (a.sub + a.del + a.ins) / Math.max(1, r.length);
    rows.push(`${n.slice(0, -suffix.length)}\n    against ${ref.source}: ${r.length} words; WER ${(wer * 100).toFixed(1)}% (sub ${a.sub}, missing ${a.del}, extra ${a.ins}); names ${nameHit}/${nameIdx.length}; line starts: median ${median(diffs.map(Math.abs))} ms, 90% within ${pct(diffs.map(Math.abs), 0.9)} ms (${diffs.length} lines), mean ${Math.round(diffs.reduce((x, y) => x + y, 0) / Math.max(1, diffs.length))} ms`);
  }
  const abs = allDiffs.map(Math.abs);
  const sum = `ALL: ${T.n} words, WER ${(((T.sub + T.del + T.ins) / T.n) * 100).toFixed(1)}% (substituted ${(T.sub / T.n * 100).toFixed(1)}%, missing ${(T.del / T.n * 100).toFixed(1)}%, extra ${(T.ins / T.n * 100).toFixed(1)}%); character names right ${T.nameHit}/${T.nameRef} (${(T.nameHit / Math.max(1, T.nameRef) * 100).toFixed(1)}%); line starts median ${median(abs)} ms, 90% within ${pct(abs, 0.9)} ms, within 0.5 s ${(abs.filter((x) => x <= 500).length / abs.length * 100).toFixed(0)}% (${abs.length} lines)`;
  const out = `${rows.join('\n')}\n\n${sum}\n`;
  fs.writeFileSync(path.join(dir, `eval${suffix.replace(/\W+/g, '-')}txt`), out);
  console.log(out);
}

// Phrases speech recognition writes over music or silence
const HALLU = /thanks? (you )?for watching|subscribe|subtitles by|captions by|transcribed by|amara\.org|www\.|\.com\b|please like|see you (in the )?next (video|time)/i;
function flags() {
  const list = fs.readFileSync(path.join(cfg.dataDir, 'whisper.log'), 'utf8').split('\n').map((l) => (l.match(/\[whisper\] (.+\.en\.srt): \d+ lines/) || [])[1]).filter(Boolean);
  const want = new Set(list.map((x) => x.toLowerCase()));
  const files = Object.values(db.files).filter((f) => f.probe && (!opt('--show') || f.itemKey === opt('--show')));
  const T = { files: 0, lines: 0, repeat: 0, hallu: 0, long: 0, silent: 0 }; const rows = []; const out = {};
  for (const f of files) {
    const base = path.basename(f.path, path.extname(f.path));
    if (!want.has(`${base}.en.srt`.toLowerCase())) continue;
    const file = path.join(path.dirname(f.path), `${base}.en.srt`);
    if (!fs.existsSync(file)) continue;
    const cues = cuesOf(file);
    let speech = null; try { speech = z.speechFromAudio(cfg.ffmpegPath, f.path); } catch { /* */ }
    const flagged = [];
    cues.forEach((c, i) => {
      const why = [];
      const w = words(c.text).join(' ');
      if (i > 0 && w && w === words(cues[i - 1].text).join(' ') && w.split(' ').length >= 2) why.push('repeat');
      if (/\b(\w+(?: \w+){0,3})(?: \1\b){3,}/i.test(w)) why.push('repeat');
      if (HALLU.test(c.text)) why.push('hallucination');
      if (c.end - c.start > 7000) why.push('long');
      if (speech) { const ov = z.overlap(z.merge([[c.start, c.end]]), speech); if (ov / (c.end - c.start) < 0.1) why.push('no voice in the audio'); }
      if (why.length) flagged.push({ i, start: c.start, text: c.text, why });
    });
    T.files++; T.lines += cues.length;
    for (const x of flagged) { if (x.why.includes('repeat')) T.repeat++; if (x.why.includes('hallucination')) T.hallu++; if (x.why.includes('long')) T.long++; if (x.why.includes('no voice in the audio')) T.silent++; }
    out[file] = flagged;
    rows.push(`${base}: ${cues.length} lines, ${flagged.length} flagged`);
  }
  fs.writeFileSync(path.join(cfg.dataDir, 'whisper-flags.json'), JSON.stringify(out, null, 1));
  const anyFlag = Object.values(out).reduce((n, a) => n + a.length, 0);
  console.log(`${rows.join('\n')}\n\nALL: ${T.files} files, ${T.lines} lines; flagged ${anyFlag} (${(anyFlag / T.lines * 100).toFixed(1)}%): repeated ${T.repeat}, made-up phrases ${T.hallu}, over 7 s ${T.long}, no voice in the audio ${T.silent}`);
}

if (require.main === module) { if (argv.includes('--bench')) bench(); else if (argv.includes('--flags')) flags(); else console.log('use --bench DIR or --flags'); }
module.exports = { words, align, tokens };
