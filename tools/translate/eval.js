#!/usr/bin/env node
'use strict';
// How good are the Chinese subtitles translated from English (tools/translate/run.js)? Uses the model server already
// running on port 8431 (tools/translate/llm.js).
//
//   node tools/translate/eval.js --human 15        translate the English of 15 videos that also have human Chinese,
//                                                  and rate the translation line by line with the human one alongside
//   node tools/translate/eval.js --back 300        translate 300 random translated lines back to English and rate how
//                                                  close the meaning is to the English they came from
//   node tools/translate/eval.js --names [--fix]   per show: are character names written the same way every time?
//                                                  --fix: adds each show's usual names to data/translate-glossary.json and
//                                                  translates again the lines that wrote a name another way
// Results: data/translate-eval/*.txt
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const z = require(path.join(ROOT, 'tools', 'subs-zh.js'));
const { chat } = require('./llm');
const tr = require('./run.js');
const cfg = { ...JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')), dataDir: path.join(ROOT, 'data') };
const db = JSON.parse(fs.readFileSync(path.join(cfg.dataDir, 'library.json'), 'utf8'));
const OUT = path.join(cfg.dataDir, 'translate-eval');
fs.mkdirSync(OUT, { recursive: true });
const argv = process.argv.slice(2);
const opt = (k, d) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : d);
const VARIANT = opt('--variant', ''); // --human 15 --variant v2: the improved prompt (tools/translate/run.js), kept apart
// --no-rate: translate only (to translate with one model and rate with another: --variant 14b with the 14B model
// served, then the same again with the 7B served, so every version is rated by the same judge)
const NO_RATE = argv.includes('--no-rate');
let seed = 20261208; const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const clean = (s) => String(s).replace(/<[^>]+>|\{[^}]*\}/g, '').replace(/\s*\n\s*/g, ' ').trim();
const cuesOf = (file) => z.parseAny(z.decode(fs.readFileSync(file)).text).cues.filter((c) => c.text.trim());
const translatedList = () => { try { return [...new Set(fs.readFileSync(path.join(cfg.dataDir, 'subs-translated.txt'), 'utf8').trim().split('\n').map((l) => l.split('\t')[1]).filter((p) => p && fs.existsSync(p)))]; } catch { return []; } };
const byBase = new Map(Object.values(db.files).map((f) => [path.join(path.dirname(f.path), path.basename(f.path, path.extname(f.path))).toLowerCase(), f]));
const titleOf = (f) => ((db.items[f.itemKey] && db.items[f.itemKey].title) || (f.parsed && f.parsed.title) || path.basename(f.path));
const pctOf = (n, d) => `${(n / Math.max(1, d) * 100).toFixed(1)}%`;

/** Rate items { en, zh, ref? } with the model: 'A' same meaning, 'B' minor problem, 'C' wrong. */
// A small model rates poorly with bare letters; a few words of reasoning before each verdict make it reliable.
function verdicts(ans, n) {
  const got = new Map();
  const blocks = ans.split(/^\s*(?=\d+[.、:)])/m);
  for (const b of blocks) {
    const m = b.match(/^\s*(\d+)[.、:)]/); if (!m) continue;
    const v = b.match(/\b(OK|MINOR|WRONG)\b/);
    if (v && +m[1] >= 1 && +m[1] <= n && !got.has(+m[1])) got.set(+m[1], { OK: 'A', MINOR: 'B', WRONG: 'C' }[v[1]]);
  }
  return got;
}
async function judge(part, body, intro) {
  const user = `${intro}
Verdicts: OK = says the same thing; MINOR = understandable but awkward, or a small detail lost; WRONG = means something different, nonsense, or something important missing.
For each item write the number, a few words of reasoning, then the verdict, like:
1. asks where the person is going, same -> OK
2. ... -> WRONG

${body}`;
  let got = new Map();
  for (let t = 0; t < 2 && got.size < part.length; t++) {
    got = verdicts(await chat([{ role: 'system', content: 'You are a strict, experienced English-Chinese subtitle reviewer.' }, { role: 'user', content: user }], 90 * part.length + 50, 0), part.length);
  }
  return got;
}
async function rate(items, withRef) {
  const out = [];
  for (let i = 0; i < items.length; i += 6) {
    const part = items.slice(i, i + 6);
    const body = part.map((x, k) => `${k + 1}. ENGLISH: ${x.en}\n   ${withRef ? `HUMAN SUBTITLE: ${x.ref}\n   ` : ''}CANDIDATE: ${x.zh}`).join('\n');
    const got = await judge(part, body, `Check each CANDIDATE Chinese subtitle against the ENGLISH line${withRef ? ' (a HUMAN SUBTITLE for the same moment is shown for comparison; wording and line splits may differ)' : ''}.`);
    part.forEach((x, k) => out.push({ ...x, grade: got.get(k + 1) || '?' }));
    process.stderr.write(`${out.length}/${items.length}\r`);
  }
  return out;
}
const tally = (rs) => { const t = { A: 0, B: 0, C: 0, '?': 0 }; for (const r of rs) t[r.grade]++; const n = rs.length - t['?']; return { ...t, n, line: `same meaning ${pctOf(t.A, n)}, minor problem ${pctOf(t.B, n)}, wrong ${pctOf(t.C, n)} (${n} lines rated)` }; };

