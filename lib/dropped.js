'use strict';
// Subtitle files you put beside a video yourself. Kong (Dec 15 2026): "if I add a .SRT file can you pick it up, validate,
// and apply it properly? I'll usually drop it in the same folder as the media file".
//
// A new or changed .srt/.ass/.ssa/.vtt/.smi file is matched to its video, read in whatever encoding it has, its language
// is found from the text, and its timing is compared with the video's own subtitles or with the voices. One that fits is
// shown in the player instead of any other subtitle in that language: a corrected copy in data/subs-user is what plays,
// the file itself is never changed, moved or deleted. One that doesn't fit isn't shown. Every file gets a line in
// data/subs-dropped-report.txt. State: data/subs-dropped.json.
//
// Home Stream's own files ("<video>.zh.srt", .en, .ko) are told apart by how they are written: every tool here writes
// "<name>.part" first and renames it, which the folder watcher sees. Those present on the first run count as its own.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const SUB = /\.(srt|ass|ssa|vtt|smi|sami)$/i;
const OWN_NAME = /\.(zh|en|ko)\.srt$/i;
const audio = require('./audio');
const langDisplay = new Intl.DisplayNames(['en'], { type: 'language' });
const langLabel = (code) => { if (!code) return 'Subtitles'; try { return langDisplay.of(code) || code.toUpperCase(); } catch { return code.toUpperCase(); } };
const QUIET = 3e3; // a file has to stay the same this long
const DAY = 864e5;
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const baseOf = (file) => file.slice(0, -path.extname(file).length).toLowerCase();
const sigOf = (st) => `${st.size}|${Math.floor(st.mtimeMs)}`;

// ------------------------------------------------------------------ reading a file (in the child process)
/** Text in any of the encodings subtitles come in. Wrong guesses read as rare characters, so the one with the largest
 *  share of everyday ones wins. */
function decodeAny(buf) {
  const z = require('../tools/subs-zh');
  if (!(buf[0] === 0xff && buf[1] === 0xfe) && !(buf[0] === 0xfe && buf[1] === 0xff)) {
    const head = buf.subarray(0, 4000); let odd = 0; let even = 0; for (let i = 0; i < head.length; i++) if (!head[i]) { if (i % 2) odd++; else even++; }
    if (odd + even > head.length * 0.2) return { text: new TextDecoder(odd > even ? 'utf-16le' : 'utf-16be').decode(buf), encoding: 'UTF-16' };
  }
  const d = z.decode(buf);
  if (/^utf/.test(d.encoding)) return { text: d.text, encoding: d.encoding.toUpperCase() };
  let high = 0; for (const b of buf) if (b > 127) high++;
  if (high < buf.length * 0.03) return { text: new TextDecoder('windows-1252').decode(buf), encoding: 'Windows-1252' };
  const COMMON = {
    gb18030: /[的一是不了在人有我他这个们你说好吗没到要就会]/g, big5: /[的一是不了在人有我他這個們你說好嗎沒到要就會]/g,
    'euc-kr': /[이다는을를에가의은도고하지나사라니아어서그요만해자기안게있한내거너]/g, shift_jis: /[ぁ-んー]/g,
  };
  return Object.entries(COMMON).map(([encoding, re]) => {
    const text = new TextDecoder(encoding).decode(buf); const other = (text.match(/[^\x00-\x7f]/g) || []).length || 1;
    return { text, encoding: encoding === 'euc-kr' ? 'CP949' : encoding.toUpperCase(), score: ((text.match(re) || []).length - (text.match(/\uFFFD/g) || []).length * 5) / other };
  }).sort((a, b) => b.score - a.score)[0];
}

