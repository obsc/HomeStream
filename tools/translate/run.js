#!/usr/bin/env node
'use strict';
// Simplified Chinese subtitles translated from a video's English ones, on this PC (Kong, Dec 8 2026: "Translating the
// english subtitles is fine as a last resort after you try everything"). Nothing is sent to an online service: the
// model (Qwen2.5-7B-Instruct, tools/translate/models) runs in llama.cpp (tools/translate/llama) on the GPU.
//
//   node tools/translate/run.js --show KEY [--episodes 1,2,3] [--out DIR] [--limit N] [--dry]
//   node tools/translate/run.js --missing                 every video with English but no Chinese
//
// Timing is kept exactly as the English. Writes "<video>.zh.srt" (or into --out, as ".zh.translated.srt") and lists
// each translated video in data/subs-translated.txt. Waits while something plays (data/play.log, last 5 minutes).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const MODEL = require('./llm').modelArg(process.argv); // --model 14b for the bigger one
const PORT = 8431;
const z = require(path.join(ROOT, 'tools', 'subs-zh.js'));
const { SubFetch } = require(path.join(ROOT, 'lib', 'subfetch.js'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function args(argv) { const o = {}; for (let i = 2; i < argv.length; i++) if (argv[i].startsWith('--')) o[argv[i].slice(2)] = i + 1 < argv.length && !argv[i + 1].startsWith('--') ? argv[++i] : true; return o; }
function log(line) { const l = `${new Date().toISOString()} ${line}`; console.log(l); fs.appendFileSync(path.join(ROOT, 'data', 'translate.log'), `${l}\n`); }

// ------------------------------------------------------------------ the model
// Started, and unloaded while something plays or memory is short, by tools/translate/llm.js.
const llm = require('./llm');
const startServer = () => llm.idle(MODEL);
const stopServer = () => llm.stopModel();

async function chat(messages, maxTokens) {
  for (let attempt = 1; ; attempt++) {
    try { await llm.idle(MODEL); return await ask(messages, maxTokens); } catch (e) {
      // The model went away mid-run (or returned HTTP 503 while gently unloading for playback): wait and resume cleanly.
      if (attempt > 60 || !/fetch failed|ECONNREFUSED|ECONNRESET|HTTP 5\d\d|HTTP 429|stopped while starting/.test(String(e.message))) throw e;
      log(`[translate] model stopped answering (${e.message}); starting it again`);
      await sleep(5000); // idle() starts it (not stopped first: the other batch may be starting it already)
    }
  }
}
async function ask(messages, maxTokens) {
  const r = await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages, temperature: 0.2, max_tokens: maxTokens, cache_prompt: true }),
  });
  if (!r.ok) throw new Error(`model answered HTTP ${r.status}`);
  return (await r.json()).choices[0].message.content;
}

// Names a show's Chinese release uses (data/translate-glossary.json: { "<itemKey>": { "Changyu": "长玉", ... } }).
let GLOSSARY = {};
try { GLOSSARY = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'translate-glossary.json'), 'utf8')); } catch { /* none */ }
let currentNames = {};
// 'v2' (Dec 8 2026, being measured against the human Chinese before use): speaker labels ("EGGSY:", "WOMAN:") taken
// off before translating, a name list made for each video first, and a rule for sentences split over several lines.
let variant = '';