// Character bigram F1 between two Chinese strings (a rough closeness to the human line)
function bigramF1(a, b) {
  const g = (s) => { const c = (s.match(/[㐀-鿿]/g) || []); const m = new Map(); for (let i = 0; i + 1 < c.length; i++) { const k = c[i] + c[i + 1]; m.set(k, (m.get(k) || 0) + 1); } return m; };
  const A = g(a); const B = g(b); let hit = 0; let na = 0; let nb = 0;
  for (const v of A.values()) na += v; for (const v of B.values()) nb += v;
  for (const [k, v] of A) hit += Math.min(v, B.get(k) || 0);
  return na && nb ? (2 * hit) / (na + nb) : 0;
}

// ------------------------------------------------------------------ 1. against human Chinese
function humanZh(f) {
  const base = path.join(path.dirname(f.path), path.basename(f.path, path.extname(f.path)));
  const translated = new Set(translatedList().map((p) => p.toLowerCase()));
  const own = `${base}.zh.srt`;
  if (fs.existsSync(own) && !translated.has(own.toLowerCase())) return { file: own, source: 'Chinese subtitle file from the subtitle search' };
  const dir = path.join(cfg.dataDir, 'subs', f.id);
  const tracks = [...((f.probe && f.probe.subtitles) || []).map((s) => ({ s, name: `${s.index}` })), ...((f.sidecar && f.sidecar.subtitles) || []).map((s) => ({ s, name: `m${s.index}` }))];
  for (const { s, name } of tracks) {
    if (!/^(chi|zho|zh|chs)/i.test(String(s.language || '')) || s.forced || s.codec === 'hdmv_pgs_subtitle') continue;
    const file = path.join(dir, `${name}.vtt`);
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    if (z.scriptOf(text) === 'zh-Hant') continue;
    return { file, source: `the video's own Chinese track ${s.index}` };
  }
  return null;
}

