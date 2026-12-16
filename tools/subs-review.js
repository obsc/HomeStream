#!/usr/bin/env node
'use strict';
// A read of every line we generated ourselves, by the local model (tools/translate/llm.js), a batch at a time with the
// lines around it in view:
//   - every Chinese file we translated (data/subs-translated.txt), each line beside the English it came from:
//     OK / AWKWARD (right but stiff) / WRONG (says something else) / GARBLED / ENGLISH (English left in) / NAME (a name wrong)
//     (a name that isn't the show's locked one, data/translate-glossary.json, is found by comparing, not by the model)
//   - every English file made by speech recognition (data/whisper.log): OK / GARBLED / MADE-UP (words nobody says: a sound
//     effect or music written as speech)
// Fixed: Chinese WRONG, GARBLED, ENGLISH and NAME lines are translated again with their neighbours in view and read again;
// the new line is kept only when that read says OK or AWKWARD. English MADE-UP lines are dropped where the audio check
// (data/whisper-flags.json, tools/whisper/eval.js --flags) also found no voice there. Originals are copied to
// data/subs-library-backup first; every change is listed in data/subs-review.txt, and so is every line still flagged
// afterwards (last column "LEFT"); counts per show go to
// data/subs-review-summary.txt. Waits while anything plays (play.log). Picks up where it stopped (data/subs-review-done.txt).
//
//   node tools/subs-review.js [--zh] [--en] [--limit N files] [--dry]
const fs = require('fs');
const path = require('path');
const ROOT = __dirname.endsWith('tools') ? path.join(__dirname, '..') : __dirname;
const z = require('./subs-zh');
const { chat } = require('./translate/llm');
const tr = require('./translate/run.js');
const cfg = { ...JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')), dataDir: path.join(ROOT, 'data') };
const db = JSON.parse(fs.readFileSync(path.join(cfg.dataDir, 'library.json'), 'utf8'));
const argv = process.argv.slice(2);
const DRY = argv.includes('--dry');
const ONLY = argv.includes('--zh') ? 'zh' : argv.includes('--en') ? 'en' : '';
const LIMIT = argv.includes('--limit') ? Number(argv[argv.indexOf('--limit') + 1]) : Infinity;
const BACKUP = path.join(cfg.dataDir, 'subs-library-backup');
const LOG = path.join(cfg.dataDir, 'subs-review.txt');
const DONE = path.join(cfg.dataDir, 'subs-review-done.txt');
const SUMMARY = path.join(cfg.dataDir, 'subs-review-summary.txt');
const clean = (s) => String(s || '').replace(/<[^>]+>|\{[^}]*\}/g, '').replace(/\s*\n\s*/g, ' ').trim();
const backup = (file) => { const dest = path.join(BACKUP, file.replace(/^([a-z]):/i, '$1')); if (fs.existsSync(dest)) return; fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.copyFileSync(file, dest); };
const byBase = new Map(Object.values(db.files).map((f) => [path.join(path.dirname(f.path), path.basename(f.path, path.extname(f.path))).toLowerCase(), f]));
const titleOf = (f) => (db.items[f.itemKey] && db.items[f.itemKey].title) || path.basename(f.path);

const ZH_KINDS = ['OK', 'AWKWARD', 'WRONG', 'GARBLED', 'ENGLISH', 'NAME'];
const EN_KINDS = ['OK', 'GARBLED', 'MADE-UP'];
function verdicts(ans, n, kinds) {
  const got = new Map(); const re = new RegExp(`\\b(${kinds.map((k) => k.replace('-', '\\-')).join('|')})\\b`);
  for (const b of ans.split(/^\s*(?=\d+[.、:)])/m)) {
    const m = b.match(/^\s*(\d+)[.、:)]/); if (!m) continue;
    const all = [...b.matchAll(new RegExp(re.source, 'g'))]; const v = all.length ? all[all.length - 1][1] : null; // the last one: after the reasoning
    if (v && +m[1] >= 1 && +m[1] <= n && !got.has(+m[1])) got.set(+m[1], v);
  }
  return got;
}
async function judge(title, items, before, after, kind) {
  const kinds = kind === 'zh' ? ZH_KINDS : EN_KINDS;
  const ctx = (l) => l.map((x) => `   ${x}`).join('\n');
  const body = items.map((x, i) => (kind === 'zh' ? `${i + 1}. ENGLISH: ${x.en}\n   CHINESE: ${x.zh}` : `${i + 1}. ${x.en}`)).join('\n');
  const rules = kind === 'zh'
    ? `Check each CHINESE subtitle against its ENGLISH line. Lines may be parts of one sentence split over several subtitles.
OK = right and natural; AWKWARD = right meaning but stiff or a small detail lost; WRONG = says something different or
leaves out something important; GARBLED = broken or nonsense Chinese; ENGLISH = English words left in it (acronyms such as
OK or TV are fine); NAME = a person or place name written wrongly (translated as a word, or inconsistent).`
    : `These English subtitles were made by speech recognition from a cartoon's audio. Check each line.
OK = plausible dialogue; GARBLED = broken words or nonsense; MADE-UP = words nobody would say there: a sound effect, music
or noise written as speech (for example "Arf! Arf!" for barking), or a stock phrase such as "Thanks for watching".`;
  const user = `Title: ${title}.
${rules}
For every numbered item write the number and the verdict; only when it isn't OK, a few words of reason before it, like:
1. OK
2. says he left, English says he stayed -> ${kinds[2]}
3. OK
${before.length ? `\nLines before (context only):\n${ctx(before)}\n` : ''}
${body}
${after.length ? `\nLines after (context only):\n${ctx(after)}\n` : ''}`;
  let got = new Map();
  for (let t = 0; t < 2 && got.size < items.length; t++) got = verdicts(await chat([{ role: 'system', content: 'You are a strict, experienced English-Chinese subtitle reviewer.' }, { role: 'user', content: user }], 24 * items.length + 60, 0), items.length, kinds);
  return items.map((_, i) => got.get(i + 1) || '?');
}

