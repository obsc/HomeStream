'use strict';
// TVmaze (free, no key): English episode names and descriptions where TMDB has none ("Episode 8", an empty overview,
// an OVA TMDB doesn't list). Asked only for shows that have such gaps (lib/library.js fillGaps).

const API = process.env.TVMAZE_API_BASE || 'https://api.tvmaze.com';
let lastCall = 0;

async function get(endpoint) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const wait = lastCall + 600 - Date.now(); // TVmaze allows 20 calls in 10 seconds
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastCall = Date.now();
    const res = await fetch(API + endpoint, { headers: { 'User-Agent': 'HomeStream' }, signal: AbortSignal.timeout(15000) });
    if (res.status === 404) return null;
    if (res.status === 429) { await new Promise((r) => setTimeout(r, 2000 * (attempt + 1))); continue; }
    if (!res.ok) throw new Error(`TVmaze ${res.status} for ${endpoint}`);
    return res.json();
  }
  throw new Error('TVmaze rate limit');
}

const norm = (s) => (s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').trim();

/** TVmaze's id for a show: by its TheTVDB or IMDb id (from TMDB), else by name and first year. */
async function findShow({ tvdbId, imdbId, title, year }) {
  if (tvdbId) { const s = await get(`/lookup/shows?thetvdb=${encodeURIComponent(tvdbId)}`); if (s && s.id) return s.id; }
  if (imdbId) { const s = await get(`/lookup/shows?imdb=${encodeURIComponent(imdbId)}`); if (s && s.id) return s.id; }
  if (!title) return null;
  const found = (await get(`/search/shows?q=${encodeURIComponent(title)}`)) || [];
  const yearOf = (s) => Number(String(s.premiered || '').slice(0, 4)) || null;
  const hit = found.map((r) => r.show).find((s) => s && norm(s.name) === norm(title) && (!year || !yearOf(s) || Math.abs(yearOf(s) - year) <= 1));
  return hit ? hit.id : null;
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function plain(html) {
  return String(html || '')
    .replace(/<br\s*\/?>|<\/p>\s*<p>/gi, ' ').replace(/<[^>]*>/g, '')
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, c) => {
      if (c[0] !== '#') return ENTITIES[c.toLowerCase()] ?? m;
      const cp = c[1].toLowerCase() === 'x' ? parseInt(c.slice(2), 16) : Number(c.slice(1));
      return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    })
    .replace(/\s+/g, ' ').trim().slice(0, 1500);
}

/** Every episode and special of a show, with only what Home Stream shows. */
async function episodes(id) {
  const list = (await get(`/shows/${id}/episodes?specials=1`)) || [];
  return list.map((e) => ({
    name: e.name || '', season: e.season ?? null, number: e.number ?? null, special: e.type !== 'regular' || e.number == null,
    airdate: e.airdate || null, summary: plain(e.summary),
  }));
}

module.exports = { findShow, episodes, norm };
