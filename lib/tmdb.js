'use strict';
const fs = require('fs');
const path = require('path');

const API = process.env.TMDB_API_BASE || 'https://api.themoviedb.org/3';
const IMG = process.env.TMDB_IMG_BASE || 'https://image.tmdb.org/t/p';

let cfg;
let lastCall = 0;
function init(config) { cfg = config; }
function enabled() { return !!(cfg && cfg.tmdbApiKey); }

async function get(endpoint, params = {}) {
  const key = cfg.tmdbApiKey.trim();
  const url = new URL(API + endpoint);
  const bearer = key.length > 40; // v4 read access token (JWT) vs v3 32-char key
  if (!bearer) url.searchParams.set('api_key', key);
  url.searchParams.set('language', cfg.language || 'en-US');
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, v);
  for (let attempt = 0; attempt < 4; attempt++) {
    const wait = lastCall + 60 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastCall = Date.now();
    const res = await fetch(url, { headers: bearer ? { Authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(15000) });
    if (res.status === 429) { await new Promise((r) => setTimeout(r, 2000 * (attempt + 1))); continue; }
    if (res.status === 401) throw new Error('TMDB rejected the API key (401). Check tmdbApiKey in config.json.');
    if (!res.ok) throw new Error(`TMDB ${res.status} for ${endpoint}`);
    return res.json();
  }
  throw new Error('TMDB rate limit');
}

async function saveImage(filePath, size, kind) {
  if (!filePath) return null;
  const name = `${kind}-${size}-${filePath.replace(/^\//, '')}`;
  const dir = cfg.imagesDir || path.join(cfg.dataDir, 'images');
  const dest = path.join(dir, name);
  if (fs.existsSync(dest)) return name;
  // Migrate from legacy data/images without hitting TMDB again if it already exists there.
  const legacy = path.join(cfg.dataDir, 'images', name);
  if (legacy !== dest && fs.existsSync(legacy)) {
    try { fs.mkdirSync(dir, { recursive: true }); fs.copyFileSync(legacy, dest); return name; } catch { /* fall through */ }
  }
  const res = await fetch(`${IMG}/${size}${filePath}`, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) return null;
  const buf = Buffer.from(await res.arrayBuffer());
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(dest + '.tmp', buf);
  fs.renameSync(dest + '.tmp', dest);
  return name;
}

/** Download a season poster or episode still again under the name saveImage gave it. Null when TMDB doesn't have it. */
async function restoreImage(name) {
  const [, kind, size, file] = /^([a-z]+)-(w\d+)-([\w.-]+)$/.exec(name) || [];
  return file ? saveImage(`/${file}`, size, kind) : null;
}

