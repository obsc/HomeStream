'use strict';
// Videos with more than one audio track (an anime with Japanese and English, a movie with a commentary track).
// A title starts in its original language: TMDB's original_language, else Japanese for anime (TMDB's anime flag or
// an "Anime" folder), else the track the file itself marks as default. Commentary and audio-description tracks are
// never picked on their own. The player lets the viewer switch and remembers the pick on that device.
const path = require('path');

const names = new Intl.DisplayNames(['en'], { type: 'language' });
// TMDB writes Cantonese as "cn"; "jp" is a common mistake for "ja".
const ALIAS = { cn: 'yue', jp: 'ja', iw: 'he', in: 'id', ji: 'yi' };
// Spoken Chinese varieties and Norwegian spellings count as one language when matching tracks.
const FAMILY = { yue: 'zh', cmn: 'zh', nb: 'no', nn: 'no' };
const NONE = new Set(['und', 'mul', 'zxx', 'mis', 'root']);

/** Two-letter code for a track or TMDB language ("jpn", "ja", "ja-JP" -> "ja"; "ger" -> "de"); null when unknown. */
function langCode(code) {
  let c = String(code || '').trim();
  if (!c) return null;
  c = ALIAS[c.toLowerCase()] || c;
  try { c = new Intl.Locale(c).language; } catch { c = c.toLowerCase().split(/[-_]/)[0]; }
  if (!c || NONE.has(c) || /^q[a-t][a-z]$/.test(c)) return null;
  return c;
}
const family = (code) => (code ? FAMILY[code] || code : null);

function langName(code) {
  const c = langCode(code);
  if (!c) return null;
  try { const n = names.of(c); return n && n.toLowerCase() !== c ? n : c.toUpperCase(); } catch { return c.toUpperCase(); }
}

/** Commentary, audio description and similar tracks: offered, never chosen by default. */
function isExtra(a) {
  const t = String((a && a.title) || '');
  return !!(a && (a.commentary || a.description))
    || /comment|descriptive|description|narrat|karaoke|isolated|music only|\bm&e\b/i.test(t) || /\bAD\b/.test(t);
}

const CODECS = { aac: 'AAC', ac3: 'Dolby Digital', eac3: 'Dolby Digital Plus', truehd: 'Dolby TrueHD', dts: 'DTS', flac: 'FLAC', opus: 'Opus', mp3: 'MP3', alac: 'ALAC', vorbis: 'Vorbis', pcm_s16le: 'PCM', pcm_s24le: 'PCM' };
function codecLabel(a) {
  if (a.atmos && a.codec === 'truehd') return 'Dolby TrueHD Atmos';
  if (a.atmos && a.codec === 'eac3') return 'Dolby Atmos';
  if (a.codec === 'dts') {
    const p = String(a.profile || '');
    return /DTS:X/i.test(p) ? 'DTS:X' : /\bMA\b/.test(p) ? 'DTS-HD MA' : /HRA|High Res/i.test(p) ? 'DTS-HD HRA' : /Express/i.test(p) ? 'DTS Express' : 'DTS';
  }
  return CODECS[a.codec] || String(a.codec || '').toUpperCase();
}
function channelsLabel(n) { return n === 1 ? 'Mono' : n === 2 ? 'Stereo' : n === 6 ? '5.1' : n === 8 ? '7.1' : n ? `${n} ch` : null; }