function loadFlags() { try { return JSON.parse(fs.readFileSync(path.join(cfg.dataDir, 'whisper-flags.json'), 'utf8')); } catch { return {}; } }
function noVoiceAt(flags, file, start) {
  const f = flags[file] || flags[file.toLowerCase()] || Object.entries(flags).find(([k]) => k.toLowerCase() === file.toLowerCase());
  const list = Array.isArray(f) ? f : f && Array.isArray(f[1]) ? f[1] : f && f.lines ? f.lines : [];
  return list.some((x) => Math.abs((x.start != null ? x.start : x.t) - start) < 600 && /voice|silen|made/i.test(String(x.why || x.kind || x.reason || '')));
}

async function main() {
  const doneSet = new Set(fs.existsSync(DONE) ? fs.readFileSync(DONE, 'utf8').split('\n').filter(Boolean) : []);
  const zhFiles = ONLY === 'en' ? [] : [...new Set(fs.readFileSync(path.join(cfg.dataDir, 'subs-translated.txt'), 'utf8').trim().split('\n').map((l) => l.split('\t')[1]).filter((p) => p && fs.existsSync(p)))];
  const enFiles = ONLY === 'zh' ? [] : (() => {
    const names = new Set(fs.readFileSync(path.join(cfg.dataDir, 'whisper.log'), 'utf8').split('\n').map((l) => (l.match(/\[whisper\] (.+\.en\.srt): \d+ lines/) || [])[1]).filter(Boolean).map((n) => n.toLowerCase()));
    return Object.values(db.files).map((f) => f.path.replace(/\.[^.]+$/, '.en.srt')).filter((p) => names.has(path.basename(p).toLowerCase()) && fs.existsSync(p));
  })();
  const flags = loadFlags();
  const jobs = [...enFiles.map((file) => ({ file, kind: 'en' })), ...zhFiles.map((file) => ({ file, kind: 'zh' }))].filter((j) => !doneSet.has(j.file));
  console.log(`${enFiles.length} English files from speech recognition, ${zhFiles.length} translated Chinese files; ${jobs.length} still to read`);
  let n = 0;
  for (const job of jobs.slice(0, LIMIT)) {
    const f = byBase.get(job.file.replace(/\.(en|zh)\.srt$/i, '').toLowerCase()); if (!f) continue;
    const title = titleOf(f);
    const cues = z.parseAny(z.decode(fs.readFileSync(job.file)).text).cues;
    const enOf = new Map(); // line number -> its English
    if (job.kind === 'zh') {
      const en = tr.englishOf(f, cfg); if (!en) continue;
      const at = new Map(); for (const c of en.cues) { if (!at.has(c.start)) at.set(c.start, []); at.get(c.start).push(c); }
      cues.forEach((c, i) => { const l = at.get(c.start); if (!l) return; const k = l.findIndex((x) => Math.abs(x.end - c.end) < 2); const x = l.splice(k < 0 ? 0 : k, 1)[0]; if (x) enOf.set(i, clean(x.text)); });
      tr.setNames(tr.GLOSSARY[f.itemKey]);
    } else cues.forEach((c, i) => enOf.set(i, clean(c.text)));
    const idx = cues.map((c, i) => i).filter((i) => clean(cues[i].text) && enOf.get(i));
    const lower = new Set([...enOf.values()].join(' ').match(/(?<![A-Za-z'])[a-z][a-z]+/g) || []);
    const nameOff = (i, zh) => tr.namesMissing(enOf.get(i), zh).some((k) => !lower.has(k.toLowerCase()));
    const around = (pos, n, m) => [idx.slice(Math.max(0, pos - n), pos).map((x) => enOf.get(x)), idx.slice(pos + 1, pos + 1 + m).map((x) => enOf.get(x))];
    const grade = new Map(); const t0 = Date.now();
    const B = 12;
    let next = 0;
    const read = async () => {
      while (next < idx.length) {
        const k = next; next += B;
        const part = idx.slice(k, k + B);
        const v = await judge(title, part.map((i) => ({ en: enOf.get(i), zh: clean(cues[i].text) })), around(k, 3, 0)[0], around(k + B - 1, 0, 3)[1], job.kind);
        part.forEach((i, j) => grade.set(i, job.kind === 'zh' && v[j] !== 'WRONG' && v[j] !== 'GARBLED' ? (tr.leftover(clean(cues[i].text)) ? 'ENGLISH' : nameOff(i, cues[i].text) ? 'NAME' : v[j] === 'ENGLISH' || v[j] === 'NAME' ? 'OK' : v[j]) : v[j]));
      }
    };
    await Promise.all([read(), read()]); // the model answers two at a time
    // Fixes
    const log = []; let changed = 0; const drop = new Set();
    const bad = idx.filter((i) => (job.kind === 'zh' ? ['WRONG', 'GARBLED', 'ENGLISH', 'NAME'] : ['MADE-UP']).includes(grade.get(i)));
    if (!DRY && bad.length) {
      if (job.kind === 'zh') {
        for (let k = 0; k < bad.length; k += 6) {
          const part = bad.slice(k, k + 6);
          const res = await Promise.all(part.map(async (i) => {
            const r = (await tr.translateBatch(title, [enOf.get(i)], ...around(idx.indexOf(i), 4, 2), true)) || [null];
            return r[0] && tr.spaced(r[0]);
          }));
          const items = part.map((i, j) => ({ en: enOf.get(i), zh: res[j] || '' }));
          const v = await judge(title, items, [], [], 'zh');
          part.forEach((i, j) => { if (res[j] && (v[j] === 'OK' || v[j] === 'AWKWARD' || v[j] === 'NAME') && !tr.leftover(res[j]) && !nameOff(i, res[j])) { log.push(`${job.file}\t${cues[i].start}\t${grade.get(i)}\t${clean(cues[i].text)}\t${res[j]}`); cues[i].text = res[j]; grade.set(i, `fixed:${grade.get(i)}`); changed++; } });
        }
      } else {
        for (const i of bad) if (noVoiceAt(flags, job.file, cues[i].start)) { drop.add(i); log.push(`${job.file}\t${cues[i].start}\tMADE-UP\t${clean(cues[i].text)}\t(removed: no voice in the audio there)`); changed++; }
      }
      if (changed) {
        backup(job.file);
        const outCues = cues.filter((c, i) => !drop.has(i));
        fs.writeFileSync(`${job.file}.part`, z.toSrt(outCues), 'utf8'); fs.renameSync(`${job.file}.part`, job.file);
        fs.appendFileSync(LOG, `${log.join('\n')}\n`);
      }
    }
    if (!DRY) { // still flagged
      const left = idx.filter((i) => ['WRONG', 'GARBLED', 'ENGLISH', 'NAME', 'MADE-UP'].includes(grade.get(i)) && !drop.has(i));
      if (left.length) fs.appendFileSync(LOG, `${left.map((i) => `${job.file}\t${cues[i].start}\t${grade.get(i)}\t${job.kind === 'zh' ? `${enOf.get(i)} = ` : ''}${clean(cues[i].text)}\tLEFT`).join('\n')}\n`);
    }
    const tally = {}; for (const v of grade.values()) tally[v] = (tally[v] || 0) + 1;
    fs.appendFileSync(SUMMARY, `${JSON.stringify({ file: job.file, show: title, kind: job.kind, lines: idx.length, ...tally, secs: Math.round((Date.now() - t0) / 1000) })}\n`);
    if (!DRY) fs.appendFileSync(DONE, `${job.file}\n`);
    n++;
    console.log(`${new Date().toISOString()} ${path.basename(job.file)}: ${idx.length} lines; ${Object.entries(tally).map(([k, v]) => `${k} ${v}`).join(', ')}; ${changed} changed`);
  }
  console.log(`read ${n} files`);
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