/** The language the lines are in: zh, ko, en, ja or null. */
function languageOf(cues) {
  const share = (re) => cues.filter((c) => re.test(c.text)).length / Math.max(1, cues.length);
  if (share(/[\uac00-\ud7af]/) >= 0.3) return 'ko';
  if (share(/[\u3040-\u30ff]/) >= 0.3) return 'ja';
  if (share(/[\u4e00-\u9fff]/) >= 0.3) return 'zh';
  return share(/\b(the|you|and|to|is|it|that|what|this|i'm|don't|we|me|my|your|of|in|a|i|no|yes)\b/i) >= 0.3 ? 'en' : null;
}
const tagLang = (stem) => {
  const t = stem.toLowerCase().split(/[._\s()[\]-]+/).slice(-3);
  for (let i = t.length - 1; i >= 0; i--) {
    const x = t[i];
    if (/^(ko|kor|korean)$/.test(x)) return 'ko';
    if (/^(zh|chi|zho|chs|cht|sc|tc|chinese)$/.test(x)) return 'zh';
    if (/^(en|eng|english)$/.test(x)) return 'en';
    const c = audio.langCode(x);
    if (c && c.length === 2 && !['sd', 'cc', 'hi'].includes(c)) return c;
  }
  return null;
};

/** job: { file, out, job, quick } -> { ok, lang, why, note } ; writes job.out when it fits.
 *  quick: only small files are read (the video's own subtitles), so it can run while something plays; the voices come later. */
