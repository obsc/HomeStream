'use strict';
// Library search: finds a title by the name shown or any of its other names (item.aka: the release's own, the original
// Japanese, romaji), best match first. Capitals, accents and punctuation don't matter ("spiderman", "pokemon", "wall e"),
// words go in any order and together with a genre or year ("batman 2008"). Pure functions with no page state, so the TV app
// can use them too: keep to what Chrome 56 runs (no \p{...} in patterns, no ?. or ??). Loaded as a script by index.html
// and with require() by the tests.
(() => {
  // Punctuation and symbols: ASCII, Latin-1, general, arrows and shapes, and Japanese (but not 々 or ー, which are
  // parts of words). Full-width ones are plain ASCII after NFKD.
  const PUNCT = /[\s\u0000-\u002f\u003a-\u0040\u005b-\u0060\u007b-\u00bf\u00d7\u00f7\u2000-\u206f\u2190-\u2bff\u3000-\u3004\u3007-\u3020\u3030\u303d\u30a0\u30fb\ua789]+/g;
  /** Lower case, without accents, punctuation or full-width letters: "Pokémon: Ｘ＆Ｙ" -> "pokemon x and y". */
  const plain = (s) => String(s == null ? '' : s).toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f'\u2019]/g, '').normalize('NFC')
    .replace(/&/g, ' and ').replace(PUNCT, ' ').trim();
  const squash = (s) => s.replace(/ /g, '');
  /** One spelling for the ways romaji is written: "shibou yuugi wo" and "shibo yugi o" are both "shibo yugi o". */
  const fold = (s) => s.split(' ').map((w) => (w === 'wo' ? 'o' : w.replace(/o[ou]+/g, 'o').replace(/uu+/g, 'u'))).join(' ');
  // a name made only of Japanese syllables and numbers. English ones are left alone, or "good" would find "Godzilla".
  const ROMAJI = /^(?:(?:(?:kk|ss|tt|pp|[kgsztdnhbpmyrwjf])?y?|s?sh|t?ch|ts)[aeiou]|n|\d| )+$/;

  /** How well a search fits a title: 5 the title starts with it, 4 a word of the title does, 3 it's somewhere in the title,
   *  2 it fits the title's words or another name, 1 it takes a genre or year, 0 not at all. */
  function score(item, q) {
    const words = q.split(' ');
    const joined = squash(q);
    const has = (name, w) => name.indexOf(w) >= 0 || (w.length > 2 && squash(name).indexOf(w) >= 0);
    const title = plain(item.title);
    if (title.indexOf(q) === 0) return 5;
    if (` ${title}`.indexOf(` ${q}`) >= 0) return 4;
    if (title.indexOf(q) >= 0 || squash(title).indexOf(joined) >= 0) return 3;
    const names = [title].concat((item.aka || []).map(plain));
    if (names.some((n) => words.every((w) => has(n, w)) || squash(n).indexOf(joined) >= 0)) return 2;
    const fq = fold(q);
    // a search that folds to one letter ("wo", "ou") would be in nearly every name
    if (fq.length > 1 && names.some((n) => ROMAJI.test(n) && squash(fold(n)).indexOf(squash(fq)) >= 0)) return 2;
    const rest = (item.genres || []).map(plain).concat(String(item.year || ''));
    return words.every((w) => names.some((n) => has(n, w)) || rest.some((r) => r.indexOf(w) >= 0)) || rest.some((r) => r.indexOf(q) >= 0) ? 1 : 0;
  }

  const sortKey = (it) => String(it.title).replace(/^(the|a|an)\s+/i, '');
  /** The items a search finds, best first. */
  function searchItems(items, query) {
    const q = plain(query);
    if (!q) { const raw = String(query).trim().toLowerCase(); return raw ? items.filter((it) => String(it.title).toLowerCase().indexOf(raw) >= 0) : []; } // a title of symbols only
    return items.map((item) => ({ item, n: score(item, q) })).filter((x) => x.n)
      .sort((a, b) => b.n - a.n || sortKey(a.item).localeCompare(sortKey(b.item))).map((x) => x.item);
  }

  const api = { searchItems };
  if (typeof module !== 'undefined') module.exports = api;
  else window.HSSearch = api;
})();
