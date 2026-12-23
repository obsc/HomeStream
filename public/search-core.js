'use strict';
// Library search: finds a title by the name shown or any of its other names (item.names: its files' own, the original
// Japanese, romaji), best match first. Pure functions with no page state, so the TV app can use them too: keep to what
// Chrome 56 runs (no \p{...} in patterns, no ?. or ??). Loaded as a script by index.html and with require() by the tests.
(() => {
  // Punctuation and symbols: ASCII, Latin-1, general, arrows and shapes, and Japanese (but not 々 or ー, which are
  // parts of words). Full-width ones are plain ASCII after NFKD.
  const PUNCT = /[\s\u0000-\u002f\u003a-\u0040\u005b-\u0060\u007b-\u00bf\u00d7\u00f7\u2000-\u206f\u2190-\u2bff\u3000-\u3004\u3007-\u3020\u3030\u303d\u30a0\u30fb]+/g;
  /** Lower case, without accents, punctuation or full-width letters: "Pokémon: Ｘ＆Ｙ" -> "pokemon x and y". */
  const plain = (s) => String(s == null ? '' : s).toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').normalize('NFC')
    .replace(/&/g, ' and ').replace(PUNCT, ' ').trim();
  /** One spelling for the ways romaji is written: "shibou yuugi wo" and "shibo yugi o" are both "shibo yugi o". */
  const fold = (s) => s.split(' ').map((w) => (w === 'wo' ? 'o' : w.replace(/o[ou]+/g, 'o').replace(/uu+/g, 'u'))).join(' ');
  const squash = (s) => s.replace(/ /g, '');

  /** 5: the name starts with the search, 4: every word typed starts one of its words ("kusu hito"), 3: it's anywhere
   *  in the name, spaces aside ("spiderman"), 0: not there. */
  function rank(name, q) {
    if (name.indexOf(q) === 0) return 5;
    const words = name.split(' ');
    if (q.split(' ').every((t) => words.some((w) => w.indexOf(t) === 0))) return 4;
    return squash(name).indexOf(squash(q)) >= 0 ? 3 : 0;
  }
  function nameScore(name, q, fq) {
    const n = plain(name);
    // a search that folds to one letter ("wo", "ou") would be in nearly every name
    return Math.max(rank(n, q), fq.length > 1 ? rank(fold(n), fq) : 0);
  }

  const sortKey = (it) => String(it.title).replace(/^(the|a|an)\s+/i, '');
  /** The items a search finds, best first: names, then genres (2), then years (1). [{ item, name }], where `name` is
   *  the other name it was found by, or null when the title shown matches. */
  function searchItems(items, query) {
    const q = plain(query);
    if (!q) return [];
    const fq = fold(q);
    const hits = [];
    for (const item of items) {
      let score = nameScore(item.title, q, fq);
      const shown = score > 0;
      let name = null;
      for (const n of item.names || []) {
        const s = nameScore(n, q, fq);
        if (s > score) { score = s; name = n; }
      }
      if (!score && (item.genres || []).some((g) => plain(g).indexOf(q) >= 0)) score = 2;
      if (!score && String(item.year || '').indexOf(q) >= 0) score = 1;
      if (score) hits.push({ item, name: shown ? null : name, score });
    }
    return hits.sort((a, b) => b.score - a.score || sortKey(a.item).localeCompare(sortKey(b.item)));
  }

  const api = { searchItems };
  if (typeof module !== 'undefined') module.exports = api;
  else window.HSSearch = api;
})();