async function human() {
  const want = Number(opt('--human', 15));
  const files = Object.values(db.files).filter((f) => f.probe && f.probe.duration > 600 && f.itemKey && fs.existsSync(f.path)).sort((a, b) => a.path.localeCompare(b.path));
  const perShow = new Map();
  for (const f of files) { const h = humanZh(f); if (!h) continue; const en = tr.englishOf(f, cfg); if (!en) continue; if (!perShow.has(f.itemKey)) perShow.set(f.itemKey, []); perShow.get(f.itemKey).push({ f, h, en }); }
  // Spread over shows: one video from each, in random order, then a second from each.
  const keys = [...perShow.keys()].sort(() => rnd() - 0.5);
  const pick = [];
  for (let round = 0; pick.length < want && round < 3; round++) for (const k of keys) { const l = perShow.get(k); if (l[round * 7 % l.length] && pick.length < want && !pick.includes(l[round * 7 % l.length])) pick.push(l[round * 7 % l.length]); }
  // --same-as 14bn: the videos that variant was made from (the pick above changes when a show or film is added).
  const like = opt('--same-as', '');
  if (like) { const all = [...perShow.values()].flat(); const had = all.filter(({ f }) => fs.existsSync(path.join(OUT, `${path.basename(f.path, path.extname(f.path))}.zh.${like}.srt`))); pick.length = 0; pick.push(...had); }
  console.log(`${perShow.size} shows/films have both human Chinese and English; testing ${pick.length} videos`);
  const rows = []; const all = []; const f1s = []; const secs = [];
  for (const { f, h, en } of pick) {
    const name = path.basename(f.path, path.extname(f.path));
    const outFile = path.join(OUT, `${name}.zh.${VARIANT || 'translated'}.srt`);
    tr.setNames(tr.GLOSSARY[f.itemKey]); tr.setVariant(VARIANT);
    const t0 = Date.now();
    let mt;
    if (fs.existsSync(outFile)) mt = cuesOf(outFile); else { mt = await tr.translateCues(titleOf(f), en.cues); fs.writeFileSync(outFile, z.toSrt(mt), 'utf8'); secs.push(Math.round((Date.now() - t0) / 1000) / (f.probe.duration / 1380)); }
    if (NO_RATE) { console.log(`${name}: translated`); continue; }
    const hz = cuesOf(h.file);
    // Pair each translated line with the human lines shown at the same time.
    const pairs = [];
    const enAt = new Map(en.cues.map((c) => [c.start, clean(c.text)]));
    for (const c of mt) {
      const over = hz.filter((x) => Math.min(x.end, c.end) - Math.max(x.start, c.start) >= 0.5 * Math.min(x.end - x.start, c.end - c.start));
      const ref = over.map((x) => clean(x.text).split(' ').filter((w) => z.CJK.test(w)).join(' ')).join(' ').trim();
      if (!ref || !enAt.get(c.start) || enAt.get(c.start).split(' ').length < 3) continue;
      pairs.push({ en: enAt.get(c.start), zh: clean(c.text), ref, video: name, start: c.start });
    }
    const f1 = pairs.map((p) => bigramF1(p.zh, p.ref)); f1s.push(...f1);
    // The same 40 moments for every version (chosen by a hash of the time), so versions can be compared line for line.
    const hashOf = (p) => { let x = 2166136261; for (const ch of `${name}|${p.start}`) x = Math.imul(x ^ ch.charCodeAt(0), 16777619) >>> 0; return x; };
    const sample = [...pairs].sort((a, b) => hashOf(a) - hashOf(b)).slice(0, 40);
    const rated = await rate(sample, true);
    all.push(...rated);
    const t = tally(rated);
    rows.push(`${titleOf(f)} - ${name}\n    human: ${h.source}; ${pairs.length} lines paired; ${t.line}; closeness to the human words ${(f1.reduce((a, b) => a + b, 0) / Math.max(1, f1.length) * 100).toFixed(0)}%`);
    console.log(rows[rows.length - 1]);
  }
  const t = tally(all);
  const speed = secs.length ? `\nTranslation time: ${Math.round(secs.reduce((a, b) => a + b, 0) / secs.length)} s per 23-minute episode (${secs.length} videos translated in this run)` : '';
  console.log(speed.trim());
  const report = `Translation against human Chinese (${VARIANT || 'current version'}) ${new Date().toISOString()}\n\n${rows.join('\n')}\n\nALL: ${t.line}${speed}\nCharacter-pair overlap with the human line (different wording is normal): ${(f1s.reduce((a, b) => a + b, 0) / Math.max(1, f1s.length) * 100).toFixed(0)}% on ${f1s.length} lines\n\nRated lines:\n${all.map((r) => `[${r.grade}] ${r.en}\n     human: ${r.ref}\n     ours:  ${r.zh}`).join('\n')}\n`;
  fs.writeFileSync(path.join(OUT, `human${VARIANT ? `-${VARIANT}` : ''}.txt`), report);
  console.log(`ALL: ${t.line}`);
}

