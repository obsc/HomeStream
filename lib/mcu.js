'use strict';
// The MCU section (Kong, Dec 13 2026): Marvel titles also get their own section (they stay under Movies / TV Shows
// too): an MCU row last on Home (after Anime), and an MCU tab that lists them in story order ("Chronological Order"),
// in the order they came out ("Release Order") and A–Z.
//
// A title is MCU when one of its files is in a folder named "MCU" or "Marvel" (Media\MCU\...), so whatever Kong saves
// there counts, Fox's X-Men films and Netflix's Daredevil included, or when TMDB says Marvel Studios made it, wherever
// it was saved. Sony's Spider-Verse films (no Marvel Studios) stay where they are.
const path = require('path');

const MCU_DIR = /^(mcu|marvel)$/i;
const STUDIO = /^marvel studios\b/i; // "Marvel Studios", "Marvel Studios Animation"

/** Story order: Marvel's own timeline order as Disney+ lists it (with the Netflix series where Marvel placed them in
 *  2024), and Fox's X-Men films in their own story order just before Deadpool & Wolverine, which follows them on.
 *  ['m', title, year] is a film, ['s', title, season] a season of a series. Titles not listed here (a new release) come
 *  after these, in release order. */
const TIMELINE = [
  ['s', 'Eyes of Wakanda', 1],
  ['m', 'Captain America: The First Avenger', 2011],
  ['m', 'Captain Marvel', 2019],
  ['m', 'Iron Man', 2008],
  ['m', 'Iron Man 2', 2010],
  ['m', 'The Incredible Hulk', 2008],
  ['m', 'Thor', 2011],
  ['m', 'The Avengers', 2012],
  ['m', 'Thor: The Dark World', 2013],
  ['m', 'Iron Man 3', 2013],
  ['m', 'Captain America: The Winter Soldier', 2014],
  ['m', 'Guardians of the Galaxy', 2014],
  ['m', 'Guardians of the Galaxy Vol. 2', 2017],
  ['s', 'Daredevil', 1],
  ['s', 'Jessica Jones', 1],
  ['s', 'I Am Groot', 1],
  ['s', 'I Am Groot', 2],
  ['m', 'Avengers: Age of Ultron', 2015],
  ['m', 'Ant-Man', 2015],
  ['s', 'Daredevil', 2],
  ['s', 'Luke Cage', 1],
  ['s', 'Iron Fist', 1],
  ['s', 'The Defenders', 1],
  ['m', 'Captain America: Civil War', 2016],
  ['m', 'Black Widow', 2021],
  ['m', 'Black Panther', 2018],
  ['m', 'Spider-Man: Homecoming', 2017],
  ['s', 'The Punisher', 1],
  ['m', 'Doctor Strange', 2016],
  ['s', 'Jessica Jones', 2],
  ['s', 'Luke Cage', 2],
  ['s', 'Iron Fist', 2],
  ['s', 'Daredevil', 3],
  ['m', 'Thor: Ragnarok', 2017],
  ['s', 'The Punisher', 2],
  ['s', 'Jessica Jones', 3],
  ['m', 'Ant-Man and the Wasp', 2018],
  ['m', 'Avengers: Infinity War', 2018],
  ['m', 'Avengers: Endgame', 2019],
  ['s', 'Loki', 1],
  ['s', 'What If...?', 1],
  ['s', 'Marvel Zombies', 1],
  ['s', 'WandaVision', 1],
  ['m', 'Shang-Chi and the Legend of the Ten Rings', 2021],
  ['s', 'The Falcon and the Winter Soldier', 1],
  ['m', 'Spider-Man: Far From Home', 2019],
  ['m', 'Eternals', 2021],
  ['m', 'Spider-Man: No Way Home', 2021],
  ['m', 'Doctor Strange in the Multiverse of Madness', 2022],
  ['s', 'Hawkeye', 1],
  ['s', 'Moon Knight', 1],
  ['m', 'Black Panther: Wakanda Forever', 2022],
  ['s', 'Echo', 1],
  ['s', 'She-Hulk: Attorney at Law', 1],
  ['s', 'Ms. Marvel', 1],
  ['m', 'Thor: Love and Thunder', 2022],
  ['s', 'Ironheart', 1],
  ['m', 'Werewolf by Night', 2022],
  ['m', 'The Guardians of the Galaxy Holiday Special', 2022],
  ['m', 'Ant-Man and the Wasp: Quantumania', 2023],
  ['m', 'Guardians of the Galaxy Vol. 3', 2023],
  ['s', 'Secret Invasion', 1],
  ['m', 'The Marvels', 2023],
  ['s', 'Loki', 2],
  ['s', 'What If...?', 2],
  // Fox's X-Men films, in story order
  ['m', 'X-Men: First Class', 2011],
  ['m', 'X-Men: Days of Future Past', 2014],
  ['m', 'X-Men Origins: Wolverine', 2009],
  ['m', 'X-Men: Apocalypse', 2016],
  ['m', 'Dark Phoenix', 2019],
  ['m', 'X-Men', 2000],
  ['m', 'X2', 2003],
  ['m', 'X-Men: The Last Stand', 2006],
  ['m', 'The Wolverine', 2013],
  ['m', 'Deadpool', 2016],
  ['m', 'Deadpool 2', 2018],
  ['m', 'Logan', 2017],
  ['m', 'Deadpool & Wolverine', 2024],
  ['s', 'Agatha All Along', 1],
  ['s', 'What If...?', 3],
  ['s', 'Daredevil: Born Again', 1],
  ['m', 'Captain America: Brave New World', 2025],
  ['m', 'Thunderbolts*', 2025],
  ['m', 'The Fantastic Four: First Steps', 2025],
  ['s', 'Wonder Man', 1],
  ['s', 'Daredevil: Born Again', 2],
  ['m', 'The Punisher: One Last Kill', 2026],
  ['m', 'Spider-Man: Brand New Day', 2026],
  ['m', 'Avengers: Doomsday', 2026],
  ['s', 'VisionQuest', 1],
  ['s', 'X-Men \'97', 1],
  ['s', 'X-Men \'97', 2],
  ['s', 'Your Friendly Neighborhood Spider-Man', 1],
];

