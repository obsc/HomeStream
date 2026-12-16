#!/usr/bin/env node
'use strict';
// Subtitles from speech, for videos no subtitle source has (Kong, Dec 8 2026: yes to speech recognition for SpongeBob's
// English; Pursuit of Jade's Chinese, since the only full pack of it can't be downloaded).
//
//   node tools/whisper/run.js --show "show:spongebob squarepants" --lang en [--limit N] [--dry]
//   node tools/whisper/run.js --show "show:pursuit of jade" --lang zh
//
// For each episode of the show that has no subtitles in that language (same test as the finder, lib/subfetch.js), runs
// Faster-Whisper-XXL (tools/whisper/Faster-Whisper-XXL) on the GPU at below-normal priority and writes
// "<video>.<lang>.srt" beside the video (Chinese converted to Simplified). Waits while something is playing
// (data/play.log written in the last 5 minutes). Results are appended to data/whisper.log.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const EXE = 'C:\\HomeStreamModels\\Faster-Whisper-XXL\\faster-whisper-xxl.exe'; // a copy of ./Faster-Whisper-XXL on the C: SSD: from E: it hardly started while torrents ran (Dec 14 2026)
const MODEL = 'large-v3-turbo';
const z = require(path.join(ROOT, 'tools', 'subs-zh.js'));
const { SubFetch } = require(path.join(ROOT, 'lib', 'subfetch.js'));
const { closeGently } = require(path.join(ROOT, 'tools', 'translate', 'llm.js'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function args(argv) { const o = {}; for (let i = 2; i < argv.length; i++) if (argv[i].startsWith('--')) o[argv[i].slice(2)] = i + 1 < argv.length && !argv[i + 1].startsWith('--') ? argv[++i] : true; return o; }
function log(line) { const l = `${new Date().toISOString()} ${line}`; console.log(l); fs.appendFileSync(path.join(ROOT, 'data', 'whisper.log'), `${l}\n`); }
const playing = () => { try { return Date.now() - fs.statSync(path.join(ROOT, 'data', 'play.log')).mtimeMs < 5 * 60e3; } catch { return false; } };

function whisper(video, lang, outDir) {
  return new Promise((resolve) => {
    const a = [video, '--model', MODEL, '--language', lang, '--device', 'cuda', '--output_dir', outDir, '--output_format', 'srt', 'json', '--beep_off'];
    if (lang === 'zh') a.push('--initial_prompt', '以下是普通话的句子，使用简体中文。');
    const child = spawn(EXE, a, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], cwd: path.dirname(EXE) });
    try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* */ }
    let tail = '';
    const keep = (d) => { tail = (tail + d).slice(-3000); };
    child.stdout.on('data', keep); child.stderr.on('data', keep);
    // Something started playing: stop, it is tried again later.
    const watch = setInterval(() => { if (playing()) { tail += '\n[stopped: playback]'; try { child.kill(); } catch { /* */ } } }, 10e3);
    child.on('close', (code) => { clearInterval(watch); resolve({ code, tail }); });
    child.on('error', (e) => { clearInterval(watch); resolve({ code: -1, tail: e.message }); });
  });
}

async function main() {
  const o = args(process.argv);
  const lang = o.lang || 'en';
  const cfg = { ...JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')), dataDir: path.join(ROOT, 'data') };
  const db = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'library.json'), 'utf8'));
  const sf = new SubFetch(cfg, { db, on() {} }, { subsDir: (id) => path.join(cfg.dataDir, 'subs', id) });
  const files = Object.values(db.files).filter((f) => f.itemKey === o.show && f.probe && fs.existsSync(f.path))
    .sort((a, b) => ((a.parsed.season || 0) - (b.parsed.season || 0)) || ((a.parsed.episode || 0) - (b.parsed.episode || 0)));
  // --episodes 1,2,3: only these; --out DIR: write there (for comparing, not shown in Home Stream)
  const eps = o.episodes ? String(o.episodes).split(',').map(Number) : null;
  let todo = files.filter((f) => (!eps || eps.includes(f.parsed.episode)) && (o.out || sf.needs(f)[lang] === 'fetch'));
  // --pick N (with --out): N episodes that already have subtitles in that language, spread over the show, to measure against
  if (o.pick && o.out) { const have = todo.filter((f) => sf.needs(f)[lang] === 'have'); const n = Number(o.pick); todo = have.filter((_, i) => Math.floor(i * n / have.length) !== Math.floor((i - 1) * n / have.length)); }
  log(`[whisper] ${o.show} ${lang}: ${todo.length} of ${files.length} need subtitles${o.dry ? ' (dry)' : ''}`);
  if (o.dry) { for (const f of todo) console.log('  ', path.basename(f.path)); return; }
  const tmp = path.join(cfg.dataDir, `whisper-tmp-${process.pid}`); fs.mkdirSync(tmp, { recursive: true });
  let done = 0; let failed = 0;
  for (const f of todo.slice(0, Number(o.limit) || Infinity)) {
    if (o.out) fs.mkdirSync(o.out, { recursive: true });
    const out = path.join(o.out || path.dirname(f.path), `${path.basename(f.path, path.extname(f.path))}.${lang}${o.out ? '.whisper' : ''}.srt`);
    if (fs.existsSync(out)) continue; // the finder got there first
    while (playing()) await sleep(60e3);
    const t0 = Date.now();
    for (const x of fs.readdirSync(tmp)) fs.rmSync(path.join(tmp, x), { force: true });
    const r = await whisper(f.path, lang, tmp);
    const srt = fs.readdirSync(tmp).find((x) => x.toLowerCase().endsWith('.srt'));
    // The program often crashes while exiting (0xC0000409) after it has written its result; that result is fine.
    if (!srt || (r.code !== 0 && !/Operation finished/.test(r.tail))) { failed++; log(`[whisper] FAILED ${path.basename(f.path)} (code ${r.code}): ${r.tail.trim().split('\n').slice(-3).join(' | ')}`); continue; }
    let cues = z.parseAny(z.decode(fs.readFileSync(path.join(tmp, srt))).text).cues.filter((c) => c.text.trim());
    if (lang === 'zh') cues = cues.map((c) => ({ ...c, text: z.toSimplified(c.text).text }));
    if (cues.length < 20) { failed++; log(`[whisper] too few lines (${cues.length}) for ${path.basename(f.path)}`); continue; }
    if (fs.existsSync(out)) continue;
    fs.writeFileSync(`${out}.part`, z.toSrt(cues), 'utf8'); fs.renameSync(`${out}.part`, out);
    // Per-line confidence (avg_logprob, no_speech_prob) for checking: kept in data/whisper-json
    const js = fs.readdirSync(tmp).find((x) => x.toLowerCase().endsWith('.json'));
    if (js) { const jd = path.join(cfg.dataDir, 'whisper-json'); fs.mkdirSync(jd, { recursive: true }); fs.copyFileSync(path.join(tmp, js), path.join(jd, `${path.basename(out, '.srt')}.json`)); }
    done++;
    log(`[whisper] ${path.basename(out)}: ${cues.length} lines in ${Math.round((Date.now() - t0) / 1000)}s`);
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  log(`[whisper] ${o.show} ${lang}: wrote ${done}, failed ${failed}`);
}

main().catch((e) => { log(`[whisper] error: ${e.stack || e.message}`); process.exitCode = 1; });
