#!/usr/bin/env node
'use strict';
// Sound effects that speech recognition wrote as words ("Boing!", "Ding!", or a made-up "Yes." over music), in the English
// made by tools/whisper/run.js. Suspect lines are those with only noise words, and those tools/whisper/eval.js --flags
// marked (no voice in the audio, repeats, stock phrases). Each is listened to again on its own, without the lines around
// it, and goes when nothing is heard there. Other words heard prove nothing: this second listen makes words up too
// ("And this is the second one."), so real lines were lost that way (Dec 14 2026). Stock phrases (STOCK) go.
// Lines with only noise words (NOISE below) go either way. Run before tools/whisper/proof.js.
//
//   node tools/whisper/recheck.js [--dry] [--limit N]
//
// Originals are copied to data/whisper-backup first. Every removed line, with what was heard, is in data/whisper-recheck.txt;
// done files are in data/whisper-recheck-done.txt. Waits while something plays or RAM is short (tools/translate/llm.js).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const ROOT = path.join(__dirname, '..', '..');
const z = require(path.join(ROOT, 'tools', 'subs-zh.js'));
const llm = require(path.join(ROOT, 'tools', 'translate', 'llm.js'));
const { words } = require('./eval.js');
const DATA = path.join(ROOT, 'data');
const EXE = 'C:\\HomeStreamModels\\Faster-Whisper-XXL\\faster-whisper-xxl.exe'; // a copy of ./Faster-Whisper-XXL on the C: SSD: from E: it hardly started while torrents ran (Dec 14 2026)
const DRY = process.argv.includes('--dry');
const LIMIT = process.argv.includes('--limit') ? Number(process.argv[process.argv.indexOf('--limit') + 1]) : Infinity;

// ("Meow" is Gary talking, laughs and screams are voices: those stay.)
const NOISE = /^(arf|ruff|woof|bark|boing|ding|dong|beep|boop|bloop|buzz|bzz+|vroom|honk|splat|splash|whoosh|swoosh|thud|clang|clank|crunch|squeak|creak|click|clack|tick|tock|pop|poof|bam|wham|zap|rumble|rattle|ring|ribbit|moo|tweet|chirp|quack|toot|pow|crash)s?$/;
const STOCK = /^(and )?this is the (first|second) (sentence|one)\W*$/i;
const onlyNoise = (t) => { const w = words(t); return w.length > 0 && w.every((x) => NOISE.test(x)); };
const suspect = (flag, t) => onlyNoise(t) || (flag && flag.why.some((w) => w !== 'long'));

/** What is heard in each [start, end] (ms) of a video, each stretch on its own: [{ text, sure }]. */
function listen(video, spans, dir) {
  return new Promise((resolve, reject) => {
    for (const x of fs.readdirSync(dir)) fs.rmSync(path.join(dir, x), { force: true });
    const clips = spans.map(([a, b]) => `${(Math.max(0, a - 300) / 1000).toFixed(2)},${((b + 300) / 1000).toFixed(2)}`).join(',');
    const child = spawn(EXE, [video, '--model', 'large-v3-turbo', '--language', 'en', '--device', 'cuda', '--clip_timestamps', clips, '--vad_filter', 'False',
      '--condition_on_previous_text', 'False', '--output_dir', dir, '--output_format', 'json', '--beep_off'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], cwd: path.dirname(EXE) });
    try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* */ }
    let tail = ''; let stopped = false;
    const keep = (d) => { tail = (tail + d).slice(-2000); }; child.stdout.on('data', keep); child.stderr.on('data', keep);
    const watch = setInterval(() => {
      const bad = llm.driverError(); const end = bad || llm.asked();
      if (!end && !llm.playing()) return;
      clearInterval(watch); stopped = true; llm.closeGently(String(child.pid));
      if (end) { console.error(bad ? `STOPPED: Windows logged a graphics driver error (${bad})` : 'stopped as asked'); process.exit(bad ? 4 : 0); }
    }, 5000);
    child.on('error', reject);
    child.on('close', () => {
      clearInterval(watch);
      if (stopped) return resolve(null);
      const js = fs.readdirSync(dir).find((x) => x.endsWith('.json'));
      if (!js) return reject(new Error(tail.trim().split('\n').slice(-3).join(' | ')));
      const segs = JSON.parse(fs.readFileSync(path.join(dir, js), 'utf8')).segments || [];
      resolve(spans.map(([a, b]) => {
        const s = segs.filter((x) => x.start * 1000 < b + 300 && x.end * 1000 > a - 300);
        return { text: s.map((x) => x.text.trim()).join(' '), sure: s.some((x) => !(x.no_speech_prob > 0.6 && x.avg_logprob < -0.7)) };
      }));
    });
  });
}