async function check({ file, out, job, quick }) {
  const z = require('../tools/subs-zh'); const F = require('./subfetch'); const speech = require('../tools/subs-speech');
  const min = (ms) => `${Math.floor(ms / 60e3)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;
  const { text, encoding } = decodeAny(fs.readFileSync(file));
  if ((text.match(/\uFFFD/g) || []).length > 5) return { why: 'it has broken letters (its encoding was lost before it got here)' };
  let all = []; try { all = z.parseAny(text).cues; } catch { /* said below */ }
  if (all.length < 10) return { why: `no subtitles could be read in it (${all.length} lines)` };
  const detected = languageOf(all); const tag = tagLang(path.basename(file).replace(SUB, ''));
  const lang = detected || tag || 'und';
  const notes = []; if (tag && detected && tag !== detected) notes.push(`named as ${langLabel(tag)}, but it is ${langLabel(detected)}`);
  if (!/^UTF-?8$/.test(encoding)) notes.push(`read as ${encoding}`);
  const ex = ['zh', 'en', 'ko'].includes(lang) ? F.extract(text, lang) : { cues: all.filter((c) => c.text && c.text.trim()), script: null };
  if (ex.script === 'zh-Hant') notes.push('Traditional, shown as Simplified');
  if (ex.cues.length < Math.max(10, job.duration / 120)) return { lang, why: `only ${ex.cues.length} ${langLabel(lang)} lines for a ${Math.round(job.duration / 60)}-minute video` };
  // Against the video's own subtitles (any language, the same one too), else the voices.
  const ref = F.loadRef({ ...job, refs: (job.refs || []).filter((r) => path.resolve(r.path).toLowerCase() !== path.resolve(file).toLowerCase()) }, 'any', quick ? { audio: { kind: 'none' } } : {});
  const tm = ref.kind === 'none' ? null : F.timeTo(ex.cues, ref, lang);
  let loud = null; if (!quick) try { loud = await speech.loudnessOf(job.video, job.ffmpeg); } catch { /* the other test decides */ }
  const cueBounds = (list) => {
    let lo = Infinity; let hi = -Infinity;
    for (let i = 0; i < list.length; i++) { if (list[i].start < lo) lo = list[i].start; if (list[i].end > hi) hi = list[i].end; }
    return { lo, hi };
  };
  if (quick && !tm) { // nothing to compare with yet: it has to be about as long as the video
    const bnd = cueBounds(ex.cues);
    const first = bnd.lo / 1000; const end = bnd.hi / 1000;
    if (end > job.duration + 120 || end < job.duration * 0.6 || first > job.duration * 0.4) return { lang, why: `its lines run from ${min(first * 1000)} to ${min(end * 1000)}, the video is ${min(job.duration * 1000)} long` };
  } else if (!tm && !loud) return { lang, later: true, why: 'the video could not be read to compare the timing' };
  let cues = tm ? tm.timed : ex.cues;
  const cb = cueBounds(cues);
  const lastLine = cb.hi;
  let sp = loud ? speech.fit(cues, loud, ref.cues) : null;
  if (sp && tm && speech.score(ex.cues, loud) > speech.score(sp.cues, loud)) sp = speech.fit(ex.cues, loud, ref.cues);
  if (tm && tm.r.coverage < (ref.kind === 'subtitles' ? 0.8 : 0.7)) return { lang, why: `it covers only ${Math.round(tm.r.coverage * 100)}% of the video (${min(cb.lo)} to ${min(lastLine)} of ${min(job.duration * 1000)})` };
  const fits = quick && !tm ? true : ref.kind === 'subtitles' ? (!!tm && F.verdict(tm.r, ref, 2, { name: path.basename(file), exact: true }, job) != null && !(sp && sp.bad))
    : !!(sp && !sp.bad && sp.height >= 0.15);
  const numbers = { hits: tm && tm.r.hits, lift: tm && tm.r.lift, match: tm && tm.r.matchAfter, speech: sp && sp.height };
  if (!fits) return { lang, why: 'its lines don\'t come when people talk in this video: probably another episode or another cut', numbers };
  if (sp && sp.cues) cues = sp.cues;
  // How far it was moved, from the first and the last line.
  const at = (c, i) => c[i < 0 ? c.length + i : i].start; const byStart = (c) => [...c].sort((a, b) => a.start - b.start);
  const was = byStart(ex.cues); const now = byStart(cues); const a = at(now, 0) - at(was, 0); const b = at(now, -1) - at(was, -1);
  if (Math.abs(b - a) > 1500) notes.push(`it drifted, corrected from ${(a / 1000).toFixed(1)} s at the start to ${(b / 1000).toFixed(1)} s at the end`);
  else if (Math.abs(a) > 300) notes.push(`moved ${Math.abs(a / 1000).toFixed(1)} s ${a > 0 ? 'later' : 'earlier'}`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(`${out}.part`, z.toSrt(cues), 'utf8'); fs.renameSync(`${out}.part`, out);
  return { ok: true, lang, lines: cues.length, note: notes.join('; '), numbers };
}

// ------------------------------------------------------------------ in the server
class Dropped {
  constructor(cfg, lib, jobs) {
    this.cfg = cfg; this.lib = lib; this.jobs = jobs; this.subfetch = null;
    this.file = path.join(cfg.dataDir, 'subs-dropped.json'); this.dir = path.join(cfg.dataDir, 'subs-user');
    const st = readJson(this.file, null);
    this.firstRun = !st;
    // known: files that aren't yours to check, "size|time". files: yours, with what was found.
    this.known = (st && st.known) || {}; this.files = (st && st.files) || {};
    this.pending = new Map(); // path -> { sig, since, sweep }
    this.parts = new Map(); // "<name>.srt" -> when its ".part" was seen
    this.retry = new Map(); // file -> when to compare it with the voices again
    this._logCache = new Map(); // filename -> { mtime, text }
    this.child = null;
    this.index(); this.busy = false;
  }

  index() {
    this.byVideo = new Map();
    for (const [file, r] of Object.entries(this.files)) if (r.status === 'used') for (const b of r.videos) { if (!this.byVideo.has(b)) this.byVideo.set(b, []); this.byVideo.get(b).push({ file, ...r }); }
    this.lower = new Set(Object.entries(this.files).filter(([, r]) => r.status === 'used').map(([p]) => p.toLowerCase()));
  }
  save() {
    this.index();
    const put = (f, t) => { fs.writeFileSync(`${f}.tmp`, t); fs.renameSync(`${f}.tmp`, f); };
    try {
      put(this.file, JSON.stringify({ known: this.known, files: this.files }));
      const word = { used: 'USED', refused: 'NOT USED', unsure: 'NOT SURE WHICH VIDEO' };
      const rows = Object.entries(this.files).sort((a, b) => b[1].at - a[1].at).map(([f, r]) => `${new Date(r.at).toLocaleString('en-US')} | ${word[r.status]} | ${path.basename(f)}${r.status === 'used' ? ` -> ${langLabel(r.lang)} for ${path.basename(r.videos[0])}` : ''}${r.why || r.note ? ` | ${r.why || r.note}` : ''}${r.unheard ? ' | not compared with the voices yet' : ''} | ${path.dirname(f)}`);
      put(path.join(this.cfg.dataDir, 'subs-dropped-report.txt'), `Subtitle files you added, newest first\n\n${rows.join('\n')}\n`);
    } catch (e) { console.error(`[your subtitles] save failed: ${e.message}`); }
  }
  _dropFile(p) {
    const rec = this.files[p];
    if (!rec) return;
    if (rec.copy) { try { fs.unlinkSync(rec.copy); } catch { /* */ } }
    delete this.files[p];
  }
  _killChild(child) {
    if (!child) return;
    if (process.platform === 'win32' && child.pid) { try { spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch { /* */ } }
    try { child.kill(); } catch { /* */ }
  }
  stop() { this._killChild(this.child); this.child = null; }

  /** One of your files (used or not)? The menu doesn't list it itself, and no tool here changes it. */
  isYours(file) { return this.lower.has(path.resolve(file).toLowerCase()); }
  /** Your subtitles for a video: [{ path, lang, original }], the newest per language. */
  tracks(f) {
    const list = (this.byVideo.get(baseOf(path.resolve(f.path))) || []).sort((a, b) => b.at - a.at); const out = [];
    for (const r of list) if (!out.some((x) => x.lang === r.lang) && fs.existsSync(r.copy) && fs.existsSync(r.file)) out.push({ path: r.copy, lang: r.lang, original: r.file });
    return out;
  }

  start(subfetch) {
    this.subfetch = subfetch;
    this.lib.onSubtitle = (p) => this.saw(p);
    setTimeout(() => this.sweep().catch((e) => console.error(`[your subtitles] ${e.message}`)), 60e3).unref();
    setInterval(() => this.sweep().catch((e) => console.error(`[your subtitles] ${e.message}`)), 30 * 60e3).unref();
    setInterval(() => this.tick().catch((e) => { this.busy = false; console.error(`[your subtitles] ${e.stack || e.message}`); }), 2e3).unref();
  }

  saw(file, sweep = false) {
    if (/\.part$/i.test(file)) { const to = file.slice(0, -5); if (OWN_NAME.test(to)) this.parts.set(to.toLowerCase(), Date.now()); return; }
    if (SUB.test(file) && !this.pending.has(file)) this.pending.set(file, { sig: '', since: Date.now(), sweep });
  }

  /** Files that came while Home Stream was off, or that the watcher missed; and yours that are gone. */
  async sweep() {
    const roots = new Set(this.cfg.mediaDirs.map((d) => path.resolve(d).toLowerCase())); const dirs = new Set();
    for (const f of Object.values(this.lib.db.files)) {
      const d = path.dirname(f.path); dirs.add(d);
      const up = path.dirname(d); if (!roots.has(d.toLowerCase()) && !roots.has(up.toLowerCase())) dirs.add(up);
    }
    const first = this.firstRun; let changed = first;
    const look = async (dir, deep) => {
      let list = []; try { list = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const e of list) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { if (deep < 2 && (deep || /^(subs|subtitles)$/i.test(e.name))) await look(p, deep + 1); continue; }
        if (!SUB.test(e.name)) continue;
        let sig; try { sig = sigOf(await fs.promises.stat(p)); } catch { continue; }
        if (first) this.known[p] = sig; else if (this.known[p] !== sig && !(this.files[p] && this.files[p].sig === sig)) this.saw(p, true);
      }
    };
    for (const d of dirs) await look(d, 0);
    for (const p of Object.keys(this.files)) {
      try { await fs.promises.access(p); } catch (e) { if (e.code === 'ENOENT') { this._dropFile(p); changed = true; console.log(`[your subtitles] ${path.basename(p)} is gone; not shown any more`); } continue; }
      // No video matched: the video may have come since.
      if (this.files[p].status === 'unsure' && Date.now() - this.files[p].at < DAY) this.saw(p, true);
    }
    if (first) { this.firstRun = false; console.log(`[your subtitles] on: ${Object.keys(this.known).length} subtitle files beside videos were already there`); }
    if (changed) this.save();
  }

  /** Written by Home Stream or one of its tools? (Caches log contents by mtime to avoid blocking readFileSync per file.) */
  async _logContains(name, needle) {
    const p = path.join(this.cfg.dataDir, name);
    try {
      const st = await fs.promises.stat(p);
      let c = this._logCache.get(name);
      if (!c || c.mtime !== st.mtimeMs) {
        c = { mtime: st.mtimeMs, text: (await fs.promises.readFile(p, 'utf8')).toLowerCase() };
        this._logCache.set(name, c);
      }
      return c.text.includes(needle);
    } catch { return false; }
  }
  async ours(file, sweep) {
    if (!OWN_NAME.test(file) || this.isYours(file)) return false;
    if (Date.now() - (this.parts.get(file.toLowerCase()) || 0) < 10 * 60e3) return true;
    if (!sweep) return false;
    // shortcut: changes made while Home Stream was off are told apart by name and records only. If one is taken for yours by
    // mistake, it is only checked and shown; nothing is lost.
    if (this.known[file]) return true;
    const base = baseOf(file).replace(/\.(zh|en|ko)$/, ''); const lang = file.toLowerCase().match(OWN_NAME)[1];
    const f = Object.values(this.lib.db.files).find((x) => baseOf(path.resolve(x.path)) === base);
    const rec = f && this.subfetch && (this.subfetch.state.files[f.id] || {})[lang];
    return !!(rec && rec.status === 'ok');
  }

  async tick() {
    if (this.busy || this.firstRun) return;
    const unheard = this.cfg.directOnly || this.jobs.streamingRecently() ? null : Object.keys(this.files).find((p) => this.files[p].unheard && (this.retry.get(p) || 0) < Date.now());
    if (!this.pending.size && !unheard) return;
    this.busy = true;
    try {
      for (const [file, p] of [...this.pending]) {
        let sig; try { const st = await fs.promises.stat(file); if (!st.isFile()) { this.pending.delete(file); continue; } sig = sigOf(st); } catch {
          this.pending.delete(file);
          if (this.files[file]) { this._dropFile(file); this.save(); console.log(`[your subtitles] ${path.basename(file)} is gone; not shown any more`); }
          continue;
        }
        if (sig !== p.sig) { p.sig = sig; p.since = Date.now(); continue; }
        if (Date.now() - p.since < QUIET || (p.later || 0) > Date.now()) continue;
        const old = this.files[file];
        if (this.known[file] === sig || (old && old.sig === sig && old.status !== 'unsure')) { this.pending.delete(file); continue; }
        if (await this.ours(file, p.sweep)) { this.known[file] = sig; this.pending.delete(file); this.save(); continue; }
        const done = await this.take(file, sig);
        if (done) this.pending.delete(file); else { p.tries = (p.tries || 0) + 1; p.later = Date.now() + 10e3; }
      }
      // Shown already; compared with the voices once nothing plays.
      if (unheard && this.files[unheard] && !this.pending.has(unheard)) { this.retry.set(unheard, Date.now() + 2 * 60e3); await this.take(unheard, this.files[unheard].sig, true); }
    } finally { this.busy = false; }
  }

  /** The video a file belongs to: { videos } or { why }. Never a guess: several possible ones are reported instead. */
  match(file) {
    const F = require('./subfetch'); let dir = path.dirname(path.resolve(file)); let stem = path.basename(file).replace(SUB, '');
    const under = path.dirname(dir);
    if (/^(subs|subtitles)$/i.test(path.basename(dir))) dir = under; else if (/^(subs|subtitles)$/i.test(path.basename(under))) { stem = `${path.basename(dir)}.${stem}`; dir = path.dirname(under); }
    const all = Object.values(this.lib.db.files).filter((f) => f.probe && f.itemKey); const at = dir.toLowerCase(); const low = stem.toLowerCase();
    const here = all.filter((f) => path.dirname(path.resolve(f.path)).toLowerCase() === at);
    const name = (f) => path.basename(f.path, path.extname(f.path)).toLowerCase();
    const same = here.filter((f) => low === name(f) || (low.startsWith(name(f)) && /[^a-z0-9]/i.test(low[name(f).length])));
    if (same.length) { const n = Math.max(...same.map((f) => name(f).length)); return { videos: same.filter((f) => name(f).length === n) }; }
    const pool = here.length ? here : all.filter((f) => path.resolve(f.path).toLowerCase().startsWith(at + path.sep));
    if (!pool.length) return { why: 'there is no video in this folder' };
    const one = (list) => list.length > 0 && new Set(list.map((f) => baseOf(f.path))).size === 1;
    const title = (f) => ((this.lib.db.items[f.itemKey] || {}).title) || (f.parsed && f.parsed.title) || '';
    const byTitle = (list) => { const t = list.filter((f) => F.showMatch({ name: stem }, { names: [title(f), f.parsed && f.parsed.title].filter(Boolean) }) > 0); return t.length ? t : list; };
    const eps = pool.filter((f) => f.parsed && f.parsed.type === 'episode'); const ep = F.epOf(stem.replace(/(^|[^\d])(\d{1,2})x(\d{2,3})(?!\d)/i, '$1S$2E$3'));
    if (eps.length && ep) {
      const n = (f) => Number(f.parsed.absEpisode || 0);
      let hit = byTitle(eps.filter((f) => (ep.s != null ? f.parsed.season === ep.s && f.parsed.episode === ep.e : f.parsed.episode === ep.e || n(f) === ep.e)));
      if (!hit.length && ep.s != null) { // two episodes in one file: "S07E19E20"
        hit = byTitle(eps.filter((f) => { const m = path.basename(f.path).match(/S(\d{1,2})E(\d{1,3})((?:-?E\d{1,3})+)/i); return m && +m[1] === ep.s && m[3].split(/-?E/i).some((x) => +x === ep.e); }));
      }
      if (one(hit)) return { videos: hit };
      return { why: hit.length ? `it fits ${new Set(hit.map((f) => baseOf(f.path))).size} videos here; give it the same name as its video` : `no video here is ${ep.s != null ? `season ${ep.s} ` : ''}episode ${ep.e}` };
    }
    if (one(pool)) return { videos: pool };
    const films = pool.filter((f) => F.showMatch({ name: stem }, { names: [title(f)].filter(Boolean) }) > 0);
    if (one(films)) return { videos: films };
    return { why: 'there are several videos here; give it the same name as its video' };
  }

  /** Two steps: at once against the video's own subtitles, and (full) against its voices when nothing plays. */
  async take(file, sig, full = false) {
    const set = (r) => { this.files[file] = { sig, at: Date.now(), ...r }; delete this.known[file]; this.save(); console.log(`[your subtitles] ${path.basename(file)}: ${r.status === 'used' ? `${langLabel(r.lang)} for ${path.basename(r.videos[0])}${r.note ? ` (${r.note})` : ''}` : `not used, ${r.why}`}`); return true; };
    const m = this.match(file);
    if (m.why) { const old = this.files[file]; return old && old.sig === sig && old.why === m.why ? true : set({ status: 'unsure', why: m.why }); }
    const f = m.videos[0]; const n = this.subfetch.needs(f, null);
    const p = this.pending.get(file) || {};
    // The video's own subtitles come first: they are what it is compared with. Not waited for while something plays.
    if (!n.refsReady && (full || ((p.tries || 0) < 6 && !this.jobs.streamingRecently()))) return false;
    const jobFile = path.join(this.dir, `${crypto.createHash('sha1').update(file.toLowerCase()).digest('hex').slice(0, 16)}.job.json`); const out = jobFile.replace('.job.json', '.srt');
    fs.mkdirSync(this.dir, { recursive: true });
    const item = this.lib.item(f.itemKey) || {};
    const parsed = f.parsed || {};
    const job = {
      video: f.path, ffmpeg: this.cfg.ffmpegPath, duration: (f.probe && f.probe.duration) || 0,
      kind: parsed.type === 'episode' ? 'episode' : 'movie', title: (item.meta && item.meta.title) || item.title || parsed.title || '',
      refs: n.refs.filter((x) => !path.resolve(x.path).startsWith(path.resolve(this.dir))),
    };
    fs.writeFileSync(jobFile, JSON.stringify({ file, out, quick: !full, job }));
    const r = await new Promise((resolve) => {
      let o = ''; let e = ''; let stopped = false;
      const child = spawn(process.execPath, [__filename, '--check', jobFile], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      this.child = child;
      try { os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW); } catch { /* */ }
      child.stdout.on('data', (d) => { o += d; }); child.stderr.on('data', (d) => { e = (e + d).slice(-1000); });
      const watch = setInterval(() => { if (full && this.jobs.streamingRecently()) { stopped = true; this._killChild(child); } }, 5000);
      const limit = setTimeout(() => this._killChild(child), 15 * 60e3);
      child.on('error', (x) => { e += x.message; });
      child.on('close', () => { clearInterval(watch); clearTimeout(limit); if (this.child === child) this.child = null; if (stopped) return resolve({ later: true }); try { resolve(JSON.parse(o.trim().split('\n').pop())); } catch { resolve({ later: true, why: `the check stopped: ${e.trim().split('\n').pop() || 'no answer'}` }); } });
    });
    try { fs.unlinkSync(jobFile); } catch { /* */ }
    if (full && r.later) { // couldn't be compared: what the first step found stays
      const old = this.files[file]; if (r.why && old && (old.tries = (old.tries || 0) + 1) >= 5) { delete old.unheard; old.note = [old.note, `the voices could not be compared: ${r.why}`].filter(Boolean).join('; '); this.save(); }
      return false;
    }
    if (r.later) { if (r.why && (p.tries || 0) >= 5) return set({ status: 'refused', why: r.why }); return false; }
    if (!r.ok) return set({ status: 'refused', lang: r.lang, why: r.why, numbers: r.numbers });
    return set({ status: 'used', lang: r.lang, videos: m.videos.map((x) => baseOf(path.resolve(x.path))), copy: out, unheard: !full || undefined, note: r.note, lines: r.lines, numbers: r.numbers });
  }
}

/** For timing tools scanning the library: true for user-dropped files handled by lib/dropped.js. */
let yours = null;
function isUserFile(file, dataDir = path.join(__dirname, '..', 'data')) {
  if (!yours) yours = new Set(Object.keys(readJson(path.join(dataDir, 'subs-dropped.json'), {}).files || {}).map((p) => p.toLowerCase()));
  return yours.has(path.resolve(file).toLowerCase());
}

module.exports = { Dropped, check, decodeAny, languageOf, isUserFile };

if (require.main === module) (async () => {
  // Runs during a game too (seconds of one core, at low priority); while a video plays the server ends it (take()).
  console.log(JSON.stringify(await check(JSON.parse(fs.readFileSync(process.argv[3], 'utf8')))));
  process.exit(0);
})().catch((e) => { console.error(e.stack || e.message); process.exit(1); });