// "Marvel's The Punisher" (TMDB's name for the Netflix series) is "The Punisher"; "Thunderbolts*" is "thunderbolts".
const key = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/^marvel(?:'s| studios'?)\s+/, '').replace(/[^a-z0-9]+/g, ' ').trim();
const sortName = (s) => String(s || '').replace(/^marvel(?:'s| studios'?)\s+/i, '').replace(/^(the|a|an)\s+/i, '');

/** Is this title MCU? `files` are its files, `item` the library item (TMDB data in item.meta). */
function isMcu(item, files) {
  const inFolder = (f) => {
    const folders = f.root ? [path.basename(f.root), ...path.relative(f.root, f.path).split(/[\\/]/).slice(0, -1)] : f.path.split(/[\\/]/).slice(0, -1);
    return folders.some((d) => MCU_DIR.test(d.trim()));
  };
  return files.some(inFolder) || !!(item.meta && (item.meta.studios || []).some((s) => STUDIO.test(s)));
}

const TIMELINE_INDEX = new Map();
TIMELINE.forEach(([t, title, n], idx) => {
  const k = key(title);
  let list = TIMELINE_INDEX.get(k);
  if (!list) TIMELINE_INDEX.set(k, (list = []));
  list.push({ idx, t, n });
});

/** Where a film or a season of a series comes in the story, or -1. */
function timelineIndex(s, season) {
  const list = TIMELINE_INDEX.get(key(s.title));
  if (!list) return -1;
  for (const e of list) {
    if (e.t === 'm' ? (s.type === 'movie' && (!s.year || Math.abs(s.year - e.n) <= 1)) : (s.type === 'show' && e.n === season)) return e.idx;
  }
  return -1;
}

/** The MCU rows: Chronological Order and Release Order list each season of a series on its own (Loki's first season
 *  comes after Endgame, its second after The Marvels), with the season's own poster where TMDB has one;
 *  All MCU A–Z lists each title once. `list` is the MCU titles' summaries; `itemOf(key)` the library item, `filesOf(key)`
 *  its files, `img(name)` an image URL. */
function rows(list, itemOf, filesOf, img) {
  const entries = [];
  for (const s of list) {
    const item = itemOf(s.key) || {}; const m = item.meta || {};
    if (s.type === 'movie') {
      entries.push({ key: s.key, date: m.releaseDate || (s.year ? `${s.year}-07-01` : '9999'), at: timelineIndex(s) });
      continue;
    }
    const have = [...new Set(filesOf(s.key).map((f) => f.parsed.season))].sort((a, b) => a - b);
    const seasons = have.filter((n) => n > 0).length ? have.filter((n) => n > 0) : have.slice(0, 1);
    for (const n of seasons) {
      const tm = (item.seasons || {})[n] || {};
      const dates = Object.values(tm.episodes || {}).map((e) => e.airDate).filter(Boolean).sort();
      const fallback = s.year ? `${s.year + Math.max(0, n - 1)}-07-01` : '9999';
      entries.push({
        key: s.key, season: n, at: timelineIndex(s, n), date: dates[0] || fallback,
        label: seasons.length > 1 ? (n === 0 ? 'Specials' : `Season ${n}`) : undefined,
        poster: seasons.length > 1 ? img(tm.poster) || undefined : undefined,
      });
    }
  }
  const byDate = (a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : (a.at < 0 ? 1e9 : a.at) - (b.at < 0 ? 1e9 : b.at));
  const placed = entries.filter((e) => e.at >= 0).sort((a, b) => a.at - b.at);
  const chrono = placed.concat(entries.filter((e) => e.at < 0).sort(byDate));
  const release = entries.slice().sort(byDate);
  const az = list.slice().sort((a, b) => sortName(a.title).localeCompare(sortName(b.title)) || (a.year || 0) - (b.year || 0));
  const clean = (e) => ({ key: e.key, season: e.season, label: e.label, poster: e.poster });
  const row = (title, es, kind) => ({ title, group: 'MCU', kind, keys: [...new Set(es.map((e) => e.key))], entries: es.map(clean) });
  if (!entries.length) return [];
  return [
    row('Chronological Order', chrono, 'mcu'),
    row('Release Order', release, 'mcu'),
    { title: 'All MCU A–Z', group: 'MCU', kind: 'mcu-az', keys: az.map((s) => s.key) },
  ];
}

module.exports = { isMcu, rows, TIMELINE, key };