async function main() {
  const db = JSON.parse(fs.readFileSync(path.join(DATA, 'library.json'), 'utf8'));
  const flags = JSON.parse(fs.readFileSync(path.join(DATA, 'whisper-flags.json'), 'utf8'));
  const doneFile = path.join(DATA, 'whisper-recheck-done.txt');
  const done = new Set(fs.existsSync(doneFile) ? fs.readFileSync(doneFile, 'utf8').split('\n') : []);
  const made = new Set(fs.readFileSync(path.join(DATA, 'whisper.log'), 'utf8').split('\n').map((l) => (l.match(/\[whisper\] (.+\.en\.srt): \d+ lines/) || [])[1]).filter(Boolean).map((x) => x.toLowerCase()));
  const tmp = path.join(DATA, 'whisper-tmp-recheck'); fs.mkdirSync(tmp, { recursive: true });
  const bdir = path.join(DATA, 'whisper-backup'); fs.mkdirSync(bdir, { recursive: true });
  const todo = Object.values(db.files).map((f) => [f.path, f.path.replace(/\.[^.\\]+$/, '.en.srt')]).filter(([, en]) => made.has(path.basename(en).toLowerCase()) && fs.existsSync(en) && !done.has(en));
  const T = { files: 0, lines: 0, suspect: 0, removed: 0 };
  for (const [video, en] of todo.slice(0, LIMIT)) {
    const cues = z.parseAny(z.decode(fs.readFileSync(en)).text).cues;
    const flagOf = (c) => (flags[en] || []).find((x) => Math.abs(x.start - c.start) < 5 && x.text === c.text);
    const sus = cues.filter((c) => suspect(flagOf(c), c.text));
    let heard = sus.length ? null : [];
    while (!heard) { while (llm.playing() || os.freemem() < 6 * 2 ** 30) { if (llm.asked()) process.exit(0); await llm.sleep(10e3); } heard = await listen(video, sus.map((c) => [c.start, c.end]), tmp); }
    const drop = new Set(); const log = [];
    sus.forEach((c, i) => {
      const h = heard[i]; const hw = new Set(words(h.text)); const same = words(c.text).some((w) => hw.has(w));
      const f = flagOf(c);
      const why = onlyNoise(c.text) ? 'noise words' : !h.text || !h.sure ? 'nothing heard there' : STOCK.test(c.text) || (f && f.why.includes('hallucination') && !same) ? 'stock phrase' : '';
      if (why) drop.add(c);
      log.push(`${en}\t${c.start}\t${why || 'kept'}\t${c.text.replace(/\n/g, ' ')}\theard: ${h.text}`);
    });
    if (log.length) fs.appendFileSync(path.join(DATA, 'whisper-recheck.txt'), `${log.join('\n')}\n`);
    T.files++; T.lines += cues.length; T.suspect += sus.length; T.removed += drop.size;
    if (!DRY) {
      if (drop.size) {
        const keep = path.join(bdir, path.basename(en)); if (!fs.existsSync(keep)) fs.copyFileSync(en, keep);
        fs.writeFileSync(`${en}.part`, z.toSrt(cues.filter((c) => !drop.has(c))), 'utf8'); fs.renameSync(`${en}.part`, en);
      }
      fs.appendFileSync(doneFile, `${en}\n`);
    }
    console.log(`${new Date().toISOString()} ${path.basename(en)}: ${cues.length} lines, ${sus.length} suspect, ${drop.size} removed`);
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(JSON.stringify(T));
}
main().catch((e) => { console.error(e.stack || e.message); process.exitCode = 1; });
