#!/usr/bin/env node
'use strict';
// Unified subtitle finder, pre-fetcher, and background manager for Home Stream (Chinese, English, and Korean).
// Combines the former lib/subfetch.js, tools/subs-fetch.js, and tools/subs-prefetch.js into a single module:
//   - Imported by server.js (`SubFetch`): scans the library in the background, one video at a time and never while
//     something plays, spawning this same file as a low-priority child process (`--job`) so the server never waits on it.
//   - CLI single-video mode:
//       node lib/subfetch.js --video FILE [--want zh,en,ko] [--title T] [--season S --episode E | --year Y]
//            [--ref SUBS] [--query WORDS] [--imdb tt...] [--tmdb ID] [--dry] [--overwrite]
//   - CLI pre-fetch mode (for torrents still downloading, saved to data/subs-prefetch/):
//       node lib/subfetch.js --prefetch "<folder>" [--only TEXT]
//
// Sources (in order): data/subs-prefetch (cached), Xunlei, YTS-Subs (films), SubDL (movies, episodes & full-season
// packs using "subdlApiKey" in config.json), Subf2m (movies, TV seasons & anime), Anissia (Korean anime fansubs),
// Gestdown (TV shows), and OpenSubtitles legacy REST (180/day cap, IMDb + query fallback).
// Every candidate is timed to the video's speech-aligned subtitles (or audio), verified against voice loudness
// (tools/subs-speech.js), and cross-aligned with the partner language for crisp dual-subtitle display.

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { spawn } = require('child_process');

// Lazy-loaded helpers so `require('./lib/subfetch')` in server.js stays fast and lightweight.
let _z = null;
let _speech = null;
const getZ = () => (_z || (_z = require('../tools/subs-zh')));
const getSpeech = () => (_speech || (_speech = require('../tools/subs-speech')));

const ROOT = path.join(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const DAY = 864e5;
const NAMES = { zh: 'Chinese', en: 'English', ko: 'Korean' };
const RETRY = { later: 12 * 3600e3, ok: DAY / 2, exists: DAY / 2, /* only asked when the file is gone again, such as one that turned out wrong */ none: 14 * DAY, poor: 14 * DAY, error: 2 * 3600e3, 'no-ref': 12 * 3600e3 };
const HANS = /[这们说为个么来时会对没过还经发头问样认语话请现实应该让觉当开体员关机从热爱谢东车门间]/g;
const HANT = /[這們說為個麼來時會對沒過還經發頭問樣認語話請現實應該讓覺當開體員關機從熱愛謝東車門間]/g;
const TRAD_HINT = /hant|\b(tw|hk|tc|cht|big5)\b|traditional|繁|正體/i;
const SIMP_HINT = /hans|\b(cn|sc|chs|gb)\b|simplified|简/i;
// Raised when the bar or source set changes: videos that found nothing under an older bar are tried again.
// 2 (Dec 8 2026): movies kept on a close fit when the name says it's that film; season and fansub-style searches.
// 3 (Dec 8 2026): names of other shows skipped, season-aware numbers, episode titles, alternate titles, whole-episode check.
// 4 (Dec 15 2026): YTS-Subs added as a source for films (Korean above all).
// 5 (Dec 15 2026): SubDL added as a source for films, episodes and full-season packs.
// 6 (Dec 15 2026): Subf2m, Anissia (Korean anime), Gestdown (TV) and OpenSubtitles query fallback added; commentary ref fix.
const BAR = 6;
const CN_NUM = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pad = (n) => String(n).padStart(2, '0');

const API = process.env.SUBS_FETCH_API || 'https://api-shoulei-ssl.xunlei.com/oracle/subtitle';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const KANA = /[぀-ヿ]/;
const HANGUL = /[가-힣]/;
const KO_CREDIT = /https?:|www\.|blog\.|\.(com|net|kr)\b|자막\s*(제작|수정|:)|번역\s*[:：]|싱크\s*[:：]/i;
const EN_WORDS = /\b(the|you|and|to|is|it|that|what|this|i'm|don't|we|me|my|your|of|in|a)\b/i;
const MAX_TRIES = 10;

const OS_API = 'https://rest.opensubtitles.org/search';
const OS_LANG = { zh: ['chi', '简体'], en: ['eng', '英语'], ko: ['kor', '韩语'] };
const OS_DAY = Number(process.env.HS_OS_DAY) || 180;
const OS_COUNT = path.join(DATA_DIR, 'subs-os-day.json');
const OS_BLOCKED = path.join(DATA_DIR, 'os-blocked-until.txt');

const YTS = 'https://yts-subs.com';
const YTS_LANG = { zh: ['Chinese', '中文'], en: ['English', '英语'], ko: ['Korean', '韩语'] };

const SUBDL_API = 'https://api.subdl.com/api/v1/subtitles';
const SUBDL_DL = 'https://dl.subdl.com';
const SUBDL_LANG = { zh: ['ZH', '中文'], en: ['EN', '英语'], ko: ['KO', '韩语'] };
const SUBDL_CACHE = path.join(DATA_DIR, 'subdl-cache');
// SubDL's machine translations ("subdl-ai"). None is installed until AI_OK exists; until then passing ones from five shows go
// into AI_SAMPLE to be read first. AI_LIST: those installed, by file name (a video's id changes when its MKV becomes an MP4).
const AI_OK = path.join(DATA_DIR, 'subdl-ai-ok.txt');
const AI_SAMPLE = path.join(DATA_DIR, 'subdl-ai-sample.txt');
const AI_LIST = path.join(DATA_DIR, 'subdl-ai.json');
const AI_HELD = 'a machine-translated one is on SubDL, held until it is approved';
const SUBDL_FULL = path.join(DATA_DIR, 'subdl-full-day.txt'); // the day (UTC) its 50 free downloads ran out

const PACK_CACHE = path.join(DATA_DIR, 'sub-pack-cache');
const ORDINALS = ['', 'first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth', 'eleventh', 'twelfth', 'thirteenth', 'fourteenth', 'fifteenth'];
const SUBF2M = 'https://subf2m.co';
const SUBF2M_LANG = { ko: ['korean', '韩语'], zh: ['chinese-bg-code', '中文', 'big-5-code'], en: ['english', '英语'] };
const ANISSIA_API = 'https://api.anissia.net';
const GESTDOWN_API = 'https://api.gestdown.info';
const GESTDOWN_LANG = { en: ['English', '英语'], zh: ['Chinese', '中文'], ko: ['Korean', '韩语'] };

const isPublicHttps = (raw) => {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!h || h === 'localhost' || h.endsWith('.local') || h === '::1') return false;
    if (/^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|fc|fd|fe80:)/i.test(h)) return false;
    return true;
  } catch { return false; }
};
// ==================================================================
let lastReq = 0;
async function get(url, { json = false, max = 6 << 20 } = {}) {
  let err;
  for (let attempt = 0; attempt < 3; attempt++) {
    const wait = lastReq + 400 + attempt * 1500 - Date.now();
    if (wait > 0) await sleep(wait);
    lastReq = Date.now();
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 20000);
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: ctl.signal });
      if (res.status === 404) throw Object.assign(new Error('HTTP 404'), { permanent: true });
      if (res.status === 403) throw Object.assign(new Error('HTTP 403'), { permanent: true, forbidden: true });
      if (res.status === 429) throw Object.assign(new Error('HTTP 429'), { later: true });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const cl = Number(res.headers.get('content-length') || 0);
      if (cl > max) throw Object.assign(new Error('too big'), { permanent: true });
      const chunks = []; let total = 0;
      if (res.body && res.body.getReader) {
        const reader = res.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > max) { reader.cancel().catch(() => {}); throw Object.assign(new Error('too big'), { permanent: true }); }
          chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
        }
      } else {
        const ab = Buffer.from(await res.arrayBuffer());
        if (ab.length > max) throw Object.assign(new Error('too big'), { permanent: true });
        chunks.push(ab);
      }
      const buf = Buffer.concat(chunks);
      return json ? JSON.parse(buf.toString('utf8')) : buf;
    } catch (e) {
      err = e;
      if (e.permanent) break;
    } finally { clearTimeout(timer); }
  }
  throw err;
}

const readCacheJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } };
const writeCacheJson = (file, obj) => { try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(`${file}.tmp`, JSON.stringify(obj)); fs.renameSync(`${file}.tmp`, file); } catch { /* ignore */ } };

async function search(words) {
  const r = await get(`${API}?name=${encodeURIComponent(words)}`, { json: true });
  if (!r || r.code !== 0) throw new Error(`search answered code ${r && r.code}`);
  return Array.isArray(r.data) ? r.data : [];
}

const osUsed = () => { try { const j = JSON.parse(fs.readFileSync(OS_COUNT, 'utf8')); return j.day === new Date().toISOString().slice(0, 10) ? j.n : 0; } catch { return 0; } };
const osBlockedUntil = () => { try { return Number(fs.readFileSync(OS_BLOCKED, 'utf8').trim()) || 0; } catch { return 0; } };
const markOsBlocked = () => { try { fs.writeFileSync(OS_BLOCKED, String(Date.now() + 6 * 3600e3)); } catch { /* */ } };
/** OpenSubtitles' files for this film or episode (by IMDb number, with query fallback), machine translations left out. */
async function searchOS(job, lang) {
  if (Date.now() < osBlockedUntil()) return [];
  const ms = (t) => { const p = String(t || '').split(':').map(Number); return p.length === 3 && p.every(Number.isFinite) ? (p[0] * 3600 + p[1] * 60 + p[2]) * 1000 : 0; };
  const map = (r, exact) => (Array.isArray(r) ? r : []).filter((s) => s.SubDownloadLink && s.SubSumCD === '1' && s.SubBad !== '1' && s.SubForeignPartsOnly !== '1' && s.SubAutoTranslation !== '1')
    .map((s) => ({ name: s.SubFileName, url: s.SubDownloadLink, ext: s.SubFormat, duration: ms(s.SubLastTS), languages: [OS_LANG[lang][1]], source: 'OpenSubtitles', exact }));
  let out = [];
  try {
    if (job.imdbId) {
      const id = String(job.imdbId).replace(/\D/g, '');
      const r = await get(`${OS_API}/${job.kind === 'episode' ? `episode-${job.episode}/imdbid-${id}/season-${job.season}` : `imdbid-${id}`}/sublanguageid-${OS_LANG[lang][0]}`, { json: true });
      out = map(r, true);
    }
    if (!out.length && job.title) {
      const q = job.kind === 'episode' ? `${job.title} S${pad(job.season)}E${pad(job.episode)}` : job.title;
      const r = await get(`${OS_API}/query-${encodeURIComponent(q)}/sublanguageid-${OS_LANG[lang][0]}`, { json: true });
      out = map(r, false);
    }
  } catch (e) {
    if (e && e.forbidden) { markOsBlocked(); return []; }
    if (!out.length) throw e;
  }
  return out;
}

