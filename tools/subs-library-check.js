#!/usr/bin/env node
'use strict';
// Check every video's subtitles as the player's menu shows them (English and Chinese), so the whole library is consistent.
// Kong (Dec 8 2026): "maybe check everything in the library to keep things consistent".
//
//   node tools/subs-library-check.js [--fix] [--show KEY] [--no-audio]
//
// Per video: English and Simplified Chinese are both there. Per track: really English / really Chinese, Chinese is
// Simplified, no English words left inside Chinese lines, no ASS tags or broken characters, readable as UTF-8 (the
// server reads subtitle files beside a video as UTF-8), nothing past the end of the video, and the timing lines up with
// a track that came inside the video (or, with none, with the speech in the audio): right episode, no offset, no drift,
// covers the whole video. Tracks with the same language and the same lines are duplicates.
//
// --fix changes only subtitle files beside videos (never the videos): re-saves them as UTF-8, turns Traditional characters
// into Simplified, strips ASS tags, moves the timing when it is off by a clear constant amount, writes "<video>.zh.srt"
// from a Traditional-only track, and moves files that belong elsewhere into data/subs-rejected. Every file it changes is
// copied first into data/subs-library-backup. The summary goes to data/subs-library-check.txt.
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const z = require('./subs-zh');
const { timeTo, startHits } = require('../lib/subfetch');

