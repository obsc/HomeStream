'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const parse = require('../lib/parse');
const tmdb = require('../lib/tmdb');
const ff = require('../lib/ffmpeg');
const { Library } = require('../lib/library');

test('parseMediaPath strips redundant same-season suffix and handles numbered season files', () => {
  const root = path.join('E:', 'Media');
  const dup = parse.parseMediaPath(path.join(root, 'TV Shows', 'Lantern', 'Season 02', 'Lantern Season 2 S02E01 - Pilot.mkv'), root);
  assert.equal(dup.type, 'episode');
  assert.equal(dup.title, 'Lantern');
  assert.equal(dup.season, 2);
  assert.equal(dup.episode, 1);

  const num = parse.parseMediaPath(path.join(root, 'TV Shows', 'Lantern', 'Season 02', '01 - Pilot.mkv'), root);
  assert.equal(num.type, 'episode');
  assert.equal(num.title, 'Lantern');
  assert.equal(num.season, 2);
  assert.equal(num.episode, 1);
  assert.equal(num.episodeTitle, 'Pilot');

  const movie = parse.parseMediaPath(path.join(root, 'Movies', '2001 A Space Odyssey (1968).mkv'), root);
  assert.equal(movie.type, 'movie');
  assert.equal(movie.title, '2001 A Space Odyssey');
  assert.equal(movie.year, 1968);

  const sequel = parse.parseMediaPath(path.join(root, 'Movies', 'Dune - 2 (2024).mkv'), root);
  assert.equal(sequel.type, 'movie');
  assert.equal(sequel.year, 2024);

  const sw = parse.parseMediaPath(path.join(root, 'Movies', 'Star Wars - Episode 4 (1977).mkv'), root);
  assert.equal(sw.type, 'movie');
  assert.equal(sw.year, 1977);
});

test('a numbered set of films in an anime folder is films, and numbered episodes stay episodes', () => {
  const root = path.join('E:', 'Media');
  const at = (...p) => parse.parseMediaPath(path.join(root, ...p), root);
  const film = at('Anime', 'Low Tide', 'Low Tide Movies', '[DB]Low Tide Movie - 02 - Hourou no Umi_-_(Dual Audio_10bit_BD1080p_x265).mp4');
  assert.equal(film.type, 'movie');
  assert.equal(film.title, 'Low Tide: Hourou no Umi');
  assert.deepEqual(film.alts, ['Hourou no Umi', 'Low Tide Movie 2']);
  const ova = at('Anime', '[Grp] Low Tide (Seasons 1-2 + Movies + OVAs)', '[Grp] Low Tide OVAs', '[Grp] Low Tide OVA04 - The Exiled - 02.mkv');
  assert.equal(ova.type, 'episode');
  assert.equal(ova.episode, 2);
  assert.equal(at('Anime', 'Low Tide', '[Grp] Low Tide - 02 - Hourou.mkv').type, 'episode');
  assert.equal(at('TV Shows', 'Scary Movie - 02 - Pilot.mkv').type, 'episode');
});

test('tmdb.pickResult guards unrelated hits (even same year) and respects years on remakes', () => {
  const unrelatedSameYear = [
    { id: 1, title: 'Completely Different Film', original_title: 'Completely Different Film', release_date: '2024-05-01', vote_count: 5000 },
  ];
  assert.equal(tmdb.pickResult(unrelatedSameYear, 'Obscure Indie Short', 2024, 'release_date', false), null);
  assert.equal(tmdb.pickResult(unrelatedSameYear, 'Obscure Indie Short', 2019, 'release_date', false), null);

  const remakes = [
    { id: 10, title: 'Dune', original_title: 'Dune', release_date: '2021-10-22', vote_count: 12000 },
    { id: 20, title: 'Dune', original_title: 'Dune', release_date: '1984-12-14', vote_count: 3000 },
  ];
  assert.equal(tmdb.pickResult(remakes, 'Dune', 1984, 'release_date', false).id, 20);
  assert.equal(tmdb.pickResult(remakes, 'Dune', 2021, 'release_date', false).id, 10);

  assert.equal(tmdb.norm('千と千尋の神隠し'), '千と千尋の神隠し');
  assert.equal(tmdb.norm('Breaking Bad'), 'breaking bad');
});

test('localArt uses filename-specific art in subfolders and ignores parent category art', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-art-'));
  try {
    const movies = path.join(tmp, 'Movies');
    const filmDir = path.join(movies, 'Example (2024)');
    fs.mkdirSync(filmDir, { recursive: true });
    fs.writeFileSync(path.join(movies, 'poster.jpg'), 'bad-category-art');
    const video = path.join(filmDir, 'Example.2024.mkv');
    fs.writeFileSync(video, '');
    const dataDir = path.join(tmp, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const lib = new Library({ mediaDirs: [tmp], dataDir, cacheDir: path.join(dataDir, 'cache') });

    // Parent category folder poster.jpg must NOT bleed into Movies/Example (2024)/
    assert.equal(lib.localArt(video).poster, null);

    // Filename-specific poster in subfolder MUST be picked up
    const specific = path.join(filmDir, 'Example.2024-poster.jpg');
    fs.writeFileSync(specific, 'good-art');
    assert.equal(lib.localArt(video).poster, specific);

    // Non-Latin titles keep distinct item keys
    assert.equal(lib.itemKeyFor({ type: 'movie', title: '千と千尋の神隠し', year: 2001 }), 'movie:千と千尋の神隠し:2001');
    assert.equal(lib.itemKeyFor({ type: 'episode', title: 'Breaking Bad' }), 'show:breaking bad');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ffmpeg codecArgs adds HEVC extradata extraction only when hvcC is empty or unknown', () => {
  const emptyHvcC = { video: { codec: 'hevc', extradataSize: 23, dvProfile: null }, audio: [{ codec: 'eac3', channels: 6 }] };
  const argsEmpty = ff.codecArgs(emptyHvcC, { mode: 'audio' }, { hevcOk: true, eac3Ok: false, audioIdx: 0, live: true });
  assert.ok(argsEmpty.includes('-bsf:v'));
  assert.ok(argsEmpty.includes('hevc_mp4toannexb,extract_extradata'));

  const fullHvcC = { video: { codec: 'hevc', extradataSize: 180, dvProfile: null }, audio: [{ codec: 'eac3', channels: 6 }] };
  const argsFull = ff.codecArgs(fullHvcC, { mode: 'audio' }, { hevcOk: true, eac3Ok: false, audioIdx: 0, live: true });
  assert.ok(!argsFull.includes('-bsf:v'));
});