/** YTS-Subs' files for a film (by its IMDb number): those made for YTS/YIFY releases and others. */
async function searchYTS(job, lang) {
  if (job.kind !== 'movie' || !job.imdbId) return [];
  const id = `tt${String(job.imdbId).replace(/\D/g, '').padStart(7, '0')}`;
  let html; try { html = (await get(`${YTS}/movie-imdb/${id}`)).toString('utf8'); } catch (e) { if (e.permanent) return []; throw e; }
  return [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map((m) => m[1]).filter((r) => (r.match(/sub-lang">([^<]+)/) || [])[1] === YTS_LANG[lang][0])
    .map((r) => { const a = r.match(/href="(\/subtitles\/[^"]+)"[^>]*>\s*(?:<span[^>]*>[^<]*<\/span>)?\s*([^<]*)</); return a && { name: a[2].trim() || a[1], url: YTS + a[1], ext: 'srt', languages: [YTS_LANG[lang][1]], source: 'YTS-Subs', exact: true }; })
    .filter(Boolean);
}

let cachedSubdlKey = null;
function subdlKey() {
  if (cachedSubdlKey !== null) return cachedSubdlKey;
  if (process.env.SUBDL_API_KEY) return (cachedSubdlKey = process.env.SUBDL_API_KEY.trim());
  try { cachedSubdlKey = String(JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, '')).subdlApiKey || '').trim(); } catch { cachedSubdlKey = ''; }
  return cachedSubdlKey;
}

/** SubDL's files for a film or episode (by IMDb/TMDB number, including full-season packs). */
async function searchSubDL(job, lang) {
  const key = subdlKey();
  if (!key || !SUBDL_LANG[lang]) return [];
  const query = async (params) => {
    const u = new URL(SUBDL_API);
    u.searchParams.set('api_key', key);
    u.searchParams.set('languages', SUBDL_LANG[lang][0]);
    u.searchParams.set('type', job.kind === 'episode' ? 'tv' : 'movie');
    u.searchParams.set('subs_per_page', '30');
    for (const [k, v] of Object.entries(params)) if (v != null && v !== '') u.searchParams.set(k, String(v));
    const r = await get(u.toString(), { json: true });
    if (r && r.status === false && /limit|rate|quota/i.test(String(r.error || ''))) throw Object.assign(new Error(r.error), { later: true });
    return Array.isArray(r && r.subtitles) ? r.subtitles : [];
  };
  const imdb = job.imdbId ? `tt${String(job.imdbId).replace(/\D/g, '').padStart(7, '0')}` : null;
  const se = job.kind === 'episode' ? { season_number: job.season, episode_number: job.episode } : {};
  let list = [];
  if (imdb) list = await query({ imdb_id: imdb, ...se });
  if (!list.length && job.tmdbId) list = await query({ tmdb_id: job.tmdbId, ...se });
  if (!list.length && job.kind === 'episode' && job.absolute && job.absolute !== job.episode) {
    const idParam = imdb ? { imdb_id: imdb } : job.tmdbId ? { tmdb_id: job.tmdbId } : null;
    if (idParam) list = await query({ ...idParam, season_number: 1, episode_number: job.absolute });
  }
  return list.filter((s) => s && s.url).map((s) => {
    const rawUrl = String(s.url).split('?')[0];
    const cleanUrl = rawUrl.startsWith('http') ? rawUrl : `${SUBDL_DL}${rawUrl.startsWith('/') ? '' : '/'}${rawUrl}`;
    const name = String(s.release_name || s.name || path.basename(rawUrl)).trim();
    return { name, url: cleanUrl, ext: 'srt', languages: [SUBDL_LANG[lang][1]], source: 'SubDL', ai: /^subdl ai$/i.test(String(s.author || '').trim()), exact: true, fullSeason: !!s.full_season, hi: !!s.hi };
  });
}

function subf2mSeasonOf(text) {
  const t = String(text || '').toLowerCase();
  for (let i = 1; i < ORDINALS.length; i++) if (new RegExp(`\\b${ORDINALS[i]}[\\s-]+season\\b`, 'i').test(t)) return i;
  const m = t.match(/\bseason[\s-]+(\d{1,2})\b/i) || t.match(/\b(\d{1,2})(?:st|nd|rd|th)[\s-]+season\b/i) || t.match(/\bs(\d{1,2})\b/i);
  return m ? +m[1] : null;
}

/** Subf2m's files for movies, TV seasons (including full-season packs) and anime. */
async function searchSubf2m(job, lang) {
  if (!SUBF2M_LANG[lang] || !job.title) return [];
  const slugCacheFile = path.join(PACK_CACHE, 'subf2m-slugs.json');
  const slugCache = readCacheJson(slugCacheFile);
  const cacheKey = `${job.kind}|${job.imdbId || job.title.toLowerCase()}|${job.season || 0}|${job.year || 0}`;
  let slugs = slugCache[cacheKey];
  if (!Array.isArray(slugs)) {
    const queries = job.kind === 'episode'
      ? [ORDINALS[job.season] && `${job.title} ${ORDINALS[job.season]} season`, `${job.title} season ${job.season}`, job.title].filter(Boolean)
      : [job.title];
    const hits = new Map();
    for (const q of [...new Set(queries)]) {
      let html = '';
      try { html = (await get(`${SUBF2M}/subtitles/searchbytitle?query=${encodeURIComponent(q)}`)).toString('utf8'); } catch { continue; }
      for (const m of html.matchAll(/<div class="title">\s*<a href="(\/subtitles\/[^"]+)">([^<]+)<\/a>/gi)) {
        const slug = m[1]; const label = m[2].replace(/&#39;/g, "'").replace(/&amp;/g, '&').trim();
        if (!hits.has(slug)) hits.set(slug, label);
      }
      if (hits.size && job.kind !== 'episode') break;
    }
    const wantImdb = job.imdbId ? `tt${String(job.imdbId).replace(/\D/g, '').padStart(7, '0')}` : null;
    const cands = [...hits.entries()].map(([slug, label]) => {
      const sm = showMatch({ name: label }, job);
      const yrM = label.match(/\((\d{4})\)\s*$/); const yr = yrM ? +yrM[1] : null;
      const se = subf2mSeasonOf(`${slug} ${label}`);
      let score = sm * 50 + similarity(label, job.names || [job.title]) * 30;
      if (job.kind === 'episode') {
        if (se === job.season) score += 80;
        else if (se == null && job.season === 1) score += 40;
        else if (se != null && se !== job.season) score -= 120;
      } else if (job.year && yr) {
        score += Math.abs(yr - job.year) <= 1 ? 50 : -80;
      }
      return { slug, label, se, score };
    }).filter((x) => x.score > 20).sort((a, b) => b.score - a.score);
    if (job.kind === 'episode' && ORDINALS[job.season] && !cands.some((x) => x.se === job.season)) {
      const baseHit = cands.find((x) => /-(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)-season$/i.test(x.slug));
      if (baseHit) {
        const derived = baseHit.slug.replace(/-(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)-season$/i, `-${ORDINALS[job.season]}-season`);
        cands.unshift({ slug: derived, label: `${job.title} Season ${job.season}`, se: job.season, score: 150 });
      }
    }
    slugs = [];
    for (const c of cands.slice(0, 3)) {
      try {
        const page = (await get(`${SUBF2M}${c.slug}`)).toString('utf8');
        const pageImdb = (page.match(/imdb\.com\/title\/(tt\d+)/i) || [])[1];
        if (wantImdb && pageImdb && pageImdb.toLowerCase() !== wantImdb.toLowerCase()) continue;
        slugs.push(c.slug);
      } catch { /* 404 or network */ }
    }
    slugCache[cacheKey] = slugs;
    writeCacheJson(slugCacheFile, slugCache);
  }
  const langSlugs = lang === 'zh' ? ['chinese-bg-code', 'big-5-code'] : [SUBF2M_LANG[lang][0]];
  const out = [];
  for (const slug of slugs) {
    for (const ls of langSlugs) {
      let html = '';
      try { html = (await get(`${SUBF2M}${slug}/${ls}`)).toString('utf8'); } catch { continue; }
      const blocks = html.split(/<li class=['"]item\b/i).slice(1);
      for (const blk of blocks) {
        const endIdx = blk.indexOf('class=\'download') >= 0 ? blk.indexOf('</li>', blk.indexOf('class=\'download')) : blk.indexOf('</li>');
        const chunk = endIdx >= 0 ? blk.slice(0, endIdx) : blk.slice(0, 2500);
        const href = (chunk.match(/href=['"](\/subtitles\/[^'"]+\/\d+)['"]/i) || [])[1];
        if (!href) continue;
        const ul = (chunk.match(/<ul class=['"]scrolllist['"]>([\s\S]*?)<\/ul>/i) || [])[1] || '';
        const rels = [...ul.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)].map((m) => m[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()).filter(Boolean);
        if (job.kind === 'episode') {
          const matchedRel = rels.find((rn) => nameMatch({ name: rn }, job) === 2);
          const epsInRels = rels.map((rn) => epOf(rn)).filter(Boolean);
          const isPack = !matchedRel && (!epsInRels.length || new Set(epsInRels.map((x) => x.e)).size > 1);
          if (!matchedRel && !isPack) continue;
          out.push({ name: matchedRel || rels[0] || path.basename(href), url: `${SUBF2M}${href}/download`, ext: 'srt', languages: [SUBF2M_LANG[lang][1]], source: 'Subf2m', exact: true, fullSeason: isPack });
        } else {
          out.push({ name: rels[0] || path.basename(href), url: `${SUBF2M}${href}/download`, ext: 'srt', languages: [SUBF2M_LANG[lang][1]], source: 'Subf2m', exact: true, fullSeason: false });
        }
      }
      if (out.length) break;
    }
    if (out.length) break;
  }
  return out;
}

/** Anissia (api.anissia.net): Korean anime fansub index -> Tistory/kakaocdn & Google Drive downloads. */
async function searchAnissia(job, lang) {
  if (lang !== 'ko') return [];
  const koName = (job.names || []).find((n) => HANGUL.test(n));
  if (!koName) return [];
  const cacheFile = path.join(PACK_CACHE, 'anissia-map.json');
  const mapCache = readCacheJson(cacheFile);
  const mapKey = `${koName}|${job.kind}|${job.season || 0}`;
  let animeNos = mapCache[mapKey];
  if (!Array.isArray(animeNos)) {
    const words = koName.replace(/[~:：\-—!！·・()\[\]]/g, ' ').trim().split(/\s+/).filter(Boolean);
    const qs = [...new Set([koName, words.slice(0, 3).join(' '), words.slice(0, 2).join(' '), words[0]].filter((x) => x && x.length >= 2))];
    const found = new Map();
    for (const q of qs) {
      try {
        const r = await get(`${ANISSIA_API}/anime/list/0?q=${encodeURIComponent(q)}`, { json: true });
        for (const it of (r && r.data && r.data.content) || []) found.set(it.animeNo, it);
      } catch { /* next */ }
      if (found.size >= 3) break;
    }
    const seasonOfKo = (s) => {
      const m = String(s).match(/(\d+)\s*기/) || String(s).match(/(\d+)(?:st|nd|rd|th)\s*season/i) || String(s).match(/season\s*(\d+)/i) || String(s).match(/\b(II|III|IV|V)\b/);
      if (!m) return null;
      const roman = { II: 2, III: 3, IV: 4, V: 5 };
      return roman[m[1]] || +m[1];
    };
    const wantPairs = cjkPairs(koName);
    const ranked = [...found.values()].map((it) => {
      const subj = String(it.subject || '');
      const pairs = cjkPairs(subj);
      let overlap = 0; for (const p of wantPairs) if (pairs.has(p)) overlap++;
      const sim = wantPairs.size ? overlap / wantPairs.size : 0;
      const se = seasonOfKo(subj);
      const isMovie = /극장판|무비|movie/i.test(subj);
      let score = sim * 100;
      if (job.kind === 'episode') {
        if (isMovie) score -= 80;
        if (se === job.season) score += 60;
        else if (se == null && job.season === 1) score += 35;
        else if (se != null && se !== job.season) score -= 90;
      } else if (isMovie) score += 50;
      return { animeNo: it.animeNo, subj, se, score };
    }).filter((x) => x.score >= 35).sort((a, b) => b.score - a.score);
    const exactSe = job.kind === 'episode' && ranked.filter((x) => x.se === job.season || (job.season === 1 && x.se == null));
    animeNos = (exactSe && exactSe.length ? exactSe : ranked).slice(0, 2).map((x) => x.animeNo);
    mapCache[mapKey] = animeNos;
    writeCacheJson(cacheFile, mapCache);
  }
  const out = [];
  const pageCache = readCacheJson(path.join(PACK_CACHE, 'anissia-pages.json'));
  let pageDirty = false;
  for (const animeNo of animeNos) {
    let caps = [];
    try {
      const r = await get(`${ANISSIA_API}/anime/caption/animeNo/${animeNo}`, { json: true });
      caps = Array.isArray(r && r.data) ? r.data : [];
    } catch { continue; }
    if (job.kind === 'episode') {
      const epRank = (c) => { const n = Number(c.episode) || 0; return (n === job.episode || n === job.absolute) ? 2 : n >= job.episode ? 1 : 0; };
      caps.sort((a, b) => epRank(b) - epRank(a));
    }
    for (const cap of caps.slice(0, 4)) {
      const site = String(cap.website || '').trim();
      if (!isPublicHttps(site)) continue;
      let links = pageCache[site];
      if (!Array.isArray(links)) {
        links = [];
        try {
          const html = (await get(site, { max: 2 << 20 })).toString('utf8');
          const raw = [...new Set([...html.matchAll(/href=["']([^"']+)["']/gi)].map((m) => m[1].replace(/&amp;/g, '&')))];
          for (const u of raw) {
            if (/blog\.kakaocdn\.net\/|tistory\.com\/attachment/i.test(u) && isPublicHttps(u)) links.push(u);
            else if (/drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]+)/i.test(u)) {
              const id = u.match(/\/file\/d\/([a-zA-Z0-9_-]+)/i)[1];
              links.push(`https://drive.google.com/uc?export=download&id=${id}`);
            } else if (/drive\.google\.com\/uc\?[^"']*id=([a-zA-Z0-9_-]+)/i.test(u)) {
              const id = u.match(/id=([a-zA-Z0-9_-]+)/i)[1];
              links.push(`https://drive.google.com/uc?export=download&id=${id}`);
            } else if (/\.(zip|smi|srt|ass|ssa)(\?|$)/i.test(u) && isPublicHttps(u)) links.push(u);
          }
        } catch { /* blog unreachable */ }
        pageCache[site] = links.slice(0, 6);
        pageDirty = true;
      }
      for (const dl of links) {
        out.push({ name: `${koName} (${cap.name || 'Anissia'} ep${cap.episode || '?'})`, url: dl, ext: 'srt', languages: ['韩语'], source: 'Anissia', exact: true, fullSeason: true });
      }
    }
  }
  if (pageDirty) writeCacheJson(path.join(PACK_CACHE, 'anissia-pages.json'), pageCache);
  return out;
}

/** Gestdown (Addic7ed API mirror) for TV episodes. */
async function searchGestdown(job, lang) {
  if (job.kind !== 'episode' || !GESTDOWN_LANG[lang] || !job.title) return [];
  const cacheFile = path.join(PACK_CACHE, 'gestdown-shows.json');
  const cache = readCacheJson(cacheFile);
  const key = job.title.toLowerCase();
  let showId = Object.hasOwn(cache, key) ? cache[key] : undefined;
  if (showId === undefined) {
    showId = null;
    try {
      const r = await get(`${GESTDOWN_API}/shows/search/${encodeURIComponent(job.title)}`, { json: true });
      const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
      const hit = ((r && r.shows) || []).find((s) => norm(s.name) === norm(job.title)) || ((r && r.shows) || [])[0];
      if (hit && norm(hit.name).includes(norm(job.title).slice(0, 6))) showId = hit.id;
    } catch { /* ignore */ }
    cache[key] = showId;
    writeCacheJson(cacheFile, cache);
  }
  if (!showId) return [];
  try {
    const r = await get(`${GESTDOWN_API}/subtitles/get/${showId}/${job.season}/${job.episode}/${GESTDOWN_LANG[lang][0]}`, { json: true });
    return ((r && r.matchingSubtitles) || []).filter((s) => s.downloadUri && s.completed !== false)
      .map((s) => ({ name: `${job.title} S${pad(job.season)}E${pad(job.episode)} ${s.version || ''}`.trim(), url: `${GESTDOWN_API}${s.downloadUri}`, ext: 'srt', languages: [GESTDOWN_LANG[lang][1]], source: 'Gestdown', exact: true }));
  } catch { return []; }
}

// ==================================================================
// Part 2: ZIP Extraction, Decoding & Candidate Scoring
// ==================================================================
const MAX_UNZIP = 20 << 20;
function listZipSubs(b) {
  const minPos = Math.max(0, b.length - 65557);
  let e = b.length - 22; while (e >= minPos && b.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < minPos) throw new Error('not a zip');
  const out = [];
  for (let p = b.readUInt32LE(e + 16), n = b.readUInt16LE(e + 10); n > 0 && p + 46 <= b.length; n--) {
    const method = b.readUInt16LE(p + 10); const size = b.readUInt32LE(p + 20); const nameLen = b.readUInt16LE(p + 28); const at = b.readUInt32LE(p + 42);
    const raw = b.subarray(p + 46, p + 46 + nameLen);
    let name = raw.toString('utf8');
    if (name.includes('\uFFFD')) name = new TextDecoder('euc-kr').decode(raw);
    p += 46 + nameLen + b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32);
    if (/(^|\/)(__MACOSX\/|\._)/i.test(name) || !/\.(srt|smi|sami|ass|ssa|vtt)$/i.test(name)) continue;
    out.push({ name, base: path.basename(name), method, size, at });
  }
  return out;
}
function extractZipEntry(b, ent) {
  const data = b.subarray(ent.at + 30 + b.readUInt16LE(ent.at + 26) + b.readUInt16LE(ent.at + 28)).subarray(0, ent.size);
  return ent.method === 8 ? zlib.inflateRawSync(data, { maxOutputLength: MAX_UNZIP }) : data;
}
/** Pick the matching subtitle file from a ZIP archive (handling TV full-season packs and multi-file movie archives). */
function unzipPick(b, job) {
  const entries = listZipSubs(b);
  if (!entries.length) throw new Error('no subtitle file in the zip');
  if (entries.length === 1) return extractZipEntry(b, entries[0]);
  if (job && job.kind === 'episode') {
    const scored = entries.map((ent) => {
      const m = nameMatch({ name: ent.base }, job);
      const ep = epOf(ent.base);
      const exactSE = ep && ep.s === job.season && ep.e === job.episode ? 20 : 0;
      const bonus = (/\.(srt|ass|ssa)$/i.test(ent.base) ? 2 : 0) - (/forced|commentary/i.test(ent.base) ? 5 : 0);
      return { ent, m, score: m * 100 + exactSE + bonus };
    }).filter((x) => x.m === 2).sort((a, b2) => b2.score - a.score);
    if (!scored.length) throw new Error('episode not found in zip pack');
    return extractZipEntry(b, scored[0].ent);
  }
  const ranked = entries.map((ent) => ({
    ent,
    score: (ent.size > 2000 ? 10 : 0) + (/\.(srt|ass|ssa)$/i.test(ent.base) ? 5 : 0) - (/forced|commentary|sample|trailer/i.test(ent.base) ? 50 : 0) - (/\b(sdh|hi)\b/i.test(ent.base) ? 2 : 0) + Math.min(5, ent.size / 20000),
  })).sort((a, b2) => b2.score - a.score);
  return extractZipEntry(b, ranked[0].ent);
}

/** A candidate's file: from the prefetch cache, pack cache, or downloaded. */
async function load(c, job) {
  if (c.file) return fs.readFileSync(c.file);
  if (c.source === 'OpenSubtitles') {
    const n = osUsed(); if (n >= OS_DAY) throw Object.assign(new Error('OpenSubtitles downloads used up for today'), { later: true });
    fs.writeFileSync(OS_COUNT, JSON.stringify({ day: new Date().toISOString().slice(0, 10), n: n + 1 }));
  }
  if (c.source === 'YTS-Subs') {
    const link = ((await get(c.url)).toString('utf8').match(/data-link="([A-Za-z0-9+/=]+)"/) || [])[1];
    if (!link) throw new Error('no download link');
    return unzipPick(await get(Buffer.from(link, 'base64').toString('utf8')), job);
  }
  if (c.source === 'SubDL') {
    const id = path.basename(String(c.url).split('?')[0]).replace(/[^a-zA-Z0-9._-]/g, '_');
    const cacheFile = c.fullSeason && id ? path.join(SUBDL_CACHE, id) : null;
    let b;
    if (cacheFile && fs.existsSync(cacheFile)) {
      b = fs.readFileSync(cacheFile);
    } else {
      const key = subdlKey();
      const dlUrl = key && !c.url.includes('api_key=') ? `${c.url}${c.url.includes('?') ? '&' : '?'}api_key=${encodeURIComponent(key)}` : c.url;
      const today = new Date().toISOString().slice(0, 10);
      let full = ''; try { full = fs.readFileSync(SUBDL_FULL, 'utf8').trim(); } catch { /* not reached yet */ }
      if (full === today) throw Object.assign(new Error('SubDL downloads used up for today'), { later: true });
      try { b = await get(dlUrl, { max: 20 << 20 }); } catch (e) { if (e.later) fs.writeFileSync(SUBDL_FULL, today); throw e; }
      if (cacheFile && b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b) {
        try { fs.mkdirSync(SUBDL_CACHE, { recursive: true }); fs.writeFileSync(`${cacheFile}.part`, b); fs.renameSync(`${cacheFile}.part`, cacheFile); } catch { /* ignore */ }
      }
    }
    if (b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b) return unzipPick(b, job);
    return b[0] === 0x1f && b[1] === 0x8b ? zlib.gunzipSync(b, { maxOutputLength: MAX_UNZIP }) : b;
  }
  if (c.source === 'Subf2m' || c.source === 'Anissia') {
    const hash = crypto.createHash('sha1').update(c.url).digest('hex').slice(0, 16);
    const cacheFile = c.fullSeason ? path.join(PACK_CACHE, `${c.source.toLowerCase()}-${hash}.bin`) : null;
    let b;
    if (cacheFile && fs.existsSync(cacheFile)) {
      b = fs.readFileSync(cacheFile);
    } else {
      b = await get(c.url, { max: 20 << 20 });
      if (cacheFile && b.length > 100 && !/^\s*<!doctype|^\s*<html/i.test(b.subarray(0, 200).toString('utf8'))) {
        try { fs.mkdirSync(PACK_CACHE, { recursive: true }); fs.writeFileSync(`${cacheFile}.part`, b); fs.renameSync(`${cacheFile}.part`, cacheFile); } catch { /* ignore */ }
      }
    }
    if (b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b) return unzipPick(b, job);
    if (b[0] === 0x1f && b[1] === 0x8b) return zlib.gunzipSync(b, { maxOutputLength: MAX_UNZIP });
    if (/^\s*<!doctype|^\s*<html/i.test(b.subarray(0, 200).toString('utf8'))) throw new Error('received HTML instead of subtitle');
    return b;
  }
  const b = await get(c.url);
  return b[0] === 0x1f && b[1] === 0x8b ? zlib.gunzipSync(b, { maxOutputLength: MAX_UNZIP }) : b;
}

/** Korean files that aren't Unicode are EUC-KR, which z.decode (made for Chinese) would misread. */
function textOf(buf, lang) {
  const d = getZ().decode(buf);
  return lang === 'ko' && !/^utf/.test(d.encoding) ? new TextDecoder('euc-kr').decode(buf) : d.text;
}

const langsOf = (c) => (Array.isArray(c.languages) ? c.languages.join('&') : String(c.languages || ''));
const isZhCand = (c) => /简体|繁体|中文|双语|中英/.test(langsOf(c));
const isEnCand = (c) => /英语|英文|english/i.test(langsOf(c));
const isKoCand = (c) => /韩|korean/i.test(langsOf(c)) || (!isZhCand(c) && !isEnCand(c) && (HANGUL.test(c.name) || /[._\s-](ko|kor|korean)[._\s-]/i.test(`${c.name} `)));
const isCand = { zh: isZhCand, ko: isKoCand, en: (c) => isEnCand(c) || (!isZhCand(c) && /^(其他|未知语言|默认|)$/.test(langsOf(c))) };

function epOf(name) {
  const n = String(name).replace(/\.(srt|ass|ssa|vtt|smi|sami)$/i, '').replace(/(19|20)\d\d(?!\d)/g, ' ').replace(/\b(1080|2160|720|480)[pi]?\b/gi, ' ');
  let m = n.match(/S(\d{1,2})[ ._-]?E(\d{1,4})(?!\d)/i);
  if (m) return { s: +m[1], e: +m[2] };
  m = n.match(/第\s*(\d{1,4})\s*[集话話]/) || n.match(/(\d{1,4})\s*[화회](?![가-힣])/) || n.match(/(?:^|[^a-z0-9])EP?\s?(\d{1,4})(?![0-9])/i)
    || n.match(/\s-\s(\d{1,4})(?:v\d)?(?=[\s[(._]|$)/) || n.match(/\[(\d{1,4})(?:v\d)?\]/) || n.match(/(?:^|[^\d.])(\d{1,3})\s*$/);
  return m ? { s: null, e: +m[1] } : null;
}

const CN_DIGIT = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
function seasonOf(name) {
  const n = String(name);
  let m = n.match(/第\s*([一二三四五六七八九十]|\d{1,2})\s*季/);
  if (m) return CN_DIGIT[m[1]] || +m[1];
  m = n.match(/(?:^|[^a-z])S(\d{1,2})(?![\dE])/i) || n.match(/시즌\s*(\d{1,2})/) || n.match(/Season\s*(\d{1,2})/i) || n.match(/(\d{1,2})(?:st|nd|rd|th)\s+Season/i);
  return m ? +m[1] : null;
}

const tokens = (s) => new Set(String(s).toLowerCase().replace(/\.(mkv|mp4|srt|ass|ssa|vtt)$/g, '').split(/[^a-z0-9一-鿿]+/).filter((t) => t.length >= 2));
function epTitleIn(c, job) {
  const words = [...tokens(job.epTitle || '')].filter((w) => w.length >= 4 && !/^(part|with|from|that|this|have|the)$/.test(w)).slice(0, 4);
  if (!words.length) return false;
  const have = [...tokens(c.name)].filter((t) => t.length >= 4);
  return words.every((w) => have.some((t) => t.startsWith(w) || w.startsWith(t)));
}

function nameMatch(c, job) {
  if (c.exact) return 2;
  if (job.kind !== 'episode') {
    const years = (String(c.name).match(/(?:^|[^\d])((?:19|20)\d\d)(?!\d)/g) || []).map((y) => +y.replace(/\D/g, ''));
    if (!years.length || !job.year) return 1;
    return years.some((y) => Math.abs(y - job.year) <= 1) ? 2 : 0;
  }
  const titled = epTitleIn(c, job);
  const ep = epOf(c.name);
  if (!ep) return titled ? 2 : 1;
  if (ep.s != null) return (ep.s === job.season && ep.e === job.episode) || (ep.s === 1 && job.absolute && ep.e === job.absolute) || titled ? 2 : 0;
  const s = seasonOf(c.name);
  if (job.absolute && job.absolute !== job.episode) {
    if (ep.e === job.absolute && (s == null || s === 1)) return 2;
    if (ep.e === job.episode) return s === job.season ? 2 : s != null ? 0 : 1;
    return titled ? 2 : 0;
  }
  if (ep.e === job.episode) return s == null || s === job.season ? 2 : 0;
  return titled ? 2 : 0;
}

const JUNK = new Set(('web webrip webdl dl bluray bdrip brrip dvdrip hdtv hdrip remux x264 x265 h264 h265 hevc avc av1 aac flac ac3 eac3 '
  + 'dts ddp atmos hdr sdr dovi chs cht chi eng jpn jap sc tc gb big5 srt ass ssa vtt track und sub subs subtitle subtitles the and '
  + 'for of a mkv mp4 avi raws raw ma10p 10bit 8bit hi10p yuv420p assx2 dual audio multi complete season episode ep part tv '
  + 'bd dvd uhd fhd 1080p 720p 2160p 4k proper repack v2 v3 www com net org nf amzn dsnp hmax cr baha bilibili b global netflix '
  + 'english chinese simplified traditional forced sdh cc default zh en jp kr').split(' '));
const latinWords = (s) => String(s).toLowerCase().replace(/\.(mkv|mp4|srt|ass|ssa|vtt)$/g, '').split(/[^a-z0-9]+/)
  .filter((t) => t.length >= 3 && !/\d/.test(t) && !JUNK.has(t));
const cjkPairs = (s) => { const h = String(s).match(/[一-鿿]+|[가-힣]+/g) || []; const out = new Set(); for (const r of h) for (let i = 0; i + 1 < r.length; i++) out.add(r.slice(i, i + 2)); return out; };

function showMatch(c, job) {
  if (c.exact) return 1;
  const names = job.names || [job.title || ''];
  const words = new Set(latinWords(c.name)); const pairs = cjkPairs(c.name);
  const enough = (have, want) => { let k = 0; for (const x of want) if (have.has(x)) k += /^[a-z]{7,}$/.test(x) ? 2 : 1; return want.size > 0 && k >= Math.min(2, want.size); };
  const hit = names.some((n) => enough(words, new Set(latinWords(n))) || enough(pairs, cjkPairs(HANGUL.test(n) ? n : String(n).split(/[\s～~：:\-—!！·・]/)[0])));
  if (hit) return 1;
  const bare = String(c.name).replace(/^\s*(\[[^\]]*\]\s*)+/, '');
  const named = latinWords(bare).length > 0 || (String(bare).match(/[一-鿿가-힣]/g) || []).length >= 5;
  return named ? -1 : 0;
}

function similarity(a, bs) {
  const A = tokens(a); let best = 0;
  for (const b of bs) {
    const B = tokens(b); let n = 0;
    for (const t of A) if (B.has(t)) n++;
    best = Math.max(best, n / Math.max(1, Math.min(A.size, B.size)));
  }
  return best;
}

function titleWordsMatch(c, job) {
  const words = [...tokens(job.epTitle || '')].filter((w) => w.length >= 4 && !/^(part|with|from|that|this|have)$/.test(w));
  if (!words.length) return true;
  const have = tokens(c.name);
  return words.some((w) => have.has(w));
}

function rank(list, lang, job, hasEnglishRef) {
  const dur = Number(job.duration) || 0;
  const names = [path.basename(job.video), ...(job.queries || [])];
  const seen = new Set();
  return list.filter((c) => {
    if (!c || !c.url || seen.has(c.url) || seen.has(`${c.name}|${c.duration}`)) return false;
    seen.add(c.url); seen.add(`${c.name}|${c.duration}`);
    if (!(lang === 'ko' ? /^(srt|ass|ssa|vtt|smi)$/i : /^(srt|ass|ssa|vtt)$/i).test(c.ext || path.extname(c.url).slice(1))) return false;
    if (!isCand[lang](c)) return false;
    const d = Number(c.duration) / 1000;
    if (dur && d > 0 && (d < 0.5 * dur || d > 1.1 * dur + 120)) return false;
    return showMatch(c, job) >= 0;
  }).map((c) => {
    const L = langsOf(c);
    let pref;
    if (lang === 'zh') {
      const bilingual = /英/.test(L);
      if (/简体/.test(L)) pref = bilingual ? (hasEnglishRef ? 36 : 28) : /日/.test(L) ? 22 : 30;
      else pref = bilingual ? (hasEnglishRef ? 20 : 16) : /日/.test(L) ? 12 : 15;
    } else if (lang === 'ko') pref = /^(韩语|韩文|korean)$/i.test(L) ? 30 : /韩/.test(L) ? 24 : 10;
    else pref = /^(英语|英文|english)$/i.test(L) ? 30 : isEnCand(c) ? 15 : 8;
    const m = nameMatch(c, job);
    const d = Number(c.duration) / 1000;
    const close = dur && d > 0 ? Math.max(0, 1 - Math.abs(d - dur) / 300) : 0.3;
    return { c, m, score: m * 100 + showMatch(c, job) * 20 + pref + similarity(c.name, names) * 12 + close * 6 };
  }).sort((a, b) => b.score - a.score).filter((x, _, all) => x.m > 0 || all.filter((y) => y.m > 0).length < 3);
}

// ==================================================================
// Part 3: Parsing, Timing, Speech & Cross-Language Alignment
// ==================================================================
function extract(text, lang) {
  const z = getZ();
  const parsed = z.parseAny(text).cues;
  if (lang === 'zh') {
    const pre = parsed.filter((c) => !/(^|[^a-z])(jp|jap|jpn|japanese|日)/i.test(c.style || ''))
      .map((c) => ({ ...c, text: c.text.split('\n').filter((l) => !KANA.test(l)).join('\n') })).filter((c) => c.text.trim());
    let cues = z.chineseOnly(pre).cues;
    const script = z.scriptOf(cues.map((c) => c.text).join('\n'));
    if (script === 'zh-Hant') cues = cues.map((c) => ({ ...c, text: z.toSimplified(c.text).text }));
    return { cues, script };
  }
  const out = []; const ko = lang === 'ko';
  for (const c of parsed) {
    if (!ko && /(^|[^a-z])(chs|cht|chi|cn|zh|中|简|繁)/i.test(c.style || '')) continue;
    if (ko && KO_CREDIT.test(c.text)) continue;
    const all = c.text.split('\n').map((l) => l.trim()).filter(Boolean);
    const lines = ko ? all.filter((l) => HANGUL.test(l)) : all.filter((l) => !z.CJK.test(l) && !KANA.test(l) && !HANGUL.test(l) && !/[\u0400-\u1CFF]/.test(l) && /[a-z]/i.test(l));
    if (lines.length) out.push({ start: c.start, end: c.end, text: lines.join('\n') });
  }
  out.sort((a, b) => a.start - b.start);
  const dedup = [];
  for (const c of out) {
    const prev = dedup[dedup.length - 1];
    if (prev && prev.text === c.text && c.start < prev.end) { prev.end = Math.max(prev.end, c.end); continue; }
    dedup.push(c);
  }
  if (ko) return { cues: dedup };
  const english = dedup.filter((c) => EN_WORDS.test(c.text)).length / Math.max(1, dedup.length);
  return { cues: english >= 0.3 ? dedup : [], english: +english.toFixed(2) };
}

function startHits(cues, refStarts, shift = 0, tol = 500) {
  let hit = 0;
  for (const c of cues) {
    const t = c.start + shift; let lo = 0; let hi = refStarts.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (refStarts[m] < t) lo = m + 1; else hi = m; }
    const d = Math.min(lo < refStarts.length ? Math.abs(refStarts[lo] - t) : Infinity, lo > 0 ? Math.abs(refStarts[lo - 1] - t) : Infinity);
    if (d <= tol) hit++;
  }
  return hit / Math.max(1, cues.length);
}

function timeTo(cues, ref, lang) {
  const z = getZ();
  const subIv = z.speechIv(cues); const len = z.totalLen(subIv);
  if (!len) return null;
  const best = z.bestShift(subIv, ref.iv);
  const global = cues.map((c) => ({ ...c, start: Math.round(c.start * best.ratio + best.offset), end: Math.round(c.end * best.ratio + best.offset) }));
  const r = { ratio: +best.ratio.toFixed(6), offsetMs: best.offset, matchGlobal: +(best.score / len).toFixed(3) };
  if (ref.starts) {
    r.hits = +startHits(global, ref.starts).toFixed(3);
    r.chance = +((startHits(global, ref.starts, 29300) + startHits(global, ref.starts, -41700)) / 2).toFixed(3);
    r.lift = +(r.hits - r.chance).toFixed(3);
  }
  let timed = null;
  if (lang === 'zh' && ref.cues && ref.lang === 'en' && best.ratio === 1 && cues.some((c) => c.en)) {
    const a = z.anchorMap(cues, ref.cues, best.offset);
    r.anchors = a.anchors; if (a.inliers != null) r.anchorInliers = a.inliers;
    if (a.ok) { timed = a.cues; r.method = 'text anchors'; }
  }
  if (!timed) {
    const rf = z.refine(cues, ref.iv, best.ratio, best.offset);
    timed = rf.cues; r.method = 'speech overlap'; r.groupsMoved = rf.movedGroups;
  }
  r.matchAfter = +(z.overlap(z.speechIv(timed), ref.iv) / z.totalLen(z.speechIv(timed))).toFixed(3);
  r.cues = timed.length;
  let minStart = Infinity; let maxEnd = -Infinity;
  for (let i = 0; i < timed.length; i++) {
    if (timed[i].start < minStart) minStart = timed[i].start;
    if (timed[i].end > maxEnd) maxEnd = timed[i].end;
  }
  const first = minStart - 60e3; const last = maxEnd + 60e3;
  const at = ref.starts || ref.iv.map((x) => x[0]);
  r.coverage = +(at.filter((t) => t >= first && t <= last).length / Math.max(1, at.length)).toFixed(3);
  return { r, timed };
}

function verdict(r, ref, m, c, job) {
  if (r.coverage < (ref.kind === 'subtitles' ? 0.8 : 0.7)) return null;
  if (r.method === 'text anchors') return r.matchAfter >= 0.6 ? 3 + r.matchAfter : null;
  if (ref.kind === 'subtitles') {
    const minLift = job.kind === 'episode' && m === 0 ? 0.3 : 0.15;
    if (r.matchAfter >= 0.65 && r.hits >= 0.35 && r.lift >= minLift) return 1 + r.lift + r.matchAfter;
    if (job.kind === 'episode' && m === 2 && r.matchAfter >= 0.92 && r.coverage >= 0.9) return r.matchAfter;
    if (job.kind !== 'episode' && (m === 2 || similarity(c.name, [job.title || '']) >= 0.6) && r.matchAfter >= 0.8) return r.matchAfter;
    return null;
  }
  if (job.kind === 'episode' && !(m === 2 && titleWordsMatch(c, job))) return null;
  if (job.kind !== 'episode' && m !== 2 && similarity(c.name, [job.title || '']) < 0.6) return null;
  return r.matchAfter >= 0.6 ? r.matchAfter : null;
}

function loadRef(job, lang, cache) {
  const z = getZ();
  for (const x of job.refs || []) {
    if (lang === 'en' && x.lang === 'en') continue;
    try {
      const cues = z.parseAny(z.decode(fs.readFileSync(x.path)).text).cues.filter((c) => c.end - c.start < 15000);
      if (cues.length >= 20) return { kind: 'subtitles', lang: x.lang, source: path.basename(x.path), cues, iv: z.speechIv(cues), starts: cues.map((c) => c.start).sort((a, b) => a - b) };
    } catch { /* next one */ }
  }
  if (!cache.audio) {
    try { cache.audio = { kind: 'audio', source: 'speech in the audio', iv: z.speechFromAudio(job.ffmpeg || z.ffmpegPath({}), job.video) }; } catch (e) { cache.audio = { kind: 'none', error: String(e.message || e).slice(0, 200) }; }
  }
  return cache.audio;
}

function writeSrt(file, cues) {
  const tmp = `${file}.part`;
  fs.writeFileSync(tmp, getZ().toSrt(cues), 'utf8');
  fs.renameSync(tmp, file);
}

/** Aligns candidate to voice loudness (tools/subs-speech.js) AND cross-aligns tightly with the partner language
 *  for dual-subtitle display. Returns null if reading audio would disturb playback/gaming (skip extra alignment then). */
async function bySpeech(job, cache, ref, cues) {
  const speech = getSpeech();
  const z = getZ();
  try {
    if (!cache.loud) {
      try { if (Date.now() - fs.statSync(path.join(DATA_DIR, 'play.log')).mtimeMs < 5 * 60e3) return null; } catch { /* idle */ }
      cache.loud = await speech.loudnessOf(job.video, job.ffmpeg || z.ffmpegPath({}));
    }
    const sp = speech.fit(cues, cache.loud, ref.cues);
    if (!sp.bad && ref.kind === 'subtitles' && ref.cues && ref.cues.length >= 20 && speech.check(ref.cues, cache.loud).now >= 0.1) {
      const d = speech.alignToRef(sp.cues, ref.cues, cache.loud);
      if (d.residualMs || d.snapped) { sp.height = +speech.score(d.cues, cache.loud).toFixed(3); sp.cues = d.cues; sp.dual = { residualMs: d.residualMs, snapped: d.snapped }; }
    }
    return sp;
  } catch { return null; }
}

/** A machine translation beside the English, to be read before any is installed: 30 lines, one video a show, five shows. */
const sampled = () => { try { return [...fs.readFileSync(AI_SAMPLE, 'utf8').matchAll(/^== (.+?) \| /gm)].map((m) => m[1]); } catch { return []; } };
function writeSample(job, lang, ref, best) {
  const from = Math.floor(best.timed.length / 3);
  const rows = best.timed.slice(from, from + 30).map((c) => {
    const en = ref.cues.filter((r) => Math.min(r.end, c.end) - Math.max(r.start, c.start) > 200).map((r) => r.text).join(' / ');
    return `${new Date(c.start).toISOString().slice(11, 19)} | ${en.replace(/<[^>]*>|\s+/g, ' ').trim()} | ${c.text.replace(/<[^>]*>|\s+/g, ' ').trim()}`;
  });
  fs.appendFileSync(AI_SAMPLE, `== ${job.title} | ${path.basename(job.outBase)} | ${NAMES[lang]} | ${best.c.name}\n${rows.join('\n')}\n\n`);
}

async function findOne(job, lang, cache, log) {
  if (skipped(lang, job.title)) return { status: 'none', error: 'not wanted (data/subs-skip.json)', searched: [], tried: [] };
  const out = `${job.outBase}.${lang}.srt`;
  const better = (job.better || []).includes(lang); // the file there is a machine translation: look for a real one
  if (fs.existsSync(out) && !job.overwrite && !better) return { status: 'exists', file: path.basename(out) };
  const ref = loadRef(better ? { ...job, refs: (job.refs || []).filter((x) => path.resolve(x.path).toLowerCase() !== path.resolve(out).toLowerCase()) } : job, lang, cache);
  if (ref.kind === 'none') return { status: 'no-ref', error: ref.error };
  const res = { status: 'none', reference: ref.source, searched: [], tried: [] };
  let best = null; let later = false; let osDown = false; const done = new Set();
  const check = async (found, max = MAX_TRIES) => { for (const { c, m } of rank(found, lang, job, ref.lang === 'en').filter((x) => !done.has(x.c.url)).slice(0, max)) {
    done.add(c.url);
    res.status = 'poor';
    const t = { name: c.name, languages: langsOf(c), nameMatch: m };
    res.tried.push(t);
    let text;
    try { text = textOf(await load(c, job), lang); } catch (e) { t.error = `download: ${e.message}`; if (e.later) { later = true; break; } continue; }
    if ((text.match(/\uFFFD/g) || []).length > 20) { t.error = 'broken letters'; continue; }
    const ex = extract(text, lang);
    if (ex.cues.length < Math.max(job.kind === 'episode' ? 25 : 80, (Number(job.duration) || 0) / 30)) { t.error = `only ${ex.cues.length} ${NAMES[lang]} lines`; continue; }
    const tm = timeTo(ex.cues, ref, lang);
    if (!tm) { t.error = 'no timing'; continue; }
    Object.assign(t, tm.r);
    let v = verdict(tm.r, ref, m, c, job);
    if (v == null && ref.kind === 'audio' && verdict({ ...tm.r, matchAfter: 0.6 }, ref, m, c, job) != null) {
      const sp = await bySpeech(job, cache, ref, ex.cues);
      if (sp && sp.height >= 0.15) { v = sp.height; t.speech = sp.height; tm.timed = sp.cues; Object.assign(tm.r, { method: 'speech fit', speech: sp.height, movedToSpeech: sp.moved }); }
    } else if (v != null) {
      let sp = await bySpeech(job, cache, ref, tm.timed);
      if (sp && getSpeech().score(ex.cues, cache.loud) > getSpeech().score(sp.cues, cache.loud)) {
        sp = getSpeech().fit(ex.cues, cache.loud, ref.cues);
      }
      if (sp) {
        t.speech = sp.height; if (sp.moved) t.moved = sp.moved;
        if (sp.bad) { t.error = 'not when people talk'; t.ok = false; if (log) log(t); continue; }
        tm.timed = sp.cues; tm.r.speech = sp.height; tm.r.movedToSpeech = sp.moved;
        if (sp.dual) tm.r.dual = sp.dual;
      }
    }
    t.ok = v != null;
    if (log) log(t);
    if (v != null && (!best || v > best.v)) best = { v, c, timed: tm.timed, r: tm.r };
    if (best && (tm.r.method === 'text anchors' || (tm.r.lift || 0) >= 0.3)) break;
  } };
  await check((job.cached || {})[lang] || []);
  if (!best) {
    const found = []; let errors = 0;
    const queries = ((lang === 'ko' && job.koQueries) || job.queries || []).filter(Boolean);
    for (const q of queries) {
      try { const d = await search(q); found.push(...d); res.searched.push(`${q} (${d.length})`); } catch (e) { errors++; res.searched.push(`${q} (failed: ${e.message})`); continue; }
      if (rank(found, lang, job, ref.lang === 'en').filter((x) => x.m === 2).length >= 5) break;
    }
    await check(found);
    // Don't bail out on Xunlei outage: still try YTS-Subs, Subf2m, Anissia, SubDL, Gestdown, and OpenSubtitles below.
    if (!best && errors && errors === queries.length) osDown = true;
  }
  if (!best) { try { const d = await searchYTS(job, lang); res.searched.push(`YTS-Subs (${d.length})`); await check(d); } catch (e) { res.searched.push(`YTS-Subs (failed: ${e.message})`); } }
  if (!best) { try { const d = await searchSubf2m(job, lang); res.searched.push(`Subf2m (${d.length})`); await check(d); } catch (e) { res.searched.push(`Subf2m (failed: ${e.message})`); } }
  if (!best && lang === 'ko') { try { const d = await searchAnissia(job, lang); res.searched.push(`Anissia (${d.length})`); await check(d); } catch (e) { res.searched.push(`Anissia (failed: ${e.message})`); } }
  // Its 50 downloads a day have to go round: three tries a video. Its own machine translations ("SUBDL AI") only when no
  // source has one made by a person (Kong, Dec 15 2026: "SUBDL has every language, just use that").
  let machine = [];
  if (!best && subdlKey()) { try { const d = await searchSubDL(job, lang); machine = d.filter((x) => x.ai); res.searched.push(`SubDL (${d.length})`); await check(d.filter((x) => !x.ai), 3); } catch (e) { if (e.later) later = true; res.searched.push(`SubDL (failed: ${e.message})`); } }
  if (!best && job.kind === 'episode') { try { const d = await searchGestdown(job, lang); res.searched.push(`Gestdown (${d.length})`); await check(d); } catch (e) { res.searched.push(`Gestdown (failed: ${e.message})`); } }
  if (!best) { try { const d = await searchOS(job, lang); res.searched.push(`OpenSubtitles (${d.length})`); await check(d); } catch (e) { osDown = true; res.searched.push(`OpenSubtitles (failed: ${e.message})`); } }
  if (!best && machine.length && !later && !better) {
    const allowed = fs.existsSync(AI_OK); let held = !allowed;
    if (allowed || (!job.dry && ref.kind === 'subtitles' && ref.lang === 'en' && sampled().length < 5 && !sampled().includes(job.title))) {
      await check(machine, 2);
      if (best && !allowed) { writeSample(job, lang, ref, best); best = null; } else if (!best) held = false;
    }
    if (held && !later && !osDown) return { ...res, status: 'none', ai: true, error: AI_HELD };
  }
  if (!best && osDown && !later) return { ...res, status: 'error', error: 'OpenSubtitles could not be reached' };
  if (!best) return later ? { ...res, status: 'later', error: 'download limit reached for today' } : res;
  if (!job.dry) {
    const list = readCacheJson(AI_LIST); const k = path.resolve(out).toLowerCase();
    if (better) { const old = path.join(DATA_DIR, 'subs-library-backup', path.resolve(out).replace(/^([a-z]):/i, '$1')); fs.mkdirSync(path.dirname(old), { recursive: true }); fs.copyFileSync(out, `${old}.machine`); }
    writeSrt(out, best.timed);
    if (best.c.ai) { list[k] = { at: Date.now(), from: best.c.name }; writeCacheJson(AI_LIST, list); } else if (list[k]) { delete list[k]; writeCacheJson(AI_LIST, list); }
  }
  return { ...res, status: 'ok', file: path.basename(out), from: best.c.name, source: `${best.c.ai ? 'subdl-ai' : best.c.source || 'Xunlei'}${best.c.file ? ', fetched earlier' : ''}`, method: best.r.method, matchAfter: best.r.matchAfter, hits: best.r.hits, lift: best.r.lift, cues: best.timed.length, speech: best.r.speech, movedToSpeech: best.r.movedToSpeech, dual: best.r.dual };
}

function convert(job) {
  const z = getZ();
  const out = `${job.outBase}.zh.srt`;
  if (fs.existsSync(out) && !job.overwrite) return { status: 'exists', file: path.basename(out) };
  const cues = z.parseAny(z.decode(fs.readFileSync(job.convert.path)).text).cues
    .map((c) => ({ ...c, text: z.toSimplified(c.text).text })).filter((c) => z.CJK.test(c.text));
  if (cues.length < 20) return { status: 'poor', error: `only ${cues.length} lines in ${path.basename(job.convert.path)}` };
  if (!job.dry) writeSrt(out, cues);
  return { status: 'ok', method: 'Simplified copy of the Traditional track', from: path.basename(job.convert.path), file: path.basename(out), cues: cues.length };
}

async function runJob(job, log) {
  const results = {};
  const cache = {};
  for (const lang of job.want || []) {
    try {
      if (lang === 'zh' && job.convert) results.zh = convert(job);
      else results[lang] = await findOne(job, lang, cache, log);
      if ((job.better || []).includes(lang) && results[lang].status !== 'ok') { // nothing better: the machine translation stays; asked again in 14 days, or tomorrow when a source failed
        const list = readCacheJson(AI_LIST); const r = list[path.resolve(`${job.outBase}.${lang}.srt`).toLowerCase()];
        if (r) { r.looked = Date.now() - (['error', 'later'].includes(results[lang].status) ? 13 * DAY : 0); writeCacheJson(AI_LIST, list); }
        results[lang] = { status: 'ok', source: 'subdl-ai', from: r && r.from, method: 'no better one than the machine translation yet' };
      }
      if (lang === 'zh' && results.zh.status === 'ok' && !job.dry) job.refs = [...(job.refs || []), { path: `${job.outBase}.zh.srt`, lang: 'zh' }];
      if (lang === 'en' && results.en.status === 'ok' && !job.dry) job.refs = [{ path: `${job.outBase}.en.srt`, lang: 'en' }, ...(job.refs || [])];
    } catch (e) { results[lang] = { status: 'error', error: String(e.message || e).slice(0, 300) }; }
  }
  return results;
}

// ==================================================================
// Part 4: Pre-fetch for Downloading Torrents (--prefetch <dir>)
// ==================================================================
async function prefetchDir(dir, only = '') {
  const { parseMediaPath, isVideo } = require('./parse');
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
  const OUT = path.join(DATA_DIR, 'subs-prefetch');
  const KEEP = 5;
  const key = String(cfg.tmdbApiKey || '').trim(); const bearer = key.length > 40;
  async function tmdb(p, q = {}) {
    const u = new URL(`https://api.themoviedb.org/3${p}`); if (!bearer) u.searchParams.set('api_key', key);
    for (const [k, v] of Object.entries(q)) if (v) u.searchParams.set(k, v);
    const r = await fetch(u, { headers: bearer ? { Authorization: `Bearer ${key}` } : {} }); if (!r.ok) throw new Error(`TMDB ${r.status} ${p}`);
    return r.json();
  }
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  const films = new Map(); const shows = new Map();
  for (const file of walk(dir).filter((f) => isVideo(f.replace(/\.!qB$/i, '')))) {
    const p = parseMediaPath(file.replace(/\.!qB$/i, ''), path.dirname(dir));
    if (p.type === 'movie') films.set(`${p.title}|${p.year}`, { p, file }); else {
      const k = p.title.toLowerCase(); if (!shows.has(k)) shows.set(k, { p, seasons: new Map() });
      const s = shows.get(k).seasons; if (!s.has(p.season)) s.set(p.season, new Map()); s.get(p.season).set(p.episode, file);
    }
  }
  const wanted = [];
  const names = async (type, id) => { const d = await tmdb(`/${type}/${id}`, { append_to_response: 'external_ids,translations' }); const tr = (l, c) => ((d.translations.translations.find((t) => t.iso_639_1 === l && (!c || t.iso_3166_1 === c)) || {}).data || {}); return { d, zh: tr('zh', 'CN').title || tr('zh', 'CN').name || '', ko: tr('ko').title || tr('ko').name || '', imdb: d.external_ids.imdb_id }; };
  const pick = (res, title, year, f) => { const n = (x) => String(x || '').toLowerCase().replace(/[^a-z0-9]+/g, ''); return res.find((r) => n(r.title || r.name) === n(title) && (!year || Math.abs(+(r[f] || '').slice(0, 4) - year) <= 1)) || res.find((r) => !year || Math.abs(+(r[f] || '').slice(0, 4) - year) <= 1) || res[0]; };
  for (const { p, file } of films.values()) {
    const hit = pick((await tmdb('/search/movie', { query: p.title, year: p.year })).results, p.title, p.year, 'release_date');
    if (!hit) { console.log(`NOT FOUND on TMDB: ${p.title} (${p.year})`); continue; }
    const x = await names('movie', hit.id);
    wanted.push({ id: `movie-${hit.id}`, kind: 'movie', title: x.d.title, year: p.year, zh: x.zh, ko: x.ko, imdbId: x.imdb, tmdbId: hit.id, duration: (x.d.runtime || 0) * 60, video: file });
  }
  for (const { p, seasons } of shows.values()) {
    const hit = pick((await tmdb('/search/tv', { query: p.title })).results, p.title, p.year, 'first_air_date');
    if (!hit) { console.log(`NOT FOUND on TMDB: ${p.title}`); continue; }
    const x = await names('tv', hit.id);
    for (const [s, have] of [...seasons].sort((a, b) => a[0] - b[0])) {
      const sd = await tmdb(`/tv/${hit.id}/season/${s}`); const any = [...have.values()][0];
      for (const e of sd.episodes) wanted.push({ id: `tv-${hit.id}-s${pad(s)}e${pad(e.episode_number)}`, kind: 'episode', title: x.d.name, year: +(x.d.first_air_date || '').slice(0, 4), season: s, episode: e.episode_number, epTitle: e.name, zh: x.zh, ko: x.ko, imdbId: x.imdb, tmdbId: hit.id, duration: (e.runtime || 0) * 60,
        video: have.get(e.episode_number) || any.replace(/S\d{2}E\d{2}/i, `S${pad(s)}E${pad(e.episode_number)}`) });
    }
  }
  const list = wanted.filter((w) => !only || `${w.title} ${w.id}`.toLowerCase().includes(only.toLowerCase()));
  console.log(`${list.length} films and episodes`);
  for (const w of list) {
    const d = path.join(OUT, w.id); const idx = path.join(d, 'index.json');
    let have = null; try { have = JSON.parse(fs.readFileSync(idx, 'utf8')); } catch { /* first time */ }
    let r = have;
    if (!have || !have.done) {
      try {
        fs.mkdirSync(d, { recursive: true });
        const own = path.basename(w.video).replace(/\.!qB$/i, ''); const se = w.kind === 'episode' ? `S${pad(w.season)}E${pad(w.episode)}` : String(w.year || '');
        const job = { ...w, names: [w.title, w.zh, w.ko].filter(Boolean), video: w.video };
        const queries = { zh: [own, `${w.title} ${se}`, w.zh && `${w.zh} ${se}`, w.zh && w.kind === 'episode' && `${w.zh} 第${w.episode}集`], en: [own, `${w.title} ${se}`], ko: [w.ko && `${w.ko} ${se}`, w.ko && w.kind === 'episode' && `${w.ko} ${w.episode}화`, w.ko, own] };
        const seen = new Map(); r = { title: w.title, season: w.season, episode: w.episode, year: w.year, release: own, at: new Date().toISOString(), zh: [], en: [], ko: [], done: true };
        for (const lang of ['zh', 'en', 'ko']) {
          const found = [];
          for (const q of queries[lang].filter(Boolean)) { try { if (!seen.has(q)) seen.set(q, await search(q)); found.push(...seen.get(q)); } catch { r.done = false; } }
          const take = async (items) => {
            for (const { c } of rank(items, lang, job, true).filter((x) => x.m === 2)) {
              if (r[lang].length >= KEEP) return;
              try {
                const b = await load(c, job); const n = extract(textOf(b, lang), lang).cues.length;
                if (n < (w.kind === 'episode' ? 25 : 80) || r[lang].some((x) => x.lines === n && x.bytes === b.length)) continue;
                const file = `${lang}-${r[lang].length + 1}.${String(c.ext || 'srt').toLowerCase()}`; fs.writeFileSync(path.join(d, file), b);
                r[lang].push({ name: c.name, url: c.url, ext: c.ext, languages: c.languages, duration: c.duration, exact: c.exact, source: c.source || 'Xunlei', lines: n, bytes: b.length, file });
              } catch (e) { if (e.later) { r.done = false; return; } }
            }
          };
          await take(found);
          if (r[lang].length < 2 && subdlKey()) { try { await take((await searchSubDL(job, lang)).filter((x) => !x.ai).slice(0, 5)); } catch { r.done = false; } }
          if (r[lang].length < 2) { try { await take((await searchSubf2m(job, lang)).slice(0, 5)); } catch { r.done = false; } }
          if (r[lang].length < 2 && lang === 'ko') { try { await take((await searchAnissia(job, lang)).slice(0, 5)); } catch { r.done = false; } }
          if (r[lang].length < 2) { try { const l = await searchOS(job, lang); await take(l.slice(0, Math.max(1, 2))); } catch { r.done = false; } }
        }
        fs.writeFileSync(`${idx}.tmp`, JSON.stringify(r, null, 1)); fs.renameSync(`${idx}.tmp`, idx);
      } catch (e) { r = { error: e.message }; }
    }
    const by = (l) => { const n = {}; for (const c of (r && r[l]) || []) n[c.source] = (n[c.source] || 0) + 1; return Object.entries(n).map(([s, k]) => `${k} ${s}`).join(' + ') || 'none'; };
    console.log(`${w.title}${w.kind === 'episode' ? ` S${pad(w.season)}E${pad(w.episode)}` : ` (${w.year})`} [${w.id}]: ${r.error ? `failed: ${r.error}` : `zh ${by('zh')}; en ${by('en')}; ko ${by('ko')}${r.done ? '' : ' (to be continued)'}`}`);
  }
  console.log('finished');
}

// ==================================================================
// Part 5: Background Library Manager (`SubFetch`, used by server.js)
// ==================================================================
function readHead(file, bytes = 24000) {
  let fd;
  try { fd = fs.openSync(file, 'r'); const b = Buffer.alloc(bytes); const n = fs.readSync(fd, b, 0, bytes, 0); return b.slice(0, n).toString('utf8'); } catch { return ''; } finally { if (fd != null) try { fs.closeSync(fd); } catch { /* */ } }
}
function scriptOfText(t) {
  const s = (t.match(HANS) || []).length; const h = (t.match(HANT) || []).length;
  if (s + h < 5) return /[一-鿿]/.test(t) ? 'hans' : null;
  return h > s ? 'hant' : 'hans';
}
const looksEnglish = (t) => {
  const lines = t.split(/\n/).filter((l) => /[a-z]/i.test(l) && !/-->|^WEBVTT|^\d+$/.test(l));
  return lines.length >= 20 && lines.filter((l) => /\b(the|you|and|to|is|it|that|what)\b/i.test(l)).length / lines.length > 0.3;
};
const looksKorean = (t) => (t.match(/[가-힣]/g) || []).length >= 30;
const looksChinese = (t) => (t.match(/[一-鿿]/g) || []).length >= 30 && (t.match(/[぀-ヿ]/g) || []).length < 15;

/** Shows or films one language isn't wanted for: data/subs-skip.json, { "ko": ["show:spongebob squarepants"] } (library keys).
 *  Kong (Dec 15 2026): no Korean for SpongeBob. tools/subs-missing.js reads the same list. */
let skipCache = { at: 0, v: {} };
function skipped(lang, key) {
  if (Date.now() - skipCache.at > 5000) { let v = {}; try { v = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'subs-skip.json'), 'utf8')); } catch { /* nothing left out */ } skipCache = { at: Date.now(), v }; }
  const list = skipCache.v[lang];
  return Array.isArray(list) && list.some((x) => x === key || x === `show:${String(key).toLowerCase()}` || x === `movie:${String(key).toLowerCase()}`);
}

class SubFetch {
  constructor(cfg, lib, jobs) {
    this.cfg = cfg; this.lib = lib; this.jobs = jobs;
    this.enabled = cfg.fetchSubtitles === true;
    this.file = path.join(cfg.dataDir, 'subfetch.json');
    this.tmp = path.join(cfg.dataDir, 'subfetch-tmp');
    this.state = { v: 1, titles: {}, files: {} };
    try { Object.assign(this.state, JSON.parse(fs.readFileSync(this.file, 'utf8'))); } catch { /* first run */ }
    const supported = ['en', 'zh', 'ko'];
    const baseLang = String(cfg.language || 'en').slice(0, 2).toLowerCase();
    this.langs = new Set(Array.isArray(cfg.subtitleLanguages)
      ? cfg.subtitleLanguages.filter((l) => supported.includes(l))
      : [supported.includes(baseLang) ? baseLang : 'en']);
    this.korean = this.langs.has('ko');
    this.busy = false; this.again = false; this.timer = null; this.dueAt = 0; this.child = null;
    this.deferred = new Map();
    this.waits = new Map();
    this.first = new Set(); // new videos whose own subtitles have just been taken out, or found whole: searched before the rest
  }

  /** A new video is ready to be searched for: now, not when its turn in the whole library comes. */
  soon(id) {
    const f = this.lib.file(id);
    if (!this.enabled || !f || Date.now() - Math.max(f.addedAt || 0, f.mtimeMs || 0) > 7 * DAY || this.jobs.subsPending(f)) return;
    this.first.add(id); this.deferred.delete(id);
    if (!this.busy) this.kick(2e3);
  }
  /** Videos to look at: the new ones as they get ready, newest first, then the rest in the usual order. */
  * turns() {
    const rest = this.worklist(); let i = 0;
    for (;;) {
      if (this.first.size) {
        const f = [...this.first].map((id) => this.lib.file(id)).filter(Boolean).sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0))[0];
        if (!f) { this.first.clear(); continue; }
        this.first.delete(f.id); yield f;
      } else if (i < rest.length) yield rest[i++]; else return;
    }
  }

  save() {
    try { const t = `${this.file}.tmp`; fs.writeFileSync(t, JSON.stringify(this.state)); fs.renameSync(t, this.file); } catch (e) { console.error(`[subtitles] couldn't save ${this.file}: ${e.message}`); }
  }

  start() {
    if (!this.enabled) { console.log('[subtitles] online subtitle search is off ("fetchSubtitles": false)'); return; }
    this.kick(4 * 60e3);
    this.jobs.onSubs = (id) => this.soon(id);
    this.jobs.searching = (id) => this.first.has(id) || this.current === id; // its conversion waits (lib/replace.js)
    if (this.jobs.checks) this.jobs.checks.onWhole = (id) => this.soon(id);
    this.lib.on('changed', () => this.kick(10 * 60e3));
  }

  kick(ms) {
    if (this.busy) { this.again = true; return; }
    if (this.timer && this.dueAt <= Date.now() + ms) return;
    clearTimeout(this.timer);
    this.dueAt = Date.now() + ms;
    this.timer = setTimeout(() => { this.timer = null; this.loop().catch((e) => console.error(`[subtitles] ${e.stack || e.message}`)); }, ms);
  }

  stop() {
    if (!this.child) return;
    if (process.platform === 'win32' && this.child.pid) {
      try { spawn('taskkill', ['/pid', String(this.child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch { /* */ }
    }
    try { this.child.kill(); } catch { /* */ }
  }

  /** Which of Chinese (Simplified), English, and Korean a video lacks, and its speech-corrected timing references. */
  needs(f, dirCache) {
    const { isPicture } = require('./jobs');
    const sdir = this.jobs.subsDir(f.id);
    let zh = null; let hant = null; let en = false; let ko = false; let enPending = false; let zhPending = false; let koPending = false; let textPending = false;
    const enFull = []; const enSdh = []; const enOther = []; const otherRefs = []; const zhRefs = [];
    const tracks = [...((f.probe && f.probe.subtitles) || []).map((s) => ({ s, name: `${s.index}` })),
      ...((f.sidecar && f.sidecar.subtitles) || []).map((s) => ({ s, name: `m${s.index}` }))];
    for (const { s, name } of tracks) {
      const lang = String(s.language || '').toLowerCase(); const title = String(s.title || '');
      const pic = isPicture(s);
      if (!s.text && !pic) continue;
      const vtt = path.join(sdir, `${name}.vtt`); const cased = path.join(sdir, `${name}.cased.vtt`); const ass = path.join(sdir, `${name}.ass`);
      let file = null;
      if (fs.existsSync(vtt)) {
        file = (fs.existsSync(cased) && fs.statSync(cased).mtimeMs >= fs.statSync(vtt).mtimeMs) ? cased : vtt;
      } else if (!pic && fs.existsSync(ass)) file = ass;
      let model = null;
      if (!pic && !file) textPending = true;
      if (pic) { try { model = JSON.parse(fs.readFileSync(path.join(sdir, `${name}.ocr.json`), 'utf8')).model; } catch { file = null; } }
      const isZh = /^(chi|zho|zh|chs|cht|cmn|yue)/.test(lang) || /chinese|cantonese|mandarin|中文|简|繁/i.test(title);
      const isEn = /^(en|eng|enm)$/.test(lang) || ((!lang || lang === 'und') && /english/i.test(title));
      const full = !s.forced && !/forced|signs?\b|songs?\b|commentary/i.test(title);
      const isKo = /^(ko|kor)\b/.test(lang) || ((!lang || lang === 'und') && /korean|한국어/i.test(title));
      if (full && isKo) {
        if (s.text || file) ko = true;
        else if (pic && !fs.existsSync(path.join(sdir, `${name}.ocr-failed`))) koPending = true;
      }
      if (isZh) {
        if (!file) { if (pic && !fs.existsSync(path.join(sdir, `${name}.ocr-failed`))) zhPending = true; continue; }
        const script = model === 'chi_tra' ? 'hant' : model === 'chi_sim' ? 'hans'
          : TRAD_HINT.test(`${lang} ${title}`) ? 'hant' : SIMP_HINT.test(`${lang} ${title}`) ? 'hans' : scriptOfText(readHead(file));
        if (script === 'hant') { if (!hant) hant = file; } else if (script === 'hans') zh = file;
        zhRefs.push({ path: file, lang: 'zh' });
      } else if (isEn) {
        if (pic && !file) { if (full && !fs.existsSync(path.join(sdir, `${name}.ocr-failed`))) enPending = true; continue; }
        if (!file) continue;
        if (full) { en = true; (/sdh|cc\b|hearing/i.test(title) ? enSdh : enFull).push({ path: file, lang: 'en' }); } else enOther.push({ path: file, lang: 'en' });
      } else if (file && !pic) {
        if (!lang || lang === 'und') {
          const head = readHead(file);
          if (full && looksEnglish(head)) { en = true; enFull.push({ path: file, lang: 'en' }); }
          else if (full && looksKorean(head)) { ko = true; otherRefs.push({ path: file, lang: 'ko' }); }
          else if (full && looksChinese(head)) {
            const script = scriptOfText(head);
            if (script === 'hant') { if (!hant) hant = file; } else zh = zh || file;
            zhRefs.push({ path: file, lang: 'zh' });
          } else otherRefs.push({ path: file, lang: 'und' });
        } else otherRefs.push({ path: file, lang });
      }
    }
    const dir = path.dirname(f.path); const base = path.basename(f.path, path.extname(f.path)).toLowerCase();
    let names = dirCache && dirCache.get(dir);
    if (!names) { try { names = fs.readdirSync(dir); } catch { names = []; } if (dirCache) dirCache.set(dir, names); }
    const extFiles = [];
    for (const n of names) {
      const low = n.toLowerCase();
      if (/\.(srt|vtt|ass|ssa|smi)$/i.test(low) && low.startsWith(base)) {
        const extLen = path.extname(low).length;
        extFiles.push({ full: path.join(dir, n), tags: low.slice(base.length, -extLen).split('.').filter(Boolean), inSubDir: false });
      }
    }
    // Also inspect local "Subs/" or "Subtitles/" folders (single-video folder or TV pack "Subs/<videoBase>/").
    const subDir = names.find((n) => /^(subs|subtitles)$/i.test(n));
    if (subDir) {
      const { isVideo, isPartialOutput } = require('./parse');
      const videos = names.filter((n) => isVideo(n) && !isPartialOutput(n)).length;
      const subRoot = path.join(dir, subDir);
      let subEntries = dirCache && dirCache.get(subRoot);
      if (!subEntries) { try { subEntries = fs.readdirSync(subRoot, { withFileTypes: true }); } catch { subEntries = []; } if (dirCache) dirCache.set(subRoot, subEntries); }
      const addSubDir = (folder, filesList) => {
        for (const n of filesList) {
          if (!/\.(srt|vtt|ass|ssa|smi)$/i.test(n)) continue;
          const stem = n.slice(0, -path.extname(n).length).toLowerCase();
          extFiles.push({ full: path.join(folder, n), tags: stem.split(/[._\s()-]+/).filter(Boolean), inSubDir: true });
        }
      };
      if (videos === 1) addSubDir(subRoot, subEntries.filter((e) => !e.isDirectory()).map((e) => e.name));
      const epDir = subEntries.find((e) => e.isDirectory() && e.name.toLowerCase() === base);
      if (epDir) {
        const epPath = path.join(subRoot, epDir.name);
        let epNames = dirCache && dirCache.get(epPath);
        if (!epNames) { try { epNames = fs.readdirSync(epPath); } catch { epNames = []; } if (dirCache) dirCache.set(epPath, epNames); }
        addSubDir(epPath, epNames);
      }
    }
    const yours = this.jobs.dropped; // files Kong added personally (lib/dropped.js): the checked copy counts, and nothing is searched for instead
    for (const t of yours ? yours.tracks(f) : []) {
      if (t.lang === 'zh') { zh = t.path; zhRefs.unshift({ path: t.path, lang: 'zh' }); } else if (t.lang === 'ko') { ko = true; otherRefs.push({ path: t.path, lang: 'ko' }); } else { en = true; enFull.push({ path: t.path, lang: 'en' }); }
    }
    for (const { full, tags } of extFiles) {
      if (yours && yours.isYours(full)) continue;
      const isForced = tags.some((t) => /^(forced|signs?|songs?|commentary)$/.test(t));
      if (isForced) continue;
      if (tags.some((t) => /^(zh|chs|chi|zho|sc|zh-hans|zh-cn|zh-sg|simplified|chinese)$/.test(t))) {
        const isTrad = tags.some((t) => /^(cht|zh-hant|zh-tw|zh-hk|tc|big5|traditional)$/.test(t));
        if (isTrad) hant = hant || full; else zh = zh || full;
        zhRefs.push({ path: full, lang: 'zh' });
      } else if (tags.some((t) => /^(cht|zh-hant|zh-tw|zh-hk|tc|big5|traditional)$/.test(t))) { hant = hant || full; zhRefs.push({ path: full, lang: 'zh' }); }
      else if (tags.some((t) => /^(ko|kor|korean)$/.test(t))) { ko = true; otherRefs.push({ path: full, lang: 'ko' }); }
      else if (tags.some((t) => /^(en|eng|english)$/.test(t))) { en = true; enFull.push({ path: full, lang: 'en' }); }
    }
    const enRefs = [...enFull, ...enSdh, ...enOther];
    return {
      zh: zh ? 'have' : hant ? 'convert' : zhPending ? 'wait' : 'fetch', convertFrom: hant,
      en: en || enPending ? 'have' : 'fetch', ko: ko || koPending ? 'have' : 'fetch',
      refsReady: !((enPending || textPending) && !enRefs.length && !otherRefs.length),
      refs: [...enRefs, ...otherRefs, ...zhRefs],
    };
  }

  worklist() {
    const files = Object.values(this.lib.db.files).filter((f) => f.probe && f.probe.duration > 120 && f.itemKey);
    const byItem = new Map();
    for (const f of files) { if (!byItem.has(f.itemKey)) byItem.set(f.itemKey, []); byItem.get(f.itemKey).push(f); }
    const items = [...byItem.entries()].map(([key, fl]) => ({
      key, fl, played: Math.max(0, ...fl.map((f) => f.lastPlayed || 0)), added: Math.max(0, ...fl.map((f) => f.addedAt || 0)), movie: key.startsWith('movie:'),
    }));
    items.sort((a, b) => (b.played > 0) - (a.played > 0) || b.played - a.played || b.movie - a.movie || b.added - a.added);
    const out = [];
    for (const it of items) {
      it.fl.sort((a, b) => ((a.parsed.season || 0) - (b.parsed.season || 0)) || ((a.parsed.episode || 0) - (b.parsed.episode || 0)) || a.path.localeCompare(b.path));
      out.push(...it.fl);
    }
    return out;
  }

  due(f, lang) {
    const r = ((this.state.files[f.id] || {})[lang]) || null;
    if (r && (r.status === 'poor' || r.status === 'none') && (r.bar || 1) < BAR) return true;
    if (r && f.mtimeMs > r.at) return true;
    if (r && r.ai && this.aiOk) return true; // a machine translation was held back, and they are allowed now
    return !r || Date.now() - r.at > (RETRY[r.status] || RETRY.error);
  }

  async loop() {
    if (this.busy) return;
    const { arriving } = require('./arriving');
    this.busy = true;
    let done = 0; let wait = 0; const found = { zh: 0, en: 0, ko: 0 };
    try {
      const dirCache = new Map(); const machine = new Map(Object.entries(readCacheJson(AI_LIST)));
      this.aiOk = fs.existsSync(AI_OK);
      for (const f0 of this.turns()) {
        await new Promise(setImmediate);
        const f = this.lib.file(f0.id);
        if (!f || (this.deferred.get(f.id) || 0) > Date.now()) continue;
        // Skip disk checks entirely when none of the configured target languages are due for retry yet.
        const dueZh = this.langs.has('zh') && !skipped('zh', f.itemKey) && this.due(f, 'zh');
        const dueEn = this.langs.has('en') && !skipped('en', f.itemKey) && this.due(f, 'en');
        const dueKo = this.langs.has('ko') && !skipped('ko', f.itemKey) && this.due(f, 'ko');
        if (!dueZh && !dueEn && !dueKo) continue;
        if (!fs.existsSync(f.path)) continue;
        const n = this.needs(f, dirCache);
        const want = [];
        if ((n.zh === 'fetch' || n.zh === 'convert') && dueZh) want.push('zh');
        if (n.en === 'fetch' && dueEn) want.push('en');
        if (dueKo && n.ko === 'fetch') want.push('ko');
        // A machine translation from SubDL: look every two weeks for one made by a person.
        const better = [...this.langs].filter((l) => {
          const file = `${f.path.slice(0, -path.extname(f.path).length)}.${l}.srt`; const r = machine.size && machine.get(path.resolve(file).toLowerCase());
          return r && !want.includes(l) && Date.now() - (r.looked || r.at) > 14 * DAY && fs.existsSync(file) && !(this.jobs.dropped && this.jobs.dropped.isYours(file));
        });
        want.push(...better); n.better = better;
        if (!want.length) continue;
        const fresh = !f.replacedFrom && Date.now() - Math.max(f.addedAt || 0, f.mtimeMs || 0) < 7 * DAY;
        const uncheckedYet = fresh && this.jobs.checks && !this.jobs.checks.known(f);
        if (uncheckedYet || await arriving(f)) { this.deferred.set(f.id, Date.now() + 15 * 60e3); wait++; continue; }
        if (!n.refsReady && (this.waits.get(f.id) || 0) < 2) {
          this.waits.set(f.id, (this.waits.get(f.id) || 0) + 1);
          this.deferred.set(f.id, Date.now() + 3600e3);
          continue;
        }
        while (this.jobs.streamingRecently()) await sleep(60e3);
        this.current = f.id;
        const r = await this.runOne(f, want, n).finally(() => { this.current = null; });
        dirCache.delete(path.dirname(f.path));
        if (!r) continue;
        done++;
        for (const l of want) if (r[l] && r[l].status === 'ok') found[l]++;
        await sleep(1500);
      }
    } finally {
      this.busy = false;
      try { fs.rmSync(this.tmp, { recursive: true, force: true }); } catch { /* */ }
    }
    if (done) console.log(`[subtitles] looked at ${done} video${done === 1 ? '' : 's'}: Chinese added to ${found.zh}, English to ${found.en}, Korean to ${found.ko}`);
    if (this.again) { this.again = false; this.kick(60e3); } else this.kick(wait ? 20 * 60e3 : 6 * 3600e3);
  }

  async chineseTitle(item) {
    if (!item || !item.meta || !item.meta.tmdbId || !this.cfg.tmdbApiKey) return '';
    if (Object.hasOwn(this.state.titles, item.key)) return this.state.titles[item.key];
    let name = '';
    try {
      const key = String(this.cfg.tmdbApiKey).trim(); const bearer = key.length > 40;
      const url = new URL(`https://api.themoviedb.org/3/${item.type === 'movie' ? 'movie' : 'tv'}/${item.meta.tmdbId}`);
      url.searchParams.set('language', 'zh-CN');
      if (!bearer) url.searchParams.set('api_key', key);
      const res = await fetch(url, { headers: bearer ? { Authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(15000) });
      if (res.ok) { const d = await res.json(); name = String(d.name || d.title || ''); }
      else if (res.status !== 404) return '';
    } catch { return ''; }
    if (!/[一-鿿]/.test(name)) name = '';
    this.state.titles[item.key] = name;
    return name;
  }

  async extras(item) {
    const none = { ko: '', imdb: null };
    if (!item || !item.meta || !item.meta.tmdbId || !this.cfg.tmdbApiKey) return none;
    this.state.extras = this.state.extras || {};
    if (Object.hasOwn(this.state.extras, item.key)) return this.state.extras[item.key];
    try {
      const key = String(this.cfg.tmdbApiKey).trim(); const bearer = key.length > 40;
      const url = new URL(`https://api.themoviedb.org/3/${item.type === 'movie' ? 'movie' : 'tv'}/${item.meta.tmdbId}`);
      url.searchParams.set('language', 'ko-KR'); url.searchParams.set('append_to_response', 'external_ids');
      if (!bearer) url.searchParams.set('api_key', key);
      const res = await fetch(url, { headers: bearer ? { Authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(15000) });
      if (!res.ok) return none;
      const d = await res.json(); const name = String(d.name || d.title || '');
      return (this.state.extras[item.key] = { ko: /[가-힣]/.test(name) ? name : '', imdb: (d.external_ids && d.external_ids.imdb_id) || null });
    } catch { return none; }
  }

  cached(item, p) {
    if (!item.meta || !item.meta.tmdbId) return undefined;
    const dir = path.join(this.cfg.dataDir, 'subs-prefetch', item.type === 'movie' ? `movie-${item.meta.tmdbId}` : `tv-${item.meta.tmdbId}-s${pad(p.season)}e${pad(p.episode)}`);
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'));
      return Object.fromEntries(['zh', 'en', 'ko'].map((l) => [l, (j[l] || []).map((c) => ({ ...c, file: path.join(dir, c.file) }))]));
    } catch { return undefined; }
  }

  async aliases(item) {
    const none = { zh: [], latin: [] };
    if (!item || !item.meta || !item.meta.tmdbId || !this.cfg.tmdbApiKey) return none;
    this.state.aliases = this.state.aliases || {};
    if (Object.hasOwn(this.state.aliases, item.key)) return this.state.aliases[item.key];
    let list;
    try {
      const key = String(this.cfg.tmdbApiKey).trim(); const bearer = key.length > 40;
      const url = new URL(`https://api.themoviedb.org/3/${item.type === 'movie' ? 'movie' : 'tv'}/${item.meta.tmdbId}/alternative_titles`);
      if (!bearer) url.searchParams.set('api_key', key);
      const res = await fetch(url, { headers: bearer ? { Authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(15000) });
      if (!res.ok) return none;
      const d = await res.json(); list = (d.results || d.titles || []).map((t) => String(t.title || '').trim()).filter(Boolean);
    } catch { return none; }
    const seen = new Set([String(item.title || '').toLowerCase(), await this.chineseTitle(item)]);
    const pick = (re, max, len) => list.filter((t) => re.test(t) && t.length <= len && !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase())).slice(0, max);
    const out = { zh: pick(/^[^a-z]*[一-鿿][^a-z]*$/i, 3, 12), latin: pick(/^[\x20-\x7e]+$/, 3, 40) };
    this.state.aliases[item.key] = out;
    return out;
  }

  async job(f, want, n) {
    let item = this.lib.db.items[f.itemKey] || {};
    let p = f.parsed || {};
    const film = p.film && this.lib.filmFor(item, f);
    if (p.film) {
      item = { key: `film:${film ? film.tmdbId : p.film.title}`, type: 'movie', title: p.film.title, year: p.film.year, meta: film ? { tmdbId: film.tmdbId } : null };
      p = { type: 'movie', title: p.film.title, year: p.film.year };
    }
    const episode = p.type === 'episode';
    const title = item.title || p.title || '';
    const zhTitle = await this.chineseTitle(item);
    const alias = await this.aliases(item);
    const extra = await this.extras(item);
    const epTitle = episode ? String(p.episodeTitle || '').replace(/^E\d+\s*/i, '') : '';
    const own = f.replacedFrom || path.basename(f.path);
    let absolute = p.absEpisode || null;
    if (episode && !absolute && p.season > 0) {
      const eps = this.lib.filesFor(f.itemKey).filter((x) => x.parsed && x.parsed.season > 0)
        .sort((a, b) => (a.parsed.season - b.parsed.season) || (a.parsed.episode - b.parsed.episode));
      const i = eps.findIndex((x) => x.id === f.id);
      if (i >= 0 && eps.some((x) => x.parsed.season !== p.season)) absolute = i + 1;
    }
    const se = episode ? `S${pad(p.season)}E${pad(p.episode)}` : '';
    const num = absolute || p.episode;
    const year = item.year || p.year || '';
    const queries = episode
      ? [own, absolute && absolute !== p.episode && `${title} - ${pad(absolute)}`, `${title} ${se}`,
        zhTitle && `${zhTitle} ${se}`, zhTitle && `${zhTitle} 第${p.episode}集`,
        zhTitle && p.season > 1 && CN_NUM[p.season] && `${zhTitle} 第${CN_NUM[p.season]}季 第${p.episode}集`,
        absolute && absolute === p.episode && `${title} - ${pad(absolute)}`, p.title && p.title !== title && `${p.title} ${se}`,
        ...alias.latin.map((a) => `${a} - ${pad(num)}`), ...alias.zh.map((a) => `${a} 第${p.episode}集`),
        epTitle && `${title} ${epTitle}`, zhTitle, title]
      : [own, `${title} ${year}`.trim(), zhTitle && `${zhTitle} ${year}`.trim(), zhTitle,
        ...alias.latin.map((a) => `${a} ${year}`.trim()), ...alias.zh];
    const koQueries = episode
      ? [own, extra.ko && `${extra.ko} ${se}`, `${title} ${se}`, extra.ko && `${extra.ko} ${num}화`, extra.ko]
      : [own, extra.ko && `${extra.ko} ${year}`.trim(), extra.ko, `${title} ${year}`.trim()];
    return {
      imdbId: extra.imdb, tmdbId: (item.meta && item.meta.tmdbId) || null, cached: this.cached(item, p), koQueries: [...new Set(koQueries.filter(Boolean))],
      video: f.path, outBase: path.join(path.dirname(f.path), path.basename(f.path, path.extname(f.path))),
      want, kind: episode ? 'episode' : 'movie', title, year: Number(item.year || p.year) || null,
      season: episode ? p.season : null, episode: episode ? p.episode : null, absolute,
      epTitle, duration: f.probe.duration,
      names: [...new Set([title, p.title, zhTitle, extra.ko, ...alias.zh, ...alias.latin, own.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').replace(/S\d+E\d+.*$|\s-\s\d+.*$/i, '').trim()].filter(Boolean))],
      refs: n.refs, better: n.better, convert: want.includes('zh') && n.zh === 'convert' ? { path: n.convertFrom } : undefined,
      queries: [...new Set(queries.filter(Boolean))], ffmpeg: this.cfg.ffmpegPath,
    };
  }

  async runOne(f, want, n) {
    const job = await this.job(f, want, n);
    fs.mkdirSync(this.tmp, { recursive: true });
    const jobFile = path.join(this.tmp, `${f.id}.json`);
    fs.writeFileSync(jobFile, JSON.stringify(job));
    const out = await new Promise((resolve) => {
      let stdout = ''; let stderr = ''; let interrupted = false;
      const child = spawn(process.execPath, [__filename, '--job', jobFile], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      this.child = child;
      try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* */ }
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
      const killSub = () => {
        if (process.platform === 'win32' && child.pid) { try { spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch { /* */ } }
        try { child.kill(); } catch { /* */ }
      };
      const watch = setInterval(() => { if (this.jobs.streamingRecently()) { interrupted = true; killSub(); } }, 5000);
      const limit = setTimeout(killSub, 15 * 60e3);
      child.on('close', (code) => {
        clearInterval(watch); clearTimeout(limit); this.child = null;
        if (interrupted) return resolve(null);
        try { resolve(JSON.parse(stdout.trim().split('\n').pop())); } catch { resolve({ error: `finder stopped (code ${code}): ${stderr.trim().split('\n').pop() || 'no output'}` }); }
      });
      child.on('error', (e) => { clearInterval(watch); clearTimeout(limit); this.child = null; resolve({ error: e.message }); });
    });
    try { fs.unlinkSync(jobFile); } catch { /* */ }
    if (!out) return null;
    const rec = this.state.files[f.id] || (this.state.files[f.id] = {});
    rec.name = path.basename(f.path);
    const results = out.results || {};
    const name = path.basename(f.path);
    for (const l of want) {
      const r = results[l] || { status: 'error', error: out.error || 'no result' };
      const tried = (r.tried || []).slice(0, 4).map((t) => [String(t.name || '').slice(0, 80), t.hits, t.lift, t.matchAfter, t.method === 'text anchors' ? 'anchors' : t.error || (t.ok ? 'ok' : 'no')]);
      rec[l] = { status: r.status, at: Date.now(), bar: BAR, from: r.from, source: r.source, method: r.method, lift: r.lift, match: r.matchAfter, error: r.error, ai: r.ai, tried: tried.length ? tried : undefined };
      const what = NAMES[l];
      if (r.status === 'ok') console.log(`[subtitles] ${what} for ${name}: ${r.method === 'text anchors' || r.lift != null ? `found (${r.from}, lines line up ${Math.round((r.hits || 0) * 100)}%)` : r.method || 'added'}`);
      else if (['error', 'no-ref', 'later'].includes(r.status)) console.log(`[subtitles] ${what} for ${name}: ${r.status} (${r.error || ''})`);
      else console.log(`[subtitles] ${what} for ${name}: none that lines up (${r.tried ? r.tried.length : 0} tried)`);
    }
    this.save();
    return results;
  }
}

// ==================================================================
// Part 6: CLI Entry Point (--job | --video | --prefetch)
// ==================================================================
function parseArgs(argv) {
  const o = { ref: [], query: [] };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const k = a.slice(2);
    const v = i + 1 < argv.length && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    if (Array.isArray(o[k])) o[k].push(v); else o[k] = v;
  }
  return o;
}

async function main() {
  const o = parseArgs(process.argv);
  if (o.prefetch) {
    if (typeof o.prefetch !== 'string' || !fs.existsSync(o.prefetch)) {
      console.error('usage: node lib/subfetch.js --prefetch "<folder>" [--only TEXT]');
      process.exit(64);
    }
    await prefetchDir(o.prefetch, typeof o.only === 'string' ? o.only : '');
    return;
  }
  let job;
  if (o.job) job = JSON.parse(fs.readFileSync(o.job, 'utf8'));
  else if (o.video) {
    const video = path.resolve(o.video);
    const base = path.basename(video, path.extname(video));
    job = { video, outBase: path.join(path.dirname(video), base), want: String(o.want || 'zh').split(','), kind: o.episode ? 'episode' : 'movie',
      title: o.title, year: o.year ? +o.year : null, season: o.season ? +o.season : null, episode: o.episode ? +o.episode : null,
      absolute: o.absolute ? +o.absolute : null, duration: o.duration ? +o.duration : 0, refs: o.ref.map((p) => ({ path: p, lang: /\.(zh|chs|cht)\./i.test(p) ? 'zh' : 'en' })),
      queries: o.query.length ? o.query : [base, o.title && (o.episode ? `${o.title} S${pad(o.season || 1)}E${pad(o.episode)}` : `${o.title} ${o.year || ''}`.trim())].filter(Boolean),
      imdbId: o.imdb || null, tmdbId: o.tmdb ? +o.tmdb : null, dry: !!o.dry, overwrite: !!o.overwrite };
  } else {
    console.error('usage: node lib/subfetch.js --job job.json | --video FILE [--want zh,en,ko] [--title T --season S --episode E | --year Y] [--ref SUBS] [--query WORDS] [--dry] | --prefetch DIR [--only TEXT]');
    process.exit(64);
  }
  const results = await runJob(job, o.dry ? (t) => console.error(JSON.stringify(t)) : null);
  process.stdout.write(`${JSON.stringify({ results })}\n`);
}

if (require.main === module) main().catch((e) => { process.stdout.write(`${JSON.stringify({ error: String(e.message || e) })}\n`); process.exitCode = 1; });

module.exports = {
  SubFetch, runJob, prefetchDir, skipped, loadRef,
  search, searchOS, searchYTS, searchSubDL, searchSubf2m, searchAnissia, searchGestdown, subdlKey,
  unzipPick, load, textOf, osUsed, epOf, nameMatch, showMatch, seasonOf, rank, extract, timeTo, verdict, startHits,
};