// What a track title says beyond the language, codec and channels the label already shows, minus details that mean
// nothing to a viewer (bit depth, bitrate): "Japanese 5.1 FLAC 24-bit" adds nothing, "Japanese Commentary 2.0 AC-3
// 192 kb/s" adds "Commentary". Web addresses (a release group's advert) are never shown.
const GENERIC = new Set(['stereo', 'mono', 'surround', 'ch', 'channel', 'channels', 'audio', 'track', 'original', 'main', 'default', 'lossless']);
const words = (s) => String(s || '').toLowerCase().split(/[\s()[\]{}\-_,/|:;'"]+/u).filter(Boolean);
const token = (s) => new RegExp(`(?<![\\w.])(?:${s})(?![\\w])`, 'giu');
const TECH = [
  token('\\d\\.\\d(?:\\.\\d)?|\\d+ ?ch(?:annels?)?|stereo|mono|surround'),
  token('\\d+(?:\\.\\d+)? ?(?:[km]bps|[km]bits?/s|[km]b/s|k?hz)'),
  token('\\d+[- ]?bits?'),
  token('dolby(?: digital(?: plus)?| true-?hd| atmos)?|true-?hd|atmos|dd\\+|ddp|dd|e-?ac-?3|ac-?3|joc'),
  token('dts(?::x|-?hd(?: ?ma| ?hra| master audio| high res(?:olution)?(?: audio)?)?|-?es|-?x)?'),
  token('aac(?:-?lc)?|he-?aac(?:v2)?|flac|opus|mp3|l?pcm|vorbis|alac'),
];
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const ADVERT_RE = /^(https?:\/\/|www\.)|^[\w-]+(\.[\w-]+)*\.(com|net|org|in|io|me|to|cc|tv|info|xyz|site|club)\/?$/i;
function isAdvertTitle(s) {
  const v = String(s || '').trim();
  return !v || ADVERT_RE.test(v);
}
function titleNote(a, name) {
  const v = String((a && a.title) || '').trim();
  if (isAdvertTitle(v)) return null;
  const lang = [name, a.language].filter((s) => s && /^[\p{L} ]+$/u.test(s)).map(escapeRe);
  let r = v;
  for (const re of [...(lang.length ? [token(lang.join('|'))] : []), ...TECH]) r = r.replace(re, ' ');
  r = r.replace(/\(\s*\)|\[\s*\]|\{\s*\}/g, ' ').replace(/\s+/g, ' ').replace(/^[\s\-–—·|,:;/+@]+|[\s\-–—·|,:;/+@]+$/gu, '');
  const inner = /^[([{]([^()[\]{}]*)[)\]}]$/.exec(r);
  if (inner) r = inner[1].trim();
  return words(r).some((w) => /\p{L}/u.test(w) && !GENERIC.has(w)) ? r : null;
}

/** The audio tracks of a file as the player lists them. */
function tracks(probe) {
  return ((probe && probe.audio) || []).map((a, i) => {
    const name = langName(a.language) || `Track ${i + 1}`;
    const detail = [titleNote(a, name), codecLabel(a), channelsLabel(a.channels)].filter(Boolean).join(' · ');
    return { index: a.index != null ? a.index : i, lang: langCode(a.language), name, detail, label: `${name}${detail ? ` · ${detail}` : ''}`, extra: isExtra(a) || undefined };
  });
}

/** Original language of a file's title ({ language: "ja" } or { language: null }). */
function originOf(lib, f) {
  const item = f && lib && lib.item(f.itemKey);
  const m = (item && item.meta) || {};
  if (m.originalLanguage) return { language: m.originalLanguage };
  if (m.anime || inAnimeFolder(f)) return { language: 'ja' };
  return { language: null };
}
function inAnimeFolder(f) {
  if (!f || !f.path) return false;
  const folders = f.root ? [path.basename(f.root), ...path.relative(f.root, f.path).split(/[\\/]/).slice(0, -1)] : f.path.split(/[\\/]/).slice(0, -1);
  return folders.some((d) => /^anime\b/i.test(d));
}

/** Index of the track a title starts with. */
function preferred(probe, origin) {
  const list = (probe && probe.audio) || [];
  const def = Math.min(Math.max(0, (probe && probe.defaultAudio) || 0), Math.max(0, list.length - 1));
  if (list.length < 2) return def;
  const main = list.filter((a) => !isExtra(a));
  const want = family(langCode(origin && origin.language));
  if (want) {
    const hits = main.filter((a) => family(langCode(a.language)) === want);
    if (hits.length) return (hits.find((a) => a.index === def) || hits[0]).index;
  }
  if (main.some((a) => a.index === def)) return def;
  return (main[0] || list[0]).index;
}

module.exports = { langCode, langName, isExtra, isAdvertTitle, inAnimeFolder, tracks, originOf, preferred };