const COMMON = new Set('The A An I You He She It We They What Why How Who Where When Oh Hey Yes No Okay OK Well Now Come Look Let Get Go Just But And So If Then This That There Here Please Thank Thanks Sorry Wait Good Mr Mrs Ms Dr Sir Mom Dad God Is Are Do Don Can Not All My Your Our Their Me Him Her Us Them One Two Three Right Yeah Hmm Uh Um Ah Huh Wow Whoa Hello Hi Bye Stop Help Maybe Really Never Nothing Everything Something Everyone Someone Because Who\'s What\'s It\'s I\'m'.split(' '));
const stripLabel = (t) => t.replace(/^(\s*-?\s*)[A-Z][A-Z0-9 .'&-]{1,24}:\s+/gm, '$1');
/** Names in a video's English (capitalised mid-sentence, 3+ times), given Chinese renderings once, for every batch. */
async function namesFor(title, texts, known) {
  const count = new Map();
  for (const t of texts) for (const m of stripLabel(t).matchAll(/(?<=[a-z,;]\s+|\s[a-z]+\s)([A-Z][a-z]+(?:\s[A-Z][a-z]+)?)/g)) if (!COMMON.has(m[1])) count.set(m[1], (count.get(m[1]) || 0) + 1);
  const names = [...count.entries()].filter(([n, c]) => c >= 3 && !known[n]).sort((a, b) => b[1] - a[1]).slice(0, 25).map(([n]) => n);
  if (!names.length) return {};
  const out = await chat([{ role: 'user', content: `Title: ${title}. These are names (people, places, groups) in its English subtitles. Give the Chinese name used in the official Chinese release where you know it, otherwise a standard transliteration. Keep nicknames as names, never translate them as words. One per line, "Name = 中文", nothing else. If a word is not a name, write "Word = -".\n${names.join('\n')}` }], 20 * names.length + 50);
  const map = {};
  for (const l of out.split('\n')) { const m = l.match(/^\s*(?:\d+[.)]\s*)?([A-Za-z][A-Za-z ]+?)\s*=\s*([㐀-鿿·]+)\s*$/); if (m && names.includes(m[1])) map[m[1]] = z.toSimplified(m[2]).text; }
  return map;
}
/** The show's locked names (data/translate-glossary.json) found in some English, longest first; a short name inside a
 *  longer one ("Krabs" in "Mr. Krabs") isn't listed twice. */
function namesIn(text) {
  const out = []; let t = text;
  for (const k of Object.keys(currentNames).sort((a, b) => b.length - a.length)) {
    const re = new RegExp(`(?<![A-Za-z])${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z])`, 'g');
    if (re.test(t)) { out.push(k); t = t.replace(re, ' ~ '); }
  }
  return out;
}
let plainWords = new Set(); // words the video also writes in lower case: "Will" or "Spot" may not be the name there
/** Locked names of the English line that the Chinese line doesn't have. */
const namesMissing = (en, zh) => namesIn(en).filter((k) => !plainWords.has(k.toLowerCase()) && !zh.includes(currentNames[k]));
// The way released Chinese subtitles are written: a space where a comma or full stop would be, ！？… kept.
function spaced(t, en = '') {
  t = t.replace(/(?<=[㐀-鿿”’」》）])\s*[,;]\s*/g, ' ').replace(/(?<=[㐀-鿿”’」》）])\.(?!\.)/g, ' ').replace(/[，。；]/g, ' ')
    .replace(/\s+(?=[”’」》）！？…])/g, '').replace(/(?<=[“‘「《（])\s+/g, '').replace(/[ \t]{2,}/g, ' ').trim();
  if (/^\s*-[^\n]*\n\s*-/.test(en) && /^-/.test(t)) t = t[0] + t.slice(1).replace(/(?<=[\s！？…”.])\s*-\s*(?=[^\s-])/, '\n-').replace(/[ \t]+\n/, '\n'); // two speakers: a line each
  return t;
}
const SYSTEM = (title, names = currentNames, strict = false) => `You translate English TV/film subtitles into natural, colloquial Simplified Chinese (简体中文) as a professional subtitler would.
Title: ${title}.${Object.keys(names).length ? `\nNames, always written exactly like this: ${Object.entries(names).map(([k, v]) => `${k} = ${v}`).join(', ')}.` : ''}
Rules: translate every numbered line; keep the same numbering, one output line per input line, format "N. translation";
keep character names consistent and always write them in Chinese characters, never in Latin letters (use the names above,
the usual Chinese names where the show has them, otherwise a standard transliteration);
say it the way a Chinese speaker would say it aloud in that moment, never word for word; idioms and jokes by their meaning;
keep it short enough to read as a subtitle; no notes, no explanations, no English unless it is a name or sign that stays English;
lines inside one numbered item stay on one line.${variant === 'v2' ? '\nMany sentences run over two or more numbered lines: translate each line\'s own part, in order, so it can be shown at that line\'s time; never move words to another line and never merge lines.' : ''}${strict ?'\nIMPORTANT: an earlier attempt left English words in the Chinese. Every word must be Chinese characters now; only acronyms such as OK or TV may stay in Latin letters. Every name in the list must appear as given there.' : ''}`;

/** Translate one batch of lines; returns an array of the same length or null. */
async function translateBatch(title, lines, before, after = [], strict = false) {
  const list = (l) => l.map((x) => `- ${x.replace(/\n/g, ' ')}`).join('\n');
  const ctx = (before.length ? `Earlier lines, for context only (do not translate):\n${list(before)}\n\n` : '') + (after.length ? `Lines that come after, for context only (do not translate):\n${list(after)}\n\n` : '');
  const names = Object.fromEntries(namesIn([...before, ...lines].join('\n')).map((k) => [k, currentNames[k]]));
  const body = lines.map((l, i) => `${i + 1}. ${l.replace(/\n/g, ' ')}`).join('\n');
  const out = await chat([{ role: 'system', content: SYSTEM(title, names, strict) }, { role: 'user', content: `${ctx}Translate:\n${body}` }], 60 * lines.length + 200);
  const got = new Map();
  for (const l of out.split('\n')) { const m = l.match(/^\s*(\d+)[.、:：)]\s*(.*)$/); if (m && +m[1] >= 1 && +m[1] <= lines.length && !got.has(+m[1])) got.set(+m[1], m[2].trim()); }
  if (got.size !== lines.length || [...got.values()].some((t) => !t)) return null;
  return lines.map((_, i) => z.toSimplified(got.get(i + 1).replace(/^\d+[.、]\s*/, '')).text);
}

