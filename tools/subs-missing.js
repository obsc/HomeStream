#!/usr/bin/env node
'use strict';
// Which videos still lack full English, Chinese or Korean subtitles, and why. Reads only; no model, no network.
//   node tools/subs-missing.js        writes data/subs-missing-report.txt (and .json) and prints the totals
//   Add --all to include short videos and languages excluded from automatic searches.
// "Has" means: the player's menu offers a full track in that language (server.js's own functions are used, so the answer
// is the same), and the file really holds lines in that language. The reason comes from data/subfetch.json.
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
try { os.setPriority(process.pid, os.constants.priority.PRIORITY_LOW); } catch { /* */ }
const json = (f) => { try { return JSON.parse(fs.readFileSync(path.join(DATA, f), 'utf8')); } catch { return {}; } };
const cfg = { ...JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, '')), dataDir: DATA };
const db = JSON.parse(fs.readFileSync(path.join(DATA, 'library.json'), 'utf8'));
const { skipped } = require('../lib/subfetch'); // data/subs-skip.json: shows a language isn't wanted for
const finder = json('subfetch.json').files || {}; const checks = json('checks.json');
const BAR = Number((fs.readFileSync(path.join(ROOT, 'lib/subfetch.js'), 'utf8').match(/^const BAR = (\d+)/m) || [])[1]);
const movedTo = new Map(); for (const [old, now] of Object.entries(db.moved || {})) { const n = typeof now === 'string' ? now : now && now.id; if (n) movedTo.set(n, [...(movedTo.get(n) || []), old]); }

// The menu itself, from server.js: each function is cut out of the source by name.
const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8').replace(/\r/g, '');
const fn = (n) => { const m = src.match(new RegExp(`^function ${n}\\([\\s\\S]*?^}`, 'm')); if (!m) throw new Error(`server.js has no ${n}`); return m[0]; };
const line = (re) => { const m = src.match(re); if (!m) throw new Error(`server.js has no ${re}`); return m[0]; };
const { isPicture } = require('../lib/jobs'); const { isStyled } = require('../lib/styled'); const parse = require('../lib/parse');
const jobs = { running: new Map(), subsDir: (id) => path.join(DATA, 'subs', id) };
const lib = { movedFrom: (id) => movedTo.get(id) };
const menu = new Function('fs', 'path', 'cfg', 'jobs', 'lib', 'parse', 'isPicture', 'isStyled', 'audio', 'dropped', [
  line(/^const langNames = .*$/m), line(/^const LANG_ALIAS = .*$/m), line(/^let subsChoice = .*$/m),
  'const extDirCache = new Map();',
  ...['trackTitle', 'isLangTag', 'langName', 'readExtDir', 'externalSubs', 'subBase', 'shownLanguagesOnly', 'byFile', 'loadTimedJson', 'choiceFor', 'oneTrackPerLanguage'].map(fn),
  fn('subtitleList').replace(/^\s*for \(const t of out\) delete t\.kind;$/m, ''),
  'return { subtitleList, externalSubs, subBase, isLangTag };'].join('\n'))(fs, path, cfg, jobs, lib, parse, isPicture, isStyled, require('../lib/audio'), new (require('../lib/dropped').Dropped)(cfg, { db }, jobs));

if (!menu.isLangTag('ko') || menu.isLangTag('big')) throw new Error('the menu functions from server.js do not work here'); // they swallow their own errors