const argv = process.argv.slice(2);
const o = { fix: argv.includes('--fix'), audio: !argv.includes('--no-audio'), show: argv.includes('--show') ? argv[argv.indexOf('--show') + 1] : '' };
const cfg = { ...JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')), dataDir: path.join(ROOT, 'data') };
const db = JSON.parse(fs.readFileSync(path.join(cfg.dataDir, 'library.json'), 'utf8'));
const REJECT = path.join(cfg.dataDir, 'subs-rejected');
const BACKUP = path.join(cfg.dataDir, 'subs-library-backup');
const EN_WORDS = /\b(the|you|and|to|is|it|that|what|this|i'm|don't|we|me|my|your|of|in|a)\b/i;
const OK_LATIN = /^(OK|TV|DNA|CEO|FBI|CIA|DJ|VIP|SOS|UFO|GPS|DVD|CD|ID|PK|NBA|USB|WiFi|IQ|SpongeBob|AI|PS|PPT|APP|KTV|MV|BB|NG|GDP|ICU|MRI|CT|PhD|MBA|NASA|SUV|LV|VS|AM|PM|Mr|Mrs|Ms|Dr)$/i;
const translated = new Set();
try { for (const l of fs.readFileSync(path.join(cfg.dataDir, 'subs-translated.txt'), 'utf8').split('\n')) { const p = l.split('\t')[1]; if (p) translated.add(p.toLowerCase()); } } catch { /* none */ }
let whispered = new Set();
try { whispered = new Set(fs.readFileSync(path.join(cfg.dataDir, 'whisper.log'), 'utf8').split('\n').map((l) => (l.match(/\[whisper\] (.+\.(en|zh)\.srt): \d+ lines/) || [])[1]).filter(Boolean).map((n) => n.toLowerCase())); } catch { /* none */ }

const isPicture = (s) => s.codec === 'hdmv_pgs_subtitle';
function baseLang(lang, label) {
  const l = String(lang || '').toLowerCase().split(/[-_]/)[0];
  if (/^(zh|chi|zho|cmn|yue|chs|cht)$/.test(l) || /chinese|中文|简体|繁體|繁体/i.test(label || '')) return 'zh';
  if (/^(en|eng|enm)$/.test(l) || ((!l || l === 'und') && /\benglish\b/i.test(label || ''))) return 'en';
  return l && l !== 'und' ? l : '';
}
const LANG_TAGS = { zh: /^(zh|chs|chi|zho|sc|zh-hans|zh-cn|zh-sg|cht|zh-hant|zh-tw|zh-hk|tc|big5)$/, en: /^(en|eng)$/ };
const HANT_TAG = /^(cht|zh-hant|zh-tw|zh-hk|tc|big5)$/;

/** The tracks the menu shows for a video (same rules as server.js subtitleList), with what is known about each. */
function tracksOf(f, names) {
  const sdir = path.join(cfg.dataDir, 'subs', f.id);
  const out = [];
  const add = (s, name, side) => {
    const pic = isPicture(s);
    if (!s.text && !pic) return;
    const file = path.join(sdir, `${name}.vtt`);
    if (!fs.existsSync(file)) return;
    let model = null; if (pic) { try { model = JSON.parse(fs.readFileSync(path.join(sdir, `${name}.ocr.json`), 'utf8')).model; } catch { /* */ } }
    const title = String(s.title || '');
    out.push({ file, own: false, name: `${side ? 'mks ' : ''}track ${s.index}${title ? ` "${title}"` : ''}`, lang: baseLang(s.language, title), forced: !!s.forced || /forced|signs?\b|songs?\b/i.test(title),
      hant: model === 'chi_tra' || /cht|hant|tw|hk|繁/i.test(`${s.language} ${title}`), pic, commentary: /commentary/i.test(title) });
  };
  for (const s of (f.probe && f.probe.subtitles) || []) add(s, `${s.index}`, false);
  for (const s of (f.sidecar && f.sidecar.subtitles) || []) add(s, `m${s.index}`, true);
  const dir = path.dirname(f.path); const base = path.basename(f.path, path.extname(f.path)).toLowerCase();
  for (const n of names) {
    const low = n.toLowerCase();
    if (!/\.(srt|vtt)$/.test(low) || !low.startsWith(base)) continue;
    const tags = low.slice(base.length, -4).split('.').filter(Boolean);
    const lang = tags.some((t) => LANG_TAGS.zh.test(t)) ? 'zh' : tags.some((t) => LANG_TAGS.en.test(t)) ? 'en' : '';
    const full = path.join(dir, n); if (require('../lib/dropped').isUserFile(full)) continue; // Kong's own files stay as they are
    out.push({ file: full, own: true, name: n.slice(base.length), lang, forced: tags.includes('forced'), hant: tags.some((t) => HANT_TAG.test(t)),
      translated: translated.has(full.toLowerCase()), whisper: whispered.has(n.toLowerCase()) });
  }
  // The menu shows English and Chinese only, when the video has either.
  return out.some((t) => t.lang === 'en' || t.lang === 'zh') ? out.filter((t) => t.lang === 'en' || t.lang === 'zh') : out;
}

function read(t) {
  const buf = fs.readFileSync(t.file);
  let utf8 = true; try { new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { utf8 = false; }
  if (buf[0] === 0xff || buf[0] === 0xfe) utf8 = false;
  const d = z.decode(buf);
  t.raw = d.text; t.encoding = d.encoding; t.utf8 = utf8;
  t.cues = z.parseAny(d.text).cues.filter((c) => c.text && c.text.trim());
}

const cjkCount = (s) => (s.match(/[㐀-鿿]/g) || []).length;
function textChecks(t, dur) {
  const p = [];
  const n = t.cues.length;
  if (!t.utf8) p.push({ k: 'not UTF-8', fix: 'encoding', d: t.encoding });
  if (n < 20 && !t.forced) { p.push({ k: 'too few lines', d: `${n} lines`, move: true }); return p; }
  const all = t.cues.map((c) => c.text).join('\n');
  if (t.lang === 'zh') {
    const zhShare = t.cues.filter((c) => z.CJK.test(c.text)).length / Math.max(1, n);
    if (zhShare < 0.7) p.push({ k: 'not Chinese', d: `${Math.round(zhShare * 100)}% of lines Chinese`, move: true });
    const cjk = cjkCount(all); const trad = z.toSimplified(all).changed;
    t.tradShare = cjk ? trad / cjk : 0;
    // Traditional text has about 30% of its characters differ from Simplified; a track labelled Simplified can be Traditional.
    t.isHant = t.hant || t.tradShare > 0.15;
    if (!t.isHant && trad >= 20 && t.tradShare > 0.01) p.push({ k: 'Traditional characters in Simplified', d: `${trad} characters (${(t.tradShare * 100).toFixed(1)}%)`, fix: 'simplify' });
    // English left inside a Chinese line (one line of the text that has both); bilingual tracks keep English on lines of their own.
    let mixed = 0; let names = 0;
    for (const c of t.cues) {
      for (const line of c.text.split('\n')) {
        if (!z.CJK.test(line)) continue;
        const words = (line.match(/[A-Za-z]{2,}/g) || []).filter((w) => !OK_LATIN.test(w));
        if (words.some((w) => /^[a-z]/.test(w))) mixed++; else if (words.length) names++;
      }
    }
    t.mixed = mixed; t.latinNames = names;
    if (mixed >= 3 && mixed / n > 0.005) p.push({ k: 'English words inside Chinese lines', d: `${mixed} lines`, retranslate: t.translated });
    // Names kept in Latin letters ("Stern先生") are how many human Chinese subtitles for US shows are written: counted only.
  } else if (t.lang === 'en') {
    // Short lines and sound descriptions ("[gasps]") carry few common words: judge by the letters, then by the words.
    const letters = all.replace(/\[[^\]]*\]|\([^)]*\)/g, '').match(/\p{L}/gu) || [];
    const latin = letters.filter((ch) => /[A-Za-z]/.test(ch)).length / Math.max(1, letters.length);
    const en = t.cues.filter((c) => EN_WORDS.test(c.text) && !z.CJK.test(c.text)).length / Math.max(1, n);
    if ((latin < 0.9 || en < 0.12) && !t.forced) p.push({ k: 'not English', d: `${Math.round(latin * 100)}% Latin letters, ${Math.round(en * 100)}% of lines with common English words`, move: true });
  }
  const body = t.raw.split(/\r?\n/).filter((l) => !l.includes('-->') && !/^\d+$/.test(l.trim()));
  const tags = body.filter((l) => /\{\\[^}]*\}|\\N|\\h/.test(l)).length;
  const drawings = body.filter((l) => /^\s*m\s+-?\d+(\.\d+)?\s+-?\d/.test(l) && /^[mnlbspc\d\s.-]+$/i.test(l.trim())).length;
  const broken = body.filter((l) => /�|Ã[\u0080-¿©¨¢]|â€[™œ”˜¦]/.test(l)).length;
  if (t.own && tags) p.push({ k: 'ASS tags in the text', d: `${tags} lines`, fix: 'clean' });
  if (t.own && drawings) p.push({ k: 'vector drawings as text', d: `${drawings} lines`, fix: 'clean' });
  if (broken >= 3) p.push({ k: 'broken characters', d: `${broken} lines`, fix: t.translated ? 'broken' : null });
  if (dur && !t.forced) {
    const last = Math.max(...t.cues.map((c) => c.end));
    if (last > dur + 120e3) p.push({ k: 'lines past the end of the video', d: `${Math.round((last - dur) / 60e3)} min`, move: t.own });
  }
  return p;
}