// English left inside a Chinese line ("你 earlier 把…", "元qing"), or a leaked number ("17. 早上好").
const OK_LATIN = /^(OK|TV|DNA|CEO|FBI|CIA|DJ|VIP|SOS|UFO|GPS|DVD|CD|ID|PK|NBA|USB|WiFi|IQ|JJWXC|SpongeBob)$/i;
const leftover = (t) => { for (const v of Object.values(currentNames)) if (/[A-Za-z]/.test(v)) t = t.split(v).join(''); return /^\d+[.、]\s/.test(t) || (t.match(/[A-Za-z]{2,}/g) || []).some((w) => !OK_LATIN.test(w)); };

/** Translate again, one small batch at a time, every line of the translated files that still has English in it. */
async function fixFiles(cfg, db, sf) {
  const list = fs.readFileSync(path.join(cfg.dataDir, 'subs-translated.txt'), 'utf8').trim().split('\n').map((l) => l.split('\t')[1]).filter(Boolean);
  const byBase = new Map(Object.values(db.files).map((f) => [path.join(path.dirname(f.path), path.basename(f.path, path.extname(f.path))).toLowerCase(), f]));
  let files = 0; let fixed = 0; let left = 0;
  for (const out of [...new Set(list)]) {
    if (!fs.existsSync(out)) continue;
    const f = byBase.get(out.slice(0, -'.zh.srt'.length).toLowerCase());
    const en = f && englishOf(f, cfg);
    if (!en) continue;
    const cues = z.parseAny(z.decode(fs.readFileSync(out)).text).cues;
    const enAt = new Map(en.cues.map((c) => [c.start, c.text.replace(/<[^>]+>/g, '').replace(/\{[^}]*\}/g, '').trim()]));
    const bad = cues.map((c, i) => i).filter((i) => leftover(cues[i].text) && enAt.has(cues[i].start));
    if (!bad.length) continue;
    await llm.idle(MODEL); // unloaded while something plays
    const item = db.items[f.itemKey] || {};
    currentNames = GLOSSARY[f.itemKey] || {};
    const title = `${item.title || path.basename(out)}${sf.state.titles[f.itemKey] ? ` (${sf.state.titles[f.itemKey]})` : ''}`;
    for (let k = 0; k < bad.length; k += 6) {
      const idx = bad.slice(k, k + 6);
      const before = cues.slice(Math.max(0, idx[0] - 4), idx[0]).map((c) => c.text);
      let res = await translateBatch(title, idx.map((i) => enAt.get(cues[i].start)), before, [], true);
      if (!res) res = await Promise.all(idx.map(async (i) => ((await translateBatch(title, [enAt.get(cues[i].start)], [], [], true)) || [null])[0]));
      idx.forEach((i, j) => { const t = res[j]; if (t && (!leftover(t) || (t.match(/[A-Za-z]/g) || []).length < (cues[i].text.match(/[A-Za-z]/g) || []).length)) { cues[i].text = t; if (!leftover(t)) fixed++; } });
    }
    left += cues.filter((c) => leftover(c.text)).length;
    fs.writeFileSync(`${out}.part`, z.toSrt(cues), 'utf8'); fs.renameSync(`${out}.part`, out);
    files++;
  }
  log(`[translate] fix: ${fixed} lines retranslated in ${files} files; ${left} still have English`);
}

