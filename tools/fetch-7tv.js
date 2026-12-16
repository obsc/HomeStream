'use strict';
// Fetches the Top 100 7TV emotes (including animated WebP) into public/emotes/
// so HomeStream serves them locally with zero external CDN dependencies or proxy blocks.
// Run anytime to refresh: node tools/fetch-7tv.js
const fs = require('fs');
const path = require('path');

const OUT_DIR = path.join(__dirname, '..', 'public', 'emotes');
const LIMIT = 100;

const GQL = `query EmoteSearch($query: String!, $limit: Int, $page: Int, $filter: EmoteSearchFilter, $sort: Sort) {
  emotes(query: $query, limit: $limit, page: $page, filter: $filter, sort: $sort) {
    items {
      id
      name
      animated
      host {
        url
        files { name format width height }
      }
    }
  }
}`;

function pickFile(host) {
  const files = (host && host.files) || [];
  // Prefer 2x.webp (~64px, crisp on retina & animated WebP works across Chrome, Safari 14+, Android, Tizen)
  const order = ['2x.webp', '3x.webp', '1x.webp', '4x.webp', '2x.gif', '2x.png', '1x.png'];
  for (const name of order) {
    const f = files.find((x) => x.name === name);
    if (f) return f;
  }
  return files.find((x) => x.format === 'WEBP') || files[0] || null;
}

async function fetchPage(page, limit) {
  const r = await fetch('https://7tv.io/v3/gql', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'HomeStream/1.0' },
    body: JSON.stringify({
      query: GQL,
      variables: {
        query: '',
        limit,
        page,
        filter: { category: 'TOP', case_sensitive: false, ignore_tags: false },
        sort: { value: 'popularity', order: 'DESCENDING' },
      },
    }),
  });
  if (!r.ok) throw new Error(`7TV GQL HTTP ${r.status}`);
  const j = await r.json();
  if (j.errors) throw new Error(JSON.stringify(j.errors));
  return (j.data && j.data.emotes && j.data.emotes.items) || [];
}

async function fetchTopList() {
  const raw = [...(await fetchPage(1, 100)), ...(await fetchPage(2, 40))];
  // Deduplicate case-insensitively (keeps the higher-ranked emote, e.g. animated HUH over static HUH, catJAM over catJam)
  const seen = new Set();
  const out = [];
  for (const e of raw) {
    const name = String(e.name || '').trim();
    if (!name || /\s/.test(name)) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    const file = pickFile(e.host);
    if (!file) continue;
    seen.add(key);
    out.push({ id: e.id, name, animated: !!e.animated, hostUrl: e.host.url, file });
    if (out.length >= LIMIT) break;
  }
  return out;
}

async function downloadAll(list) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const keep = new Set(['emotes.json']);
  const manifest = [];
  let bytes = 0;
  let downloaded = 0;
  let cached = 0;
  const concurrency = 8;
  let idx = 0;

  async function worker() {
    while (idx < list.length) {
      const i = idx++;
      const e = list[i];
      const ext = path.extname(e.file.name).toLowerCase() || '.webp';
      const fname = `${e.id}${ext}`;
      const dest = path.join(OUT_DIR, fname);
      keep.add(fname);
      if (fs.existsSync(dest) && fs.statSync(dest).size > 0) {
        bytes += fs.statSync(dest).size;
        cached++;
      } else {
        const url = `https:${e.hostUrl}/${e.file.name}`;
        const r = await fetch(url, { headers: { 'User-Agent': 'HomeStream/1.0' } });
        if (!r.ok) {
          console.warn(`Skip ${e.name} (${url}): HTTP ${r.status}`);
          continue;
        }
        const buf = Buffer.from(await r.arrayBuffer());
        fs.writeFileSync(dest, buf);
        bytes += buf.length;
        downloaded++;
      }
      manifest[i] = {
        n: e.name,
        f: fname,
        a: e.animated ? 1 : 0,
        w: e.file.width || 64,
        h: e.file.height || 64,
      };
    }
  }

  await Promise.all(Array.from({ length: concurrency }, worker));
  const clean = manifest.filter(Boolean);
  fs.writeFileSync(path.join(OUT_DIR, 'emotes.json'), JSON.stringify(clean));
  // Remove stale emote files no longer in the manifest
  for (const name of fs.readdirSync(OUT_DIR)) {
    if (!keep.has(name)) {
      try { fs.unlinkSync(path.join(OUT_DIR, name)); } catch { /* ignore */ }
    }
  }
  console.log(`7TV emotes ready: ${clean.length} emotes (${clean.filter((x) => x.a).length} animated), ${(bytes / 1048576).toFixed(2)} MB (${downloaded} downloaded, ${cached} cached)`);
}

fetchTopList().then(downloadAll).catch((e) => {
  console.error(e);
  process.exit(1);
});
