#!/usr/bin/env node
'use strict';
// Puts back lines that repair.js changed by translating a name that should have stayed (Dec 8: Overgeared's game
// "Satisfy" became 满意). Reads data/subs-repaired.txt, takes the line from the copy in data/subs-library-backup,
// and notes each one undone in data/subs-repaired.txt as "UNDONE".
//
//   node tools/translate/repair-undo-names.js [--dry] [--all]
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const z = require(path.join(ROOT, 'tools', 'subs-zh.js'));
const LOG = path.join(ROOT, 'data', 'subs-repaired.txt');
const BACKUP = path.join(ROOT, 'data', 'subs-library-backup');
const DRY = process.argv.includes('--dry');
const PINYIN = /^(?:(?:zh|ch|sh|[bpmfdtnlgkhjqxrzcsyw])?(?:iang|iong|uang|ueng|iao|ian|ing|ang|eng|ong|uai|uan|ai|ei|ao|ou|an|en|er|ia|ie|iu|in|ua|uo|ui|un|ue|a|o|e|i|u|v))+$/i;
const kept = (w) => /^[A-Z]/.test(w) && !PINYIN.test(w);

const lines = fs.readFileSync(LOG, 'utf8').split('\n').filter((l) => l && !l.startsWith('UNDONE'));
const byFile = new Map();
for (const l of lines) {
  const [file, start, was, now] = l.split('\t');
  // --all: every change (to run the repair again with stricter checks)
  const lost = process.argv.includes('--all') ? ['(all)'] : (was.match(/[A-Za-z][A-Za-z'’-]*[A-Za-z]/g) || []).filter(kept).filter((w) => !String(now).includes(w));
  if (lost.length) { if (!byFile.has(file)) byFile.set(file, []); byFile.get(file).push({ start: Number(start), was, now, lost }); }
}
const notes = []; let n = 0;
for (const [file, undo] of byFile) {
  const copy = path.join(BACKUP, file.replace(/^([a-z]):/i, '$1'));
  if (!fs.existsSync(copy) || !fs.existsSync(file)) { console.log(`no copy for ${file}`); continue; }
  const orig = new Map(z.parseAny(z.decode(fs.readFileSync(copy)).text).cues.map((c) => [c.start, c.text]));
  const cues = z.parseAny(z.decode(fs.readFileSync(file)).text).cues;
  for (const u of undo) {
    const c = cues.find((x) => x.start === u.start && x.text.replace(/\n/g, ' ') === u.now);
    if (!c || !orig.has(u.start)) continue;
    console.log(`${path.basename(file)} @${u.start}: ${u.now}  ->  ${orig.get(u.start).replace(/\n/g, ' ')}  (kept ${u.lost.join(', ')})`);
    c.text = orig.get(u.start); n++; notes.push(`UNDONE\t${file}\t${u.start}\t${u.now}\t${c.text.replace(/\n/g, ' ')}`);
  }
  if (!DRY) { fs.writeFileSync(`${file}.part`, z.toSrt(cues), 'utf8'); fs.renameSync(`${file}.part`, file); }
}
if (!DRY && notes.length) fs.appendFileSync(LOG, `${notes.join('\n')}\n`);
console.log(`${n} lines put back${DRY ? ' (dry run)' : ''}`);