const LANGS = { en: 'English', zh: 'Chinese', ko: 'Korean' };
const IS = { en: /[a-z]{2}/i, zh: /[\u4e00-\u9fff]/, ko: /[\uac00-\ud7af]/ };
const sec = (s) => { const p = s.replace(',', '.').split(':').map(Number); return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1]; };
/** { lines, right (how many are in the language), last (seconds) } */
async function measure(file, lang) {
  let t; try { t = await fs.promises.readFile(file, 'utf8'); } catch { return null; }
  let lines = 0; let right = 0; let last = 0;
  for (const b of t.replace(/\r/g, '').split(/\n\n+/)) {
    const m = b.match(/([\d:.,]+)\s*-->\s*([\d:.,]+)[^\n]*\n([\s\S]*)/); if (!m) continue;
    const text = m[3].replace(/<[^>]*>|\{[^}]*\}/g, '').trim(); if (!text) continue;
    // A bilingual cue can contain a Chinese line and a separate Japanese line.
    lines++;
    if (text.split('\n').some(line => IS[lang].test(line) && !(lang === 'zh' && /[\u3040-\u30ff]/.test(line)))) right++;
    last = Math.max(last, sec(m[2]) || 0);
  }
  return { lines, right, last };
}
const isLang = (s, l) => {
  const g = String(s.language || '').toLowerCase(); const t = String(s.title || ''); const un = !g || g === 'und';
  return l === 'en' ? /^(en|eng|enm)\b/.test(g) || (un && /english/i.test(t)) : l === 'ko' ? /^(ko|kor)\b/.test(g) || (un && /korean|한국어/i.test(t)) : /^(chi|zho|zh|chs|cht|cmn|yue)/.test(g) || /chinese|中文|简|繁/i.test(t);
};
function why(f, l) {
  const tracks = [...((f.probe && f.probe.subtitles) || []).map((s) => [s, `${s.index}`]), ...((f.sidecar && f.sidecar.subtitles) || []).map((s) => [s, `m${s.index}`])];
  for (const [s, n] of tracks) {
    if (!isLang(s, l) || s.forced || /forced|signs?\b|songs?\b|comment/i.test(s.title || '') || (!s.text && !isPicture(s))) continue;
    const p = path.join(DATA, 'subs', f.id, n);
    if (fs.existsSync(`${p}.vtt`)) continue;
    if (fs.existsSync(`${p}.ocr-failed`)) continue;
    return s.text ? 'built in, not taken out of the video yet' : 'built in as pictures, not read yet';
  }
  const r = (finder[f.id] || (movedTo.get(f.id) || []).map((o) => finder[o]).find(Boolean) || {})[l];
  const c = checks[f.path]; const known = c && c.size === f.size && c.mtimeMs === f.mtimeMs;
  if (c && c.why && known) return 'video found damaged';
  const fresh = !f.replacedFrom && !known && Date.now() - Math.max(f.addedAt || 0, f.mtimeMs || 0) < 7 * 864e5;
  if (!r) return fresh ? 'not searched yet (video waits for its damage check)' : 'not searched yet';
  if (r.status === 'poor' || r.status === 'none') {
    if ((r.bar || 1) < BAR) return `${r.status === 'poor' ? 'had some that did not line up' : 'nothing found'} in the old sources; new sources not searched yet`;
    return r.status === 'poor' ? 'found in all sources, none lined up' : 'nothing in any source';
  }
  if (r.status === 'error') return /OpenSubtitles/.test(r.error || '') ? `not in the open sources${(r.tried || []).length ? ' (some did not line up)' : ''}; OpenSubtitles blocked` : `search failed: ${String(r.error).slice(0, 60)}`;
  if (r.status === 'later') return 'daily download limit, tried again later';
  if (r.status === 'no-ref') return 'nothing to time it against yet';
  return `finder says ${r.status}, but the menu has none`;
}

