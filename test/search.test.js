'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { searchItems } = require('../public/search-core');
const tmdb = require('../lib/tmdb');
const { Library } = require('../lib/library');

const items = [
  { title: 'SHIBOYUGI: Playing Death Games to Put Food on the Table', year: 2026, genres: ['Animation'], aka: ['Shibou Yuugi de Meshi wo Kuu', '死亡遊戯で飯を食う。'] },
  { title: 'The Apothecary Diaries', year: 2023, genres: ['Mystery'], aka: ['Kusuriya no Hitorigoto', '薬屋のひとりごと'] },
  { title: 'Wolf Children', year: 2012, genres: ['Family'], aka: ['おおかみこどもの雨と雪'] },
  { title: 'One Piece', year: 1999, genres: ['Action'] },
  { title: 'Overgeared', year: 2026, genres: ['Action'], aka: ['템빨'] },
  { title: 'Spider-Man', year: 2002, genres: ['Science Fiction'] },
  { title: 'Pokémon', year: 1997, genres: ['Adventure'], aka: ['ポケットモンスター'] },
];
const found = (q) => searchItems(items, q).map((it) => it.title);

test('search finds romaji however it is spelled', () => {
  for (const q of ['Shibou Yuugi', 'shibo yugi', 'shibō yūgi', 'meshi o kuu', 'MESHI WO KUU', 'shibouyuugi']) {
    assert.deepEqual(found(q), [items[0].title], q);
  }
  assert.deepEqual(found('kusu hito'), ['The Apothecary Diaries']);
  assert.deepEqual(found('kusuria'), []); // typos are not guessed
});

test('search finds Japanese and Korean script', () => {
  assert.deepEqual(found('薬屋'), ['The Apothecary Diaries']);
  assert.deepEqual(found('ひとりごと'), ['The Apothecary Diaries']);
  assert.deepEqual(found('ﾎﾟｹｯﾄ'), ['Pokémon']); // half-width
  assert.deepEqual(found('템빨'), ['Overgeared']);
});

test('a short search is not folded into one letter', () => {
  assert.equal(found('wo')[0], 'Wolf Children');
  assert.ok(!found('wo').includes('One Piece'));
});

test('search still finds titles, genres and years, best match first', () => {
  assert.deepEqual(found('spiderman'), ['Spider-Man']);
  assert.deepEqual(found('pokemon'), ['Pokémon']);
  assert.deepEqual(found('fiction'), ['Spider-Man']);
  assert.deepEqual(found('1999'), ['One Piece']);
  assert.deepEqual(found('  !? '), []);
  const list = [{ title: 'Action Kid Diary' }, { title: 'Zoo', genres: ['Diary'] }, { title: 'Mydiary' }, { title: 'The Diary' }, { title: 'Diary' }];
  assert.deepEqual(searchItems(list, 'diary').map((it) => it.title), ['Diary', 'Action Kid Diary', 'The Diary', 'Mydiary', 'Zoo']);
});

test('words go in any order, together with a genre or year', () => {
  assert.deepEqual(found('man spider 2002'), ['Spider-Man']);
  assert.deepEqual(found('piece action'), ['One Piece']);
  assert.deepEqual(searchItems([{ title: "Schitt's Creek" }], 'schitts creek').length, 1);
});

test('English words are not read as romaji', () => {
  const list = [{ title: 'Godzilla' }, { title: 'God of Thunder' }, { title: 'The Good Wife' }];
  assert.deepEqual(searchItems(list, 'good').map((it) => it.title), ['The Good Wife']);
});

test('TMDB names: the original and the ones for Japan, for shows and movies', () => {
  const jp = { iso_3166_1: 'JP', title: 'Kusuriya no Hitorigoto' };
  assert.deepEqual(tmdb.otherNames({ original_name: '薬屋のひとりごと', alternative_titles: { results: [jp, jp, { iso_3166_1: 'FR', title: 'Les Carnets' }] } }), ['薬屋のひとりごと', jp.title]);
  assert.deepEqual(tmdb.otherNames({ original_title: '君の名は。', alternative_titles: { titles: [{ iso_3166_1: 'JP', title: 'Kimi no Na wa.' }] } }), ['君の名は。', 'Kimi no Na wa.']);
  assert.deepEqual(tmdb.otherNames({}), []);
});

test('a title fixed by hand is still found by its files\' own name', () => {
  const file = '/m/Anime/Kusuriya no Hitorigoto/Kusuriya no Hitorigoto - 01.mkv';
  const own = Library.prototype.parsedFor.call({ db: { overrides: { x: { title: 'The Apothecary Diaries', year: 2023 } } } }, 'x', file, '/m', {});
  assert.equal(own.title, 'The Apothecary Diaries');
  const names = Library.prototype.searchNames.call({}, { title: 'The Apothecary Diaries', meta: { title: 'The Apothecary Diaries', names: ['薬屋のひとりごと'] } }, [{ parsed: own }]);
  assert.deepEqual(names, ['Kusuriya no Hitorigoto', '薬屋のひとりごと']);
});