async function translateCues(title, cues) {
  let texts = cues.map((c) => c.text.replace(/<[^>]+>/g, '').replace(/\{[^}]*\}/g, '').trim());
  const saved = currentNames;
  if (variant === 'v2') {
    texts = texts.map(stripLabel);
    currentNames = { ...(await namesFor(title, texts, currentNames)), ...currentNames };
  }
  try { return await translateTexts(title, cues, texts); } finally { currentNames = saved; }
}
async function translateTexts(title, cues, texts) {
  const out = new Array(texts.length);
  const BATCH = 25;
  plainWords = new Set(texts.join(' ').match(/(?<![A-Za-z'])[a-z][a-z]+/g) || []);
  const one = async (i) => {
    const part = texts.slice(i, i + BATCH);
    const before = texts.slice(Math.max(0, i - 6), i); const after = texts.slice(i + BATCH, i + BATCH + 3);
    let res = await translateBatch(title, part, before, after);
    if (!res) res = await translateBatch(title, part, before, after); // one more try
    if (!res) { // smaller pieces
      res = [];
      for (let k = 0; k < part.length; k += 5) {
        const p = part.slice(k, k + 5);
        let r = await translateBatch(title, p, [...before, ...part.slice(0, k)].slice(-6));
        if (!r) r = await Promise.all(p.map(async (t) => (await translateBatch(title, [t], [], [], true) || [t])[0]));
        res.push(...r);
      }
    }
    // English left in a line, or a locked name that isn't there: that line once more on its own, kept when it is better.
    for (let k = 0; k < res.length; k++) {
      const faults = (t) => (leftover(t) ? 2 : 0) + namesMissing(part[k], t).length;
      const was = faults(res[k]);
      if (was) { const r = await translateBatch(title, [part[k]], [...before, ...part.slice(0, k)].slice(-4), part.slice(k + 1, k + 3), true); if (r && faults(r[0]) < was) res[k] = r[0]; }
      out[i + k] = res[k];
    }
  };
  let next = 0;
  await Promise.all(Array.from({ length: llm.LANES }, async () => { while (next < texts.length) { const i = next; next += BATCH; await one(i); } }));
  return cues.map((c, i) => ({ start: c.start, end: c.end, text: spaced(out[i] || '', texts[i]) })).filter((c) => c.text);
}

// ------------------------------------------------------------------ which English to translate
// A song shown a syllable at a time ("so", "re", "de", one cue each) is not something to translate.
function withoutSyllables(cues) {
  const bit = cues.map((c) => /^["'“]?[a-z]{1,6}["'”,.!?]?$/.test(c.text.replace(/<[^>]+>/g, '').trim()));
  return cues.filter((c, i) => !(bit[i] && bit.slice(Math.max(0, i - 3), i + 4).filter(Boolean).length >= 5));
}
function englishOf(f, cfg) {
  const base = path.join(path.dirname(f.path), path.basename(f.path, path.extname(f.path)));
  const dir = path.join(cfg.dataDir, 'subs', f.id);
  const tracks = [...((f.probe && f.probe.subtitles) || []).map((s) => ({ s, name: `${s.index}` })),
    ...((f.sidecar && f.sidecar.subtitles) || []).map((s) => ({ s, name: `m${s.index}` }))];
  const cands = [];
  for (const { s, name } of tracks) {
    if (!/^(en|eng)$/i.test(String(s.language || ''))) continue;
    let file = path.join(dir, `${name}.vtt`);
    if (!fs.existsSync(file)) continue;
    // The copy the player gets: punctuation, capitals and timing put right (tools/subs-recase.js), as in server.js.
    const cased = file.replace(/\.vtt$/, '.cased.vtt');
    if (fs.existsSync(cased) && fs.statSync(cased).mtimeMs >= fs.statSync(file).mtimeMs) file = cased;
    const forced = s.forced || /forced|signs?\b|songs?\b/i.test(String(s.title || ''));
    const sdh = /sdh|cc\b|hearing/i.test(String(s.title || ''));
    cands.push({ file, rank: (forced ? 10 : 0) + (sdh ? 1 : 0) });
  }
  if (fs.existsSync(`${base}.en.srt`)) cands.push({ file: `${base}.en.srt`, rank: 5 });
  cands.sort((a, b) => a.rank - b.rank);
  for (const c of cands) {
    const cues = withoutSyllables(z.parseAny(z.decode(fs.readFileSync(c.file)).text).cues.filter((x) => x.text && x.text.trim()));
    for (const x of cues) x.text = x.text.replace(/^(\s*)(&gt;|>){2}\s*/gm, '$1- ').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').replace(/&(lt|gt);/g, '').replace(/&quot;/g, '"');
    if (cues.length >= 50) return { file: c.file, cues };
  }
  return null;
}

/** --redo --model 14b: translate again every file we translated (data/subs-translated.txt) with the model given. Kong
 *  (Dec 8 2026) picked "Test the bigger model"; in a hand check of 120 lines the 14B was wrong on 5 where the 7B was
 *  wrong on 17. The old file is kept in data/subs-7b (same path below it); data/subs-redo.txt lists the ones done. */
async function redoAll(cfg, db, sf, source) {
  const doneFile = path.join(cfg.dataDir, 'subs-redo.txt');
  const done = new Set(fs.existsSync(doneFile) ? fs.readFileSync(doneFile, 'utf8').split('\n').map((l) => (l.split('\t')[1] || '').toLowerCase()) : []);
  const list = [...new Set(fs.readFileSync(path.join(cfg.dataDir, 'subs-translated.txt'), 'utf8').trim().split('\n').map((l) => l.split('\t')[1]).filter((p) => p && fs.existsSync(p)))];
  const byBase = new Map(Object.values(db.files).map((f) => [path.join(path.dirname(f.path), path.basename(f.path, path.extname(f.path))).toLowerCase(), f]));
  // --source released | whisper: only those whose English came with the video, or only those made by speech recognition.
  const heard = new Set(fs.readFileSync(path.join(cfg.dataDir, 'whisper.log'), 'utf8').split('\n').map((l) => (l.match(/\[whisper\] (.+)\.en\.srt: \d+ lines/) || [])[1]).filter(Boolean).map((n) => n.toLowerCase()));
  const isHeard = (p) => heard.has(path.basename(p).slice(0, -'.zh.srt'.length).toLowerCase());
  const only = args(process.argv).only; // part of a file name, to try one
  const todo = list.filter((p) => !done.has(p.toLowerCase()) && (!source || (source === 'whisper') === isHeard(p)) && (!only || p.includes(only)));
  log(`[translate] redo with ${path.basename(MODEL)}: ${todo.length} of ${list.length} files to go`);
  let n = 0;
  for (const out of todo) {
    const f = byBase.get(out.slice(0, -'.zh.srt'.length).toLowerCase()); if (!f) continue;
    const en = englishOf(f, cfg); if (!en) { log(`[translate] redo: no English for ${path.basename(out)}`); continue; }
    const item = db.items[f.itemKey] || {};
    const title = `${item.title || (f.parsed && f.parsed.title) || path.basename(out)}${sf.state.titles[f.itemKey] ? ` (${sf.state.titles[f.itemKey]})` : ''}`;
    const t0 = Date.now();
    currentNames = GLOSSARY[f.itemKey] || {};
    const cues = await translateCues(title, en.cues);
    if (cues.length < 0.9 * en.cues.length) { log(`[translate] redo: only ${cues.length} of ${en.cues.length} lines for ${path.basename(out)}; kept the old one`); continue; }
    const keep = path.join(cfg.dataDir, 'subs-7b', out.replace(/^([a-z]):/i, '$1'));
    if (!fs.existsSync(keep)) { fs.mkdirSync(path.dirname(keep), { recursive: true }); fs.copyFileSync(out, keep); }
    fs.writeFileSync(`${out}.part`, z.toSrt(cues), 'utf8'); fs.renameSync(`${out}.part`, out);
    fs.appendFileSync(doneFile, `${new Date().toISOString()}\t${out}\t${path.basename(MODEL)}\t${Math.round((Date.now() - t0) / 1000)}s\n`);
    log(`[translate] redo ${++n}/${todo.length} ${path.basename(out)}: ${cues.length} lines in ${Math.round((Date.now() - t0) / 1000)}s`);
  }
}

async function main() {
  const o = args(process.argv);
  const cfg = { ...JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')), dataDir: path.join(ROOT, 'data') };
  const db = JSON.parse(fs.readFileSync(path.join(cfg.dataDir, 'library.json'), 'utf8'));
  const sf = new SubFetch(cfg, { db, on() {} }, { subsDir: (id) => path.join(cfg.dataDir, 'subs', id) });
  if (o.fix) { await startServer(); try { await fixFiles(cfg, db, sf); } finally { stopServer(); } return; }
  if (o.redo) { await startServer(); try { await redoAll(cfg, db, sf, o.source); } finally { stopServer(); } return; }
  const eps = o.episodes ? String(o.episodes).split(',').map(Number) : null;
  const files = Object.values(db.files).filter((f) => f.probe && f.probe.duration > 120 && f.itemKey && (o.missing || f.itemKey === o.show)
    && (!eps || (f.parsed && eps.includes(f.parsed.episode))) && fs.existsSync(f.path))
    .sort((a, b) => a.itemKey.localeCompare(b.itemKey) || ((a.parsed.season || 0) - (b.parsed.season || 0)) || ((a.parsed.episode || 0) - (b.parsed.episode || 0)));
  const todo = files.filter((f) => o.out || sf.needs(f).zh === 'fetch'); // ('convert': the finder makes Simplified from Traditional)
  log(`[translate] ${o.show || 'missing'}: ${todo.length} video(s) without Chinese${o.dry ? ' (dry)' : ''}`);
  if (o.dry) { for (const f of todo) console.log('  ', path.basename(f.path), englishOf(f, cfg) ? '' : '(no English)'); return; }
  await startServer();
  let done = 0; let skipped = 0;
  try {
    for (const f of todo.slice(0, Number(o.limit) || Infinity)) {
      const name = path.basename(f.path, path.extname(f.path));
      const out = o.out ? path.join(o.out, `${name}.zh.translated.srt`) : path.join(path.dirname(f.path), `${name}.zh.srt`);
      if (fs.existsSync(out)) continue;
      const en = englishOf(f, cfg);
      if (!en) { skipped++; log(`[translate] no English to translate for ${path.basename(f.path)}`); continue; }
      const item = db.items[f.itemKey] || {};
      const title = `${item.title || (f.parsed && f.parsed.title) || name}${sf.state.titles[f.itemKey] ? ` (${sf.state.titles[f.itemKey]})` : ''}`;
      const t0 = Date.now();
      currentNames = GLOSSARY[f.itemKey] || {};
      const cues = await translateCues(title, en.cues);
      if (cues.length < 0.9 * en.cues.length) { skipped++; log(`[translate] only ${cues.length} of ${en.cues.length} lines came back for ${path.basename(f.path)}; not written`); continue; }
      if (o.out) fs.mkdirSync(o.out, { recursive: true });
      if (fs.existsSync(out)) continue;
      fs.writeFileSync(`${out}.part`, z.toSrt(cues), 'utf8'); fs.renameSync(`${out}.part`, out);
      if (!o.out) fs.appendFileSync(path.join(cfg.dataDir, 'subs-translated.txt'), `${new Date().toISOString()}\t${out}\tfrom ${path.basename(en.file)}\n`);
      done++;
      log(`[translate] ${path.basename(out)}: ${cues.length} lines from ${path.basename(en.file)} in ${Math.round((Date.now() - t0) / 1000)}s`);
    }
  } finally { stopServer(); }
  log(`[translate] ${o.show || 'missing'}: wrote ${done}, skipped ${skipped}`);
}

if (require.main === module) main().catch((e) => { stopServer(); log(`[translate] error: ${e.stack || e.message}`); process.exitCode = 1; });
// For the checking tools (tools/translate/eval.js); they talk to a server that is already running (tools/translate/llm.js).
module.exports = { spaced, namesIn, namesMissing, namesFor, translateCues, translateBatch, englishOf, leftover, GLOSSARY, setNames: (n) => { currentNames = n || {}; plainWords = new Set(); }, setVariant: (v) => { variant = v || ''; } };
