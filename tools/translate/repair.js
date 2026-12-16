#!/usr/bin/env node
'use strict';
// Lines of our translated Chinese (data/subs-translated.txt) that still hold English after the --fix pass of run.js:
// "你 already回家了？", "元qing", "安 Xu". Translating the whole line again left them there, so this asks the model a
// smaller question instead: rewrite this Chinese line with the English parts in Chinese, the English line alongside.
// Kept as they are: acronyms and game terms (OK, TV, HP, MP, NPC), credits and web addresses, song lyrics in romaji,
// honorifics (-san). Closed-caption speaker-change marks (">>", stored as "&gt;&gt;") become the usual "-".
// Originals are copied to data/subs-library-backup first; every change is listed in data/subs-repaired.txt.
//
//   node tools/translate/repair.js [--dry] [--limit N]
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const z = require(path.join(ROOT, 'tools', 'subs-zh.js'));
const { chat } = require('./llm');
const tr = require('./run.js');
const cfg = { ...JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')), dataDir: path.join(ROOT, 'data') };
const db = JSON.parse(fs.readFileSync(path.join(cfg.dataDir, 'library.json'), 'utf8'));
const argv = process.argv.slice(2);
const DRY = argv.includes('--dry');
const LIMIT = argv.includes('--limit') ? Number(argv[argv.indexOf('--limit') + 1]) : Infinity;
const BACKUP = path.join(cfg.dataDir, 'subs-library-backup');

const ROMAJI = /^(?:(?:[kgsztdnhbpmyrwfj]|sh|ch|ts)?[aiueo]|n)+$/i;
const KEEP = /^(OK|TV|HP|MP|SP|EXP|NPC|BOSS|PK|DNA|CEO|FBI|CIA|DJ|VIP|SOS|UFO|GPS|DVD|CD|ID|NBA|USB|WiFi|IQ|AI|PS|KTV|MV|BB|NG|GDP|ICU|MRI|CT|PhD|MBA|NASA|SUV|VS|AM|PM|Mr|Mrs|Ms|Dr|Jr|SpongeBob|san|kun|chan|sama|senpai|sensei|JJWXC|NET|[A-Z]{1,3}|\d+)$/;
// A capitalized word that isn't Chinese written in pinyin is a name or brand from the show, and stays as it is: the
// first run turned Overgeared's game "Satisfy" into 满意 ("satisfied"). Pinyin names (Xu, Gongsun) still get characters.
const PINYIN = /^(?:(?:zh|ch|sh|[bpmfdtnlgkhjqxrzcsyw])?(?:iang|iong|uang|ueng|iao|ian|ing|ang|eng|ong|uai|uan|ai|ei|ao|ou|an|en|er|ia|ie|iu|in|ua|uo|ui|un|ue|a|o|e|i|u|v))+$/i;
const kept = (w) => /^[A-Z]/.test(w) && !PINYIN.test(w);
/** English in a Chinese line that should be Chinese (null when the line is fine as it is). */
function englishIn(text) {
  const t = text.replace(/&(gt|lt|amp|quot|nbsp|#\d+);/g, ' ');
  if (!z.CJK.test(t) || /www\.|https?:|\.com|\.org|subs\b|caption|NETWORKS|字幕/i.test(t)) return null;
  const ws = t.match(/[A-Za-z][A-Za-z'’-]*[A-Za-z]|[A-Za-z]/g) || [];
  const bad = ws.filter((w) => !KEEP.test(w) && !kept(w));
  if (!bad.length || bad.every((w) => ROMAJI.test(w) && !/[㐀-鿿][A-Za-z]|[A-Za-z][㐀-鿿]/.test(t))) return null;
  return bad;
}
const latin = (s) => (s.match(/[A-Za-z]/g) || []).length;
const cjk = (s) => (s.match(/[㐀-鿿]/g) || []).length;

// (Dec 8: asked for "N. fixed line" the 7B model wrote a literal "N." and nothing was fixed; an example works.)
async function repair(title, names, items, temperature = 0.1) {
  const body = items.map((x, i) => `${i + 1}. ENGLISH: ${x.en}\n   CHINESE: ${x.zh}`).join('\n');
  const ans = await chat([
    { role: 'system', content: 'You fix Simplified Chinese subtitles. Reply only with the fixed lines.' },
    { role: 'user', content: `Title: ${title}.${names ? `\nNames: ${names}.` : ''}
Each CHINESE subtitle below still contains English words or a name in Latin letters. Rewrite it in Chinese only: translate
every English word, and write every name in Chinese characters (the names above, the official Chinese name, or a standard
transliteration, e.g. Xu = 徐, Gongsun = 公孙). Names that are not Chinese, such as game, place or brand names (Satisfy,
Khan, Grid), stay in Latin letters exactly as written. Change nothing else. Acronyms such as OK, TV, HP, MP or NPC may stay.
Example:
1. ENGLISH: Did you see Gongsun today, buddy?
   CHINESE: 你今天见到 Gongsun 了吗，buddy？
Answer:
1. 你今天见到公孙了吗，兄弟？

Now these:
${body}
Answer:` }], 60 * items.length + 50, temperature);
  const got = new Map();
  for (const m of ans.matchAll(/^\s*(\d+)[.、:)]\s*(?:CHINESE:\s*)?(.+)$/gm)) if (!got.has(+m[1])) got.set(+m[1], z.toSimplified(m[2].trim()).text);
  return items.map((x, i) => got.get(i + 1));
}

function backup(file) { const dest = path.join(BACKUP, file.replace(/^([a-z]):/i, '$1')); if (fs.existsSync(dest)) return; fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.copyFileSync(file, dest); }

async function main() {
  const list = [...new Set(fs.readFileSync(path.join(cfg.dataDir, 'subs-translated.txt'), 'utf8').trim().split('\n').map((l) => l.split('\t')[1]).filter((p) => p && fs.existsSync(p)))];
  const byBase = new Map(Object.values(db.files).map((f) => [path.join(path.dirname(f.path), path.basename(f.path, path.extname(f.path))).toLowerCase(), f]));
  let found = 0; let fixed = 0; let marks = 0; let files = 0; const log = []; const samples = [];
  for (const out of list) {
    if (fixed >= LIMIT) break;
    const f = byBase.get(out.slice(0, -'.zh.srt'.length).toLowerCase()); if (!f) continue;
    const cues = z.parseAny(z.decode(fs.readFileSync(out)).text).cues;
    let changed = false;
    for (const c of cues) { const t = c.text.replace(/^(\s*)&gt;&gt;\s*/gm, '$1- '); if (t !== c.text) { c.text = t; marks++; changed = true; } }
    const bad = cues.map((c, i) => i).filter((i) => englishIn(cues[i].text));
    found += bad.length;
    if (bad.length && !DRY) {
      const en = tr.englishOf(f, cfg);
      const enAt = new Map(en ? en.cues.map((c) => [c.start, c.text.replace(/<[^>]+>|\{[^}]*\}/g, '').replace(/\s*\n\s*/g, ' ').trim()]) : []);
      const item = db.items[f.itemKey] || {};
      const g = tr.GLOSSARY[f.itemKey] || {};
      const names = Object.entries(g).map(([k, v]) => `${k} = ${v}`).join(', ');
      for (let k = 0; k < bad.length; k += 8) {
        const idx = bad.slice(k, k + 8);
        const items = idx.map((i) => ({ en: enAt.get(cues[i].start) || '(not available)', zh: cues[i].text.replace(/\n/g, ' ') }));
        const res = await repair(item.title || path.basename(out), names, items);
        // Accepted when it has less Latin, about as much Chinese, and is not an explanation.
        // ...and every name that stays is still there: capitalized non-pinyin words, and words the English line writes
        // with a capital ("satisfy" for the game Satisfy); and the Chinese that was there is still there (the first run
        // also turned 雷格 into 希尔 and 悠 into 尤拉).
        const keeps = (was, en) => (was.match(/[A-Za-z][A-Za-z'’-]*[A-Za-z]/g) || []).filter((w) => kept(w) || new RegExp(`\\b${w[0].toUpperCase()}${w.slice(1)}\\b`).test(en || ''));
        const good = (t, was, en) => t && keeps(was, en).every((w) => t.includes(w)) && (was.match(/[㐀-鿿]{2,}/g) || []).every((r) => t.includes(r)) && latin(t) < latin(was) && cjk(t) >= 0.7 * cjk(was) && cjk(t) <= 2 * cjk(was) + 6 && !/ENGLISH|CHINESE|翻译|修改/.test(t);
        const ok = (j, t) => good(t, cues[idx[j]].text, items[j].en);
        for (let j = 0; j < idx.length; j++) if (!ok(j, res[j]) || englishIn(res[j])) { const r = (await repair(item.title || path.basename(out), names, [items[j]], 0.5))[0]; if (ok(j, r) && (!ok(j, res[j]) || !englishIn(r))) res[j] = r; }
        idx.forEach((i, j) => {
          const t = res[j]; const was = cues[i].text;
          if (!ok(j, t)) return;
          cues[i].text = t; fixed++; changed = true;
          log.push(`${out}\t${cues[i].start}\t${was.replace(/\n/g, ' ')}\t${t}`);
          if (samples.length < 12) samples.push(`${was.replace(/\n/g, ' ')}  ->  ${t}`);
        });
      }
    }
    if (changed && !DRY) { backup(out); fs.writeFileSync(`${out}.part`, z.toSrt(cues), 'utf8'); fs.renameSync(`${out}.part`, out); files++; }
    // Written file by file, so progress shows and a stop keeps what was done.
    if (log.length) { fs.appendFileSync(path.join(cfg.dataDir, 'subs-repaired.txt'), `${log.join('\n')}\n`); log.length = 0; }
    if (bad.length) console.log(`${new Date().toISOString()} ${path.basename(out)}: ${bad.length} found; so far ${fixed} fixed of ${found} found`);
  }
  console.log(`${list.length} translated files; ${found} lines with English that should be Chinese; ${DRY ? '(dry run)' : `${fixed} fixed in ${files} files; ${found - fixed} left`}; ${marks} ">>" marks made "-"\n${samples.join('\n')}`);
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