// ------------------------------------------------------------------ 2. back-translation
async function back() {
  const want = Number(opt('--back', 300));
  const list = translatedList().sort(() => rnd() - 0.5);
  const items = [];
  for (const out of list) {
    if (items.length >= want) break;
    const f = byBase.get(out.slice(0, -'.zh.srt'.length).toLowerCase()); if (!f) continue;
    const en = tr.englishOf(f, cfg); if (!en) continue;
    const enAt = new Map(en.cues.map((c) => [c.start, clean(c.text)]));
    const zh = cuesOf(out).filter((c) => enAt.has(c.start) && enAt.get(c.start).split(' ').length >= 4);
    for (let k = 0; k < 3 && zh.length; k++) { const c = zh.splice(Math.floor(rnd() * zh.length), 1)[0]; items.push({ en: enAt.get(c.start), zh: clean(c.text), show: titleOf(f), file: path.basename(out) }); }
  }
  items.length = Math.min(items.length, want);
  // Back to English, a few lines at a time, without the original in view
  for (let i = 0; i < items.length; i += 10) {
    const part = items.slice(i, i + 10);
    let got = new Map();
    for (let t = 0; t < 2 && got.size < part.length; t++) {
      const ans = await chat([{ role: 'system', content: 'You translate Chinese subtitles into English literally and faithfully.' }, { role: 'user', content: `Translate each line into English. One line per item, "N. translation", nothing else.\n\n${part.map((x, k) => `${k + 1}. ${x.zh}`).join('\n')}` }], 60 * part.length + 50, 0);
      got = new Map([...ans.matchAll(/^\s*(\d+)[.、:)]\s*(.+)$/gm)].map((m) => [+m[1], m[2].trim()]));
    }
    part.forEach((x, k) => { x.back = got.get(k + 1) || ''; });
    process.stderr.write(`back ${i + part.length}/${items.length}\r`);
  }
  // Rate: does the back-translation say what the English said?
  const rated = [];
  for (let i = 0; i < items.length; i += 6) {
    const part = items.slice(i, i + 6);
    const body = part.map((x, k) => `${k + 1}. ORIGINAL: ${x.en}\n   BACK: ${x.back}`).join('\n');
    const got = await judge(part, body, 'BACK is an English translation of a Chinese subtitle that was translated from ORIGINAL. Check whether BACK still says what ORIGINAL says (wording may differ).');
    part.forEach((x, k) => rated.push({ ...x, grade: got.get(k + 1) || '?' }));
    process.stderr.write(`rate ${rated.length}/${items.length}\r`);
  }
  const t = tally(rated);
  const shows = {};
  for (const r of rated) { const s = shows[r.show] || (shows[r.show] = []); s.push(r); }
  const report = `Back-translation check ${new Date().toISOString()}\n\nALL: ${t.line}\n\n${Object.entries(shows).map(([k, v]) => `${k}: ${tally(v).line}`).join('\n')}\n\n${rated.map((r) => `[${r.grade}] ${r.file}\n     english: ${r.en}\n     chinese: ${r.zh}\n     back:    ${r.back}`).join('\n')}\n`;
  fs.writeFileSync(path.join(OUT, 'back.txt'), report);
  console.log(`ALL: ${t.line}`);
}