function refOf(t) {
  const cues = t.cues.filter((c) => c.end - c.start < 15000);
  return { kind: 'subtitles', lang: t.lang, source: t.name, own: t.own, cues, iv: z.speechIv(cues), starts: cues.map((c) => c.start).sort((a, b) => a - b) };
}

/** Timing of a track against a reference: line-up (right episode), coverage, offset, speed and drift. */
function timingChecks(t, ref, movie) {
  const p = [];
  const r0 = timeTo(t.cues, ref, t.lang);
  if (!r0) return { p: [{ k: 'no timing', d: '' }] };
  const r = r0.r;
  const m = { against: ref.source, hits: r.hits, lift: r.lift, fit: r.matchAfter, coverage: r.coverage, offsetMs: r.offsetMs, ratio: r.ratio };
  const subs = ref.kind === 'subtitles';
  // Two tracks inside the same video (dialogue and SDH, say) split lines differently: there only "unrelated" counts.
  const fits = subs ? ((r.matchAfter >= 0.65 && r.hits >= 0.35 && r.lift >= 0.15) || (movie && r.matchAfter >= 0.8) || (!t.own && !ref.own && r.lift >= 0.1)) : r.matchAfter >= 0.6;
  if (!fits) p.push({ k: 'does not line up with the video (wrong episode or cut)', d: JSON.stringify(m), move: t.own, timing: true });
  else if (r.coverage < (subs ? 0.8 : 0.7)) p.push({ k: 'covers only part of the video', d: `${Math.round(r.coverage * 100)}%`, move: t.own, timing: true });
  else {
    if (r.ratio !== 1) p.push({ k: 'runs at another speed', d: `ratio ${r.ratio}`, fix: t.own ? 'retime' : null, timing: true });
    else if (Math.abs(r.offsetMs) >= 700) p.push({ k: 'constant offset', d: `${(r.offsetMs / 1000).toFixed(1)} s`, fix: t.own ? 'retime' : null, timing: true });
    // Drift (against subtitles only; speech found in the audio is too rough for this): the first and last thirds fit
    // clearly better at shifts a second or more apart.
    const third = Math.floor(t.cues.length / 3);
    if (subs && r.ratio === 1 && third >= 20) {
      const sh = (cs, range) => z.bestShift(z.speechIv(cs), ref.iv, { ratios: [1], range, centre: r.offsetMs });
      const parts = [t.cues.slice(0, third), t.cues.slice(-third)].map((cs) => ({ best: sh(cs, 15000), here: sh(cs, 0) }));
      const real = (x) => x.best.score >= 1.2 * x.here.score;
      const [a, b] = parts;
      if (Math.abs(a.best.offset - b.best.offset) >= 1000 && (real(a) || real(b))) p.push({ k: 'drifts out of sync', d: `${(a.best.offset / 1000).toFixed(1)} s at the start, ${(b.best.offset / 1000).toFixed(1)} s at the end`, fix: t.own ? 'retime' : null, timing: true });
    }
  }
  return { p, m, timed: r0.timed, r };
}