(async () => {
  const all = process.argv.includes('--all');
  const files = Object.values(db.files).filter((f) => f.probe && (all || f.probe.duration > 120) && f.itemKey);
  const out = []; const odd = []; const unwanted = {}; let gone = 0; let allThree = 0; let trad = 0; let n = 0;
  for (const f of files) {
    await new Promise(setImmediate);
    if (!fs.existsSync(f.path)) { gone++; continue; }
    n++;
    const list = menu.subtitleList(f, false); const ext = menu.externalSubs(f); const got = {};
    for (const l of Object.keys(LANGS)) {
      const t = list.find((x) => menu.subBase(x) === l); if (!t || !t.kind) continue;
      const file = t.kind.ext != null ? ext[t.kind.ext].path : path.join(DATA, 'subs', f.id, t.kind.name);
      got[l] = { ...(await measure(file, l) || { lines: 0, right: 0, last: 0 }), full: !t.kind.forced && !t.kind.extra, file, hant: l === 'zh' && /hant|trad/i.test(`${t.lang} ${t.label}`) };
    }
    const end = Math.max(0, ...Object.values(got).filter((g) => g.full).map((g) => g.last)); const D = f.probe.duration;
    const item = db.items[f.itemKey] || {}; const movie = item.type === 'movie' || f.itemKey.startsWith('movie:');
    const row = { path: f.path, title: (item.meta && item.meta.title) || item.title || f.itemKey, movie, miss: {}, enLines: got.en && got.en.full ? got.en.lines : 0 };
    for (const l of Object.keys(LANGS)) {
      const g = got[l];
      if (!all && !(g && g.full) && skipped(l, f.itemKey)) { unwanted[l] = (unwanted[l] || 0) + 1; continue; }
      if (!g) row.miss[l] = why(f, l);
      else if (!g.full) row.miss[l] = `only signs or a commentary; ${why(f, l)}`;
      else if (g.lines < 10 || g.right < g.lines * 0.3) row.miss[l] = g.lines < 10 ? `the track has only ${g.lines} lines` : `the track is not ${LANGS[l]} (${g.right} of ${g.lines} lines)`;
      else {
        if (g.hant) trad++;
        if (end - g.last > Math.max(180, D * 0.1)) odd.push(`${LANGS[l]} stops at ${Math.round(g.last / 60)} of ${Math.round(D / 60)} min, another language goes on to ${Math.round(end / 60)}\t${f.path}`);
      }
    }
    if (!Object.keys(row.miss).length) allThree++; else out.push(row);
  }
  const L = []; const say = (s = '') => { L.push(s); console.log(s); };
  const movies = files.filter((f) => f.itemKey.startsWith('movie:')).length;
  say(`Missing subtitles, ${new Date().toString().slice(0, 21)}. ${n} videos (${movies} films); all three languages: ${allThree}. Not on the drive any more: ${gone}. Chinese in Traditional only: ${trad}.`);
  const totals = {}; const machine = Object.keys(json('subdl-ai.json')).filter((p) => fs.existsSync(p)); // SubDL's machine translations in use
  for (const l of Object.keys(LANGS)) {
    const m = out.filter((r) => r.miss[l]); totals[l] = m.length;
    say(`\n${LANGS[l].toUpperCase()}: ${n - m.length - (unwanted[l] || 0)} have it, ${unwanted[l] ? `${unwanted[l]} not wanted (data/subs-skip.json), ` : ''} ${m.length} don't (${m.filter((r) => r.movie).length} films, ${m.filter((r) => !r.movie).length} episodes)${((k) => (k ? `; ${k} of those there are machine-translated (SubDL)` : ''))(machine.filter((p) => p.endsWith(`.${l}.srt`)).length)}`);
    const why2 = {}; for (const r of m) why2[r.miss[l]] = (why2[r.miss[l]] || 0) + 1;
    for (const [k, v] of Object.entries(why2).sort((a, b) => b[1] - a[1])) say(`  ${String(v).padStart(5)}  ${k}`);
    const by = new Map(); for (const r of m) { const k = `${r.movie ? 'film' : 'show'}|${r.title}`; if (!by.has(k)) by.set(k, []); by.get(k).push(r); }
    say('  most missing:');
    for (const [k, rs] of [...by].sort((a, b) => b[1].length - a[1].length).slice(0, 15)) {
      const w = {}; for (const r of rs) w[r.miss[l]] = (w[r.miss[l]] || 0) + 1;
      say(`  ${String(rs.length).padStart(5)}  ${k.split('|').slice(1).join('|')} (${k.split('|')[0]}): ${Object.entries(w).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([x, c]) => `${c} ${x}`).join('; ')}`);
    }
  }
  say(`\nPOSSIBLY CUT OFF: ${odd.length}`);
  L.push(...odd.map((x) => `  ${x}`), '\nFULL LIST (language, reason, video)');
  for (const l of Object.keys(LANGS)) { L.push(`\n== ${LANGS[l]}`); for (const r of out.filter((x) => x.miss[l]).sort((a, b) => a.path.localeCompare(b.path))) L.push(`${r.miss[l]}\t${r.path}`); }
  fs.writeFileSync(path.join(DATA, 'subs-missing-report.txt'), `${L.join('\n')}\n`);
  fs.writeFileSync(path.join(DATA, 'subs-missing-report.json'), JSON.stringify({ at: Date.now(), videos: n, allThree, totals, missing: out }));
})().catch((e) => { console.error(e); process.exitCode = 1; });