// ------------------------------------------------------------------ 3. names
const STOP = new Set(['I', 'OK', 'Okay', 'Oh', 'Mr', 'Mrs', 'Ms', 'Dr', 'God', 'Christmas', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday', 'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December', 'English', 'American', 'TV', 'Hey', 'Yes', 'No', 'Well', 'Sir', 'Ma', 'Am', 'Lord', 'Your', 'Highness', 'Majesty', 'Miss', 'Uncle', 'Aunt', 'Mom', 'Dad', 'Grandma', 'Grandpa']);
function namesOfShow(pairs) {
  const lowerSeen = new Set(); const count = new Map();
  for (const p of pairs) {
    for (const w of p.en.match(/[A-Za-z][a-z]+/g) || []) if (/^[a-z]/.test(w)) lowerSeen.add(w);
    const caps = new Set((p.en.match(/\b[A-Z][a-z]{2,}\b/g) || []));
    for (const w of caps) count.set(w, (count.get(w) || 0) + 1);
  }
  return [...count.entries()].filter(([w, n]) => n >= 8 && !STOP.has(w) && !lowerSeen.has(w.toLowerCase())).map(([w]) => w);
}
function renderings(name, pairs) {
  const L = pairs.filter((p) => new RegExp(`\\b${name}\\b`).test(p.en));
  const df = (lines) => { const m = new Map(); for (const p of lines) { const seen = new Set(); const c = p.zh.match(/[㐀-鿿]+/g) || []; for (const run of c) for (let len = 2; len <= 4; len++) for (let i = 0; i + len <= run.length; i++) seen.add(run.slice(i, i + len)); for (const s of seen) m.set(s, (m.get(s) || 0) + 1); } return m; };
  const base = df(pairs); const inL = df(L);
  const best = (lines, m, exclude) => {
    let b = null;
    for (const [s, n] of m) {
      if (exclude && [...exclude].some((e) => e.includes(s) || s.includes(e) || [...s].filter((ch) => e.includes(ch)).length >= 2)) continue;
      const lift = n / lines.length - (base.get(s) || 0) / pairs.length;
      const score = lift + s.length * 0.002;
      if (n >= 3 && lift >= 0.1 && (!b || score > b.score)) b = { s, n, lift, score };
    }
    return b;
  };
  const first = best(L, inL);
  if (!first) return { name, lines: L.length };
  const rest = L.filter((p) => !p.zh.includes(first.s));
  const second = best(rest, df(rest), new Set([first.s]));
  const latin = L.filter((p) => new RegExp(`\\b${name}\\b`).test(p.zh)).length;
  return { name, lines: L.length, main: first.s, mainShare: first.n / L.length, other: second && second.n / L.length >= 0.1 ? second.s : null, otherShare: second ? second.n / L.length : 0, latin, L };
}
async function names() {
  const fix = argv.includes('--fix');
  const byShow = new Map();
  for (const out of translatedList()) {
    const f = byBase.get(out.slice(0, -'.zh.srt'.length).toLowerCase()); if (!f) continue;
    if (!byShow.has(f.itemKey)) byShow.set(f.itemKey, []);
    byShow.get(f.itemKey).push({ f, out });
  }
  const glossPath = path.join(cfg.dataDir, 'translate-glossary.json');
  const gloss = JSON.parse(fs.readFileSync(glossPath, 'utf8'));
  const rows = []; let namesTotal = 0; let incons = 0; let linesAffected = 0; let fixedLines = 0;
  for (const [key, list] of byShow) {
    const pairs = [];
    for (const { f, out } of list) {
      const en = tr.englishOf(f, cfg); if (!en) continue;
      const enAt = new Map(en.cues.map((c) => [c.start, clean(c.text)]));
      for (const c of cuesOf(out)) if (enAt.has(c.start)) pairs.push({ en: enAt.get(c.start), zh: clean(c.text), out, start: c.start });
    }
    const ns = namesOfShow(pairs).map((n) => renderings(n, pairs)).filter((r) => r.main);
    if (!ns.length) continue;
    const title = (db.items[key] && db.items[key].title) || key;
    const bad = ns.filter((r) => r.other || r.latin >= 3);
    namesTotal += ns.length; incons += bad.length;
    rows.push(`${title} (${list.length} videos): ${ns.length} names, ${bad.length} written more than one way${bad.length ? `: ${bad.map((r) => `${r.name} = ${r.main} ${(r.mainShare * 100).toFixed(0)}%${r.other ? ` / ${r.other} ${(r.otherShare * 100).toFixed(0)}%` : ''}${r.latin ? ` / in Latin ${r.latin}` : ''}`).join('; ')}` : ''}`);
    if (!fix || !bad.length) continue;
    // Each show's usual names into the glossary (names already there stay), then translate again the lines with another one.
    const g = gloss[key] || (gloss[key] = {});
    for (const r of ns) if (!g[r.name]) g[r.name] = r.main;
    tr.setNames(g);
    const redo = new Map();
    for (const r of bad) for (const p of r.L) if ((r.other && p.zh.includes(r.other)) || new RegExp(`\\b${r.name}\\b`).test(p.zh)) { if (!redo.has(p.out)) redo.set(p.out, []); redo.get(p.out).push(p); }
    for (const [out, ps] of redo) {
      const cues = cuesOf(out); const at = new Map(cues.map((c, i) => [c.start, i]));
      for (let k = 0; k < ps.length; k += 6) {
        const part = ps.slice(k, k + 6);
        const res = await tr.translateBatch(title, part.map((p) => p.en), []);
        if (!res) continue;
        part.forEach((p, j) => { const i = at.get(p.start); if (i != null && res[j] && !tr.leftover(res[j])) { cues[i].text = res[j]; fixedLines++; } });
      }
      linesAffected += ps.length;
      fs.writeFileSync(`${out}.part`, z.toSrt(cues), 'utf8'); fs.renameSync(`${out}.part`, out);
    }
  }
  if (fix) fs.writeFileSync(glossPath, JSON.stringify(gloss, null, 2));
  const sum = `Names: ${namesTotal} recurring names in ${byShow.size} translated shows; ${incons} written more than one way${fix ? `; ${fixedLines} of ${linesAffected} lines translated again with the show's usual name` : ''}`;
  fs.writeFileSync(path.join(OUT, fix ? 'names-fixed.txt' : 'names.txt'), `${sum}\n\n${rows.join('\n')}\n`);
  console.log(`${rows.join('\n')}\n\n${sum}`);
}

(async () => {
  if (argv.includes('--human')) await human();
  else if (argv.includes('--back')) await back();
  else if (argv.includes('--names')) await names();
  else console.log('use --human N, --back N or --names [--fix]');
})().catch((e) => { console.error(e.stack || e.message); process.exitCode = 1; });