const norm = (s) => z.toSimplified(String(s)).text.toLowerCase().replace(/<[^>]+>|\{[^}]*\}/g, '').replace(/[^\p{L}\p{N}]+/gu, '');
/** 'same': the same lines (a duplicate); 'variant': mostly the same lines (one with sound descriptions, say); null. */
function sameLines(a, b) {
  const share = (x, y) => { const s = new Set(y.cues.map((c) => norm(c.text))); return x.cues.filter((c) => s.has(norm(c.text))).length / Math.max(1, x.cues.length); };
  const ab = share(a, b); const ba = share(b, a);
  if (ab >= 0.95 && ba >= 0.95) return 'same';
  return Math.max(ab, ba) >= 0.8 ? 'variant' : null;
}

// ------------------------------------------------------------------ fixes (subtitle files beside videos only)
function backup(file) {
  const dest = path.join(BACKUP, file.replace(/^([a-z]):/i, '$1'));
  if (fs.existsSync(dest)) return;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(file, dest);
}
function rewrite(file, cues) {
  backup(file);
  const out = file.toLowerCase().endsWith('.vtt') ? `WEBVTT\n\n${z.toSrt(cues).replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2')}` : z.toSrt(cues);
  fs.writeFileSync(`${file}.part`, out, 'utf8'); fs.renameSync(`${file}.part`, file);
}
function moveAway(file) {
  const dest = path.join(REJECT, file.replace(/^([a-z]):/i, '$1'));
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.renameSync(file, dest);
}
const cleanText = (s) => s.replace(/\{\\[^}]*\}/g, '').replace(/\\[Nn]/g, '\n').replace(/\\h/g, ' ').split('\n')
  .filter((l) => !(/^\s*m\s+-?\d/.test(l) && /^[mnlbspc\d\s.-]+$/i.test(l.trim()))).join('\n').trim();