const norm = (s) => (s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
// an original-language name with its letters kept (Japanese, Chinese...) and spaces and punctuation dropped
const origKey = (s) => (s || '').toLowerCase().normalize('NFKC').replace(/[\s\p{P}\p{S}]+/gu, '');
const MINOR = new Set(['the', 'a', 'an', 'of', 'on', 'in', 'to', 'and', 'side', 'part', 'season']);

/** Spin-offs, side stories and films are often named after their show plus more words, in English and in the original
 *  language alike: "Is It Wrong to Try to Pick Up Girls in a Dungeon? On the Side: Sword Oratoria" beside "Is It Wrong to
 *  Try to Pick Up Girls in a Dungeon?". The original name may put the spin-off's own words first (TMDB: "ソード・オラトリア
 *  ダンジョンに出会いを求めるのは間違っているだろうか外伝"). For each result that extends another one, the words it adds. */
function spinOffWords(results) {
  const out = new Map();
  for (const r of results) {
    const n = norm(r.title || r.name); const o = origKey(r.original_title || r.original_name);
    for (const b of results) {
      const bn = norm(b.title || b.name); const bo = origKey(b.original_title || b.original_name);
      if (b === r || !bn || !bo || !n.startsWith(`${bn} `) || !o.includes(bo) || o === bo) continue; // "ソード・オラトリア ダンジョンに…外伝"
      // only words the show's own name doesn't have: "Spider-Man: Across the Spider-Verse - Creating the Ultimate
      // Spider-Man Movie" (a featurette) adds "creating", "ultimate", "movie", not "spider" or "man"
      const own = new Set(bn.split(' '));
      const extra = n.slice(bn.length + 1).split(' ').filter((w) => w.length > 1 && !MINOR.has(w) && !own.has(w));
      if (extra.length) out.set(r, extra);
    }
  }
  return out;
}

function pickResult(results, title, year, dateField, anime) {
  if (!results || !results.length) return null;
  const t = norm(title);
  const qt = origKey(title);
  const words = new Set(t.split(' ').filter(Boolean));
  const sigWords = [...words].filter((w) => w.length > 1 && !MINOR.has(w));
  const spin = spinOffWords(results);
  const yearOf = (r) => Number((r[dateField] || '').slice(0, 4)) || null;
  const titleOf = (r) => norm(r.title || r.name);
  const origOf = (r) => norm(r.original_title || r.original_name);
  const hasOverlap = (r) => {
    const cand = titleOf(r); const orig = origOf(r);
    if (!t) return false;
    if (cand === t || orig === t) return true;
    const co = origKey(r.original_title || r.original_name);
    const cn = origKey(r.title || r.name);
    if (qt && ((co && (co.includes(qt) || qt.includes(co))) || (cn && (cn.includes(qt) || qt.includes(cn))))) return true;
    const cw = new Set([...cand.split(' '), ...orig.split(' ')].filter(Boolean));
    const check = sigWords.length ? sigWords : [...words];
    return check.some((w) => cw.has(w));
  };
  const score = (r, i) => {
    let s = -i; // TMDB relevance order
    const cand = titleOf(r); const orig = origOf(r);
    const exact = cand === t || orig === t || (qt && (origKey(r.title || r.name) === qt || origKey(r.original_title || r.original_name) === qt));
    if (exact) s += 10;
    else if (hasOverlap(r)) s += 3;
    else s -= 12;
    const y = yearOf(r);
    if (year && y === year) s += 10;
    else if (year && y && Math.abs(y - year) === 1) s += 4;
    else if (year && y && Math.abs(y - year) >= 3) s -= 12;
    s += Math.min(3, Math.log10((r.vote_count || 0) + 1));
    // an anime release ("[Group] ..." or in an Anime folder): prefer Japanese animation over a live-action or other
    // film of the same name ("A Silent Voice" vs "A Silent Voice: The Movie")
    if (anime && r.original_language === 'ja' && (r.genre_ids || []).includes(16)) s += 12;
    // a spin-off wins only when the name searched for has its own words ("DanMachi Sword Oratoria"); for "DanMachi"
    // the show itself does
    if (spin.has(r)) s += spin.get(r).some((w) => words.has(w)) ? 15 : -15;
    return s;
  };
  const ranked = results.map((r, i) => [score(r, i), r]).sort((a, b) => b[0] - a[0]);
  const [bestScore, best] = ranked[0];
  // Reject unrelated hits with zero title/original overlap (even if they share the same release year).
  if (!hasOverlap(best) && !(anime && best.original_language === 'ja' && (best.genre_ids || []).includes(16) && bestScore > 0) && bestScore < 5) {
    return null;
  }
  return best;
}

function bestPoster(d) {
  if (d && d.poster_path) return d.poster_path;
  const posters = (d && d.images && d.images.posters) || [];
  if (!posters.length) return null;
  const lang = (cfg && cfg.language || 'en').slice(0, 2);
  const pick = posters.find((x) => x.iso_639_1 === lang)
    || posters.find((x) => !x.iso_639_1)
    || posters.find((x) => x.iso_639_1 === 'en')
    || posters[0];
  return pick ? pick.file_path : null;
}

/** Fetch missing artwork (poster/backdrop/logo) by existing TMDB ID without overwriting metadata. */
async function fetchArtwork(type, tmdbId) {
  const isTv = type === 'show';
  const lang = (cfg && cfg.language || 'en').slice(0, 2);
  const d = await get(`/${isTv ? 'tv' : 'movie'}/${tmdbId}`, {
    append_to_response: 'images',
    include_image_language: `${lang},null,en`,
  });
  return {
    poster: await saveImage(bestPoster(d), 'w500', 'poster').catch(() => null),
    backdrop: await saveImage(d.backdrop_path, 'w1280', 'backdrop').catch(() => null),
    logo: await saveImage(bestLogo(d.images), 'w500', 'logo').catch(() => null),
  };
}

function bestLogo(images) {
  const logos = (images && images.logos) || [];
  const lang = (cfg.language || 'en').slice(0, 2);
  const l = logos.find((x) => x.iso_639_1 === lang) || logos.find((x) => !x.iso_639_1);
  return l ? l.file_path : null;
}

/** A title's original language ("ja", "en", ...) and whether it's anime: Japanese animation (TMDB genre 16 is
 *  Animation for movies and shows), which Home Stream files under Anime. */
function origin(d) {
  const originalLanguage = d.original_language || null;
  const anime = (d.genres || []).some((g) => g.id === 16) && (originalLanguage === 'ja' || (d.origin_country || []).includes('JP'));
  return { originalLanguage, anime, releaseDate: d.release_date || d.first_air_date || null, names: otherNames(d) };
}

/** Other names to find a title by in search: its original name ("薬屋のひとりごと") and TMDB's alternative titles for
 *  Japan, where the romaji ones are ("Kusuriya no Hitorigoto"). TMDB lists them as `results` for shows, `titles` for movies. */
function otherNames(d) {
  const alt = d.alternative_titles || {};
  const jp = (alt.results || alt.titles || []).filter((x) => x.iso_3166_1 === 'JP').map((x) => x.title);
  return [...new Set([d.original_title || d.original_name, ...jp].filter(Boolean))];
}

/** The same for titles looked up before Home Stream kept these (studios and release date since Dec 13 2026, other names later). */
async function fetchOrigin(type, tmdbId) {
  return origin(await get(`/${type === 'show' ? 'tv' : 'movie'}/${tmdbId}`, { append_to_response: 'alternative_titles' }));
}

/** TMDB's search also finds a title by its other names ("Kimi no Na wa" finds "Your Name."), which pickResult can't see and
 *  so turns down. Ask for the first results' other names: one that is exactly the name searched for settles it. */
async function knownAs(type, results, q, year, dateField) {
  const want = norm(q).replace(/ /g, '');
  const near = (r) => { const y = Number((r[dateField] || '').slice(0, 4)); return !year || !y || Math.abs(y - year) <= 1; };
  if (want.length < 3) return null;
  for (const r of (results || []).filter(near).slice(0, 3)) {
    const d = await get(`/${type === 'show' ? 'tv' : 'movie'}/${r.id}/alternative_titles`).catch(() => null);
    if (((d && (d.titles || d.results)) || []).some((t) => norm(t.title).replace(/ /g, '') === want)) return r;
  }
  return null;
}

/** Look up a movie or show and download its artwork. `alts` are other names for it from the folder or file name (the
 *  English title of a Japanese release, the full name of a nickname), tried in turn only while nothing is found: TMDB's
 *  search already covers alternative titles, so a hit on the release's own name is the better one. `anime` marks an
 *  anime release. */
async function lookup(type, title, year, alts = [], anime = false) {
  const isTv = type === 'show';
  const dateField = isTv ? 'first_air_date' : 'release_date';
  const search = async (q, y) => (await get(isTv ? '/search/tv' : '/search/movie', isTv ? { query: q, first_air_date_year: y } : { query: q, year: y })).results;
  let hit = null;
  const tried = new Set();
  // "Some Show Movie 02 - The Return" in a box set of films is "Some Show: The Return" to TMDB
  const unnumbered = title.replace(/\b(movie|film|ova|oad|special)\s*\d{1,2}\s*[-–:]\s*/i, '');
  for (const q of [title, unnumbered, ...alts]) {
    const nq = norm(q);
    if (!nq || tried.has(nq) || tried.size >= 5) continue;
    tried.add(nq);
    let results = await search(q, year);
    hit = pickResult(results, q, year, dateField, anime);
    if (!hit && year) { results = await search(q); hit = pickResult(results, q, year, dateField, anime); }
    if (!hit) hit = await knownAs(type, results, q, year, dateField);
    if (hit) {
      // A hit named "<show>: <more words>" when none of those words were searched for may be a spin-off that came up
      // instead of its show: look for the show by its own name too, and choose again among both.
      const name = hit.title || hit.name;
      const base = name.split(/[:?]| - /)[0].trim();
      const rest = norm(name.slice(base.length)).split(' ').filter((w) => w && !MINOR.has(w));
      const nq2 = norm(q).split(' ');
      if (base.length >= 3 && base !== name && rest.length && !rest.some((w) => nq2.includes(w))) {
        const more = (await search(base).catch(() => [])) || [];
        const all = [...results, ...more.filter((m) => !results.some((r) => r.id === m.id))];
        hit = pickResult(all, q, year, dateField, anime) || hit;
      }
      break;
    }
  }
  return hit ? byId(type, hit.id, year) : null;
}

/** What TMDB finds for a name, best first, for the "Wrong title?" list. */
async function candidates(type, title, year) {
  const isTv = type === 'show';
  const find = async (y) => (await get(isTv ? '/search/tv' : '/search/movie', isTv ? { query: title, first_air_date_year: y } : { query: title, year: y })).results || [];
  const first = year ? await find(year) : [];
  const seen = new Set(first.map((r) => r.id));
  return [...first, ...(await find()).filter((r) => !seen.has(r.id))].slice(0, 12).map((r) => ({
    tmdbId: r.id, title: r.title || r.name, year: Number((r.release_date || r.first_air_date || '').slice(0, 4)) || null,
    original: r.original_title || r.original_name || '', overview: r.overview || '', poster: r.poster_path ? `${IMG}/w154${r.poster_path}` : null,
  }));
}

/** Everything about one TMDB entry, with its artwork downloaded. */
async function byId(type, id, year) {
  const isTv = type === 'show';
  const d = await get(`/${isTv ? 'tv' : 'movie'}/${id}`, {
    append_to_response: isTv ? 'images,content_ratings,alternative_titles' : 'images,release_dates,alternative_titles',
    include_image_language: `${(cfg.language || 'en').slice(0, 2)},null,en`,
  });
  let rating = null;
  try {
    if (isTv) rating = (d.content_ratings.results.find((x) => x.iso_3166_1 === 'US') || {}).rating || null;
    else rating = ((d.release_dates.results.find((x) => x.iso_3166_1 === 'US') || {}).release_dates || []).map((x) => x.certification).find(Boolean) || null;
  } catch { /* optional */ }
  return {
    tmdbId: d.id,
    title: d.title || d.name,
    year: Number((d.release_date || d.first_air_date || '').slice(0, 4)) || year || null,
    overview: d.overview || '',
    tagline: d.tagline || '',
    genres: (d.genres || []).map((g) => g.name),
    ...origin(d),
    score: d.vote_average || null,
    votes: d.vote_count || 0,
    popularity: d.popularity || 0,
    runtime: d.runtime || (d.episode_run_time && d.episode_run_time[0]) || null,
    certification: rating,
    poster: await saveImage(bestPoster(d), 'w500', 'poster').catch(() => null),
    backdrop: await saveImage(d.backdrop_path, 'w1280', 'backdrop').catch(() => null),
    logo: await saveImage(bestLogo(d.images), 'w500', 'logo').catch(() => null),
    seasonsMeta: isTv ? seasonsMeta(d) : undefined,
  };
}

function seasonsMeta(d) {
  return (d.seasons || []).map((s) => ({ number: s.season_number, name: s.name, episodes: s.episode_count || 0 }));
}

/** A show's seasons with their episode counts (for titles looked up before Home Stream kept the counts). */
async function seasonCounts(tmdbId) {
  return seasonsMeta(await get(`/tv/${tmdbId}`));
}

async function season(tmdbId, number) {
  const s = await get(`/tv/${tmdbId}/season/${number}`);
  const episodes = {};
  for (const e of s.episodes || []) {
    episodes[e.episode_number] = {
      name: e.name, overview: e.overview, airDate: e.air_date, runtime: e.runtime || null,
      still: await saveImage(e.still_path, 'w300', 'still').catch(() => null),
    };
  }
  return { name: s.name, poster: await saveImage(s.poster_path, 'w342', 'poster').catch(() => null), episodes };
}

/** A show's ids elsewhere (TheTVDB, IMDb): to find it on TVmaze when TMDB lacks episode names or descriptions. */
async function externalIds(tmdbId) {
  const d = await get(`/tv/${tmdbId}/external_ids`);
  return { tvdbId: d.tvdb_id || null, imdbId: d.imdb_id || null };
}

module.exports = { init, enabled, lookup, byId, candidates, season, seasonCounts, fetchOrigin, fetchArtwork, restoreImage, externalIds, otherNames, pickResult, norm };