// ------------------------------------------------------------------ main
function main() {
  const files = Object.values(db.files).filter((f) => f.probe && f.probe.duration > 120 && f.itemKey && (!o.show || f.itemKey === o.show) && fs.existsSync(f.path))
    .sort((a, b) => a.itemKey.localeCompare(b.itemKey) || a.path.localeCompare(b.path));
  const dirs = new Map();
  const shows = {}; const counts = {}; const detail = []; const fixes = {}; const missing = { en: [], zh: [] };
  const bump = (o2, k, n = 1) => { o2[k] = (o2[k] || 0) + n; };
  let checkedTracks = 0; let i = 0;
  for (const f of files) {
    i++; if (i % 100 === 0) console.error(`${i}/${files.length}`);
    const dir = path.dirname(f.path);
    if (!dirs.has(dir)) { try { dirs.set(dir, fs.readdirSync(dir)); } catch { dirs.set(dir, []); } }
    const show = shows[f.itemKey] || (shows[f.itemKey] = { videos: 0, problems: {} });
    show.videos++;
    const dur = (f.probe.duration || 0) * 1000;
    const movie = !f.parsed || f.parsed.type !== 'episode';
    const tracks = tracksOf(f, dirs.get(dir));
    const probs = [];
    const note = (t, p) => { probs.push({ t, ...p }); bump(counts, p.k); bump(show.problems, p.k); };
    for (const t of tracks) { try { read(t); checkedTracks++; } catch (e) { t.cues = []; note(t, { k: 'unreadable', d: e.message }); } }
    const live = tracks.filter((t) => t.cues && t.cues.length);
    for (const t of live) for (const p of textChecks(t, dur)) note(t, p);
    // Both languages
    const hasEn = live.some((t) => t.lang === 'en' && !t.forced && !probs.some((p) => p.t === t && p.move));
    const zhS = live.filter((t) => t.lang === 'zh' && !t.isHant && !probs.some((p) => p.t === t && p.move));
    const zhT = live.filter((t) => t.lang === 'zh' && t.isHant);
    if (!hasEn) { missing.en.push(f); bump(counts, 'no English'); bump(show.problems, 'no English'); }
    if (!zhS.length) {
      if (zhT.length && o.fix) {
        const src = zhT.sort((a, b) => b.cues.length - a.cues.length)[0];
        const out = path.join(dir, `${path.basename(f.path, path.extname(f.path))}.zh.srt`);
        if (!fs.existsSync(out)) { fs.writeFileSync(out, z.toSrt(src.cues.map((c) => ({ ...c, text: z.toSimplified(c.text).text }))), 'utf8'); bump(fixes, 'Simplified made from a Traditional-only track'); detail.push(`FIXED  ${out}\n    made Simplified from ${src.name}`); }
      } else { missing.zh.push(f); bump(counts, zhT.length ? 'Traditional Chinese only' : 'no Chinese'); bump(show.problems, zhT.length ? 'Traditional Chinese only' : 'no Chinese'); }
    }
    // Timing: against a track that came inside the video, English first; with none, against the audio.
    const usable = (t) => !t.forced && !t.commentary && t.cues.length >= 20 && !probs.some((p) => p.t === t && p.move);
    const inside = live.filter((t) => !t.own && usable(t)).sort((a, b) => (a.lang === 'en' ? 0 : 1) - (b.lang === 'en' ? 0 : 1));
    const anchor = inside[0] || null;
    let audioRef = null;
    const audio = () => {
      if (!o.audio) return null;
      if (!audioRef) { try { audioRef = { kind: 'audio', source: 'speech in the audio', iv: z.speechFromAudio(cfg.ffmpegPath, f.path) }; } catch (e) { audioRef = { kind: 'none', error: e.message }; } }
      return audioRef.kind === 'audio' ? audioRef : null;
    };
    // Where a track sits against the speech in the audio, searched within 10 s only (a wider search can lock onto music).
    const audioPos = (t) => { const a = audio(); if (!a) return null; const iv = z.speechIv(t.cues); const b = z.bestShift(iv, a.iv, { ratios: [1], range: 10000, centre: 0 }); return { offset: b.offset, fit: b.score / Math.max(1, z.totalLen(iv)) }; };
    const outsideEn = live.find((t) => t.own && t.lang === 'en' && !t.translated && usable(t));
    const suspects = new Map();
    for (const t of live) {
      if (t === anchor || !usable(t)) continue;
      // English made by speech recognition is timed from this very audio.
      if (t.whisper) { bump(counts, 'info: timed by speech recognition from the audio itself'); continue; }
      const refTrack = anchor || (t.lang === 'zh' && outsideEn && t !== outsideEn ? outsideEn : null);
      let tc;
      if (refTrack) tc = timingChecks(t, refOf(refTrack), movie);
      else {
        const pa = audioPos(t);
        if (!pa) { bump(counts, 'info: timing not checked (nothing to check against)'); continue; }
        const d = `audio: ${(pa.offset / 1000).toFixed(1)} s / fit ${pa.fit.toFixed(2)}`;
        tc = { m: pa, p: pa.fit < 0.6 ? [{ k: 'does not fit the speech in the audio', d, timing: true }] : Math.abs(pa.offset) >= 1500 ? [{ k: 'constant offset', d, timing: true }] : [] };
      }
      let ps = tc.p; let target = refTrack ? tc : null;
      // Off against the other subtitles: the audio says which of the two is off (the one further from the speech, by
      // half a second or more); when it can't tell, the video's own track is taken as right.
      if (refTrack && ps.some((p) => p.timing)) {
        const pa = audioPos(t); const pb = audioPos(refTrack);
        const lineup = ps.some((p) => p.k.startsWith('does not line up') || p.k.startsWith('covers only'));
        let verdict = 'unknown';
        if (pa && pb) {
          if (lineup) verdict = pa.fit < 0.6 && pb.fit >= 0.6 ? 'track' : pa.fit >= 0.6 && pb.fit < 0.6 ? 'ref' : 'unknown';
          else verdict = Math.abs(pb.offset) - Math.abs(pa.offset) >= 500 ? 'ref' : Math.abs(pa.offset) - Math.abs(pb.offset) >= 500 ? 'track' : 'unknown';
        }
        const why = pa && pb ? `audio: this track ${(pa.offset / 1000).toFixed(1)} s / fit ${pa.fit.toFixed(2)}, ${refTrack.name} ${(pb.offset / 1000).toFixed(1)} s / fit ${pb.fit.toFixed(2)}` : 'not checked against the audio';
        if (verdict === 'ref') { ps = ps.filter((p) => !p.timing); suspects.set(refTrack, `${refTrack.name} is off: ${why}`); } else ps = ps.map((p) => (p.timing ? { ...p, d: `${p.d} (${why})`, confirmed: verdict === 'track' || (verdict === 'unknown' && !refTrack.own),
          // Moved away only when the audio itself says this file doesn't fit (Dec 8: three fine files were moved on "unknown").
          move: p.move && verdict === 'track' } : p));
      }
      t.timing = tc.m;
      for (const p of ps) note(t, { ...p, timed: target && target.timed, r: target && target.r, ref: refTrack && refOf(refTrack) });
    }
    // A reference that a fine track disagrees with: checked against the audio itself.
    for (const [s, why] of suspects) note(s, { k: s.own ? 'timing off (other tracks fit the audio better)' : 'track inside the video is off (other tracks fit the audio better)', d: why });
    // Duplicates: same language (and script), same lines
    for (let a = 0; a < live.length; a++) for (let b = a + 1; b < live.length; b++) {
      const A = live[a]; const B = live[b];
      if (A.lang !== B.lang || A.forced !== B.forced || A.commentary || B.commentary || !!A.isHant !== !!B.isHant || !A.cues.length || !B.cues.length) continue;
      const same = sameLines(A, B);
      if (!same) continue;
      if (same === 'variant') { bump(counts, 'info: two versions of the same lines in one language (e.g. one with sound descriptions)'); continue; }
      const drop = B.own ? B : A.own ? A : null;
      if (!drop) { bump(counts, 'info: two tracks with the same lines inside the video (both shown in the menu)'); bump(show.problems, 'info: same lines twice inside the video'); continue; }
      note(drop, { k: 'duplicate of another track', d: `same lines as ${(drop === A ? B : A).name}`, move: true });
    }
    // Report and fix
    for (const p of probs) {
      const where = p.t.own ? p.t.file : `${f.path} :: ${p.t.name}`;
      let action = '';
      if (o.fix && p.t.own && fs.existsSync(p.t.file)) {
        if (p.move) { moveAway(p.t.file); action = 'MOVED to data/subs-rejected'; bump(fixes, `moved: ${p.k}`); } else if (p.fix === 'encoding' || p.fix === 'clean' || p.fix === 'simplify') {
          const cues = p.t.cues.map((c) => ({ ...c, text: p.fix === 'simplify' ? z.toSimplified(c.text).text : p.fix === 'clean' ? cleanText(c.text) : c.text })).filter((c) => c.text);
          rewrite(p.t.file, cues); p.t.cues = cues; action = 'FIXED'; bump(fixes, p.fix === 'encoding' ? 'saved as UTF-8' : p.fix === 'clean' ? 'ASS tags removed' : 'Traditional characters made Simplified');
        } else if (p.fix === 'retime' && p.confirmed && p.timed && p.ref && startHits(p.timed, p.ref.starts) >= 0.5) {
          // Timed again to the video's own subtitles (which fit the audio), only where the result starts lines with them
          rewrite(p.t.file, p.timed); p.t.cues = p.timed; action = 'FIXED (retimed to the video\'s own subtitles)'; bump(fixes, 'retimed');
        } else if (p.fix === 'broken') {
          // Translated lines that came back with a broken character: song syllables ("mi", "wa") go, others lose the character
          const cues = p.t.cues.filter((c) => !c.text.includes('�') || (c.text.match(/[㐀-鿿]/g) || []).length > 2).map((c) => ({ ...c, text: c.text.replace(/�/g, '').trim() })).filter((c) => c.text);
          rewrite(p.t.file, cues); p.t.cues = cues; action = 'FIXED'; bump(fixes, 'broken characters removed from translated lines');
        }
      }
      detail.push(`${action || (p.move ? (p.t.own ? 'WOULD MOVE' : 'PROBLEM (inside the video, kept)') : 'PROBLEM')}  ${where}\n    ${p.k}: ${p.d}${p.t.translated ? ' [translated]' : ''}${p.t.whisper ? ' [speech recognition]' : ''}`);
    }
  }
  // Summary
  const L = [];
  L.push(`Subtitle library check ${new Date().toISOString()}${o.fix ? '' : ' (report only, nothing changed)'}`);
  L.push(`${files.length} videos, ${checkedTracks} English/Chinese tracks checked\n`);
  L.push(`With English: ${files.length - missing.en.length} of ${files.length}`);
  L.push(`With Simplified Chinese: ${files.length - missing.zh.length} of ${files.length}\n`);
  L.push('Problems found, by check:');
  for (const [k, n] of Object.entries(counts).sort((a, b) => b[1] - a[1])) L.push(`  ${String(n).padStart(5)}  ${k}`);
  if (o.fix) { L.push('\nFixed:'); for (const [k, n] of Object.entries(fixes).sort((a, b) => b[1] - a[1])) L.push(`  ${String(n).padStart(5)}  ${k}`); }
  L.push('\nShows with problems:');
  for (const [k, s] of Object.entries(shows).filter(([, s]) => Object.keys(s.problems).length).sort((a, b) => a[0].localeCompare(b[0]))) {
    L.push(`  ${(db.items[k] && db.items[k].title) || k} (${s.videos} videos): ${Object.entries(s.problems).map(([p, n]) => `${p} ${n}`).join('; ')}`);
  }
  L.push(`\nNo English (${missing.en.length}):`); for (const f of missing.en) L.push(`  ${f.path}`);
  L.push(`\nNo Simplified Chinese (${missing.zh.length}):`); for (const f of missing.zh) L.push(`  ${f.path}`);
  L.push('\nDetails:'); L.push(...detail);
  fs.writeFileSync(path.join(cfg.dataDir, o.fix ? 'subs-library-check.txt' : 'subs-library-check-preview.txt'), `${L.join('\n')}\n`);
  console.log(JSON.stringify({ videos: files.length, tracks: checkedTracks, noEn: missing.en.length, noZh: missing.zh.length, counts, fixes }, null, 1));
}

main();
